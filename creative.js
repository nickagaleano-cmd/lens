// Creative layer of the editor: effects, frames, Instagram sizes and the
// sticker / text / drawing layers. Everything is drawn from the edit settings,
// with positions and sizes relative to the picture, so the screen preview and a
// full-resolution export look the same and stay re-editable forever.
import { makeCanvas, freeCanvas, clamp } from './util.js';
import { STICKERS } from './stickers.js';
import { fontCss, loadFont, fontReady } from './fonts.js';
import { kvGet, unpack } from './db.js';
import { presetName, idNumber } from './borders.js';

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

export const FRAME_CATS = [['classic', 'Classic'], ['film', 'Film'], ['editorial', 'Editorial'], ['texture', 'Paper']];
// Soft, natural tones instead of pure white / black.
export const TONE = { offwhite: '#f4f1ea', charcoal: '#1c1c1e' };
// pad: border as a fraction of the photo's short side, or [top, right, bottom, left].
// color: the colour picker changes the border (ink: it colours the text instead).
// hairline: the 1-px inner line is on by default. stroke/gap: a default outline
// (gap = its distance from the photo, as a fraction of the border). line: false
// hides the outline controls. film: sprocket bands follow the photo's long side.
export const FRAMES = [
  { id: 'none', name: 'None', cat: 'classic', pad: 0 },
  { id: 'white', name: 'White', cat: 'classic', pad: 0.045, bg: TONE.offwhite, color: true, hairline: true },
  { id: 'black', name: 'Charcoal', cat: 'classic', pad: 0.045, bg: TONE.charcoal, color: true },
  { id: 'thin', name: 'Keyline', cat: 'classic', pad: 0.07, bg: TONE.offwhite, color: true, stroke: 4, gap: 0.42 },
  { id: 'rounded', name: 'Rounded', cat: 'classic', pad: 0.05, bg: TONE.offwhite, color: true, radius: 30 },
  { id: 'float', name: 'Floating', cat: 'classic', pad: 0.085, bg: '#e9e5dd', color: true, shadow: 55, radius: 3, grain: 0.18 },
  { id: 'polaroid', name: 'Instant', cat: 'film', pad: [0.055, 0.055, 0.19, 0.055], bg: '#f3f0e8', color: true, hairline: true, grain: 0.22 },
  { id: 'film35', name: '35mm film', cat: 'film', film: true, bg: '#141312', line: false },
  { id: 'mat', name: 'Gallery mat', cat: 'editorial', pad: [0.15, 0.15, 0.185, 0.15], bg: '#f2efe8', color: true, grain: 0.25 },
  { id: 'specs', name: 'Specs', cat: 'editorial', pad: [0.05, 0.05, 0.17, 0.05], bg: '#f7f5f0', color: true, hairline: true },
  { id: 'date', name: 'Date stamp', cat: 'editorial', pad: 0, ink: '#ff8a2a', color: true, line: false },
  { id: 'paper', name: 'Fine paper', cat: 'texture', pad: 0.07, bg: '#eee8db', color: true, hairline: true },
  { id: 'linen', name: 'Linen', cat: 'texture', pad: 0.075, bg: '#e3dccd', color: true, hairline: true },
  { id: 'deckle', name: 'Deckle print', cat: 'texture', pad: 0.1, bg: '#f3efe6', color: true },
  { id: 'blur', name: 'Blurred photo', cat: 'texture', pad: 0.085, shadow: 40 },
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
const toHex = (r, g, b) => '#' + [r, g, b].map(v => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
function rgbHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1)), h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
function hslHex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return toHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}
// Border / outline colours that suit the photo: soft light and deep tones of its
// main colours, a matching neutral, and one muted accent.
export function photoTones(src) {
  const N = 40, c = makeCanvas(N, N), g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(src, 0, 0, N, N);
  const d = g.getImageData(0, 0, N, N).data; freeCanvas(c);
  const bins = Array.from({ length: 12 }, () => ({ w: 0, h: 0, s: 0 }));
  let ar = 0, ag = 0, ab = 0;
  for (let i = 0; i < d.length; i += 4) {
    ar += d[i]; ag += d[i + 1]; ab += d[i + 2];
    const [h, s, l] = rgbHsl(d[i], d[i + 1], d[i + 2]);
    if (s < 0.12 || l < 0.1 || l > 0.92) continue;
    const b = bins[Math.floor(h / 30) % 12], w = s * (1 - Math.abs(l - 0.5));
    b.w += w; b.h += h * w; b.s += s * w;
  }
  const n = d.length / 4, [nh, ns] = rgbHsl(ar / n, ag / n, ab / n);
  const top = [];
  for (const b of bins.filter(x => x.w > 0.5).sort((a, b) => b.w - a.w)) { // distinct hues only
    const h = b.h / b.w;
    if (top.every(([h2]) => Math.min(Math.abs(h - h2), 360 - Math.abs(h - h2)) > 40)) top.push([h, b.s / b.w]);
    if (top.length === 3) break;
  }
  const tones = [hslHex(nh, Math.min(ns, 0.14), 0.93)];
  for (const [h, s] of top.slice(0, 2)) tones.push(hslHex(h, Math.min(s, 0.3), 0.88));
  tones.push(hslHex(nh, Math.min(ns, 0.12), 0.14));
  for (const [h, s] of top.slice(0, 2)) tones.push(hslHex(h, Math.min(s, 0.35), 0.2));
  if (top[0]) tones.push(hslHex(top[0][0], Math.min(Math.max(top[0][1], 0.3), 0.5), 0.5));
  return [...new Set(tones)];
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
// amount: how many blur "cells" span the output's long side (higher = sharper).
// The blur is the same share of the picture at any source size, so the small
// picker thumbnails and the editor preview look like the export.
export function blurred(src, W, H, amount = 32) {
  let cur = src, cw = src.width, ch = src.height;
  const cover = Math.max(W / cw, H / ch); // how the source is scaled to cover W×H
  const goal = Math.max(4, Math.round((Math.max(cw, ch) * cover * amount) / Math.max(W, H)));
  const tmp = [];
  const step = (w, h) => { const c = makeCanvas(w, h), g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(cur, 0, 0, w, h); tmp.push(c); cur = c; cw = w; ch = h; };
  while (Math.max(cw, ch) / 2 > goal) step(Math.max(1, Math.round(cw / 2)), Math.max(1, Math.round(ch / 2)));
  if (Math.max(cw, ch) > goal) { const k = goal / Math.max(cw, ch); step(Math.max(1, Math.round(cw * k)), Math.max(1, Math.round(ch * k))); }
  const up = makeCanvas(Math.min(Math.round(W * 1.5), cw * 4), Math.min(Math.round(H * 1.5), ch * 4)), ug = up.getContext('2d');
  ug.imageSmoothingQuality = 'high'; ug.drawImage(cur, 0, 0, up.width, up.height);
  tmp.forEach(c => c !== up && freeCanvas(c));
  return up;
}
// ---- fine textures, drawn 1:1 at the output resolution (never stretched)
// Two noise tiles with co-prime sizes overlap, so the pattern never visibly repeats.
const tiles = new Map();
function tileOf(key, make) { if (!tiles.has(key)) tiles.set(key, make()); return tiles.get(key); }
function grainTile(N, seed) {
  return tileOf(`grain${N}`, () => {
    const c = makeCanvas(N, N), g = c.getContext('2d'), img = g.createImageData(N, N), r = rng(seed);
    for (let i = 0; i < img.data.length; i += 4) { const v = 128 + (r() + r() + r() - 1.5) * 70; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255; }
    g.putImageData(img, 0, 0);
    return c;
  });
}
// Fine film/paper grain: soft-light, so it works on any colour without tinting it.
function grain(g, x, y, w, h, amount) {
  if (amount <= 0) return;
  g.save(); g.globalCompositeOperation = 'soft-light';
  g.globalAlpha = amount; g.fillStyle = g.createPattern(grainTile(257, 11), 'repeat'); g.fillRect(x, y, w, h);
  g.globalAlpha = amount * 0.6; g.fillStyle = g.createPattern(grainTile(331, 29), 'repeat'); g.fillRect(x, y, w, h);
  g.restore();
}
// Very low-frequency mottling (real paper is never perfectly even).
function mottle(g, x, y, w, h, amount, seed) {
  const n = 9, c = makeCanvas(n, n), cg = c.getContext('2d'), img = cg.createImageData(n, n), r = rng(seed + 5);
  for (let i = 0; i < img.data.length; i += 4) { const v = 128 + (r() - 0.5) * 90; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255; }
  cg.putImageData(img, 0, 0);
  g.save(); g.globalCompositeOperation = 'soft-light'; g.globalAlpha = amount; g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  g.drawImage(c, 0.5, 0.5, n - 1, n - 1, x, y, w, h); g.restore(); freeCanvas(c);
}
// Sparse paper fibres, sized for the output (px = pixels per 1080-scale pixel).
function fibres(g, x, y, w, h, px, seed) {
  const N = 509 * px, t = tileOf(`fib${px}`, () => {
    const c = makeCanvas(N, N), tg = c.getContext('2d'), r = rng(seed + 17);
    tg.lineCap = 'round';
    for (let i = 0; i < 70; i++) {
      const fx = r() * N, fy = r() * N, a = r() * Math.PI * 2, len = (5 + r() * 14) * px, bend = (r() - 0.5) * 6 * px;
      tg.strokeStyle = r() < 0.6 ? `rgba(110,92,62,${0.10 + r() * 0.08})` : `rgba(255,255,255,${0.25 + r() * 0.2})`;
      tg.lineWidth = (0.5 + r() * 0.5) * px;
      tg.beginPath(); tg.moveTo(fx, fy);
      tg.quadraticCurveTo(fx + Math.cos(a) * len * 0.5 - Math.sin(a) * bend, fy + Math.sin(a) * len * 0.5 + Math.cos(a) * bend, fx + Math.cos(a) * len, fy + Math.sin(a) * len);
      tg.stroke();
    }
    return c;
  });
  g.save(); g.globalAlpha = 0.55; g.fillStyle = g.createPattern(t, 'repeat'); g.fillRect(x, y, w, h); g.restore();
}
// Linen: irregular warp and weft threads (two 1-px-thick tiles with co-prime lengths).
function linen(g, x, y, w, h, px, seed) {
  const pitch = 3 * px, make = (len, vertical, sd) => tileOf(`lin${vertical ? 'v' : 'h'}${px}`, () => {
    const c = vertical ? makeCanvas(len, 1) : makeCanvas(1, len), tg = c.getContext('2d'), img = tg.createImageData(c.width, c.height), r = rng(sd);
    let b = 128;
    for (let i = 0; i < len; i++) {
      if (i % pitch === 0) b = 128 + (r() - 0.5) * 56;
      const v = i % pitch === pitch - 1 ? 128 - 20 : b;
      img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = 255;
    }
    tg.putImageData(img, 0, 0);
    return c;
  });
  g.save(); g.globalCompositeOperation = 'soft-light'; g.globalAlpha = 0.38;
  g.fillStyle = g.createPattern(make(241 * pitch, false, seed + 1), 'repeat'); g.fillRect(x, y, w, h);
  g.fillStyle = g.createPattern(make(239 * pitch, true, seed + 2), 'repeat'); g.fillRect(x, y, w, h);
  g.restore();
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
    const b = blurred(sm, sw, sh, 24);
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
// Real 135 film, in millimetres across a 24-mm-high frame: 5.5 mm of film each
// side of the picture, KS perforations 2.79 × 1.98 mm at a 4.75 mm pitch, 2 mm in.
const FILM = { band: 5.5 / 24, ends: 0.06, perfIn: 2.01, perfW: 2.79, perfL: 1.98, pitch: 4.75 };
const padsOf = (F, f, u, portrait = false) => {
  let p;
  if (F.film) p = portrait ? [FILM.ends, FILM.band, FILM.ends, FILM.band] : [FILM.band, FILM.ends, FILM.band, FILM.ends];
  else p = Array.isArray(F.pad) ? F.pad : [F.pad, F.pad, F.pad, F.pad];
  const k = (f.size ?? 100) / 100;
  return p.map(v => v * u * k);
};
const frameColor = (F, f) => (F.color && f.color) || F.bg || TONE.offwhite;
const inkColor = (F, f) => (F.color && f.color) || F.ink || '#ffffff';
export const frameHairline = (F, f) => F.line !== false && (f.hairline ?? !!F.hairline);
export const frameStroke = (F, f) => (F.line === false ? 0 : f.stroke ?? F.stroke ?? 0);

// The photo window on a W×H canvas that the frame fills (Instagram "Fill"). Border
// widths are fractions of the window's short side — the same as on the photo's
// own canvas — and land on whole pixels so the photo edge is crisp.
function fillLayout(F, f, W, H) {
  if (F.id === 'none') return { x: 0, y: 0, w: W, h: H };
  const [t, r, b, l] = padsOf(F, f, 1, H > W);
  const u = Math.min(W / (1 + l + r), H / (1 + t + b));
  const T = Math.round(t * u), R = Math.round(r * u), B = Math.round(b * u), L = Math.round(l * u);
  return { x: L, y: T, w: Math.max(1, W - L - R), h: Math.max(1, H - T - B) };
}
// The frame around the photo at its own size (scale k), in whole pixels.
function naturalLayout(F, f, pw, ph, k = 1) {
  const [t, r, b, l] = padsOf(F, f, Math.min(pw, ph), ph > pw).map(v => Math.round(v * k));
  const w = Math.max(1, Math.round(pw * k)), h = Math.max(1, Math.round(ph * k));
  return { W: l + w + r, H: t + h + b, win: { x: l, y: t, w, h } };
}

// Soft, natural shadow: a wide faint ambient shadow plus a tight contact shadow.
// The casting shape is a hair smaller than the photo, which covers it fully
// (so no dark fringe shows at the photo's anti-aliased edge).
function softShadow(g, rect, radius, u, amount) {
  const a = amount / 100, i = 1.5;
  g.save(); g.fillStyle = '#000';
  for (const [alpha, blur, dy] of [[0.17 * a, u * (0.035 + 0.06 * a), u * 0.022 * a], [0.13 * a, u * 0.009, u * 0.004 * a]]) {
    g.shadowColor = `rgba(0,0,0,${alpha})`; g.shadowBlur = blur; g.shadowOffsetX = 0; g.shadowOffsetY = dy;
    roundRectPath(g, rect.x + i, rect.y + i, rect.w - 2 * i, rect.h - 2 * i, Math.max(0, radius - i)); g.fill();
  }
  g.restore();
}
// Letter-spaced text (canvas letterSpacing isn't in every Safari).
function tracked(g, text, x, y, track, align = 'left') {
  const ch = [...text], ws = ch.map(c => g.measureText(c).width);
  const total = ws.reduce((a, b) => a + b, 0) + track * (ch.length - 1);
  let cx = align === 'right' ? x - total : align === 'center' ? x - total / 2 : x;
  const prev = g.textAlign; g.textAlign = 'left';
  ch.forEach((c, i) => { g.fillText(c, cx, y); cx += ws[i] + track; });
  g.textAlign = prev;
  return total;
}
const trackedWidth = (g, text, track) => [...text].reduce((a, c) => a + g.measureText(c).width, 0) + track * ([...text].length - 1);
const SANS = '-apple-system, "SF Pro Text", "Helvetica Neue", system-ui, sans-serif';
const MONO = 'ui-monospace, "SF Mono", Menlo, monospace';

// Draws background + frame + photo in a W×H canvas; the photo goes in `win`
// (whole pixels). drawPhoto(g, rect) paints the photo into a rectangle.
function paintFrame(g, W, H, win, F, f, drawPhoto, photo, info) {
  const u = Math.min(win.w, win.h) || 1, col = frameColor(F, f), light = lumOf(col) > 0.5;
  const px = info.px || Math.max(1, Math.round(Math.min(W, H) / 1080));
  const radius = Math.round(((f.radius ?? F.radius ?? 0) / 100) * 0.12 * u);
  const shadow = F.line === false && !F.film ? 0 : f.shadow ?? F.shadow ?? 0;
  g.save();
  // ---- background
  if (F.id === 'blur') {
    const b = blurred(photo, W, H, 30), [sx, sy, sw, sh] = cover(b.width, b.height, W, H);
    g.drawImage(b, sx, sy, sw, sh, 0, 0, W, H); freeCanvas(b);
    g.fillStyle = 'rgba(0,0,0,.06)'; g.fillRect(0, 0, W, H);
    grain(g, 0, 0, W, H, 0.12);
  } else if (F.id === 'deckle') drawDeckle(g, W, H, win, u, col, px, info.seed);
  else if (F.film) { g.fillStyle = F.bg; g.fillRect(0, 0, W, H); grain(g, 0, 0, W, H, 0.25); }
  else if (F.bg || F.color) {
    g.fillStyle = col; g.fillRect(0, 0, W, H);
    if (F.id === 'paper') { mottle(g, 0, 0, W, H, 0.35, info.seed); fibres(g, 0, 0, W, H, px, info.seed); grain(g, 0, 0, W, H, 0.3); }
    else if (F.id === 'linen') { mottle(g, 0, 0, W, H, 0.3, info.seed); linen(g, 0, 0, W, H, px, info.seed); grain(g, 0, 0, W, H, 0.2); }
    else if (F.id === 'polaroid') {
      const gr = g.createLinearGradient(0, 0, 0, H); gr.addColorStop(0, 'rgba(255,255,255,.22)'); gr.addColorStop(1, 'rgba(0,0,0,.025)');
      g.fillStyle = gr; g.fillRect(0, 0, W, H); grain(g, 0, 0, W, H, F.grain);
    } else if (F.grain) grain(g, 0, 0, W, H, F.grain);
  }
  // ---- under the photo
  if (shadow > 0) softShadow(g, win, radius, u, shadow);
  // ---- the photo (whole-pixel window, smooth anti-aliased corners)
  g.save();
  if (radius > 0) { roundRectPath(g, win.x, win.y, win.w, win.h, radius); g.clip(); }
  drawPhoto(g, win);
  if (F.id === 'polaroid') innerShade(g, win, u, 0.07);
  if (F.id === 'mat') innerShade(g, win, u, 0.16);
  if (frameHairline(F, f)) hairline(g, win, radius, px, light ? 'rgba(20,18,15,.16)' : 'rgba(255,255,255,.16)');
  g.restore();
  // ---- around / on top
  if (F.id === 'mat') drawBevel(g, win, u, px);
  const sw = frameStroke(F, f);
  if (sw > 0) {
    const pads = [win.y, W - win.x - win.w, H - win.y - win.h, win.x], gapPx = Math.round((F.gap ?? 0) * Math.min(...pads));
    drawOutline(g, win, radius, gapPx, Math.max(px, Math.round((sw / 100) * 0.03 * u)), f.strokeColor || (light ? '#3a3835' : '#ebe6da'));
  }
  if (F.film) drawFilm(g, W, H, win, info);
  if (F.id === 'specs') drawSpecs(g, W, H, win, u, col, info);
  if (F.id === 'date') drawDate(g, win, u, inkColor(F, f), (f.size ?? 100) / 100, info);
  g.restore();
}
// A soft shade inside the photo's top & left edges (the print sits slightly below the border).
function innerShade(g, win, u, a) {
  const d = Math.max(2, u * 0.014);
  let gr = g.createLinearGradient(0, win.y, 0, win.y + d); gr.addColorStop(0, `rgba(0,0,0,${a})`); gr.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = gr; g.fillRect(win.x, win.y, win.w, d);
  gr = g.createLinearGradient(win.x, 0, win.x + d, 0); gr.addColorStop(0, `rgba(0,0,0,${a * 0.6})`); gr.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = gr; g.fillRect(win.x, win.y, d, win.h);
}
// 1-px (at 1080) line just inside the photo edge.
function hairline(g, win, radius, px, color) {
  g.fillStyle = color;
  if (radius > 0) { g.strokeStyle = color; g.lineWidth = px; roundRectPath(g, win.x + px / 2, win.y + px / 2, win.w - px, win.h - px, Math.max(0, radius - px / 2)); g.stroke(); return; }
  g.fillRect(win.x, win.y, win.w, px); g.fillRect(win.x, win.y + win.h - px, win.w, px);
  g.fillRect(win.x, win.y + px, px, win.h - 2 * px); g.fillRect(win.x + win.w - px, win.y + px, px, win.h - 2 * px);
}
// Crisp outline `gap` pixels outside the photo, `w` pixels thick.
function drawOutline(g, win, radius, gap, w, color) {
  g.save(); g.fillStyle = g.strokeStyle = color;
  if (radius > 0) { g.lineWidth = w; const o = gap + w / 2; roundRectPath(g, win.x - o, win.y - o, win.w + 2 * o, win.h + 2 * o, radius + o); g.stroke(); g.restore(); return; }
  const x = win.x - gap - w, y = win.y - gap - w, ow = win.w + 2 * (gap + w), oh = win.h + 2 * (gap + w);
  g.fillRect(x, y, ow, w); g.fillRect(x, y + oh - w, ow, w); g.fillRect(x, y + w, w, oh - 2 * w); g.fillRect(x + ow - w, y + w, w, oh - 2 * w);
  g.restore();
}
// Mat board: the 45° bevel shows the white core, lit from the top left.
function drawBevel(g, win, u, px) {
  const b = Math.max(2 * px, Math.round(u * 0.0085)), x0 = win.x, y0 = win.y, x1 = win.x + win.w, y1 = win.y + win.h;
  const quad = (pts, c) => { g.fillStyle = c; g.beginPath(); pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); g.fill(); };
  quad([[x0 - b, y0 - b], [x1 + b, y0 - b], [x1, y0], [x0, y0]], '#e2ddd2');
  quad([[x0 - b, y0 - b], [x0, y0], [x0, y1], [x0 - b, y1 + b]], '#e9e5dc');
  quad([[x1 + b, y0 - b], [x1 + b, y1 + b], [x1, y1], [x1, y0]], '#f9f8f4');
  quad([[x0 - b, y1 + b], [x0, y1], [x1, y1], [x1 + b, y1 + b]], '#fdfcfa');
  g.fillStyle = 'rgba(0,0,0,.05)'; g.fillRect(x0 - b - px, y0 - b - px, win.w + 2 * (b + px), px); // cut line
}
// 35 mm strip: perforations and edge print at real proportions, along the photo's long side.
function drawFilm(g, W, H, win, { rec }) {
  const vertical = win.x > win.y; // bands left & right
  const band = vertical ? win.x : win.y, mm = band / 5.5;
  const len = vertical ? H : W, centre = vertical ? win.y + win.h / 2 : win.x + win.w / 2;
  const pw = FILM.perfW * mm, pl = FILM.perfL * mm, r = 0.5 * mm, pitch = FILM.pitch * mm;
  g.fillStyle = '#ece6d8';
  const first = Math.ceil((-centre - pl) / pitch), last = Math.floor((len - centre) / pitch);
  for (let i = first; i <= last; i++) {
    const a = centre + (i + 0.5) * pitch - pl / 2;
    for (const across of [FILM.perfIn * mm, (vertical ? W : H) - (FILM.perfIn + FILM.perfW) * mm]) {
      if (vertical) roundRectPath(g, across, a, pw, pl, r); else roundRectPath(g, a, across, pl, pw, r);
      g.fill();
    }
  }
  // edge print, in the 2 mm between the film edge and the holes (bottom / right edge)
  const n = idNumber(rec.id), fs = 0.95 * mm, mid = (vertical ? W : H) - FILM.perfIn * mm / 2;
  g.save();
  g.fillStyle = 'rgba(232,150,70,.92)'; g.font = `600 ${fs}px ${MONO}`; g.textBaseline = 'middle';
  if (vertical) { g.translate(mid, 0); g.rotate(Math.PI / 2); } else g.translate(0, mid);
  const at = (t, p) => tracked(g, t, p * len, 0, fs * 0.12, 'center');
  at('LENS 400', 0.2); at(`${n}  ▸`, centre / len); at(`${n}A`, 0.78);
  g.restore();
}
// Deckle-edged print on a dark table: soft, irregular torn edge with a gentle shadow.
function drawDeckle(g, W, H, win, u, col, px, seed) {
  g.fillStyle = '#242321'; g.fillRect(0, 0, W, H); grain(g, 0, 0, W, H, 0.3);
  const r = rng(seed + 3), m = Math.min(win.x, win.y) * 0.32, amp = u * 0.0042, step = Math.max(1.5, 2 * px);
  const noise = n => { const v = Array.from({ length: n + 2 }, () => r() * 2 - 1); return t => { const x = t * n, i = Math.floor(x), f = x - i, s = (1 - Math.cos(f * Math.PI)) / 2; return v[i] * (1 - s) + v[i + 1] * s; }; };
  const path = new Path2D();
  // each edge runs between shared corner points; the tear wobbles in between
  const edge = (x0, y0, x1, y1, nx, ny, first) => {
    const L = Math.hypot(x1 - x0, y1 - y0), n = Math.max(2, Math.round(L / step));
    const coarse = noise(Math.max(2, Math.round(L / (u * 0.05)))), fine = noise(Math.max(4, Math.round(L / (u * 0.011))));
    for (let i = 0; i <= n; i++) {
      const t = i / n, taper = Math.min(1, Math.min(i, n - i) / (u * 0.012 / step));
      const d = taper * (amp * (0.7 * coarse(t) + 0.35 * fine(t)) + (r() - 0.5) * px * 0.8);
      const x = x0 + (x1 - x0) * t + nx * d, y = y0 + (y1 - y0) * t + ny * d;
      if (first && i === 0) path.moveTo(x, y); else if (i) path.lineTo(x, y);
    }
  };
  const a = m + amp * 1.2;
  edge(a, a, W - a, a, 0, 1, true); edge(W - a, a, W - a, H - a, -1, 0); edge(W - a, H - a, a, H - a, 0, -1); edge(a, H - a, a, a, 1, 0);
  path.closePath();
  g.save(); g.shadowColor = 'rgba(0,0,0,.42)'; g.shadowBlur = u * 0.022; g.shadowOffsetY = u * 0.006; g.fillStyle = col; g.fill(path); g.restore();
  g.save(); g.clip(path); mottle(g, 0, 0, W, H, 0.3, seed); fibres(g, 0, 0, W, H, px, seed); grain(g, 0, 0, W, H, 0.28); g.restore();
}
function drawSpecs(g, W, H, win, u, col, { e, rec, dims }) {
  const m = rec.meta || {}, light = lumOf(col) > 0.5;
  const ink = light ? '#1c1c1e' : '#f4f1ea', sub = light ? 'rgba(28,28,30,.52)' : 'rgba(244,241,234,.58)';
  const x0 = win.x, x1 = win.x + win.w, y0 = win.y + win.h, band = H - y0;
  const d = new Date(rec.created), p2 = n => String(n).padStart(2, '0');
  const date = `${d.getDate()} ${d.toLocaleDateString('en', { month: 'short' }).toUpperCase()} ${d.getFullYear()}`;
  const cam = m.imported ? 'IMPORTED' : `${m.facing === 'user' ? 'FRONT' : 'BACK'}${m.lens === 'ultra' ? ' ULTRA WIDE' : ''}`;
  const tech = `${m.zoom ? `${(+m.zoom).toFixed(1)}×` : '1×'}  ·  ${m.aspect || 'FREE'}  ·  ${dims[0]}×${dims[1]}  ·  ${cam}`;
  const look = e.preset ? `${presetName(e.preset)} ${e.strength}` : 'Natural';
  const px = Math.max(1, Math.min(W, H) / 1080);
  let s1 = Math.max(u * 0.026, 12.5 * px), s2 = Math.max(u * 0.0175, 9.5 * px); // never below readable sizes
  const row1 = y0 + Math.min(band * 0.42, u * 0.075), row2 = row1 + s1 * 1.55;
  g.textBaseline = 'alphabetic';
  // shrink both rows together if a long line would run into the date
  const widths = () => {
    g.font = `600 ${s1}px ${SANS}`; const a = trackedWidth(g, 'LENS', s1 * 0.22); g.font = `400 ${s1}px ${SANS}`; const b = g.measureText(`   ${look}`).width;
    g.font = `500 ${s1}px ${SANS}`; const c = trackedWidth(g, date, s1 * 0.1);
    g.font = `500 ${s2}px ${MONO}`; return Math.max(a + b + c, g.measureText(tech).width + g.measureText('00:00').width) + u * 0.06;
  };
  const need = widths(); if (need > win.w) { const k = win.w / need; s1 *= k; s2 *= k; }
  g.fillStyle = ink; g.font = `600 ${s1}px ${SANS}`;
  const lw = tracked(g, 'LENS', x0, row1, s1 * 0.22);
  g.fillStyle = sub; g.font = `400 ${s1}px ${SANS}`; g.textAlign = 'left'; g.fillText(`   ${look}`, x0 + lw, row1);
  g.fillStyle = ink; g.font = `500 ${s1}px ${SANS}`; tracked(g, date, x1, row1, s1 * 0.1, 'right');
  g.fillStyle = sub; g.font = `500 ${s2}px ${MONO}`; g.textAlign = 'left'; g.fillText(tech, x0, row2);
  g.textAlign = 'right'; g.fillText(`${p2(d.getHours())}:${p2(d.getMinutes())}`, x1, row2);
}
// Film-camera date imprint: seven-segment digits, burnt in with a soft halo.
const SEGS = { 0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg' };
function segPath(text, h) {
  const w = h * 0.52, t = h * 0.13, gap = t * 0.18, p = new Path2D(), adv = w + h * 0.24;
  const bar = (x0, y0, x1, y1) => { // a pointed bar from (x0,y0) to (x1,y1)
    const L = Math.hypot(x1 - x0, y1 - y0), ux = (x1 - x0) / L, uy = (y1 - y0) / L, nx = -uy * t / 2, ny = ux * t / 2;
    const ax = x0 + ux * gap, ay = y0 + uy * gap, bx = x1 - ux * gap, by = y1 - uy * gap;
    p.moveTo(ax, ay); p.lineTo(ax + ux * t / 2 + nx, ay + uy * t / 2 + ny); p.lineTo(bx - ux * t / 2 + nx, by - uy * t / 2 + ny);
    p.lineTo(bx, by); p.lineTo(bx - ux * t / 2 - nx, by - uy * t / 2 - ny); p.lineTo(ax + ux * t / 2 - nx, ay + uy * t / 2 - ny); p.closePath();
  };
  let x = 0;
  for (const ch of text) {
    if (ch === ' ') { x += adv * 0.55; continue; }
    if (ch === "'") { bar(x + w * 0.25, h * 0.02, x + w * 0.12, h * 0.3); x += adv * 0.5; continue; }
    const s = SEGS[ch] || '', h2 = h / 2;
    const S = { a: [x, 0, x + w, 0], b: [x + w, 0, x + w, h2], c: [x + w, h2, x + w, h], d: [x, h, x + w, h], e: [x, h2, x, h], f: [x, 0, x, h2], g: [x, h2, x + w, h2] };
    for (const k of s) bar(...S[k]);
    x += adv;
  }
  return { p, width: x - h * 0.24 };
}
function drawDate(g, win, u, ink, k, { rec }) {
  const d = new Date(rec.created), h = u * 0.042 * k;
  const { p, width } = segPath(`'${String(d.getFullYear()).slice(2)} ${d.getMonth() + 1} ${String(d.getDate()).padStart(2, ' ')}`.replace(/ {2}/, ' '), h);
  g.save();
  g.translate(win.x + win.w - u * 0.06 - width, win.y + win.h - u * 0.06 - h);
  g.transform(1, 0, -0.1, 1, h * 0.1, 0); // slight italic, like the real thing
  g.globalCompositeOperation = 'screen'; // halo: light burnt into the film
  g.shadowColor = ink; g.shadowBlur = h * 0.6; g.fillStyle = rgbaOf(ink, 0.6); g.fill(p);
  g.globalCompositeOperation = 'source-over'; // solid core, readable on bright skies and sand
  g.shadowColor = 'rgba(90,30,0,.35)'; g.shadowBlur = h * 0.08; g.fillStyle = rgbaOf(ink, 0.93); g.fill(p);
  g.shadowColor = 'transparent'; g.fillStyle = 'rgba(255,236,200,.35)'; g.fill(p);
  g.restore();
}
const rgbaOf = (c, a) => (/^#[0-9a-f]{6}$/i.test(c) ? rgba(c, a) : c);

// ============================================================ composition
// photo (effects already applied) → framed, sized canvas. out: [W, H] to force
// a pixel size (Instagram exports); otherwise the photo's own resolution.
// Everything is drawn at the output resolution: nothing is scaled up afterwards.
export function composeBase(photo, e, rec, dims, { out = null, seed = 1 } = {}) {
  const F = frameById(e.frame.id), f = e.frame, size = e.size;
  const pw = photo.width, ph = photo.height;
  const ig = sizeDims(size);
  // canvas size: forced, or the Instagram shape at the photo's own resolution
  let W, H;
  if (ig) {
    if (out) [W, H] = out;
    else {
      const a = ig[0] / ig[1], L = Math.max(pw, ph) * (size.id === 'carousel' ? Math.min(size.n, 3) : 1);
      if (a >= 1) { W = L; H = L / a; } else { H = L; W = L * a; }
      const k = Math.min(1, Math.sqrt(MAX_AREA / (W * H)));
      W = Math.round(W * k); H = Math.round(H * k);
    }
  }
  const info = { e, rec, dims, seed, px: Math.max(1, Math.round(Math.min(W || pw, H || ph) / 1080)) };
  // the photo with its frame at scale k, as its own canvas
  const card = k => {
    const n = naturalLayout(F, f, pw, ph, k), c = makeCanvas(n.W, n.H), g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    paintFrame(g, n.W, n.H, n.win, F, f, (gg, rc) => gg.drawImage(photo, rc.x, rc.y, rc.w, rc.h), photo, info);
    return c;
  };
  if (!ig) {
    if (F.id === 'none') return photo;
    const n = naturalLayout(F, f, pw, ph);
    const k = Math.min(1, Math.sqrt(MAX_AREA / (n.W * n.H)));
    info.px = Math.max(1, Math.round(Math.min(n.W, n.H) * k / 1080));
    return card(k);
  }
  const c = makeCanvas(W, H), g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  if (size.fit === 'fit') {
    if (size.bg === 'color') { g.fillStyle = size.color; g.fillRect(0, 0, W, H); }
    else { const b = blurred(photo, W, H, 36), [sx, sy, sw, sh] = cover(b.width, b.height, W, H); g.drawImage(b, sx, sy, sw, sh, 0, 0, W, H); freeCanvas(b); g.fillStyle = 'rgba(0,0,0,.08)'; g.fillRect(0, 0, W, H); }
    const m = F.id === 'none' ? 0 : 0.06 * Math.min(W, H), n1 = naturalLayout(F, f, pw, ph);
    const k = Math.min((W - 2 * m) / n1.W, (H - 2 * m) / n1.H);
    if (F.id === 'none') {
      const dw = Math.round(pw * k), dh = Math.round(ph * k);
      g.drawImage(photo, Math.round((W - dw) / 2), Math.round((H - dh) / 2), dw, dh);
      return c;
    }
    const cd = card(k), x = Math.round((W - cd.width) / 2), y = Math.round((H - cd.height) / 2);
    softShadow(g, { x, y, w: cd.width, h: cd.height }, 0, Math.min(cd.width, cd.height), 45);
    g.drawImage(cd, x, y); freeCanvas(cd);
    return c;
  }
  // fill: the frame fills the canvas, the photo covers its window (pan with px/py)
  const win = fillLayout(F, f, W, H);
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
  const ig = sizeDims(size);
  if (!ig) { if (F.id === 'none') return { x: 0, y: 0, w: 1, h: 1 }; const n = naturalLayout(F, f, pw, ph); return { x: n.win.x / n.W, y: n.win.y / n.H, w: n.win.w / n.W, h: n.win.h / n.H }; }
  const [W, H] = ig;
  if (size.fit === 'fit') {
    if (F.id === 'none') { const k = Math.min(W / pw, H / ph); return { x: (W - pw * k) / 2 / W, y: (H - ph * k) / 2 / H, w: (pw * k) / W, h: (ph * k) / H }; }
    const n = naturalLayout(F, f, pw, ph), m = 0.06 * Math.min(W, H), k = Math.min((W - 2 * m) / n.W, (H - 2 * m) / n.H);
    const ox = (W - n.W * k) / 2, oy = (H - n.H * k) / 2;
    return { x: (ox + n.win.x * k) / W, y: (oy + n.win.y * k) / H, w: (n.win.w * k) / W, h: (n.win.h * k) / H };
  }
  const win = fillLayout(F, f, W, H), k = Math.max(win.w / pw, win.h / ph), dw = pw * k, dh = ph * k;
  return { x: (win.x - (dw - win.w) * size.px) / W, y: (win.y - (dh - win.h) * size.py) / H, w: dw / W, h: dh / H };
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
