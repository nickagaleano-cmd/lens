// Rendering a stored photo (original + edit settings) to pixels: previews,
// thumbnails and full-resolution exports all come through here.
import { withShared, outputSize, normalizeEdits, isNeutral } from './gl.js';
import { compose } from './borders.js';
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
export async function renderPhoto(rec, { maxSide = Infinity, source = null, border = true, edits = null, cap = MAX_PIXELS } = {}) {
  const e = normalizeEdits(edits || rec.edits);
  const img = source || (await decodeImage(await getOriginal(rec.id)));
  let [W, H] = dimsOf(img);
  const dims = outputSize(e.geo, W, H);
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
  return border ? compose(flat, e, rec, dims) : flat;
}

export async function loadMask(id) {
  const b = await getMask(id).catch(() => null);
  return b ? decodeImage(b) : null;
}

export async function makeThumb(canvas, size = 320) {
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
  { id: 'ig', name: 'Instagram feed · 1080' },
  { id: 'story', name: 'Story · 1080×1920' },
];

// format: 'jpeg' | 'png'; size: one of EXPORT_SIZES ids.
export async function exportFile(rec, { format = 'jpeg', size = 'full' } = {}) {
  const maxSide = size === '2048' ? 2048 : size === 'full' ? Infinity : 2400;
  const png = format === 'png';
  const tag = size === 'full' ? '' : `_${size}`, name = `Lens_${stamp(rec.created)}${tag}.${png ? 'png' : 'jpg'}`;
  // No edits, full size, same format: the original file itself — pixel-identical, never re-encoded.
  if (size === 'full' && isNeutral(rec.edits)) {
    const orig = await getOriginal(rec.id);
    if (orig?.type === (png ? 'image/png' : 'image/jpeg')) return new File([orig], name, { type: orig.type, lastModified: rec.created });
  }
  const blob = await retrying(async cap => {
    let canvas = await renderPhoto(rec, { maxSide, cap });
    if (size === 'ig' || size === 'story') {
      const light = ['white', 'polaroid', 'specs'].includes(rec.edits?.border);
      const out = size === 'ig' ? fitFeed(canvas, light) : fitStory(canvas);
      freeCanvas(canvas); canvas = out;
    }
    try { return await canvasToBlob(canvas, png ? 'image/png' : 'image/jpeg', 0.95); }
    finally { freeCanvas(canvas); }
  });
  return new File([blob], name, { type: blob.type, lastModified: rec.created });
}

// Instagram feed: 1080 wide, aspect kept within 4:5 … 1.91:1 (padded if outside).
function fitFeed(src, light) {
  const r = Math.min(1.91, Math.max(0.8, src.width / src.height));
  const W = 1080, H = Math.round(W / r), c = makeCanvas(W, H), g = c.getContext('2d');
  g.fillStyle = light ? '#fbfbf8' : '#000'; g.fillRect(0, 0, W, H);
  const s = Math.min(W / src.width, H / src.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, (W - src.width * s) / 2, (H - src.height * s) / 2, src.width * s, src.height * s);
  return c;
}
function fitStory(src) {
  const W = 1080, H = 1920, c = makeCanvas(W, H), g = c.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
  const s = Math.min((W * 0.92) / src.width, (H * 0.8) / src.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, (W - src.width * s) / 2, (H - src.height * s) / 2, src.width * s, src.height * s);
  return c;
}
