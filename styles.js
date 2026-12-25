// Auto Edit by style. Each style first measures this photo (tone histogram,
// colour make-up, white balance, sky/greenery/skin, and the on-device AI's
// faces, eyes, subject and horizon), then builds adjustments for it — not a
// fixed filter. The result is ordinary edits (sliders, HSL, grading, masks,
// crop) added on top of the photo's current edit, so everything stays
// editable; the exact amounts added are remembered, so strength can be
// changed and the style removed without touching the user's own tweaks.
import { clamp, uid } from './util.js';
import { HSL_COLORS, MASK_ADJ, curveSamples } from './gl.js';

const FULL_NOTE = 'left out a local adjustment (all 4 mask places are in use)';

export const STYLES = [
  { id: 'natural', name: 'Natural', desc: 'Balanced exposure, true colours' },
  { id: 'social', name: 'Social Post', desc: 'Bright, clean, extra clarity · 4:5' },
  { id: 'story', name: 'Story', desc: 'Punchy contrast · 9:16 with safe zones' },
  { id: 'portrait', name: 'Portrait', desc: 'Flattering skin, soft background, sharp eyes' },
  { id: 'landscape', name: 'Landscape', desc: 'Deeper skies, richer greens, level horizon' },
  { id: 'moody', name: 'Moody', desc: 'Low-key, crushed blacks, muted tones' },
  { id: 'cinematic', name: 'Cinematic', desc: 'Teal & orange, soft contrast' },
  { id: 'film', name: 'Warm Film', desc: 'Warm tones, gentle fade, fine grain' },
  { id: 'bw', name: 'Black & White', desc: 'Rich contrast, tuned to this photo' },
  { id: 'lowlight', name: 'Low Light', desc: 'Lift shadows, less noise, clean blacks' },
  { id: 'forest', name: 'Forest Glow', desc: 'Dark path, glowing leaves and light, greens towards gold' },
  { id: 'alpine', name: 'Alpine Soft', desc: 'Soft and slightly faded, olive-gold greens, pale sky' },
  { id: 'snow', name: 'Snow White', desc: 'White snow without a blue cast, crisp peak' },
  { id: 'xmas', name: 'Christmas Night', desc: 'Deep blacks, lit facades, warm gold, glowing lights' },
  { id: 'streaks', name: 'Motion Streaks', desc: 'Tap what moves: long light streaks, blue-purple and yellow' },
];
// The style that fits what's in the photo (its nature type, its reference pack's kind or a town at night), or null.
const FITS = { forest: 'forest', alpine: 'alpine', meadow: 'alpine', snow: 'snow' };
export function suggestStyle({ nature = null, pack = null, P = null, A = null } = {}) {
  if (P && P.p50 < 0.26 && P.warmLight > 0.004 && P.warmLight < 0.35 && (pack === 'city' || (A?.place?.urban ?? 0) > 0.45)) return 'xmas';
  if (P && P.p50 < 0.1) return null; // the daylight looks need light
  if (FITS[pack]) return FITS[pack];
  if (nature) return FITS[nature] || null;
  return (A?.place?.urban ?? 1) < 0.4 && !A?.people?.some(p => p.box.w * p.box.h > 0.06) ? FITS[A.place.nature] || null : null;
}
export const styleName = id => STYLES.find(s => s.id === id)?.name ?? id;

// Slider ranges, so added amounts never push a slider past its end.
const RANGE = { glow: [0, 100], halation: [0, 100], dither: [0, 100], sharpness: [0, 100], nr: [0, 100], grain: [0, 100], fade: [0, 100], bokeh: [0, 100] };
const rangeOf = k => RANGE[k] || [-100, 100];
const BAND = Object.fromEntries(HSL_COLORS.map((c, i) => [c.id, i]));
const BAND_HUE = [0, 30, 60, 120, 180, 225, 275, 320];

// ---------- 1 · measure the photo ----------
export function measure(canvas) {
  const W = canvas.width, H = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const hist = new Float64Array(256), bands = new Float64Array(8);
  let r = 0, g = 0, b = 0, n = 0, satSum = 0, sky = 0, green = 0, skin = 0, warmLight = 0, total = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, R = d[i] / 255, G = d[i + 1] / 255, B = d[i + 2] / 255;
    const L = 0.2126 * R + 0.7152 * G + 0.0722 * B;
    hist[Math.min(255, Math.round(L * 255))]++; total++;
    const mx = Math.max(R, G, B), mn = Math.min(R, G, B), c = mx - mn, s = mx ? c / mx : 0;
    satSum += s;
    let h = 0;
    if (c > 1e-6) { h = mx === R ? ((G - B) / c) % 6 : mx === G ? (B - R) / c + 2 : (R - G) / c + 4; h = (h * 60 + 360) % 360; }
    if (s > 0.12 && mx > 0.12) {
      // nearest colour band, weighted by saturation (for the B&W mixer and grading)
      let bi = 0, bd = 1e9;
      for (let k = 0; k < 8; k++) { const dd = Math.min(Math.abs(h - BAND_HUE[k]), 360 - Math.abs(h - BAND_HUE[k])); if (dd < bd) { bd = dd; bi = k; } }
      bands[bi] += s;
    }
    if (h >= 185 && h <= 250 && s > 0.15 && mx > 0.35 && y < H * 0.6) sky++;
    if (h >= 65 && h <= 165 && s > 0.2 && mx > 0.12) green++;
    if (h >= 5 && h <= 45 && s > 0.15 && s < 0.65 && mx > 0.3) skin++;
    // white balance only from near-neutral pixels: blue sky, sea or grass is colour, not a cast
    if (L > 0.2 && L < 0.85 && s < 0.28) { r += R; g += G; b += B; n++; }
    if (L > 0.55 && R > B * 1.35) warmLight++;
  }
  // snow: the brighter half of the pale, colourless (or faintly blue) pixels
  const SN = new Float64Array(256), SC = new Float64Array(256 * 3); let snowN = 0;
  for (let i = 0; i < d.length; i += 4) {
    const R = d[i], G = d[i + 1], B = d[i + 2], mx = Math.max(R, G, B), mn = Math.min(R, G, B), L = 0.2126 * R + 0.7152 * G + 0.0722 * B;
    if (L < 90 || (mx - mn) / mx > 0.3 || R > B * 1.12 || (i / 4 / W) < H * 0.3) continue; // the top third is mostly sky
    const k = L | 0; SN[k]++; SC[k * 3] += R; SC[k * 3 + 1] += G; SC[k * 3 + 2] += B; snowN++;
  }
  let snow = null;
  if (snowN > total * 0.06) {
    let n2 = 0, s = [0, 0, 0], l = 0;
    for (let k = 255; k >= 0 && n2 < snowN * 0.5; k--) { n2 += SN[k]; l += SN[k] * k; for (let j = 0; j < 3; j++) s[j] += SC[k * 3 + j]; }
    snow = { share: snowN / total, l: l / n2 / 255, r: s[0] / n2 / 255, g: s[1] / n2 / 255, b: s[2] / n2 / 255 };
  }
  // the brightest place (the light at the end of a path, the sun), and how light the ground is
  const bw = 24, bh = Math.max(8, Math.round((24 * H) / W)), cell = new Float64Array(bw * bh), cn = new Float64Array(bw * bh);
  let low = 0, lowN = 0;
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
    const i = (y * W + x) * 4, L = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255, k = Math.min(bh - 1, ((y * bh) / H) | 0) * bw + Math.min(bw - 1, ((x * bw) / W) | 0);
    cell[k] += L; cn[k]++; if (y > H * 0.67) { low += L; lowN++; }
  }
  const soft = (x, y) => { let s = 0, m = 0; for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const X = x + a, Y = y + b; if (X < 0 || Y < 0 || X >= bw || Y >= bh) continue; s += cell[Y * bw + X] / (cn[Y * bw + X] || 1); m++; } return s / m; };
  let spot = { x: 0.5, y: 0.4, l: 0 }, cells = 0;
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const l = soft(x, y), u = (x + 0.5) / bw, v = (y + 0.5) / bh, rank = l - 0.12 * Math.hypot(u - 0.5, v - 0.45);
    if (rank > (spot.rank ?? -9)) spot = { x: u, y: v, l, rank };
  }
  for (let k = 0; k < cell.length; k++) if (cell[k] / (cn[k] || 1) > spot.l * 0.85) cells++;
  spot.size = Math.sqrt(cells / cell.length);
  const pct = p => { let acc = 0; for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= p * total) return i / 255; } return 1; };
  const bandSum = bands.reduce((a, v) => a + v, 0) || 1;
  return {
    p1: pct(0.01), p5: pct(0.05), p25: pct(0.25), p50: pct(0.5), p75: pct(0.75), p95: pct(0.95), p99: pct(0.99),
    sat: satSum / total, sky: sky / total, green: green / total, skin: skin / total, warmLight: warmLight / total,
    bands: [...bands].map(v => v / bandSum), // colour make-up (sums to 1)
    wb: n > total * 0.04 ? { r: r / n, g: g / n, b: b / n } : null,
    landscape: W >= H, snow, spot, low: low / (lowN || 1), lean: leanOf(d, W, H),
  };
}

// How far the walls lean (degrees, + = clockwise). Left and right half are measured
// apart and averaged: a tower shot from below leans inward on both sides, which is
// perspective, not a crooked phone.
function leanOf(d, W, H) {
  const N = 61, half = [new Float64Array(N), new Float64Array(N)], L = new Float32Array(W * H), xx = new Float64Array(W * (H + 1)), yy = new Float64Array(W * (H + 1)), xy = new Float64Array(W * (H + 1));
  for (let i = 0; i < L.length; i++) L[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];
  for (let pass = 0; pass < 2; pass++) for (const o of [1, W]) { // soft edges give true angles
    if (o === 1) { let p = L[0]; for (let i = 1; i < L.length - 1; i++) { const v = L[i]; L[i] = (p + 2 * v + L[i + 1]) / 4; p = v; } } else for (let x = 0; x < W; x++) { let q = L[x]; for (let y = 1; y < H - 1; y++) { const i = y * W + x, v = L[i]; L[i] = (q + 2 * v + L[i + W]) / 4; q = v; } }
  }
  // a slightly leaning edge is a staircase of pixels: its lean only shows over a longer stretch
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, in1 = x > 0 && x < W - 1 && y > 0 && y < H - 1, gx = in1 ? L[i + 1] - L[i - 1] : 0, gy = in1 ? L[i + W] - L[i - W] : 0;
    xx[i + W] = xx[i] + gx * gx; yy[i + W] = yy[i] + gy * gy; xy[i + W] = xy[i] + gx * gy;
  }
  const R = 10;
  for (let y = R; y < H - R - 1; y += 3) for (let x = 2; x < W - 2; x++) {
    let a = 0, b = 0, c = 0;
    for (let k = -2; k <= 2; k++) { const t = (y - R) * W + x + k, u = (y + R + 1) * W + x + k; a += xx[u] - xx[t]; b += yy[u] - yy[t]; c += xy[u] - xy[t]; }
    if (a < 21 * 350 || a < b * 6) continue; // only clear, near-vertical edges along the whole stretch
    const k = Math.round(((0.5 * Math.atan2(2 * c, a - b) * 180) / Math.PI) * 2) + 30; // half-degree bins, ±15°
    if (k >= 0 && k < N) half[x < W / 2 ? 0 : 1][k] += Math.min(160, Math.sqrt(a / 21));
  }
  const peak = h => {
    let sum = 0, best = 0, at = 0;
    for (const v of h) sum += v;
    for (let k = 2; k < N - 2; k++) { const s = h[k - 2] + h[k - 1] + h[k] + h[k + 1] + h[k + 2]; if (s > best) { best = s; at = k; } }
    if (!sum) return null;
    let a = 0, w = 0; for (let k = at - 2; k <= at + 2; k++) { a += h[k] * k; w += h[k]; }
    return { a: (a / w - 30) / 2, s: (best / sum) * (N / 5), w: sum };
  };
  const [l, r] = half.map(peak);
  if (!l || !r || Math.min(l.s, r.s) < 1.6 || Math.min(l.w, r.w) < 0.15 * Math.max(l.w, r.w)) return null;
  if (Math.abs(l.a - r.a) > 8) return null; // the halves disagree: better no turn than a wrong one
  return { angle: (l.a + r.a) / 2, spread: Math.abs(l.a - r.a) };
}

// ---------- 2 · build a recipe for this photo ----------
// P = measure(), A = on-device AI result (analyzeStyle) or null, ctx = { geoPlain, segReady }
// → { adj: {key: amount}, hsl: [[h,s,l]×8], split: {...}, crop, straighten, bokeh, masks, notes }
export function recipe(id, P, A = null, ctx = {}) {
  const adj = {}, hsl = HSL_COLORS.map(() => [0, 0, 0]), notes = [];
  const add = (k, v) => { if (Number.isFinite(v) && Math.round(v)) adj[k] = Math.round((adj[k] || 0) + v); };
  const band = (name, h = 0, s = 0, l = 0) => { const t = hsl[BAND[name]]; t[0] += h; t[1] += s; t[2] += l; };
  const spread = P.p95 - P.p5, dark = P.p50 < 0.2, veryDark = P.p50 < 0.11;
  const people = A?.people?.length || 0;

  // exposure towards a target median (in stops ×50, the Exposure slider's scale)
  const target = { natural: 0.46, social: 0.53, story: 0.47, portrait: 0.5, landscape: 0.44, moody: 0.3, cinematic: 0.41, film: 0.47, bw: 0.45, lowlight: 0.36, forest: 0.38, alpine: 0.52, snow: 0.6, xmas: 0.2, streaks: 0.44 }[id];
  let ev = clamp(Math.log2(target / Math.max(0.04, P.p50)) * (id === 'lowlight' ? 0.55 : 0.75), -1.3, id === 'lowlight' ? 0.9 : 1.2);
  if (people && id !== 'moody' && id !== 'lowlight') ev = Math.max(ev, -0.3); // bright backgrounds shouldn't darken faces
  if (id === 'xmas') ev = clamp(ev * 0.4, -0.3, 0.35); // the night stays night; the houses get their own light
  if (id === 'forest') ev = clamp(ev, -0.5, 0.5);
  if (id === 'snow' && P.snow) { // white, not grey, and not burnt out: aim the snow itself just under white
    ev = clamp(2.2 * Math.log2(0.945 / P.snow.l), -0.1, 1.5);
    ev = Math.min(ev, Math.max(0, 2.2 * Math.log2(0.985 / Math.max(0.05, P.p99)) + 0.25));
  }
  // Protect the bright parts (sunset skies, windows): brighten only until they
  // approach white, and open the shadows for the rest. Faces may go a bit further.
  const roof = { landscape: 0.88, moody: 0.9, cinematic: 0.9, natural: 0.94, lowlight: 0.92, snow: 9, xmas: 9 }[id] || 0.96;
  const room = Math.max(0, Math.log2(roof / Math.max(0.05, P.p95))) * 1.1 + (people ? 0.35 : 0);
  if (ev > room) {
    const rest = ev - room; ev = room;
    if (id !== 'moody') add('shadows', clamp(rest * 42, 0, 45));
    notes.push('protected the bright areas');
  }
  add('exposure', ev * 50);
  if (Math.abs(ev) >= 0.15) notes.push(`${ev > 0 ? 'brightened' : 'darkened'} ${Math.abs(ev).toFixed(1)} EV`);

  // highlight / shadow recovery from the histogram tails
  if (P.p99 > 0.96 && !['bw', 'xmas', 'snow'].includes(id)) { add('highlights', -clamp((P.p99 - 0.9) * 320, 0, 60)); notes.push('recovered highlights'); }
  if (P.p1 < 0.04 && !['moody', 'bw', 'story', 'forest', 'xmas'].includes(id)) add('shadows', clamp((0.06 - P.p1) * 450, 0, 40));

  // white balance: grey-world on the midtones (stronger for natural looks, gentle for moods)
  if (P.wb && id !== 'bw' && id !== 'snow') {
    const { r, g, b } = P.wb, k = { natural: 1, social: 1, story: 0.8, portrait: 0.8, landscape: 0.8, moody: 0.5, cinematic: 0.7, film: 0.5, lowlight: 0.6, forest: 0.3, alpine: 0.5, xmas: 0.25, streaks: 0.3 }[id];
    const warm = clamp(((b - r) / g) * 110, -32, 32) * k, tint = clamp(((g - (r + b) / 2) / g) * 140, -22, 22) * k;
    add('warmth', warm); add('tint', tint);
    if (Math.abs(warm) > 6) notes.push(warm < 0 ? 'cooled a warm cast' : 'warmed a cool cast');
  }

  // masks made by a style; the editor has 4 mask places, shared with your own masks
  const masks = [], G = ctx.grids || {};
  const room4 = () => 4 - (ctx.masksUsed || 0) - masks.length;
  const mask = (m, a) => { if (room4() > 0) masks.push({ id: uid(), invert: false, ...m, adj: { ...Object.fromEntries(MASK_ADJ.map(k => [k, 0])), ...a } }); else if (!notes.includes(FULL_NOTE)) notes.push(FULL_NOTE); };
  const ai = (kind, a) => { if (G[kind]) mask({ type: 'ai', auto: kind, ai: { kind, ...G[kind] } }, a); return !!G[kind]; };
  let curve = null, straighten = null, streak = null, gmap = null;
  const lowSat = P.sat < 0.18, highSat = P.sat > 0.38;
  switch (id) {
    case 'natural':
      add('contrast', clamp((0.7 - spread) * 60, -10, 22));
      add('vibrance', lowSat ? 16 : highSat ? 0 : 8); add('clarity', 6); add('sharpness', 14);
      if (P.p1 > 0.06) add('blacks', -clamp((P.p1 - 0.02) * 300, 0, 25));
      break;
    case 'social':
      add('contrast', clamp((0.72 - spread) * 50, -5, 18) + 6);
      add('whites', P.p99 < 0.95 ? clamp((0.98 - P.p99) * 250, 0, 35) : 6);
      add('shadows', 12); add('vibrance', lowSat ? 26 : highSat ? 6 : 18); add('saturation', highSat ? 0 : 4);
      add('clarity', 18); add('texture', 10); add('sharpness', 24);
      if (P.p1 > 0.05) add('blacks', -15);
      notes.push('cropped 4:5 for the feed');
      break;
    case 'story':
      add('contrast', clamp((0.8 - spread) * 50, 0, 20) + 18);
      add('blacks', -14); add('vibrance', lowSat ? 24 : 14); add('saturation', highSat ? 0 : 6);
      add('clarity', 20); add('sharpness', 18); add('vignette', 10);
      notes.push('cropped 9:16 — keep text out of the shaded safe zones');
      break;
    case 'portrait':
      add('contrast', clamp((0.7 - spread) * 40, -8, 12));
      add('warmth', 5); add('texture', -22); add('clarity', -6); add('vibrance', 8); add('saturation', -4); add('sharpness', 10); add('vignette', 8);
      band('orange', -2, -8, 10); band('red', 0, -6, 4); // even, glowing skin
      if (people) notes.push(`flattering skin for ${people > 1 ? `${people} people` : 'the person'}`);
      break;
    case 'landscape': {
      const hazy = P.p5 > 0.1 && spread < 0.7;
      add('contrast', clamp((0.75 - spread) * 50, -5, 20) + 4);
      add('dehaze', hazy ? 20 : 8); add('clarity', 22); add('texture', 18); add('sharpness', 30);
      add('vibrance', lowSat ? 28 : highSat ? 8 : 20);
      const skyK = P.sky > 0.04 ? 1 : 0.4, greenK = P.green > 0.05 ? 1 : 0.4;
      band('blue', 0, 22 * skyK, -26 * skyK); band('aqua', 0, 12 * skyK, -12 * skyK);
      band('green', 4 * greenK, 22 * greenK, 4 * greenK); band('yellow', 4 * greenK, 10 * greenK, 0);
      if (P.sky > 0.04) notes.push('deepened the sky');
      if (P.green > 0.05) notes.push('richer greens');
      if (hazy) notes.push('cut haze');
      if (P.p99 > 0.9) add('highlights', -18);
      break;
    }
    case 'moody':
      add('contrast', 14); add('blacks', -38); add('highlights', -24); add('shadows', -6);
      add('saturation', -clamp(18 + P.sat * 50, 18, 38)); add('vibrance', -10);
      add('clarity', 10); add('vignette', 24); add('grain', 6); add('warmth', -6);
      band('green', 0, -30, -15); band('blue', 0, -20, -10); band('orange', 0, -10, 0);
      notes.push('crushed the blacks', 'muted the colours');
      break;
    case 'cinematic':
      add('contrast', -8); add('fade', 8); add('highlights', -16); add('shadows', 8);
      add('saturation', -10); add('vibrance', 10); add('clarity', 4); add('vignette', 14); add('sharpness', 10);
      band('blue', -10, 8, -6); band('aqua', 0, 10, -4); band('orange', 0, 10, 4);
      notes.push(people ? 'teal shadows, warm skin' : 'teal shadows, warm highlights');
      break;
    case 'film':
      add('warmth', 16); add('fade', 18); add('contrast', -6); add('highlights', -12); add('saturation', -8); add('vibrance', 6);
      add('grain', 14); add('clarity', -4); add('vignette', 10);
      band('green', -8, -12, 0); band('blue', 0, -12, 0);
      break;
    case 'bw': {
      add('saturation', -100);
      add('contrast', clamp((0.82 - spread) * 70, 0, 30) + 14); add('clarity', 16); add('sharpness', 20); add('grain', 8);
      if (P.p1 > 0.03) add('blacks', -18);
      if (P.p99 < 0.93) add('whites', 18);
      // per-photo colour mix: decide which colours become light or dark greys
      const B = P.bands;
      if (P.sky > 0.03 || B[5] > 0.15) { band('blue', 0, 0, -45); band('aqua', 0, 0, -25); notes.push('dramatic sky'); }
      if (P.skin > 0.03 || people) { band('orange', 0, 0, 25); band('red', 0, 0, 12); notes.push('bright, clean skin'); }
      if (P.green > 0.06 || B[3] > 0.2) { band('green', 0, 0, 20); band('yellow', 0, 0, 14); notes.push('lighter foliage'); }
      if (B[0] + B[7] > 0.3 && !(P.skin > 0.03)) band('red', 0, 0, -18);
      break;
    }
    case 'lowlight':
      add('shadows', clamp((0.32 - P.p50) * 160, 20, 55)); add('blacks', -10); add('highlights', -clamp(P.warmLight * 400, 10, 40));
      add('nr', veryDark ? 62 : dark ? 48 : 34); add('clarity', -4); add('saturation', -6); add('vibrance', 4); add('sharpness', 8);
      notes.push('lifted shadows', 'reduced noise');
      if (P.warmLight > 0.02) notes.push('tamed bright lights');
      break;
    case 'forest': {
      add('vibrance', highSat ? 2 : 8); add('warmth', 5); add('vignette', 14); add('glow', 20); add('sharpness', 12);
      band('green', -48, -6, 2); band('yellow', -18, 10, 4); band('aqua', -20, -20, 0);
      curve = [[0, 0.03], [0.25, -0.05], [0.5, 0], [0.75, 0.045], [1, -0.012]]; // soft S, blacks slightly lifted
      const g = clamp(P.low / 0.3, 0.35, 1), s = P.spot;
      if (s && s.l > 0.35 && s.l > P.p50 + 0.15) {
        const r = clamp(s.size * 0.7, 0.14, 0.34);
        mask({ type: 'radial', auto: 'light', radial: { cx: s.x, cy: s.y, rx: r, ry: r, rot: 0, feather: 0.9 } }, { exposure: 14, clarity: 22, texture: 18, glow: 22, warmth: 8 });
        notes.push('light at the brightest spot');
      }
      mask({ type: 'linear', auto: 'ground', linear: { x0: 0.5, y0: 0.96, x1: 0.5, y1: 0.6 } }, { exposure: -24 * g, shadows: -20 * g });
      notes.push('darker path');
      if (ai('canopy', { exposure: 14, dehaze: -14, saturation: 6 })) notes.push('glowing leaves');
      notes.push('greens towards gold');
      break;
    }
    case 'alpine':
      add('contrast', -12); add('shadows', 16); add('highlights', -10); add('fade', 12); add('warmth', 4); add('saturation', -8); add('vibrance', 6);
      add('clarity', 5); add('sharpness', 14); add('glow', 5);
      band('green', -50, -8, 7); band('yellow', -12, -4, 4); band('blue', -4, -22, 34); band('aqua', 0, -16, 24);
      if (ai('sky', { exposure: 9, saturation: -4, contrast: -10 })) notes.push('pale, soft sky');
      notes.push('lifted shadows', 'olive-gold greens');
      break;
    case 'snow': {
      add('contrast', 5); add('sharpness', 22); add('vibrance', lowSat ? 10 : 5);
      if (P.p99 > 0.97) add('highlights', -14);
      let wl = 0, tl = 0;
      if (P.snow) {
        // the exact warmth that turns this snow's colour to white (the slider works in linear light)
        const { r, g, b } = P.snow, q = Math.pow(b / r, 2.2), warm = clamp(((q - 1) / (q + 1) / 0.18) * 100, -25, 85), tint = clamp(((Math.pow((2 * g) / (r + b), 2.2) - 1) / 0.12) * 100, -40, 40) * 0.8;
        const part = G.sky ? 0.45 : 0.9; // most of it on the snow only, so a blue sky stays blue
        add('warmth', warm * part); add('tint', tint * part);
        if (G.sky) { wl = warm * 0.45; tl = tint * 0.45; }
        notes.push('white snow'); if (warm > 8) notes.push('removed the blue cast');
      } else { notes.push('no snow found — kept gentle'); add('clarity', 6); }
      const dull = P.sky < 0.06 ? 1 : 0.35; // a blue sky needs little
      if (ai('peak', { clarity: 26, dehaze: 16, texture: 12, warmth: wl, tint: tl })) notes.push('crisp peak'); else { add('clarity', 14); add('dehaze', 8); }
      if (ai('sky', { exposure: -14 * dull - 3, contrast: 8, dehaze: 8 * dull })) notes.push(dull === 1 ? 'grey sky a little darker' : 'sky kept');
      break;
    }
    case 'xmas':
      add('blacks', -26); add('contrast', 8); add('highlights', -20); add('warmth', 18); add('vibrance', 10); add('nr', veryDark ? 58 : 42); add('sharpness', 10); add('glow', 8); add('vignette', 10);
      band('orange', -4, 8, 0); band('yellow', -45, 4, 0); band('blue', 0, -14, -18);
      if (ai('facade', { exposure: 18, shadows: 24, highlights: -30, clarity: 14, warmth: 6 })) notes.push('lifted the houses'); else add('shadows', 14);
      if (ai('lights', { glow: 55, warmth: 10 })) notes.push('glowing lights'); else add('glow', 14);
      if (P.lean && Math.abs(P.lean.angle) > 0.7 && Math.abs(P.lean.angle) < 9 && ctx.geoPlain) { straighten = +(-P.lean.angle).toFixed(1); notes.push(`straightened the walls ${Math.abs(P.lean.angle).toFixed(1)}°`); }
      notes.push('deep blacks', 'warm gold light', 'reduced noise');
      break;
    case 'streaks': {
      add('contrast', 8); add('glow', 22); add('halation', 38); add('grain', 14); add('vignette', 18); add('dither', 22);
      gmap = { a: 65, c: ['#1b1464', '#8e3fd0', '#ffd84a'] };
      const s = ctx.streak;
      if (s?.grid) {
        const put = (kind, grid, a) => { const n = masks.length; mask({ type: 'ai', auto: kind, ai: { kind, ...grid } }, a); return masks.length > n ? masks[n].id : null; };
        const m = put('tap', s.grid, { clarity: 8 }), t = m && s.trees ? put('trees', s.trees, {}) : null;
        if (m && G.sky && room4() > 0) put('sky', G.sky, { exposure: 6 }); // ready to be subtracted too (Effects › Streaks › Keep off)
        if (m) streak = { a: 100, len: 75, ang: s.way.ang, ends: 70, vary: 80, mask: m, minus: t ? [t] : [] };
        notes.push(`streaks along ${s.way.by === 'level' ? 'the horizon' : s.way.by}`); if (t) notes.push('kept off the trees');
      } else notes.push('tap the thing that moves');
      notes.push('blue-purple shadows, yellow light');
      break;
    }
  }
  if (dark && id !== 'lowlight' && id !== 'xmas') add('nr', veryDark ? 30 : 16); // any dark photo gets some noise reduction

  // grading (colour wheels): hues set, strengths added
  const split = { natural: null, social: null, story: null, portrait: null, landscape: null, bw: null, lowlight: null,
    moody: { sh: 210, shs: 16, hi: 40, his: 6, bal: -10 },
    cinematic: { sh: 192, shs: 32, hi: 34, his: 26, bal: -8 },
    film: { sh: 200, shs: 8, hi: 40, his: 18, bal: 10 },
    forest: { sh: 215, shs: 3, hi: 44, his: 16, bal: 5 },
    alpine: { sh: 60, shs: 3, hi: 42, his: 12, bal: 5 },
    xmas: { sh: 230, shs: 6, hi: 42, his: 14, bal: -5 } }[id] || null;

  // geometry from the AI: crops and horizon
  let crop = null;
  const scenery = !people && (!A?.box || A.kind === 'landscape' || A.kind === 'architecture');
  const cropFor = (key, a) => {
    const c = A?.crops?.[key];
    if (!c) return keepPeople(centredCrop(a, P, A), a, P, A);
    // scenery stays wide: the largest crop of that shape, placed where the AI likes it
    if (scenery) return centredCrop(a, P, { aspect: A.aspect, box: { x: c.x, y: c.y + c.h * 0.05, w: c.w, h: c.h } });
    return keepPeople(c, a, P, A);
  };
  if (ctx.geoPlain) {
    if (id === 'social') crop = cropFor('post', 4 / 5);
    if (id === 'story') crop = cropFor('story', 9 / 16);
    if (id === 'cinematic' && ctx.letterbox) crop = cropFor('cine', 2.39);
  }
  if ((id === 'landscape' || id === 'natural') && A?.horizon && A.horizon.strength > 3.5 && Math.abs(A.horizon.angle) > 0.9 && Math.abs(A.horizon.angle) < 10) {
    straighten = -A.horizon.angle;
    notes.push(`levelled the horizon ${Math.abs(A.horizon.angle).toFixed(1)}°`);
  }

  // portrait: soft background (needs the person mask) + sharper eyes (radial masks on the eyes)
  let bokeh = 0;
  if (id === 'portrait') {
    // only with a person really detected: the mask model alone can "see" people in rocks or food
    if (ctx.segReady && (!A || A.people?.length)) { bokeh = 40; notes.push('softened the background'); } else notes.push('no person found — background left sharp');
    if (ctx.geoPlain) for (const p of (A?.people || []).slice(0, Math.max(0, 4 - (ctx.masksUsed || 0)))) { // the editor has 4 mask slots
      const m = eyeMask(p, ctx.aspect || 1);
      if (m) masks.push(m);
    }
    if (masks.length) notes.push(`sharpened ${masks.length > 1 ? `${masks.length} people’s eyes` : 'the eyes'}`);
  }
  return { id, adj, hsl, split, curve, streak, gmap, crop, straighten, bokeh, masks, notes };
}

// A radial mask over a person's eyes: more clarity and a touch of light.
function eyeMask(p, aspect) {
  const e = p.eyes || [];
  if (!e.length) return null;
  const cx = e.reduce((a, q) => a + q.x, 0) / e.length, cy = e.reduce((a, q) => a + q.y, 0) / e.length;
  // the shader measures both radii in picture-height units (x is scaled by the aspect)
  const span = e.length > 1 ? Math.hypot((e[0].x - e[1].x) * aspect, e[0].y - e[1].y) : (p.eyeSize || 0.05) * aspect * 0.45;
  if (!(span > 0.004)) return null;
  const rx = clamp(span * 0.95, 0.012, 0.3), ry = clamp(rx * 0.45, 0.008, 0.2);
  return { id: uid(), type: 'radial', invert: false, auto: 'eyes', radial: { cx, cy, rx, ry, rot: 0, feather: 0.6 },
    adj: { exposure: 6, contrast: 10, saturation: 0, warmth: 0, clarity: 45, tint: 0, highlights: 0, shadows: 8 } };
}

// Nobody gets cut off or pressed against the edge: slide the crop until everyone
// has a margin, or use the largest crop of that shape when they don't fit.
function keepPeople(c, a, P, A) {
  const L = (A?.people || []).map(p => p.box);
  if (!L.length) return c;
  const x0 = Math.min(...L.map(b => b.x)), y0 = Math.min(...L.map(b => b.y)), x1 = Math.max(...L.map(b => b.x + b.w)), y1 = Math.max(...L.map(b => b.y + b.h));
  const fit = (c, k) => {
    const mx = c.w * k, my = c.h * k;
    if (x1 - x0 + 2 * mx > c.w || y1 - y0 + 2 * my > c.h) return null;
    return { ...c, x: clamp(clamp(c.x, x1 + mx - c.w, x0 - mx), 0, 1 - c.w), y: clamp(clamp(c.y, y1 + my - c.h, y0 - my), 0, 1 - c.h) };
  };
  const big = centredCrop(a, P, { ...A, box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } });
  return fit(c, 0.09) || fit(big, 0.06) || big;
}

// Fallback crop (no AI): the given shape, as large as fits, centred on the subject or the frame.
function centredCrop(a, P, A) {
  const imgA = A?.aspect || (P.landscape ? 4 / 3 : 3 / 4);
  let w = 1, h = imgA / a;
  if (h > 1) { h = 1; w = a / imgA; }
  const box = A?.box, cx = box ? box.x + box.w / 2 : 0.5, cy = box ? box.y + box.h * 0.45 : 0.5;
  return { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h };
}

// ---------- 3 · apply / change strength / remove ----------
// All changes go through the remembered "applied" amounts, so the photo
// returns exactly to where it was, user tweaks included.
const getN = (e, k) => e[k] || 0;
// replaces = automatic "Enhanced" amounts already on the photo: the style takes
// their place (100% = only the style, 0% = only Enhanced) instead of stacking.
export function enhancedIn(e, enhanced) {
  return Object.fromEntries(Object.entries(enhanced || {}).filter(([k, v]) => v && e[k] === v));
}
export function applyStyle(e, R, strength = 100, extra = {}, replaces = {}) {
  if (Object.keys(replaces).length) {
    const adj = { ...R.adj };
    for (const [k, v] of Object.entries(replaces)) adj[k] = (adj[k] || 0) - v;
    R = { ...R, adj };
  }
  // the recipe is remembered without the mask pictures: those are kept once, in the masks themselves
  const slim = { ...R, masks: R.masks.map(m => (m.ai ? { ...m, ai: { kind: m.ai.kind } } : m)) };
  const st = { id: R.id, strength, r: slim, applied: { adj: {}, hsl: HSL_COLORS.map(() => [0, 0, 0]), split: {}, bokeh: 0 },
    prevGeo: structuredClone(e.geo), prevSplitHues: e.split ? { sh: e.split.sh, hi: e.split.hi, bal: e.split.bal } : null, maskIds: [], ...extra };
  if (R.split) { e.split.sh = R.split.sh; e.split.hi = R.split.hi; e.split.bal = R.split.bal ?? e.split.bal; }
  if (R.crop) e.geo.crop = { ...R.crop };
  if (R.straighten != null) e.geo.straighten = +(e.geo.straighten + R.straighten).toFixed(1);
  for (const m of R.masks) { const c = structuredClone(m); e.masks.push(c); st.maskIds.push(c.id); }
  if (R.streak) { st.prevStreak = structuredClone(e.streak); e.streak = structuredClone(R.streak); }
  if (R.gmap) { st.prevGmap = structuredClone(e.gmap); e.gmap = structuredClone(R.gmap); }
  e.autoStyle = st;
  setStrength(e, strength);
  return st;
}

export function setStrength(e, strength) {
  const st = e.autoStyle;
  if (!st) return;
  const k = clamp(strength, 0, 100) / 100, R = st.r, A = st.applied;
  for (const [key, full] of Object.entries(R.adj)) {
    const [lo, hi] = rangeOf(key), base = getN(e, key) - (A.adj[key] || 0);
    const v = clamp(Math.round(base + full * k), lo, hi);
    e[key] = v; A.adj[key] = v - base;
  }
  R.hsl.forEach((t, i) => t.forEach((full, j) => {
    const base = e.hsl[i][j] - A.hsl[i][j], v = clamp(Math.round(base + full * k), -100, 100);
    e.hsl[i][j] = v; A.hsl[i][j] = v - base;
  }));
  if (R.curve) setCurve(e, st, k);
  if (R.streak) e.streak.len = Math.round(R.streak.len * k);
  if (R.gmap) e.gmap.a = Math.round(R.gmap.a * k);
  if (R.split) for (const key of ['shs', 'his']) {
    const base = (e.split[key] || 0) - (A.split[key] || 0), v = clamp(Math.round(base + (R.split[key] || 0) * k), 0, 100);
    e.split[key] = v; A.split[key] = v - base;
  }
  if (R.bokeh) { const base = (e.bokeh || 0) - A.bokeh, v = clamp(Math.round(base + R.bokeh * k), 0, 100); e.bokeh = v; A.bokeh = v - base; }
  for (const id of st.maskIds) {
    const m = e.masks.find(x => x.id === id), full = R.masks.find(x => x.id === id) || R.masks[st.maskIds.indexOf(id)];
    if (m && full) for (const key of Object.keys(m.adj)) m.adj[key] = Math.round((full.adj[key] || 0) * k);
  }
  st.strength = Math.round(clamp(strength, 0, 100));
}

// The style's curve is added on top of whatever curve is there: every point moves by the
// style's own amount, so your points stay yours and come back exactly on removal.
function setCurve(e, st, k) {
  const xs = st.r.curve.map(p => p[0]), ys = st.r.curve.map(p => p[1]);
  const delta = x => { let i = 0; while (i < xs.length - 2 && x > xs[i + 1]) i++; const t = clamp((x - xs[i]) / (xs[i + 1] - xs[i]), 0, 1); return ys[i] + (ys[i + 1] - ys[i]) * t; };
  const c = st.curve ||= { base: structuredClone(e.curves.m), k: 0, out: null };
  const now = e.curves.m;
  // moved a point since? then take the style's share off what's there now
  if (c.out && JSON.stringify(now) !== c.out) c.base = now.map(([x, y]) => [x, clamp(y - delta(x) * c.k, 0, 1)]).filter(([x, y], i, all) => !(c.added || []).includes(x) || Math.abs(y - lineAt(all, i)) > 0.012);
  c.k = k;
  if (!k) { e.curves.m = structuredClone(c.base); c.out = JSON.stringify(e.curves.m); return; }
  const f = curveSamples(c.base), at = x => { const p = x * 255, i = Math.min(254, Math.floor(p)); return f[i] + (f[i + 1] - f[i]) * (p - i); };
  c.added = xs.filter(x => !c.base.some(p => Math.abs(p[0] - x) < 0.04));
  const pts = [...c.base, ...c.added.map(x => [x, at(x)])].sort((a, b) => a[0] - b[0]);
  e.curves.m = pts.map(([x, y]) => [x, +clamp(y + delta(x) * k, 0, 1).toFixed(4)]);
  c.out = JSON.stringify(e.curves.m);
}
const lineAt = (p, i) => { const a = p[i - 1], b = p[i + 1]; return !a || !b ? p[i][1] : a[1] + ((b[1] - a[1]) * (p[i][0] - a[0])) / (b[0] - a[0] || 1); };

export function removeStyle(e) {
  const st = e.autoStyle;
  if (!st) return;
  setStrength(e, 0);
  e.masks = e.masks.filter(m => !st.maskIds.includes(m.id));
  if (st.r.crop || st.r.straighten != null) {
    if (st.r.crop) e.geo.crop = { ...st.prevGeo.crop };
    if (st.r.straighten != null) e.geo.straighten = st.prevGeo.straighten;
  }
  if (st.prevStreak) e.streak = st.prevStreak;
  if (st.prevGmap) e.gmap = st.prevGmap;
  if (st.r.split && st.prevSplitHues) Object.assign(e.split, st.prevSplitHues);
  e.autoStyle = null;
}

// Only what the Info panel and history need (the recipe can be large).
export const styleSummary = st => (st ? { id: st.id, strength: st.strength } : null);
