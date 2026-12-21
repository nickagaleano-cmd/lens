// Night mode: grab several video frames, align them (coarse-to-fine block
// matching with sub-pixel refinement) and merge on the GPU with per-pixel
// weights that reject moving things. Averaging N frames cuts noise by ~√N.
import { makeCanvas, freeCanvas } from './util.js';

const N = 6;

function lumaOf(src, long) {
  const s = long / Math.max(src.width, src.height);
  const w = Math.max(8, Math.round(src.width * s)), h = Math.max(8, Math.round(src.height * s));
  const c = makeCanvas(w, h), g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(src, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data, L = new Float32Array(w * h);
  for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.3 * d[j] + 0.59 * d[j + 1] + 0.11 * d[j + 2];
  freeCanvas(c);
  return { L, w, h };
}
// SAD over the central 70% (stride 2) for shift (dx, dy) of b against a.
function sad(a, b, dx, dy) {
  const { w, h } = a, x0 = Math.floor(w * 0.15), x1 = Math.ceil(w * 0.85), y0 = Math.floor(h * 0.15), y1 = Math.ceil(h * 0.85);
  let s = 0, n = 0;
  for (let y = y0; y < y1; y += 2) {
    const yb = y + dy;
    if (yb < 0 || yb >= h) continue;
    for (let x = x0; x < x1; x += 2) {
      const xb = x + dx;
      if (xb < 0 || xb >= w) continue;
      s += Math.abs(a.L[y * w + x] - b.L[yb * w + xb]); n++;
    }
  }
  return n ? s / n : 1e9;
}
function search(a, b, cx, cy, r) {
  let best = [cx, cy], bs = Infinity;
  const costs = new Map();
  for (let dy = cy - r; dy <= cy + r; dy++) for (let dx = cx - r; dx <= cx + r; dx++) {
    const s = sad(a, b, dx, dy); costs.set(dx + ',' + dy, s);
    if (s < bs) { bs = s; best = [dx, dy]; }
  }
  // parabolic sub-pixel refinement around the minimum
  const sub = (m, c, p) => { const d = m - 2 * c + p; return d > 0 ? (0.5 * (m - p)) / d : 0; };
  const C = (x, y) => costs.get(x + ',' + y) ?? sad(a, b, x, y);
  const [bx, by] = best;
  return [bx + sub(C(bx - 1, by), bs, C(bx + 1, by)), by + sub(C(bx, by - 1), bs, C(bx, by + 1))];
}
// Offset of frame b relative to a, in full-res pixels of a.
function align(ref, src) {
  const a1 = lumaOf(ref, 160), b1 = lumaOf(src, 160);
  const [cx, cy] = search(a1, b1, 0, 0, 6);
  const a2 = lumaOf(ref, 640), b2 = lumaOf(src, 640), k = a2.w / a1.w;
  const [fx, fy] = search(a2, b2, Math.round(cx * k), Math.round(cy * k), 3);
  const s = ref.width / a2.w;
  return [fx * s, fy * s];
}

const VS = `attribute vec2 aPos; varying vec2 vUv;
void main(){ vUv = vec2((aPos.x + 1.0) * 0.5, (1.0 - aPos.y) * 0.5); gl_Position = vec4(aPos, 0.0, 1.0); }`;
const FS = `precision highp float; varying vec2 vUv;
uniform sampler2D t0, t1, t2, t3, t4, t5; uniform vec2 o1, o2, o3, o4, o5; uniform float uSig, uN;
vec3 acc(sampler2D t, vec2 o, vec3 r, inout float ws) {
  vec3 c = texture2D(t, vUv + o).rgb, d = c - r;
  float w = exp(-dot(d, d) / (2.0 * uSig * uSig));
  ws += w; return c * w;
}
void main() {
  vec3 r = texture2D(t0, vUv).rgb, s = r; float ws = 1.0;
  if (uN > 1.5) s += acc(t1, o1, r, ws);
  if (uN > 2.5) s += acc(t2, o2, r, ws);
  if (uN > 3.5) s += acc(t3, o3, r, ws);
  if (uN > 4.5) s += acc(t4, o4, r, ws);
  if (uN > 5.5) s += acc(t5, o5, r, ws);
  gl_FragColor = vec4(s / ws, 1.0);
}`;

function merge(frames, offsets) {
  const W = frames[0].width, H = frames[0].height;
  const canvas = makeCanvas(W, H);
  const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true, premultipliedAlpha: false, alpha: false });
  if (!gl) return null;
  const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
  gl.bindAttribLocation(p, 0, 'aPos'); gl.linkProgram(p); gl.useProgram(p);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  frames.forEach((f, i) => {
    gl.activeTexture(gl.TEXTURE0 + i);
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, f);
    gl.uniform1i(gl.getUniformLocation(p, 't' + i), i);
    if (i) gl.uniform2f(gl.getUniformLocation(p, 'o' + i), offsets[i][0] / W, offsets[i][1] / H);
  });
  gl.uniform1f(gl.getUniformLocation(p, 'uSig'), 0.07);
  gl.uniform1f(gl.getUniformLocation(p, 'uN'), frames.length);
  gl.viewport(0, 0, W, H);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  const out = makeCanvas(W, H);
  out.getContext('2d').drawImage(canvas, 0, 0);
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  freeCanvas(canvas);
  return out;
}

// cam: Camera; rect: capture rect in video px. Returns a merged canvas.
// maxSide is capped so N frames + textures stay within iPhone memory.
export async function captureNight(cam, rect, { maxSide = 2400, onProgress } = {}) {
  const frames = [];
  for (let i = 0; i < N; i++) {
    await cam.nextFrame();
    frames.push(cam.grab(rect, maxSide));
    onProgress?.((i + 1) / N);
  }
  const offsets = [[0, 0]];
  for (let i = 1; i < N; i++) offsets.push(align(frames[0], frames[i]));
  await new Promise(r => setTimeout(r, 0));
  const out = merge(frames, offsets) || frames[0];
  frames.forEach(f => f !== out && freeCanvas(f));
  return out;
}
