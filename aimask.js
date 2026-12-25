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

// ---------- scenery masks for the edit styles: plain measurements on the same small grid ----------
export const GRID_NAME = { sky: 'Sky', subject: 'Subject', tap: 'Tapped object', canopy: 'Bright leaves', peak: 'Peak & land', facade: 'Facades', lights: 'Lights', trees: 'Trees' };
const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a || 1), 0, 1); return t * t * (3 - 2 * t); };
const packF = (a, w, h, min = 0.03) => {
  let n = 0; for (const v of a) n += v;
  return n < w * h * min ? null : pack(w, h, Uint8Array.from(a, v => Math.round(clamp(v, 0, 1) * 255)));
};
export const unpackGrid = g => Uint8Array.from(atob(g.d), c => c.charCodeAt(0));
function lumaGrid(src, w, h) {
  const px = pixels(src, w, h), L = new Float32Array(w * h);
  for (let i = 0; i < L.length; i++) L[i] = 0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2];
  const s = Float32Array.from(L).sort();
  return { px, L, q: p => s[Math.min(s.length - 1, Math.floor(p * s.length))] };
}
// The lit leaves of a forest: the brighter part of the upper three quarters.
export function selectCanopy(src, W, H) {
  const [w, h] = gridSize(W, H), { px, L, q } = lumaGrid(src, w, h), lo = q(0.45), hi = Math.max(lo + 20, q(0.85)), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    const leaf = g > b * 1.05 || L[i] > 225 ? 1 : 0.35; // leaves in the light, or the light itself between them
    out[i] = smooth(lo, hi, L[i]) * leaf * (1 - smooth(0.6, 0.8, y / h)) * (b > r * 1.25 ? 0.2 : 1);
  }
  return packF(soften(out, w, h, 2), w, h);
}
// Everything under the sky, strongest near the skyline (the peak), weaker towards your feet.
export function selectPeak(src, W, H, sky = selectSky(src, W, H)) {
  if (!sky) return null;
  const { w, h } = sky, s = unpackGrid(sky), out = new Float32Array(w * h);
  for (let x = 0; x < w; x++) {
    let top = 0; while (top < h && s[top * w + x] > 127) top++;
    for (let y = 0; y < h; y++) out[y * w + x] = (1 - s[y * w + x] / 255) * (1 - 0.65 * smooth(0.35, 0.8, (y - top) / h));
  }
  return packF(out, w, h);
}
// Houses at night: all but the dark sky above them and the street at your feet.
export function selectFacade(src, W, H) {
  const [w, h] = gridSize(W, H), { L, q } = lumaGrid(src, w, h), top = L.subarray(0, w * 3).reduce((a, v) => a + v, 0) / (w * 3), dark = Math.max(30, Math.min(70, q(0.35) * 1.15), Math.min(90, top * 1.7 + 14)), out = new Float32Array(w * h).fill(1);
  soften(L, w, h, 1); // night skies are noisy
  const seen = new Uint8Array(w * h), stack = [], flat = i => { const x = i % w, y = (i / w) | 0; return L[i] < dark && (x === 0 || x === w - 1 || y === 0 || y === h - 1 || Math.abs(L[i + 1] - L[i - 1]) + Math.abs(L[i + w] - L[i - w]) < 9); };
  for (let x = 0; x < w; x++) if (flat(x)) { seen[x] = 1; stack.push(x); }
  while (stack.length) {
    const i = stack.pop(), x = i % w, y = (i / w) | 0;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h * 0.8 ? i + w : -1]) if (j >= 0 && j < w * h && !seen[j] && flat(j)) { seen[j] = 1; stack.push(j); }
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; out[i] = seen[i] ? 0 : 1 - 0.8 * smooth(0.72, 0.9, y / h); }
  return packF(soften(out, w, h, 1), w, h, 0.08);
}
// Small bright lamps and strings of lights, with some room around them for the glow.
export function selectLights(src, W, H) {
  const [w, h] = gridSize(W, H), c = makeCanvas(w * 4, h * 4), g = c.getContext('2d', { willReadFrequently: true }), out = new Float32Array(w * h);
  g.drawImage(src, 0, 0, w * 4, h * 4);
  const d = g.getImageData(0, 0, w * 4, h * 4).data, mean = new Float32Array(w * h);
  for (let y = 0; y < h * 4; y++) for (let x = 0; x < w * 4; x++) {
    const j = (y * w * 4 + x) * 4, m = Math.max(d[j], d[j + 1], d[j + 2]), k = (y >> 2) * w + (x >> 2);
    mean[k] += m / 16;
    if (m > 205 && d[j] >= d[j + 2] * 0.9) out[k] = Math.max(out[k], (m - 205) / 40);
  }
  c.width = c.height = 1;
  const wide = soften(Float32Array.from(mean), w, h, 5);
  for (let i = 0; i < out.length; i++) out[i] *= wide[i] < 150 ? 1 : 0.25; // a big lit window isn't a string of lights
  let n = 0; for (const v of out) n += v > 0.3;
  if (n < 4) return null;
  // grow each lamp by two cells
  const big = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
    big[y * w + x] = Math.max(big[y * w + x], out[Y * w + X] * (dx * dx + dy * dy > 5 ? 0.5 : 1));
  }
  return packF(soften(big, w, h, 1), w, h, 0);
}

// Trees and other growth under the sky (also dark winter woods), without the tapped object.
export function selectTrees(src, W, H, not = null) {
  const [w, h] = gridSize(W, H), { px, L } = lumaGrid(src, w, h), out = new Float32Array(w * h), sky = selectSky(src, W, H), s = sky && unpackGrid(sky);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    const grad = Math.abs(L[x < w - 1 ? i + 1 : i] - L[x ? i - 1 : i]) + Math.abs(L[y < h - 1 ? i + w : i] - L[y ? i - w : i]);
    const leaf = g > b * 1.04 && g >= r * 0.92 && L[i] > 12, wood = L[i] < 95 && grad > 7;
    out[i] = (leaf || wood) && !(s && s[i] > 127) ? 1 : 0;
  }
  soften(out, w, h, 2);
  for (let i = 0; i < out.length; i++) out[i] = smooth(0.4, 0.62, out[i]);
  if (not) { // leave the moving thing itself out, with a small margin
    const q = unpackGrid(not), n = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) n[y * w + x] = q[Math.min(not.h - 1, Math.floor(((y + 0.5) * not.h) / h)) * not.w + Math.min(not.w - 1, Math.floor(((x + 0.5) * not.w) / w))] / 255;
    soften(n, w, h, 2);
    for (let i = 0; i < out.length; i++) out[i] *= 1 - smooth(0.08, 0.3, n[i]);
  }
  return packF(soften(out, w, h, 1), w, h);
}
// The cut-out under a tap, small enough to keep with the edit.
export function packCutout(m, W, H, long = 192) {
  const k = long / Math.max(W, H), w = Math.max(4, Math.round(W * k)), h = Math.max(4, Math.round(H * k)), out = new Float32Array(w * h), n = new Float32Array(w * h);
  for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) { const i = Math.min(h - 1, ((y * h) / m.h) | 0) * w + Math.min(w - 1, ((x * w) / m.w) | 0); out[i] += m.data[y * m.w + x] / 255; n[i]++; }
  for (let i = 0; i < out.length; i++) out[i] = n[i] ? out[i] / n[i] : m.data[Math.min(m.h - 1, Math.floor((((i / w) | 0) + 0.5) * m.h / h)) * m.w + Math.min(m.w - 1, Math.floor(((i % w) + 0.5) * m.w / w))] / 255;
  return pack(w, h, Uint8Array.from(out, v => Math.round(clamp(v, 0, 1) * 255)));
}
// Which way did it move? Along its own long side; for a compact shape along the strongest
// straight line that passes it (a gondola's cable, a road); else level. Points to the emptier side.
export function streakAngle(src, W, H, grid) {
  const d = unpackGrid(grid), A = W / H; let n = 0, cx = 0, cy = 0, xx = 0, yy = 0, xy = 0, x0 = 1, x1 = 0, y0 = 1, y1 = 0;
  for (let y = 0; y < grid.h; y++) for (let x = 0; x < grid.w; x++) {
    if (d[y * grid.w + x] < 128) continue;
    const u = ((x + 0.5) / grid.w) * A, v = (y + 0.5) / grid.h; n++; cx += u; cy += v; xx += u * u; yy += v * v; xy += u * v;
    x0 = Math.min(x0, u / A); x1 = Math.max(x1, u / A); y0 = Math.min(y0, v); y1 = Math.max(y1, v);
  }
  if (!n) return { ang: 0, by: 'level' };
  cx /= n; cy /= n; xx = xx / n - cx * cx; yy = yy / n - cy * cy; xy = xy / n - cx * cy;
  const t = Math.hypot(xx - yy, 2 * xy), long = Math.sqrt((xx + yy + t) / Math.max(1e-9, xx + yy - t));
  let ang = (Math.atan2(2 * xy, xx - yy) * 90) / Math.PI, by = 'its long side';
  if (long < 1.7 || Math.abs(ang) > 50) {
    // straight lines within ±45°, voted for by every strong edge outside the object (Hough)
    const w = Math.round(W >= H ? 320 : 320 * A), h = Math.round(w / A), { L } = lumaGrid(src, w, h), R = Math.ceil(Math.hypot(w, h)), votes = new Float32Array(91 * (2 * R + 1));
    soften(L, w, h, 1); // thin lines are staircases: smooth them, then allow each edge ±8°
    const mx = 0.02, near = (x, y) => x / w > x0 - mx && x / w < x1 + mx && y / h > y0 - mx && y / h < y1 + mx;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x, gx = L[i + 1] - L[i - 1], gy = L[i + w] - L[i - w], m = Math.hypot(gx, gy);
      if (m < 10 || near(x, y)) continue;
      let a = (Math.atan2(gy, gx) * 180) / Math.PI - 90; while (a > 90) a -= 180; while (a <= -90) a += 180;
      if (Math.abs(a) > 45) continue;
      for (let k = Math.round(a) - 8; k <= Math.round(a) + 8; k++) { if (k < -45 || k > 45) continue; const q = (k * Math.PI) / 180; votes[(k + 45) * (2 * R + 1) + Math.round(y * Math.cos(q) - x * Math.sin(q)) + R]++; }
    }
    // only lines that run past the object: no further away than 1.2 times its size
    const size = Math.max((x1 - x0) * w, (y1 - y0) * h) * 1.2 + 6; let best = 0; ang = 0; by = 'level';
    for (let k = -45; k <= 45; k++) {
      const q = (k * Math.PI) / 180, r0 = (cy * h) * Math.cos(q) - (cx / A) * w * Math.sin(q);
      for (let r = Math.max(-R, Math.round(r0 - size)); r <= Math.min(R, Math.round(r0 + size)); r++) { const s = votes[(k + 45) * (2 * R + 1) + r + R] + 0.5 * ((votes[(k + 45) * (2 * R + 1) + r + R + 1] || 0) + (votes[(k + 45) * (2 * R + 1) + r + R - 1] || 0)); if (s > best) { best = s; if (s > w * 0.45) { ang = k; by = 'the line it follows'; } } }
    }
  }
  ang = Math.round(ang);
  if (cx / A > 0.5) ang = ang > 0 ? ang - 180 : ang + 180;
  return { ang, by };
}

export function selectSky(src, W, H) {
  const [w, h] = gridSize(W, H);
  const px = pixels(src, w, h);
  const L = new Float32Array(w * h), cand = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) L[i] = 0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx ? (mx - mn) / mx : 0;
    // (measured at the picture's edges too: a gap there let the "sky" run down past the mountains)
    const grad = Math.abs(L[x < w - 1 ? i + 1 : i] - L[x ? i - 1 : i]) + Math.abs(L[y < h - 1 ? i + w : i] - L[y ? i - w : i]);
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
