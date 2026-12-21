// Smart-crop helpers shared by the editor and the library. A smart crop is
// stored on the photo record (rec.smart = { crop, applied, from, geoKey }) and
// mirrored into edits.geo.crop when applied — the original is never touched.
import { $, esc, makeCanvas, freeCanvas, openSheet } from './util.js';
import { withShared, geoInfo } from './gl.js';
import { findFrames } from './vision.js';

export const FULL = Object.freeze({ x: 0, y: 0, w: 1, h: 1 });
// Crops are in the rotated/flipped frame, so they're only valid for that orientation.
export const geoKeyOf = geo => `${((geo.rot % 4) + 4) % 4}|${geo.flip ? 1 : 0}`;
export const sameCrop = (a, b) => !!a && !!b && Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.w - b.w) + Math.abs(a.h - b.h) < 0.004;
export const isFull = c => sameCrop(c, FULL);
export const smartValid = (smart, geo) => !!smart?.crop && smart.geoKey === geoKeyOf(geo);

// Renders the photo's geometry (rotation/flip/straighten, uncropped, no tone
// edits) at ≤ long px — the canvas smart crops are measured on.
export async function geoCanvas(img, W, H, edits, long = 640) {
  const { Wr, Hr } = geoInfo(edits.geo, W, H);
  const s = Math.min(1, long / Math.max(Wr, Hr));
  const c = makeCanvas(Wr * s, Hr * s);
  await withShared(r => {
    r.setImage(img, W, H);
    r.render(edits, c.width, c.height, { neutral: true, crop: FULL });
    c.getContext('2d').drawImage(r.canvas, 0, 0);
    r.releaseImage();
  });
  return c;
}

// Aspect ratios offered by "Find best frame" for a frame of pixel aspect A.
export function aspectsFor(A) {
  const list = [{ a: A, label: 'Original ratio' }, { a: 4 / 5, label: '4:5 portrait' }, { a: 1, label: 'Square' }, A >= 1 ? { a: 16 / 9, label: '16:9 wide' } : { a: 3 / 4, label: '3:4' }];
  return list.filter((x, i) => list.findIndex(y => Math.abs(y.a - x.a) / x.a < 0.03) === i);
}

// Top 3 framings → picker sheet. Resolves to { crop, label } | null (kept
// original) | { none: true } (nothing worth suggesting).
export async function pickFrame(canvas, { current = null } = {}) {
  const res = await findFrames(canvas, aspectsFor(canvas.width / canvas.height)).catch(() => null);
  const list = res?.list || [];
  if (!list.length) return { none: true };
  return openSheet((s, close) => {
    s.innerHTML = `<h2>Best frames</h2><p>Pick one — it’s applied as a crop you can remove any time. The original stays untouched.</p><div class="frame-picks"></div><div class="btns"><button class="btn" data-keep>Keep the original</button></div>`;
    const row = $('.frame-picks', s);
    list.forEach((cand, i) => {
      const { x, y, w, h } = cand.crop, W = canvas.width, H = canvas.height;
      const th = 150, tw = Math.round((th * (w * W)) / (h * H));
      const t = makeCanvas(tw * 2, th * 2);
      t.getContext('2d').drawImage(canvas, x * W, y * H, w * W, h * H, 0, 0, t.width, t.height);
      t.style.width = `${tw}px`; t.style.height = `${th}px`;
      const b = document.createElement('button');
      b.className = 'frame-pick' + (current && Math.abs(current.x - x) + Math.abs(current.y - y) + Math.abs(current.w - w) < 0.01 ? ' on' : '');
      b.append(t);
      b.insertAdjacentHTML('beforeend', `<span>${i === 0 ? '★ Best · ' : ''}${esc(cand.label)}</span>`);
      b.onclick = () => close(cand);
      row.append(b);
    });
    $('[data-keep]', s).onclick = () => close(null);
  }).then(v => v === undefined ? null : v);
}

export const releaseCanvas = freeCanvas;
