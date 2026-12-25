// What kind of nature is this? Plain measurements only (no AI model, no DOM), on the
// same small grid as the rest of the scoring. Used live, for the reference packs, and
// for the edit styles.
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const r2 = v => Math.round(v * 100) / 100;
export const NATURE = { alpine: 'Mountains', forest: 'Forest', coast: 'Coast', desert: 'Desert', snow: 'Snow', meadow: 'Meadow', closeup: 'Close-up' };

// White or blue-shaded snow (also when the camera has turned it grey), never a colour.
export const snowy = (mx, mn, l) => l > 118 && (mx - mn) / (mx || 1) < 0.17;
// leaves in autumn, dry grass, bare branches: warm and textured, not only green
export const dryLeaf = (r, g, b, rough) => rough && r >= g && g > b * 1.08 && r - b > 18 && r < g * 1.95 && r > 40;

// hz: the horizon row (or null)
export function natureStats(rgba, L, G, w, h, mean, hz) {
  const n2 = Math.ceil(w / 2) * Math.ceil(h / 2), split = hz ?? h * 0.5;
  const BW = 6, BH = 8, lap = new Float64Array(BW * BH), lum = new Float64Array(BW * BH), cnt = new Uint32Array(BW * BH), hist = new Uint32Array(256);
  let low = 0, snow = 0, snowL = 0, snowClip = 0, green = 0, sand = 0, leaf = 0, water = 0, rough = 0, rock = 0, up = 0, warm = 0, vivid = 0, vMid = 0, nMid = 0;
  let sun = 0, sunX = 0, sunY = 0, sunXX = 0, sunYY = 0;
  const band = [0, 0, 0], bn = [0, 0, 0];
  for (let y = 1; y < h - 1; y += 2) for (let x = 1; x < w - 1; x += 2) {
    const i = y * w + x, j = i * 4, r = rgba[j], g = rgba[j + 1], b = rgba[j + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = L[i], s = (mx - mn) / (mx || 1), G1 = G[i];
    const k = Math.min(BH - 1, (y / h * BH) | 0) * BW + Math.min(BW - 1, (x / w * BW) | 0);
    lap[k] += Math.abs(4 * l - L[i - 1] - L[i + 1] - L[i - w] - L[i + w]); lum[k] += l; cnt[k]++;
    hist[l | 0]++; warm += r - b;
    const t = Math.min(2, (y * 3 / h) | 0); band[t] += l; bn[t]++;
    if (mn >= 236 && mx >= 250) { sun++; sunX += x; sunY += y; sunXX += x * x; sunYY += y * y; }
    const petal = mx > 115 && s > 0.42 && r > g * 1.05, inner = x > w * 0.2 && x < w * 0.8 && y > h * 0.18 && y < h * 0.8;
    if (petal) vivid++;
    if (inner) { nMid++; if (petal) vMid++; }
    if (y > split) {
      low++;
      if (snowy(mx, mn, l) && G1 < Math.max(60, mean * 1.6)) { snow++; snowL += l; if (mn >= 250) snowClip++; }
      else if (g >= r * 0.96 && g > b * 1.12 && g - b > 10) green++;
      else if (dryLeaf(r, g, b, G1 > Math.max(26, mean * 0.7)) && s > 0.45) leaf++;
      else if (r > g && g > b * 0.95 && r - b > 14 && l > 45) sand++;
      else if (b > r * 1.12 && b >= g * 0.92 && l > 8) water++;
      if (G1 > mean) rough++;
    } else {
      up++;
      if (G1 > Math.max(30, mean * 0.6) && s < 0.32) rock++;
    }
  }
  // detail per block: where the picture is really sharp, and where it's soft
  const D = Array.from(lap, (v, k) => v / (cnt[k] || 1)), so = D.slice().sort((a, b) => b - a), peak = (so[0] + so[1] + so[2]) / 3;
  const edge = D.filter((_, k) => { const x = k % BW, y = (k / BW) | 0; return !x || x === BW - 1 || !y || y === BH - 1; });
  const soft = edge.filter(v => v < peak * 0.3).length / edge.length, busy = D.filter(v => v > peak * 0.3).length / D.length;
  // the sharp part: its centre and size
  let cx = 0, cy = 0, c0 = 0, wx = 0, wy = 0;
  D.forEach((v, k) => { if (v < peak * 0.45) return; const x = (k % BW + 0.5) / BW, y = (((k / BW) | 0) + 0.5) / BH; cx += x * v; cy += y * v; wx += x * x * v; wy += y * y * v; c0 += v; });
  cx /= c0 || 1; cy /= c0 || 1;
  const sharp = { x: cx, y: cy, w: Math.min(1, 1 / BW + 3 * Math.sqrt(Math.max(0, wx / (c0 || 1) - cx * cx))), h: Math.min(1, 1 / BH + 3 * Math.sqrt(Math.max(0, wy / (c0 || 1) - cy * cy))) };
  // the brightest spot away from the edges (the light at the end of a path)
  const B = Array.from(lum, (v, k) => v / (cnt[k] || 1)), avg = B.reduce((s, v) => s + v, 0) / B.length;
  let bk = -1; B.forEach((v, k) => { const x = k % BW, y = (k / BW) | 0; if (x > 0 && x < BW - 1 && y > 0 && y < BH - 1 && (bk < 0 || v > B[bk])) bk = k; });
  const ring = edge.length ? B.filter((_, k) => { const x = k % BW, y = (k / BW) | 0; return !x || x === BW - 1 || !y; }).reduce((s, v) => s + v, 0) / (BH * 2 + BW - 2) : avg;
  const spot = { x: (bk % BW + 0.5) / BW, y: (((bk / BW) | 0) + 0.5) / BH, s: r2(clamp((B[bk] - Math.max(avg, ring)) / 70)) };
  const pct = q => { let a = 0; const N = hist.reduce((s, v) => s + v, 0) * q; for (let i = 0; i < 256; i++) { a += hist[i]; if (a >= N) return i; } return 255; };
  const p2 = pct(0.02), p50 = pct(0.5), p98 = pct(0.98), m = band.map((v, i) => v / (bn[i] || 1));
  // does the water mirror what stands above it?
  let mir = 0;
  if (hz != null) {
    let a = 0, b = 0, ab = 0, aa = 0, bb = 0, k = 0; const reach = Math.min(hz, h - 1 - hz, h * 0.3) | 0;
    for (let d = 3; d < reach; d += 2) for (let x = 1; x < w - 1; x += 3) { const u = L[(Math.round(hz) - d) * w + x], v = L[(Math.round(hz) + d) * w + x]; a += u; b += v; ab += u * v; aa += u * u; bb += v * v; k++; }
    if (k > 40) { const c = ab / k - (a / k) * (b / k), q = Math.sqrt(Math.max(1e-6, (aa / k - (a / k) ** 2) * (bb / k - (b / k) ** 2))); mir = clamp(c / q); }
  }
  const sd = sun ? Math.sqrt(Math.max(0, sunXX / sun - (sunX / sun) ** 2)) / w + Math.sqrt(Math.max(0, sunYY / sun - (sunY / sun) ** 2)) / h : 1;
  return {
    snow: r2(snow / (low || 1)), snowL: snow ? Math.round(snowL / snow) : 0, snowClip: r2(snowClip / (snow || 1)),
    greenLow: r2(green / (low || 1)), leaf: r2(leaf / (low || 1)), sand: r2(sand / (low || 1)), water: r2(water / (low || 1)), roughLow: r2(rough / (low || 1)), rock: r2(rock / (up || 1)),
    soft: r2(soft), busy: r2(busy), peak: Math.round(peak), sharpAt: sharp, spot, warm: r2(warm / n2 / 128), vivid: r2(vivid / n2), petals: r2(vMid / (nMid || 1) - (vivid - vMid) / (n2 - nMid || 1)), mirror: r2(mir),
    layers: r2(clamp(Math.min(Math.abs(m[0] - m[1]), Math.abs(m[1] - m[2])) / 28) * 0.6 + clamp(Math.abs(m[0] - m[2]) / 60) * 0.4),
    // a small, high, compact blown-out patch: the sun, not a failed exposure
    sun: { share: r2(sun / n2), x: r2(sunX / (sun || 1) / w), y: r2(sunY / (sun || 1) / h), size: r2(sd) },
    D: D.map(v => Math.round(v)), lo: p2, mid: p50, hi: p98,
  };
}
export const isSun = s => !!s && s.share > 0.001 && s.share < 0.14 && s.y < 0.58 && s.size < 0.42;

// A veil over the whole picture: nothing really dark, nothing really bright, no crisp detail.
export const isHazy = (st, n) => !!n && n.lo > 58 && n.hi - n.lo < 112 && n.peak < 34 && n.mid < 215 && !(st.mean < 1.5);

export const trunky = st => ((st.longH ?? 0) > 0.03 ? 0 : clamp(((st.longV ?? 0) - 0.08) / 0.12) * clamp(((st.wob ?? 0) - 4.2) / 0.6));

// Scores 0–1 per kind of nature. st = image statistics with .nature filled in.
export function natureScores(st, hz) {
  const n = st.nature, z = {};
  if (!n) return z;
  const sky = st.skyOpen ?? 0, flat = clamp(1 - n.rock / 0.3), veg = n.greenLow + n.leaf;
  // trunks: many upright edges that sway, and nothing level (walls run dead straight)
  const trunks = trunky(st);
  // one sharp thing against a blurred background, or a flower's colour in the middle
  z.closeup = Math.max(clamp((n.soft - 0.45) / 0.3) * clamp((n.peak - 8) / 10) * clamp(1.25 - n.busy), clamp((n.petals - 0.14) / 0.2), n.petals > -0.2 ? clamp((n.vivid - 0.5) / 0.2) * 0.7 : 0) * (hz?.line ? 0.2 : 1) * clamp((0.62 - sky) / 0.3);
  z.snow = clamp((n.snow - 0.3) / 0.3) * Math.max(clamp((n.snowL / (n.hi || 1) - 0.66) / 0.14), clamp((n.snowL - 165) / 25));
  z.coast = clamp((n.water - 0.18) / 0.3) * (hz ? 1 : 0.75) * (1 - 0.6 * z.snow);
  z.forest = clamp((0.42 - sky) / 0.25) * clamp((n.busy - 0.45) / 0.3) * Math.max(clamp((veg - 0.12) / 0.3), trunks) * (hz?.line ? 0.5 : 1) * (1 - 0.8 * z.closeup);
  z.desert = clamp((n.sand - 0.3) / 0.35) * clamp(1 - veg / 0.5) * (1 - 0.7 * z.coast) * (1 - trunks) * (1 - 0.8 * z.closeup);
  z.alpine = clamp((n.rock - 0.12) / 0.25) * clamp(sky / 0.15) * clamp(0.35 + veg / 0.35) * (1 - z.snow) * (1 - 0.8 * z.coast) * (1 - 0.7 * z.desert);
  z.meadow = clamp((veg - 0.25) / 0.35) * clamp((sky - 0.15) / 0.3) * (0.35 + 0.65 * flat) * (1 - 0.6 * z.alpine) * (1 - 0.8 * z.closeup);
  for (const k in z) z[k] = r2(z[k]);
  return z;
}
export function natureOf(z) {
  const o = Object.keys(z).sort((a, b) => z[b] - z[a]);
  return o.length && z[o[0]] >= 0.3 ? o[0] : null;
}
