// Vision worker: all MediaPipe inference + image statistics run here so the
// camera preview on the main thread never stalls. Module worker; MediaPipe
// loads its module-flavoured wasm loader via import().
import { FilesetResolver, PoseLandmarker, ObjectDetector, FaceDetector, FaceLandmarker, ImageSegmenter } from './vision_bundle.mjs';
import { MODE, personFromPose, personFromBox, pickSubject, bestCrop, topCrops, imageStats, sharpness, iou } from './score.js';

// MediaPipe's native logging (glog lines, GL info) is noise in the console.
// (TFLite even prints its "INFO:" banner through console.error.)
for (const k of ['log', 'info', 'warn', 'debug', 'error']) {
  const orig = console[k].bind(console);
  console[k] = (...a) => { const s = String(a[0] ?? ''); if (/^[IWE]\d{4} |^INFO:|Graph (successfully|finished)|OpenGL error|gl_context|GL version|XNNPACK|TfLite|landmark_projection/.test(s)) return; orig(...a); };
}

const BASE = new URL('./', import.meta.url).href;
const MODEL = n => `${BASE}${n}`;
let files = null, pose = null, objects = null, faceDet = null, face = null, seg = null;
const running = new Map();
let ts = 0;
const nextTs = () => (ts = Math.max(performance.now(), ts + 1));

async function create(Task, file, extra) {
  // MediaPipe clears self.ModuleFactory after each task, and a module import()
  // won't re-run the loader — so put the factory back before every task.
  const loader = await import(`${BASE}vision_wasm_module_internal.js`);
  let err;
  for (const delegate of ['GPU', 'CPU']) {
    self.ModuleFactory = loader.default;
    try {
      const t = await Task.createFromOptions(files, { baseOptions: { modelAssetPath: MODEL(file), delegate }, ...extra });
      running.set(t, extra.runningMode || 'IMAGE');
      return t;
    } catch (e) { err = e; }
  }
  throw err;
}
async function runMode(task, m) {
  if (running.get(task) !== m) { await task.setOptions({ runningMode: m }); running.set(task, m); }
}
async function ensureCore() {
  files ||= await FilesetResolver.forVisionTasks(BASE.slice(0, -1), true);
  // Sequential: two GPU graphs initialising at once can starve older iPhones.
  pose ||= await create(PoseLandmarker, 'pose_landmarker_lite.task', { runningMode: 'VIDEO', numPoses: 4, minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5 }).catch(() => null);
  objects ||= await create(ObjectDetector, 'efficientdet_lite0.tflite', { runningMode: 'VIDEO', scoreThreshold: 0.4, maxResults: 6 }).catch(() => null);
  // Small (230 KB) face model: finds close-up faces when the body model can't.
  faceDet ||= await create(FaceDetector, 'blaze_face_short_range.tflite', { runningMode: 'VIDEO', minDetectionConfidence: 0.55 }).catch(() => null);
  if (!pose && !objects) throw new Error('No vision models could load');
}

// ---------- helpers ----------
let gridCanvas = null, gctx = null;
function grid(bmp, long = 256) {
  const s = long / Math.max(bmp.width, bmp.height);
  const w = Math.max(8, Math.round(bmp.width * s)), h = Math.max(8, Math.round(bmp.height * s));
  if (!gridCanvas) { gridCanvas = new OffscreenCanvas(w, h); gctx = gridCanvas.getContext('2d', { willReadFrequently: true }); }
  if (gridCanvas.width !== w || gridCanvas.height !== h) { gridCanvas.width = w; gridCanvas.height = h; }
  gctx.drawImage(bmp, 0, 0, w, h);
  return { rgba: gctx.getImageData(0, 0, w, h).data, w, h };
}

const SKIP = new Set(['dining table', 'bed', 'couch', 'refrigerator', 'oven', 'sink', 'toilet', 'tv', 'chair', 'potted plant', 'bench']);
function detect(src, W, H, video, withObjects) {
  const t = nextTs();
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
  return { lms, objs, faces };
}

// Builds a scene (people, objects, gradient stats, horizon, saliency) in view
// units. vfp is the viewfinder rect in bitmap pixels.
function buildScene(det, g, W, H, vfp) {
  const A = vfp.w / vfp.h;
  const toView = (nx, ny) => [(nx * W - vfp.x) / vfp.h, (ny * H - vfp.y) / vfp.h];
  const toGrid = (vx, vy) => [((vx * vfp.h + vfp.x) / W) * g.w, ((vy * vfp.h + vfp.y) / H) * g.h];
  const fromGrid = (gx, gy) => toView(gx / g.w, gy / g.h);
  const people = det.lms.map(lm => personFromPose(lm, toView)).filter(Boolean);
  const objects = [];
  for (const o of det.objs) {
    const [x0, y0] = toView(o.box.x, o.box.y), [x1, y1] = toView(o.box.x + o.box.w, o.box.y + o.box.h);
    const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    if (o.label === 'person') { if (!people.some(p => iou(p.box, box) > 0.3)) people.push(personFromBox(box)); }
    else objects.push({ box, label: o.label, score: o.score });
  }
  const faces = (det.faces || []).map(f => {
    const [x0, y0] = toView(f.box.x, f.box.y), [x1, y1] = toView(f.box.x + f.box.w, f.box.y + f.box.h);
    const pt = q => q && (([x, y]) => ({ x, y }))(toView(q.x, q.y));
    return { box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, eyes: pt(f.eyes), nose: pt(f.nose) };
  });
  const st = imageStats(g.rgba, g.w, g.h, toGrid);
  let horizon = null, sal = null;
  if (st.horizon) horizon = { y: fromGrid(0, st.horizon.gy + 0.5)[1], angle: st.horizon.angle, strength: st.horizon.strength };
  if (st.sal) {
    const [x0, y0] = fromGrid(st.sal.gx - st.sal.gw / 2, st.sal.gy - st.sal.gh / 2), [x1, y1] = fromGrid(st.sal.gx + st.sal.gw / 2, st.sal.gy + st.sal.gh / 2);
    sal = { box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, anchor: { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, conc: st.sal.conc };
  }
  return { A, people, objects, faces, horizon, sal, grad: { mean: st.mean, boxMean: st.boxMean }, lum: { mean: st.lumMean, clip: st.clipMean }, stats: st, toGrid };
}

let prevTiny = null;
function motionOf(g) {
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
function exposureStats(g, vf, wantHist, wantZebra) {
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
let liftCanvas = null, liftCtx = null;
function meanLuma(g) {
  let s = 0;
  for (let i = 0; i < g.rgba.length; i += 16) s += 0.2126 * g.rgba[i] + 0.7152 * g.rgba[i + 1] + 0.0722 * g.rgba[i + 2];
  return s / (g.rgba.length / 16);
}
function lift(bmp, gain) {
  const W = bmp.width, H = bmp.height;
  if (!liftCanvas) { liftCanvas = new OffscreenCanvas(W, H); liftCtx = liftCanvas.getContext('2d', { willReadFrequently: true }); }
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

// ---------- handlers ----------
let frameNo = 0, lastObjs = [];
const H = {
  async init() { await ensureCore(); return { pose: !!pose, objects: !!objects }; },

  async frame({ bmp, vf, mode, prev, want }) {
    const W = bmp.width, Hh = bmp.height;
    const vfp = { x: vf.x * W, y: vf.y * Hh, w: vf.w * W, h: vf.h * Hh };
    let g = grid(bmp);
    const out = { motion: motionOf(g) };
    if (want.hist || want.zebra) Object.assign(out, exposureStats(g, vf, want.hist, want.zebra));
    out.luma = meanLuma(g);
    let src = bmp;
    if (out.luma < 70) {
      src = lift(bmp, Math.min(6, 110 / Math.max(out.luma, 6)));
      g = grid(liftCanvas);
    }
    const M = MODE[mode] || MODE.auto;
    const needDetect = (want.framing && M.framing !== false) || want.pose;
    if (needDetect && (pose || objects)) {
      for (const t of [pose, objects, faceDet]) if (t) await runMode(t, 'VIDEO').catch(() => {});
      frameNo++;
      // Object detection is heavier: every other frame, reusing the last result.
      const withObjects = frameNo % 2 === 0;
      const det = detect(src, W, Hh, true, withObjects);
      if (withObjects) lastObjs = det.objs; else det.objs = lastObjs;
      const scene = buildScene(det, g, W, Hh, vfp);
      out.people = scene.people.length; out.faces = scene.faces.length;
      out.horizon = scene.horizon && { y: scene.horizon.y, angle: scene.horizon.angle, strength: scene.horizon.strength };
      const main = scene.people.slice().sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h)[0];
      out.pts = main?.pts || null;
      if (want.framing && M.framing !== false) {
        const s = pickSubject(mode, scene);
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
        }
      }
    }
    bmp.close();
    return out;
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
  async bestshot({ bmps }) {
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
      if (face) {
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
