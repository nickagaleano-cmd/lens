// Main-thread client for the aesthetic worker. Lazy: nothing loads until a
// feature asks for a score. If the model can't load (old browser, no wasm
// SIMD, out of memory) every call resolves null and callers use their
// rule-based scores instead — the camera never waits on or breaks from this.
let worker = null, seq = 0, failed = false;
const pending = new Map();

export const aestheticReady = () => !failed;

function fail() {
  failed = true;
  for (const p of pending.values()) p(null);
  pending.clear();
  worker?.terminate();
  worker = null;
}

function ensure() {
  if (worker || failed) return worker;
  try {
    worker = new Worker(new URL('./aesthetic-worker.js', import.meta.url));
  } catch { fail(); return null; }
  worker.onmessage = ({ data }) => {
    const done = pending.get(data.id);
    if (!done) return;
    pending.delete(data.id);
    if (data.ok) done(data.scores); else fail();
  };
  worker.onerror = e => { e.preventDefault?.(); fail(); };
  return worker;
}

// Scores (1–10) for crops of one image, or null when the model isn't available.
// `source` is an ImageBitmap / canvas / image; crops are normalized {x,y,w,h}.
export async function aesthetic(source, crops = null, timeout = 30000) {
  if (failed) return null;
  let bitmap;
  try { bitmap = source instanceof ImageBitmap ? source : await createImageBitmap(source); } catch { return null; }
  if (!ensure()) { bitmap.close(); return null; }
  return send({ bitmap, crops }, [bitmap], timeout);
}

function send(msg, transfer, timeout) {
  const w = ensure();
  if (!w) return Promise.resolve(null);
  return new Promise(resolve => {
    const id = ++seq;
    const timer = setTimeout(() => { if (pending.delete(id)) resolve(null); }, timeout);
    pending.set(id, s => { clearTimeout(timer); resolve(s); });
    w.postMessage({ id, ...msg }, transfer);
  });
}
// Scores for several pictures in one go (one message), or null. Only small
// copies are sent: the model looks at 224 px.
export async function aestheticAll(sources, timeout = 15000 + 1500 * sources.length) {
  if (failed || !sources.length) return null;
  try {
    const bitmaps = await Promise.all(sources.map(async src => {
      const W = src.naturalWidth || src.width, H = src.naturalHeight || src.height, k = Math.min(1, 336 / Math.min(W, H));
      const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(W * k)); c.height = Math.max(1, Math.round(H * k));
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(src, 0, 0, c.width, c.height);
      const b = await createImageBitmap(c); c.width = c.height = 1; return b;
    }));
    return await send({ bitmaps }, bitmaps, timeout);
  } catch { return null; }
}
// Loads the model ahead of time (LANDSCAPE uses it to choose between the best frames).
export const warmAesthetic = () => (failed ? Promise.resolve(null) : send({ warm: true }, [], 30000));

export function stopAesthetic() { worker?.terminate(); worker = null; for (const p of pending.values()) p(null); pending.clear(); }
