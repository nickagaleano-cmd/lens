// Auto Edit by style. Each style first measures this photo (tone histogram,
// colour make-up, white balance, sky/greenery/skin, and the on-device AI's
// faces, eyes, subject and horizon), then builds adjustments for it — not a
// fixed filter. The result is ordinary edits (sliders, HSL, grading, masks,
// crop) added on top of the photo's current edit, so everything stays
// editable; the exact amounts added are remembered, so strength can be
// changed and the style removed without touching the user's own tweaks.
import { clamp, uid } from './util.js';
import { HSL_COLORS } from './gl.js';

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
];
export const styleName = id => STYLES.find(s => s.id === id)?.name ?? id;

// Slider ranges, so added amounts never push a slider past its end.
const RANGE = { sharpness: [0, 100], nr: [0, 100], grain: [0, 100], fade: [0, 100], bokeh: [0, 100] };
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
  const pct = p => { let acc = 0; for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= p * total) return i / 255; } return 1; };
  const bandSum = bands.reduce((a, v) => a + v, 0) || 1;
  return {
    p1: pct(0.01), p5: pct(0.05), p25: pct(0.25), p50: pct(0.5), p75: pct(0.75), p95: pct(0.95), p99: pct(0.99),
    sat: satSum / total, sky: sky / total, green: green / total, skin: skin / total, warmLight: warmLight / total,
    bands: [...bands].map(v => v / bandSum), // colour make-up (sums to 1)
    wb: n > total * 0.04 ? { r: r / n, g: g / n, b: b / n } : null,
    landscape: W >= H,
  };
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
  const target = { natural: 0.46, social: 0.53, story: 0.47, portrait: 0.5, landscape: 0.44, moody: 0.3, cinematic: 0.41, film: 0.47, bw: 0.45, lowlight: 0.36 }[id];
  let ev = clamp(Math.log2(target / Math.max(0.04, P.p50)) * (id === 'lowlight' ? 0.55 : 0.75), -1.3, id === 'lowlight' ? 0.9 : 1.2);
  if (people && id !== 'moody' && id !== 'lowlight') ev = Math.max(ev, -0.3); // bright backgrounds shouldn't darken faces
  // Protect the bright parts (sunset skies, windows): brighten only until they
  // approach white, and open the shadows for the rest. Faces may go a bit further.
  const roof = { landscape: 0.88, moody: 0.9, cinematic: 0.9, natural: 0.94, lowlight: 0.92 }[id] || 0.96;
  const room = Math.max(0, Math.log2(roof / Math.max(0.05, P.p95))) * 1.1 + (people ? 0.35 : 0);
  if (ev > room) {
    const rest = ev - room; ev = room;
    if (id !== 'moody') add('shadows', clamp(rest * 42, 0, 45));
    notes.push('protected the bright areas');
  }
  add('exposure', ev * 50);
  if (Math.abs(ev) >= 0.15) notes.push(`${ev > 0 ? 'brightened' : 'darkened'} ${Math.abs(ev).toFixed(1)} EV`);

  // highlight / shadow recovery from the histogram tails
  if (P.p99 > 0.96 && id !== 'bw') { add('highlights', -clamp((P.p99 - 0.9) * 320, 0, 60)); notes.push('recovered highlights'); }
  if (P.p1 < 0.04 && !['moody', 'bw', 'story'].includes(id)) add('shadows', clamp((0.06 - P.p1) * 450, 0, 40));

  // white balance: grey-world on the midtones (stronger for natural looks, gentle for moods)
  if (P.wb && id !== 'bw') {
    const { r, g, b } = P.wb, k = { natural: 1, social: 1, story: 0.8, portrait: 0.8, landscape: 0.8, moody: 0.5, cinematic: 0.7, film: 0.5, lowlight: 0.6 }[id];
    const warm = clamp(((b - r) / g) * 110, -32, 32) * k, tint = clamp(((g - (r + b) / 2) / g) * 140, -22, 22) * k;
    add('warmth', warm); add('tint', tint);
    if (Math.abs(warm) > 6) notes.push(warm < 0 ? 'cooled a warm cast' : 'warmed a cool cast');
  }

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
  }
  if (dark && id !== 'lowlight') add('nr', veryDark ? 30 : 16); // any dark photo gets some noise reduction

  // grading (colour wheels): hues set, strengths added
  const split = { natural: null, social: null, story: null, portrait: null, landscape: null, bw: null, lowlight: null,
    moody: { sh: 210, shs: 16, hi: 40, his: 6, bal: -10 },
    cinematic: { sh: 192, shs: 32, hi: 34, his: 26, bal: -8 },
    film: { sh: 200, shs: 8, hi: 40, his: 18, bal: 10 } }[id];

  // geometry from the AI: crops and horizon
  let crop = null, straighten = null;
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
  const masks = [];
  if (id === 'portrait') {
    // only with a person really detected: the mask model alone can "see" people in rocks or food
    if (ctx.segReady && (!A || A.people?.length)) { bokeh = 40; notes.push('softened the background'); } else notes.push('no person found — background left sharp');
    if (ctx.geoPlain) for (const p of (A?.people || []).slice(0, Math.max(0, 4 - (ctx.masksUsed || 0)))) { // the editor has 4 mask slots
      const m = eyeMask(p, ctx.aspect || 1);
      if (m) masks.push(m);
    }
    if (masks.length) notes.push(`sharpened ${masks.length > 1 ? `${masks.length} people’s eyes` : 'the eyes'}`);
  }
  return { id, adj, hsl, split, crop, straighten, bokeh, masks, notes };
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
  const st = { id: R.id, strength, r: R, applied: { adj: {}, hsl: HSL_COLORS.map(() => [0, 0, 0]), split: {}, bokeh: 0 },
    prevGeo: structuredClone(e.geo), prevSplitHues: e.split ? { sh: e.split.sh, hi: e.split.hi, bal: e.split.bal } : null, maskIds: [], ...extra };
  if (R.split) { e.split.sh = R.split.sh; e.split.hi = R.split.hi; e.split.bal = R.split.bal ?? e.split.bal; }
  if (R.crop) e.geo.crop = { ...R.crop };
  if (R.straighten != null) e.geo.straighten = +(e.geo.straighten + R.straighten).toFixed(1);
  for (const m of R.masks) { const c = structuredClone(m); e.masks.push(c); st.maskIds.push(c.id); }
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

export function removeStyle(e) {
  const st = e.autoStyle;
  if (!st) return;
  setStrength(e, 0);
  e.masks = e.masks.filter(m => !st.maskIds.includes(m.id));
  if (st.r.crop || st.r.straighten != null) {
    if (st.r.crop) e.geo.crop = { ...st.prevGeo.crop };
    if (st.r.straighten != null) e.geo.straighten = st.prevGeo.straighten;
  }
  if (st.r.split && st.prevSplitHues) Object.assign(e.split, st.prevSplitHues);
  e.autoStyle = null;
}

// Only what the Info panel and history need (the recipe can be large).
export const styleSummary = st => (st ? { id: st.id, strength: st.strength } : null);
