// Vision worker: all MediaPipe inference + image statistics run here so the
// camera preview on the main thread never stalls. Module worker; MediaPipe
// loads its module-flavoured wasm loader via import().
import { FilesetResolver, PoseLandmarker, ObjectDetector, FaceDetector, FaceLandmarker, ImageSegmenter, InteractiveSegmenterLegacy } from './vision_bundle.mjs';
import { MODE, pickSubject, bestCrop, topCrops, sharpness } from './score.js';
import { grid, buildScene, meanLuma, lift, liftCanvas, analyzeFrame } from './scene.js';

// MediaPipe's native logging (glog lines, GL info) is noise in the console.
// (TFLite even prints its "INFO:" banner through console.error.)
for (const k of ['log', 'info', 'warn', 'debug', 'error']) {
  const orig = console[k].bind(console);
  console[k] = (...a) => { const s = String(a[0] ?? ''); if (/^[IWE]\d{4} |^INFO:|Graph (successfully|finished)|OpenGL error|gl_context|GL version|XNNPACK|TfLite|landmark_projection/.test(s)) return; orig(...a); };
}

const BASE = new URL('./', import.meta.url).href;
const MODEL = n => `${BASE}${n}`;
let files = null, pose = null, objects = null, faceDet = null, face = null, seg = null, magic = null;
const running = new Map(), loaded = {};
const say = (log, extra) => self.postMessage({ log, ...extra });
let ts = 0;
const nextTs = () => (ts = Math.max(performance.now(), ts + 1));

async function create(Task, file, extra) {
  // MediaPipe clears self.ModuleFactory after each task, and a module import()
  // won't re-run the loader — so put the factory back before every task.
  const loader = await import(`${BASE}vision_wasm_module_internal.js`);
  let err;
  // CPU first: in WebKit (Safari, every iPhone browser) the GPU delegate
  // loads fine but the object detector then silently finds nothing — not even
  // a person at 94% on CPU. At these small input sizes the CPU is as fast.
  for (const delegate of ['CPU', 'GPU']) {
    self.ModuleFactory = loader.default;
    const t0 = performance.now();
    try {
      const t = await Task.createFromOptions(files, { baseOptions: { modelAssetPath: MODEL(file), delegate }, ...extra });
      running.set(t, extra.runningMode || 'IMAGE');
      loaded[file] = `${delegate} ${Math.round(performance.now() - t0)} ms`;
      say(`loaded ${file} on ${loaded[file]}`, { models: loaded });
      return t;
    } catch (e) { err = e; say(`${file} failed on ${delegate}: ${e?.message || e}`); }
  }
  loaded[file] = 'failed';
  say(`gave up on ${file}`, { models: loaded });
  throw err;
}
async function runMode(task, m) {
  if (running.get(task) !== m) { await task.setOptions({ runningMode: m }); running.set(task, m); }
}
async function ensureCore() {
  if (!files) {
    const t0 = performance.now();
    files = await FilesetResolver.forVisionTasks(BASE.slice(0, -1), true);
    say(`wasm files ready in ${Math.round(performance.now() - t0)} ms · OffscreenCanvas ${typeof OffscreenCanvas !== 'undefined'}`);
  }
  // Sequential: two GPU graphs initialising at once can starve older iPhones.
  pose ||= await create(PoseLandmarker, 'pose_landmarker_lite.task', { runningMode: 'VIDEO', numPoses: 4, minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5 }).catch(() => null);
  objects ||= await create(ObjectDetector, 'efficientdet_lite0.tflite', { runningMode: 'VIDEO', scoreThreshold: 0.4, maxResults: 6 }).catch(() => null);
  // Small (230 KB) face model: finds close-up faces when the body model can't.
  faceDet ||= await create(FaceDetector, 'blaze_face_short_range.tflite', { runningMode: 'VIDEO', minDetectionConfidence: 0.55 }).catch(() => null);
  if (!pose && !objects) throw new Error('No vision models could load');
}

// ---------- detection ----------
const SKIP = new Set(['dining table', 'bed', 'couch', 'refrigerator', 'oven', 'sink', 'toilet', 'tv', 'chair', 'potted plant', 'bench']);
let detections = 0;
function detect(src, W, H, video, withObjects) {
  const t = nextTs(), t0 = performance.now();
  let lms = [], objs = [], faces = [];
  if (pose) { try { lms = (video ? pose.detectForVideo(src, t) : pose.detect(src)).landmarks || []; } catch { /* skip */ } }
  // Faces only matter when no body was found (close-ups), so skip otherwise.
  if (faceDet && !lms.length) {
    try {
      for (const d of (video ? faceDet.detectForVideo(src, t) : faceDet.detect(src)).detections || []) {
        const b = d.boundingBox, k = d.keypoints || [];
        faces.push({
          box: { x: b.originX / W, y: b.originY / H, w: b.width / W, h: b.height / H },
          // keypoints: 0 right eye, 1 left eye, 2 nose tip (already normalised)
          eyes: k[0] && k[1] ? { x: (k[0].x + k[1].x) / 2, y: (k[0].y + k[1].y) / 2 } : null,
          nose: k[2] ? { x: k[2].x, y: k[2].y } : null,
        });
      }
    } catch { /* skip */ }
  }
  if (objects && withObjects) {
    try {
      const dets = (video ? objects.detectForVideo(src, t) : objects.detect(src)).detections || [];
      for (const d of dets) {
        const cat = d.categories?.[0];
        if (!cat || SKIP.has(cat.categoryName)) continue;
        const b = d.boundingBox;
        objs.push({ box: { x: b.originX / W, y: b.originY / H, w: b.width / W, h: b.height / H }, label: cat.categoryName, score: cat.score });
      }
    } catch { /* skip */ }
  }
  const ms = performance.now() - t0;
  if (++detections <= 3 || ms > 800) say(`detect #${detections}: ${lms.length} bodies, ${faces.length} faces, ${objs.map(o => o.label).join('+') || 'no objects'} · ${Math.round(ms)} ms at ${W}×${H}`);
  return { lms, objs, faces };
}

// ---------- handlers ----------
const H = {
  async init() { await ensureCore(); return { pose: !!pose, objects: !!objects }; },

  async frame(d) {
    const M = MODE[d.mode] || MODE.auto;
    const needDetect = (d.want.framing && M.framing !== false) || d.want.pose;
    if (needDetect && (pose || objects)) {
      for (const t of [pose, objects, faceDet]) if (t) await runMode(t, 'VIDEO').catch(() => {});
      return analyzeFrame(d, (src, W, H, withObjects) => detect(src, W, H, true, withObjects));
    }
    return analyzeFrame(d);
  },

  // Still photo: suggested crop (aspect cropA, in 0–1 image coords) + straighten.
  async still({ bmp, mode = 'auto', cropA, current }) {
    await ensureCore();
    const W = bmp.width, Hh = bmp.height;
    for (const t of [pose, objects, faceDet]) if (t) await runMode(t, 'IMAGE');
    const det = detect(bmp, W, Hh, false, true);
    const g = grid(bmp, 320);
    const scene = buildScene(det, g, W, Hh, { x: 0, y: 0, w: W, h: Hh });
    bmp.close();
    const A = scene.A;
    const s = pickSubject(mode, scene) || (scene.horizon ? { mode: 'landscape', kind: 'landscape' } : null);
    const horizon = scene.horizon && { angle: scene.horizon.angle, strength: scene.horizon.strength };
    if (!s) return { crop: null, horizon };
    const cur = current ? { x: current.x * A, y: current.y, w: current.w * A, h: current.h, k: 1 } : null;
    const { best, view } = bestCrop(s, scene, { cropA: cropA || A, live: false, current: cur });
    const c = best.c;
    const box = s.box ? { x: s.box.x / A, y: s.box.y, w: s.box.w / A, h: s.box.h } : null;
    return { crop: { x: c.x / A, y: c.y, w: c.w / A, h: c.h }, score: best.score, currentScore: view.score, kind: s.kind, resolved: s.mode, horizon, box };
  },

  // Auto Edit styles: who/what is in the photo (faces, eyes, subject), the
  // horizon, and the best 4:5, 9:16 and 2.39:1 crops — all in 0–1 image coords.
  async style({ bmp }) {
    await ensureCore();
    const W = bmp.width, Hh = bmp.height;
    for (const t of [pose, objects, faceDet]) if (t) await runMode(t, 'IMAGE');
    let g = grid(bmp, 320), src = bmp;
    const luma = meanLuma(g);
    if (luma < 70) { src = lift(bmp, Math.min(6, 110 / Math.max(luma, 6))); g = grid(liftCanvas, 320); }
    const det = detect(src, W, Hh, false, true);
    const scene = buildScene(det, g, W, Hh, { x: 0, y: 0, w: W, h: Hh });
    bmp.close();
    const A = scene.A, nb = b => ({ x: b.x / A, y: b.y, w: b.w / A, h: b.h }), np = q => ({ x: q.x / A, y: q.y });
    const real = scene.people.filter(p => (p.sure ?? 1) > 0.6 && (!p.pts || p.confirmed || (p.nvis >= 13 && p.box.h >= 0.8 * p.box.w)));
    const people = real.map(p => ({
      box: nb(p.box), head: p.headSize ? nb({ x: p.eye.x - p.headSize * 0.7, y: p.headTop, w: p.headSize * 1.4, h: p.headSize * 1.9 }) : null,
      eyes: p.pts ? [p.pts.le, p.pts.re].filter(q => q && q.v > 0.5).map(np) : [], eyeSize: p.headSize ? p.headSize / A : null,
    }));
    for (const f of scene.faces) people.push({ box: nb(f.box), head: nb(f.box), eyes: f.eyes ? [np(f.eyes)] : [], eyeSize: f.box.w / A * 0.9 });
    scene.people = real; // unsure "people" (rocks, shadows) must not steer the crop
    const s = pickSubject('auto', scene) || (scene.horizon ? { mode: 'landscape', kind: 'landscape' } : null);
    const crops = {};
    if (s) for (const [k, a] of [['post', 4 / 5], ['story', 9 / 16], ['cine', 2.39]]) {
      try { const c = bestCrop(s, scene, { cropA: a, live: false, current: null }).best.c; crops[k] = nb(c); } catch { /* no crop */ }
    }
    const horizon = scene.horizon && { angle: scene.horizon.angle, strength: scene.horizon.strength };
    return { kind: s?.kind || null, resolved: s?.mode || null, people, crops, horizon, box: s?.box ? nb(s.box) : null, objects: scene.objects.map(o => o.label) };
  },

  // "Find best frame": top 3 crops across aspect ratios for a still (0–1 image coords).
  async find({ bmp, aspects }) {
    await ensureCore();
    const W = bmp.width, Hh = bmp.height;
    for (const t of [pose, objects, faceDet]) if (t) await runMode(t, 'IMAGE');
    let g = grid(bmp, 320), src = bmp;
    const luma = meanLuma(g);
    if (luma < 70) { src = lift(bmp, Math.min(6, 110 / Math.max(luma, 6))); g = grid(liftCanvas, 320); }
    const det = detect(src, W, Hh, false, true);
    const scene = buildScene(det, g, W, Hh, { x: 0, y: 0, w: W, h: Hh });
    bmp.close();
    const A = scene.A;
    const s = pickSubject('auto', scene) || { mode: 'landscape', kind: 'landscape' };
    const list = topCrops(s, scene, aspects, 3).map(r => ({ crop: { x: r.c.x / A, y: r.c.y, w: r.c.w / A, h: r.c.h }, score: r.score, aspect: r.aspect, label: r.label }));
    return { list, kind: s.kind, resolved: s.mode };
  },

  // Burst frames → sharpness, eyes-open and framing scores per frame.
  async bestshot({ bmps, rois = null }) {
    await ensureCore();
    face ||= await create(FaceLandmarker, 'face_landmarker.task', { runningMode: 'IMAGE', numFaces: 6, outputFaceBlendshapes: true }).catch(() => null);
    for (const t of [pose, objects, faceDet]) if (t) await runMode(t, 'IMAGE');
    const out = [];
    for (const bmp of bmps) {
      const W = bmp.width, Hh = bmp.height;
      const g = grid(bmp, 384);
      const det = detect(bmp, W, Hh, false, true);
      const scene = buildScene(det, g, W, Hh, { x: 0, y: 0, w: W, h: Hh });
      const s = pickSubject('auto', scene);
      // sharpness over the subject (or the centre) on the luma grid
      let r = { x: g.w * 0.2, y: g.h * 0.2, w: g.w * 0.6, h: g.h * 0.6 };
      if (s?.box) {
        const [x0, y0] = scene.toGrid(s.box.x, s.box.y), [x1, y1] = scene.toGrid(s.box.x + s.box.w, s.box.y + s.box.h);
        r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      }
      const sharp = sharpness(scene.stats.L, g.w, g.h, r);
      let eyes = null, smile = null, faces = 0;
      if (rois?.length) { const r = await eyesIn(bmp, rois); faces = r.faces; eyes = r.open; }
      else if (face) {
        try {
          const fr = face.detect(bmp);
          faces = fr.faceBlendshapes?.length || 0;
          if (faces) {
            const shapes = fr.faceBlendshapes.map(b => Object.fromEntries(b.categories.map(k => [k.categoryName, k.score])));
            // the shot is only as good as its worst blink; smiles average over everyone
            eyes = Math.min(...shapes.map(c => 1 - Math.max(c.eyeBlinkLeft ?? 0, c.eyeBlinkRight ?? 0)));
            smile = shapes.reduce((t, c) => t + ((c.mouthSmileLeft ?? 0) + (c.mouthSmileRight ?? 0)) / 2, 0) / shapes.length;
          }
        } catch { /* no faces */ }
      }
      const framing = s ? bestCrop(s, scene, { live: false }).view.score : 0;
      out.push({ sharp, eyes, smile, faces, framing });
      bmp.close();
    }
    return out;
  },

  // AUTO's last check before shooting people: are everyone's eyes open?
  // rois: head areas (0–1 of the image) — small faces are cropped and enlarged
  // first, since the face model only finds faces that fill a good part of its input.
  // → { faces, open, rois } (open = the most-closed eye across all faces, 0–1).
  async eyes({ bmp, rois = null }) {
    await ensureCore();
    const r = await eyesIn(bmp, rois);
    bmp.close();
    return r;
  },

  // Person segmentation → Uint8 mask (255 = person).
  async segment({ bmp }) {
    files ||= await FilesetResolver.forVisionTasks(BASE.slice(0, -1), true);
    seg ||= await create(ImageSegmenter, 'selfie_segmenter.tflite', { runningMode: 'IMAGE', outputConfidenceMasks: true, outputCategoryMask: false });
    const res = seg.segment(bmp);
    bmp.close();
    const masks = res.confidenceMasks || [];
    const m = masks[masks.length > 1 ? 1 : 0];
    const f = m.getAsFloat32Array(), w = m.width, h = m.height;
    const data = new Uint8Array(w * h);
    let person = 0;
    for (let i = 0; i < f.length; i++) { data[i] = Math.round(Math.min(1, Math.max(0, f[i])) * 255); person += f[i] > 0.5; }
    res.close?.();
    return { w, h, data, coverage: person / f.length };
  },
};

let roiCanvas = null;
async function eyesIn(bmp, rois) {
  face ||= await create(FaceLandmarker, 'face_landmarker.task', { runningMode: 'IMAGE', numFaces: 6, outputFaceBlendshapes: true }).catch(() => null);
  if (!face) return { faces: 0, open: null };
  const openOf = fr => (fr.faceBlendshapes || []).map(b => { const c = Object.fromEntries(b.categories.map(k => [k.categoryName, k.score])); return 1 - Math.max(c.eyeBlinkLeft ?? 0, c.eyeBlinkRight ?? 0); });
  const vals = [];
  let found = 0;
  try {
    if (rois?.length) {
      roiCanvas ||= new OffscreenCanvas(256, 256);
      const g = roiCanvas.getContext('2d');
      for (const q of rois) {
        const x = Math.max(0, q.x) * bmp.width, y = Math.max(0, q.y) * bmp.height, w = Math.min(1 - Math.max(0, q.x), q.w) * bmp.width, h = Math.min(1 - Math.max(0, q.y), q.h) * bmp.height;
        if (w < 8 || h < 8) continue;
        g.clearRect(0, 0, 256, 256); g.drawImage(bmp, x, y, w, h, 0, 0, 256, 256);
        const o = openOf(face.detect(roiCanvas));
        if (o.length) { found++; vals.push(Math.min(...o)); }
      }
    }
    // no ROIs, or a face the crops missed (too big for its crop): check the whole frame too
    if (!rois?.length || found < rois.length) { const o = openOf(face.detect(bmp)); found = Math.max(found, o.length); vals.push(...o); }
  } catch { /* no faces */ }
  return { faces: found, open: vals.length ? Math.min(...vals) : null, rois: rois?.length || 0 };
}

// "Cut out" a sticker: whatever is under the point (x, y in 0–1) → Uint8 alpha mask.
H.cutout = async ({ bmp, x, y }) => {
  files ||= await FilesetResolver.forVisionTasks(BASE.slice(0, -1), true);
  // The single-file Magic Touch model runs on the "legacy" engine; the new
  // InteractiveSegmenter only accepts a two-model .task bundle.
  magic ||= await create(InteractiveSegmenterLegacy, 'magic_touch.tflite', { outputConfidenceMasks: true, outputCategoryMask: false });
  const t0 = performance.now();
  const res = magic.segment(bmp, { keypoint: { x, y } });
  bmp.close();
  const masks = res.confidenceMasks || [];
  const m = masks[masks.length > 1 ? 1 : 0];
  const f = m.getAsFloat32Array(), w = m.width, h = m.height;
  const data = new Uint8Array(w * h);
  let on = 0;
  for (let i = 0; i < f.length; i++) { const v = Math.min(1, Math.max(0, (f[i] - 0.25) / 0.5)); data[i] = Math.round(v * 255); on += f[i] > 0.5; }
  res.close?.();
  say(`cutout ${w}×${h} in ${Math.round(performance.now() - t0)} ms, ${Math.round((100 * on) / f.length)}% selected`);
  return { w, h, data, coverage: on / f.length };
};

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    const result = await H[type](data);
    const transfer = [];
    if (result?.zebra?.data) transfer.push(result.zebra.data.buffer);
    if (result?.data instanceof Uint8Array) transfer.push(result.data.buffer);
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
};
