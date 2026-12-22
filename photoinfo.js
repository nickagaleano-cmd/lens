// Photo info panel (viewer › ⓘ or swipe up). Shows only real data: EXIF from
// imported / Pro Capture files, and the camera track's own settings for photos
// taken in Lens. Anything the file or camera didn't report says "Not available".
import { $, esc, openSheet } from './util.js';
const fmtBytes = n => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`);
import { getOriginal, savePhoto } from './db.js';
import { normalizeEdits, DEFAULT_EDITS } from './gl.js';
import { LIGHT, COLOR, DETAIL, EFFECTS, PORTRAIT, presetName } from './presets.js';
import { readExif, fmtShutter, fmtAperture } from './exif.js';
import { styleName } from './styles.js';

const NA = '<span class="na">Not available</span>';
const FORMATS = { 'image/jpeg': 'JPEG', 'image/png': 'PNG', 'image/heic': 'HEIF (HEIC)', 'image/heif': 'HEIF', 'image/webp': 'WebP', 'image/avif': 'AVIF', 'image/gif': 'GIF' };
const KNOWN_RATIOS = [[4, 3], [3, 4], [3, 2], [2, 3], [16, 9], [9, 16], [1, 1], [4, 5], [5, 4], [2.39, 1], [21, 9]];

export function aspectLabel(w, h) {
  const r = w / h;
  for (const [a, b] of KNOWN_RATIOS) if (Math.abs(r - a / b) / (a / b) < 0.012) return `${a}:${b}`;
  return r >= 1 ? `${r.toFixed(2)}:1` : `1:${(1 / r).toFixed(2)}`;
}
const mpOf = (w, h) => { const mp = (w * h) / 1e6; return mp >= 9.5 ? `${Math.round(mp)} MP` : `${mp.toFixed(1)} MP`; };
const sign = v => (v > 0 ? `+${Math.round(v)}` : `${Math.round(v)}`);

// Human list of what's been changed from the original.
export function editList(rec) {
  const e = normalizeEdits(rec.edits), D = DEFAULT_EDITS, out = [];
  if (e.preset) out.push(`Filter: ${presetName(e.preset)} ${e.strength}%`);
  for (const [k, label] of [...LIGHT, ...COLOR, ...DETAIL, ...EFFECTS, ...PORTRAIT]) if (e[k] && e[k] !== D[k]) out.push(`${label} ${k === 'sharpness' || k === 'nr' || k === 'grain' || k === 'fade' || k === 'bokeh' ? Math.round(e[k]) : sign(e[k])}`);
  if (JSON.stringify(e.curves) !== JSON.stringify(D.curves)) out.push('Tone curve');
  if (e.hsl.some(t => t.some(Boolean))) out.push('Color mixer (HSL)');
  if (e.split.shs || e.split.mhs || e.split.his || e.split.ghs) out.push('Color grading');
  if (e.masks.length) out.push(`${e.masks.length} local adjustment${e.masks.length > 1 ? 's' : ''}`);
  const g = e.geo, c = g.crop;
  if (c.w < 0.999 || c.h < 0.999) out.push('Cropped');
  if (Math.abs(g.straighten) >= 0.05) out.push(`Straightened ${g.straighten > 0 ? '+' : ''}${g.straighten.toFixed(1)}°`);
  if (g.rot) out.push(`Rotated ${g.rot * 90}°`);
  if (g.flip) out.push('Flipped');
  if (e.frame?.id && e.frame.id !== 'none') out.push(`Frame: ${e.frame.id.replace(/^\w/, m => m.toUpperCase())}`);
  if (Object.entries(e.fx || {}).some(([k, v]) => v && !['duoPair', 'motionDir'].includes(k))) out.push('Creative effects');
  if (e.size?.id && e.size.id !== 'orig') out.push(`Size: ${e.size.id === 'post' ? 'Instagram post 4:5' : e.size.id === 'story' ? 'Story 9:16' : e.size.id}`);
  const st = (e.layers || []).filter(l => l.type !== 'text').length, tx = (e.layers || []).filter(l => l.type === 'text').length;
  if (st) out.push(`${st} sticker${st > 1 ? 's' : ''}`);
  if (tx) out.push(`${tx} text layer${tx > 1 ? 's' : ''}`);
  return out;
}

export async function showInfo(rec) {
  const m = rec.meta || {};
  const blob = await getOriginal(rec.id).catch(() => null);
  // photos imported before Lens read EXIF: read it now, once, from the stored original file
  if (m.imported && m.exif === undefined && blob) {
    m.exif = await readExif(blob);
    rec.meta = m;
    savePhoto(rec).catch(() => {});
  }
  const x = m.exif || {}, tr = m.track || {};
  const type = blob?.type || m.file?.type || '';
  // true size of the stored file (very large photos are edited at a reduced size, see importOne)
  let W = rec.w, H = rec.h;
  const turned = x.orientation >= 5, fw = m.file?.w || (turned ? x.h : x.w), fh = m.file?.h || (turned ? x.w : x.h);
  if (m.imported && fw * fh > W * H * 1.02 && Math.abs(fw / fh - W / H) < 0.02) { W = fw; H = fh; }
  const d = new Date(x.wall || rec.created); // EXIF: the clock time where the photo was taken
  const captured = !m.imported;
  const source = m.source === 'pro' ? 'Pro Capture · iPhone Camera' : captured ? (m.view === 'people' ? 'Taken in Lens · AUTO People' : m.view === 'landscape' ? 'Taken in Lens · AUTO Landscape' : m.view === 'auto' || m.scene ? 'Taken in Lens · AUTO' : m.night ? 'Taken in Lens · Night' : 'Taken in Lens') : 'Imported from Photos';

  // camera (front/back) and lens/zoom — only from real records
  let camera = null, lensTxt = null;
  if (captured) {
    camera = m.facing === 'user' ? 'Front' : m.facing === 'environment' ? 'Back' : null;
    const parts = [];
    if (tr.label && tr.label.length < 48 && !/\S{25,}/.test(tr.label)) parts.push(esc(tr.label)); // e.g. "Back Camera"; skip machine ids
    else if (m.lens) parts.push(m.lens === 'ultra' ? 'Ultra wide' : 'Wide');
    if (m.zoom) parts.push(`${+m.zoom.toFixed(1)}× zoom`);
    lensTxt = parts.join(' · ') || null;
  } else if (x.lens || x.focal35) {
    if (/front/i.test(x.lens || '')) camera = 'Front';
    else if (/back|rear/i.test(x.lens || '')) camera = 'Back';
    lensTxt = [x.lens && esc(x.lens), x.focal35 && `${x.focal35} mm equivalent`].filter(Boolean).join(' · ');
  }
  const device = x.make || x.model ? esc([x.make, x.model?.startsWith(x.make || '\u0000') ? x.model.slice(x.make.length).trim() : x.model].filter(Boolean).join(' ')) : captured ? 'Lens web camera' : null;

  // exposure data: EXIF first, else what the camera track reported
  const iso = x.iso || tr.iso, exp = x.exposure || tr.exposure;
  const wb = x.wb || (tr.whiteBalanceMode ? (tr.whiteBalanceMode === 'continuous' ? 'Auto' : 'Locked') + (tr.colorTemperature ? ` · ${Math.round(tr.colorTemperature)} K` : '') : null);
  const flash = x.flash ? x.flash.text : captured && m.flash ? { off: 'Off', torch: 'Torch (rear light)', screen: 'Screen flash', unavailable: 'Requested — not supported here' }[m.flash] : null;
  const cell = (label, val) => `<div class="ic"><small>${label}</small><b>${val ?? NA}</b></div>`;

  const edits = editList(rec);
  const st = rec.edits?.autoStyle;
  const proc = m.source === 'pro' ? 'Processed by the iPhone Camera app' : !captured ? 'As imported' : m.processing === 'enhanced' ? 'Enhanced · auto tone, sharpening, noise reduction (editable)' : 'Natural · no app processing';

  openSheet((s, close) => {
    s.innerHTML = `<div class="info-sheet">
      <div class="info-head"><b>${d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</b>
        <small>${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} · ${source}</small></div>
      <div class="info-card">
        <div class="ih"><div><b>${device ?? 'Camera not recorded'}</b><small>${lensTxt ?? (captured ? '' : 'Lens: not available')}</small></div>${type ? `<span class="fmt">${esc(FORMATS[type] || type.split('/')[1]?.toUpperCase() || '?')}</span>` : ''}</div>
        <div class="ir">${mpOf(W, H)} · ${W} × ${H}${blob ? ` · ${fmtBytes(blob.size)}` : ''}</div>
        <div class="igrid">
          ${cell('ISO', iso ? `ISO ${Math.round(iso)}` : null)}
          ${cell('Shutter', exp ? fmtShutter(exp) : null)}
          ${cell('Aperture', x.fnumber ? fmtAperture(x.fnumber) : null)}
          ${cell('Focal length', x.focal ? `${+x.focal.toFixed(2)} mm` : null)}
          ${cell('White balance', wb)}
          ${cell('Flash', flash)}
        </div>
      </div>
      <div class="info-card rows">
        <div class="row"><span>${m.imported && !x.wall ? 'File date' : 'Date & time'}</span><b>${d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</b></div>
        <div class="row"><span>Resolution</span><b>${W} × ${H}</b></div>
        <div class="row"><span>Megapixels</span><b>${((W * H) / 1e6).toFixed(1)} MP</b></div>
        ${W !== rec.w ? `<div class="row"><span>Edited copies</span><b>up to ${mpOf(rec.w, rec.h)}</b></div>` : ''}
        <div class="row"><span>File size</span><b>${blob ? fmtBytes(blob.size) : NA}</b></div>
        <div class="row"><span>Aspect ratio</span><b>${aspectLabel(W, H)}</b></div>
        <div class="row"><span>Format</span><b>${type ? esc(FORMATS[type] || type) : NA}</b></div>
        <div class="row"><span>Camera</span><b>${camera ?? NA}</b></div>
        <div class="row"><span>Lens / zoom</span><b>${lensTxt ?? NA}</b></div>
        ${captured && tr.w ? `<div class="row"><span>Camera stream</span><b>${tr.w} × ${tr.h}${tr.fps ? ` · ${Math.round(tr.fps)} fps` : ''}</b></div>` : ''}
        ${x.bias != null ? `<div class="row"><span>Exposure bias</span><b>${x.bias > 0 ? '+' : ''}${x.bias} EV</b></div>` : ''}
        ${x.software ? `<div class="row"><span>Software</span><b>${esc(x.software)}</b></div>` : ''}
      </div>
      <div class="info-card rows">
        <div class="row"><span>Processing</span><b>${proc}</b></div>
        <div class="row"><span>Auto Edit style</span><b>${st?.id ? `${esc(styleName(st.id))} · ${Math.round(st.strength)}%` : '<span class="na">None</span>'}</b></div>
        <div class="row col"><span>Edits applied</span>${edits.length ? `<div class="tags">${edits.map(t => `<i>${esc(t)}</i>`).join('')}</div>` : '<b class="na">None — this is the original</b>'}</div>
      </div>
      <p class="tool-note">${captured ? 'Photos from a web camera carry no lens EXIF: ISO, shutter, aperture and focal length appear only when the camera reports them. For full camera data use Pro Capture.' : x.make ? 'Camera data read from the photo file’s EXIF.' : 'This file has no camera (EXIF) data — common for screenshots, downloads and edited copies.'}</p>
      <div class="btns"><button class="btn" data-x>Done</button></div></div>`;
    $('[data-x]', s).onclick = () => close();
  });
}
