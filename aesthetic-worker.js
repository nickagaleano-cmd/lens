// Aesthetic scoring worker: NIMA (MobileNet, trained on the AVA photo-rating
// dataset) run with the TF.js TFLite runtime, all bundled locally. A classic
// worker so it can importScripts the runtime. Scores are 1–10 (mean of the
// model's 10-bin rating distribution). Any failure is reported, and the app
// falls back to rule-based scoring.
const LIB = './', MODELS = './';
importScripts(LIB + 'tf-core.min.js', LIB + 'tf-backend-cpu.min.js', LIB + 'tf-tflite.min.js');

const S = 224;
let modelP = null;
function load() {
  modelP ||= (async () => {
    await tf.setBackend('cpu');
    tflite.setWasmPath(LIB);
    return tflite.loadTFLiteModel(MODELS + 'nima_aesthetic_fp16.tflite', { numThreads: 1 });
  })();
  return modelP;
}

const canvas = new OffscreenCanvas(S, S);
const g = canvas.getContext('2d', { willReadFrequently: true });
const input = new Float32Array(S * S * 3);

// One crop (normalized {x,y,w,h}, or null for the whole image) → score 1–10.
// The model looks at a square. The middle square of the picture is used, never a
// squeezed copy: squashing made people thin and horizons steep before scoring.
function score(model, bmp, c) {
  const W = bmp.width, H = bmp.height;
  const r = c || { x: 0, y: 0, w: 1, h: 1 };
  const w = Math.max(1, r.w * W), h = Math.max(1, r.h * H), q = Math.min(w, h);
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, r.x * W + (w - q) / 2, r.y * H + (h - q) / 2, q, q, 0, 0, S, S);
  const px = g.getImageData(0, 0, S, S).data;
  for (let i = 0, j = 0; i < px.length; i += 4) {
    input[j++] = px[i] / 127.5 - 1; input[j++] = px[i + 1] / 127.5 - 1; input[j++] = px[i + 2] / 127.5 - 1;
  }
  const t = tf.tensor4d(input, [1, S, S, 3]);
  const y = model.predict(t);
  const dist = y.dataSync();
  t.dispose(); y.dispose();
  let s = 0, sum = 0;
  for (let i = 0; i < dist.length; i++) { s += (i + 1) * dist[i]; sum += dist[i]; }
  return s / (sum || 1);
}

onmessage = async ({ data }) => {
  const { id, bitmap, crops, bitmaps } = data; // one picture with crops, or a whole set of pictures
  try {
    const model = await load();
    if (data.warm) { g.fillRect(0, 0, S, S); score(model, canvas, null); }
    const scores = data.warm ? [] : bitmaps ? bitmaps.map(b => score(model, b, null)) : (crops?.length ? crops : [null]).map(c => score(model, bitmap, c));
    postMessage({ id, ok: true, scores });
  } catch (e) {
    postMessage({ id, ok: false, error: String(e?.message || e) });
  } finally {
    bitmap?.close?.();
    bitmaps?.forEach(b => b.close?.());
  }
};
