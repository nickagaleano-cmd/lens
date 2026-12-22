// Main-thread client for the vision worker. Everything is lazy: the worker
// (and its ~25 MB of models/wasm) only spins up when a feature needs it.
import { dlog, dset } from './diag.js';
let worker = null, seq = 0, status = 'idle';
const pending = new Map(), listeners = new Set();

export const visionStatus = () => status;
export const onVisionStatus = fn => { listeners.add(fn); return () => listeners.delete(fn); };
const setStatus = (s, why) => { status = s; dset('ai', why ? `${s} (${why})` : s); dlog('ai', `status ${s}`, why); listeners.forEach(f => f(s)); };

function ensure() {
  if (worker) return worker;
  try {
    worker = new Worker(new URL('./vision-worker.js', import.meta.url), { type: 'module' });
  } catch (e) {
    setStatus('failed', 'worker could not start: ' + e.message);
    throw new Error('Web Workers unavailable');
  }
  worker.onmessage = ({ data }) => {
    if (data.log) { dlog('ai', data.log); if (data.models) dset('aiModels', data.models); return; }
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    data.ok ? p.resolve(data.result) : p.reject(new Error(data.error));
  };
  worker.onerror = e => {
    e.preventDefault?.();
    setStatus('failed', 'worker crashed: ' + (e.message || 'no message'));
    for (const p of pending.values()) p.reject(new Error('Vision worker crashed'));
    pending.clear();
    worker = null; initP = null; faceWarm = null;
  };
  return worker;
}

// Every call has a deadline: iOS can kill a worker (memory) or stall its GPU
// without any error event, and a promise that never settles froze the camera.
const LIMIT = { init: 60000, frame: 5000 };
export function call(type, data = {}, transfer = [], timeout = LIMIT[type] || 30000) {
  return new Promise((resolve, reject) => {
    let w;
    try { w = ensure(); } catch (e) { reject(e); return; }
    const id = ++seq;
    const timer = setTimeout(() => {
      if (!pending.delete(id)) return;
      dlog('ai', `${type} timed out after ${timeout / 1000} s`);
      reject(new Error(`${type} timed out`));
    }, timeout);
    pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
    w.postMessage({ id, type, ...data }, transfer);
  });
}

// Loading is retried once (e.g. after the app was backgrounded); after a
// second failure the camera stays in basic mode until the next launch.
let initP = null, failures = 0;
export function initVision() {
  if (initP) return initP;
  if (failures >= 2) return Promise.resolve(false);
  setStatus('loading');
  const t0 = performance.now();
  initP = call('init').then(r => { setStatus('ready', `${Math.round(performance.now() - t0)} ms`); dlog('ai', 'models', r); return true; },
    e => { failures++; worker?.terminate(); worker = null; faceWarm = null; setStatus('failed', e.message); initP = null; return false; });
  return initP;
}
// Frames keep failing although the models loaded: give up on the AI for now.
export function visionBroken(why) {
  failures++;
  stopVision();
  setStatus('failed', why);
}

// Frees the worker (models + GPU contexts) — used under memory pressure.
export function stopVision() {
  worker?.terminate();
  worker = null; initP = null; faceWarm = null;
  for (const p of pending.values()) p.reject(new Error('stopped'));
  pending.clear();
  if (status !== 'failed') setStatus('idle');
}

// Drawable → transferable ImageBitmap no larger than `long` px.
export async function toBitmap(src, long = 640) {
  const w0 = src.naturalWidth || src.videoWidth || src.width, h0 = src.naturalHeight || src.videoHeight || src.height;
  const s = Math.min(1, long / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w0 * s)); c.height = Math.max(1, Math.round(h0 * s));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  const bmp = await createImageBitmap(c);
  c.width = c.height = 1;
  return bmp;
}

// Suggested crop for a still. cropA = pixel aspect of the crop wanted.
export async function analyzeStill(src, { mode = 'auto', cropA = null, current = null } = {}) {
  if (!(await initVision())) return null;
  const bmp = await toBitmap(src, 640);
  return call('still', { bmp, mode, cropA, current }, [bmp]);
}

// Top 3 framings of a still across aspect ratios: [{ crop, score, label }].
export async function findFrames(src, aspects) {
  if (!(await initVision())) return null;
  const bmp = await toBitmap(src, 640);
  return call('find', { bmp, aspects }, [bmp]);
}

// Auto Edit styles: faces, eyes, subject, horizon and best crops of a still.
export async function analyzeStyle(src) {
  if (!(await initVision())) return null;
  const bmp = await toBitmap(src, 640);
  return call('style', { bmp }, [bmp]);
}

export async function scoreBurst(srcs, rois = null) {
  if (!(await initVision())) return null;
  const bmps = await Promise.all(srcs.map(s => toBitmap(s, rois?.length ? 1024 : 512)));
  return call('bestshot', { bmps, rois }, bmps);
}

// Loads the eyes/smile model ahead of time, so the first auto shot gets a real check.
let faceWarm = null;
export const warmFace = () => (faceWarm ||= call('warmFace', {}, [], 30000).then(r => { if (!r?.ok) faceWarm = null; return !!r?.ok; }, () => { faceWarm = null; return false; }));

// AUTO's burst, step 1: subject sharpness of every frame (small copies only).
export async function burstSharpness(frames, box = null, timeout = 2500) {
  const bmps = await Promise.all(frames.map(f => toBitmap(f, 384)));
  return call('burstfast', { bmps, box }, bmps, timeout);
}
// Cuts the head areas (0–1 of the picture) out of a frame as 256 px pictures.
export async function faceCrops(frame, rois) {
  const W = frame.width, H = frame.height, out = [];
  for (const q of rois.slice(0, 6)) {
    const x = Math.max(0, q.x * W), y = Math.max(0, q.y * H), x1 = Math.min(W, (q.x + q.w) * W), y1 = Math.min(H, (q.y + q.h) * H);
    if (x1 - x < 12 || y1 - y < 12) continue;
    const s = 256 / Math.max(q.w * W, q.h * H), c = document.createElement('canvas');
    c.width = c.height = 256;
    c.getContext('2d').drawImage(frame, x, y, x1 - x, y1 - y, (x - q.x * W) * s, (y - q.y * H) * s, (x1 - x) * s, (y1 - y) * s);
    out.push(await createImageBitmap(c));
    c.width = c.height = 1;
  }
  return out;
}
// Step 2: eyes and smiles, on the face pictures of a few frames. sets: one array of crops per frame.
export const checkFaces = (sets, timeout = 3000) => call('faces', { sets }, sets.flat(), timeout);

// Eyes open? For AUTO's people shots. → { faces, open } or null when the AI is off.
export async function checkEyes(src, rois = null) {
  if (visionStatus() !== 'ready') return null;
  const bmp = await toBitmap(src, rois?.length ? 1280 : 640);
  return call('eyes', { bmp, rois }, [bmp], 4000);
}

// The model is made for people close to the camera. Pass the detected people
// ([{box}] in 0–1) and it looks at just that part, so small or distant people
// and groups get a proper mask too.
export async function segmentPerson(src, people = null) {
  if (!(await initVision())) return null;
  if (people?.length) {
    const W = src.naturalWidth || src.width, H = src.naturalHeight || src.height;
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
    for (const { box: b } of people) { x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); }
    const m = 0.15 * Math.max((x1 - x0) * W, (y1 - y0) * H);
    x0 = Math.max(0, x0 * W - m); y0 = Math.max(0, y0 * H - m); x1 = Math.min(W, x1 * W + m); y1 = Math.min(H, y1 * H + m);
    const cw = x1 - x0, ch = y1 - y0;
    if (cw > 8 && ch > 8 && cw * ch < 0.7 * W * H) {
      const mk = (w, h) => Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) });
      const s = Math.min(1, 512 / Math.max(cw, ch)), part = mk(cw * s, ch * s);
      part.getContext('2d').drawImage(src, x0, y0, cw, ch, 0, 0, part.width, part.height);
      const bmp = await createImageBitmap(part);
      const r = await call('segment', { bmp }, [bmp]);
      if (!r) return null;
      // put the partial mask back in its place in a full-picture mask
      const pm = mk(r.w, r.h), pg = pm.getContext('2d'), id = pg.createImageData(r.w, r.h);
      for (let i = 0; i < r.data.length; i++) { id.data[i * 4] = r.data[i]; id.data[i * 4 + 3] = 255; }
      pg.putImageData(id, 0, 0);
      const k = Math.min(1, 1024 / Math.max(W, H)), full = mk(W * k, H * k), fg = full.getContext('2d', { willReadFrequently: true });
      fg.fillStyle = '#000'; fg.fillRect(0, 0, full.width, full.height);
      fg.imageSmoothingQuality = 'high';
      fg.drawImage(pm, x0 * k, y0 * k, cw * k, ch * k);
      const px = fg.getImageData(0, 0, full.width, full.height).data, data = new Uint8Array(full.width * full.height);
      let on = 0;
      for (let i = 0; i < data.length; i++) { data[i] = px[i * 4]; on += data[i] > 127; }
      const out = { w: full.width, h: full.height, data, coverage: on / data.length, partCoverage: r.coverage };
      part.width = pm.width = full.width = 1;
      return out;
    }
  }
  const bmp = await toBitmap(src, 512);
  return call('segment', { bmp }, [bmp]);
}

// Sticker cut-out: the object under (x, y) — 0–1 of the image — via the
// on-device interactive segmenter. Doesn't need the camera models.
export async function cutoutAt(src, x, y, long = 1024) {
  const bmp = await toBitmap(src, long);
  return call('cutout', { bmp, x, y }, [bmp], 90000);
}
