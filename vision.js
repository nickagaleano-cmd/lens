// Main-thread client for the vision worker. Everything is lazy: the worker
// (and its ~25 MB of models/wasm) only spins up when a feature needs it.
let worker = null, seq = 0, status = 'idle';
const pending = new Map(), listeners = new Set();

export const visionStatus = () => status;
export const onVisionStatus = fn => { listeners.add(fn); return () => listeners.delete(fn); };
const setStatus = s => { status = s; listeners.forEach(f => f(s)); };

function ensure() {
  if (worker) return worker;
  try {
    worker = new Worker(new URL('./vision-worker.js', import.meta.url), { type: 'module' });
  } catch {
    setStatus('failed');
    throw new Error('Web Workers unavailable');
  }
  worker.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    data.ok ? p.resolve(data.result) : p.reject(new Error(data.error));
  };
  worker.onerror = e => {
    e.preventDefault?.();
    setStatus('failed');
    for (const p of pending.values()) p.reject(new Error('Vision worker crashed'));
    pending.clear();
    worker = null;
  };
  return worker;
}

export function call(type, data = {}, transfer = []) {
  return new Promise((resolve, reject) => {
    let w;
    try { w = ensure(); } catch (e) { reject(e); return; }
    const id = ++seq;
    pending.set(id, { resolve, reject });
    w.postMessage({ id, type, ...data }, transfer);
  });
}

let initP = null;
export function initVision() {
  if (initP) return initP;
  setStatus('loading');
  initP = call('init').then(() => { setStatus('ready'); return true; }, () => { setStatus('failed'); initP = null; return false; });
  return initP;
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

export async function scoreBurst(srcs) {
  if (!(await initVision())) return null;
  const bmps = await Promise.all(srcs.map(s => toBitmap(s, 512)));
  return call('bestshot', { bmps }, bmps);
}

export async function segmentPerson(src) {
  if (!(await initVision())) return null;
  const bmp = await toBitmap(src, 512);
  return call('segment', { bmp }, [bmp]);
}
