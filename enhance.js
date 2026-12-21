// Auto-enhance: a look computed from image statistics (no ML).
import { clamp } from './util.js';

// Auto-enhance from image statistics: exposure from the median, contrast from
// spread, highlight/shadow recovery from the tails, white balance from the
// grey-world average of the midtones.
export function autoLook(c) {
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
  };
  if (n > 100) {
    r /= n; g /= n; b /= n;
    look.warmth = clamp(Math.round(((b - r) / g) * 120), -35, 35);
    look.tint = clamp(Math.round(((g - (r + b) / 2) / g) * 150), -25, 25);
  }
  return look;
}
