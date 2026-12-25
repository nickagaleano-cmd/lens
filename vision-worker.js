// Vision worker: all MediaPipe inference + image statistics run here so the
// camera preview on the main thread never stalls. Module worker; MediaPipe
// loads its module-flavoured wasm loader via import().
import { FilesetResolver, PoseLandmarker, ObjectDetector, FaceDetector, FaceLandmarker, ImageSegmenter, InteractiveSegmenterLegacy, ImageEmbedder } from './vision_bundle.mjs';
import { MODE, pickSubject, bestCrop, topCrops, sharpness } from './score.js';
import { grid, buildScene, meanLuma, lift, liftCanvas, analyzeFrame, lookOf, lookAlike, placeOf } from './scene.js';

// MediaPipe's native logging (glog lines, GL info) is noise in the console.
// (TFLite even prints its "INFO:" banner through console.error.)
for (const k of ['log', 'info', 'warn', 'debug', 'error']) {
  const orig = console[k].bind(console);
  console[k] = (...a) => { const s = String(a[0] ?? ''); if (/^[IWE]\d{4} |^INFO:|Graph (successfully|finished)|OpenGL error|gl_context|GL version|XNNPACK|TfLite|landmark_projection/.test(s)) return; orig(...a); };
}

const BASE = new URL('./', import.meta.url).href;
const MODEL = n => `${BASE}${n}`;
let files = null, pose = null, objects = null, faceDet = null, face = null, seg = null, magic = null, embedder = null;
const running = new Map(), loaded = {};
const say = (log, extra) => self.postMessage({ log, ...extra });
let ts = 0;
const nextTs = () => (ts = Math.max(performance.now(), ts + 1));

// One model at a time: they share self.ModuleFactory while loading.
let loading = Promise.resolve();
const create = (...a) => (loading = loading.catch(() => {}).then(() => createNow(...a)));
async function createNow(Task, file, extra) {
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
async function ensureFiles() {
  if (files) return;
  const t0 = performance.now();
  files = await FilesetResolver.forVisionTasks(BASE.slice(0, -1), true);
  say(`wasm files ready in ${Math.round(performance.now() - t0)} ms · OffscreenCanvas ${typeof OffscreenCanvas !== 'undefined'}`);
}
// Each loader runs once; a model that fails stays null and is tried again on the next still photo.
const once = fn => { let p = null; return () => (p ||= fn().catch(() => null).then(m => { if (!m) p = null; return m; })); };
const loadPose = once(async () => (pose = await create(PoseLandmarker, 'pose_landmarker_lite.task', { runningMode: 'VIDEO', numPoses: 4, minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5 })));
const loadObjects = once(async () => (objects = await create(ObjectDetector, 'efficientdet_lite0.tflite', { runningMode: 'VIDEO', scoreThreshold: 0.4, maxResults: 6 })));
// Small (230 KB) face model: finds close-up faces when the body model can't.
const loadFaceDet = once(async () => (faceDet = await create(FaceDetector, 'blaze_face_short_range.tflite', { runningMode: 'VIDEO', minDetectionConfidence: 0.55 })));
const loadFace = once(async () => (face = await create(FaceLandmarker, 'face_landmarker.task', { runningMode: 'IMAGE', numFaces: 6, outputFaceBlendshapes: true })));
// Fingerprints of a picture, for the reference packs (4 MB; only loaded once there are references).
const loadEmbed = once(async () => (embedder = await create(ImageEmbedder, 'mobilenet_v3_small.tflite', { runningMode: 'IMAGE', l2Normalize: true })));
// The camera can start with the body model alone; the others follow in the
// background, one by one, and live frames use whatever is there.
async function ensureFirst() {
  await ensureFiles();
  if (!(await loadPose()) && !(await loadObjects())) throw new Error('No vision models could load');
}
async function ensureCore() {
  await ensureFirst();
  await loadFaceDet(); await loadObjects();
}

let restStarted = false, rest = null;
const loadRest = () => (restStarted = true, rest ||= loadRestNow());
async function loadRestNow() {
  await loadFaceDet();
  await new Promise(r => setTimeout(r, 120)); // a breath, so live frames get through in between
  await loadObjects();
  say('all camera models ready', { models: loaded });
}

// ---------- detection ----------
const SKIP = new Set(['dining table', 'bed', 'couch', 'refrigerator', 'oven', 'sink', 'toilet', 'tv', 'chair', 'potted plant', 'bench']);
let detections = 0;
function detect(src, W, H, video, withObjects, withPose = true) {
  const t = nextTs(), t0 = performance.now();
  let lms = [], objs = [], faces = [];
  if (pose && withPose) { try { lms = (video ? pose.detectForVideo(src, t) : pose.detect(src)).landmarks || []; } catch { /* skip */ } }
  // Faces only matter when no body was found (close-ups), so skip otherwise.
  if (faceDet && withPose && !lms.length) {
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
  return { lms, objs, faces, ranObjects: !!objects && withObjects, noObjects: loaded['efficientdet_lite0.tflite'] === 'failed' };
}

// ---------- handlers ----------
const H = {
  // Ready as soon as the body model is; the rest loads after the first live frame got its answer.
  async init() {
    await ensureFirst();
    setTimeout(loadRest, 1500);
    return { pose: !!pose, objects: !!objects };
  },

  // The eyes/smile model, loaded and run once ahead of the first auto shot.
  async warmFace() {
    await ensureFirst();
    await loadRest(); // seeing everyone in the picture comes first
    const had = !!face, t0 = performance.now();
    if (!(await loadFace())) return { ok: false };
    if (!had) { roiCanvas ||= new OffscreenCanvas(256, 256); roiCanvas.getContext('2d').fillRect(0, 0, 256, 256); try { face.detect(roiCanvas); } catch { /* only a warm-up */ } say(`eyes model warm in ${Math.round(performance.now() - t0)} ms`); }
    return { ok: true };
  },

  async frame(d) {
    const M = MODE[d.mode] || MODE.auto;
    const needDetect = (d.want.framing && M.framing !== false) || d.want.pose;
    if (needDetect && (pose || objects)) {
      for (const t of [pose, objects, faceDet]) if (t) await runMode(t, 'VIDEO').catch(() => {});
      if (!restStarted) setTimeout(loadRest, 120);
      return analyzeFrame(d, (src, W, H, withObjects, withPose) => detect(src, W, H, true, withObjects, withPose));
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
    const luma = meanLuma(g), pl = placeOf(bmp, luma < 70);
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
    return { kind: s?.kind || null, resolved: s?.mode || null, place: { urban: pl.urban, nature: pl.nature }, people, crops, horizon, box: s?.box ? nb(s.box) : null, objects: scene.objects.map(o => o.label) };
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
    await loadFace();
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

  // AUTO's burst, step 1: sharpness of the subject in small copies of every frame.
  // Nothing is detected again: the subject box comes from the last live frame.
  burstfast({ bmps, box }) {
    return bmps.map(bmp => {
      const g = grid(bmp, Math.max(bmp.width, bmp.height)), b = box || { x: 0.06, y: 0.12, w: 0.88, h: 0.8 };
      bmp.close();
      const L = new Float32Array(g.w * g.h);
      for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.2126 * g.rgba[j] + 0.7152 * g.rgba[j + 1] + 0.0722 * g.rgba[j + 2];
      return { sharp: sharpness(L, g.w, g.h, { x: b.x * g.w, y: b.y * g.h, w: b.w * g.w, h: b.h * g.h }) };
    });
  },

  // Eyes and smiles in ready-cut face pictures (256 px). sets[k] = the faces of frame k.
  // → per frame { faces, eyes (the most closed eye of all), smile (average) }
  async faces({ sets }) {
    await loadFace();
    return sets.map(crops => {
      let eyes = null, smile = 0, found = 0;
      for (const bmp of crops) {
        try {
          for (const b of face ? (face.detect(bmp).faceBlendshapes || []).slice(0, 1) : []) {
            const c = Object.fromEntries(b.categories.map(k => [k.categoryName, k.score]));
            found++; eyes = Math.min(eyes ?? 1, 1 - Math.max(c.eyeBlinkLeft ?? 0, c.eyeBlinkRight ?? 0));
            smile += ((c.mouthSmileLeft ?? 0) + (c.mouthSmileRight ?? 0)) / 2;
          }
        } catch { /* no face in this one */ }
        bmp.close();
      }
      return { faces: found, eyes, smile: found ? smile / found : null, of: crops.length, model: !!face };
    });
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
    await ensureFiles();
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

// ---------- reference packs (refs.js) ----------
// Two fingerprints of one picture: what the model sees in it, and plain measurements.
let embCanvas = null;
function fingerprint(bmp) {
  embCanvas ||= new OffscreenCanvas(224, 224);
  const g = embCanvas.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, 224, 224);
  // Pixels, not the canvas: WebKit can hand the model an older picture from a reused canvas
  // (measured: 41 of 91 matches went to the wrong pack; with pixels 0 of 105).
  return { emb: embedder.embed(g.getImageData(0, 0, 224, 224)).embeddings[0], ...lookOf(bmp) };
}
const floats = a => ({ floatEmbedding: a, headIndex: 0, headName: '' });
let packs = { v: null, packs: [], no: [] };
Object.assign(H, {
  // Loads the model ahead of time, after everything the live picture needs.
  async warmEmbed() { await ensureFirst(); await loadRest(); return { ok: !!(await loadEmbed()) }; },
  async embed({ bmp }) {
    await ensureFiles();
    if (!(await loadEmbed())) { bmp.close(); return { emb: null }; }
    const f = fingerprint(bmp); bmp.close();
    return { emb: Float32Array.from(f.emb.floatEmbedding), look: f.look, nature: f.nature };
  },
  refs({ v, packs: list, no }) {
    packs = { v, packs: list.map(p => ({ id: p.id, refs: p.refs.map(r => ({ id: r.id, look: r.look, e: floats(r.emb) })) })), no: no.map(r => ({ pack: r.pack, e: floats(r.emb) })) };
    return { ok: true };
  },
  // How close is each picture to each pack? like = the average similarity to its three
  // closest references, from 0 (nothing like them) to 1 (could be one of them).
  like({ bmps, v }) {
    if (v !== packs.v) return { need: true };
    if (!embedder) return null; // still loading: never holds up the live picture
    return bmps.map(bmp => {
      const f = fingerprint(bmp), likes = {}, near = {};
      const sim = e => { try { return ImageEmbedder.cosineSimilarity(f.emb, e); } catch { return 0; } };
      const no = packs.no.map(r => ({ pack: r.pack, s: sim(r.e) }));
      for (const p of packs.packs) {
        if (!p.refs.length) continue;
        const top = p.refs.map(r => ({ id: r.id, s: sim(r.e), look: r.look })).sort((a, b) => b.s - a.s).slice(0, 3);
        const avg = top.reduce((t, r) => t + r.s, 0) / top.length, look = top.reduce((t, r) => t + lookAlike(f.look, r.look), 0) / top.length;
        // unrelated photos measure 0.05–0.25, the same kind of place 0.35–0.6
        let like = Math.min(1, Math.max(0, (avg - 0.12) / 0.38)) * (0.8 + 0.2 * look);
        // looks you deleted right after AUTO took them count slightly against
        const bad = Math.max(0, ...no.filter(r => !r.pack || r.pack === p.id).map(r => r.s));
        if (bad > 0.6) like *= 1 - 0.25 * Math.min(1, (bad - 0.6) / 0.3);
        likes[p.id] = Math.round(like * 100) / 100;
        near[p.id] = top.map(r => ({ id: r.id, s: Math.round(r.s * 100) / 100 }));
      }
      return { packs: likes, near, look: f.look, nature: f.nature };
    });
  },
});

let roiCanvas = null;
async function eyesIn(bmp, rois) {
  await loadFace();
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
  await ensureFiles();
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

// One job at a time. Live frames use the models in video mode and still photos in
// image mode; interleaving the two made detections fail silently.
let jobs = Promise.resolve();
// Warming the eyes or fingerprint model only loads files, so live frames needn't wait for it.
self.onmessage = ({ data }) => { if (data.type === 'warmFace' || data.type === 'warmEmbed') handle(data); else jobs = jobs.then(() => handle(data)); };
async function handle(data) {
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
}
