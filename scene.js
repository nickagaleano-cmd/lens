// Frame analysis that needs no AI model: image statistics, horizon,
// saliency, motion, exposure and the crop scorer. The vision worker adds
// people/objects from MediaPipe on top; when the AI can't run, the camera
// calls this directly on the main thread ("basic mode") so the framing box
// always works.
import { MODE, personFromPose, personFromBox, pickSubject, bestCrop, imageStats, iou, classifyScene, classifyFor, inTheWay, classifyPlace, SCENE_MODE, sharpness, VEHICLES, viewSubject } from './score.js';
import { isSun, isHazy } from './nature.js';

// OffscreenCanvas where available (workers, iOS 16.4+), else a DOM canvas.
const canvas = (w, h) => (typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h }));

let gridCanvas = null, gctx = null;
export function grid(bmp, long = 256) {
  const s = long / Math.max(bmp.width, bmp.height);
  const w = Math.max(8, Math.round(bmp.width * s)), h = Math.max(8, Math.round(bmp.height * s));
  if (!gridCanvas) { gridCanvas = canvas(w, h); gctx = gridCanvas.getContext('2d', { willReadFrequently: true }); }
  if (gridCanvas.width !== w || gridCanvas.height !== h) { gridCanvas.width = w; gridCanvas.height = h; }
  gctx.drawImage(bmp, 0, 0, w, h);
  return { rgba: gctx.getImageData(0, 0, w, h).data, w, h };
}

// Builds a scene (people, objects, gradient stats, horizon, saliency) in view
// units. vfp is the viewfinder rect in bitmap pixels.
export function buildScene(det, g, W, H, vfp, { place = false } = {}) {
  const A = vfp.w / vfp.h;
  const toView = (nx, ny) => [(nx * W - vfp.x) / vfp.h, (ny * H - vfp.y) / vfp.h];
  const toGrid = (vx, vy) => [((vx * vfp.h + vfp.x) / W) * g.w, ((vy * vfp.h + vfp.y) / H) * g.h];
  const fromGrid = (gx, gy) => toView(gx / g.w, gy / g.h);
  const people = [];
  for (const lm of det.lms) { // the pose model can report one body twice: keep the first
    const p = personFromPose(lm, toView);
    if (p && !people.some(q => { const ix = Math.max(0, Math.min(p.box.x + p.box.w, q.box.x + q.box.w) - Math.max(p.box.x, q.box.x)), iy = Math.max(0, Math.min(p.box.y + p.box.h, q.box.y + q.box.h) - Math.max(p.box.y, q.box.y)); return (ix * iy) / Math.min(p.box.w * p.box.h, q.box.w * q.box.h) > 0.6; })) people.push(p);
  }
  const objects = [];
  for (const o of det.objs) {
    const [x0, y0] = toView(o.box.x, o.box.y), [x1, y1] = toView(o.box.x + o.box.w, o.box.y + o.box.h);
    const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    if (o.label === 'person') { const twin = people.find(p => iou(p.box, box) > 0.3); if (twin) { if (o.score >= 0.4) twin.confirmed = true; } else people.push(Object.assign(personFromBox(box), { sure: Math.min(1, (o.score - 0.3) / 0.3) })); } // a weak box alone isn't sure enough to call it a person
    else objects.push({ box, label: o.label, score: o.score, parked: !!o.parked });
  }
  const faces = (det.faces || []).map(f => {
    const [x0, y0] = toView(f.box.x, f.box.y), [x1, y1] = toView(f.box.x + f.box.w, f.box.y + f.box.h);
    const pt = q => q && (([x, y]) => ({ x, y }))(toView(q.x, q.y));
    return { box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, eyes: pt(f.eyes), nose: pt(f.nose) };
  });
  // a face inside a body's head area confirms that body is a real person
  for (const p of people) if (!p.confirmed && faces.some(f => { const cx = f.box.x + f.box.w / 2, cy = f.box.y + f.box.h / 2; return cx > p.box.x && cx < p.box.x + p.box.w && cy > p.box.y && cy < p.box.y + p.box.h * 0.5; })) p.confirmed = true;
  const st = imageStats(g.rgba, g.w, g.h, toGrid, place);
  let horizon = null, sal = null;
  if (st.horizon) horizon = { y: fromGrid(0, st.horizon.gy + 0.5)[1], angle: st.horizon.angle, strength: st.horizon.strength, line: st.horizon.line };
  const region = z => {
    const [x0, y0] = fromGrid(z.gx - z.gw / 2, z.gy - z.gh / 2), [x1, y1] = fromGrid(z.gx + z.gw / 2, z.gy + z.gh / 2);
    return { box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, anchor: { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, conc: z.conc };
  };
  if (st.sal) sal = region(st.sal);
  const spread = st.spread ? region(st.spread) : null;
  // the sharp part of a close-up, and one small eye-catching thing in an open view
  const part = q => { const [x0, y0] = fromGrid((q.x - q.w / 2) * g.w, (q.y - q.h / 2) * g.h), [x1, y1] = fromGrid((q.x + q.w / 2) * g.w, (q.y + q.h / 2) * g.h); return { box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, anchor: { x: (x0 + x1) / 2, y: (y0 + y1) / 2 } }; };
  const sharpAt = st.nature ? part(st.nature.sharpAt) : null, spot = st.nature && st.standout ? part(st.standout) : null;
  return { A, people, objects, faces, horizon, sal, spread, sharpAt, spot, mirrored: (st.nature?.mirror ?? 0) > 0.62 && !!horizon?.line, grad: { mean: st.mean, boxMean: st.boxMean }, lum: { mean: st.lumMean, clip: st.clipMean }, stats: st, toGrid, fromGridX: gx => fromGrid(gx + 0.5, 0)[0], fromGridY: gy => fromGrid(0, gy + 0.5)[1] };
}

// Is the light on the faces, or behind them? Brightness of each head against a
// ring around it (the background right next to it), on the untouched image.
function faceLight(g, scene, members) {
  let worst = null;
  for (const m of members) {
    if (!m.eye || !m.headSize) continue;
    const r = m.face ? m.headSize * 0.42 : m.headSize * 0.55, c = m.eye, avg = (x0, y0, x1, y1, skip) => {
      let [gx0, gy0] = scene.toGrid(x0, y0), [gx1, gy1] = scene.toGrid(x1, y1), s = 0, n = 0;
      gx0 = Math.max(0, Math.floor(gx0)); gy0 = Math.max(0, Math.floor(gy0)); gx1 = Math.min(g.w - 1, Math.ceil(gx1)); gy1 = Math.min(g.h - 1, Math.ceil(gy1));
      for (let y = gy0; y <= gy1; y++) for (let x = gx0; x <= gx1; x++) { if (skip && x >= skip[0] && x <= skip[2] && y >= skip[1] && y <= skip[3]) continue; const i = (y * g.w + x) * 4; s += 0.2126 * g.rgba[i] + 0.7152 * g.rgba[i + 1] + 0.0722 * g.rgba[i + 2]; n++; }
      return n > 3 ? s / n : null;
    };
    const face = avg(c.x - r, c.y - r * 0.6, c.x + r, c.y + r * 1.3);
    const [sx0, sy0] = scene.toGrid(c.x - r * 1.9, c.y - r * 2.4), [sx1, sy1] = scene.toGrid(c.x + r * 1.9, c.y + r * 9);
    const back = avg(c.x - r * 4, c.y - r * 3.6, c.x + r * 4, c.y + r * 1.2, [sx0, sy0, sx1, sy1]);
    if (face != null && (!worst || face < worst.face)) worst = { face: Math.round(face), back: back == null ? null : Math.round(back) };
  }
  return worst;
}

// Night outdoors: the phone brightens the picture by itself, so the average alone
// doesn't tell; a dark sky does (a sunset or a silhouette has a bright one).
function isNight(g, luma) {
  let s = 0, n = 0;
  for (let y = 0; y < g.h * 0.35; y += 3) for (let x = 0; x < g.w; x += 3) { const i = (y * g.w + x) * 4; s += 0.2126 * g.rgba[i] + 0.7152 * g.rgba[i + 1] + 0.0722 * g.rgba[i + 2]; n++; }
  return luma < 30 || (luma < 66 && s / (n || 1) < 48);
}

let prevTiny = null;
export function motionOf(g) {
  // 32×24 luma thumbnail, mean absolute difference vs the previous frame (0–255)
  const tw = 32, th = 24, t = new Float32Array(tw * th);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    const i = (Math.floor((y + 0.5) * g.h / th) * g.w + Math.floor((x + 0.5) * g.w / tw)) * 4;
    t[y * tw + x] = 0.3 * g.rgba[i] + 0.59 * g.rgba[i + 1] + 0.11 * g.rgba[i + 2];
  }
  let d = 0;
  if (prevTiny) for (let i = 0; i < t.length; i++) d += Math.abs(t[i] - prevTiny[i]);
  prevTiny = t;
  return d / t.length;
}

// Histogram (64 bins × RGB + luma) and zebra mask over the viewfinder region.
export function exposureStats(g, vf, wantHist, wantZebra) {
  const x0 = Math.floor(vf.x * g.w), y0 = Math.floor(vf.y * g.h);
  const zw = Math.max(1, Math.round(vf.w * g.w)), zh = Math.max(1, Math.round(vf.h * g.h));
  const hist = wantHist ? new Uint32Array(256) : null;
  const zebra = wantZebra ? new Uint8Array(zw * zh) : null;
  let clipHi = 0, clipLo = 0, n = 0;
  for (let y = 0; y < zh; y++) for (let x = 0; x < zw; x++) {
    const gx = Math.min(g.w - 1, x0 + x), gy = Math.min(g.h - 1, y0 + y), i = (gy * g.w + gx) * 4;
    const r = g.rgba[i], gg = g.rgba[i + 1], b = g.rgba[i + 2];
    const mx = Math.max(r, gg, b);
    if (hist) { hist[r >> 2]++; hist[64 + (gg >> 2)]++; hist[128 + (b >> 2)]++; hist[192 + ((0.2126 * r + 0.7152 * gg + 0.0722 * b) >> 2)]++; }
    if (mx >= 250) { clipHi++; if (zebra) zebra[y * zw + x] = 255; }
    if (mx <= 4) clipLo++;
    n++;
  }
  return { hist, zebra: zebra && { w: zw, h: zh, data: zebra }, clipHi: clipHi / n, clipLo: clipLo / n };
}

// Dark scenes: detectors miss people in murky frames, so lift the analysis
// copy (never the photo) to a usable brightness first.
export let liftCanvas = null;
let liftCtx = null;
export function meanLuma(g) {
  let s = 0;
  for (let i = 0; i < g.rgba.length; i += 16) s += 0.2126 * g.rgba[i] + 0.7152 * g.rgba[i + 1] + 0.0722 * g.rgba[i + 2];
  return s / (g.rgba.length / 16);
}
export function lift(bmp, gain) {
  const W = bmp.width, H = bmp.height;
  if (!liftCanvas) { liftCanvas = canvas(W, H); liftCtx = liftCanvas.getContext('2d', { willReadFrequently: true }); }
  if (liftCanvas.width !== W || liftCanvas.height !== H) { liftCanvas.width = W; liftCanvas.height = H; }
  liftCtx.drawImage(bmp, 0, 0);
  const img = liftCtx.getImageData(0, 0, W, H), d = img.data;
  // gain + mild gamma so shadows open up without clipping the highlights
  const lut = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) lut[i] = 255 * Math.pow(Math.min(1, (i / 255) * gain), 0.8);
  for (let i = 0; i < d.length; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
  liftCtx.putImageData(img, 0, 0); // stats read the canvas, detectors read the ImageData
  return img;
}

// One live frame → motion, exposure, and (if wanted) the suggested framing.
// detect(src, W, H) returns people/objects/faces, or is null in basic mode.
// pace: how often the detectors run. { objects: every Nth frame, pose: every Nth
// frame unless a person was seen in the last second }.
let lastObjs = [], frameNo = 0, personAt = -1e9, parked = [];
// Cars and bikes that stay where they are aren't "in the way", they're part of the street.
// Each one is remembered from when it was first seen in its place (o.box in 0–1).
function markParked(objs, now) {
  const next = [];
  for (const o of objs) {
    if (!VEHICLES.has(o.label)) continue;
    const was = parked.filter(p => p.label === o.label && iou(p.box, o.box) > 0.7).sort((a, b) => a.t - b.t)[0];
    next.push(was ? { ...was, seen: now } : { label: o.label, box: o.box, t: now, seen: now });
    o.parked = !!was && now - was.t > 600;
  }
  // the detector blinks: a parked bike keeps its place for a moment
  parked = [...next, ...parked.filter(p => now - p.seen < 1500 && !next.some(q => q.label === p.label && iou(p.box, q.box) > 0.7))].slice(0, 40);
}

export function analyzeFrame({ bmp, vf, mode, prev, want, pace = {} }, detect = null) {
  const W = bmp.width, Hh = bmp.height;
  const vfp = { x: vf.x * W, y: vf.y * Hh, w: vf.w * W, h: vf.h * Hh };
  let g = grid(bmp);
  const g0 = want.classify ? { rgba: g.rgba, w: g.w, h: g.h } : null; // brightness before any lifting
  const out = { motion: motionOf(g), basic: !detect };
  if (want.hist || want.zebra) Object.assign(out, exposureStats(g, vf, want.hist, want.zebra));
  out.luma = meanLuma(g);
  if (want.classify === 'landscape') out.night = isNight(g, out.luma);
  const M = MODE[mode] || MODE.auto;
  const needDetect = (want.framing && M.framing !== false) || want.pose;
  if (needDetect) {
    let det = { lms: [], objs: [], faces: [] };
    if (detect) {
      let src = bmp;
      if (out.luma < 70) {
        src = lift(bmp, Math.min(6, 110 / Math.max(out.luma, 6)));
        g = grid(liftCanvas);
      }
      frameNo++;
      // Object detection is heavier: every other frame (every 4th when nothing
      // changes), reusing the last result in between.
      const now = performance.now(), withObjects = frameNo % (pace.objects || 2) === 0;
      const withPose = (pace.pose || 1) < 2 || frameNo % pace.pose === 1 || now - personAt < 1000;
      det = detect(src, W, Hh, withObjects, withPose);
      if (withObjects && det.ranObjects !== false) { lastObjs = det.objs; if (want.classify === 'landscape') markParked(lastObjs, now); } else det.objs = lastObjs;
      if (det.lms.length || lastObjs.some(o => o.label === 'person')) personAt = now;
      out.ran = { pose: withPose, objects: withObjects && (det.ranObjects !== false || !!det.noObjects) }; // a model that can't load isn't waited for
    }
    const scene = buildScene(det, g, W, Hh, vfp, { place: want.classify === 'landscape' });
    scene.dark = !!out.night;
    out.people = scene.people.length; out.faces = scene.faces.length;
    out.horizon = scene.horizon && { y: scene.horizon.y, angle: scene.horizon.angle, strength: scene.horizon.strength, line: scene.horizon.line };
    const main = scene.people.slice().sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h)[0];
    out.pts = main?.pts || null;
    // AUTO: classify the scene every frame; the camera smooths it over time and
    // sends back the mode it settled on (so the framing doesn't flicker).
    let frameMode = mode;
    if (want.classify) {
      const cls = want.classify === true ? classifyScene(scene) : classifyFor(scene, want.classify);
      out.scene = cls;
      if (want.classify === 'landscape') {
        const st = scene.stats, n = st.nature;
        scene.nature = want.nature !== undefined ? want.nature : cls.nature;
        const subj = viewSubject(scene);
        out.block = inTheWay(scene);
        out.place = { urban: cls.urban, sides: st.sides, lights: st.lights, longV: st.longV, longH: st.longH, green: st.green, skyOpen: st.skyOpen, skyClip: st.skyClip, conv: st.conv, fg: st.fg, axis: st.sym > 0.68 && st.symX != null ? scene.fromGridX(st.symX) : null, vp: st.vp && { x: scene.fromGridX(st.vp.gx), y: scene.fromGridY(st.vp.gy), s: st.vp.s },
          natures: cls.natures, subj: subj && { x: subj.anchor.x, y: subj.anchor.y, what: subj.what }, layers: n.layers, mirror: scene.mirrored, soft: n.soft, warm: n.warm, mean: st.mean,
          snow: { share: n.snow, luma: n.snowL, clip: n.snowClip }, sun: isSun(n.sun) ? n.sun : null, haze: isHazy(st, n), sand: n.sand,
          spot: { x: scene.fromGridX(n.spot.x * g.w), y: scene.fromGridY(n.spot.y * g.h), s: n.spot.s } };
      }
      out.who = scene.people.map(p => ({ sure: +(p.sure ?? -1).toFixed(2), ok: !!p.confirmed, pose: !!p.pts, h: +p.box.h.toFixed(2), w: +p.box.w.toFixed(2), x: +p.box.x.toFixed(2), y: +p.box.y.toFixed(2), vis: p.pts ? Object.values(p.pts).filter(q => q.v > 0.5).length : null })); // debug panel
      out.vTilt = scene.stats.vTilt; out.sym = scene.stats.sym; out.vert = scene.stats.vert; out.horz = scene.stats.horz; out.sky = scene.stats.skyLift;
      if (mode === 'auto' && cls.type !== 'none') frameMode = SCENE_MODE[cls.type];
      if (frameMode === 'portrait' && main?.feetY) frameMode = 'fullbody';
    }
    if (want.framing && M.framing !== false) {
      // Basic mode has no people to frame: fall back to the horizon or the most eye-catching area.
      const s = pickSubject(frameMode, scene) || (detect ? null : pickSubject('auto', scene));
      if (s) {
        const { best, view, all } = bestCrop(s, scene, { live: true, prev });
        // "Good enough" counts: if the current framing scores within a small
        // margin of the best candidate, suggest staying put (box goes green).
        const stay = best.score - view.score < 0.35;
        out.crop = stay ? view.c : best.c; out.score = best.score; out.viewScore = view.score; out.kind = s.kind; out.resolved = s.mode;
        out.stay = stay;
        // a few distinct runners-up, so the aesthetic model can weigh in
        const alts = [];
        for (const r of all) { if (alts.length === 3) break; if (!alts.some(a => iou(a.c, r.c) > 0.6)) alts.push({ c: r.c, score: r.score }); }
        out.alts = alts;
        out.box = s.box || null;
        // AUTO's focus check: detail (Laplacian variance) over the subject on the analysis grid
        if (want.classify) {
          let r = { x: g.w * 0.25, y: g.h * 0.25, w: g.w * 0.5, h: g.h * 0.5 };
          if (s.box) { const [x0, y0] = scene.toGrid(s.box.x, s.box.y), [x1, y1] = scene.toGrid(s.box.x + s.box.w, s.box.y + s.box.h); r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }; }
          out.sharp = Math.round(sharpness(scene.stats.L, g.w, g.h, r));
          out.members = (s.members || []).map(m => m.box);
          // head = face width; the face-only detector gives a face height instead
          out.eyes = (s.members || []).map(m => m.eye && { x: m.eye.x, y: m.eye.y, head: m.headSize || 0, yaw: m.yaw ?? null, face: !!m.face });
          if (s.members && want.classify === 'people') out.light = faceLight(g0, scene, s.members);
          if (s.vp || s.axis != null) out.lines = { vp: s.vp, axis: s.axis };
        }
      }
    }
  }
  bmp.close?.();
  return out;
}

// A picture in a few plain numbers, for the reference packs: how much sky and green,
// how high the horizon, how bright, how contrasty, how warm. bands = the average colour
// of the top, middle and bottom (the little tile shown instead of the photo).
// Town or nature, and which kind, of a still picture (measurements only).
export function placeOf(bmp, dark = false) {
  const sc = buildScene({ lms: [], objs: [], faces: [] }, grid(bmp, 160), bmp.width, bmp.height, { x: 0, y: 0, w: bmp.width, h: bmp.height }, { place: true });
  sc.dark = dark;
  return classifyPlace(sc);
}
export function lookOf(bmp) {
  const g = grid(bmp, 160), sc = buildScene({ lms: [], objs: [], faces: [] }, g, bmp.width, bmp.height, { x: 0, y: 0, w: bmp.width, h: bmp.height }, { place: true }), st = sc.stats;
  let n = 0, s = 0, s2 = 0, warm = 0;
  const B = [0, 1, 2].map(() => [0, 0, 0, 0]);
  for (let y = 0; y < g.h; y++) for (let x = 0; x < g.w; x++) {
    const i = (y * g.w + x) * 4, r = g.rgba[i], q = g.rgba[i + 1], b = g.rgba[i + 2], l = 0.2126 * r + 0.7152 * q + 0.0722 * b, t = B[Math.min(2, Math.floor((y * 3) / g.h))];
    n++; s += l; s2 += l * l; warm += r - b; t[0] += r; t[1] += q; t[2] += b; t[3]++;
  }
  const mean = s / n, r2 = v => Math.round(v * 100) / 100;
  return {
    look: { sky: r2(st.skyOpen ?? 0), green: r2(st.green ?? 0), hz: sc.horizon ? r2(sc.horizon.y) : null, mean: r2(mean / 255), con: r2(Math.sqrt(Math.max(0, s2 / n - mean * mean)) / 128), warm: r2(warm / n / 128),
      bands: B.map(t => '#' + [0, 1, 2].map(k => Math.round(t[k] / t[3]).toString(16).padStart(2, '0')).join('')) },
    nature: classifyPlace(sc).nature,
  };
}
// 1 = the same plain measurements, 0 = nothing alike.
export function lookAlike(a, b) {
  if (!a || !b) return 0.5;
  const hz = a.hz == null || b.hz == null ? (a.hz === b.hz ? 0 : 0.3) : Math.abs(a.hz - b.hz);
  const d = Math.abs(a.sky - b.sky) * 0.8 + Math.abs(a.green - b.green) + hz * 0.6 + Math.abs(a.mean - b.mean) * 1.2 + Math.abs(a.con - b.con) * 0.6 + Math.abs(a.warm - b.warm) * 1.5;
  return Math.max(0, 1 - d / 1.4);
}
