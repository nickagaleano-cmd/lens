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
    worker = null;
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
    e => { failures++; worker?.terminate(); worker = null; setStatus('failed', e.message); initP = null; return false; });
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
  worker = null; initP = null;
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

export async function scoreBurst(srcs, rois = null) {
  if (!(await initVision())) return null;
  const bmps = await Promise.all(srcs.map(s => toBitmap(s, rois?.length ? 1024 : 512)));
  return call('bestshot', { bmps, rois }, bmps);
}

// Eyes open? For AUTO's people shots. → { faces, open } or null when the AI is off.
export async function checkEyes(src, rois = null) {
  if (visionStatus() !== 'ready') return null;
  const bmp = await toBitmap(src, rois?.length ? 1280 : 640);
  return call('eyes', { bmp, rois }, [bmp], 4000);
}

export async function segmentPerson(src) {
  if (!(await initVision())) return null;
  const bmp = await toBitmap(src, 512);
  return call('segment', { bmp }, [bmp]);
}

// Sticker cut-out: the object under (x, y) — 0–1 of the image — via the
// on-device interactive segmenter. Doesn't need the camera models.
export async function cutoutAt(src, x, y, long = 1024) {
  const bmp = await toBitmap(src, long);
  return call('cutout', { bmp, x, y }, [bmp], 90000);
}
