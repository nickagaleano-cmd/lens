// Composition scoring (runs in the vision worker; no DOM). Geometry is in
// "view units": x ∈ [0, A], y ∈ [0, 1], where A = view width / height.

// Camera modes. `framing:false` modes skip the scorer entirely.
export const MODES = [
  { id: 'night', label: 'Night', framing: false },
  { id: 'photo', label: 'Photo', framing: false },
  { id: 'auto', label: 'Auto' },
  { id: 'portrait', label: 'Portrait', fill: 0.42, eyeY: 1 / 3, headroom: [0.04, 0.14], lead: 0.9, clutter: 0.8 },
  { id: 'fullbody', label: 'Full body', fill: 0.3, headroom: [0.04, 0.12], footroom: [0.02, 0.1], lead: 0.6, clutter: 0.8 },
  { id: 'group', label: 'Group', fill: 0.45, eyeY: 0.36, headroom: [0.05, 0.16], lead: 0, clutter: 0.7, centerOK: true },
  { id: 'street', label: 'Street', fill: 0.12, eyeY: 1 / 3, headroom: [0.03, 0.4], thirds: 1.6, lead: 1.4, clutter: 0.5 },
  { id: 'food', label: 'Food', fill: 0.4, lead: 0, clutter: 1.4, centerOK: true },
  { id: 'landscape', label: 'Landscape', horizonMode: true, clutter: 1.0 },
  // internal: picked by Auto, not shown in the mode strip
  { id: 'pet', label: 'Pet', hidden: true, fill: 0.35, eyeY: 0.4, headroom: [0.05, 0.2], lead: 0.8, clutter: 1.0, centerOK: true },
];
export const ANIMALS = new Set(['cat', 'dog', 'bird', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra', 'giraffe', 'teddy bear']);
export const MODE = Object.fromEntries(MODES.map(m => [m.id, m]));

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const area = r => Math.max(0, r.w) * Math.max(0, r.h);
export function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}
export const iou = (a, b) => { const i = overlap(a, b); return i / (area(a) + area(b) - i || 1); };
const union = boxes => {
  const x0 = Math.min(...boxes.map(b => b.x)), y0 = Math.min(...boxes.map(b => b.y));
  const x1 = Math.max(...boxes.map(b => b.x + b.w)), y1 = Math.max(...boxes.map(b => b.y + b.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};

// ---------- people from pose landmarks ----------
export const LM = { nose: 0, le: 2, re: 5, lear: 7, rear: 8, ls: 11, rs: 12, lel: 13, rel: 14, lw: 15, rw: 16, lh: 23, rh: 24, lk: 25, rk: 26, la: 27, ra: 28 };
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, v: Math.min(a.v, b.v) });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// lm: normalised landmarks; map(x, y) → [vx, vy]
export function personFromPose(lm, map) {
  const p = {};
  for (const [k, i] of Object.entries(LM)) { const q = lm[i]; const [x, y] = map(q.x, q.y); p[k] = { x, y, v: q.visibility ?? 1 }; }
  const vis = Object.values(p).filter(q => q.v > 0.5);
  if (vis.length < 3) return null;
  const eye = mid(p.le, p.re), sh = mid(p.ls, p.rs);
  const headSize = Math.max(dist(p.lear, p.rear), dist(p.ls, p.rs) * 0.45, Math.abs(sh.y - eye.y) * 0.8, 0.015);
  const headTop = eye.y - headSize * 0.95;
  const x0 = Math.min(...vis.map(q => q.x)) - headSize * 0.3, x1 = Math.max(...vis.map(q => q.x)) + headSize * 0.3;
  let y1 = Math.max(...vis.map(q => q.y));
  const ankles = [p.la, p.ra].filter(a => a.v > 0.5);
  const feetY = ankles.length ? Math.max(...ankles.map(a => a.y)) + headSize * 0.3 : null;
  if (feetY) y1 = Math.max(y1, feetY);
  const y0 = Math.min(headTop, ...vis.map(q => q.y));
  const earMid = mid(p.lear, p.rear), d = (p.nose.x - earMid.x) / headSize;
  return {
    box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
    eye: eye.v > 0.4 ? eye : { x: (x0 + x1) / 2, y: y0 + headSize },
    headTop, headSize, feetY,
    facing: d > 0.35 ? 1 : d < -0.35 ? -1 : 0,
    joints: ['lel', 'rel', 'lw', 'rw', 'lh', 'rh', 'lk', 'rk', 'la', 'ra'].map(k => p[k]).filter(q => q.v > 0.5),
    pts: p,
  };
}
export function personFromBox(box) {
  return { box, eye: { x: box.x + box.w / 2, y: box.y + box.h * 0.11 }, headTop: box.y, headSize: box.h * 0.12, feetY: null, facing: 0, joints: [], pts: null };
}
// Face-only detection (close-ups, selfies): a head box + eye keypoints. The
// "body" is assumed to continue below the face so headroom/thirds still work.
export function personFromFace(f) {
  const b = f.box, eye = f.eyes || { x: b.x + b.w / 2, y: b.y + b.h * 0.4 };
  const headTop = b.y - b.h * 0.2;
  const facing = f.nose && f.eyes ? ((f.nose.x - eye.x) / b.w > 0.12 ? 1 : (f.nose.x - eye.x) / b.w < -0.12 ? -1 : 0) : 0;
  return { box: { x: b.x - b.w * 0.45, y: headTop, w: b.w * 1.9, h: b.h * 2.4 }, eye, headTop, headSize: b.h, feetY: null, facing, joints: [], pts: null, face: true };
}

// Picks the subject for a mode. Returns null if nothing suitable.
export function pickSubject(mode, scene) {
  let { people, objects, sal } = scene;
  const pets = objects.filter(o => ANIMALS.has(o.label)), things = objects.filter(o => !ANIMALS.has(o.label));
  // No body found but a face is: treat the face as the person (close-ups).
  if (!people.length && scene.faces?.length) people = scene.faces.map(personFromFace);
  if (mode === 'auto') {
    if (people.length >= 2) mode = 'group';
    else if (people.length === 1) mode = people[0].feetY ? 'fullbody' : 'portrait';
    else if (pets.length) mode = 'pet';
    else if (things.length) mode = 'food';
    else if (scene.horizon) mode = 'landscape';
    else if (sal || scene.spread) mode = 'food';
    else return null;
  }
  if (mode === 'pet' || ((mode === 'portrait' || mode === 'street') && !people.length && pets.length)) {
    const p = pets.slice().sort((a, b) => area(b.box) - area(a.box))[0];
    if (p) return { mode: 'pet', kind: 'pet', box: p.box, anchor: { x: p.box.x + p.box.w / 2, y: p.box.y + p.box.h * 0.3 }, headTop: p.box.y, facing: 0, joints: null, label: p.label };
  }
  const M = MODE[mode];
  if (M.horizonMode) return { mode, kind: 'landscape' };
  const biggest = arr => arr.slice().sort((a, b) => area(b.box) - area(a.box))[0];
  if (mode === 'group') {
    if (!people.length) return null;
    // Ignore tiny background passers-by (< 30% of the largest person's height).
    const maxH = Math.max(...people.map(p => p.box.h));
    const members = people.filter(p => p.box.h > maxH * 0.3);
    const box = union(members.map(m => m.box));
    const eyeY = members.reduce((s, m) => s + m.eye.y, 0) / members.length;
    return { mode, kind: 'people', box, anchor: { x: box.x + box.w / 2, y: eyeY }, headTop: Math.min(...members.map(m => m.headTop)), facing: 0, members, joints: members.flatMap(m => m.joints), feetY: null };
  }
  if (mode === 'food') {
    const o = biggest(things.length ? things : objects);
    if (o) return { mode, kind: 'object', box: o.box, anchor: { x: o.box.x + o.box.w / 2, y: o.box.y + o.box.h / 2 }, headTop: null, facing: 0, joints: null, label: o.label };
    const z = sal || scene.spread;
    if (z) return { mode, kind: 'salient', box: z.box, anchor: z.anchor, headTop: null, facing: 0, joints: null };
    return null;
  }
  // portrait / fullbody / street
  const p = biggest(people);
  if (p) return { mode, kind: 'person', box: p.box, anchor: p.eye, headTop: p.headTop, headSize: p.headSize, facing: p.facing, joints: p.joints, feetY: p.feetY, pts: p.pts, members: [p] };
  if (mode === 'street' && sal) return { mode, kind: 'salient', box: sal.box, anchor: sal.anchor, headTop: null, facing: 0, joints: null };
  return null;
}

// ---------- candidates ----------
function candidates(s, scene, cropA, live) {
  const A = scene.A, M = MODE[s.mode];
  const hMax = Math.min(1, A / cropA);
  const scales = live ? [1.15, 1, 0.85, 0.7, 0.55] : [1, 0.88, 0.76, 0.64, 0.52];
  const out = [];
  for (const k of scales) {
    const h = hMax * k, w = h * cropA;
    if (s.kind === 'landscape') {
      const hy = scene.horizon ? scene.horizon.y : 0.5;
      for (const fy of [1 / 3, 2 / 3, 0.5]) out.push({ x: (A - w) / 2, y: hy - fy * h, w, h, k });
      continue;
    }
    let y;
    if (s.mode === 'fullbody' && s.feetY) y = (s.headTop + s.feetY) / 2 - h / 2;
    else if (M.eyeY) y = s.anchor.y - M.eyeY * h;
    else y = s.anchor.y - h / 2;
    for (const fx of [1 / 3, 1 / 2, 2 / 3]) out.push({ x: s.anchor.x - fx * w, y, w, h, k });
    // "fit": whole subject, centred, with a little headroom
    out.push({ x: s.box.x + s.box.w / 2 - w / 2, y: (s.headTop ?? s.box.y) - 0.07 * h, w, h, k });
  }
  // Live mode may peek outside the view (→ movement hints); stills stay inside.
  const slack = live ? 0.22 : 0;
  for (const c of out) {
    c.x = clamp(c.x, Math.min(0, A - c.w) - slack * c.w, Math.max(0, A - c.w) + slack * c.w);
    c.y = clamp(c.y, Math.min(0, 1 - c.h) - slack * c.h, Math.max(0, 1 - c.h) + slack * c.h);
  }
  return out;
}

// ---------- scoring ----------
export function scoreCrop(c, s, scene, { live = true, prev = null } = {}) {
  const M = MODE[s.mode];
  const rx = x => (x - c.x) / c.w, ry = y => (y - c.y) / c.h;
  let sc = 0;
  const parts = {};

  if (s.kind === 'landscape') {
    if (scene.horizon) {
      const hy = ry(scene.horizon.y), d = Math.min(Math.abs(hy - 1 / 3), Math.abs(hy - 2 / 3));
      parts.horizon = 1.5 * Math.max(0, 1 - d / 0.1) - (Math.abs(hy - 0.5) < 0.06 ? 0.8 : 0);
    }
  } else {
    const ax = rx(s.anchor.x), ay = ry(s.anchor.y);
    // Rule of thirds for the anchor (eyes / centre of mass).
    const dT = Math.min(Math.abs(ax - 1 / 3), Math.abs(ax - 2 / 3)), dC = Math.abs(ax - 0.5);
    const centerOK = M.centerOK || s.facing === 0;
    parts.thirds = (M.thirds || 1) * Math.max(0, 1 - dT / 0.12, (centerOK ? 0.85 : 0.45) * (1 - dC / 0.12));
    const eyeY = M.eyeY ?? (s.mode === 'fullbody' ? null : 0.5);
    if (eyeY != null) {
      const dY = s.kind === 'object' || s.kind === 'salient' || s.kind === 'pet' ? Math.min(Math.abs(ay - 1 / 3), Math.abs(ay - 0.5), Math.abs(ay - 2 / 3)) : Math.abs(ay - eyeY);
      parts.thirdsY = 0.8 * Math.max(0, 1 - dY / 0.15);
    }
    // Headroom: never cut the head; a small gap reads best.
    if (s.headTop != null) {
      const gap = (s.headTop - c.y) / c.h, [lo, hi] = M.headroom || [0.04, 0.16];
      parts.headroom = gap < 0 ? -2 - 8 * -gap : gap < lo ? gap / lo : gap <= hi ? 1 : Math.max(0, 1 - (gap - hi) / 0.2);
    }
    // Footroom for full body: feet inside with a small margin.
    if (s.mode === 'fullbody') {
      if (s.feetY) {
        const g = 1 - ry(s.feetY), [lo, hi] = M.footroom;
        parts.feet = g < 0 ? -2 - 6 * -g : g < lo ? g / lo : g <= hi ? 1 : Math.max(0, 1 - (g - hi) / 0.2);
      } else parts.feet = -0.6; // no feet visible yet → nudges "step back"
    }
    // Don't crop through joints; ankles just past the edge is the worst.
    if (s.joints?.length) {
      const tol = 0.035;
      let pen = 0;
      for (const j of s.joints) {
        const jx = rx(j.x), jy = ry(j.y);
        if (jx > 0 && jx < 1 && (Math.abs(jy) < tol || Math.abs(jy - 1) < tol)) pen++;
        if (jy > 0 && jy < 1 && (Math.abs(jx) < tol || Math.abs(jx - 1) < tol)) pen++;
      }
      parts.joints = -0.9 * pen;
    }
    // Groups: every face in, nobody sliced by the side edges.
    if (s.members && s.members.length > 1) {
      let pen = 0;
      for (const m of s.members) {
        const ex = rx(m.eye.x), ey = ry(m.eye.y);
        if (ex < 0.03 || ex > 0.97 || ey < 0.03 || ey > 0.97) pen += 1.5;
        const cut = (Math.max(0, c.x - m.box.x) + Math.max(0, m.box.x + m.box.w - (c.x + c.w))) / (m.box.w || 1);
        pen += 2 * cut;
      }
      parts.group = -pen;
    }
    // Completeness / side cuts.
    const b = s.box, inside = overlap(b, c) / (area(b) || 1);
    if (s.kind === 'object' || s.kind === 'salient' || s.kind === 'pet') parts.whole = 1.2 * inside - (inside < 0.92 ? 1.2 : 0);
    else if (s.kind === 'person') parts.whole = -2.5 * (Math.max(0, c.x - b.x) + Math.max(0, b.x + b.w - (c.x + c.w))) / (b.w || 1);
    // Fill: subject takes a pleasing share of the frame.
    const fill = (area(b) * inside) / area(c);
    parts.fill = Math.max(0, 1 - Math.abs(Math.log(Math.max(fill, 1e-3) / (M.fill || 0.3))) / 1.3);
    // Lead room: more space on the side the subject faces.
    if (s.facing && M.lead) parts.lead = M.lead * (clamp(0.5 + s.facing * (0.5 - ax) * 4, 0, 1) - 0.5);
    // Horizon through the middle of a portrait looks static.
    if (scene.horizon && scene.horizon.strength > 3) {
      const hy = ry(scene.horizon.y);
      if (hy > 0.1 && hy < 0.9 && Math.abs(hy - 0.5) < 0.06) parts.horizon = -0.4;
    }
  }

  // Sharpness: keep the crisp, in-focus part of the scene; drop soft areas.
  if (scene.grad && scene.grad.mean > 0) parts.sharp = 0.35 * clamp(Math.log((scene.grad.boxMean(c) + 1) / (scene.grad.mean + 1)), -1, 1);
  // Exposure: a well-exposed crop (mid-tones, few blown or crushed pixels).
  if (scene.lum) {
    const m = scene.lum.mean(c) / 255, clip = scene.lum.clip(c);
    parts.exposure = 0.4 * (1 - Math.min(1, Math.abs(m - 0.47) / 0.35)) - 1.5 * clip;
  }
  // Background clutter at the edges (busy detail sliced by the frame).
  if (scene.grad) parts.clutter = -(M.clutter ?? 0.8) * clamp((edgeEnergy(c, scene) - 1.15) * 0.6, 0, 1.2);

  if (live) {
    const out = 1 - overlap(c, { x: 0, y: 0, w: scene.A, h: 1 }) / area(c);
    parts.reach = -1.5 * out - 0.5 * Math.abs(Math.log(c.k || 1));
  }
  if (prev) parts.stable = 0.6 * iou(c, prev);
  for (const v of Object.values(parts)) sc += v;
  return { score: sc, parts };
}

// Mean gradient energy in thin bands just inside each crop edge, relative to
// the frame average. >1 means the edges cut through busy detail.
function edgeEnergy(c, scene) {
  const g = scene.grad;
  const t = 0.045 * c.h, bands = [
    { x: c.x, y: c.y, w: c.w, h: t }, { x: c.x, y: c.y + c.h - t, w: c.w, h: t },
    { x: c.x, y: c.y, w: t, h: c.h }, { x: c.x + c.w - t, y: c.y, w: t, h: c.h },
  ].map(b => g.mean > 0 ? g.boxMean(b) / g.mean : 1);
  bands.sort((a, b) => b - a);
  return (bands[0] + bands[1]) / 2;
}

// Best crop for subject s. `current` (view units) is scored too so callers
// can tell whether the suggestion is actually better.
export function bestCrop(s, scene, { cropA = scene.A, live = true, prev = null, current = null } = {}) {
  const all = candidates(s, scene, cropA, live).map(c => ({ c, ...scoreCrop(c, s, scene, { live, prev }) }));
  all.sort((a, b) => b.score - a.score);
  const view = current || { x: 0, y: 0, w: scene.A, h: 1, k: 1 };
  return { best: all[0], all, view: { c: view, ...scoreCrop(view, s, scene, { live: false }) } };
}

// Top-n distinct crops across several aspect ratios (for "Find best frame").
// Returns [{ c, score, aspect, label }] in view units, best first.
export function topCrops(s, scene, aspects, n = 3) {
  const pool = [];
  for (const { a, label } of aspects) {
    const { all } = bestCrop(s, scene, { cropA: a, live: false });
    for (const r of all.slice(0, 3)) pool.push({ ...r, aspect: a, label });
  }
  pool.sort((x, y) => y.score - x.score);
  const out = [];
  for (const r of pool) {
    // skip near-duplicates (same framing) and pure "no crop" results
    if (out.some(o => iou(o.c, r.c) > 0.72)) continue;
    if (r.c.w > scene.A * 0.985 && r.c.h > 0.985) continue;
    out.push(r);
    if (out.length === n) break;
  }
  return out;
}

// ---------- image statistics (luma grid) ----------
// Builds a Sobel gradient map + integral image, horizon estimate and a
// saliency box from an RGBA image. toView/fromView convert grid ↔ view units.
export function imageStats(rgba, w, h, toGrid) {
  const L = new Float32Array(w * h);
  for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.2126 * rgba[j] + 0.7152 * rgba[j + 1] + 0.0722 * rgba[j + 2];
  const G = new Float32Array(w * h), row = new Float64Array(h), rowL = new Float64Array(h), rowR = new Float64Array(h);
  let sum = 0, sx = 0, sy = 0, sxx = 0, syy = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const gx = L[i - w + 1] + 2 * L[i + 1] + L[i + w + 1] - L[i - w - 1] - 2 * L[i - 1] - L[i + w - 1];
    const gy = L[i + w - 1] + 2 * L[i + w] + L[i + w + 1] - L[i - w - 1] - 2 * L[i - w] - L[i - w + 1];
    const m = Math.hypot(gx, gy);
    G[i] = m; sum += m; sx += x * m; sy += y * m; sxx += x * x * m; syy += y * y * m;
    if (Math.abs(gy) > 2 * Math.abs(gx)) { row[y] += Math.abs(gy); (x < w / 2 ? rowL : rowR)[y] += Math.abs(gy); }
  }
  // integral images: gradient (detail), luma and clipped pixels (exposure)
  const integral = f => {
    const ii = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) { let acc = 0; for (let x = 0; x < w; x++) { acc += f(y * w + x); ii[(y + 1) * (w + 1) + x + 1] = ii[y * (w + 1) + x + 1] + acc; } }
    return ii;
  };
  const ii = integral(i => G[i]), iiL = integral(i => L[i]), iiC = integral(i => (L[i] > 250 || L[i] < 4 ? 1 : 0));
  const mean = sum / (w * h);
  const boxOf = (tab, fallback) => b => {
    let [x0, y0] = toGrid(b.x, b.y), [x1, y1] = toGrid(b.x + b.w, b.y + b.h);
    x0 = clamp(Math.round(x0), 0, w); x1 = clamp(Math.round(x1), 0, w); y0 = clamp(Math.round(y0), 0, h); y1 = clamp(Math.round(y1), 0, h);
    if (x1 <= x0 || y1 <= y0) return fallback;
    const W = w + 1, s = tab[y1 * W + x1] - tab[y0 * W + x1] - tab[y1 * W + x0] + tab[y0 * W + x0];
    return s / ((x1 - x0) * (y1 - y0));
  };
  const boxMean = boxOf(ii, mean), lumMean = boxOf(iiL, 128), clipMean = boxOf(iiC, 0);
  // horizon: strongest near-horizontal edge row, with left/right halves for tilt
  const smooth = a => a.map((v, i) => (a[i - 1] ?? v) * 0.25 + v * 0.5 + (a[i + 1] ?? v) * 0.25);
  const R = smooth(Array.from(row)), RL = smooth(Array.from(rowL)), RR = smooth(Array.from(rowR));
  const argmax = a => a.reduce((bi, v, i) => (v > a[bi] ? i : bi), 0);
  const hy = argmax(R), rowMean = R.reduce((s, v) => s + v, 0) / h;
  let horizon = null;
  const strength = rowMean > 0 ? R[hy] / rowMean : 0;
  if (strength > 2.5 && hy > h * 0.12 && hy < h * 0.88) {
    const yl = argmax(RL), yr = argmax(RR);
    const angle = Math.abs(yl - yr) < h * 0.2 ? (Math.atan2(yr - yl, w / 2) * 180) / Math.PI : 0;
    horizon = { gy: hy, angle, strength };
  }
  // saliency: gradient-weighted centroid and spread
  // `spread` is the same for scenes with detail everywhere (close-ups, texture): too
  // weak to pick a subject from, but the last resort that keeps the box working.
  let sal = null, spread = null;
  if (sum > 0) {
    const cx = sx / sum, cy = sy / sum;
    const sdx = Math.sqrt(Math.max(0, sxx / sum - cx * cx)), sdy = Math.sqrt(Math.max(0, syy / sum - cy * cy));
    const conc = 1 - (sdx / w + sdy / h); // higher = more concentrated
    const s = { gx: cx, gy: cy, gw: Math.min(w, sdx * 2.4), gh: Math.min(h, sdy * 2.4), conc };
    if (conc > 0.45) sal = s; else spread = s;
  }
  return { L, w, h, mean, boxMean, lumMean, clipMean, horizon, sal, spread };
}

// Variance of the Laplacian over a region (sharpness), on the luma grid.
export function sharpness(L, w, h, r = { x: 0, y: 0, w, h }) {
  const x0 = Math.max(1, Math.floor(r.x)), x1 = Math.min(w - 1, Math.ceil(r.x + r.w));
  const y0 = Math.max(1, Math.floor(r.y)), y1 = Math.min(h - 1, Math.ceil(r.y + r.h));
  let s = 0, s2 = 0, n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = y * w + x, v = 4 * L[i] - L[i - 1] - L[i + 1] - L[i - w] - L[i + w];
    s += v; s2 += v * v; n++;
  }
  return n ? s2 / n - (s / n) ** 2 : 0;
}
