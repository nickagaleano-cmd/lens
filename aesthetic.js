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
  const w = ensure();
  if (!w) { bitmap.close(); return null; }
  return new Promise(resolve => {
    const id = ++seq;
    const timer = setTimeout(() => { if (pending.delete(id)) resolve(null); }, timeout);
    pending.set(id, s => { clearTimeout(timer); resolve(s); });
    w.postMessage({ id, bitmap, crops }, [bitmap]);
  });
}

export function stopAesthetic() { worker?.terminate(); worker = null; for (const p of pending.values()) p(null); pending.clear(); }
