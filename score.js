import { natureStats, natureScores, natureOf, snowy, dryLeaf } from './nature.js';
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
  { id: 'architecture', label: 'Architecture', hidden: true, fill: 0.62, clutter: 0.5, centerOK: true },
  { id: 'city', label: 'City', hidden: true, clutter: 0.4 }, // streets, squares, rivers with bridges: the wide view
  { id: 'closeup', label: 'Close-up', hidden: true, fill: 0.34, clutter: 0.5, centerOK: true },
  { id: 'pet', label: 'Pet', hidden: true, fill: 0.35, eyeY: 0.4, headroom: [0.05, 0.2], lead: 0.8, clutter: 1.0, centerOK: true },
];
export const ANIMALS = new Set(['cat', 'dog', 'bird', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra', 'giraffe', 'teddy bear']);
export const MODE = Object.fromEntries(MODES.map(m => [m.id, m]));
export const FOOD = new Set(['banana', 'apple', 'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'bowl', 'cup', 'wine glass', 'bottle', 'fork', 'knife', 'spoon']);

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
    facing: d > 0.35 ? 1 : d < -0.35 ? -1 : 0, yaw: p.nose.v > 0.5 && p.lear.v > 0.3 && p.rear.v > 0.3 ? d : null,
    joints: ['lel', 'rel', 'lw', 'rw', 'lh', 'rh', 'lk', 'rk', 'la', 'ra'].map(k => p[k]).filter(q => q.v > 0.5),
    pts: p,
    // how sure the body is real: head + shoulders seen clearly (rocks and trees can fool the pose model)
    sure: (['nose', 'le', 're', 'ls', 'rs'].reduce((t, k) => t + Math.min(1, p[k]?.v ?? 0), 0) / 5) * Math.min(1, vis.length / 7),
    nvis: vis.length,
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
  return { box: { x: b.x - b.w * 0.45, y: headTop, w: b.w * 1.9, h: b.h * 2.4 }, eye, headTop, headSize: b.h, feetY: null, facing, yaw: f.nose && f.eyes ? ((f.nose.x - eye.x) / b.w) * 2 : null, joints: [], pts: null, face: true };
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
  if (M.horizonMode) {
    // a flower or plant up close: frame the sharp part, not a horizon
    if (scene.nature === 'closeup') {
      const z = scene.sharpAt || scene.sal || scene.spread;
      if (z) return { mode: 'closeup', kind: 'salient', box: z.box, anchor: z.anchor, headTop: null, facing: 0, joints: null };
    }
    return { mode, kind: 'landscape', focus: viewSubject(scene) };
  }
  if (mode === 'city') {
    // where the lines of the street run to, or the mirror axis; else just the view
    const st = scene.stats || {}, vp = st.vp?.s >= VP_MIN && scene.fromGridX ? { x: scene.fromGridX(st.vp.gx), y: scene.fromGridY(st.vp.gy) } : null;
    const symmetric = (st.sym ?? 0) > 0.68 && st.symX != null;
    return { mode, kind: 'city', vp, axis: symmetric ? scene.fromGridX(st.symX) : null, symmetric };
  }
  if (mode === 'architecture') {
    // the building: the detailed area; centred on its mirror axis when symmetric
    const z = scene.spread || sal, st = scene.stats || {}, box = z ? z.box : { x: 0, y: 0, w: scene.A, h: 1 };
    const symmetric = (st.sym ?? 0) > 0.68 && st.symX != null;
    const ax = symmetric ? scene.fromGridX(st.symX) : (z ? z.anchor.x : scene.A / 2);
    return { mode, kind: 'architecture', box, anchor: { x: ax, y: z ? z.anchor.y : 0.5 }, headTop: null, facing: 0, joints: null, symmetric };
  }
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

// The small subject of a view: an animal, a tiny person (a snowboarder, a hiker), or
// else one clearly eye-catching spot (a tree, a cabin). null = the view itself.
export function viewSubject(scene) {
  const A = scene.A, view = { x: 0, y: 0, w: A, h: 1 }, seen = b => overlap(b, view) / (area(b) || 1) > 0.9;
  const list = [
    ...scene.objects.filter(o => ANIMALS.has(o.label) && o.score > 0.35).map(o => ({ box: o.box, what: o.label, p: 1 + o.score })),
    ...scene.people.filter(p => (p.sure ?? 1) > 0.15 || p.confirmed).map(p => ({ box: p.box, what: 'person', p: 0.8 + (p.sure ?? 0.5) })),
  ].filter(q => q.box.h > 0.015 && q.box.h < 0.4 && q.box.w < A * 0.45 && seen(q.box));
  if (list.length) {
    // a herd or a group of skiers near each other: the biggest one leads
    const s = list.sort((a, b) => b.p * Math.sqrt(area(b.box)) - a.p * Math.sqrt(area(a.box)))[0];
    return { what: s.what, box: s.box, anchor: { x: s.box.x + s.box.w / 2, y: s.box.y + s.box.h / 2 } };
  }
  const z = scene.spot;
  return z && z.box.w < A * 0.5 && z.box.h < 0.5 && seen(z.box) ? { what: 'spot', ...z } : null;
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
      const xs = s.focus ? [(A - w) / 2, ...[1 / 3, 1 / 2, 2 / 3].map(fx => s.focus.anchor.x - fx * w)] : [(A - w) / 2];
      for (const x of xs) for (const fy of [1 / 3, 2 / 3, 0.5]) out.push({ x, y: hy - fy * h, w, h, k });
      continue;
    }
    if (s.kind === 'city') {
      if (k < 0.7) continue; // city views stay wide
      const ax = s.axis ?? s.vp?.x ?? A / 2, xs = s.symmetric ? [ax - w / 2] : [(A - w) / 2, ax - w / 2, ax - w / 3, ax - (2 * w) / 3];
      for (const x of xs) for (const y of [(1 - h) / 2, 0, 1 - h]) out.push({ x, y, w, h, k });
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
      // foreground interest: detailed ground → horizon high (more ground); plain ground → horizon low
      if (scene.grad?.mean > 0) {
        const H0 = scene.horizon.y, below = scene.grad.boxMean({ x: c.x, y: H0, w: c.w, h: c.y + c.h - H0 }), above = scene.grad.boxMean({ x: c.x, y: c.y, w: c.w, h: H0 - c.y });
        const want = below >= above ? 1 / 3 : 2 / 3;
        parts.fg = 0.6 * Math.max(0, 1 - Math.abs(hy - want) / 0.1);
      }
      if (scene.mirrored) parts.horizon = Math.max(parts.horizon, 1.5 * Math.max(0, 1 - Math.abs(hy - 0.5) / 0.08)); // a mirror lake: the shore in the middle
    }
    if (s.focus) {
      // the horse, the snowboarder, the lone tree: whole, and on a third
      const b = s.focus.box, fx = rx(s.focus.anchor.x), inside = overlap(b, c) / (area(b) || 1);
      parts.subject = 1.3 * Math.max(0, 1 - Math.min(Math.abs(fx - 1 / 3), Math.abs(fx - 2 / 3)) / 0.1) - (inside < 0.98 ? 3 : 0);
    }
  } else if (s.kind === 'city') {
    parts.lead = s.symmetric ? 1.8 * Math.max(0, 1 - Math.abs(rx(s.axis) - 0.5) / 0.08) : s.vp ? 1.2 * leadFit(rx(s.vp.x)) : 0;
  } else {
    const ax = rx(s.anchor.x), ay = ry(s.anchor.y);
    // Rule of thirds for the anchor (eyes / centre of mass).
    const dT = Math.min(Math.abs(ax - 1 / 3), Math.abs(ax - 2 / 3)), dC = Math.abs(ax - 0.5);
    const centerOK = M.centerOK || s.facing === 0;
    parts.thirds = (M.thirds || 1) * Math.max(0, 1 - dT / 0.12, (centerOK ? 0.85 : 0.45) * (1 - dC / 0.12));
    const eyeY = M.eyeY ?? (s.mode === 'fullbody' ? null : 0.5);
    if (eyeY != null) {
      const dY = s.kind === 'object' || s.kind === 'salient' || s.kind === 'pet' || s.kind === 'architecture' ? Math.min(Math.abs(ay - 1 / 3), Math.abs(ay - 0.5), Math.abs(ay - 2 / 3)) : Math.abs(ay - eyeY);
      parts.thirdsY = 0.8 * Math.max(0, 1 - dY / 0.15);
    }
    // Architecture: symmetric buildings dead centre; others on a third. Keep the whole facade.
    if (s.kind === 'architecture' && s.symmetric) parts.thirds = 1.8 * Math.max(0, 1 - Math.abs(ax - 0.5) / 0.05);
    // Half-body people: end the frame at the waist or mid-thigh, never at the knees.
    if (s.kind === 'person' && s.pts && s.mode !== 'fullbody') {
      const P = s.pts, hip = (P.lh.y + P.rh.y) / 2, knee = (P.lk.y + P.rk.y) / 2, bottom = c.y + c.h;
      if (P.lh.v > 0.5 && P.rh.v > 0.5) {
        const lines = [hip + 0.02 * c.h, P.lk.v > 0.4 ? (hip + knee) / 2 : hip + s.headSize * 1.4];
        parts.cutLine = 0.6 * Math.max(0, 1 - Math.min(...lines.map(l => Math.abs(bottom - l))) / (0.05 * c.h));
        if (P.lk.v > 0.4 && Math.abs(bottom - knee) < 0.06 * c.h) parts.cutLine = -1.2;
      }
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
        const cut = (Math.max(0, c.x + 0.03 * c.w - m.box.x) + Math.max(0, m.box.x + m.box.w - (c.x + 0.97 * c.w))) / (m.box.w || 1); // a little air at the sides
        pen += 2 * cut;
      }
      parts.group = -pen;
    }
    // Completeness / side cuts.
    const b = s.box, inside = overlap(b, c) / (area(b) || 1);
    if (s.kind === 'object' || s.kind === 'salient' || s.kind === 'pet') parts.whole = 1.2 * inside - (inside < 0.92 ? 1.2 : 0);
    else if (s.kind === 'architecture') parts.whole = 1.2 * inside - (inside < 0.85 ? 0.8 : 0);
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
    parts.reach = -1.5 * out - (s.kind === 'city' ? 2.5 : 0.5) * Math.abs(Math.log(c.k || 1)); // city views stay wide
  }
  if (prev) parts.stable = 0.6 * iou(c, prev);
  for (const v of Object.values(parts)) sc += v;
  return { score: sc, parts };
}

// How well the point the lines run to sits in the frame: centred, or on a third.
export const VP_MIN = 0.095;
export const leadFit = x => Math.max(0, 1 - Math.min(Math.abs(x - 0.5), Math.abs(x - 1 / 3), Math.abs(x - 2 / 3)) / 0.12);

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
export function imageStats(rgba, w, h, toGrid, withPlace = false) {
  const L = new Float32Array(w * h);
  for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.2126 * rgba[j] + 0.7152 * rgba[j + 1] + 0.0722 * rgba[j + 2];
  const G = new Float32Array(w * h), GY = new Float32Array(w * h), row = new Float64Array(h);
  let sum = 0, sx = 0, sy = 0, sxx = 0, syy = 0, vE = 0, hE = 0, vT = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const gx = L[i - w + 1] + 2 * L[i + 1] + L[i + w + 1] - L[i - w - 1] - 2 * L[i - 1] - L[i + w - 1];
    const gy = L[i + w - 1] + 2 * L[i + w] + L[i + w + 1] - L[i - w - 1] - 2 * L[i - w] - L[i - w + 1];
    const m = Math.hypot(gx, gy);
    G[i] = m; sum += m; sx += x * m; sy += y * m; sxx += x * x * m; syy += y * y * m;
    if (Math.abs(gy) > 2 * Math.abs(gx)) { row[y] += Math.abs(gy); GY[i] = Math.abs(gy); hE += m; }
    else if (Math.abs(gx) > 2 * Math.abs(gy)) { vE += m; vT += m * Math.atan(gy / gx); } // near-vertical line; its lean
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
  const R = smooth(Array.from(row));
  const argmax = a => a.reduce((bi, v, i) => (v > a[bi] ? i : bi), 0);
  const hy = argmax(R), rowMean = R.reduce((s, v) => s + v, 0) / h;
  let horizon = null;
  const strength = rowMean > 0 ? R[hy] / rowMean : 0;
  if (strength > 2.5 && hy > h * 0.12 && hy < h * 0.88) {
    // tilt: find the line's row in 8 vertical strips near the horizon, then a
    // robust (median of pair slopes) line fit. Accurate to a fraction of a degree.
    const S = 8, sw = w / S, band = Math.round(h * 0.12), pts = [];
    for (let k = 0; k < S; k++) {
      const x0 = Math.max(1, Math.round(k * sw)), x1 = Math.min(w - 1, Math.round((k + 1) * sw));
      const prof = [];
      for (let y = Math.max(1, hy - band); y <= Math.min(h - 2, hy + band); y++) { let t = 0; for (let x = x0; x < x1; x++) t += GY[y * w + x]; prof.push([y, t]); }
      if (prof.length < 3) continue;
      let bi = 0; for (let i = 1; i < prof.length; i++) if (prof[i][1] > prof[bi][1]) bi = i;
      const avg = prof.reduce((a, q) => a + q[1], 0) / prof.length;
      if (prof[bi][1] < 2.5 * avg) continue; // no clear line in this strip
      const a = prof[bi - 1]?.[1] ?? prof[bi][1], b = prof[bi][1], c = prof[bi + 1]?.[1] ?? prof[bi][1], den = a - 2 * b + c;
      pts.push([(x0 + x1) / 2, prof[bi][0] + (den ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0)]);
    }
    // Only a real straight line (most strips on it) gives a tilt; rocks, hills or
    // furniture edges don't, so they never "level" a photo the wrong way.
    let angle = 0, line = false;
    if (pts.length >= 5) {
      const med = a => a.slice().sort((p, q) => p - q)[a.length >> 1], sl = [];
      for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) sl.push((pts[j][1] - pts[i][1]) / (pts[j][0] - pts[i][0]));
      const m = med(sl), b = med(pts.map(([x, y]) => y - m * x));
      const on = pts.filter(([x, y]) => Math.abs(y - (m * x + b)) < Math.max(1.5, h * 0.012)).length;
      if (on >= 5 && on >= pts.length * 0.7) { line = true; angle = (Math.atan(m) * 180) / Math.PI; }
    }
    horizon = { gy: hy, angle, strength, line };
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
  // Mirror symmetry (facades, doorways): edges on the left mirror edges on the
  // right, around the best vertical axis in the middle 40%. Flat areas don't count.
  let sym = 0, symX = null;
  if (sum > 0) {
    for (let cx = Math.round(w * 0.3); cx <= Math.round(w * 0.7); cx += 2) {
      const half = Math.min(cx, w - 1 - cx);
      if (half < w * 0.2) continue;
      let d = 0, t = 0;
      for (let y = 1; y < h - 1; y += 2) for (let k = 1; k <= half; k += 2) { const a = G[y * w + cx - k], b = G[y * w + cx + k]; d += Math.abs(a - b); t += a + b; }
      const v = t > 0 ? 1 - d / t - (0.45 * Math.abs(cx - w / 2)) / w : 0; // repeating windows mirror off-centre too: prefer the middle
      if (v > sym) { sym = v; symX = cx; }
    }
  }
  const place = withPlace ? placeStats(rgba, L, G, w, h, mean, horizon) : {};
  if (withPlace) place.standout = standout(G, w, h, horizon);
  let top = 0, bot = 0;
  for (let y = 0; y < h / 3; y++) for (let x = 0; x < w; x++) top += L[y * w + x];
  for (let y = Math.floor((2 * h) / 3); y < h; y++) for (let x = 0; x < w; x++) bot += L[y * w + x];
  const third = w * Math.floor(h / 3) || 1;
  return {
    L, w, h, mean, boxMean, lumMean, clipMean, horizon, sal, spread,
    vert: sum > 0 ? vE / sum : 0, horz: sum > 0 ? hE / sum : 0, vTilt: vE > 0 ? (vT / vE) * (180 / Math.PI) : 0,
    sym, symX, skyLift: (top - bot) / third / 255, ...place,
  };
}

// What tells a city from nature: long straight edges (walls, window rows, roof
// lines) against greenery and texture; open sky and how much of it is blown out;
// the point the lines of a street, river or bridge run towards; foreground detail.
function placeStats(rgba, L, G, w, h, mean, horizon) {
  const thr = Math.max(12, mean * 0.8), minV = Math.max(6, Math.round(h * 0.03)), minH = Math.max(6, Math.round(w * 0.045));
  const runV = new Uint16Array(w), prevV = new Uint16Array(w);
  let hPrev = new Uint16Array(h + 2), hRun = new Uint16Array(h + 2);
  let edge = 0, longV = 0, longH = 0, cL = 0, cR = 0, nL = 0, nR = 0, vL = 0, vR = 0;
  const E = []; // slanted edges for the vanishing point: x, y, direction, strength
  const grads = (x, y) => {
    const i = y * w + x;
    return [L[i - w + 1] + 2 * L[i + 1] + L[i + w + 1] - L[i - w - 1] - 2 * L[i - 1] - L[i + w - 1], L[i + w - 1] + 2 * L[i + w] + L[i + w + 1] - L[i - w - 1] - 2 * L[i - w] - L[i - w + 1]];
  };
  const kind = new Uint8Array(w * h), colV = new Float64Array(20);
  for (let y = 1; y < h - 1; y++) {
    prevV.set(runV);
    for (let x = 1; x < w - 1; x++) {
      const m = G[y * w + x];
      if (m < thr) { runV[x] = 0; continue; }
      const [gx, gy] = grads(x, y), ax = Math.abs(gx), ay = Math.abs(gy);
      edge += m;
      if (ax > 3.5 * ay) {
        runV[x] = 1 + Math.max(prevV[x], prevV[x - 1], prevV[x + 1]);
        if (runV[x] >= minV) { longV += m; colV[Math.min(19, (x / w * 20) | 0)] += m; const a = Math.atan(gy / gx), lean = a * m; if (x < w / 2) { cL += lean; nL += m; vL += a * lean; } else { cR += lean; nR += m; vR += a * lean; } }
      } else {
        runV[x] = 0;
        if (ay > 4 * ax) kind[y * w + x] = 1;
        if (ay < 7 * ax && m > 2 * thr && (x + y) % 2 === 0) E.push(x, y, -gy / m, gx / m, m);
      }
    }
  }
  for (let x = 1; x < w - 1; x++) {
    for (let y = 1; y < h - 1; y++) {
      if (kind[y * w + x]) { hRun[y] = 1 + Math.max(hPrev[y], hPrev[y - 1], hPrev[y + 1]); if (hRun[y] >= minH) longH += G[y * w + x]; } else hRun[y] = 0;
    }
    [hPrev, hRun] = [hRun, hPrev];
  }
  // vanishing point: which spot do most slanted edges point at?
  let vp = null, tot = 0;
  for (let i = 4; i < E.length; i += 5) tot += E[i];
  if (E.length > 5 * 60 && tot > edge * 0.04) {
    const skip = 5 * Math.max(1, Math.ceil(E.length / 5 / 1600));
    for (let cx = 0.2; cx <= 0.81; cx += 0.06) for (let cy = 0.25; cy <= 0.76; cy += 0.06) {
      const px = cx * w, py = cy * h;
      const q = [0, 0, 0, 0]; let all = 0; // votes from the four corners around it
      for (let i = 0; i < E.length; i += skip) {
        const dx = px - E[i], dy = py - E[i + 1], d = Math.hypot(dx, dy);
        all += E[i + 4];
        if (d < w * 0.1) continue;
        if (Math.abs(E[i + 2] * dy - E[i + 3] * dx) < 0.05 * d) q[(dx > 0 ? 0 : 1) + (dy > 0 ? 0 : 2)] += E[i + 4];
      }
      const sum = q[0] + q[1] + q[2] + q[3], sides = Math.min(q[0] + q[2], q[1] + q[3]) / (sum || 1);
      const s = (sum / (all || 1)) * Math.min(1, sides / 0.2); // a real vanishing point has lines from both sides
      if (!vp || s > vp.s) vp = { gx: px, gy: py, s };
    }
    if (vp) vp.s = Math.round(vp.s * 100) / 100;
  }
  let green = 0, veg = 0, n = 0, sky = 0, skyClip = 0, fg = 0, fgN = 0;
  // Snow on the ground is as smooth and pale as a cloud: once the lower part is snowy,
  // white below the first real edge in a column (the skyline) isn't sky.
  let white = 0, wn = 0;
  for (let y = Math.round(h * 0.6); y < h; y += 4) for (let x = 0; x < w; x += 4) { const i = y * w + x, j = i * 4; wn++; if (snowy(Math.max(rgba[j], rgba[j + 1], rgba[j + 2]), Math.min(rgba[j], rgba[j + 1], rgba[j + 2]), L[i])) white++; }
  const snowGround = white / (wn || 1) > 0.4, under = new Uint8Array(w), hy = horizon ? horizon.gy : h;
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
    const i = y * w + x, r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    n++;
    if (g >= r * 0.98 && g > b * 1.12 && g - b > 12) { green++; veg++; } else if (dryLeaf(r, g, b, G[i] > Math.max(24, mean * 0.7))) veg++;
    if (y < h * 0.45) {
      if (G[i] > Math.max(90, mean * 2)) under[x] = 1;
      const top = Math.max(r, g, b), smooth = G[i] < Math.max(16, mean * 0.5);
      // blue and grey skies, and warm ones at sunrise and sunset (a smooth glow in the upper part)
      const dusk = r >= g * 0.98 && g > b * 0.8 && top > 90 && y < h * 0.4 && y < hy && !under[x];
      const ground = y > hy + 2 || (snowGround && under[x] && snowy(top, Math.min(r, g, b), L[i]));
      if (smooth && !ground && (b >= r * 0.9 || dusk)) { sky++; if (top >= 250) skyClip++; }
    }
    if (y > h * 0.68) { fg += G[i]; fgN++; }
  }
  // detail right up to the left and right edges (a row of houses, a street) or
  // free-standing (one building); small bright spots (windows and lamps at night)
  const m10 = Math.max(2, Math.round(w * 0.09)); let sl = 0, sr = 0, sn = 0, lights = 0;
  for (let y = Math.round(h * 0.15); y < h * 0.7; y++) {
    for (let x = 1; x <= m10; x++) { sl += G[y * w + x]; sr += G[y * w + w - 1 - x]; sn++; }
    if (y % 2) continue;
    let run = 0;
    for (let x = 0; x < w; x++) { if (L[y * w + x] > 205) run++; else { if (run && run < w * 0.07) lights++; run = 0; } }
  }
  const k = 1 / (edge || 1), deg = 180 / Math.PI, sway = (v, c, n) => (n ? Math.max(0, v / n - (c / n) ** 2) : 0) * n;
  return {
    longV: longV * k, longH: longH * k, cols: longV > 0 ? colV.reduce((t, v) => t + (v > longV * 0.035 ? 1 : 0), 0) : 0, green: green / n, veg: veg / n, skyOpen: sky / (n * 0.45), skyClip: skyClip / n,
    conv: nL > 0 && nR > 0 ? (cR / nR - cL / nL) * deg : 0, // walls leaning towards each other (camera tilted up)
    vp, sides: mean > 0 ? Math.min(sl, sr) / (sn || 1) / mean : 1, lights, wob: nL + nR ? Math.sqrt((sway(vL, cL, nL) + sway(vR, cR, nR)) / (nL + nR)) * deg : 0, fg: fgN && mean > 0 ? fg / fgN / mean : 0, edge: edge / (w * h), nature: natureStats(rgba, L, G, w, h, mean, horizon ? horizon.gy : null),
  };
}

// One clear thing standing up against the sky (a tree, a cabin, a cross on a ridge):
// detail just above the horizon that sits in one narrow stretch, not all along it.
function standout(G, w, h, hz) {
  if (!hz) return null;
  const N = 16, col = new Float64Array(N), y1 = hz.gy - Math.round(h * 0.025), y0 = Math.max(1, hz.gy - Math.round(h * 0.3));
  if (y1 - y0 < h * 0.08) return null;
  for (let y = y0; y < y1; y++) for (let x = 1; x < w - 1; x++) col[Math.min(N - 1, (x / w * N) | 0)] += G[y * w + x];
  const tot = col.reduce((a, b) => a + b, 0) || 1, k = col.indexOf(Math.max(...col));
  let a = k, b = k; while (a > 0 && col[a - 1] > col[k] * 0.35) a--; while (b < N - 1 && col[b + 1] > col[k] * 0.35) b++;
  let s = 0; for (let i = a; i <= b; i++) s += col[i];
  if (b - a + 1 > 6 || s / tot < 0.7 || col[k] / ((y1 - y0) * w / N) < 14) return null;
  let top = y1; for (let y = y0; y < y1; y++) { let t = 0; for (let x = Math.round(a * w / N); x < (b + 1) * w / N; x++) t = Math.max(t, G[y * w + x] || 0); if (t > 60) { top = y; break; } }
  return { x: (a + b + 1) / 2 / N, y: (top + hz.gy) / 2 / h, w: (b - a + 1) / N, h: Math.max(0.05, (hz.gy - top) / h) };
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

// ---------- AUTO: what kind of scene is this? ----------
// Scores 0–1 per scene type from the detectors (people, animals, objects) and
// image statistics (horizon, vertical lines, symmetry, sky). Works without the
// AI models too: then only landscape / architecture / object-by-saliency remain.
export const SCENE_TYPES = ['person', 'couple', 'group', 'street', 'pet', 'food', 'object', 'landscape', 'architecture'];
export const SCENE_MODE = { person: 'portrait', couple: 'group', group: 'group', street: 'street', pet: 'pet', food: 'food', object: 'food', landscape: 'landscape', architecture: 'architecture' };
// The two AUTO modes. In PEOPLE only people count (a friend far away is still the
// subject); in LANDSCAPE it's nature, a single building, or a wide city view.
export const AUTO_TYPES = { people: ['person', 'couple', 'group'], landscape: ['landscape', 'architecture', 'city'] };
SCENE_MODE.city = 'city';
export function classifyFor(scene, auto) {
  const c = classifyScene(scene, auto === 'people');
  if (auto === 'people') {
    const n = c.count, sc = { person: 0, couple: 0, group: 0 };
    if (n) sc[n === 1 ? 'person' : n === 2 ? 'couple' : 'group'] = Math.round(clamp(0.6 + c.maxH, 0, 1) * 100) / 100;
    return { type: n ? (n === 1 ? 'person' : n === 2 ? 'couple' : 'group') : 'none', conf: Math.max(...Object.values(sc)), scores: sc, count: n };
  }
  return { ...classifyPlace(scene), count: c.count };
}
export function classifyPlace(scene) {
  const st = scene.stats || {}, sc = { landscape: 0, architecture: 0, city: 0 };
  if (!(st.mean > 1.5)) return { type: 'none', conf: 0, scores: sc, urban: 0 }; // a blank wall, a covered lens
  const straight = (st.longV ?? 0) + 0.45 * (st.longH ?? 0), hz = scene.horizon;
  // long straight walls and window rows = built-up; greenery and a lone horizon = nature;
  // in the dark, many small lights = a town
  let urban = clamp((straight - 0.05) / 0.12, 0, 1) * (1 - 0.8 * clamp(((st.green ?? 0) - 0.2) / 0.35, 0, 1)) * clamp((st.longV ?? 0) / 0.06, 0, 1);
  // what looks built but isn't: greenery that isn't green (autumn, dry grass), rough edges that
  // sway (cliffs, trunks), one thin post with open country around it, a flower up close
  if (!scene.dark) urban *= 1 - 0.8 * clamp(((st.veg ?? 0) - (st.green ?? 0) - 0.25) / 0.3, 0, 1) * clamp(((st.wob ?? 0) - 4) / 1.5, 0, 1);
  if ((st.longH ?? 0) < 0.03) urban *= 1 - clamp(((st.wob ?? 0) - 4.2) / 0.7, 0, 1);
  if (st.cols && st.cols < 4 && (st.lights ?? 0) < 10) urban *= clamp((st.cols - 1) / 3, 0, 1);
  const natures = natureScores(st, hz);
  urban *= 1 - 0.8 * (natures.closeup || 0) * (scene.dark ? 0 : 1);
  if (scene.dark) urban = Math.max(urban, clamp(((st.lights ?? 0) - 10) / 25, 0, 1));
  // one building: a facade that mirrors itself, or walls with open space on both sides; a street running into the distance isn't
  const vp = st.vp?.s >= VP_MIN ? clamp((st.vp.s - VP_MIN) / 0.05 + 0.5, 0, 1) : 0;
  const facade = clamp(((st.sym ?? 0) - 0.58) / 0.13, 0, 1), free = clamp(1 - (st.sides ?? 1) / 0.6, 0, 1);
  const single = clamp(0.15 + 0.6 * facade + 0.5 * free - 0.7 * vp, 0, 1);
  sc.architecture = urban * single;
  sc.city = urban * (1 - single);
  sc.landscape = clamp(1 - urban, 0, 1) * (0.62 + 0.18 * clamp((st.skyOpen ?? 0) / 0.5, 0, 1) + 0.1 * clamp((st.green ?? 0) / 0.2, 0, 1) + (hz ? 0.1 : 0));
  for (const k in sc) sc[k] = Math.round(sc[k] * 100) / 100;
  const o = Object.keys(sc).sort((a, b) => sc[b] - sc[a]);
  return { type: sc[o[0]] < 0.15 ? 'none' : o[0], conf: sc[o[0]], scores: sc, urban: Math.round(urban * 100) / 100, natures, nature: natureOf(natures) };
}
export const VEHICLES = new Set(['car', 'bus', 'truck', 'motorcycle', 'bicycle', 'train']);
// Passers-by and cars that would spoil a view: large in the frame, or cut off at its edge.
export function inTheWay(scene) {
  const A = scene.A, view = { x: 0, y: 0, w: A, h: 1 };
  const real = scene.people.filter(p => (p.sure ?? 1) > 0.6 && (!p.pts || p.confirmed || (p.nvis >= 13 && p.box.h >= 0.8 * p.box.w))).map(p => ({ box: p.box, what: 'person' }));
  for (const o of scene.objects) if (VEHICLES.has(o.label) && o.score > 0.45 && !o.parked) real.push({ box: o.box, what: o.label === 'person' ? 'person' : 'car' });
  let hit = null;
  for (const { box: b, what } of real) {
    const seen = overlap(b, view);
    if (seen < 0.004 * A) continue; // tiny, or outside the photo
    const size = seen / A, cut = b.x < 0.004 || b.x + b.w > A - 0.004;
    const why = size > 0.07 || b.h > 0.45 ? 'big' : cut && (size > 0.012 || b.h > 0.14) ? 'cut' : null;
    if (why && (!hit || size > hit.size)) hit = { why, what, size: Math.round(size * 1000) / 1000 };
  }
  return hit;
}

// looking: people are expected (PEOPLE mode), so a clearly seen head and shoulders is enough.
export function classifyScene(scene, looking = false) {
  const A = scene.A, st = scene.stats || {}, view = { x: 0, y: 0, w: A, h: 1 };
  const inView = b => overlap(b, view) / (area(b) || 1) > 0.35;
  let people = scene.people.length ? scene.people : (scene.faces || []).map(personFromFace);
  // the pose model can see a "person" in an animal's face: an animal detected there wins
  const animals = scene.objects.filter(o => ANIMALS.has(o.label) && o.score > 0.45);
  const onAnimal = p => animals.some(o => { const c = { x: p.box.x + p.box.w / 2, y: p.box.y + p.box.h / 2 }; return c.x > o.box.x && c.x < o.box.x + o.box.w && c.y > o.box.y && c.y < o.box.y + o.box.h && overlap(p.box, o.box) / (area(p.box) || 1) > 0.5; });
  // A body from the pose model alone (no person box or face agrees) must look like one:
  // most of its points seen and not wider than tall. Ridges and rocks fail this.
  const bodyLike = p => looking || !p.pts || p.confirmed || (p.nvis >= 13 && p.box.h >= 0.8 * p.box.w);
  people = people.filter(p => inView(p.box) && (p.sure ?? 1) > 0.6 && bodyLike(p) && !onAnimal(p));
  const maxH = people.length ? Math.max(...people.map(p => Math.min(1, p.box.h))) : 0;
  const main = people.filter(p => p.box.h > maxH * 0.45 && p.box.h > 0.06);
  const n = main.length;
  const objs = scene.objects.filter(o => inView(o.box));
  const size = o => Math.min(1, Math.sqrt(area(o.box) / A) / 0.45);
  const best = (arr, k) => arr.reduce((m, o) => Math.max(m, o.score * (k + (1 - k) * size(o))), 0);
  const urban = clamp(((st.vert ?? 0) - 0.3) / 0.25, 0, 1);
  const sc = Object.fromEntries(SCENE_TYPES.map(t => [t, 0]));
  if (n) {
    // street: people are only a small part of a bigger (often built-up) scene
    const share = main.reduce((t, p) => t + overlap(p.box, view), 0) / A;
    const small = clamp(1 - (share - 0.03) / 0.12, 0, 1);
    const ppl = clamp(0.55 + 0.45 * Math.min(1, maxH / 0.4), 0, 1) * (1 - 0.7 * small);
    sc[n === 1 ? 'person' : n === 2 ? 'couple' : 'group'] = ppl;
    sc.street = clamp(0.2 + 0.5 * small + 0.3 * urban, 0, 1) * (maxH > 0.55 ? 0.3 : 1);
  }
  sc.pet = best(objs.filter(o => ANIMALS.has(o.label)), 0.55);
  sc.food = best(objs.filter(o => FOOD.has(o.label)), 0.7);
  sc.object = 0.9 * best(objs.filter(o => !ANIMALS.has(o.label) && !FOOD.has(o.label)), 0.4);
  if (!objs.length && !n && scene.sal) sc.object = 0.32 * clamp(scene.sal.conc / 0.6, 0, 1); // rule-based: one eye-catching area
  const hz = scene.horizon, sky = clamp((st.skyLift ?? 0) / 0.25, 0, 1);
  // nature has few straight vertical lines; buildings have many
  const lines = clamp(1 - ((st.vert ?? 0) - 0.2) / 0.3, 0, 1);
  // open sky over an unbuilt scene is a landscape even without a crisp horizon (hills, mountains)
  sc.landscape = clamp(Math.max(hz ? 0.3 + 0.12 * (hz.strength - 2.5) + 0.15 * sky : 0, 0.25 + 0.35 * sky), 0, 1) * lines;
  sc.architecture = clamp(0.8 * urban + 0.4 * Math.max(0, (st.sym ?? 0) - 0.45), 0, 1);
  // A clear subject outranks the scenery behind it (a merely eye-catching area doesn't).
  const subj = Math.max(sc.person, sc.couple, sc.group, sc.pet, sc.food, objs.length ? sc.object : 0);
  sc.landscape *= 1 - Math.min(0.9, 1.2 * subj); sc.architecture *= 1 - Math.min(0.9, 1.1 * subj);
  if (n) sc.street *= sc.street > Math.max(sc.person, sc.couple, sc.group) ? 1 : 0.8;
  const order = SCENE_TYPES.slice().sort((a, b) => sc[b] - sc[a]);
  const top = sc[order[0]], second = sc[order[1]];
  const conf = top < 0.15 ? 0 : top * clamp(0.6 + (top - second) * 1.6, 0.6, 1);
  for (const k of SCENE_TYPES) sc[k] = Math.round(sc[k] * 100) / 100;
  return { type: top < 0.15 ? 'none' : order[0], conf: Math.round(conf * 100) / 100, scores: sc, count: n, maxH };
}
