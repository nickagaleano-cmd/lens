// Creative layer of the editor: effects, frames, Instagram sizes and the
// sticker / text / drawing layers. Everything is drawn from the edit settings,
// with positions and sizes relative to the picture, so the screen preview and a
// full-resolution export look the same and stay re-editable forever.
import { makeCanvas, freeCanvas, fmtDate, clamp } from './util.js';
import { STICKERS } from './stickers.js';
import { fontCss, loadFont, fontReady } from './fonts.js';
import { kvGet, unpack } from './db.js';
import { settingsLine, presetName, idNumber } from './borders.js';

const MAX_AREA = 16.7e6; // iOS Safari canvas limit

// ============================================================ settings
export const SIZES = [
  { id: 'orig', name: 'Original', short: 'Original' },
  { id: 'post', name: 'Post 4:5', short: '4:5', w: 1080, h: 1350 },
  { id: 'square', name: 'Square 1:1', short: '1:1', w: 1080, h: 1080 },
  { id: 'story', name: 'Story · Reel 9:16', short: '9:16', w: 1080, h: 1920 },
  { id: 'land', name: 'Landscape 1.91:1', short: '1.91:1', w: 1080, h: 566 },
  { id: 'carousel', name: 'Carousel', short: 'Slides' },
];
export const sizeById = id => SIZES.find(s => s.id === id) || SIZES[0];
// Instagram pixel size of the whole canvas (a carousel is n slides side by side).
export function sizeDims(size) {
  if (size.id === 'carousel') return [1080 * size.n, size.ar === '1:1' ? 1080 : 1350];
  const s = sizeById(size.id);
  return s.w ? [s.w, s.h] : null;
}

export const FRAME_CATS = [['classic', 'Classic'], ['film', 'Film'], ['editorial', 'Editorial'], ['texture', 'Color & texture']];
// pad: border as a fraction of the photo's short side (or [top, right, bottom, left]).
// color: true when the colour picker changes it (ink: it colours the text/line, not the paper).
export const FRAMES = [
  { id: 'none', name: 'None', cat: 'classic', pad: 0 },
  { id: 'white', name: 'White', cat: 'classic', pad: 0.05, bg: '#fbfbf8', color: true },
  { id: 'black', name: 'Black', cat: 'classic', pad: 0.05, bg: '#0a0a0a', color: true },
  { id: 'thin', name: 'Thin', cat: 'classic', pad: 0.016, bg: '#fbfbf8', color: true },
  { id: 'thick', name: 'Thick', cat: 'classic', pad: 0.13, bg: '#fbfbf8', color: true },
  { id: 'rounded', name: 'Rounded', cat: 'classic', pad: 0.06, bg: '#fbfbf8', color: true, radius: 45 },
  { id: 'float', name: 'Floating', cat: 'classic', pad: 0.1, bg: '#e8e4dc', color: true, radius: 8, shadow: 60 },
  { id: 'polaroid', name: 'Polaroid', cat: 'film', pad: [0.06, 0.06, 0.27, 0.06], bg: '#f3f0e8', color: true },
  { id: 'instant', name: 'Instant', cat: 'film', pad: [0.09, 0.075, 0.25, 0.075], bg: '#fffdf7', color: true },
  { id: 'film35', name: '35mm strip', cat: 'film', pad: [0.13, 0.035, 0.13, 0.035], bg: '#100e0c' },
  { id: 'negative', name: 'Negative', cat: 'film', pad: [0.13, 0.035, 0.13, 0.035], bg: '#2e1708' },
  { id: 'contact', name: 'Contact sheet', cat: 'film', pad: [0.15, 0.42, 0.17, 0.42], bg: '#0d0d0d' },
  { id: 'magazine', name: 'Magazine', cat: 'editorial', pad: 0, ink: '#ffffff', color: true },
  { id: 'mat', name: 'Gallery mat', cat: 'editorial', pad: 0.2, bg: '#f4f1ea', color: true },
  { id: 'date', name: 'Date stamp', cat: 'editorial', pad: 0, ink: '#ff8a1f', color: true },
  { id: 'specs', name: 'Specs', cat: 'editorial', pad: [0.05, 0.05, 0.22, 0.05], bg: '#fbfbf8' },
  { id: 'paper', name: 'Paper', cat: 'texture', pad: 0.08, bg: '#f2ecdf', color: true },
  { id: 'linen', name: 'Linen', cat: 'texture', pad: 0.09, bg: '#e6dfd0', color: true },
  { id: 'gradient', name: 'Gradient', cat: 'texture', pad: 0.08, bg: '#ff7eb3', color: true },
  { id: 'blur', name: 'Blurred photo', cat: 'texture', pad: 0.09, shadow: 40 },
  { id: 'kraft', name: 'Scrapbook', cat: 'texture', pad: 0.1, bg: '#b98d5c', color: true },
  { id: 'neon', name: 'Neon', cat: 'texture', pad: 0.08, bg: '#0a0a12', ink: '#ff2fd0', color: true },
  { id: 'deckle', name: 'Deckle edge', cat: 'texture', pad: 0.09, bg: '#f6f1e4', color: true },
];
export const frameById = id => FRAMES.find(f => f.id === id) || FRAMES[0];
export const FRAME_COUNT = FRAMES.length - 1;

export const FX = [
  ['leak', 'Light leak'], ['dust', 'Dust'], ['burn', 'Film burn'], ['glow', 'Glow'],
  ['duo', 'Duotone'], ['glitch', 'Glitch'], ['halftone', 'Halftone'], ['motion', 'Motion blur'],
];
export const DUO_PAIRS = [['#1b1f5e', '#ff8fab'], ['#0b3d2e', '#f9e79f'], ['#2d0b4e', '#30e3ca'], ['#111111', '#ffcf33'], ['#3a0ca3', '#f72585'], ['#1d3557', '#f1faee']];
export const MOTION_DIRS = [['Sideways', 0], ['Up & down', 90], ['Diagonal', 45], ['Other diagonal', -45]];

export const hasFx = fx => FX.some(([k]) => fx[k] > 0);
export const isCreativeNeutral = e => !hasFx(e.fx) && e.frame.id === 'none' && e.size.id === 'orig' && !e.layers.length;

// ============================================================ small helpers
const rng = seed => { let a = (seed * 2654435761) >>> 0 || 1; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const hex = c => { const n = parseInt(c.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const rgba = (c, a) => { const [r, g, b] = hex(c); return `rgba(${r},${g},${b},${a})`; };
export const lumOf = c => { const [r, g, b] = hex(c); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; };
export const contrastInk = c => (lumOf(c) > 0.6 ? '#111111' : '#ffffff');
function shiftHue(c, deg) {
  let [r, g, b] = hex(c).map(v => v / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  let h = 0, s = 0;
  if (d) { s = d / (1 - Math.abs(2 * l - 1)); h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h *= 60; }
  return `hsl(${(h + deg + 360) % 360},${Math.round(s * 100)}%,${Math.round(l * 100)}%)`;
}
function roundRectPath(g, x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
const cover = (sw, sh, w, h, px = 0.5, py = 0.5) => {
  const s = Math.max(w / sw, h / sh), cw = w / s, ch = h / s;
  return [(sw - cw) * px, (sh - ch) * py, cw, ch];
};
// Fast blur that works in Safari (whose canvas `filter` does nothing): shrink, then grow.
export function blurred(src, W, H, amount = 32) {
  let cur = src, cw = src.width, ch = src.height;
  const target = Math.max(4, Math.round(Math.max(W, H) / amount));
  const tmp = [];
  while (Math.max(cw, ch) / 2 >= target) {
    cw = Math.max(1, Math.round(cw / 2)); ch = Math.max(1, Math.round(ch / 2));
    const c = makeCanvas(cw, ch), g = c.getContext('2d');
    g.imageSmoothingQuality = 'high'; g.drawImage(cur, 0, 0, cw, ch);
    tmp.push(c); cur = c;
  }
  const up = makeCanvas(Math.min(W, cw * 4), Math.min(H, ch * 4)), ug = up.getContext('2d');
  ug.imageSmoothingQuality = 'high'; ug.drawImage(cur, 0, 0, up.width, up.height);
  tmp.forEach(freeCanvas);
  return up;
}
const tile = new Map();
function noiseTile(kind, seed = 7) {
  if (tile.has(kind)) return tile.get(kind);
  const N = kind === 'linen' ? 96 : 192, c = makeCanvas(N, N), g = c.getContext('2d'), r = rng(seed);
  if (kind === 'linen') {
    for (let i = 0; i < N; i += 2) {
      g.fillStyle = `rgba(0,0,0,${0.03 + r() * 0.05})`; g.fillRect(0, i, N, 1);
      g.fillStyle = `rgba(255,255,255,${0.04 + r() * 0.06})`; g.fillRect(i, 0, 1, N);
    }
  } else {
    const img = g.createImageData(N, N);
    for (let i = 0; i < img.data.length; i += 4) { const v = r() * 255; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = kind === 'kraft' ? 34 : 22; }
    g.putImageData(img, 0, 0);
    g.strokeStyle = kind === 'kraft' ? 'rgba(60,35,10,.25)' : 'rgba(120,100,70,.18)'; g.lineWidth = 0.6;
    for (let i = 0; i < 40; i++) { const x = r() * N, y = r() * N, a = r() * Math.PI; g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + Math.cos(a) * 6, y + Math.sin(a) * 6 + 3, x + Math.cos(a) * 12, y + Math.sin(a) * 12); g.stroke(); }
  }
  tile.set(kind, c);
  return c;
}
function texture(g, kind, x, y, w, h, u) {
  const p = g.createPattern(noiseTile(kind), 'repeat');
  const k = Math.max(0.5, u / 900);
  p.setTransform?.(new DOMMatrix([k, 0, 0, k, 0, 0]));
  g.save(); g.fillStyle = p; g.fillRect(x, y, w, h); g.restore();
}

// ============================================================ effects
export function applyFx(src, fx, seed = 1) {
  if (!hasFx(fx)) return src;
  const W = src.width, H = src.height, L = Math.max(W, H);
  const c = makeCanvas(W, H), g = c.getContext('2d', { willReadFrequently: fx.duo > 0 });
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0);
  const snap = () => { const t = makeCanvas(W, H); t.getContext('2d').drawImage(c, 0, 0); return t; };
  if (fx.motion > 0) {
    const t = snap(), d = (fx.motion / 100) * 0.05 * L, a = ((fx.motionDir || 0) * Math.PI) / 180, n = 14;
    for (let i = 0; i < n; i++) {
      const o = (i / (n - 1) - 0.5) * d;
      g.globalAlpha = 1 / (i + 1);
      g.drawImage(t, Math.cos(a) * o, Math.sin(a) * o);
    }
    g.globalAlpha = 1; freeCanvas(t);
  }
  if (fx.glitch > 0) {
    const v = fx.glitch / 100, t = snap(), r = rng(seed * 7 + 3), dx = v * 0.014 * W;
    const ch = col => { const k = makeCanvas(W, H), kg = k.getContext('2d'); kg.drawImage(t, 0, 0); kg.globalCompositeOperation = 'multiply'; kg.fillStyle = col; kg.fillRect(0, 0, W, H); return k; };
    g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
    // one channel at a time keeps memory to three full-size canvases
    for (const [col, ox] of [['#ff0000', dx], ['#00ff00', 0], ['#0000ff', -dx]]) {
      const k = ch(col);
      g.globalCompositeOperation = 'lighter'; g.drawImage(k, ox, 0);
      freeCanvas(k);
    }
    g.globalCompositeOperation = 'source-over';
    freeCanvas(t);
    const t2 = snap(), bands = Math.round(3 + v * 12);
    for (let i = 0; i < bands; i++) {
      const y = r() * H, h = (0.008 + r() * 0.05) * H, sh = (r() - 0.5) * 0.16 * W * v;
      g.drawImage(t2, 0, y, W, h, sh, y, W, h);
      if (r() < 0.35) { g.globalCompositeOperation = 'screen'; g.fillStyle = r() < 0.5 ? 'rgba(0,255,255,.18)' : 'rgba(255,0,200,.18)'; g.fillRect(0, y, W, h); g.globalCompositeOperation = 'source-over'; }
    }
    freeCanvas(t2);
  }
  if (fx.duo > 0) {
    const [A, B] = DUO_PAIRS[fx.duoPair || 0].map(hex), a = fx.duo / 100;
    const img = g.getImageData(0, 0, W, H), p = img.data;
    const lut = new Uint8ClampedArray(256 * 3);
    for (let i = 0; i < 256; i++) { const l = i / 255; for (let k = 0; k < 3; k++) lut[i * 3 + k] = A[k] + (B[k] - A[k]) * l; }
    for (let i = 0; i < p.length; i += 4) {
      const l = Math.min(255, (0.2126 * p[i] + 0.7152 * p[i + 1] + 0.0722 * p[i + 2]) | 0) * 3;
      p[i] += (lut[l] - p[i]) * a; p[i + 1] += (lut[l + 1] - p[i + 1]) * a; p[i + 2] += (lut[l + 2] - p[i + 2]) * a;
    }
    g.putImageData(img, 0, 0);
  }
  if (fx.halftone > 0) {
    const cell = Math.max(3, W * 0.011), cols = Math.ceil(W / cell), rows = Math.ceil(H / cell);
    const sm = makeCanvas(cols, rows), sg = sm.getContext('2d', { willReadFrequently: true });
    sg.imageSmoothingQuality = 'high'; sg.drawImage(c, 0, 0, cols, rows);
    const d = sg.getImageData(0, 0, cols, rows).data;
    const t = makeCanvas(W, H), tg = t.getContext('2d');
    tg.fillStyle = '#f7f3ea'; tg.fillRect(0, 0, W, H);
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      const i = (y * cols + x) * 4, l = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
      const rad = cell * 0.62 * Math.sqrt(1 - l * 0.92);
      if (rad < 0.3) continue;
      tg.fillStyle = `rgb(${d[i] * 0.8 | 0},${d[i + 1] * 0.8 | 0},${d[i + 2] * 0.8 | 0})`;
      tg.beginPath(); tg.arc((x + 0.5) * cell + (y % 2 ? cell / 2 : 0), (y + 0.5) * cell, rad, 0, Math.PI * 2); tg.fill();
    }
    g.globalAlpha = fx.halftone / 100; g.drawImage(t, 0, 0); g.globalAlpha = 1;
    freeCanvas(t); freeCanvas(sm);
  }
  if (fx.glow > 0) {
    const sw = Math.max(8, Math.round(W / 12)), sh = Math.max(8, Math.round(H / 12));
    const sm = makeCanvas(sw, sh), sg = sm.getContext('2d', { willReadFrequently: true });
    sg.imageSmoothingQuality = 'high'; sg.drawImage(c, 0, 0, sw, sh);
    const img = sg.getImageData(0, 0, sw, sh), p = img.data;
    for (let i = 0; i < p.length; i += 4) {
      const l = (0.2126 * p[i] + 0.7152 * p[i + 1] + 0.0722 * p[i + 2]) / 255, k = Math.pow(clamp((l - 0.5) / 0.5, 0, 1), 1.4);
      p[i] *= k; p[i + 1] *= k; p[i + 2] *= k;
    }
    sg.putImageData(img, 0, 0);
    const b = blurred(sm, sw, sh, 6);
    g.globalCompositeOperation = 'screen';
    g.globalAlpha = Math.min(1, (fx.glow / 100) * 1.4); g.drawImage(b, 0, 0, W, H);
    g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
    freeCanvas(sm); freeCanvas(b);
  }
  if (fx.leak > 0) {
    const r = rng(seed * 13 + 1), a = (fx.leak / 100) * 0.85;
    const cols = [[255, 120, 40], [255, 60, 110], [255, 200, 70], [255, 90, 30]];
    g.globalCompositeOperation = 'screen';
    for (let i = 0; i < 3; i++) {
      const side = r() < 0.5 ? -0.12 : 1.12, x = (side + (r() - 0.5) * 0.2) * W, y = r() * H, rad = (0.45 + r() * 0.45) * L, [cr, cg, cb] = cols[(r() * cols.length) | 0];
      const gr = g.createRadialGradient(x, y, 0, x, y, rad);
      gr.addColorStop(0, `rgba(${cr},${cg},${cb},${a})`); gr.addColorStop(0.45, `rgba(${cr},${cg * 0.6 | 0},${cb},${a * 0.45})`); gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr; g.fillRect(0, 0, W, H);
    }
    g.globalCompositeOperation = 'source-over';
  }
  if (fx.burn > 0) {
    const r = rng(seed * 17 + 5), a = fx.burn / 100, right = r() < 0.5, x0 = right ? W * 1.02 : -W * 0.02;
    g.globalCompositeOperation = 'screen';
    for (let i = 0; i < 5; i++) {
      const x = x0 + (right ? -1 : 1) * r() * 0.12 * W, y = (0.1 + r() * 0.8) * H, rad = (0.2 + r() * 0.35) * L * (0.5 + a * 0.7);
      const gr = g.createRadialGradient(x, y, 0, x, y, rad);
      gr.addColorStop(0, `rgba(255,250,220,${a})`); gr.addColorStop(0.25, `rgba(255,170,40,${a * 0.9})`); gr.addColorStop(0.6, `rgba(220,40,10,${a * 0.55})`); gr.addColorStop(1, 'rgba(80,0,0,0)');
      g.fillStyle = gr; g.fillRect(0, 0, W, H);
    }
    g.globalCompositeOperation = 'source-over';
  }
  if (fx.dust > 0) {
    const r = rng(seed * 31 + 11), n = Math.round((fx.dust / 100) * 260);
    for (let i = 0; i < n; i++) {
      const x = r() * W, y = r() * H, s = (0.0005 + r() * r() * 0.003) * L, light = r() < 0.75;
      g.fillStyle = light ? `rgba(255,255,250,${0.35 + r() * 0.5})` : `rgba(20,15,10,${0.3 + r() * 0.4})`;
      g.beginPath(); g.ellipse(x, y, s, s * (0.5 + r() * 0.5), r() * 3, 0, Math.PI * 2); g.fill();
    }
    g.lineCap = 'round';
    for (let i = 0; i < n / 14; i++) {
      const x = r() * W, y = r() * H, len = (0.015 + r() * 0.05) * L, a = r() * Math.PI * 2;
      g.strokeStyle = `rgba(255,255,250,${0.25 + r() * 0.4})`; g.lineWidth = Math.max(0.6, 0.0011 * L);
      g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + Math.cos(a + 1) * len * 0.6, y + Math.sin(a + 1) * len * 0.6, x + Math.cos(a) * len, y + Math.sin(a) * len); g.stroke();
    }
    if (fx.dust > 45) for (let i = 0; i < 2; i++) { const x = r() * W; g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(x, 0, Math.max(1, 0.0008 * L), H); }
  }
  return c;
}

// ============================================================ frames
const padsOf = (F, f, u) => {
  const p = Array.isArray(F.pad) ? F.pad : [F.pad, F.pad, F.pad, F.pad], k = (f.size ?? 100) / 100;
  return p.map(v => v * u * k);
};
const frameColor = (F, f) => (F.color && f.color) || F.bg || '#ffffff';
const inkColor = (F, f) => (F.color && f.color) || F.ink || '#ffffff';

// Draws background + frame + photo in a W×H canvas; the photo goes in `win`.
// drawPhoto(g, rect) paints the photo into a rectangle.
function paintFrame(g, W, H, win, F, f, drawPhoto, photo, info) {
  const u = Math.min(win.w, win.h) || 1, col = frameColor(F, f);
  const radius = ((f.radius ?? F.radius ?? 0) / 100) * 0.16 * u;
  const shadow = f.shadow ?? F.shadow ?? 0;
  g.save();
  // ---- background
  if (F.id === 'blur') {
    const b = blurred(photo, W, H, 24), [sx, sy, sw, sh] = cover(b.width, b.height, W, H);
    g.drawImage(b, sx, sy, sw, sh, 0, 0, W, H); freeCanvas(b);
    g.fillStyle = 'rgba(0,0,0,.12)'; g.fillRect(0, 0, W, H);
  } else if (F.id === 'gradient') {
    const gr = g.createLinearGradient(0, 0, W, H);
    gr.addColorStop(0, col); gr.addColorStop(1, shiftHue(col, 55));
    g.fillStyle = gr; g.fillRect(0, 0, W, H);
  } else if (F.id === 'deckle') {
    g.fillStyle = '#1c1b19'; g.fillRect(0, 0, W, H);
    const r = rng(info.seed + 3), e = u * 0.018, step = u * 0.012;
    g.beginPath();
    const edge = (x0, y0, x1, y1) => { const n = Math.max(2, Math.round(Math.hypot(x1 - x0, y1 - y0) / step)); for (let i = 0; i <= n; i++) { const t = i / n; g.lineTo(x0 + (x1 - x0) * t + (r() - 0.5) * e * 0.6, y0 + (y1 - y0) * t + (r() - 0.5) * e * 0.6); } };
    g.moveTo(e, e); edge(e, e, W - e, e); edge(W - e, e, W - e, H - e); edge(W - e, H - e, e, H - e); edge(e, H - e, e, e);
    g.closePath(); g.fillStyle = col; g.fill();
    texture(g, 'paper', 0, 0, W, H, u);
  } else if (F.bg || F.color) {
    g.fillStyle = col; g.fillRect(0, 0, W, H);
    if (F.id === 'paper') texture(g, 'paper', 0, 0, W, H, u);
    if (F.id === 'linen') texture(g, 'linen', 0, 0, W, H, u);
    if (F.id === 'kraft') texture(g, 'kraft', 0, 0, W, H, u);
    if (F.id === 'instant') { const gr = g.createLinearGradient(0, 0, W, H); gr.addColorStop(0, 'rgba(255,255,255,.5)'); gr.addColorStop(1, 'rgba(0,0,0,.05)'); g.fillStyle = gr; g.fillRect(0, 0, W, H); }
  }
  // ---- under the photo
  if (F.id === 'film35' || F.id === 'negative') drawSprockets(g, W, H, win, u, F.id === 'negative' ? '#e9a46a' : '#e7e1d4');
  if (F.id === 'mat') drawMat(g, W, H, win, u, col);
  if (F.id === 'contact') drawContact(g, W, H, win, u, drawPhoto, info);
  if (F.id === 'neon') {
    const ink = inkColor(F, f), gap = u * 0.022;
    g.save(); g.strokeStyle = ink; g.shadowColor = ink; g.lineWidth = u * 0.009;
    for (const blur of [u * 0.06, u * 0.025]) { g.shadowBlur = blur; roundRectPath(g, win.x - gap, win.y - gap, win.w + gap * 2, win.h + gap * 2, radius + gap); g.stroke(); }
    g.shadowBlur = 0; g.strokeStyle = 'rgba(255,255,255,.85)'; g.lineWidth = u * 0.003; g.stroke();
    g.restore();
  }
  // ---- the photo (rounded corners, shadow)
  if (shadow > 0) {
    g.save();
    g.shadowColor = `rgba(0,0,0,${0.22 + (shadow / 100) * 0.38})`;
    g.shadowBlur = (shadow / 100) * 0.07 * u; g.shadowOffsetY = (shadow / 100) * 0.025 * u;
    g.fillStyle = '#000'; roundRectPath(g, win.x, win.y, win.w, win.h, radius); g.fill();
    g.restore();
  }
  g.save();
  if (radius > 0) { roundRectPath(g, win.x, win.y, win.w, win.h, radius); g.clip(); }
  if (F.id === 'negative') drawNegative(g, win, drawPhoto);
  else drawPhoto(g, win);
  if (F.id === 'instant' || F.id === 'polaroid') { // slight inset shade
    const gr = g.createLinearGradient(win.x, win.y, win.x, win.y + win.h * 0.12);
    gr.addColorStop(0, 'rgba(0,0,0,.10)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(win.x, win.y, win.w, win.h);
  }
  g.restore();
  // ---- on top
  if (F.id === 'polaroid') {
    g.fillStyle = '#8b867c';
    g.font = fontReady('caveat') ? fontCss('caveat', u * 0.075) : `italic ${u * 0.045}px Georgia, serif`;
    g.textAlign = 'right'; g.textBaseline = 'middle';
    g.fillText(fmtDate(info.rec.created, false), win.x + win.w - u * 0.02, win.y + win.h + (H - win.y - win.h) * 0.5);
  }
  if (F.id === 'instant') {
    g.fillStyle = 'rgba(0,0,0,.18)'; g.font = `600 ${u * 0.028}px ui-monospace, Menlo, monospace`;
    g.textAlign = 'right'; g.textBaseline = 'middle';
    g.fillText('lens · instant', win.x + win.w, win.y + win.h + (H - win.y - win.h) * 0.62);
  }
  if (F.id === 'film35' || F.id === 'negative') drawFilmText(g, W, H, win, u, info, F.id === 'negative');
  if (F.id === 'kraft') drawTapes(g, win, u, info.seed);
  if (F.id === 'specs') drawSpecs(g, W, H, win, u, info);
  if (F.id === 'magazine') drawMagazine(g, W, H, u, inkColor(F, f), (f.size ?? 100) / 100, info);
  if (F.id === 'date') drawDate(g, win, u, inkColor(F, f), (f.size ?? 100) / 100, info);
  g.restore();
}

function drawSprockets(g, W, H, win, u, col) {
  const holeW = u * 0.032, holeH = u * 0.048, gap = u * 0.072, r = u * 0.008;
  g.fillStyle = col;
  const t = win.y, b = H - win.y - win.h;
  for (const y of [t * 0.42 - holeH / 2, win.y + win.h + b * 0.58 - holeH / 2]) {
    for (let x = gap / 2; x < W - holeW; x += gap) { roundRectPath(g, x, y, holeW, holeH, r); g.fill(); }
  }
}
function drawFilmText(g, W, H, win, u, info, neg) {
  const n = idNumber(info.rec.id);
  g.fillStyle = neg ? '#ffb37a' : '#e8963a';
  g.font = `600 ${u * 0.026}px ui-monospace, Menlo, monospace`;
  g.textBaseline = 'middle';
  g.textAlign = 'left'; g.fillText(neg ? 'LENS NEG 200' : 'LENS 400', win.x + u * 0.02, win.y * 0.86);
  g.textAlign = 'right'; g.fillText(`▸ ${n}`, win.x + win.w - u * 0.02, win.y * 0.86);
  g.textAlign = 'center'; g.fillText(`${n}      ${n}A`, win.x + win.w / 2, win.y + win.h + (H - win.y - win.h) * 0.14);
}
function drawNegative(g, win, drawPhoto) {
  const w = Math.max(1, Math.round(win.w)), h = Math.max(1, Math.round(win.h)), t = makeCanvas(w, h), tg = t.getContext('2d');
  drawPhoto(tg, { x: 0, y: 0, w, h });
  tg.globalCompositeOperation = 'difference'; tg.fillStyle = '#fff'; tg.fillRect(0, 0, w, h);
  tg.globalCompositeOperation = 'multiply'; tg.fillStyle = '#ff9b55'; tg.fillRect(0, 0, w, h);
  g.drawImage(t, win.x, win.y, win.w, win.h); freeCanvas(t);
}
function drawMat(g, W, H, win, u, col) {
  const band = u * 0.04;
  g.fillStyle = '#2a2420'; g.fillRect(0, 0, W, band); g.fillRect(0, H - band, W, band); g.fillRect(0, 0, band, H); g.fillRect(W - band, 0, band, H);
  g.strokeStyle = 'rgba(255,255,255,.12)'; g.lineWidth = u * 0.004; g.strokeRect(band * 0.6, band * 0.6, W - band * 1.2, H - band * 1.2);
  const bev = u * 0.012;
  g.fillStyle = lumOf(col) > 0.5 ? '#ffffff' : 'rgba(255,255,255,.35)';
  g.fillRect(win.x - bev, win.y - bev, win.w + bev * 2, win.h + bev * 2);
  g.fillStyle = 'rgba(0,0,0,.10)'; g.fillRect(win.x - bev, win.y + win.h, win.w + bev * 2, bev); g.fillRect(win.x + win.w, win.y - bev, bev, win.h + bev * 2);
}
function drawContact(g, W, H, win, u, drawPhoto, info) {
  const gap = u * 0.05, n = idNumber(info.rec.id);
  for (const dir of [-1, 1]) {
    const r = { x: win.x + dir * (win.w + gap), y: win.y, w: win.w, h: win.h };
    g.save(); g.beginPath(); g.rect(0, 0, W, H); g.clip();
    drawPhoto(g, r); g.fillStyle = 'rgba(0,0,0,.45)'; g.fillRect(r.x, r.y, r.w, r.h);
    g.restore();
  }
  g.fillStyle = '#e8963a'; g.font = `600 ${u * 0.04}px ui-monospace, Menlo, monospace`; g.textBaseline = 'middle'; g.textAlign = 'center';
  [-1, 0, 1].forEach(k => g.fillText(k ? `${n + k}` : `${n} ▸`, win.x + win.w / 2 + k * (win.w + gap), win.y * 0.55));
  g.textAlign = 'left'; g.fillText('LENS 400 · CONTACT', win.x - win.w * 0.6, H - (H - win.y - win.h) * 0.45);
  // red grease-pencil mark around the chosen frame
  const r = rng(info.seed + 9), m = u * 0.035;
  g.strokeStyle = 'rgba(230,30,40,.92)'; g.lineWidth = u * 0.018; g.lineCap = 'round'; g.lineJoin = 'round';
  for (let pass = 0; pass < 2; pass++) {
    const j = () => (r() - 0.5) * u * 0.025;
    g.beginPath();
    g.moveTo(win.x - m + j(), win.y - m + j()); g.lineTo(win.x + win.w + m + j(), win.y - m + j());
    g.lineTo(win.x + win.w + m + j(), win.y + win.h + m + j()); g.lineTo(win.x - m + j(), win.y + win.h + m + j()); g.closePath(); g.stroke();
  }
}
function drawTapes(g, win, u, seed) {
  const r = rng(seed + 21);
  for (const [cx, cy, a] of [[win.x + win.w * 0.12, win.y, -0.55], [win.x + win.w * 0.88, win.y, 0.55], [win.x + win.w * 0.5, win.y + win.h, 0.05]]) {
    if (cy === win.y + win.h && r() < 0.4) continue;
    g.save(); g.translate(cx, cy); g.rotate(a + (r() - 0.5) * 0.15);
    const w = u * 0.3, h = u * 0.085;
    g.fillStyle = 'rgba(243,231,201,.82)'; g.fillRect(-w / 2, -h / 2, w, h);
    g.fillStyle = 'rgba(255,255,255,.25)'; g.fillRect(-w / 2, -h / 2, w, h * 0.25);
    g.restore();
  }
}
function drawSpecs(g, W, H, win, u, { e, rec, dims }) {
  const m = rec.meta || {};
  const x0 = win.x, x1 = win.x + win.w, y0 = win.y + win.h, band = H - y0;
  g.textBaseline = 'alphabetic'; g.fillStyle = '#151515';
  g.font = `700 ${u * 0.045}px -apple-system, "SF Pro Display", system-ui, sans-serif`;
  g.textAlign = 'left';
  g.fillText(e.preset ? `Lens · ${presetName(e.preset)} ${e.strength}` : 'Lens', x0, y0 + band * 0.36);
  g.textAlign = 'right'; g.font = `500 ${u * 0.03}px -apple-system, system-ui, sans-serif`;
  g.fillText(fmtDate(rec.created), x1, y0 + band * 0.36);
  g.textAlign = 'left'; g.fillStyle = '#6d6a64'; g.font = `500 ${u * 0.028}px ui-monospace, Menlo, monospace`;
  const cam = m.imported ? 'IMPORTED' : `${m.facing === 'user' ? 'FRONT' : 'BACK'}${m.lens === 'ultra' ? ' ULTRA WIDE' : ''}`;
  const zoom = m.zoom ? `${(+m.zoom).toFixed(1)}×` : '—';
  g.fillText(`${zoom} · ${m.aspect || 'free'} · ${dims[0]}×${dims[1]} · ${cam}`, x0, y0 + band * 0.6);
  g.fillText(settingsLine(e).toUpperCase(), x0, y0 + band * 0.8);
}
function drawMagazine(g, W, H, u, ink, k, { rec, seed }) {
  const d = new Date(rec.created);
  const month = d.toLocaleDateString('en', { month: 'long' }).toUpperCase();
  g.save();
  g.fillStyle = ink; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
  g.shadowColor = 'rgba(0,0,0,.28)'; g.shadowBlur = u * 0.02;
  let fs = W * 0.3 * k;
  g.font = fontReady('abrilfatface') ? fontCss('abrilfatface', fs) : `900 ${fs}px Didot, "Bodoni 72", Georgia, serif`;
  const tw = g.measureText('LENS').width; if (tw > W * 0.86) { fs *= (W * 0.86) / tw; g.font = g.font.replace(/[\d.]+px/, `${fs}px`); }
  g.fillText('LENS', W / 2, H * 0.03 + fs * 0.82);
  g.font = `700 ${u * 0.026 * k}px -apple-system, system-ui, sans-serif`;
  g.fillText(`ISSUE ${idNumber(rec.id, 48)} · ${month} ${d.getFullYear()}`, W / 2, H * 0.03 + fs * 0.98);
  g.textAlign = 'left';
  const x = W * 0.06; let y = H * 0.7;
  g.font = `800 ${u * 0.06 * k}px -apple-system, "SF Pro Display", system-ui, sans-serif`;
  g.fillText('THE PHOTO', x, y); y += u * 0.065 * k; g.fillText('ISSUE', x, y); y += u * 0.05 * k;
  g.font = `500 ${u * 0.032 * k}px Georgia, serif`;
  g.fillText('Moments worth keeping', x, y); y += u * 0.042 * k;
  g.fillText('+ the light that made them', x, y);
  g.shadowBlur = 0;
  // barcode
  const r = rng(seed + 33), bw = u * 0.16 * k, bh = u * 0.08 * k, bx = W - x - bw, by = H - u * 0.06 - bh;
  g.fillStyle = '#fff'; g.fillRect(bx - u * 0.01, by - u * 0.01, bw + u * 0.02, bh + u * 0.035);
  g.fillStyle = '#111';
  for (let px = 0; px < bw;) { const w = (1 + ((r() * 3) | 0)) * bw * 0.012; if (r() > 0.35) g.fillRect(bx + px, by, w, bh); px += w + bw * 0.012; }
  g.font = `500 ${u * 0.016 * k}px ui-monospace, Menlo, monospace`; g.textAlign = 'center';
  g.fillText(String(rec.created).slice(-12), bx + bw / 2, by + bh + u * 0.018);
  g.restore();
}
function drawDate(g, win, u, ink, k, { rec }) {
  const d = new Date(rec.created), p = n => String(n).padStart(2, '0');
  const txt = `'${String(d.getFullYear()).slice(2)} ${p(d.getMonth() + 1)} ${p(d.getDate())}`;
  g.save();
  g.font = fontReady('spacemono') ? fontCss('spacemono', u * 0.055 * k) : `700 ${u * 0.055 * k}px ui-monospace, Menlo, monospace`;
  g.textAlign = 'right'; g.textBaseline = 'alphabetic';
  g.fillStyle = ink; g.shadowColor = ink; g.shadowBlur = u * 0.02;
  const x = win.x + win.w - u * 0.06, y = win.y + win.h - u * 0.06;
  g.globalAlpha = 0.92; g.fillText(txt, x, y); g.shadowBlur = u * 0.006; g.fillText(txt, x, y);
  g.restore();
}

// ============================================================ composition
// photo (effects already applied) → framed, sized canvas. out: [W, H] to force
// a pixel size (Instagram exports); otherwise the photo's own resolution.
export function composeBase(photo, e, rec, dims, { out = null, seed = 1 } = {}) {
  const F = frameById(e.frame.id), f = e.frame, size = e.size;
  const pw = photo.width, ph = photo.height;
  const info = { e, rec, dims, seed };
  const natural = () => {
    if (F.id === 'none') return photo;
    const u = Math.min(pw, ph), [t, r, b, l] = padsOf(F, f, u);
    const cw = pw + l + r, ch = ph + t + b, k = Math.min(1, Math.sqrt(MAX_AREA / (cw * ch)));
    const c = makeCanvas(cw * k, ch * k), g = c.getContext('2d');
    g.imageSmoothingQuality = 'high'; g.scale(k, k);
    paintFrame(g, cw, ch, { x: l, y: t, w: pw, h: ph }, F, f, (gg, rc) => gg.drawImage(photo, rc.x, rc.y, rc.w, rc.h), photo, info);
    return c;
  };
  const ig = sizeDims(size);
  if (!ig) return natural();
  // canvas size: forced, or the Instagram shape at the photo's own resolution
  let W, H;
  if (out) [W, H] = out;
  else {
    const a = ig[0] / ig[1], L = Math.max(pw, ph) * (size.id === 'carousel' ? Math.min(size.n, 3) : 1);
    if (a >= 1) { W = L; H = L / a; } else { H = L; W = L * a; }
    const k = Math.min(1, Math.sqrt(MAX_AREA / (W * H)));
    W = Math.round(W * k); H = Math.round(H * k);
  }
  const c = makeCanvas(W, H), g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  if (size.fit === 'fit') {
    if (size.bg === 'color') { g.fillStyle = size.color; g.fillRect(0, 0, W, H); }
    else { const b = blurred(photo, W, H, 28), [sx, sy, sw, sh] = cover(b.width, b.height, W, H); g.drawImage(b, sx, sy, sw, sh, 0, 0, W, H); freeCanvas(b); g.fillStyle = 'rgba(0,0,0,.08)'; g.fillRect(0, 0, W, H); }
    const card = natural(), m = F.id === 'none' ? 0 : 0.06 * Math.min(W, H);
    const s = Math.min((W - 2 * m) / card.width, (H - 2 * m) / card.height), cw = card.width * s, ch = card.height * s;
    if (F.id !== 'none') { g.save(); g.shadowColor = 'rgba(0,0,0,.35)'; g.shadowBlur = Math.min(W, H) * 0.04; g.shadowOffsetY = Math.min(W, H) * 0.012; g.fillStyle = '#000'; g.fillRect((W - cw) / 2, (H - ch) / 2, cw, ch); g.restore(); }
    g.drawImage(card, (W - cw) / 2, (H - ch) / 2, cw, ch);
    if (card !== photo) freeCanvas(card);
    return c;
  }
  // fill: the frame fills the canvas, the photo covers its window (pan with px/py)
  const u0 = Math.min(W, H), [t, r, b, l] = F.id === 'none' ? [0, 0, 0, 0] : padsOf(F, f, u0 * 0.92);
  const win = { x: l, y: t, w: Math.max(1, W - l - r), h: Math.max(1, H - t - b) };
  const drawPhoto = (gg, rc) => { const [sx, sy, sw, sh] = cover(pw, ph, rc.w, rc.h, size.px, size.py); gg.drawImage(photo, sx, sy, sw, sh, rc.x, rc.y, rc.w, rc.h); };
  if (F.id === 'none') drawPhoto(g, win);
  else paintFrame(g, W, H, win, F, f, drawPhoto, photo, info);
  return c;
}

// Where the whole photo sits in the finished canvas (0–1 units; may stick out
// when Fill crops it). Used to keep stickers on the same spot of the photo when
// the frame or the Instagram size changes.
export function photoRect(e, pw, ph) {
  const F = frameById(e.frame.id), f = e.frame, size = e.size;
  const natural = () => {
    if (F.id === 'none') return { W: pw, H: ph, r: { x: 0, y: 0, w: pw, h: ph } };
    const [t, r, b, l] = padsOf(F, f, Math.min(pw, ph));
    return { W: pw + l + r, H: ph + t + b, r: { x: l, y: t, w: pw, h: ph } };
  };
  const ig = sizeDims(size);
  if (!ig) { const n = natural(); return { x: n.r.x / n.W, y: n.r.y / n.H, w: n.r.w / n.W, h: n.r.h / n.H }; }
  const [W, H] = ig;
  if (size.fit === 'fit') {
    const n = natural(), m = F.id === 'none' ? 0 : 0.06 * Math.min(W, H), k = Math.min((W - 2 * m) / n.W, (H - 2 * m) / n.H);
    const ox = (W - n.W * k) / 2, oy = (H - n.H * k) / 2;
    return { x: (ox + n.r.x * k) / W, y: (oy + n.r.y * k) / H, w: (n.r.w * k) / W, h: (n.r.h * k) / H };
  }
  const [t, r, b, l] = F.id === 'none' ? [0, 0, 0, 0] : padsOf(F, f, Math.min(W, H) * 0.92);
  const ww = W - l - r, wh = H - t - b, k = Math.max(ww / pw, wh / ph), dw = pw * k, dh = ph * k;
  return { x: (l - (dw - ww) * size.px) / W, y: (t - (dh - wh) * size.py) / H, w: dw / W, h: dh / H };
}
export function remapLayers(layers, a, b) {
  for (const L of layers) {
    L.x = b.x + ((L.x - a.x) * b.w) / a.w;
    L.y = b.y + ((L.y - a.y) * b.h) / a.h;
    L.s = (L.s * b.w) / a.w;
  }
}

// Splits a carousel canvas into n equal slides (seamless when swiped).
export function splitSlides(c, n) {
  const w = c.width / n;
  return Array.from({ length: n }, (_, i) => {
    const s = makeCanvas(Math.round(w), c.height);
    s.getContext('2d').drawImage(c, i * w, 0, w, c.height, 0, 0, s.width, s.height);
    return s;
  });
}

// Fit a finished picture into an Instagram shape without cropping.
export function fitInto(src, W, H, size) {
  const c = makeCanvas(W, H), g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  if (size?.bg === 'color') { g.fillStyle = size.color; g.fillRect(0, 0, W, H); }
  else { const b = blurred(src, W, H, 28), [sx, sy, sw, sh] = cover(b.width, b.height, W, H); g.drawImage(b, sx, sy, sw, sh, 0, 0, W, H); freeCanvas(b); g.fillStyle = 'rgba(0,0,0,.08)'; g.fillRect(0, 0, W, H); }
  const s = Math.min(W / src.width, H / src.height);
  g.drawImage(src, (W - src.width * s) / 2, (H - src.height * s) / 2, src.width * s, src.height * s);
  return c;
}

// Instagram's interface over a Story / Reel (1080×1920): keep text out of these.
export const SAFE = {
  story: { top: 250 / 1920, bottom: 340 / 1920, right: 0 },
  reel: { top: 220 / 1920, bottom: 420 / 1920, right: 120 / 1080 },
};

// ============================================================ layers
// A layer: { id, type: 'sticker'|'text'|'draw'|'image', x, y (centre, 0–1 of the
// canvas), s (size: fraction of the canvas width), r (radians), o (opacity) … }.
const rasters = new Map(); // `${key}|${px}` → Image
const pending = new Map();
let onAsset = null;
export const setAssetListener = fn => { onAsset = fn; };
const bucket = px => (px <= 192 ? 192 : px <= 384 ? 384 : px <= 768 ? 768 : px <= 1536 ? 1536 : 3072);
function loadImg(url) { return new Promise((res, rej) => { const i = new Image(); i.decoding = 'async'; i.onload = () => res(i); i.onerror = rej; i.src = url; }); }
export function stickerRaster(key, px) {
  const b = bucket(px), id = `${key}|${b}`;
  if (rasters.has(id)) return rasters.get(id);
  if (!pending.has(id) && STICKERS[key]) {
    const src = STICKERS[key];
    const vb = src.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/), ar = vb ? vb[2] / vb[1] : 1;
    const sized = src.replace(/width="[\d.]+" height="[\d.]+"/, `width="${b}" height="${Math.round(b * ar)}"`);
    const url = URL.createObjectURL(new Blob([sized], { type: 'image/svg+xml' }));
    pending.set(id, loadImg(url).then(img => { rasters.set(id, img); onAsset?.(); return img; }).catch(() => null).finally(() => URL.revokeObjectURL(url)));
  }
  // meanwhile: any loaded size of this sticker
  for (const bb of [3072, 1536, 768, 384, 192]) { const r = rasters.get(`${key}|${bb}`); if (r) return r; }
  return null;
}
export function stickerAspect(key) {
  const vb = STICKERS[key]?.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
  return vb ? vb[2] / vb[1] : 1;
}
const assets = new Map(); // cut-out stickers: id → ImageBitmap
export function assetImage(id) {
  if (assets.has(id)) return assets.get(id);
  if (!pending.has('a:' + id)) {
    pending.set('a:' + id, kvGet('cut:' + id, null).then(p => (p ? createImageBitmap(unpack(p)) : null))
      .then(b => { if (b) { assets.set(id, b); onAsset?.(); } return b; }).catch(() => null));
  }
  return null;
}
export const rememberAsset = (id, bmp) => assets.set(id, bmp);
export const assetAspect = (l) => (l.ar || 1);

// Everything the layers need, loaded (fonts, stickers at this size, cut-outs).
export async function preloadLayers(e, W) {
  const jobs = [];
  for (const l of e.layers) {
    if (l.type === 'text') jobs.push(loadFont(l.font));
    if (l.type === 'sticker') { stickerRaster(l.key, l.s * W); const p = pending.get(`${l.key}|${bucket(l.s * W)}`); if (p) jobs.push(p); }
    if (l.type === 'image') { assetImage(l.asset); const p = pending.get('a:' + l.asset); if (p) jobs.push(p); }
  }
  const F = e.frame.id;
  if (F === 'magazine') jobs.push(loadFont('abrilfatface'));
  if (F === 'polaroid') jobs.push(loadFont('caveat'));
  if (F === 'date') jobs.push(loadFont('spacemono'));
  await Promise.all(jobs);
}

// ---- text
const measureCtx = makeCanvas(8, 8).getContext('2d');
export function textLayout(l, W) {
  const fs = Math.max(4, l.s * W), g = measureCtx;
  g.font = fontCss(l.font, fs);
  const lines = String(l.text || ' ').split('\n');
  const lh = fs * 1.18, widths = lines.map(s => g.measureText(s || ' ').width);
  const padX = l.pill ? fs * 0.42 : fs * 0.08, padY = l.pill ? fs * 0.16 : fs * 0.06;
  if (l.curve) {
    const txt = lines.join(' '), tw = g.measureText(txt).width, th = (Math.abs(l.curve) / 100) * Math.PI * 1.6;
    const R = tw / Math.max(th, 0.001), sag = R * (1 - Math.cos(th / 2));
    const w = th > Math.PI ? 2 * R + fs * 1.2 : 2 * R * Math.sin(th / 2) + fs * 1.2;
    return { fs, lines: [txt], lh, widths: [tw], padX, padY, curve: { R, th, sag }, box: { ox: 0, oy: 0, w, h: sag + fs * 1.3 } };
  }
  const w = Math.max(...widths) + padX * 2, h = lines.length * lh + padY * 2;
  return { fs, lines, lh, widths, padX, padY, box: { ox: 0, oy: 0, w, h } };
}
function drawTextLayer(g, l, W) {
  const L = textLayout(l, W), { fs, lh } = L;
  const fill = l.pill ? contrastInk(l.color) : l.color;
  g.font = fontCss(l.font, fs);
  g.textBaseline = 'middle';
  g.lineJoin = 'round';
  const shadowOn = () => { if (l.shadow) { g.shadowColor = 'rgba(0,0,0,.5)'; g.shadowBlur = fs * 0.2; g.shadowOffsetY = fs * 0.05; } };
  const shadowOff = () => { g.shadowColor = 'transparent'; g.shadowBlur = 0; g.shadowOffsetY = 0; };
  const glyphs = (txt, x, y) => {
    shadowOn();
    if (l.outline) { g.strokeStyle = l.oc || contrastInk(fill); g.lineWidth = fs * 0.14; g.strokeText(txt, x, y); if (!l.pill) shadowOff(); }
    g.fillStyle = fill; g.fillText(txt, x, y);
    shadowOff();
  };
  if (L.curve) {
    // arch (curve > 0) or bowl (< 0); the arc is centred in the layer box
    const { R, th } = L.curve, up = l.curve > 0, txt = L.lines[0], half = th / 2;
    const cy = (R * (1 + Math.cos(half))) / 2;
    let a = -half;
    g.textAlign = 'center';
    for (const ch of txt) {
      const cw = g.measureText(ch).width, da = cw / R;
      a += da / 2;
      g.save();
      if (up) { g.translate(R * Math.sin(a), cy - R * Math.cos(a)); g.rotate(a); }
      else { g.translate(R * Math.sin(a), -cy + R * Math.cos(a)); g.rotate(-a); }
      if (l.pill) { g.fillStyle = l.color; g.fillRect(-cw / 2 - 1, -fs * 0.62, cw + 2, fs * 1.24); }
      glyphs(ch, 0, 0);
      g.restore();
      a += da / 2;
    }
    return L;
  }
  const align = l.align || 'center';
  g.textAlign = align;
  const top = -L.box.h / 2 + L.padY + lh / 2, w0 = L.box.w - L.padX * 2;
  L.lines.forEach((s, i) => {
    const y = top + i * lh, tw = L.widths[i];
    const x = align === 'left' ? -w0 / 2 : align === 'right' ? w0 / 2 : 0;
    if (l.pill && s.trim()) {
      const bx = align === 'left' ? x - L.padX : align === 'right' ? x - tw - L.padX : -tw / 2 - L.padX;
      g.fillStyle = l.color; roundRectPath(g, bx, y - lh / 2 - L.padY * 0.4, tw + L.padX * 2, lh + L.padY * 0.8, fs * 0.28); g.fill();
    }
    glyphs(s, x, y);
  });
  return L;
}

// ---- drawing (strokes in units of the canvas width, around the layer centre)
function strokePath(g, p, W) {
  g.beginPath();
  g.moveTo(p[0] * W, p[1] * W);
  if (p.length === 2) { g.lineTo(p[0] * W + 0.01, p[1] * W); return; }
  for (let i = 2; i < p.length - 2; i += 2) {
    const mx = ((p[i] + p[i + 2]) / 2) * W, my = ((p[i + 1] + p[i + 3]) / 2) * W;
    g.quadraticCurveTo(p[i] * W, p[i + 1] * W, mx, my);
  }
  g.lineTo(p[p.length - 2] * W, p[p.length - 1] * W);
}
export function drawStroke(g, st, W) {
  g.save();
  g.lineCap = 'round'; g.lineJoin = 'round';
  const w = st.w * W;
  if (st.b === 'erase') { g.globalCompositeOperation = 'destination-out'; g.strokeStyle = '#000'; g.lineWidth = w; strokePath(g, st.p, W); g.stroke(); }
  else if (st.b === 'marker') { g.globalAlpha = 0.5; g.strokeStyle = st.c; g.lineWidth = w * 1.8; g.lineCap = 'square'; strokePath(g, st.p, W); g.stroke(); }
  else if (st.b === 'neon') {
    g.strokeStyle = st.c; g.shadowColor = st.c; g.shadowBlur = w * 2.2; g.lineWidth = w; strokePath(g, st.p, W); g.stroke();
    g.shadowBlur = 0; g.strokeStyle = 'rgba(255,255,255,.9)'; g.lineWidth = w * 0.35; g.stroke();
  } else { g.strokeStyle = st.c; g.lineWidth = w; strokePath(g, st.p, W); g.stroke(); }
  g.restore();
}
function strokesBox(l) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const st of l.strokes) {
    if (st.b === 'erase') continue;
    const m = st.w * (st.b === 'marker' ? 0.9 : 0.5);
    for (let i = 0; i < st.p.length; i += 2) { x0 = Math.min(x0, st.p[i] - m); x1 = Math.max(x1, st.p[i] + m); y0 = Math.min(y0, st.p[i + 1] - m); y1 = Math.max(y1, st.p[i + 1] + m); }
  }
  return x0 === Infinity ? { ox: 0, oy: 0, w: 0.05, h: 0.05 } : { ox: (x0 + x1) / 2, oy: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 };
}

// Box of a layer in canvas pixels, around its centre (before rotation).
export function layerBox(l, W) {
  if (l.type === 'text') return textLayout(l, W).box;
  if (l.type === 'draw') { const b = strokesBox(l), k = W * l.s; return { ox: b.ox * k, oy: b.oy * k, w: b.w * k, h: b.h * k }; }
  const w = l.s * W, ar = l.type === 'sticker' ? stickerAspect(l.key) : assetAspect(l);
  return { ox: 0, oy: 0, w, h: w * ar };
}

export function drawLayer(g, l, W, H) {
  g.save();
  g.translate(l.x * W, l.y * H);
  g.rotate(l.r || 0);
  if (l.flip) g.scale(-1, 1);
  g.globalAlpha = l.o ?? 1;
  if (l.type === 'sticker' || l.type === 'image') {
    const { w, h } = layerBox(l, W);
    const img = l.type === 'sticker' ? stickerRaster(l.key, w) : assetImage(l.asset);
    if (img) { g.imageSmoothingQuality = 'high'; g.drawImage(img, -w / 2, -h / 2, w, h); }
  } else if (l.type === 'text') {
    if (!fontReady(l.font)) loadFont(l.font).then(ok => ok && onAsset?.());
    drawTextLayer(g, l, W);
  } else if (l.type === 'draw') {
    const erasing = l.strokes.some(s => s.b === 'erase');
    if (erasing) {
      // erase only this drawing: paint it on its own canvas first
      const t = makeCanvas(W, H), tg = t.getContext('2d');
      tg.setTransform(g.getTransform()); tg.scale(l.s, l.s);
      for (const st of l.strokes) drawStroke(tg, st, W);
      g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(t, 0, 0); freeCanvas(t);
    } else {
      g.scale(l.s, l.s);
      for (const st of l.strokes) drawStroke(g, st, W);
    }
  }
  g.restore();
}
export function drawLayers(g, W, H, layers) { for (const l of layers) drawLayer(g, l, W, H); }

// Topmost layer under a point (canvas px), with a finger-sized margin.
export function hitLayer(layers, W, H, px, py, margin = 0) {
  for (let i = layers.length - 1; i >= 0; i--) {
    const l = layers[i], b = layerBox(l, W);
    const dx = px - l.x * W, dy = py - l.y * H, c = Math.cos(-(l.r || 0)), s = Math.sin(-(l.r || 0));
    let lx = dx * c - dy * s, ly = dx * s + dy * c;
    if (l.flip) lx = -lx;
    const hw = Math.max(b.w / 2 + margin, margin * 1.5), hh = Math.max(b.h / 2 + margin, margin * 1.5);
    if (Math.abs(lx - b.ox) <= hw && Math.abs(ly - b.oy) <= hh) return l;
  }
  return null;
}

// Whole pipeline for exports and library previews: effects → frame → size → layers.
export async function composeAll(flat, e, rec, dims, { out = null, seed = 1 } = {}) {
  const fxc = applyFx(flat, e.fx, seed);
  if (e.frame.id !== 'none') await preloadLayers({ layers: [], frame: e.frame }, 0);
  const base = composeBase(fxc, e, rec, dims, { out, seed });
  if (fxc !== flat && fxc !== base) freeCanvas(fxc);
  if (e.layers.length) {
    await preloadLayers(e, base.width);
    drawLayers(base.getContext('2d'), base.width, base.height, e.layers);
  }
  return base;
}
