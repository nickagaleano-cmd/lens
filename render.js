// Rendering a stored photo (original + edit settings) to pixels: previews,
// thumbnails and full-resolution exports all come through here.
import { withShared, outputSize, normalizeEdits, isNeutral } from './gl.js';
import { composeAll, sizeDims, sizeById, splitSlides, photoRect, remapLayers } from './creative.js';
import { decodeImage, dimsOf, makeCanvas, freeCanvas, canvasToBlob, MAX_PIXELS, stamp } from './util.js';
import { getOriginal, getMask } from './db.js';

export const seedFor = id => { let h = 0; for (const ch of id) h = (h * 33 + ch.charCodeAt(0)) % 997; return h; };

// iOS signals canvas memory exhaustion by failing the encode (toBlob → null).
// Retry the whole render+encode at half the pixels instead of crashing.
async function retrying(fn) {
  let cap = MAX_PIXELS;
  for (let i = 0; ; i++) {
    try { return await fn(cap); }
    catch (e) { if (i === 2) throw e; cap *= 0.5; }
  }
}

// source: optional decoded original. maxSide caps the edited image (pre-border).
// border: false skips frames, effects, sizes and layers. out: forced [W, H] (Instagram sizes).
// retarget: an Instagram size id to lay the photo out for (stickers stay on the same spot).
export async function renderPhoto(rec, { maxSide = Infinity, source = null, border = true, edits = null, cap = MAX_PIXELS, out = null, retarget = null } = {}) {
  let e = normalizeEdits(edits || rec.edits);
  const img = source || (await decodeImage(await getOriginal(rec.id)));
  let [W, H] = dimsOf(img);
  const dims = outputSize(e.geo, W, H);
  if (retarget && e.size.id !== retarget) {
    const a = photoRect(e, dims[0], dims[1]);
    // an unsized photo keeps everything (Fit); a sized one keeps its Fill/Fit choice
    e.size = { ...e.size, id: retarget, px: 0.5, py: 0.5, fit: e.size.id === 'orig' ? 'fit' : e.size.fit };
    remapLayers(e.layers, a, photoRect(e, dims[0], dims[1]));
  }
  let [ow, oh] = dims;
  const s = Math.min(1, maxSide / Math.max(ow, oh), Math.sqrt(cap / (ow * oh)));
  ow = Math.max(1, Math.round(ow * s)); oh = Math.max(1, Math.round(oh * s));
  if (isNeutral(e)) {
    const c = makeCanvas(ow, oh), g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, ow, oh);
    return c;
  }
  // Pre-shrink big sources for small renders: faster upload, better filtering.
  let src = img;
  const pre = Math.min(1, 2 * s);
  if (pre < 0.9) {
    const c = makeCanvas(W * pre, H * pre), g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, c.width, c.height);
    src = c; W = c.width; H = c.height;
  }
  const mask = e.bokeh || e.bgExp ? await loadMask(rec.id) : null;
  const flat = await withShared(async r => {
    r.setImage(src, W, H);
    r.setSeg(mask);
    await r.setLut(e.preset).catch(() => {});
    const k = Math.min(1, r.maxTex / Math.max(ow, oh));
    const fw = Math.round(ow * k), fh = Math.round(oh * k);
    r.render(e, fw, fh, { seed: seedFor(rec.id) });
    const c = makeCanvas(fw, fh);
    c.getContext('2d').drawImage(r.canvas, 0, 0);
    r.releaseImage();
    if (r.canvas.width * r.canvas.height > 4e6) { r.canvas.width = 1; r.canvas.height = 1; }
    return c;
  });
  if (src !== img) freeCanvas(src);
  return border ? composeAll(flat, e, rec, dims, { out, seed: seedFor(rec.id) }) : flat;
}

export async function loadMask(id) {
  const b = await getMask(id).catch(() => null);
  return b ? decodeImage(b) : null;
}

export async function makeThumb(canvas, size = 480) { // grid only; sharp in a third of a 3× screen
  const c = makeCanvas(size, size), g = c.getContext('2d');
  const s = Math.max(size / canvas.width, size / canvas.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(canvas, (size - canvas.width * s) / 2, (size - canvas.height * s) / 2, canvas.width * s, canvas.height * s);
  return canvasToBlob(c, 'image/jpeg', 0.8);
}

// Long side of the viewer preview: the phone's screen in device pixels (a fixed
// 1600 px was stretched ~1.7× on 3× screens, which looked blurry).
export const previewSide = () => Math.min(3200, Math.max(2048, Math.round(Math.max(screen.width, screen.height) * Math.min(devicePixelRatio || 1, 3))));

// Preview (screen-size, edited, with border) + thumbnail blobs for a record.
export function makeDerived(rec, source) {
  return retrying(async cap => {
    const prev = await renderPhoto(rec, { maxSide: previewSide(), source, cap });
    const [preview, thumb] = await Promise.all([canvasToBlob(prev, 'image/jpeg', 0.92), makeThumb(prev)]);
    freeCanvas(prev);
    return { preview, thumb };
  });
}

export const EXPORT_SIZES = [
  { id: 'full', name: 'Full size' },
  { id: '2048', name: 'Large · 2048' },
  { id: 'post', name: 'Post 4:5 · 1080×1350' },
  { id: 'square', name: 'Square · 1080×1080' },
  { id: 'story', name: 'Story / Reel · 1080×1920' },
  { id: 'land', name: 'Landscape · 1080×566' },
];
const IG = ['post', 'square', 'story', 'land'];

// format: 'jpeg' | 'png'; size: one of EXPORT_SIZES ids. Returns one file, or
// one per slide for a carousel. Instagram sizes are exact pixels, sRGB, JPEG 92.
export async function exportFiles(rec, { format = 'jpeg', size = 'full' } = {}) {
  if (size === 'ig') size = 'post';
  const e = normalizeEdits(rec.edits), png = format === 'png', type = png ? 'image/png' : 'image/jpeg';
  const ext = png ? 'png' : 'jpg', base = `Lens_${stamp(rec.created)}`;
  const q = IG.includes(size) || e.size.id === 'carousel' ? 0.92 : 0.95;
  // No edits, full size, same format: the original file itself — pixel-identical, never re-encoded.
  if (size === 'full' && isNeutral(rec.edits)) {
    const orig = await getOriginal(rec.id);
    if (orig?.type === type) return [new File([orig], `${base}.${ext}`, { type: orig.type, lastModified: rec.created })];
  }
  const blobs = await retrying(async cap => {
    const maxSide = size === '2048' ? 2048 : size === 'full' ? Infinity : 2400;
    let canvases;
    if (e.size.id === 'carousel') {
      const out = size === 'full' ? null : sizeDims(e.size);
      const c = await renderPhoto(rec, { maxSide: size === 'full' ? Infinity : 1080 * e.size.n * 1.25, cap, out });
      canvases = splitSlides(c, e.size.n); freeCanvas(c);
    } else if (IG.includes(size)) {
      const t = sizeById(size), out = [t.w, t.h];
      canvases = [await renderPhoto(rec, { maxSide, cap, out, retarget: size })];
    } else canvases = [await renderPhoto(rec, { maxSide, cap })];
    try { return await Promise.all(canvases.map(c => canvasToBlob(c, type, q))); }
    finally { canvases.forEach(freeCanvas); }
  });
  const tag = size === 'full' ? '' : `_${size}`;
  return blobs.map((b, i) => new File([b], blobs.length > 1 ? `${base}_slide${i + 1}of${blobs.length}.${ext}` : `${base}${tag}.${ext}`, { type: b.type, lastModified: rec.created }));
}
export const exportFile = async (rec, opts) => (await exportFiles(rec, opts))[0];
