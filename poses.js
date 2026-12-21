// Pose guides: original silhouette templates defined as joints (image-left
// side = "l"), rendered as SVG, and matched against live pose landmarks.
const T = {
  lean:    { name: 'Lean',    head: [.30, .075], neck: [.30, .16], ls: [.21, .19], rs: [.39, .19], le: [.17, .33], lw: [.18, .47], re: [.47, .29], rw: [.37, .41], lh: [.25, .50], rh: [.36, .49], lk: [.26, .72], la: [.27, .95], rk: [.38, .71], ra: [.45, .94] },
  pockets: { name: 'Pockets', head: [.30, .075], neck: [.30, .16], ls: [.21, .19], rs: [.39, .19], le: [.15, .33], lw: [.22, .46], re: [.45, .33], rw: [.38, .46], lh: [.25, .50], rh: [.35, .50], lk: [.24, .72], la: [.23, .95], rk: [.36, .72], ra: [.37, .95] },
  stride:  { name: 'Stride',  head: [.31, .075], neck: [.31, .16], ls: [.22, .19], rs: [.40, .19], le: [.16, .31], lw: [.19, .43], re: [.45, .32], rw: [.49, .44], lh: [.26, .50], rh: [.36, .50], lk: [.20, .71], la: [.13, .94], rk: [.38, .70], ra: [.44, .95] },
  reach:   { name: 'Reach',   head: [.30, .20], neck: [.30, .28], ls: [.22, .31], rs: [.38, .31], le: [.14, .17], lw: [.08, .04], re: [.46, .17], rw: [.52, .04], lh: [.25, .60], rh: [.35, .60], lk: [.24, .79], la: [.23, .97], rk: [.36, .79], ra: [.37, .97] },
  crossed: { name: 'Crossed', head: [.30, .075], neck: [.30, .16], ls: [.21, .19], rs: [.39, .19], le: [.16, .33], lw: [.35, .31], re: [.44, .33], rw: [.25, .31], lh: [.25, .50], rh: [.35, .50], lk: [.23, .72], la: [.20, .95], rk: [.37, .72], ra: [.40, .95] },
  sit:     { name: 'Sit',     head: [.30, .20], neck: [.30, .29], ls: [.21, .32], rs: [.39, .32], le: [.15, .45], lw: [.24, .55], re: [.45, .45], rw: [.36, .55], lh: [.24, .74], rh: [.36, .74], lk: [.20, .52], rk: [.40, .52], la: [.22, .90], ra: [.38, .90] },
};
export const POSES = Object.entries(T).map(([id, t]) => ({ id, ...t }));

const LIMBS = [['ls', 'le', 'lw'], ['rs', 're', 'rw'], ['lh', 'lk', 'la'], ['rh', 'rk', 'ra']];

export function figureSVG(t, viewBox = '-0.24 -0.06 1.08 1.12') {
  const pt = k => t[k].map(v => v.toFixed(3)).join(',');
  const torso = `M${pt('ls')}L${pt('rs')}L${pt('rh')}L${pt('lh')}Z`;
  const limbs = LIMBS.map(l => `M${l.map(pt).join('L')}`).join('') + `M${pt('neck')}L${pt('head')}`;
  const layer = (cls, w, r) => `<g class="${cls}" stroke-width="${w}"><path d="${torso}" fill="currentColor"/><path d="${limbs}" fill="none"/><circle cx="${t.head[0]}" cy="${t.head[1]}" r="${r}" fill="currentColor"/></g>`;
  return `<svg viewBox="${viewBox}" preserveAspectRatio="xMidYMid meet" aria-hidden="true"><g stroke-linecap="round" stroke-linejoin="round">${layer('fo', 0.072, 0.072)}${layer('ff', 0.05, 0.062)}</g></svg>`;
}

// Segments compared by direction; both side assignments are tried so mirrored
// or back-facing subjects still match.
const SEGS = [['ls', 'le'], ['le', 'lw'], ['rs', 're'], ['re', 'rw'], ['lh', 'lk'], ['lk', 'la'], ['rh', 'rk'], ['rk', 'ra'], ['ls', 'rs']];
const SWAP = k => (k[0] === 'l' ? 'r' + k.slice(1) : k[0] === 'r' ? 'l' + k.slice(1) : k);

// pts: subject.pts from framing.buildSubject (view units). Returns 0–100 or null.
export function poseMatch(t, pts) {
  if (!pts) return null;
  const run = swap => {
    let sum = 0, n = 0;
    for (const [a, b] of SEGS) {
      const pa = pts[swap ? SWAP(a) : a], pb = pts[swap ? SWAP(b) : b];
      if (!pa || !pb || pa.v < 0.5 || pb.v < 0.5) continue;
      const ta = Math.atan2(t[b][1] - t[a][1], t[b][0] - t[a][0]);
      const sa = Math.atan2(pb.y - pa.y, pb.x - pa.x);
      sum += ((1 + Math.cos(sa - ta)) / 2) ** 2; n++;
    }
    return n >= 5 ? sum / n : null;
  };
  // Subject joints are named by the person's side; template by image side.
  const a = run(true), b = run(false);
  if (a == null && b == null) return null;
  return Math.round(Math.max(a ?? 0, b ?? 0) * 100);
}
