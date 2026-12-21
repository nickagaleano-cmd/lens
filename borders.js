// Borders are drawn on a 2D canvas around the edited image. All sizes are
// proportional to the image so preview and export look identical.
import { makeCanvas, fmtDate } from './util.js';
import { presetName, ADJUST } from './presets.js';

const MAX_AREA = 16.7e6; // iOS Safari canvas limit

function idNumber(id = '', mod = 36) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (h % mod) + 1;
}

const sign = v => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v);
export function settingsLine(e) {
  const short = { brightness: 'Bri', whites: 'Wht', blacks: 'Blk', texture: 'Tex', exposure: 'EV', contrast: 'Con', highlights: 'Hi', shadows: 'Sh', warmth: 'Warm', tint: 'Tint', saturation: 'Sat', vibrance: 'Vib', sharpness: 'Sharp', grain: 'Grain', vignette: 'Vig', fade: 'Fade', clarity: 'Clar', dehaze: 'Haze', nr: 'NR' };
  const parts = ADJUST.filter(([k]) => e[k]).map(([k]) => (k === 'exposure' ? `EV ${e[k] > 0 ? '+' : '−'}${Math.abs(e[k] / 50).toFixed(1)}` : `${short[k]} ${sign(e[k])}`));
  const extra = [];
  if (e.curves && Object.values(e.curves).some(c => c.length > 2 || c[0][1] !== 0 || c[1][1] !== 1)) extra.push('Curves');
  if (e.hsl?.some(t => t.some(Boolean))) extra.push('HSL');
  if (e.masks?.length) extra.push(`${e.masks.length} mask${e.masks.length > 1 ? 's' : ''}`);
  if (e.bokeh) extra.push(`Blur ${e.bokeh}`);
  return [...parts.slice(0, 5), ...extra].join(' · ') || 'No adjustments';
}

// dims: real pixel size of the edited image (preview renders are smaller).
export function compose(src, e, rec, dims = [src.width, src.height]) {
  const b = e.border || 'none';
  if (b === 'none') return src;
  const W = src.width, H = src.height, u = Math.min(W, H), L = Math.max(W, H);
  let pad; // top, right, bottom, left
  if (b === 'white' || b === 'black') { const p = L * 0.04; pad = [p, p, p, p]; }
  else if (b === 'polaroid') { const p = u * 0.06; pad = [p, p, u * 0.27, p]; }
  else if (b === 'film') { const t = u * 0.13, s = u * 0.035; pad = [t, s, t, s]; }
  else { const p = u * 0.05; pad = [p, p, u * 0.22, p]; } // specs
  const cw = W + pad[1] + pad[3], ch = H + pad[0] + pad[2];
  const k = Math.min(1, Math.sqrt(MAX_AREA / (cw * ch)));
  const c = makeCanvas(cw * k, ch * k), g = c.getContext('2d');
  g.scale(k, k);
  g.imageSmoothingQuality = 'high';
  const bg = { white: '#fbfbf8', black: '#0a0a0a', polaroid: '#f3f0e8', film: '#100e0c', specs: '#fbfbf8' }[b];
  g.fillStyle = bg; g.fillRect(0, 0, cw, ch);

  if (b === 'film') drawFilm(g, W, H, u, pad, rec);
  g.drawImage(src, pad[3], pad[0], W, H);

  if (b === 'polaroid') {
    g.strokeStyle = 'rgba(0,0,0,0.08)'; g.lineWidth = Math.max(1, u * 0.002);
    g.strokeRect(pad[3], pad[0], W, H);
    g.fillStyle = '#8b867c';
    g.font = `italic ${u * 0.04}px Georgia, 'Times New Roman', serif`;
    g.textAlign = 'right'; g.textBaseline = 'middle';
    g.fillText(fmtDate(rec.created, false), pad[3] + W - u * 0.01, pad[0] + H + pad[2] * 0.5);
  }
  if (b === 'specs') drawSpecs(g, W, H, u, pad, e, rec, dims);
  return c;
}

function drawFilm(g, W, H, u, pad, rec) {
  const [t, s] = pad;
  const holeW = u * 0.032, holeH = u * 0.048, gap = u * 0.072, r = u * 0.008;
  g.fillStyle = '#e7e1d4';
  const cw = W + 2 * s;
  for (const band of [0, t + H]) {
    const y = band + (band ? t * 0.58 : t * 0.42) - holeH / 2;
    for (let x = gap / 2; x < cw - holeW; x += gap) roundRect(g, x, y, holeW, holeH, r);
  }
  const n = idNumber(rec.id);
  g.fillStyle = '#e8963a';
  g.font = `600 ${u * 0.026}px ui-monospace, Menlo, monospace`;
  g.textBaseline = 'middle';
  g.textAlign = 'left';
  g.fillText('LENS 400', s + u * 0.02, t * 0.86);
  g.textAlign = 'right';
  g.fillText(`▸ ${n}`, s + W - u * 0.02, t * 0.86);
  g.textAlign = 'center';
  g.fillText(`${n}      ${n}A`, s + W / 2, t + H + t * 0.14);
}

function drawSpecs(g, W, H, u, pad, e, rec, dims) {
  const m = rec.meta || {};
  const x0 = pad[3], x1 = pad[3] + W, y0 = pad[0] + H;
  const band = pad[2];
  g.textBaseline = 'alphabetic';
  g.fillStyle = '#151515';
  g.font = `700 ${u * 0.045}px -apple-system, "SF Pro Display", system-ui, sans-serif`;
  g.textAlign = 'left';
  const title = e.preset ? `Lens · ${presetName(e.preset)} ${e.strength}` : 'Lens';
  g.fillText(title, x0, y0 + band * 0.36);
  g.textAlign = 'right';
  g.font = `500 ${u * 0.03}px -apple-system, system-ui, sans-serif`;
  g.fillText(fmtDate(rec.created), x1, y0 + band * 0.36);
  g.textAlign = 'left';
  g.fillStyle = '#6d6a64';
  g.font = `500 ${u * 0.028}px ui-monospace, Menlo, monospace`;
  const cam = m.imported ? 'IMPORTED' : `${m.facing === 'user' ? 'FRONT' : 'BACK'}${m.lens === 'ultra' ? ' ULTRA WIDE' : ''}`;
  const zoom = m.zoom ? `${(+m.zoom).toFixed(1)}×` : '—';
  g.fillText(`${zoom} · ${m.aspect || 'free'} · ${dims[0]}×${dims[1]} · ${cam}`, x0, y0 + band * 0.6);
  g.fillText(settingsLine(e).toUpperCase(), x0, y0 + band * 0.8);
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); g.fill();
}
