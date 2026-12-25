// WebGL edit pipeline. Pre-pass (once per image): two blurred copies of the
// source (local mean for clarity/dehaze/portrait blur). Main pass, per pixel,
// in a fixed order: crop → light → color → grading → detail → effects → filter
// (local masks feed their own adjustments into light/color/detail). Every tool
// adds to the others; none replaces another. Identical shader for screen
// preview and full-res export.
import { makeCanvas, clamp } from './util.js';
import { dlog, dset } from './diag.js';

const IDENT = [[0, 0], [1, 1]];
export const HSL_COLORS = [
  { id: 'red', name: 'Red', css: '#ff4d4d' }, { id: 'orange', name: 'Orange', css: '#ff9a3d' },
  { id: 'yellow', name: 'Yellow', css: '#ffe14d' }, { id: 'green', name: 'Green', css: '#4ddb6a' },
  { id: 'aqua', name: 'Aqua', css: '#4de0e0' }, { id: 'blue', name: 'Blue', css: '#4d7dff' },
  { id: 'purple', name: 'Purple', css: '#a45dff' }, { id: 'magenta', name: 'Magenta', css: '#ff4dc4' },
];
export const MASK_ADJ = ['exposure', 'contrast', 'saturation', 'warmth', 'clarity', 'tint', 'highlights', 'shadows', 'dehaze', 'texture', 'glow'];

export const DEFAULT_EDITS = Object.freeze({
  v: 2, preset: null, strength: 80,
  exposure: 0, brightness: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, warmth: 0, tint: 0,
  saturation: 0, vibrance: 0, sharpness: 0, grain: 0, vignette: 0, fade: 0,
  clarity: 0, texture: 0, dehaze: 0, glow: 0, nr: 0,
  curves: { m: IDENT, r: IDENT, g: IDENT, b: IDENT },
  hsl: HSL_COLORS.map(() => [0, 0, 0]),
  // colour grading: shadow / midtone / highlight wheels (hue°, strength), balance, blending
  split: { sh: 215, shs: 0, mh: 30, mhs: 0, hi: 40, his: 0, gh: 30, ghs: 0, bal: 0, blend: 50 },
  bokeh: 0, bgExp: 0,
  gmap: { a: 0, c: ['#1b1464', '#8e3fd0', '#ffd84a'] }, // gradient map: strength; shadow, middle and highlight colour
  halation: 0, dither: 0,
  // motion streaks: the object under mask `mask` is smeared one way; masks in `minus` stay clean
  streak: { a: 0, len: 75, ang: 0, ends: 60, vary: 70, mask: null, minus: [] },
  masks: [], // a mask can list other masks in `minus`: its effect stays off wherever they cover
  geo: { rot: 0, flip: false, straighten: 0, crop: { x: 0, y: 0, w: 1, h: 1 } },
  border: 'none', // legacy (before frames); migrated to frame.id
  // creative tools (creative.js): frame, effects, Instagram size, sticker/text/drawing layers
  frame: { id: 'none', size: 100, color: null, radius: null, shadow: null, stroke: null, strokeColor: null, hairline: null },
  fx: { leak: 0, dust: 0, burn: 0, glow: 0, duo: 0, glitch: 0, halftone: 0, motion: 0, duoPair: 0, motionDir: 0 },
  size: { id: 'orig', fit: 'fill', bg: 'blur', color: '#ffffff', n: 3, ar: '4:5', px: 0.5, py: 0.5 },
  layers: [],
  autoStyle: null, // Auto Edit style: { id, strength, recipe, applied amounts } (styles.js)
});
const LEGACY_BORDER = { white: 'white', black: 'black', polaroid: 'polaroid', film: 'film35', specs: 'specs' };
// Frames retired when the frame set was redesigned → closest current frame (and border size).
const RETIRED_FRAMES = { thick: ['white', 200], instant: ['polaroid'], negative: ['film35'], contact: ['film35'], magazine: ['date'], gradient: ['white'], kraft: ['paper'], neon: ['black'] };
export const freshEdits = () => structuredClone(DEFAULT_EDITS);
// Upgrades older edit objects (v1 had no curves/HSL/masks) without losing anything.
export function normalizeEdits(e) {
  const d = freshEdits();
  if (!e) return d;
  for (const k of Object.keys(d)) {
    if (e[k] === undefined || k === 'v') continue;
    if (k === 'geo') d.geo = { ...d.geo, ...e.geo, crop: { ...d.geo.crop, ...e.geo?.crop } };
    else if (k === 'curves' || k === 'split' || k === 'frame' || k === 'fx' || k === 'size' || k === 'streak' || k === 'gmap') d[k] = { ...d[k], ...structuredClone(e[k]) };
    else d[k] = structuredClone(e[k]);
  }
  if (d.border !== 'none') { if (d.frame.id === 'none' && LEGACY_BORDER[d.border]) d.frame.id = LEGACY_BORDER[d.border]; d.border = 'none'; }
  const old = RETIRED_FRAMES[d.frame.id];
  if (old) d.frame = { ...d.frame, id: old[0], size: old[1] ?? d.frame.size, color: old[0] === 'white' || old[0] === 'black' ? null : d.frame.color };
  return d;
}
// Keys that make up a "look" (copy/paste, custom presets). Geometry, masks and
// portrait blur are specific to one photo.
export const LOOK_KEYS = Object.keys(DEFAULT_EDITS).filter(k => !['v', 'geo', 'masks', 'streak', 'bokeh', 'bgExp', 'border', 'frame', 'fx', 'size', 'layers', 'autoStyle'].includes(k));
export const isNeutral = e => JSON.stringify(normalizeEdits(e)) === JSON.stringify(DEFAULT_EDITS);

// ---------- shaders ----------
const VS_OUT = `attribute vec2 aPos; varying vec2 vUv;
void main(){ vUv = vec2((aPos.x + 1.0) * 0.5, (1.0 - aPos.y) * 0.5); gl_Position = vec4(aPos, 0.0, 1.0); }`;
// Offscreen passes keep row 0 = image top so their textures share source uvs.
const VS_FBO = `attribute vec2 aPos; varying vec2 vUv;
void main(){ vUv = (aPos + 1.0) * 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

const FS_DOWN = `precision highp float; varying vec2 vUv;
uniform sampler2D uSrc; uniform vec2 uStep; uniform float uDark;
void main() {
  vec4 acc = vec4(0.0); float a = 0.0;
  for (int i = 0; i < 4; i++) for (int j = 0; j < 4; j++) {
    vec4 s = texture2D(uSrc, vUv + (vec2(float(i), float(j)) - 1.5) * uStep);
    acc += s; a += uDark > 0.5 ? min(s.r, min(s.g, s.b)) : s.a;
  }
  gl_FragColor = vec4(acc.rgb / 16.0, a / 16.0);
}`;
const FS_BLUR = `precision highp float; varying vec2 vUv;
uniform sampler2D uSrc; uniform vec2 uDir;
void main() {
  vec4 c = texture2D(uSrc, vUv) * 0.2270270;
  c += (texture2D(uSrc, vUv + uDir) + texture2D(uSrc, vUv - uDir)) * 0.1945946;
  c += (texture2D(uSrc, vUv + 2.0 * uDir) + texture2D(uSrc, vUv - 2.0 * uDir)) * 0.1216216;
  c += (texture2D(uSrc, vUv + 3.0 * uDir) + texture2D(uSrc, vUv - 3.0 * uDir)) * 0.0540541;
  c += (texture2D(uSrc, vUv + 4.0 * uDir) + texture2D(uSrc, vUv - 4.0 * uDir)) * 0.0162162;
  gl_FragColor = c;
}`;

// Only what is bright, for the glow: tapped finely (LOD bias) so small lamps survive.
const FS_BRIGHT = `precision highp float; varying vec2 vUv;
uniform sampler2D uSrc; uniform vec2 uStep; uniform float uBias;
void main() {
  vec3 acc = vec3(0.0);
  for (int i = 0; i < 4; i++) for (int j = 0; j < 4; j++) {
    vec3 s = texture2D(uSrc, vUv + (vec2(float(i), float(j)) - 1.5) * uStep, uBias).rgb;
    float m = max(s.r, max(s.g, s.b)) * 0.6 + dot(s, vec3(0.2126, 0.7152, 0.0722)) * 0.4;
    float k = smoothstep(0.5, 0.95, m);
    acc += s * k * k;
  }
  gl_FragColor = vec4(acc / 16.0, 1.0);
}`;

// Motion streaks, on a layer of their own (premultiplied): each fine row looks back along the
// direction for the object, takes its colour from the edge it meets first, and fades with the
// distance. Every row has its own length; the far ends are brighter.
const FS_STREAK = `precision highp float; varying vec2 vUv;
uniform sampler2D uSrc, uBrush; uniform vec4 uSel, uMinus; uniform vec2 uDir;
uniform float uAspect, uLen, uVary, uEnds, uAmt, uSeed, uInv;
float rnd(float n) { return fract(sin(n * 12.9898 + uSeed) * 43758.5453); }
float cover(vec2 q) { vec4 b = texture2D(uBrush, q) * uSel; float m = b.x + b.y + b.z + b.w; return smoothstep(0.35, 0.65, uInv > 0.5 ? 1.0 - m : m); }
float row(float v) { float i = floor(v), f = fract(v); return mix(rnd(i), rnd(i + 1.0), f * f * (3.0 - 2.0 * f)); }
float at(vec2 q) { vec2 u = vec2(q.x / uAspect, q.y); return cover(u) * step(0.0, u.x) * step(u.x, 1.0) * step(0.0, u.y) * step(u.y, 1.0); }
void main() {
  vec2 p = vec2(vUv.x * uAspect, vUv.y);
  float v = dot(p, vec2(-uDir.y, uDir.x));
  float r1 = row(v * 70.0), r2 = row(v * 180.0 + 31.0), r3 = row(v * 330.0 + 77.0);
  float L = uLen * mix(1.0, clamp((r1 * 0.4 + r2 * 0.4 + r3 * 0.2) * 1.9 - 0.4, 0.08, 1.0), uVary);
  float hit = -1.0;
  if (at(p) > 0.5) hit = 0.0;
  else for (int i = 1; i < 72; i++) if (at(p - uDir * (float(i) / 71.0) * L) > 0.5) { hit = float(i) / 71.0; break; }
  if (hit < 0.0) { gl_FragColor = vec4(0.0); return; }
  if (hit > 0.0) { // the exact edge, or the streaks get a dotted pattern
    float lo = hit - 1.0 / 71.0, hi = hit;
    for (int i = 0; i < 6; i++) { float mid = (lo + hi) * 0.5; if (at(p - uDir * mid * L) > 0.5) hi = mid; else lo = mid; }
    hit = hi;
  }
  // its colour: the first stretch of the object behind that edge
  vec3 col = vec3(0.0); float ws = 0.0;
  for (int i = 0; i < 10; i++) {
    float f = (float(i) + 0.5) / 10.0; vec2 q = p - uDir * (hit * L + f * 0.09);
    float w = at(q) * (1.0 - 0.8 * f) + 0.0001;
    col += texture2D(uSrc, vec2(q.x / uAspect, q.y)).rgb * w; ws += w;
  }
  col /= ws;
  float a = (1.0 - 0.62 * hit) * (1.0 - smoothstep(0.93, 1.0, hit)) * mix(0.5, 1.0, smoothstep(0.0, 0.05, hit)) * (0.8 + 0.2 * r2);
  col *= 0.88 + 0.24 * r3;
  float e = uEnds * smoothstep(0.5, 0.94, hit) * (0.35 + 0.65 * r1);
  col = col * (1.0 + 0.9 * e) + vec3(0.22, 0.2, 0.17) * e;
  a = mix(a, min(1.0, a * 1.6), e);
  vec4 off = texture2D(uBrush, vUv) * uMinus;
  a *= uAmt * (1.0 - smoothstep(0.3, 0.7, max(max(off.x, off.y), max(off.z, off.w))));
  gl_FragColor = vec4(clamp(col, 0.0, 1.0) * a, a);
}`;
const FS_OVER = `precision highp float; varying vec2 vUv; uniform sampler2D uSrc, uStreak;
void main() { vec4 s = texture2D(uStreak, vUv); gl_FragColor = vec4(texture2D(uSrc, vUv).rgb * (1.0 - s.a) + s.rgb, 1.0); }`;

const FS_MAIN = `precision highp float;
varying vec2 vUv;
uniform sampler2D uImg, uLut, uCurve, uBlurA, uBlurB, uSeg, uBrush, uGlowA, uGlowB, uStreak;
uniform mat3 uM;
uniform vec2 uTap, uOut;
uniform float uAspect, uSeed;
uniform float uExp, uCon, uHi, uSh, uTemp, uTint, uSat, uVib, uSharp, uGrain, uVig, uFade, uLutAmt;
uniform float uClarity, uDehaze, uNR, uCurveOn, uHslOn, uBokeh, uBgExp, uSegOn, uShowMask;
uniform float uBri, uWhi, uBlk, uTex, uTexOn, uGlow, uGlowOn, uSplitBlend, uStreakOn, uGmap, uHala, uDither;
uniform vec3 uGmapC[3];
uniform vec4 uMaskSub[4];
uniform vec3 uSplitMid, uSplitGlobal;
uniform vec3 uHsl[8];
uniform vec3 uSplitSh, uSplitHi;
uniform float uSplitBal;
uniform float uMaskType[4];
uniform vec4 uMaskA[4], uMaskB[4], uMaskAdj[4], uMaskAdj2[4], uMaskAdj3[4];

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 lut(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  float b = c.b * 63.0, b0 = floor(b), b1 = min(b0 + 1.0, 63.0);
  vec2 rg = (c.rg * 63.0 + 0.5) / 512.0;
  vec2 t0 = vec2(mod(b0, 8.0), floor(b0 / 8.0)) / 8.0;
  vec2 t1 = vec2(mod(b1, 8.0), floor(b1 / 8.0)) / 8.0;
  return mix(texture2D(uLut, t0 + rg).rgb, texture2D(uLut, t1 + rg).rgb, b - b0);
}
float bayer2(vec2 a) { a = floor(a); return fract(a.x / 2.0 + a.y * a.y * 0.75); }
float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
vec3 rgb2hsl(vec3 c) {
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b)), l = (mx + mn) * 0.5, d = mx - mn, h = 0.0, s = 0.0;
  if (d > 1e-5) {
    s = l > 0.5 ? d / (2.0 - mx - mn) : d / (mx + mn);
    if (mx == c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
    else if (mx == c.g) h = (c.b - c.r) / d + 2.0;
    else h = (c.r - c.g) / d + 4.0;
    h /= 6.0;
  }
  return vec3(h, s, l);
}
float hue2rgb(float p, float q, float t) {
  t = fract(t);
  if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
  return p;
}
vec3 hsl2rgb(vec3 h) {
  if (h.y <= 0.0) return vec3(h.z);
  float q = h.z < 0.5 ? h.z * (1.0 + h.y) : h.z + h.y - h.z * h.y, p = 2.0 * h.z - q;
  return vec3(hue2rgb(p, q, h.x + 1.0 / 3.0), hue2rgb(p, q, h.x), hue2rgb(p, q, h.x - 1.0 / 3.0));
}

void main() {
  vec2 uv = (uM * vec3(vUv, 1.0)).xy;   // 0 · CROP / rotate / straighten / flip (one uv matrix)
  vec3 raw = texture2D(uImg, uv).rgb;
  float smear = 0.0;
  if (uStreakOn > 0.5) { vec4 s = texture2D(uStreak, uv); raw = raw * (1.0 - s.a) + s.rgb; smear = s.a; }
  vec3 c = raw;
  vec4 bA = texture2D(uBlurA, uv), bB = texture2D(uBlurB, uv);
  // Portrait background blur replaces source pixels, so it comes first.
  float subj = 1.0;
  if (uSegOn > 0.5) {
    float m = smoothstep(0.3, 0.7, texture2D(uSeg, uv).r);
    vec3 bg = uBokeh < 0.5 ? mix(c, bA.rgb, uBokeh * 2.0) : mix(bA.rgb, bB.rgb, uBokeh * 2.0 - 1.0);
    c = mix(bg * exp2(uBgExp), c, m);
    subj = m;
  }
  // Detail signals are measured on the source here and applied in the DETAIL
  // stage below, so every tool keeps its place in the order.
  float detail = (luma(raw) - luma(bA.rgb)) * subj;
  vec3 dNR = vec3(0.0), dSmooth = vec3(0.0);
  float dSharp = 0.0, dTex = 0.0;
  if (uNR > 0.0) {
    float sg = 0.015 + uNR * 0.09; vec3 sum = raw; float ws = 1.0;
    for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) {
      if (i == 0 && j == 0) continue;
      vec3 s = texture2D(uImg, uv + vec2(float(i), float(j)) * uTap).rgb, d = s - raw;
      float w = exp(-dot(d, d) / (2.0 * sg * sg));
      sum += s * w; ws += w;
    }
    dNR = sum / ws - raw;
  }
  if (uSharp > 0.0) {
    vec3 n = texture2D(uImg, uv + vec2(uTap.x, 0.0)).rgb + texture2D(uImg, uv - vec2(uTap.x, 0.0)).rgb
           + texture2D(uImg, uv + vec2(0.0, uTap.y)).rgb + texture2D(uImg, uv - vec2(0.0, uTap.y)).rgb;
    dSharp = luma(raw) - luma(n * 0.25);
  }
  if (uTexOn > 0.5) {
    vec2 t2 = uTap * 2.0;
    vec3 n2 = (texture2D(uImg, uv + vec2(t2.x, 0.0)).rgb + texture2D(uImg, uv - vec2(t2.x, 0.0)).rgb
             + texture2D(uImg, uv + vec2(0.0, t2.y)).rgb + texture2D(uImg, uv - vec2(0.0, t2.y)).rgb) * 0.25;
    dTex = luma(raw) - luma(n2); dSmooth = n2 - raw;
  }
  // streaks have no fine detail to sharpen or clean up
  if (smear > 0.0) { float k = 1.0 - smear; detail *= k; dNR *= k; dSmooth *= k; dSharp *= k; dTex *= k; }
  // local masks → weights (linear, radial, brush/AI bitmap)
  vec4 brush = texture2D(uBrush, uv), mw = vec4(0.0);
  for (int i = 0; i < 4; i++) {
    float t = uMaskType[i], w = 0.0;
    vec4 a = uMaskA[i], b = uMaskB[i];
    if (t > 0.5 && t < 1.5) w = dot(brush, vec4(equal(vec4(float(i)), vec4(0.0, 1.0, 2.0, 3.0))));
    else if (t > 1.5 && t < 2.5) {
      vec2 d = vec2((uv.x - a.x) * uAspect, uv.y - a.y);
      float cs = cos(b.x), sn = sin(b.x);
      d = vec2(cs * d.x + sn * d.y, -sn * d.x + cs * d.y);
      w = 1.0 - smoothstep(1.0 - b.y, 1.0, length(d / max(a.zw, vec2(1e-4))));
    } else if (t > 2.5) {
      vec2 p = vec2(uv.x * uAspect, uv.y), p0 = vec2(a.x * uAspect, a.y), p1 = vec2(a.z * uAspect, a.w), ab = p1 - p0;
      w = 1.0 - smoothstep(0.0, 1.0, dot(p - p0, ab) / max(dot(ab, ab), 1e-6));
    }
    if (t > 0.5 && b.z > 0.5) w = 1.0 - w;
    if (i == 0) mw.x = w; else if (i == 1) mw.y = w; else if (i == 2) mw.z = w; else mw.w = w;
  }
  // subtract: a mask lets go wherever the masks it lists cover
  vec4 m0 = mw;
  mw.x *= 1.0 - clamp(dot(uMaskSub[0], m0), 0.0, 1.0); mw.y *= 1.0 - clamp(dot(uMaskSub[1], m0), 0.0, 1.0);
  mw.z *= 1.0 - clamp(dot(uMaskSub[2], m0), 0.0, 1.0); mw.w *= 1.0 - clamp(dot(uMaskSub[3], m0), 0.0, 1.0);
  vec4 la = uMaskAdj[0] * mw.x + uMaskAdj[1] * mw.y + uMaskAdj[2] * mw.z + uMaskAdj[3] * mw.w;
  vec4 lb = uMaskAdj2[0] * mw.x + uMaskAdj2[1] * mw.y + uMaskAdj2[2] * mw.z + uMaskAdj2[3] * mw.w;
  vec4 lc = uMaskAdj3[0] * mw.x + uMaskAdj3[1] * mw.y + uMaskAdj3[2] * mw.z + uMaskAdj3[3] * mw.w;
  // lc = dehaze, texture, glow
  // la = exposure(stops), contrast, saturation, warmth; lb = clarity, tint, highlights, shadows

  // 1 · LIGHT: exposure, highlights/shadows, contrast, whites/blacks, brightness, curves
  c = pow(pow(max(c, 0.0), vec3(2.2)) * exp2(uExp + la.x), vec3(1.0 / 2.2));
  float y = luma(c);
  c += (uSh + lb.w) * 0.22 * (1.0 - smoothstep(0.0, 0.55, y)) + (uHi + lb.z) * 0.22 * smoothstep(0.45, 1.0, y);
  c = clamp((c - 0.5) * (1.0 + (uCon + la.y) * 0.55) + 0.5, 0.0, 1.0);
  if (uBlk != 0.0 || uWhi != 0.0) {
    float bp = -uBlk * 0.12, wp = 1.0 - uWhi * 0.12;
    c = clamp((c - bp) / max(wp - bp, 0.25), 0.0, 1.0);
  }
  if (uBri != 0.0) c = pow(c, vec3(exp2(-uBri * 0.75)));
  if (uCurveOn > 0.5) {
    vec3 q = c * 0.99609375 + 0.001953125;
    c = vec3(texture2D(uCurve, vec2(q.r, 0.5)).r, texture2D(uCurve, vec2(q.g, 0.5)).g, texture2D(uCurve, vec2(q.b, 0.5)).b);
  }

  // 2 · COLOR: temperature/tint (in linear light), HSL mixer, saturation, vibrance
  float temp = uTemp + la.w, tint = uTint + lb.y;
  if (temp != 0.0 || tint != 0.0)
    c = pow(pow(max(c, 0.0), vec3(2.2)) * vec3(1.0 + temp * 0.18, 1.0 - tint * 0.12, 1.0 - temp * 0.18), vec3(1.0 / 2.2));
  c = clamp(c, 0.0, 1.0);
  if (uHslOn > 0.5) {
    vec3 hsl = rgb2hsl(c), adj = vec3(0.0);
    float h = hsl.x * 360.0;
    for (int i = 0; i < 8; i++) {
      float fi = float(i);
      float ctr = fi < 3.0 ? fi * 30.0 : (fi < 6.0 ? (fi - 1.0) * 60.0 : 240.0 + (fi - 5.0) * 30.0);
      float width = (fi >= 3.0 && fi <= 5.0) ? 60.0 : 35.0;
      adj += uHsl[i] * clamp(1.0 - abs(mod(h - ctr + 180.0, 360.0) - 180.0) / width, 0.0, 1.0);
    }
    adj *= smoothstep(0.02, 0.18, hsl.y);
    float s0 = hsl.y;
    hsl.x = fract(hsl.x + adj.x * 30.0 / 360.0);
    hsl.y = clamp(hsl.y * (1.0 + adj.y), 0.0, 1.0);
    hsl.z = clamp(hsl.z + adj.z * 0.2 * s0, 0.0, 1.0);
    c = hsl2rgb(hsl);
  }
  y = luma(c);
  c = mix(vec3(y), c, 1.0 + uSat + la.z);
  float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
  c = clamp(mix(vec3(y), c, 1.0 + uVib * (1.0 - sat)), 0.0, 1.0);

  // 3 · COLOR GRADING: shadow / midtone / highlight wheels, global, balance, blending
  y = luma(c);
  float piv = 0.5 + uSplitBal * 0.25, bw = 0.15 + uSplitBlend * 0.5;
  float wS = 1.0 - smoothstep(piv - bw, piv + bw * 0.2, y), wH = smoothstep(piv - bw * 0.2, piv + bw, y);
  float wM = clamp(1.0 - abs(y - piv) / (bw + 0.05), 0.0, 1.0);
  c = clamp(c + uSplitSh * wS + uSplitMid * wM + uSplitHi * wH + uSplitGlobal, 0.0, 1.0);

  // 4 · DETAIL: noise reduction, dehaze, clarity, texture, sharpen
  c += dNR;
  float dh = clamp(uDehaze + lc.x, -1.0, 1.0), tx = clamp(uTex + lc.y, -1.0, 1.0);
  if (dh > 0.0) {
    float t = 1.0 - dh * 0.9 * bB.a;
    c = clamp((c - 0.92 * (1.0 - t)) / max(t, 0.35), 0.0, 1.0);
  } else if (dh < 0.0) c = mix(c, vec3(0.78), -dh * 0.35);
  float cl = uClarity + lb.x;
  if (cl != 0.0) { y = luma(c); c += detail * cl * 1.6 * (1.0 - abs(y - 0.5) * 1.6); }
  if (tx > 0.0) c += dTex * tx * 1.4; else if (tx < 0.0) c += dSmooth * (-tx * 0.7);
  if (uSharp > 0.0) c += dSharp * uSharp * 2.0;
  c = clamp(c, 0.0, 1.0);

  // gradient map: dark, middle and light parts each get a colour of their own
  if (uGmap > 0.0) {
    float gy = luma(c);
    c = mix(c, gy < 0.5 ? mix(uGmapC[0], uGmapC[1], gy * 2.0) : mix(uGmapC[1], uGmapC[2], gy * 2.0 - 1.0), uGmap);
  }
  // glow: light spreading from the bright parts (small lamps, the light at the end of a path)
  if (uGlowOn > 0.5) {
    float gk = clamp(uGlow + lc.z, 0.0, 1.0);
    vec3 gl = (texture2D(uGlowA, uv).rgb * 0.9 + texture2D(uGlowB, uv).rgb * 1.3) * exp2((uExp + la.x) * 0.45);
    gl *= vec3(1.0 + temp * 0.08, 1.0, 1.0 - temp * 0.08);
    c = 1.0 - (1.0 - c) * (1.0 - clamp(gl * gk * (1.0 - 0.55 * smoothstep(0.55, 1.0, luma(c))), 0.0, 0.92));
  }

  // halation: the red-orange ring that bright edges leave on film
  if (uHala > 0.0) {
    float hb = luma(texture2D(uGlowA, uv).rgb) * 1.5 + luma(texture2D(uGlowB, uv).rgb) * 0.8;
    float edge = clamp(hb, 0.0, 1.0) * (1.0 - smoothstep(0.45, 0.95, luma(raw)));
    c = 1.0 - (1.0 - c) * (1.0 - vec3(1.0, 0.3, 0.08) * edge * uHala * 0.85);
  }

  // 5 · EFFECTS: fade, vignette, grain
  c = mix(c, c * 0.86 + 0.1, uFade);
  float m = max(uOut.x, uOut.y);
  c *= 1.0 - uVig * smoothstep(0.45, 1.35, length((vUv - 0.5) * uOut / m * 2.0)) * 0.75;
  if (uGrain > 0.0) {
    vec2 gp = vUv * uOut / m * 1400.0 + uSeed;
    float g = vnoise(gp) + 0.5 * vnoise(gp * 2.03 + 17.0) - 0.75;
    c += g * uGrain * 0.22 * (1.0 - abs(luma(c) - 0.5) * 1.2);
  }

  // 6 · FILTER: the preset look, last, at its strength
  if (uLutAmt > 0.0) c = mix(c, lut(c), uLutAmt);

  // dither: a fine dot pattern between a few tones
  if (uDither > 0.0) {
    float cell = max(1.0, m / 820.0);
    vec2 d = floor(vUv * uOut / cell);
    float th = bayer2(d * 0.5) * 0.25 + bayer2(d) + 0.03;
    c = mix(c, clamp(floor(c * 4.0 + th) / 4.0, 0.0, 1.0), uDither * clamp(m / 700.0, 0.0, 1.0) * 0.8);
  }

  if (uShowMask > -0.5) {
    float w = uShowMask < 0.5 ? mw.x : uShowMask < 1.5 ? mw.y : uShowMask < 2.5 ? mw.z : mw.w;
    c = mix(c, vec3(1.0, 0.25, 0.3), w * 0.5);
  }
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

// ---------- geometry ----------
export function geoInfo(geo, W, H) {
  const q = ((geo.rot % 4) + 4) % 4;
  const Wr = q % 2 ? H : W, Hr = q % 2 ? W : H;
  const th = (geo.straighten * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th);
  // scale so the straightened image still covers the whole canvas (no empty corners)
  const k = Math.max((Wr * Math.abs(c) + Hr * Math.abs(s)) / Wr, (Wr * Math.abs(s) + Hr * Math.abs(c)) / Hr);
  return { Wr, Hr, k, c, s, q };
}
// Output uv (0..1 across the crop, top-left origin) → source uv.
export function mapUV(geo, W, H, u, v, crop = geo.crop) {
  const { Wr, Hr, k, c, s, q } = geoInfo(geo, W, H);
  const px = (crop.x + u * crop.w - 0.5) * Wr, py = (crop.y + v * crop.h - 0.5) * Hr;
  let nx = (c * px + s * py) / k / Wr + 0.5, ny = (-s * px + c * py) / k / Hr + 0.5;
  if (geo.flip) nx = 1 - nx;
  return q === 1 ? [ny, 1 - nx] : q === 2 ? [1 - nx, 1 - ny] : q === 3 ? [1 - ny, nx] : [nx, ny];
}
// Affine [a b c d e f]: src = (a·u + c·v + e, b·u + d·v + f)
export function geoAffine(geo, W, H, crop = geo.crop) {
  const o = mapUV(geo, W, H, 0, 0, crop), a = mapUV(geo, W, H, 1, 0, crop), b = mapUV(geo, W, H, 0, 1, crop);
  return [a[0] - o[0], a[1] - o[1], b[0] - o[0], b[1] - o[1], o[0], o[1]];
}
// Source uv → output uv (inverse of geoAffine), for drawing mask handles.
export function srcToOut(aff, sx, sy) {
  const [a, b, c, d, e, f] = aff, det = a * d - b * c, x = sx - e, y = sy - f;
  return [(d * x - c * y) / det, (-b * x + a * y) / det];
}
export function outputSize(geo, W, H, crop = geo.crop) {
  const { Wr, Hr } = geoInfo(geo, W, H);
  return [Math.max(1, Math.round(crop.w * Wr)), Math.max(1, Math.round(crop.h * Hr))];
}

// ---------- curves (monotone cubic, Fritsch–Carlson) ----------
export function curveSamples(pts, n = 256) {
  const p = pts.slice().sort((a, b) => a[0] - b[0]);
  const out = new Float32Array(n);
  if (p.length < 2) { for (let i = 0; i < n; i++) out[i] = i / (n - 1); return out; }
  const m = p.length, dx = [], dy = [], sl = [];
  for (let i = 0; i < m - 1; i++) { dx[i] = Math.max(1e-6, p[i + 1][0] - p[i][0]); dy[i] = p[i + 1][1] - p[i][1]; sl[i] = dy[i] / dx[i]; }
  const t = [sl[0]];
  for (let i = 1; i < m - 1; i++) t[i] = sl[i - 1] * sl[i] <= 0 ? 0 : (sl[i - 1] + sl[i]) / 2;
  t[m - 1] = sl[m - 2];
  for (let i = 0; i < m - 1; i++) {
    if (sl[i] === 0) { t[i] = t[i + 1] = 0; continue; }
    const a = t[i] / sl[i], b = t[i + 1] / sl[i], h = a * a + b * b;
    if (h > 9) { const k = 3 / Math.sqrt(h); t[i] = k * a * sl[i]; t[i + 1] = k * b * sl[i]; }
  }
  let seg = 0;
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1);
    if (x <= p[0][0]) { out[i] = p[0][1]; continue; }
    if (x >= p[m - 1][0]) { out[i] = p[m - 1][1]; continue; }
    while (seg < m - 2 && x > p[seg + 1][0]) seg++;
    const h = dx[seg], u = (x - p[seg][0]) / h, u2 = u * u, u3 = u2 * u;
    out[i] = clamp((2 * u3 - 3 * u2 + 1) * p[seg][1] + (u3 - 2 * u2 + u) * h * t[seg] + (-2 * u3 + 3 * u2) * p[seg + 1][1] + (u3 - u2) * h * t[seg + 1], 0, 1);
  }
  return out;
}
const isIdent = pts => pts.length === 2 && pts[0][0] === 0 && pts[0][1] === 0 && pts[1][0] === 1 && pts[1][1] === 1;
export function curvesData(cv) {
  if (['m', 'r', 'g', 'b'].every(k => isIdent(cv[k]))) return null;
  const M = curveSamples(cv.m), ch = ['r', 'g', 'b'].map(k => curveSamples(cv[k]));
  const look = (arr, x) => { const f = x * 255, i = Math.floor(f), t = f - i; return arr[Math.min(255, i)] * (1 - t) + arr[Math.min(255, i + 1)] * t; };
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    for (let c = 0; c < 3; c++) out[i * 4 + c] = Math.round(look(ch[c], M[i]) * 255);
    out[i * 4 + 3] = 255;
  }
  return out;
}

// ---------- masks ----------
// Brush strokes (source-uv points, radius in image-height units) rasterised
// into one RGBA texture: channel i = coverage of mask i.
export function rasterBrushes(masks, W, H, long = 512) {
  if (!masks.some(m => (m.type === 'brush' && m.strokes?.length) || (m.type === 'ai' && m.ai?.d))) return null;
  const s = long / Math.max(W, H), w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
  const out = new Uint8Array(w * h * 4);
  const c = makeCanvas(w, h), g = c.getContext('2d', { willReadFrequently: true });
  masks.forEach((m, i) => {
    if (i > 3) return;
    if (m.type === 'ai' && m.ai?.d) {
      // AI mask: a small greyscale grid (subject / sky), smoothly upscaled
      const bits = Uint8Array.from(atob(m.ai.d), ch => ch.charCodeAt(0));
      const sc = makeCanvas(m.ai.w, m.ai.h), sg = sc.getContext('2d'), id = sg.createImageData(m.ai.w, m.ai.h);
      for (let k = 0; k < bits.length; k++) { id.data[k * 4 + 3] = bits[k]; }
      sg.putImageData(id, 0, 0);
      g.globalCompositeOperation = 'source-over';
      g.clearRect(0, 0, w, h);
      g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
      g.drawImage(sc, 0, 0, w, h);
      sc.width = sc.height = 1;
      const a = g.getImageData(0, 0, w, h).data;
      for (let p = 0, q = 0; p < a.length; p += 4, q += 4) out[q + i] = a[p + 3];
      return;
    }
    if (m.type !== 'brush' || !m.strokes?.length) return;
    g.globalCompositeOperation = 'source-over';
    g.clearRect(0, 0, w, h);
    for (const st of m.strokes) {
      const r = Math.max(1, st.r * h), soft = clamp(st.soft ?? 0.5, 0, 1);
      g.globalCompositeOperation = st.erase ? 'destination-out' : 'source-over';
      const dab = (x, y) => {
        const gr = g.createRadialGradient(x, y, r * (1 - soft), x, y, r);
        gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = gr; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
      };
      const pts = st.pts;
      for (let k = 0; k < pts.length; k++) {
        const x = pts[k][0] * w, y = pts[k][1] * h;
        if (k === 0) { dab(x, y); continue; }
        const px = pts[k - 1][0] * w, py = pts[k - 1][1] * h, d = Math.hypot(x - px, y - py), n = Math.ceil(d / (r * 0.3));
        for (let j = 1; j <= n; j++) dab(px + ((x - px) * j) / n, py + ((y - py) * j) / n);
      }
    }
    const a = g.getImageData(0, 0, w, h).data;
    for (let p = 0, q = 0; p < a.length; p += 4, q += 4) out[q + i] = a[p + 3];
  });
  c.width = c.height = 1;
  return { data: out, w, h };
}

const lutImages = new Map();
export function loadLutImage(name) {
  if (!lutImages.has(name)) {
    lutImages.set(name, new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => { lutImages.delete(name); rej(new Error('LUT failed: ' + name)); };
      img.src = `lut-${name}.png`;
    }));
  }
  return lutImages.get(name);
}

const MAIN_U = ['uImg', 'uLut', 'uCurve', 'uBlurA', 'uBlurB', 'uSeg', 'uBrush', 'uGlowA', 'uGlowB', 'uStreak', 'uM', 'uTap', 'uOut', 'uAspect', 'uSeed',
  'uExp', 'uCon', 'uHi', 'uSh', 'uTemp', 'uTint', 'uSat', 'uVib', 'uSharp', 'uGrain', 'uVig', 'uFade', 'uLutAmt',
  'uClarity', 'uDehaze', 'uNR', 'uCurveOn', 'uHslOn', 'uBokeh', 'uBgExp', 'uSegOn', 'uShowMask',
  'uHsl', 'uSplitSh', 'uSplitHi', 'uSplitBal', 'uSplitMid', 'uSplitGlobal', 'uSplitBlend', 'uBri', 'uWhi', 'uBlk', 'uTex', 'uMaskType', 'uMaskA', 'uMaskB', 'uMaskAdj', 'uMaskAdj2', 'uMaskAdj3', 'uTexOn', 'uGlow', 'uGlowOn', 'uStreakOn', 'uGmap', 'uGmapC', 'uHala', 'uDither', 'uMaskSub'];

function hueRGB(h) { // fully saturated hue → rgb offset from grey
  const f = n => { const k = (n + h / 30) % 12; return 0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0) - 0.5, f(8) - 0.5, f(4) - 0.5];
}

let renderers = 0;
export class Renderer {
  constructor(canvas = makeCanvas(1, 1)) {
    this.canvas = canvas;
    const opts = { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true };
    let gl = canvas.getContext('webgl2', opts);
    this.gl2 = !!gl;
    gl ||= canvas.getContext('webgl', opts) || canvas.getContext('experimental-webgl', opts);
    if (!gl) throw new Error('WebGL is not available');
    this.gl = gl;
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.id = ++renderers;
    dlog('gl', `renderer #${this.id}: ${this.gl2 ? 'WebGL2' : 'WebGL1'}, max texture ${this.maxTex}`);
    dset('gl', `${this.gl2 ? 'WebGL2' : 'WebGL1'} · max texture ${this.maxTex}px`);
    canvas.addEventListener?.('webglcontextlost', () => dlog('gl', `renderer #${this.id}: context LOST`));
    canvas.addEventListener?.('webglcontextrestored', () => dlog('gl', `renderer #${this.id}: context restored`));
    this.pMain = this._prog(VS_OUT, FS_MAIN, MAIN_U);
    this.pDown = this._prog(VS_FBO, FS_DOWN, ['uSrc', 'uStep', 'uDark']);
    this.pBlur = this._prog(VS_FBO, FS_BLUR, ['uSrc', 'uDir']);
    this.pBright = this.pStreak = this.pOver = null; this.hasGlow = null; this.streakKey = null; // made when a photo first uses them
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.imgTex = this._tex(); this.lutTex = this._tex(); this.curveTex = this._tex();
    this.segTex = this._tex(); this.brushTex = this._tex();
    this.W = 1; this.H = 1; this.lutName = null; this.hasSeg = false; this.brushKey = ''; this.hasBrush = false;
    this.tA = this.tB = null;
  }

  _prog(vs, fs, names) {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return { p, u: Object.fromEntries(names.map(n => [n, gl.getUniformLocation(p, n)])) };
  }

  _tex() {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    return t;
  }
  _target(w, h, old) {
    const gl = this.gl;
    if (old && old.w === w && old.h === h) return old;
    if (old) { gl.deleteTexture(old.tex); gl.deleteFramebuffer(old.fb); }
    const tex = this._tex();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fb, w, h };
  }
  _pass(prog, target, bind, setU) {
    const gl = this.gl;
    gl.useProgram(prog.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb);
    gl.viewport(0, 0, target.w, target.h);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, bind);
    gl.uniform1i(prog.u.uSrc, 0);
    setU(prog.u);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  // src: any drawable. Downscales first if it exceeds the GPU's texture limit.
  setImage(src, W, H) {
    const gl = this.gl;
    if (Math.max(W, H) > this.maxTex) {
      const s = this.maxTex / Math.max(W, H), c = makeCanvas(W * s, H * s);
      c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
      src = c; W = c.width; H = c.height;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.imgTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    if (this.gl2) {
      // NPOT mipmaps (WebGL2) → clean downscaled previews of 12 MP sources.
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    }
    this.W = W; this.H = H;
    this._blurs(); this.hasGlow = null; this.streakKey = null;
    dlog('gl', `renderer #${this.id}: image ${W}×${H}, GL error ${gl.getError()}, lost ${gl.isContextLost()}`);
  }

  // Two blurred copies: A ≈ 1/320 of the image (clarity), B ≈ 1/80 (haze, strong bokeh).
  _blurs() {
    const s = (long) => { const k = long / Math.max(this.W, this.H); return [Math.max(2, Math.round(this.W * k)), Math.max(2, Math.round(this.H * k))]; };
    const [aw, ah] = s(320), [bw, bh] = s(80);
    this.tA = this._target(aw, ah, this.tA); this.tA2 = this._target(aw, ah, this.tA2);
    this.tB = this._target(bw, bh, this.tB); this.tB2 = this._target(bw, bh, this.tB2);
    this._pass(this.pDown, this.tA2, this.imgTex, u => { this.gl.uniform2f(u.uStep, 1 / aw / 4, 1 / ah / 4); this.gl.uniform1f(u.uDark, 1); });
    this._pass(this.pBlur, this.tA, this.tA2.tex, u => this.gl.uniform2f(u.uDir, 1 / aw, 0));
    this._pass(this.pBlur, this.tA2, this.tA.tex, u => this.gl.uniform2f(u.uDir, 0, 1 / ah));
    this._pass(this.pDown, this.tB, this.tA2.tex, u => { this.gl.uniform2f(u.uStep, 1 / bw / 4, 1 / bh / 4); this.gl.uniform1f(u.uDark, 0); });
    this._pass(this.pBlur, this.tB2, this.tB.tex, u => this.gl.uniform2f(u.uDir, 1.5 / bw, 0));
    this._pass(this.pBlur, this.tB, this.tB2.tex, u => this.gl.uniform2f(u.uDir, 0, 1.5 / bh));
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    this.blurA = this.tA2.tex; this.blurB = this.tB.tex;
  }

  // Light spread of the bright parts: A ≈ close to the lamp, B ≈ wide. Once per photo, only when used.
  _glow(streaks) {
    const key = streaks ? this.streakKey : 'plain';
    if (this.hasGlow === key) return;
    const gl = this.gl, s = long => { const k = long / Math.max(this.W, this.H); return [Math.max(2, Math.round(this.W * k)), Math.max(2, Math.round(this.H * k))]; };
    this.pBright ||= this._prog(VS_FBO, FS_BRIGHT, ['uSrc', 'uStep', 'uBias']);
    const [aw, ah] = s(256), [bw, bh] = s(64);
    this.gA = this._target(aw, ah, this.gA); this.gA2 = this._target(aw, ah, this.gA2);
    this.gB = this._target(bw, bh, this.gB); this.gB2 = this._target(bw, bh, this.gB2);
    let src = this.imgTex;
    if (streaks) { // the streaks shine too
      this.pOver ||= this._prog(VS_FBO, FS_OVER, ['uSrc', 'uStreak']);
      this.gC = this._target(...s(1024), this.gC);
      this._pass(this.pOver, this.gC, this.imgTex, u => this._bind(u.uStreak, 1, this.sT.tex));
      src = this.gC.tex;
    }
    this._pass(this.pBright, this.gA, src, u => { gl.uniform2f(u.uStep, 1 / aw / 4, 1 / ah / 4); gl.uniform1f(u.uBias, this.gl2 && !streaks ? -2 : 0); });
    this._pass(this.pBlur, this.gA2, this.gA.tex, u => gl.uniform2f(u.uDir, 1 / aw, 0));
    this._pass(this.pBlur, this.gA, this.gA2.tex, u => gl.uniform2f(u.uDir, 0, 1 / ah));
    this._pass(this.pDown, this.gB2, this.gA.tex, u => { gl.uniform2f(u.uStep, 1 / bw / 4, 1 / bh / 4); gl.uniform1f(u.uDark, 0); });
    for (const st of [1, 1.7]) {
      this._pass(this.pBlur, this.gB, this.gB2.tex, u => gl.uniform2f(u.uDir, st / bw, 0));
      this._pass(this.pBlur, this.gB2, this.gB.tex, u => gl.uniform2f(u.uDir, 0, st / bh));
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.hasGlow = key;
  }
  _bind(loc, unit, tex) { const gl = this.gl; gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(loc, unit); }

  // Draws the streak layer when something about it changed. False = no streaks on this photo.
  _streaks(e, masks, outLong) {
    const t = e.streak, painted = m => m.type === 'ai' || m.type === 'brush', i = masks.findIndex(m => m.id === t?.mask && painted(m));
    if (!t || t.a <= 0 || t.len <= 0 || i < 0) return false;
    this._syncBrush(masks);
    const sel = [0, 0, 0, 0], minus = [0, 0, 0, 0], long = clamp(Math.round(outLong / 128) * 128, 1024, 1664);
    sel[i] = 1; masks.forEach((m, j) => { if (j !== i && painted(m) && t.minus?.includes(m.id)) minus[j] = 1; });
    const key = JSON.stringify([t, i, masks[i].invert, minus, long]) + this.brushKey.length + this.brushVer;
    if (key === this.streakKey) return true;
    const gl = this.gl, k = Math.min(long, Math.max(this.W, this.H)) / Math.max(this.W, this.H), A = this.W / this.H, a = (t.ang * Math.PI) / 180;
    this.pStreak ||= this._prog(VS_FBO, FS_STREAK, ['uSrc', 'uBrush', 'uSel', 'uMinus', 'uDir', 'uAspect', 'uLen', 'uVary', 'uEnds', 'uAmt', 'uSeed', 'uInv']);
    this.sT = this._target(Math.round(this.W * k), Math.round(this.H * k), this.sT);
    this._pass(this.pStreak, this.sT, this.imgTex, u => {
      this._bind(u.uBrush, 6, this.brushTex);
      gl.uniform4f(u.uSel, ...sel); gl.uniform4f(u.uMinus, ...minus); gl.uniform2f(u.uDir, Math.cos(a), Math.sin(a));
      gl.uniform1f(u.uAspect, A); gl.uniform1f(u.uLen, (t.len / 100) * Math.max(A, 1)); gl.uniform1f(u.uVary, t.vary / 100);
      gl.uniform1f(u.uEnds, t.ends / 100); gl.uniform1f(u.uAmt, t.a / 100); gl.uniform1f(u.uSeed, 3.7); gl.uniform1f(u.uInv, masks[i].invert ? 1 : 0);
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.streakKey = key;
    return true;
  }

  releaseImage() {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.imgTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    this.W = this.H = 1;
    this.setSeg(null);
    this.brushKey = ''; this.hasBrush = false; this.hasGlow = null; this.streakKey = null;
  }

  async setLut(name) {
    if (!name || name === this.lutName) return;
    const img = await loadLutImage(name);
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
    this.lutName = name;
  }

  // Person mask (drawable, R channel = person) or null.
  setSeg(src) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, this.segTex);
    if (src) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    this.hasSeg = !!src;
  }

  _syncBrush(masks) {
    const key = JSON.stringify(masks.map(m => (m.type === 'brush' ? m.strokes : m.type === 'ai' ? m.ai?.d : null))) + this.W + 'x' + this.H;
    if (key === this.brushKey) return;
    this.brushKey = key; this.brushVer = (this.brushVer || 0) + 1;
    const r = rasterBrushes(masks, this.W, this.H);
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, this.brushTex);
    if (r) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, r.w, r.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, r.data);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    this.hasBrush = !!r;
  }

  // Draws `e` into this.canvas at outW×outH. `neutral` skips every tonal edit
  // (before/after); `crop` overrides the stored crop; `showMask` tints mask i.
  render(e, outW, outH, { neutral = false, crop = e.geo.crop, seed = 0, showMask = -1 } = {}) {
    const gl = this.gl, { p, u } = this.pMain, c = this.canvas;
    const streakOn = !neutral && this._streaks(e, e.masks.slice(0, 4), Math.max(outW, outH));
    const lightOn = !neutral && (e.glow > 0 || e.halation > 0 || e.masks.slice(0, 4).some(m => m.adj?.glow > 0));
    if (lightOn) this._glow(streakOn);
    if (c.width !== outW || c.height !== outH) { c.width = outW; c.height = outH; }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(p);
    gl.viewport(0, 0, outW, outH);
    const [a, b, cc, d, ee, f] = geoAffine(e.geo, this.W, this.H, crop);
    gl.uniformMatrix3fv(u.uM, false, new Float32Array([a, b, 0, cc, d, 0, ee, f, 1]));
    // Detail taps sample one *output* pixel apart, so preview ≈ export at screen size.
    const ratio = Math.max(1, (crop.w * geoInfo(e.geo, this.W, this.H).Wr) / outW);
    gl.uniform2f(u.uTap, ratio / this.W, ratio / this.H);
    gl.uniform2f(u.uOut, outW, outH);
    gl.uniform1f(u.uAspect, this.W / this.H);
    gl.uniform1f(u.uSeed, seed);
    const n = neutral ? 0 : 1, v = k => (n * (e[k] || 0)) / 100;
    gl.uniform1f(u.uExp, (n * e.exposure) / 50);
    gl.uniform1f(u.uCon, v('contrast')); gl.uniform1f(u.uHi, v('highlights')); gl.uniform1f(u.uSh, v('shadows'));
    gl.uniform1f(u.uTemp, v('warmth')); gl.uniform1f(u.uTint, v('tint'));
    gl.uniform1f(u.uSat, v('saturation')); gl.uniform1f(u.uVib, v('vibrance'));
    gl.uniform1f(u.uSharp, v('sharpness')); gl.uniform1f(u.uGrain, v('grain'));
    gl.uniform1f(u.uVig, v('vignette')); gl.uniform1f(u.uFade, v('fade'));
    gl.uniform1f(u.uClarity, v('clarity')); gl.uniform1f(u.uDehaze, v('dehaze')); gl.uniform1f(u.uNR, v('nr'));
    gl.uniform1f(u.uBri, v('brightness')); gl.uniform1f(u.uWhi, v('whites')); gl.uniform1f(u.uBlk, v('blacks')); gl.uniform1f(u.uTex, v('texture'));
    gl.uniform1f(u.uTexOn, n && (e.texture || e.masks.slice(0, 4).some(m => m.adj?.texture)) ? 1 : 0);
    gl.uniform1f(u.uGlow, v('glow')); gl.uniform1f(u.uGlowOn, lightOn ? 1 : 0);
    gl.uniform1f(u.uStreakOn, streakOn ? 1 : 0); gl.uniform1f(u.uHala, v('halation')); gl.uniform1f(u.uDither, v('dither'));
    gl.uniform1f(u.uGmap, (n * (e.gmap?.a || 0)) / 100);
    gl.uniform3fv(u.uGmapC, (e.gmap?.c || DEFAULT_EDITS.gmap.c).flatMap(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)));
    gl.uniform1f(u.uLutAmt, n && e.preset && this.lutName === e.preset ? e.strength / 100 : 0);
    // curves
    const cd = n ? curvesData(e.curves) : null;
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.curveTex);
    if (cd) {
      const key = JSON.stringify(e.curves);
      if (key !== this.curveKey) { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, cd); this.curveKey = key; }
    }
    gl.uniform1f(u.uCurveOn, cd ? 1 : 0);
    // HSL
    const hsl = new Float32Array(24);
    e.hsl.forEach((t, i) => { hsl[i * 3] = n * t[0] / 100; hsl[i * 3 + 1] = n * t[1] / 100; hsl[i * 3 + 2] = n * t[2] / 100; });
    gl.uniform3fv(u.uHsl, hsl);
    gl.uniform1f(u.uHslOn, hsl.some(x => x) ? 1 : 0);
    // split toning
    const sp = e.split, sh = hueRGB(sp.sh).map(x => x * n * (sp.shs / 100) * 0.35), hi = hueRGB(sp.hi).map(x => x * n * (sp.his / 100) * 0.35);
    const mid = hueRGB(sp.mh ?? 30).map(x => x * n * ((sp.mhs ?? 0) / 100) * 0.25);
    gl.uniform3f(u.uSplitSh, ...sh); gl.uniform3f(u.uSplitHi, ...hi); gl.uniform1f(u.uSplitBal, n * sp.bal / 100);
    gl.uniform3f(u.uSplitMid, ...mid); gl.uniform1f(u.uSplitBlend, (sp.blend ?? 50) / 100);
    gl.uniform3f(u.uSplitGlobal, ...hueRGB(sp.gh ?? 30).map(x => x * n * ((sp.ghs ?? 0) / 100) * 0.15));
    // portrait
    const seg = n && this.hasSeg && e.bokeh > 0 || (n && this.hasSeg && e.bgExp);
    gl.uniform1f(u.uSegOn, seg ? 1 : 0);
    gl.uniform1f(u.uBokeh, e.bokeh / 100); gl.uniform1f(u.uBgExp, (e.bgExp || 0) / 50);
    // masks
    const masks = n ? e.masks.slice(0, 4) : [];
    if (masks.some(m => m.type === 'brush' || m.type === 'ai')) this._syncBrush(masks);
    const T = new Float32Array(4), MA = new Float32Array(16), MB = new Float32Array(16), J1 = new Float32Array(16), J2 = new Float32Array(16), J3 = new Float32Array(16), SB = new Float32Array(16);
    masks.forEach((m, i) => {
      T[i] = { brush: 1, ai: 1, radial: 2, linear: 3 }[m.type] || 0;
      if (m.type === 'radial') { const r = m.radial; MA.set([r.cx, r.cy, r.rx, r.ry], i * 4); MB.set([r.rot || 0, clamp(r.feather ?? 0.5, 0.02, 1), m.invert ? 1 : 0, 0], i * 4); }
      else if (m.type === 'linear') { const l = m.linear; MA.set([l.x0, l.y0, l.x1, l.y1], i * 4); MB.set([0, 0, m.invert ? 1 : 0, 0], i * 4); }
      else MB.set([0, 0, m.invert ? 1 : 0, 0], i * 4);
      const j = m.adj || {};
      J1.set([(j.exposure || 0) / 50, (j.contrast || 0) / 100, (j.saturation || 0) / 100, (j.warmth || 0) / 100], i * 4);
      J2.set([(j.clarity || 0) / 100, (j.tint || 0) / 100, (j.highlights || 0) / 100, (j.shadows || 0) / 100], i * 4);
      J3.set([(j.dehaze || 0) / 100, (j.texture || 0) / 100, (j.glow || 0) / 100, 0], i * 4);
      if (m.minus?.length) masks.forEach((o, q) => { if (q !== i && m.minus.includes(o.id)) SB[i * 4 + q] = 1; });
    });
    gl.uniform1fv(u.uMaskType, T); gl.uniform4fv(u.uMaskA, MA); gl.uniform4fv(u.uMaskB, MB);
    gl.uniform4fv(u.uMaskAdj, J1); gl.uniform4fv(u.uMaskAdj2, J2); gl.uniform4fv(u.uMaskAdj3, J3); gl.uniform4fv(u.uMaskSub, SB);
    gl.uniform1f(u.uShowMask, showMask);
    // textures
    const units = [['uImg', this.imgTex], ['uLut', this.lutTex], ['uCurve', this.curveTex], ['uBlurA', this.blurA], ['uBlurB', this.blurB], ['uSeg', this.segTex], ['uBrush', this.brushTex],
      ['uGlowA', lightOn ? this.gA.tex : this.lutTex], ['uGlowB', lightOn ? this.gB2.tex : this.lutTex], ['uStreak', streakOn ? this.sT.tex : this.lutTex]];
    units.forEach(([name, tex], i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(u[name], i); });
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return c;
  }
}

// Shared offscreen renderer for thumbnails, previews and exports. Jobs are
// serialised: each one sets its own image/LUT, so they must not interleave.
let shared = null, lock = Promise.resolve();
function sharedRenderer() {
  if (shared && !shared.gl.isContextLost()) return shared;
  shared = new Renderer();
  return shared;
}
export function withShared(fn) {
  const run = lock.then(() => fn(sharedRenderer()));
  lock = run.catch(() => {});
  return run;
}
