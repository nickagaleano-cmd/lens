// On-device "Select subject" / "Select sky" masks. Both produce a small
// greyscale grid (≤128 px, source-image orientation) stored inside the mask
// itself, so it is saved with the edit, undoable and re-editable forever.
// Subject: person segmentation (MediaPipe) when there's a person, otherwise a
// soft shape around the detected main subject. Sky: colour + smoothness +
// "connected to the top edge" — no network, no extra model.
import { segmentPerson, analyzeStill } from './vision.js';
import { makeCanvas, clamp } from './util.js';

const LONG = 128;

const pack = (w, h, bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { w, h, d: btoa(s) };
};
const gridSize = (W, H) => { const k = LONG / Math.max(W, H); return [Math.max(4, Math.round(W * k)), Math.max(4, Math.round(H * k))]; };

// Box blur in place (soft edges).
function soften(a, w, h, r) {
  const t = new Float32Array(a.length);
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let k = -r; k <= r; k++) {
        const xx = pass ? x : clamp(x + k, 0, w - 1), yy = pass ? clamp(y + k, 0, h - 1) : y;
        s += a[yy * w + xx]; n++;
      }
      t[y * w + x] = s / n;
    }
    a.set(t);
  }
  return a;
}

function pixels(src, w, h) {
  const c = makeCanvas(w, h), g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(src, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  c.width = c.height = 1;
  return d;
}

export async function selectSubject(src, W, H) {
  const [w, h] = gridSize(W, H);
  const out = new Float32Array(w * h);
  const seg = await segmentPerson(src).catch(() => null);
  if (seg && seg.coverage > 0.02) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const sx = Math.min(seg.w - 1, Math.floor((x / w) * seg.w)), sy = Math.min(seg.h - 1, Math.floor((y / h) * seg.h));
      out[y * w + x] = seg.data[sy * seg.w + sx] / 255;
    }
  } else {
    const st = await analyzeStill(src).catch(() => null);
    const b = st?.box;
    if (!b) return null;
    // soft ellipse around the main subject
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2, rx = b.w * 0.6, ry = b.h * 0.6;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const d = Math.hypot((x / w - cx) / rx, (y / h - cy) / ry);
      out[y * w + x] = clamp((1.15 - d) / 0.3, 0, 1);
    }
  }
  soften(out, w, h, 1);
  return pack(w, h, Uint8Array.from(out, v => Math.round(clamp(v, 0, 1) * 255)));
}

export function selectSky(src, W, H) {
  const [w, h] = gridSize(W, H);
  const px = pixels(src, w, h);
  const L = new Float32Array(w * h), cand = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) L[i] = 0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx ? (mx - mn) / mx : 0;
    const grad = x > 0 && x < w - 1 && y > 0 && y < h - 1 ? Math.abs(L[i + 1] - L[i - 1]) + Math.abs(L[i + w] - L[i - w]) : 0;
    const blue = b > r + 8 && b >= g - 6 && L[i] > 60;          // clear sky
    const pale = L[i] > 165 && sat < 0.18;                       // overcast / haze
    const dusk = r > b && L[i] > 90 && y < h * 0.55 && sat < 0.7; // warm evening sky near the top
    cand[i] = grad < 22 && (blue || pale || dusk) ? 1 : 0;
  }
  // keep only sky-coloured regions connected to the top edge
  const seen = new Uint8Array(w * h), stack = [];
  for (let x = 0; x < w; x++) if (cand[x]) { seen[x] = 1; stack.push(x); }
  while (stack.length) {
    const i = stack.pop(), x = i % w, y = (i / w) | 0;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) {
      if (j >= 0 && !seen[j] && cand[j]) { seen[j] = 1; stack.push(j); }
    }
  }
  let n = 0;
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) { out[i] = seen[i]; n += seen[i]; }
  if (n < w * h * 0.03) return null;
  soften(out, w, h, 1);
  return pack(w, h, Uint8Array.from(out, v => Math.round(clamp(v, 0, 1) * 255)));
}
