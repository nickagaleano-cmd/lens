// Text helpers for frames that print photo details (Specs, film edge numbers).
// The frames themselves are drawn by creative.js.
import { presetName, ADJUST } from './presets.js';

export { presetName };
export function idNumber(id = '', mod = 36) {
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
