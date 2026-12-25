// Small shared helpers: DOM, storage, toasts, sheets, sound, icons, safe decode.
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const lerp = (a, b, t) => a + (b - a) * t;
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
export const nextFrame = () => new Promise(r => requestAnimationFrame(r));
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const store = {
  get(k, d) { try { const v = localStorage.getItem('lens:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('lens:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

// toBlob returns null when iOS runs out of canvas memory; surface that as an error.
export function canvasToBlob(c, type = 'image/jpeg', q = 0.95) {
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Image encode failed'))), type, q));
}

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}
// Frees a canvas's backing store right away (iOS keeps it until GC otherwise).
export const freeCanvas = c => { if (c && c.width) { c.width = 1; c.height = 1; } };

// iOS Safari's hard per-canvas limit is 16.7 MP; we stay a little under it.
export const MAX_PIXELS = 16e6;

// Decodes a Blob into a drawable no larger than maxPixels. Huge photos (48 MP)
// are downscaled during decode where createImageBitmap supports it, so we never
// hold two full-size copies. <img> fallback honours EXIF orientation on iOS.
export async function decodeImage(blob, maxPixels = MAX_PIXELS) {
  const dims = await imageDims(blob).catch(() => null);
  if (dims && dims.w * dims.h > maxPixels && 'createImageBitmap' in window) {
    const s = Math.sqrt(maxPixels / (dims.w * dims.h));
    try {
      const bmp = await createImageBitmap(blob, { resizeWidth: Math.round(dims.w * s), resizeHeight: Math.round(dims.h * s), resizeQuality: 'high' });
      if (bmp.width * bmp.height <= maxPixels * 1.05) return bmp;
      bmp.close?.();
    } catch { /* fall through */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight;
    if (w * h <= maxPixels) return img;
    const s = Math.sqrt(maxPixels / (w * h)), c = makeCanvas(w * s, h * s);
    const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
export const dimsOf = img => [img.naturalWidth || img.width, img.naturalHeight || img.height];

// For editing: a fully decoded ImageBitmap. An <img> decoded from a blob URL
// can be dropped by iOS under memory pressure and then draws as nothing (a
// black preview); a bitmap stays decoded until we close it. EXIF orientation
// is applied; if this browser can't, the <img> path (which honours it) is used.
export async function decodeBitmap(blob, maxPixels = MAX_PIXELS) {
  const dims = await imageDims(blob).catch(() => null);
  if (dims && 'createImageBitmap' in window) {
    const s = Math.min(1, Math.sqrt(maxPixels / (dims.w * dims.h)));
    try {
      const opts = { imageOrientation: 'from-image' };
      if (s < 1) Object.assign(opts, { resizeWidth: Math.round(dims.w * s), resizeHeight: Math.round(dims.h * s), resizeQuality: 'high' });
      const bmp = await createImageBitmap(blob, opts);
      // orientation applied? (sides match the header's orientation-corrected aspect)
      if ((bmp.width >= bmp.height) === (dims.w >= dims.h) && bmp.width * bmp.height <= maxPixels * 1.05) return bmp;
      bmp.close();
    } catch { /* fall through */ }
  }
  return decodeImage(blob, maxPixels);
}

// Reads pixel size (orientation-corrected) from JPEG/PNG headers without decoding.
export async function imageDims(blob) {
  const b = new DataView(await blob.slice(0, 256 * 1024).arrayBuffer());
  if (b.getUint32(0) === 0x89504e47) return { w: b.getUint32(16), h: b.getUint32(20) };
  if (b.getUint16(0) !== 0xffd8) return null;
  let o = 2, orient = 1, w = 0, h = 0;
  while (o + 9 < b.byteLength) {
    if (b.getUint8(o) !== 0xff) { o++; continue; }
    const m = b.getUint8(o + 1), len = b.getUint16(o + 2);
    if (m === 0xe1 && b.getUint32(o + 4) === 0x45786966) orient = exifOrientation(b, o + 10) || 1;
    if ((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) {
      h = b.getUint16(o + 5); w = b.getUint16(o + 7); break;
    }
    o += 2 + len;
  }
  if (!w) return null;
  return orient >= 5 ? { w: h, h: w } : { w, h };
}
function exifOrientation(b, t) {
  try {
    const le = b.getUint16(t) === 0x4949;
    const n = b.getUint16(t + b.getUint32(t + 4, le), le), d = t + b.getUint32(t + 4, le) + 2;
    for (let i = 0; i < n; i++) if (b.getUint16(d + i * 12, le) === 0x0112) return b.getUint16(d + i * 12 + 8, le);
  } catch { /* malformed */ }
  return 1;
}

let toastTimer;
export function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
export const hideToast = () => $('#toast').classList.remove('show');

// Waits on `p`; if it takes longer than 150 ms a small spinner appears, so the
// screen never looks frozen. Nested calls share one spinner.
let busyCount = 0, busyTimer = 0;
export async function withSpinner(p) {
  const el = $('#busy');
  if (busyCount++ === 0) busyTimer = setTimeout(() => el.classList.add('on'), 150);
  try { return await p; } finally {
    if (--busyCount === 0) { clearTimeout(busyTimer); el.classList.remove('on'); }
  }
}

// Native-feeling taps: pressed state on pointerdown (not on click), and a
// guard against accidental double-fires of the same button.
export function installTapFeel() {
  document.addEventListener('touchstart', () => {}, { passive: true }); // lets :active work on iOS
  const PRESS = 'button, [role=button], .cell, .preset, .tool-chip';
  let pressed = null;
  const release = () => { pressed?.classList.remove('pressed'); pressed = null; };
  document.addEventListener('pointerdown', e => {
    const b = e.target.closest?.(PRESS);
    if (!b || b.disabled) return;
    release(); pressed = b; b.classList.add('pressed');
  }, { passive: true, capture: true });
  for (const ev of ['pointerup', 'pointercancel', 'dragstart']) document.addEventListener(ev, release, { passive: true, capture: true });
  document.addEventListener('pointermove', e => {
    if (pressed && e.buttons === 0) release();
  }, { passive: true });
  // a second click on the same button within 250 ms is a bounce, not a request
  let lastEl = null, lastAt = 0;
  document.addEventListener('click', e => {
    const b = e.target.closest?.('button');
    if (!b || b.dataset.repeat !== undefined || b.closest('[data-repeat]')) return;
    const now = performance.now();
    if (b === lastEl && now - lastAt < 250) { e.stopImmediatePropagation(); e.preventDefault(); return; }
    lastEl = b; lastAt = now;
  }, true);
}

// Bottom sheet. `build(sheetEl, close)` fills it; resolves with whatever close() is given.
let closeCurrent = null;
let sheetToken = 0;
export function openSheet(build) {
  closeCurrent?.(undefined);
  const sheet = $('#sheet'), scrim = $('#scrim');
  return new Promise(resolve => {
    const token = ++sheetToken;
    const close = v => {
      if (closeCurrent !== close) return;
      closeCurrent = null;
      scrim.onclick = null;
      resolve(v);
      // slide out (transform/opacity only), then clear — unless a new sheet opened meanwhile
      sheet.classList.add('out'); scrim.classList.add('out');
      setTimeout(() => {
        if (token !== sheetToken) return;
        sheet.hidden = true; scrim.hidden = true;
        sheet.classList.remove('out'); scrim.classList.remove('out');
        sheet.replaceChildren();
      }, 220);
    };
    closeCurrent = close;
    sheet.classList.remove('out'); scrim.classList.remove('out');
    sheet.replaceChildren();
    sheet.hidden = false; scrim.hidden = false;
    scrim.onclick = () => close(undefined);
    build(sheet, close);
  });
}

// Bottom snackbar with one action, gone after `ms`.
let snackTimer = 0;
export function snack(text, action, fn, ms = 5000) {
  const s = $('#snack');
  s.innerHTML = `<span></span><button></button><i></i>`;
  s.firstChild.textContent = text;
  const b = s.querySelector('button'); b.textContent = action;
  const hide = () => { s.classList.remove('show'); clearTimeout(snackTimer); };
  b.onclick = () => { hide(); fn(); };
  s.style.setProperty('--ms', `${ms}ms`);
  s.classList.remove('show'); void s.offsetWidth; s.classList.add('show');
  clearTimeout(snackTimer); snackTimer = setTimeout(hide, ms);
}
export const hideSnack = () => { clearTimeout(snackTimer); $('#snack')?.classList.remove('show'); };

export function confirmSheet(title, message, okLabel = 'Delete', danger = true) {
  return openSheet((s, close) => {
    s.innerHTML = `<h2></h2><p></p><div class="btns"><button class="btn ${danger ? 'danger' : 'primary'}" data-ok></button><button class="btn" data-cancel>Cancel</button></div>`;
    s.querySelector('h2').textContent = title;
    s.querySelector('p').textContent = message;
    s.querySelector('[data-ok]').textContent = okLabel;
    s.querySelector('[data-ok]').onclick = () => close(true);
    s.querySelector('[data-cancel]').onclick = () => close(false);
  });
}

export function askText(title, { value = '', placeholder = '', ok = 'Save' } = {}) {
  return openSheet((s, close) => {
    s.innerHTML = `<h2></h2><input class="text-in" maxlength="40"><div class="btns"><button class="btn primary" data-ok></button><button class="btn" data-cancel>Cancel</button></div>`;
    s.querySelector('h2').textContent = title;
    const input = s.querySelector('input');
    Object.assign(input, { value, placeholder });
    s.querySelector('[data-ok]').textContent = ok;
    const submit = () => { const v = input.value.trim(); if (v) close(v); };
    s.querySelector('[data-ok]').onclick = submit;
    input.onkeydown = e => { if (e.key === 'Enter') submit(); };
    s.querySelector('[data-cancel]').onclick = () => close(null);
    setTimeout(() => input.focus(), 50);
  });
}

// Tap vs double-tap on touch, without relying on dblclick (unreliable on iOS).
export function onTaps(el, { single, double, delay = 280 } = {}) {
  let last = 0, timer = 0, lx = 0, ly = 0;
  el.addEventListener('pointerup', e => {
    const now = performance.now();
    const near = Math.hypot(e.clientX - lx, e.clientY - ly) < 40;
    if (double && now - last < delay && near) {
      clearTimeout(timer); last = 0;
      double(e);
      return;
    }
    last = now; lx = e.clientX; ly = e.clientY;
    if (single) {
      if (double) { clearTimeout(timer); timer = setTimeout(() => single(e), 0); }
      else single(e);
    }
  });
}

export function fmtDate(ms, withTime = true) {
  const d = new Date(ms);
  const date = d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return withTime ? `${date} · ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}` : date;
}
export const fmtBytes = n => (n > 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(0)} MB` : `${Math.round(n / 1e3)} KB`);
export const stamp = (ms = Date.now()) => {
  const d = new Date(ms), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

// Hands files to the iOS share sheet (Save Image / Save to Files / Instagram);
// falls back to downloads on desktop. If rendering took long enough that iOS
// no longer counts the tap as a gesture, asks for one more tap.
// 'done': the share sheet reported completion. 'downloaded': handed to the
// browser's downloads. false: closed, cancelled or failed. Nothing is ever
// announced as saved before the share sheet has finished.
async function tryShare(files) {
  try { await navigator.share({ files }); return 'done'; }
  catch (e) { return e.name === 'AbortError' ? 'cancelled' : e.name === 'NotAllowedError' || e.name === 'InvalidStateError' ? 'gesture' : 'failed'; }
}
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export async function shareFiles(list, { title = 'Ready to save', note = '', doneText = 'Done. Your copy stays in Lens' } = {}) {
  // two shots from the same second would share a name and replace each other
  const names = new Map(), files = list.map(f => {
    const n = (names.get(f.name) || 0) + 1; names.set(f.name, n);
    return n === 1 ? f : new File([f], f.name.replace(/(\.\w+)$/, `_${n}$1`), { type: f.type, lastModified: f.lastModified });
  });
  if (navigator.canShare?.({ files })) {
    let r = await tryShare(files);
    hideToast();
    if (r === 'gesture') { // preparing took longer than the tap lasts: one more tap opens the share sheet
      r = (await openSheet((s, close) => {
        s.innerHTML = `<h2></h2><p></p><div class="btns"><button class="btn primary"></button><button class="btn">Cancel</button></div>`;
        s.querySelector('h2').textContent = title;
        const [go, cancel] = s.querySelectorAll('button'), p = s.querySelector('p');
        p.textContent = note || `${files.length} file${files.length > 1 ? 's' : ''} ready. ${isIOS ? `Choose “Save ${files.length > 1 ? files.length + ' Images' : 'Image'}” to put ${files.length > 1 ? 'them' : 'it'} in Apple Photos.` : 'Choose where to save.'}`;
        go.textContent = 'Save';
        go.onclick = async () => {
          go.disabled = true;
          const x = await tryShare(files);
          go.disabled = false;
          if (x === 'gesture') p.textContent = 'The phone didn’t open the share sheet. Tap Save once more.'; else close(x);
        };
        cancel.onclick = () => close('cancelled');
      })) || 'cancelled';
    }
    if (r === 'done') { toast(doneText, 2200); return 'done'; }
    if (r === 'cancelled') { toast('Not saved. The photo is still in Lens', 2200); return false; }
    if (isIOS) { toast('Sharing failed. The photo is still in Lens; try again', 3000); return false; }
  }
  for (const [i, f] of files.entries()) {
    if (i) await sleep(350); // browsers drop downloads that start all at once
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f); a.download = f.name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  toast(files.length > 1 ? `Download started: ${files.length} files` : 'Download started');
  return 'downloaded';
}

// ---- synthesized shutter sound (no audio files) ----
let ac;
function audio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ac) {
    // 'ambient' lets the iPhone silent switch mute it, like other polite web audio.
    if (navigator.audioSession) navigator.audioSession.type = 'ambient';
    ac = new AC();
  }
  if (ac.state === 'suspended') ac.resume();
  return ac;
}
export function primeAudio() { try { audio(); } catch { /* optional */ } }
export function shutterSound() {
  try {
    const a = audio();
    if (!a) return;
    const t0 = a.currentTime;
    const click = (t, freq, gain) => {
      const len = 0.05, buf = a.createBuffer(1, Math.floor(a.sampleRate * len), a.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / d.length, 4);
      const src = a.createBufferSource(); src.buffer = buf;
      const bp = a.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = freq; bp.Q.value = 0.9;
      const g = a.createGain(); g.gain.value = gain;
      src.connect(bp).connect(g).connect(a.destination);
      src.start(t);
    };
    click(t0, 3200, 0.9);
    click(t0 + 0.07, 1900, 0.6);
  } catch { /* audio is optional */ }
}

// ---- icons (original line set, 24×24) ----
const P = {
  flip: '<path d="M4 9a8 8 0 0 1 14.3-3.3M20 15a8 8 0 0 1-14.3 3.3"/><path d="M18.5 2.5v3.6h-3.6M5.5 21.5v-3.6h3.6"/>',
  grid: '<rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/><path d="M9.2 3.5v17M14.8 3.5v17M3.5 9.2h17M3.5 14.8h17"/>',
  timer: '<circle cx="12" cy="13" r="7.5"/><path d="M12 13V9.2M9.5 2.8h5"/>',
  burst: '<rect x="7.5" y="7.5" width="12" height="12" rx="2"/><path d="M4.5 15.5v-9a2 2 0 0 1 2-2h9"/>',
  frame: '<path d="M4 8.5V5.5a1.5 1.5 0 0 1 1.5-1.5h3M15.5 4h3A1.5 1.5 0 0 1 20 5.5v3M20 15.5v3a1.5 1.5 0 0 1-1.5 1.5h-3M8.5 20h-3A1.5 1.5 0 0 1 4 18.5v-3"/><path d="M12 8.5l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1z"/>',
  pose: '<circle cx="12" cy="4.6" r="2"/><path d="M6 9.5l6-1.3 6 1.3M12 8.2v6.3M12 14.5l-3.2 6.5M12 14.5l3.2 6.5"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.2"/><circle cx="12" cy="7.9" r=".6" fill="currentColor"/>',
  pro: '<rect x="3" y="6.5" width="18" height="13" rx="2.5"/><path d="M8.5 6.5l1.4-2.2h4.2l1.4 2.2"/><circle cx="12" cy="13" r="3.6"/>',
  more: '<circle cx="6" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18" cy="12" r="1.3"/>',
  heart: '<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.2a4.3 4.3 0 0 1 7.5 2.6C19.5 15.4 12 20 12 20z"/>',
  trash: '<path d="M4.5 6.5h15M9.5 6.5V4.5h5v2M6.5 6.5l1 13h9l1-13M10 10.5v6M14 10.5v6"/>',
  share: '<path d="M12 3.5v11M8 7.5l4-4 4 4"/><path d="M8.5 11H6.5v9.5h11V11h-2"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  undo: '<path d="M8.5 6.5L4.5 10.5l4 4"/><path d="M4.5 10.5h10a5 5 0 0 1 0 10h-3"/>',
  redo: '<path d="M15.5 6.5l4 4-4 4"/><path d="M19.5 10.5h-10a5 5 0 0 0 0 10h3"/>',
  compare: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M12 2.5v19"/><path d="M12 4.5h6.5a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H12z" fill="currentColor" stroke="none" opacity=".35"/>',
  rotate: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 3.5v4h4"/>',
  mirror: '<path d="M12 3v18M9 6L3.5 18H9zM15 6l5.5 12H15z"/>',
  auto: '<path d="M12 4l1.6 4.4L18 10l-4.4 1.6L12 16l-1.6-4.4L6 10l4.4-1.6z"/><path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  arrowL: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  arrowR: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  arrowU: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  arrowD: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  zoomIn: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5l4.5 4.5M10.5 7.5v6M7.5 10.5h6"/>',
  zoomOut: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5l4.5 4.5M7.5 10.5h6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  person: '<circle cx="12" cy="7.5" r="3.5"/><path d="M5 20.5a7 7 0 0 1 14 0"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/>',
  moon: '<path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z"/>',
  lock: '<rect x="5" y="11" width="14" height="9.5" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  unlock: '<rect x="5" y="11" width="14" height="9.5" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.7-1.5"/>',
  level: '<path d="M3 12h4M17 12h4M8 12h8"/><circle cx="12" cy="12" r="2.2"/>',
  wand: '<path d="M4 20L15 9M13.5 7.5l3 3"/><path d="M18 3v3M16.5 4.5h3M20.5 9v2M19.5 10h2M9 3.5v2M8 4.5h2"/>',
  history: '<path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v4h4M12 8v4.5l3 2"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/>',
  album: '<rect x="3.5" y="6.5" width="17" height="13" rx="2"/><path d="M6 4h12M3.5 15l4.5-4 4 3.5 3-2.5 5.5 4.5"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  sort: '<path d="M7 4v16M3.5 16.5L7 20l3.5-3.5M17 20V4M13.5 7.5L17 4l3.5 3.5"/>',
  box: '<path d="M4 7.5l8-4 8 4v9l-8 4-8-4z"/><path d="M4 7.5l8 4 8-4M12 11.5v9"/>',
  download: '<path d="M12 3.5v12M7.5 11l4.5 4.5 4.5-4.5M4.5 20h15"/>',
  upload: '<path d="M12 16V4M7.5 8.5L12 4l4.5 4.5M4.5 20h15"/>',
  tree: '<path d="M12 3.5l5 7h-2.5l4 6h-13l4-6H7z"/><path d="M12 16.5v4"/>',
  brush: '<path d="M19.5 4.5l-9 9M9 13.5c-2.5 0-4 1.5-4 4 0 1.2-.8 2-1.5 2.5 3.5.5 7-1 7-4.5z"/>',
  radial: '<circle cx="12" cy="12" r="8" stroke-dasharray="2.5 2.5"/><circle cx="12" cy="12" r="3.5"/>',
  linear: '<path d="M3 8h18M3 16h18" /><path d="M12 4v16" stroke-dasharray="2 2.5"/>',
  hist: '<path d="M3.5 20h17"/><path d="M5 20v-4M8 20v-8M11 20v-11M14 20v-7M17 20v-5M20 20v-2"/>',
  ev: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17" /><path d="M7 12h3M8.5 10.5v3M14 12h3"/>',
  zebra: '<rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/><path d="M3.5 12L12 3.5M3.5 19L19 3.5M10 20.5L20.5 10"/>',
  bolt: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6z"/>',
  boltOff: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6z"/><path d="M4 4l16 16"/>',
  chevU: '<path d="M6 14.5l6-6 6 6"/>',
  chevD: '<path d="M6 9.5l6 6 6-6"/>',
  star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.9z"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5l4.5 4.5"/>',
  offline: '<path d="M6.5 18.5a4.5 4.5 0 0 1-.4-9 6 6 0 0 1 11.6-1A4.5 4.5 0 0 1 17.5 18.5z"/><path d="M9.5 13.5l2 2 3.5-3.5"/>',
  guide: '<path d="M4 8.5V6a2 2 0 0 1 2-2h2.5M15.5 4H18a2 2 0 0 1 2 2v2.5M20 15.5V18a2 2 0 0 1-2 2h-2.5M8.5 20H6a2 2 0 0 1-2-2v-2.5"/><rect x="8.5" y="8.5" width="7" height="7" rx="1.5"/>',
  guideOff: '<path d="M4 8.5V6a2 2 0 0 1 2-2h2.5M15.5 4H18a2 2 0 0 1 2 2v2.5M20 15.5V18a2 2 0 0 1-2 2h-2.5M8.5 20H6a2 2 0 0 1-2-2v-2.5"/><path d="M4 4l16 16"/>',
  snap: '<rect x="7.5" y="7.5" width="9" height="9" rx="1.5"/><path d="M3 3l3.5 3.5M21 3l-3.5 3.5M3 21l3.5-3.5M21 21l-3.5-3.5"/>',
  unsnap: '<rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/><path d="M9 9L6 6m0 3V6h3M15 9l3-3m0 3V6h-3M9 15l-3 3m0-3v3h3M15 15l3 3m0-3v3h-3"/>',
  hand: '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 11.5V4a1.5 1.5 0 0 1 3 0v7.5M14 11.5V5.5a1.5 1.5 0 0 1 3 0V14a6 6 0 0 1-6 6h-.5a6 6 0 0 1-4.9-2.6L3.8 14.2a1.5 1.5 0 0 1 2.4-1.8L8 14.5"/>',
  cropSmart: '<path d="M6 2.5V16a2 2 0 0 0 2 2h13.5M2.5 6H16a2 2 0 0 1 2 2v13.5"/><path d="M11 8.2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
  filters: '<circle cx="9" cy="10" r="5"/><circle cx="15" cy="10" r="5"/><circle cx="12" cy="15" r="5"/>',
  frameIc: '<rect x="3.5" y="3.5" width="17" height="17" rx="1.5"/><rect x="7.5" y="7.5" width="9" height="7" rx=".5"/>',
  sticker: '<path d="M20 12.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h6.5z"/><path d="M20 12.5L12.5 20v-5.5a2 2 0 0 1 2-2z"/><path d="M8.5 13.5q2 2 4 0"/><path d="M9 9h.01M14 9h.01"/>',
  textT: '<path d="M5 6V4.5h14V6M12 4.5V19.5M9 19.5h6"/>',
  sparkle: '<path d="M10 3.5l1.6 4.4 4.4 1.6-4.4 1.6L10 15.5l-1.6-4.4L4 9.5l4.4-1.6z"/><path d="M17.5 14l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
  aspect: '<rect x="6.5" y="3" width="11" height="18" rx="2"/><path d="M3 8.5v7M21 8.5v7"/>',
  eyedrop: '<path d="M14.5 5.5l4 4M16.5 3.5a2.1 2.1 0 0 1 3 3l-2 2-3-3z"/><path d="M14.5 7.5L6 16v2.5h2.5L17 10"/>',
  cropOff: '<path d="M6 2.5V16a2 2 0 0 0 2 2h13.5M2.5 6H16a2 2 0 0 1 2 2v13.5"/><path d="M9.5 9.5l5 5M14.5 9.5l-5 5"/>',
};
export const icon = (name, cls = 'i') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[name] || ''}</svg>`;
