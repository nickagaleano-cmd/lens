// Auto-enhance: a look computed from image statistics, then tuned for the
// scene the on-device detector found (people, food, landscape, night).
import { clamp } from './util.js';

// Auto-enhance from image statistics: exposure from the median, contrast from
// spread, highlight/shadow recovery from the tails, white balance from the
// grey-world average of the midtones.
export function autoLook(c, scene = null) {
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  const hist = new Uint32Array(256);
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < d.length; i += 4) {
    const y = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    hist[Math.min(255, Math.round(y))]++;
    if (y > 50 && y < 205) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
  }
  const total = d.length / 4;
  const pct = p => { let acc = 0; for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= p * total) return i / 255; } return 1; };
  const p1 = pct(0.01), p5 = pct(0.05), p50 = pct(0.5), p95 = pct(0.95), p99 = pct(0.99);
  const ev = clamp(2.2 * Math.log2(0.47 / Math.max(0.05, p50)) * 0.7, -1.2, 1.2);
  const look = {
    exposure: Math.round(ev * 50),
    contrast: clamp(Math.round((0.72 - (p95 - p5)) * 90), -15, 35),
    highlights: p99 > 0.96 ? -clamp(Math.round((p99 - 0.9) * 300), 0, 60) : 0,
    shadows: p1 < 0.04 ? clamp(Math.round((0.06 - p1) * 500), 0, 45) : 0,
    vibrance: 18, clarity: 8,
    // levels: deepen washed-out blacks, open up dull whites
    blacks: p1 > 0.05 ? -clamp(Math.round((p1 - 0.02) * 400), 0, 40) : 0,
    whites: p99 < 0.9 ? clamp(Math.round((0.97 - p99) * 220), 0, 40) : 0,
  };
  if (n > 100) {
    r /= n; g /= n; b /= n;
    look.warmth = clamp(Math.round(((b - r) / g) * 120), -35, 35);
    look.tint = clamp(Math.round(((g - (r + b) / 2) / g) * 150), -25, 25);
  }
  const dark = p50 < 0.18;
  const kind = dark ? 'night' : scene;
  if (kind === 'portrait' || kind === 'fullbody' || kind === 'person' || kind === 'group') {
    // flattering skin: a touch warmer, softer texture, gentler colour
    Object.assign(look, { warmth: (look.warmth || 0) + 6, texture: -15, clarity: 0, vibrance: 12 });
    look.exposure = Math.max(look.exposure, -15); // bright backgrounds shouldn't darken faces
  } else if (kind === 'food') {
    Object.assign(look, { warmth: (look.warmth || 0) + 8, vibrance: 26, clarity: 12, texture: 10 });
  } else if (kind === 'landscape') {
    Object.assign(look, { vibrance: 28, dehaze: 14, clarity: 16, texture: 12 });
  } else if (kind === 'pet') {
    Object.assign(look, { texture: 18, clarity: 10, vibrance: 16 });
  } else if (kind === 'night') {
    Object.assign(look, { nr: 35, shadows: Math.max(look.shadows, 25), clarity: 0, vibrance: 10 });
  }
  look._scene = kind;
  return look;
}
