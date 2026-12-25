// Lens — app shell + camera screen. Library/editor/render code is loaded on
// demand (and prefetched when idle) so the camera is up as fast as possible.
import { $, $$, clamp, icon, toast, withSpinner, installTapFeel, store, uid, canvasToBlob, decodeImage, decodeBitmap, openSheet, shutterSound, primeAudio, makeCanvas, freeCanvas, sleep, onTaps } from './util.js';
import { Camera, DemoSource } from './camera.js';
import { Framer } from './framing.js';
import { MODES, MODE, iou } from './score.js';
import { aesthetic, aestheticAll, aestheticReady, stopAesthetic, warmAesthetic } from './aesthetic.js';
import { POSES, figureSVG, poseMatch } from './poses.js';
import { initVision, visionStatus, onVisionStatus, call, stopVision, visionBroken, segmentPerson, checkEyes, warmFace, burstSharpness, faceCrops, checkFaces, toBitmap } from './vision.js';
import { AutoPilot, sceneName, GOOD } from './autopilot.js';
import { queueScore, whenIdle } from './photoscore.js';
import { Level } from './level.js';
import { diag, dlog, dset } from './diag.js';
import { installDebugTaps } from './debug.js';
import { latestPhoto, checkDb, getOriginal, getPreview, addPhoto, savePhoto, putMask, pack, unpack, deletePhotos } from './db.js';

// ============================================================ settings (remembered)
const RATIOS = { '3:4': 3 / 4, '1:1': 1, '4:5': 4 / 5, '9:16': 9 / 16, '16:9': 16 / 9 };
const RATIO_KEYS = Object.keys(RATIOS);
const GRIDS = ['off', 'thirds', 'golden', 'center'];
const TIMERS = [0, 3, 10];
const DEFAULTS = { view: 'photo', autoMode: 'people', pack: 'auto', autoShoot: true, autoKeepAll: false, autoDebug: false, flash: 'off', tray: false, ratioPrev: '3:4', mode: 'auto', ratio: '3:4', grid: 'thirds', timer: 0, burst: false, autoCap: false, level: true, sound: true, maxRes: true, processing: 'natural', hist: false, zebra: false, facing: 'environment', zoom: 1, ev: 0, guide: true, bias: {} };
const S = Object.fromEntries(Object.entries(DEFAULTS).map(([k, v]) => [k, store.get(k, v)]));
// The mode wheel. PEOPLE and LANDSCAPE are the two AUTO modes: the AI recognises
// the scene, frames and zooms, coaches, and shoots by itself. Photo, Portrait and
// Square pick a framing mode (and Square a ratio).
const VIEWS = [{ id: 'people', label: 'People', auto: true }, { id: 'landscape', label: 'Landscape', auto: true }, { id: 'photo', label: 'Photo' }, { id: 'portrait', label: 'Portrait' }, { id: 'square', label: 'Square' }];
const isAutoView = v => v === 'people' || v === 'landscape';
if (!isAutoView(S.autoMode)) S.autoMode = 'people';
if (S.view === 'smart' || S.view === 'auto') S.view = S.autoMode; // the single AUTO became two modes: open the one used last
if (!VIEWS.some(v => v.id === S.view)) S.view = 'photo';
const modeFor = v => (v === 'portrait' ? 'portrait' : 'auto');
const isAuto = () => isAutoView(S.view);
const pilot = new AutoPilot(S.autoMode);
S.mode = modeFor(S.view);
if (S.view === 'square') S.ratio = '1:1';
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
S.pose = null;
const save = k => store.set(k, S[k]);

const video = $('#video'), stage = $('#stage'), vf = $('#viewfinder'), overlay = $('#overlay'), octx = overlay.getContext('2d');
const cam = new Camera(video);
cam.maxRes = S.maxRes;
cam.facing = S.facing; cam.zoom = S.zoom;
const framer = new Framer();
framer.bias = S.bias[S.mode] || null;
const params = new URLSearchParams(location.search);
if (params.get('demo')) cam.demo = new DemoSource(params.get('demo'), { still: params.has('still'), dx: +params.get('dx') || 0, dy: +params.get('dy') || 0, ds: +params.get('ds') || 1, shake: +params.get('shake') || 0, dim: +params.get('dim') || 1, hwZoom: params.has('hwzoom'), tilt: +params.get('tilt') || 0, hd: params.has('hd') });

let F = { x: 0, y: 0, w: 1, h: 1 };   // viewfinder rect in CSS px
let screen = 'camera';
let camRunning = false, camEver = false, camStarting = null, camStartedAt = 0;
let softEv = 0, hwEv = 0;             // exposure bias: software (as an edit) or real (camera)

// ============================================================ lazy modules
let libMod = null, editor = null;
const api = { show, openEditor, refreshThumb, screen: () => screen, openRefs: () => openRefs() };
// Memoise the promise (not the module) so a prefetch racing a tap can't init twice.
// A failure is not remembered: the next tap tries again.
const lib = () => (libMod ||= import('./library.js').then(m => { m.initLibrary(api); return m; }).catch(e => { libMod = null; throw e; }));
// The one way into the library (thumbnail, menu, start screen, settings). It
// doesn't need the camera or the AI; if its code can't load, the stand-alone
// recovery page shows the photos instead.
const openLib = () => withSpinner((async () => {
  let L;
  try { L = await lib(); } catch (e) { dlog('error', 'library failed to load', e); window.__lensFail('library'); return; }
  await L.openLibrary();
})());
const renderMod = () => import('./render.js');
const glMod = () => import('./gl.js');
const sceneMod = () => import('./scene.js');
let refs = null, refsMod = null; // reference packs (refs.js), loaded when LANDSCAPE opens
const loadRefsMod = () => (refsMod ||= import('./refs.js').then(async m => { await m.loadRefs(); return (refs = m); }).catch(e => { refsMod = null; throw e; }));

async function openEditor(rec) {
  const [{ Editor }, img] = await withSpinner(Promise.all([import('./editor.js'), getOriginal(rec.id).then(b => decodeBitmap(b))]));
  editor ||= new Editor({
    onDone: async (r, changed) => {
      if (changed) {
        toast('Saving…', 4000);
        const { makeDerived } = await renderMod();
        const { preview, thumb } = await makeDerived(r);
        r.thumb = await pack(thumb);
        r.editedAt = Date.now();
        await savePhoto(r, preview);
        toast('Saved — original kept, re-edit anytime', 1800);
        refreshThumb();
      }
      show('viewer');
      (await lib()).refreshViewer(r);
    },
    onCancel: () => show('viewer'),
  });
  show('editor');
  await withSpinner(editor.open(structuredClone(rec), img));
}

// ============================================================ boot
$('#flip').innerHTML = icon('flip');
$('#wb-lock').innerHTML = icon('unlock');
$('#offline-pill').innerHTML = `${icon('offline')}<span>Offline ready</span>`;
installTapFeel();
installDebugTaps();
document.addEventListener('gesturestart', e => e.preventDefault());
document.addEventListener('dblclick', e => e.preventDefault(), { passive: false });
// no long-press menus (except in text fields)
document.addEventListener('contextmenu', e => { if (!e.target.closest('input, textarea')) e.preventDefault(); });
// "haptic" feedback: a quick visual pulse on every camera button (plus a buzz where supported)
document.addEventListener('pointerdown', e => {
  const b = e.target.closest('#camera button');
  if (!b) return;
  b.classList.remove('pulse'); void b.offsetWidth; b.classList.add('pulse');
  navigator.vibrate?.(8);
}, { passive: true });
addEventListener('resize', () => requestAnimationFrame(layout));

// Ask iOS not to evict photos (home-screen apps are usually granted this).
navigator.storage?.persist?.().catch(() => {});

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // Updates: a new version downloads in the background (only changed files) and
  // waits. Right after launch it's applied at once; later a banner offers
  // "Update available — tap to refresh", so nothing changes mid-edit.
  const hadController = !!navigator.serviceWorker.controller, launchedAt = performance.now();
  const apply = w => { try { sessionStorage.setItem('lens:updated', '1'); } catch { /* private mode */ } w.postMessage({ type: 'skipWaiting' }); };
  const offer = w => {
    if (!hadController || !w) return;
    if (performance.now() - launchedAt < 4000 && screen === 'camera') { apply(w); return; }
    const b = $('#update-banner');
    b.hidden = false;
    b.onclick = () => { b.hidden = true; apply(w); };
  };
  navigator.serviceWorker.register('sw.js').then(reg => {
    if (reg.waiting) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w); });
    });
  }).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController) location.reload(); });
  navigator.serviceWorker.addEventListener('message', ({ data }) => { if (data?.type === 'status') onOfflineStatus(data); });
  navigator.serviceWorker.startMessages?.();
  navigator.serviceWorker.ready.then(r => r.active?.postMessage({ type: 'status' }));
}
// First open: full-screen check that the offline download finished ("Ready offline ✓"),
// with the Add to Home Screen steps when opened in a browser tab.
// Opened from a link for the first time: the camera (and its permission question)
// waits until the person has gone past the install screen.
let intro = false;
const introDone = isStandalone() ? Promise.resolve() : (async () => {
  try { const m = await import('./first-launch.js'); if (m.firstVisit()) { intro = !params.get('demo'); await m.firstLaunch(); } }
  catch { /* never in the way */ }
  intro = false;
})();
let offline = { complete: false, version: '' }, pendingReload = false;
function onOfflineStatus(d) {
  offline = d;
  dset('version', `${d.version || 'not cached'}${d.complete ? ' (offline ✓)' : ''}`);
  if (d.complete && store.get('offlineShown') !== d.version) {
    store.set('offlineShown', d.version);
    if (isStandalone()) toast('Ready offline ✓', 2000);
  }
}

// ============================================================ layout
const laidOut = { w: 0, h: 0 };
function layout() {
  const CW = stage.clientWidth, CH = stage.clientHeight;
  laidOut.w = CW; laidOut.h = CH;
  const safeT = safeTop();
  const ctrlH = $('#controls').offsetHeight;
  const R = RATIOS[S.ratio];
  const topH = Math.max(safeT, 20) + $('#topbar').offsetHeight - Math.max(safeT, 0);
  const region = S.ratio === '9:16'
    ? { x: 0, y: 0, w: CW, h: CH }
    : { x: 0, y: topH, w: CW, h: CH - ctrlH - topH };
  let fw = region.w, fh = fw / R;
  if (fh > region.h) { fh = region.h; fw = fh * R; }
  F = { x: (CW - fw) / 2, y: region.y + (region.h - fh) / 2, w: fw, h: fh };
  const prevF = vf.dataset.f ? JSON.parse(vf.dataset.f) : null;
  Object.assign(vf.style, { left: `${F.x}px`, top: `${F.y}px`, width: `${F.w}px`, height: `${F.h}px` });
  vf.dataset.f = JSON.stringify(F);
  if (prevF && Math.abs(prevF.w - F.w) + Math.abs(prevF.h - F.h) + Math.abs(prevF.y - F.y) > 2) {
    // animate the size change on the GPU: start at the old box, glide to the new one
    vf.style.transition = 'none';
    vf.style.transform = `translate(${prevF.x - F.x}px, ${prevF.y - F.y}px) scale(${prevF.w / F.w}, ${prevF.h / F.h})`;
    void vf.offsetWidth;
    vf.style.transition = 'transform .3s var(--ease)';
    vf.style.transform = '';
  }
  vf.style.boxShadow = S.ratio === '9:16' ? 'none' : '';
  Object.assign(video.style, { left: `${F.x + F.w / 2}px`, top: `${F.y + F.h / 2}px`, width: `${F.w}px`, height: `${F.h}px` });
  const dpr = Math.min(devicePixelRatio || 1, 3);
  overlay.width = Math.round(CW * dpr); overlay.height = Math.round(CH * dpr);
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const topY = Math.max(F.y, safeT) + 12;
  $('#hint').style.top = `${topY}px`;
  $('#pose-match').style.top = `${topY + 44}px`;
  Object.assign($('#ev-badge').style, { top: `${topY}px`, right: `${CW - F.x - F.w + 12}px` });
  Object.assign($('#hist').style, { top: `${topY + 84}px`, left: `${F.x + 10}px` });
  Object.assign($('#offline-pill').style, { top: `${topY}px`, left: `${F.x + 10}px` });
  const zoomY = Math.min(F.y + F.h, CH - ctrlH) - 58;
  $('#zoom-pills').style.top = `${zoomY}px`;
  // framing tools sit bottom-right, in easy reach of the right thumb
  Object.assign($('#frame-tools').style, { top: `${zoomY - 58}px`, right: `${CW - F.x - F.w + 10}px` });
  Object.assign($('#res-badge').style, { top: `${zoomY + 9}px`, left: `${F.x + 10}px` });
  Object.assign($('#pack-chip').style, { top: `${zoomY - 38}px`, left: `${F.x + 10}px` });
  $('#pose-picker').style.bottom = `${ctrlH}px`;
  zebraCanvas = null;
  drawGrid();
  applyVideoTransform();
}

// env(safe-area-inset-top) can't be read from a custom property, so measure it.
let probe;
function safeTop() {
  if (!probe) {
    probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;top:0;left:0;width:0;visibility:hidden;pointer-events:none;height:env(safe-area-inset-top,0px)';
    document.body.append(probe);
  }
  return probe.offsetHeight;
}

function drawGrid() {
  const L = (x1, y1, x2, y2) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
  let s = '';
  if (S.grid === 'thirds') s = L(33.33, 0, 33.33, 100) + L(66.67, 0, 66.67, 100) + L(0, 33.33, 100, 33.33) + L(0, 66.67, 100, 66.67);
  else if (S.grid === 'golden') { const a = 38.2, b = 61.8; s = L(a, 0, a, 100) + L(b, 0, b, 100) + L(0, a, 100, a) + L(0, b, 100, b); }
  else if (S.grid === 'center') s = L(50, 0, 50, 100) + L(0, 50, 100, 50) + L(47, 50, 53, 50);
  $('#grid').innerHTML = s;
}

function applyVideoTransform() {
  // pan is in screen px before digital zoom; the mirror flips first, so pan stays screen-oriented
  video.style.transform = `translate(-50%, -50%) scale(${cam.digital}) translate(${cam.panX}px, ${cam.panY}px)${cam.mirrored ? ' scaleX(-1)' : ''}`;
  video.style.filter = softEv ? `brightness(${Math.pow(2, softEv).toFixed(3)})` : '';
}

// screen ↔ video pixel mapping (object-fit: cover + digital zoom + pan + mirror).
// The <video> box is the photo frame F (not the whole screen), so the frame
// shows — and the shutter saves — the camera's full picture at 1× (a 3:4
// frame on a 3:4 sensor uses every pixel), like the iPhone Camera app.
// A view state { dz, px, py } can be passed to map for a zoom other than the live one.
const vcen = () => [F.x + F.w / 2, F.y + F.h / 2];
function vgeom(v = { dz: cam.digital, px: cam.panX, py: cam.panY }) {
  const CW = stage.clientWidth, CH = stage.clientHeight, VW = video.videoWidth, VH = video.videoHeight;
  const s0 = Math.max(F.w / VW, F.h / VH), [cx, cy] = vcen();
  return { CW, CH, VW, VH, s0, cx, cy, dz: v.dz, px: v.px, py: v.py, s: s0 * v.dz, m: cam.mirrored ? -1 : 1 };
}
function screenToVideo(X, Y, g = vgeom()) { return [g.VW / 2 + (g.m * ((X - g.cx) / g.dz - g.px)) / g.s0, g.VH / 2 + ((Y - g.cy) / g.dz - g.py) / g.s0]; }
function videoToScreen(x, y, g = vgeom()) { return [g.cx + g.dz * (g.m * (x - g.VW / 2) * g.s0 + g.px), g.cy + g.dz * ((y - g.VH / 2) * g.s0 + g.py)]; }
// Keep a digital pan inside the camera's picture for zoom dz.
function clampPan(dz, px, py) {
  // the <video> box is the frame F (object-fit: cover), so only that part of the picture can be shown
  const g = vgeom({ dz, px, py }), hx = Math.min(g.VW * g.s0, F.w) / 2, hy = Math.min(g.VH * g.s0, F.h) / 2;
  const lo = (a, h) => a / dz - h;
  return [
    clamp(px, lo(F.x + F.w - g.cx, hx), (F.x - g.cx) / dz + hx),
    clamp(py, lo(F.y + F.h - g.cy, hy), (F.y - g.cy) / dz + hy),
  ];
}
// Screen = centre + Z·content + dig·pan (Z = total zoom, dig = digital part).
const viewState = () => ({ Z: cam.zoom, dig: cam.digital, px: cam.panX, py: cam.panY });
// Box in view units under view state a → same content under view state b.
function remapBox(box, a, b) {
  const [VCX, VCY] = vcen();
  const toC = (X, Y) => [(X - VCX - a.dig * a.px) / a.Z, (Y - VCY - a.dig * a.py) / a.Z];
  const toS = (cx, cy) => [VCX + b.Z * cx + b.dig * b.px, VCY + b.Z * cy + b.dig * b.py];
  const [c0x, c0y] = toC(F.x + box.x * F.h, F.y + box.y * F.h), [c1x, c1y] = toC(F.x + (box.x + box.w) * F.h, F.y + (box.y + box.h) * F.h);
  const [x0, y0] = toS(c0x, c0y), [x1, y1] = toS(c1x, c1y);
  return { x: (x0 - F.x) / F.h, y: (y0 - F.y) / F.h, w: (x1 - x0) / F.h, h: (y1 - y0) / F.h };
}
// Runs fn (which changes zoom/pan) and keeps every framing box on the same content.
function changeView(fn) {
  const a = viewState();
  fn();
  const b = viewState();
  if (a.Z !== b.Z || a.px !== b.px || a.py !== b.py) { framer.remap(box => remapBox(box, a, b)); result = null; lastSend = 0; }
}
function captureRect(v) {
  const g = vgeom(v);
  const [ax, ay] = screenToVideo(F.x, F.y, g), [bx, by] = screenToVideo(F.x + F.w, F.y + F.h, g);
  const x = clamp(Math.min(ax, bx), 0, g.VW), y = clamp(Math.min(ay, by), 0, g.VH);
  return { x, y, w: Math.min(Math.abs(bx - ax), g.VW - x), h: Math.min(Math.abs(by - ay), g.VH - y) };
}

// ============================================================ camera lifecycle
async function startCamera(facing = cam.facing) {
  if (camStarting) return camStarting;
  const relock = cam.wbLocked && facing === cam.facing ? cam.wbTemp : null; // white balance was locked: lock it again at the same value
  const me = (async () => {
    await null; // so `me` is set before anything below can fail
    try {
      if (!cam.demo && !navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('nomedia'), { name: window.isSecureContext ? 'NotFoundError' : 'InsecureError' });
      await cam.start(facing, cam.zoom < 1 && facing === 'environment' ? 'ultra' : 'wide');
      await cam.setZoom(facing === 'user' ? Math.max(1, cam.zoom) : cam.zoom);
      if (relock) await cam.setWbLock(true, relock);
      if (camStarting !== me) return; // stopped meanwhile
      snapBase = null; syncFrameTools();
      camRunning = camEver = true;
      camStartedAt = performance.now();
      const st = cam.track?.getSettings?.() || {};
      dset('camera', `${video.videoWidth}×${video.videoHeight} video, track ${st.width || '?'}×${st.height || '?'} @${Math.round(st.frameRate || 0)} fps, ${cam.facing}/${cam.lens}`);
      dlog('camera', 'started ' + diag.state.camera);
      cam.track?.addEventListener('ended', () => healCamera());
      countFrames();
      S.facing = facing; save('facing');
      $('#start').hidden = true;
      video.classList.toggle('mirror', cam.mirrored);
      renderZoomPills();
      layout();
      if (S.ev) setEv(S.ev, false);
      syncEvRow();
      if (wantsVision()) initVision();
      if (isAuto()) warmModels(); // back from the background: the models may have been let go
      syncDeviceControls();
      if (isStandalone()) import('./welcome.js').then(m => m.tour()).catch(() => {});
    } catch (e) {
      if (e?.name === 'Superseded' || camStarting !== me) return; // the app was left, or a newer start took over
      camRunning = false;
      showStart(e);
    } finally {
      if (camStarting === me) camStarting = null;
    }
  })();
  camStarting = me;
  return me;
}
const camLive = () => { const t = cam.track; return camRunning && t?.readyState === 'live' && !t.muted; };
// Back in the app (visibilitychange and pageshow can both fire): one fresh stream.
// start() stops the old tracks, then resolution, zoom, focus, exposure and white balance are set again.
function resumeCamera() {
  if (intro || screen !== 'camera' || document.hidden || camStarting || camLive()) return;
  heals = 0; stalls = 0;
  startCamera();
}
// Only show buttons that apply to this device's cameras.
async function syncDeviceControls() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    $('#flip').hidden = !cam.demo && cams.length < 2;
  } catch { /* keep defaults */ }
}

function stopCamera() {
  cam.stop(); camStarting = null; camRunning = false; // also cancels a start that is still under way
  framer.reset(); zebraMask = null; result = null;
  octx.clearRect(0, 0, overlay.width, overlay.height);
  $('#focus-ring').hidden = true;
}

function showStart(e) {
  if (e?.name === 'NotAllowedError') {
    $('#start-msg').innerHTML = 'Lens needs your camera to take photos. It was blocked — here’s how to turn it back on:';
    import('./welcome.js').then(m => { if (!$('#start .help')) $('#start-msg').insertAdjacentHTML('afterend', m.cameraHelp(isStandalone())); }).catch(() => {});
    $('#start-btn').textContent = 'Try again';
    $('#start').hidden = false;
    return;
  }
  $('#start .help')?.remove();
  $('#start-btn').textContent = 'Turn on camera';
  const msg = {
    NotAllowedError: 'Camera access was blocked. Allow it when asked, or in Settings › Safari › Camera.',
    NotFoundError: 'No camera was found on this device. You can still edit photos from your library.',
    NotReadableError: 'The camera is busy in another app. Close it and try again.',
    InsecureError: 'Lens needs to be opened over HTTPS to use the camera.',
    Stalled: 'The camera stopped. Tap below to turn it back on.',
  }[e?.name] || 'Camera access is needed to take photos.';
  $('#start-msg').textContent = msg;
  $('#start').hidden = false;
}
$('#start-btn').onclick = () => { primeAudio(); enableMotion(); startCamera(); };
$('#start-lib').onclick = openLib;

// Backgrounding: release the camera immediately, cancel timers, resume cleanly.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    if (counting) counting.cancel = true;
    stopCamera();
    stopAesthetic(); aesWarm = false;
  } else {
    // Long background stints: iOS may have reclaimed the worker's GPU contexts.
    if (Date.now() - hiddenAt > 120000) stopVision();
    checkDb(); // iOS may have dropped the photo database meanwhile
    resumeCamera();
    // A Home Screen app resumes rather than reloads: check for an update now.
    navigator.serviceWorker?.getRegistration().then(r => r?.update()).catch(() => {});
  }
});
addEventListener('pagehide', () => stopCamera());
addEventListener('pageshow', e => { if (e.persisted) checkDb(); if (camEver) resumeCamera(); });

// Camera watchdog. iOS can end or freeze the camera stream without any page
// event (a call, Siri, Control Centre, another app, memory pressure) and the
// preview goes black. Frames are counted with requestVideoFrameCallback, the
// one signal Safari reports reliably for a live camera (currentTime isn't).
// Without that signal only a truly ended track triggers a restart, so a
// working camera is never restarted by mistake. After repeated failures the
// "Turn on camera" screen appears instead of a black one.
let vfFrames = 0, vfSeen = false, vfcId = 0, lastFrames = 0, stalls = 0, heals = 0, healing = false;
const hasVFC = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
function countFrames() {
  if (!hasVFC) return;
  if (vfcId) video.cancelVideoFrameCallback(vfcId);
  vfSeen = false;
  const loop = () => { vfFrames++; vfSeen = true; vfcId = video.requestVideoFrameCallback(loop); };
  vfcId = video.requestVideoFrameCallback(loop);
}
async function healCamera() {
  if (healing || camStarting || screen !== 'camera' || document.hidden) return;
  healing = true;
  try {
    stopCamera();
    await sleep(350);
    if (++heals > 3) { showStart({ name: 'Stalled' }); return; }
    await startCamera();
  } finally { healing = false; stalls = 0; }
}
setInterval(() => {
  if (screen !== 'camera' || document.hidden || !camRunning || camStarting || healing) return;
  if (cam.track?.readyState === 'ended') { healCamera(); return; }
  if (video.paused) video.play().catch(() => {});
  if (!vfSeen || performance.now() - camStartedAt < 4000) { lastFrames = vfFrames; return; }
  if (vfFrames === lastFrames) { if (++stalls >= 3) healCamera(); } else { stalls = 0; heals = 0; }
  lastFrames = vfFrames;
}, 1500);
video.addEventListener('pause', () => { if (screen === 'camera' && camRunning && !document.hidden) video.play().catch(() => {}); });

// First tap: unlock audio + ask for motion permission. On touch, iOS only
// counts pointerup/touchend as a user gesture, not pointerdown.
// already allowed before: iOS still wants the request from a tap, but it won't ask again
addEventListener('pointerup', () => { primeAudio(); if ((S.level || isAuto()) && (!needsMotionAsk || store.get('motionAsk', '') === 'granted')) enableMotion(); }, { once: true, capture: true });

// ============================================================ modes
function renderModes() {
  const strip = $('#modes');
  let track = $('.track', strip);
  if (!track) { track = document.createElement('div'); track.className = 'track'; strip.append(track); }
  track.replaceChildren(...VIEWS.map(v => {
    const b = document.createElement('button');
    b.textContent = v.label; b.dataset.view = v.id; b.setAttribute('role', 'tab');
    b.className = v.id === S.view ? 'on' : '';
    b.setAttribute('aria-selected', String(v.id === S.view));
    b.onclick = () => setView(v.id);
    return b;
  }));
  requestAnimationFrame(centerModes);
}
// keep the active label centred under the shutter, like a wheel
function centerModes() {
  const strip = $('#modes'), track = $('.track', strip), on = $('.on', track);
  if (!on) return;
  setWheelX(strip.clientWidth / 2 - (on.offsetLeft + on.offsetWidth / 2));
}
function setView(id) {
  if (id === S.view) return;
  const was = S.view;
  S.view = id; save('view');
  let reframe = false;
  if (id === 'square') { if (S.ratio !== '1:1') S.ratioPrev = S.ratio; S.ratio = '1:1'; reframe = true; }
  else if (was === 'square') { S.ratio = S.ratioPrev && S.ratioPrev !== '1:1' ? S.ratioPrev : '3:4'; reframe = true; }
  save('ratio'); save('ratioPrev');
  applyMode(modeFor(id));
  renderModes();
  if (reframe) { layout(); framer.reset(); }
  if (isAuto() || isAutoView(was)) enterAuto(isAuto());
}
function applyMode(id) {
  if (id !== S.mode) {
    S.mode = id; save('mode');
    framer.reset(); framer.bias = S.bias[id] || null;
    if (wantsVision()) initVision();
    if (id === 'night') toast('Night: hold still — 6 frames are stacked to cut noise', 2500);
  }
  syncChips(); syncFrameTools();
}
// The wheel follows the finger 1:1; on release, momentum decides where it
// lands and it springs to that mode. A tap (no drag) still picks a label.
let wheelX = 0;
{
  const wheel = $('#modes');
  let drag = null, dragged = false;
  wheel.addEventListener('pointerdown', e => {
    drag = { x: e.clientX, y: e.clientY, x0: wheelX, t: performance.now(), lastX: e.clientX, lastT: performance.now(), v: 0, on: false };
    dragged = false;
  });
  wheel.addEventListener('pointermove', e => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    if (!drag.on) {
      if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(e.clientY - drag.y)) return;
      drag.on = true; dragged = true;
      wheel.setPointerCapture(e.pointerId);
      wheel.classList.add('dragging');
    }
    const now = performance.now();
    drag.v = 0.7 * drag.v + 0.3 * ((e.clientX - drag.lastX) / Math.max(1, now - drag.lastT));
    drag.lastX = e.clientX; drag.lastT = now;
    setWheelX(drag.x0 + dx);
  });
  const end = () => {
    if (!drag) return;
    const d = drag; drag = null;
    wheel.classList.remove('dragging');
    if (!d.on) return;
    // land on the label nearest the centre where the finger let go; a quick
    // flick that didn't get past the current mode still moves one step
    const mid = wheel.clientWidth / 2, btns = $$('.track button', wheel);
    let idx = 0, bd = Infinity;
    btns.forEach((b, k) => { const dd = Math.abs(wheelX + b.offsetLeft + b.offsetWidth / 2 - mid); if (dd < bd) { bd = dd; idx = k; } });
    const cur = VIEWS.findIndex(v => v.id === S.view);
    if (idx === cur && Math.abs(d.v) > 0.5) idx = clamp(cur + (d.v < 0 ? 1 : -1), 0, VIEWS.length - 1);
    const best = btns[idx]?.dataset.view || S.view;
    if (best !== S.view) setView(best); else centerModes();
  };
  wheel.addEventListener('pointerup', end);
  wheel.addEventListener('pointercancel', end);
  // a drag that ends on a label must not also count as tapping it
  wheel.addEventListener('click', e => { if (dragged) { e.stopPropagation(); dragged = false; } }, true);
  addEventListener('resize', () => requestAnimationFrame(centerModes));
}
function setWheelX(x) { wheelX = x; $('#modes .track').style.transform = `translateX(${x}px)`; }
function stepMode(d) {
  const i = VIEWS.findIndex(v => v.id === S.view);
  setView(VIEWS[clamp(i + d, 0, VIEWS.length - 1)].id);
}
const framingOn = () => MODE[S.mode].framing !== false;
const guideOn = () => framingOn() && (S.guide || isAuto());
const wantsVision = () => guideOn() || !!S.pose || S.hist || S.zebra;

// ============================================================ chips
function syncChips() {
  $('#c-ratio').textContent = S.ratio;
  const gridLabel = { off: '', thirds: '⅓', golden: 'φ', center: '+' }[S.grid];
  $('#grid-btn').innerHTML = icon('grid') + (gridLabel ? `<span class="sub">${gridLabel}</span>` : '');
  $('#grid-btn').classList.toggle('on', S.grid !== 'off');
  $('#flash-btn').innerHTML = icon(S.flash === 'off' ? 'boltOff' : 'bolt') + (S.flash === 'auto' ? '<span class="sub">A</span>' : '');
  $('#flash-btn').classList.toggle('on', S.flash !== 'off');
  $('#flash-btn').setAttribute('aria-label', `Flash ${S.flash}`);
  $('#tray-btn').innerHTML = icon(S.tray ? 'chevD' : 'chevU');
  $('#tray-btn').setAttribute('aria-expanded', String(S.tray));
  $('#tray-btn').classList.toggle('on', S.tray);
  $('#chips').hidden = !S.tray;
  $('#c-timer').innerHTML = icon('timer') + (S.timer ? `<span class="sub">${S.timer}s</span>` : '');
  $('#c-timer').classList.toggle('on', !!S.timer);
  $('#c-burst').innerHTML = icon('burst');
  $('#c-burst').classList.toggle('on', S.burst);
  $('#c-auto').innerHTML = icon('auto') + '<span class="sub">A</span>';
  $('#c-auto').classList.toggle('on', isAuto() ? S.autoShoot : S.autoCap);
  $('#c-auto').classList.toggle('off', !guideOn());
  const ab = $('#autoshoot-btn');
  ab.classList.toggle('hide', !isAuto());
  ab.classList.toggle('on', S.autoShoot);
  ab.innerHTML = icon('auto') + `<span class="sub">${S.autoShoot ? 'A' : '✕'}</span>`;
  ab.setAttribute('aria-pressed', String(S.autoShoot));
  ab.setAttribute('aria-label', S.autoShoot ? 'Auto-shoot on' : 'Auto-shoot off');
  $('#c-ev').innerHTML = icon('sun') + (Math.abs(curEv()) >= 0.05 ? `<span class="sub">${curEv() > 0 ? '+' : ''}${curEv().toFixed(1)}</span>` : '');
  $('#c-ev').classList.toggle('on', !$('#ev-row').hidden || Math.abs(curEv()) >= 0.05);
  $('#c-pose').innerHTML = icon('pose');
  $('#c-pose').classList.toggle('on', !!S.pose || !$('#pose-picker').hidden);
  $('#c-more').innerHTML = icon('more');
  $('#c-lib').innerHTML = icon('album');
  $('#c-pro').innerHTML = icon('pro') + '<span class="sub">PRO</span>';
  const sh = $('#shutter');
  sh.classList.toggle('burst', S.burst && S.mode !== 'night');
  sh.classList.toggle('timer', !!S.timer && !S.burst);
  sh.classList.toggle('night', S.mode === 'night');
  sh.setAttribute('aria-label', S.mode === 'night' ? 'Take night photo' : S.burst && !isAuto() ? 'Take burst — hold for more' : S.timer && !isAuto() ? `Take photo in ${S.timer} seconds` : 'Take photo');
  if (isAuto()) sh.classList.remove('burst', 'timer');
}
const cycle = (arr, v) => arr[(arr.indexOf(v) + 1) % arr.length];
$('#c-ratio').onclick = () => {
  S.ratio = cycle(RATIO_KEYS.filter(k => k !== '1:1'), S.ratio); save('ratio');
  if (S.view === 'square') { S.view = 'photo'; save('view'); applyMode(modeFor('photo')); renderModes(); }
  syncChips(); layout(); framer.reset();
};
$('#tray-btn').onclick = () => { S.tray = !S.tray; save('tray'); syncChips(); requestAnimationFrame(layout); };
$('#flash-btn').onclick = () => {
  S.flash = cycle(['off', 'auto', 'on'], S.flash); save('flash'); syncChips();
  const rearOnly = S.flash !== 'off' && cam.facing !== 'user' && !cam.hasTorch;
  toast(`Flash ${S.flash}${rearOnly ? ' · works on the front camera; this browser can’t fire the rear flash' : ''}`, rearOnly ? 2600 : 1200);
};
$('#grid-btn').onclick = () => { S.grid = cycle(GRIDS, S.grid); save('grid'); syncChips(); drawGrid(); toast(`Grid: ${S.grid === 'off' ? 'off' : S.grid === 'golden' ? 'golden ratio' : S.grid}`, 1200); };
$('#c-timer').onclick = () => { S.timer = cycle(TIMERS, S.timer); save('timer'); syncChips(); toast(S.timer ? `Timer: ${S.timer}s` : 'Timer off', 1200); };
$('#c-burst').onclick = () => { S.burst = !S.burst; save('burst'); syncChips(); toast(S.burst ? 'Burst on — tap for 5, hold for more. Lens picks the best.' : 'Burst off', 1800); };
$('#c-auto').onclick = () => {
  if (isAuto()) { toggleAutoShoot(); return; }
  if (!guideOn()) { toast(framingOn() ? 'Turn the framing guide on to use auto-capture' : 'Auto-capture works in the framing modes', 2500); return; }
  S.autoCap = !S.autoCap; save('autoCap'); syncChips();
  toast(S.autoCap ? 'Auto-capture: shoots when the box turns green and you hold still' : 'Auto-capture off', 2400);
};
$('#c-ev').onclick = () => { $('#ev-row').hidden = !$('#ev-row').hidden; syncEvRow(); syncChips(); requestAnimationFrame(layout); };
$('#c-pose').onclick = () => {
  const p = $('#pose-picker');
  p.hidden = !p.hidden;
  syncChips();
  if (!p.hidden) initVision();
};
$('#c-more').onclick = () => openSettings();
$('#c-lib').onclick = openLib;
// Pro Capture: the iPhone's own Camera app (full sensor resolution, Apple's
// processing, real EXIF) through the file picker; the photo comes straight back
// into Lens. Lens's camera is released first so the system camera can use it.
function proCapture() {
  if (camRunning) stopCamera();
  const inp = $('#pro-in');
  const back = () => {
    removeEventListener('focus', back); inp.removeEventListener('cancel', back);
    setTimeout(() => { if (screen === 'camera' && !camRunning && !document.hidden) startCamera(); }, 600);
  };
  addEventListener('focus', back); inp.addEventListener('cancel', back);
  inp.click();
}
$('#c-pro').onclick = proCapture;
$('#pro-in').onchange = async e => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) { if (screen === 'camera' && !camRunning) startCamera(); return; }
  await withSpinner((async () => (await lib()).importPro(f))());
};

// ============================================================ pose guides
function renderPosePicker() {
  const p = $('#pose-picker');
  p.replaceChildren();
  for (const pose of [{ id: null, name: 'None' }, ...POSES]) {
    const b = document.createElement('button');
    b.className = S.pose === pose.id ? 'on' : '';
    b.innerHTML = (pose.id ? figureSVG(pose) : icon('close')) + `<span>${pose.name}</span>`;
    b.onclick = () => {
      S.pose = pose.id;
      $('#pose-ghost').innerHTML = pose.id ? figureSVG(pose) : '';
      $('#pose-match').hidden = true;
      renderPosePicker();
      syncChips();
    };
    p.append(b);
  }
}

// ============================================================ zoom
function zoomLevels() {
  if (cam.facing === 'user') return [1];
  return cam.minZoom < 1 ? [0.5, 1, 2] : [1, 2];
}
const fmtZ = z => (z < 1 ? '.' + Math.round(z * 10) : Number.isInteger(+z.toFixed(1)) ? String(Math.round(z)) : z.toFixed(1));
function renderZoomPills() {
  const levels = zoomLevels();
  let active = levels[0];
  for (const L of levels) if (cam.zoom >= L - 0.04) active = L;
  $('#zoom-pills').replaceChildren(...levels.map(L => {
    const b = document.createElement('button');
    const on = L === active;
    b.className = on ? 'on' : '';
    b.textContent = on ? `${fmtZ(cam.zoom)}×` : fmtZ(L);
    b.setAttribute('aria-label', `Zoom ${L}×`);
    b.onclick = async () => {
      if (zoomDragged) return;
      const a = viewState();
      await cam.setZoom(L); snapBase = null;
      const v = viewState();
      framer.remap(box => remapBox(box, a, v)); result = null; lastSend = 0;
      S.zoom = cam.zoom; save('zoom'); renderZoomPills(); applyVideoTransform(); syncFrameTools();
    };
    return b;
  }));
}

// drag sideways across the pills for fine zoom (like the Camera app's dial)
let zDrag = null, zoomDragged = false;
const zp = $('#zoom-pills');
zp.addEventListener('pointerdown', e => { zDrag = { x: e.clientX, z: cam.zoom, moved: false, before: viewState() }; zoomDragged = false; });
zp.addEventListener('pointermove', e => {
  if (!zDrag) return;
  const dx = e.clientX - zDrag.x;
  if (!zDrag.moved) {
    if (Math.abs(dx) < 8) return;
    zDrag.moved = zoomDragged = true;
    zp.setPointerCapture(e.pointerId);
    zp.classList.add('dragging');
  }
  const z = clamp(zDrag.z * Math.pow(2, dx / 110), cam.lens === 'ultra' ? 0.5 : 1, cam.maxZoom);
  changeView(() => { cam.setZoom(z, { live: true, keepPan: true }); [cam.panX, cam.panY] = clampPan(cam.digital, cam.panX, cam.panY); });
  applyVideoTransform(); renderZoomPills();
});
const endZoomDrag = async () => {
  const d = zDrag;
  zDrag = null;
  zp.classList.remove('dragging');
  if (!d?.moved) return;
  await cam.setZoom(cam.zoom, { keepPan: true });
  [cam.panX, cam.panY] = clampPan(cam.digital, cam.panX, cam.panY);
  framer.remap(box => remapBox(box, d.before, viewState())); result = null; lastSend = 0;
  if (!snapBase) { S.zoom = cam.zoom; save('zoom'); }
  renderZoomPills(); applyVideoTransform(); syncFrameTools();
  setTimeout(() => (zoomDragged = false), 0);
};
zp.addEventListener('pointerup', endZoomDrag);
zp.addEventListener('pointercancel', endZoomDrag);

// ============================================================ exposure + white balance
const curEv = () => (cam.hasHwExposure ? hwEv : softEv);
async function setEv(ev, persist = true) {
  ev = Math.round(clamp(ev, -2, 2) * 10) / 10;
  if (cam.hasHwExposure && (await cam.setExposure(ev))) { hwEv = ev; softEv = 0; }
  else { softEv = ev; hwEv = 0; }
  if (persist) { S.ev = ev; save('ev'); }
  $('.sun', $('#focus-ring')).style.transform = `translateY(${-ev * 14}px)`;
  const badge = $('#ev-badge');
  badge.hidden = Math.abs(ev) < 0.05;
  badge.textContent = `☀ ${ev > 0 ? '+' : ''}${ev.toFixed(1)}`;
  const r = $('#ev-range'); if (+r.value !== ev) r.value = ev;
  $('#ev-val').textContent = `${ev > 0 ? '+' : ''}${ev.toFixed(1)}`;
  applyVideoTransform();
  syncChips();
}
$('#ev-badge').onclick = () => setEv(0);
$('#ev-range').oninput = e => setEv(+e.target.value);
onTaps($('#ev-val'), { double: () => setEv(0) });
function syncEvRow() {
  $('#ev-note').textContent = cam.hasHwExposure ? 'Camera exposure' : 'Applied as an edit';
  const wb = $('#wb-lock');
  wb.hidden = !cam.hasWbLock;
  wb.classList.toggle('on', cam.wbLocked);
  wb.innerHTML = icon(cam.wbLocked ? 'lock' : 'unlock') + '<span>WB</span>';
}
$('#wb-lock').onclick = async () => {
  const ok = await cam.setWbLock(!cam.wbLocked);
  toast(ok ? (cam.wbLocked ? 'White balance locked' : 'White balance auto') : 'This camera doesn’t allow white-balance lock', 1600);
  syncEvRow();
};

// ============================================================ gestures: tap-focus, double-tap flip, EV drag, pinch, swipe modes
// Two fingers inside the framing box resize/move the box (Lens remembers it);
// anywhere else they zoom the camera.
const pts = new Map();
let pinch = null, boxPinch = null, tap = null, evDrag = null, swipe = null, ringTimer = 0, lastTapAt = 0, lastTapXY = [0, 0];
const local = e => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
function boxRect(pad = 0) {
  const b = framer.shown;
  if (!b || !guideOn()) return null;
  return { x: F.x + b.x * F.h - pad, y: F.y + b.y * F.h - pad, w: b.w * F.h + 2 * pad, h: b.h * F.h + 2 * pad };
}
const inRect = (r, p) => !!r && p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
stage.addEventListener('pointerdown', e => {
  if (e.target.closest('button, #zoom-pills')) return;
  stage.setPointerCapture(e.pointerId);
  pts.set(e.pointerId, local(e));
  if (pts.size === 2) {
    const [a, b] = [...pts.values()], r = boxRect(28);
    const d = Math.hypot(a.x - b.x, a.y - b.y), m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (r && inRect(r, a) && inRect(r, b) && !snapAnim) {
      const box = { ...(framer.shown) };
      boxPinch = { d, m, box };
      framer.manual = { x: box.x, y: box.y, w: box.w, h: box.h };
    } else pinch = { d, z: cam.zoom };
    tap = evDrag = swipe = null;
  } else if (pts.size === 1) {
    const p = local(e);
    tap = { ...p, t: performance.now() };
    swipe = { ...p, t: performance.now() };
    if (!$('#focus-ring').hidden) evDrag = { x: p.x, y: p.y, ev: curEv() };
  }
});
stage.addEventListener('pointermove', e => {
  if (!pts.has(e.pointerId)) return;
  const p = local(e);
  pts.set(e.pointerId, p);
  if (boxPinch && pts.size >= 2) {
    const [a, b] = [...pts.values()], B = boxPinch.box;
    const k = Math.hypot(a.x - b.x, a.y - b.y) / boxPinch.d;
    const h = clamp(B.h * k, 0.25, 1.3), w = h * (B.w / B.h);
    const cx = B.x + B.w / 2 + ((a.x + b.x) / 2 - boxPinch.m.x) / F.h, cy = B.y + B.h / 2 + ((a.y + b.y) / 2 - boxPinch.m.y) / F.h;
    framer.manual = { x: cx - w / 2, y: cy - h / 2, w, h };
    return;
  }
  if (pinch && pts.size >= 2) {
    const [a, b] = [...pts.values()];
    const z = clamp(pinch.z * (Math.hypot(a.x - b.x, a.y - b.y) / pinch.d), cam.lens === 'ultra' ? 0.5 : 1, cam.maxZoom);
    changeView(() => { cam.setZoom(z, { live: true, keepPan: true }); [cam.panX, cam.panY] = clampPan(cam.digital, cam.panX, cam.panY); });
    applyVideoTransform(); renderZoomPills();
    return;
  }
  if (tap && Math.hypot(p.x - tap.x, p.y - tap.y) > 10) tap = null;
  if (evDrag && Math.abs(p.y - evDrag.y) > 6 && Math.abs(p.y - evDrag.y) > Math.abs(p.x - evDrag.x)) {
    clearTimeout(ringTimer);
    swipe = null;
    setEv(evDrag.ev - (p.y - evDrag.y) / 120, false);
  }
});
const endPointer = async e => {
  pts.delete(e.pointerId);
  if (boxPinch && pts.size < 2) {
    const adj = framer.manual;
    framer.manual = null; boxPinch = null;
    if (adj) {
      framer.target = { ...adj };
      const bias = framer.learnBias(adj);
      if (bias) { S.bias = { ...S.bias, [S.mode]: bias }; save('bias'); toast('Got it — Lens will frame like this. Double-tap the box to reset.', 2600); }
    }
    return;
  }
  if (pinch && pts.size < 2) {
    pinch = null;
    const before = viewState();
    await cam.setZoom(cam.zoom, { keepPan: true }); // may switch lens once the pinch ends
    [cam.panX, cam.panY] = clampPan(cam.digital, cam.panX, cam.panY);
    framer.remap(box => remapBox(box, before, viewState()));
    if (!snapBase) { S.zoom = cam.zoom; save('zoom'); }
    renderZoomPills(); applyVideoTransform();
    return;
  }
  if (evDrag) { evDrag = null; S.ev = curEv(); save('ev'); ringTimer = setTimeout(() => ($('#focus-ring').hidden = true), 2500); }
  const p = local(e);
  // horizontal swipe → change mode
  if (swipe && e.type === 'pointerup') {
    const dx = p.x - swipe.x, dy = p.y - swipe.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy) && performance.now() - swipe.t < 700) { stepMode(dx < 0 ? 1 : -1); tap = null; }
  }
  swipe = null;
  if (tap && e.type === 'pointerup' && performance.now() - tap.t < 350) {
    const now = performance.now();
    if (now - lastTapAt < 300 && Math.hypot(tap.x - lastTapXY[0], tap.y - lastTapXY[1]) < 50) {
      lastTapAt = 0; $('#focus-ring').hidden = true;
      // double-tap the box: forget your framing adjustment; elsewhere: flip camera
      if (framer.bias && inRect(boxRect(20), tap)) {
        framer.bias = null; S.bias = { ...S.bias, [S.mode]: null }; save('bias');
        toast('Framing back to automatic', 1500); lastSend = 0;
      } else flipCamera();
    } else { lastTapAt = now; lastTapXY = [tap.x, tap.y]; focusAt(tap.x, tap.y); }
  }
  tap = null;
};
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);

// ============================================================ framing tools: guide toggle + snap
let ftKey = '';
function syncFrameTools() {
  const g = $('#guide-btn'), sn = $('#snap-btn');
  const on = guideOn();
  const canSnap = on && !isAuto() && !!framer.target && !framer.aligned && !framer.manual && !snapAnim;
  const undo = !isAuto() && !!snapBase && !canSnap && !snapAnim;
  const key = `${framingOn()}|${on}|${canSnap}|${undo}|${!!snapAnim}|${isAuto()}`;
  if (key === ftKey) return;
  ftKey = key;
  $('#frame-tools').hidden = !framingOn() && !isAuto();
  g.classList.toggle('on', on);
  g.classList.toggle('dim', !framingOn());
  g.innerHTML = icon(on ? 'guide' : 'guideOff');
  g.setAttribute('aria-pressed', String(on));
  g.setAttribute('aria-label', on ? 'Hide framing guide' : 'Show framing guide');
  sn.classList.toggle('hide', !on || (!canSnap && !undo && !snapAnim));
  sn.classList.toggle('undo', undo);
  sn.innerHTML = icon(undo ? 'unsnap' : 'snap');
  sn.setAttribute('aria-label', undo ? 'Back to your framing' : 'Snap to frame');
}
$('#guide-btn').onclick = () => {
  if (isAuto()) { toast('This mode always frames for you — switch to Photo to hide the guide', 2200); return; }
  if (!framingOn()) { toast('The framing guide isn’t used in Night', 1600); return; }
  S.guide = !S.guide; save('guide');
  if (S.guide) { lastSend = 0; initVision(); }
  hintKey = '-'; syncFrameTools(); syncChips();
  toast(S.guide ? 'Framing guide on' : 'Framing guide hidden — tap the same button to bring it back', 1800);
};
$('#snap-btn').onclick = () => { if ($('#snap-btn').classList.contains('undo')) unsnap(); else snapToFrame(); };

// ============================================================ snap to frame
// Zooms (digitally, with pan) so the viewfinder shows exactly the suggested box.
// The pre-snap view is kept: captures store it as the original + the snap as a crop.
let snapBase = null, snapAnim = 0;
function snapToFrame() {
  const t = framer.target;
  if (!t || !guideOn() || !cam.ready) return;
  const [VCX, VCY] = vcen();
  const from = { dz: cam.digital, px: cam.panX, py: cam.panY };
  const B = { x: F.x + t.x * F.h, y: F.y + t.y * F.h, w: t.w * F.h, h: t.h * F.h };
  const want = (from.dz * F.h) / B.h;
  const dz1 = clamp(want, 1, 6);
  const dcx = (B.x + B.w / 2 - VCX) / from.dz - from.px, dcy = (B.y + B.h / 2 - VCY) / from.dz - from.py;
  const [px1, py1] = clampPan(dz1, (F.x + F.w / 2 - VCX) / dz1 - dcx, (F.y + F.h / 2 - VCY) / dz1 - dcy);
  if (!snapBase) snapBase = from;
  animateView(from, { dz: dz1, px: px1, py: py1 });
  if (want < 0.98) toast('Step back a little — that frame is wider than the camera sees', 2400);
  else if (want > 6.05) toast('Step closer — that frame needs more than 6× zoom', 2400);
}
function unsnap() {
  if (!snapBase) return;
  const base = snapBase;
  animateView(viewState2(), base, () => { snapBase = null; syncFrameTools(); });
}
const viewState2 = () => ({ dz: cam.digital, px: cam.panX, py: cam.panY });
function animateView(from, to, done) {
  cancelAnimationFrame(snapAnim);
  const t0 = performance.now(), D = 260;
  let prev = viewState();
  result = null;
  const step = now => {
    const k = Math.min(1, (now - t0) / D), e = 1 - Math.pow(1 - k, 3);
    cam.setDigital(from.dz * Math.pow(to.dz / from.dz, e));
    cam.panX = from.px + (to.px - from.px) * e; cam.panY = from.py + (to.py - from.py) * e;
    const cur = viewState();
    framer.remap(box => remapBox(box, prev, cur));
    if (pilot.shot?.box) pilot.shot.box = remapBox(pilot.shot.box, prev, cur); // our own zoom isn't "a new moment"
    prev = cur;
    applyVideoTransform(); renderZoomPills();
    if (k < 1) { snapAnim = requestAnimationFrame(step); return; }
    snapAnim = 0; lastSend = 0;
    syncFrameTools(); done?.();
  };
  snapAnim = requestAnimationFrame(step);
}

async function focusAt(X, Y) {
  const r = stage.getBoundingClientRect();
  X -= r.left; Y -= r.top;
  if (X < F.x || X > F.x + F.w || Y < F.y || Y > F.y + F.h || !camRunning) return;
  const ring = $('#focus-ring');
  ring.hidden = true; void ring.offsetWidth;
  Object.assign(ring.style, { left: `${X}px`, top: `${Y}px` });
  ring.hidden = false;
  $('.sun', ring).style.transform = `translateY(${-curEv() * 14}px)`;
  clearTimeout(ringTimer);
  ringTimer = setTimeout(() => (ring.hidden = true), 2500);
  const [vx, vy] = screenToVideo(X, Y);
  await cam.focusAt(clamp(vx / video.videoWidth, 0, 1), clamp(vy / video.videoHeight, 0, 1));
}

// ============================================================ motion: level + "is the phone moving?"
let motionOn = false, roll = 0, pitch = 0, elev = null, elevAt = 0, motionAt = 0, levelKnown = false, lastMoveAt = 0, lastFastAt = 0;
const level = new Level($('#level'));
const needsMotionAsk = typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function';
// iOS asks once per site; the permission must be requested from a tap. One request
// covers motion and orientation (both share the same switch on iPhone).
function requestMotion() {
  const reqs = [DeviceMotionEvent.requestPermission()];
  if (typeof DeviceOrientationEvent?.requestPermission === 'function') reqs.push(DeviceOrientationEvent.requestPermission().catch(() => 'denied'));
  return Promise.all(reqs).then(r => r[0]);
}
async function enableMotion(asked = false, silent = false) {
  if (motionOn || !('DeviceMotionEvent' in window)) return;
  if (needsMotionAsk) {
    let st = 'denied';
    try { st = await requestMotion(); } catch { /* not from a tap */ if (silent) motionSilentFailed = true; return; }
    if (silent && st !== 'granted') { motionSilentFailed = true; return; } // needs a tap: the prompt pill offers it
    if (st !== 'granted') { if (asked) toast('Motion access is off — allow it for this site in Settings › Apps › Safari', 3200); store.set('motionAsk', 'denied'); hideMotionAsk(); return; }
    store.set('motionAsk', 'granted');
  }
  motionOn = true; hideMotionAsk();
  addEventListener('devicemotion', onMotion);
  addEventListener('deviceorientation', e => {
    const now = performance.now();
    level.orientation(e, now);
    if (e.beta == null || e.gamma == null) return;
    // how far the back camera looks up (+) or down (−), however the phone is turned
    const v = (Math.asin(clamp(-Math.cos((e.beta * Math.PI) / 180) * Math.cos((e.gamma * Math.PI) / 180), -1, 1)) * 180) / Math.PI;
    elev = elev == null || now - elevAt > 600 ? v : elev + 0.25 * (v - elev); elevAt = now;
  });
}
// The one-tap prompt: shown on iPhone until motion is allowed (or declined).
function maybeAskMotion() {
  const want = (S.level || isAuto()) && screen === 'camera';
  $('#motion-ask').hidden = !(needsMotionAsk && motionSilentFailed && !motionOn && want && !['denied', 'later', 'granted'].includes(store.get('motionAsk', ''))); // allowed before: the first tap anywhere turns it back on
}
function hideMotionAsk() { $('#motion-ask').hidden = true; }
$('#motion-ask .go').onclick = e => { e.stopPropagation(); enableMotion(true); };
$('#motion-ask .x').onclick = e => { e.stopPropagation(); store.set('motionAsk', 'later'); hideMotionAsk(); };
// Browsers that grant motion without asking (Android, desktop) just get it; iPhone
// refuses without a tap, and then the one-tap prompt appears.
let motionSilentFailed = false;
enableMotion(false, true);
function onMotion(e) {
  const rr = e.rotationRate, now = performance.now();
  const spin = rr ? Math.hypot(rr.alpha || 0, rr.beta || 0, rr.gamma || 0) : 0;
  if (spin > 18) lastMoveAt = now;
  if (spin > 70) lastFastAt = now;
  const g = e.accelerationIncludingGravity;
  if (!g || g.x == null) return;
  level.screenAngle = screenAngle();
  level.gravity(g, now);
  roll = level.roll; levelKnown = level.known; motionAt = now;
  // camera tilted up/down (converging verticals): 0 when the phone stands upright
  const n = level.n; pitch = (Math.atan2(n.z, Math.hypot(n.x, n.y)) * 180) / Math.PI;
}
const screenAngle = () => window.screen?.orientation?.angle ?? (typeof window.orientation === 'number' ? window.orientation : 0);
let askAt = 0;
function paintLevel(now) {
  if (now - askAt > 500) { askAt = now; maybeAskMotion(); }
  level.enabled = S.level;
  level.render(now, screen === 'camera' && camRunning);
}

// ============================================================ analysis loop (worker) + overlay (main, 60 fps)
let aiMsg = null;
let lastAnaView = '', lastAnaSize = '', lastT = performance.now(), lastSend = 0, busy = false, result = null, vErrors = 0, vRestarts = 0, zebraMask = null, zebraCanvas = null, hintKey = '', lastLuma = 128;
const anaCanvas = makeCanvas(2, 2), anaCtx = anaCanvas.getContext('2d');

// Adaptive rate: fast while the phone (or scene) moves, slow when still.
// Low-end phones: if analysing a frame is slow, analyse less often, on a
// smaller image, and skip the live aesthetic model, instead of lagging.
let anaMs = 0, anaFrames = 0, lowPower = false; // measured, not guessed: iPhones under-report their cores
function analysisInterval(now) {
  // basic mode runs on the main thread: half the rate keeps the preview smooth
  const k = (lowPower ? 2 : 1) * (visionStatus() === 'ready' ? 1 : 2);
  const moving = now - lastMoveAt < 800;
  if (moving) return 70 * k;
  if (now - lastMoveAt > 2500) return (framingOn() || S.pose ? 400 : 500) * k;
  return 160 * k;
}

function tick(now) {
  requestAnimationFrame(tick);
  const dt = Math.min(0.1, (now - lastT) / 1000);
  lastT = now;
  if (screen !== 'camera' || !camRunning || !cam.ready) { if (level.visible) paintLevel(now); return; }
  paintLevel(now);
  if (stage.clientWidth !== laidOut.w || stage.clientHeight !== laidOut.h) layout();
  if (!busy && !snapAnim && !burstBusy && now > zoomSettle && wantsVision() && now - lastSend > analysisInterval(now)) sendFrame(now);
  framer.step(dt, now, { roll, levelKnown, zoom: cam.zoom, moving: now - lastFastAt < 450, dark: lastLuma < 14 });
  drawOverlay(now);
  updateHint();
  updatePoseMatch();
  if (isAuto()) { try { autoTick(now); } catch (e) { autoFault(e); } } else autoCapture(now);
  syncFrameTools();
  if (now - resAt > 400) paintRes(now);
}

// The real size of the photo the shutter will save right now: the stream's
// pixels inside the frame (a digital zoom crop lowers it, honestly).
let resAt = 0, resKey = '';
function paintRes(now) {
  resAt = now;
  const b = $('#res-badge'), r = captureRect();
  const mp = (r.w * r.h) / 1e6, key = `${Math.round(r.w)}x${Math.round(r.h)}`;
  if (key === resKey && !b.hidden) return;
  resKey = key;
  if (!(mp > 0.05)) { b.hidden = true; return; }
  b.textContent = `${mp >= 9.5 ? Math.round(mp) : mp.toFixed(1).replace(/\.0$/, '')} MP`;
  b.title = `${Math.round(r.w)} × ${Math.round(r.h)} px`;
  b.classList.toggle('low', mp < 2);
  b.hidden = false;
}

async function sendFrame(now) {
  busy = true; lastSend = now;
  let ai = false;
  try {
    const g = vgeom(), m = 0.18;
    // viewfinder + margin (so the scorer can suggest "step left")
    const E0 = { x: F.x - F.w * m, y: F.y - F.h * m, w: F.w * (1 + 2 * m), h: F.h * (1 + 2 * m) };
    const [ax, ay] = screenToVideo(E0.x, E0.y, g), [bx, by] = screenToVideo(E0.x + E0.w, E0.y + E0.h, g);
    const vx0 = clamp(Math.min(ax, bx), 0, g.VW), vx1 = clamp(Math.max(ax, bx), 0, g.VW), vy0 = clamp(Math.min(ay, by), 0, g.VH), vy1 = clamp(Math.max(ay, by), 0, g.VH);
    const [sx0, sy0] = videoToScreen(cam.mirrored ? vx1 : vx0, vy0, g), [sx1, sy1] = videoToScreen(cam.mirrored ? vx0 : vx1, vy1, g);
    const E = { x: Math.min(sx0, sx1), y: Math.min(sy0, sy1), w: Math.abs(sx1 - sx0), h: Math.abs(sy1 - sy0) };
    const vw = vx1 - vx0, vh = vy1 - vy0, s = Math.min(1, (lowPower ? 320 : now - lastMoveAt > 2000 ? 384 : 480) / Math.max(vw, vh)); // still for a while: less detail is enough
    const w = Math.max(16, Math.round(vw * s)), h = Math.max(16, Math.round(vh * s));
    if (anaCanvas.width !== w || anaCanvas.height !== h) { anaCanvas.width = w; anaCanvas.height = h; }
    anaCtx.setTransform(1, 0, 0, 1, 0, 0);
    if (cam.mirrored) { anaCtx.translate(w, 0); anaCtx.scale(-1, 1); }
    anaCtx.drawImage(video, vx0, vy0, vw, vh, 0, 0, w, h);
    const vfr = { x: (F.x - E.x) / E.w, y: (F.y - E.y) / E.h, w: F.w / E.w, h: F.h / E.h };
    const want = { framing: guideOn(), pose: !!S.pose, hist: S.hist, zebra: S.zebra, classify: isAuto() && S.view, ...(S.view === 'landscape' && pilot.nature ? { nature: pilot.nature } : {}) };
    // steady with a person in view: look for objects less often; scenery: look for bodies less often
    const pace = { objects: result?.people > 0 && now - lastMoveAt > 800 && (!isAuto() || pilot.looked(now)) ? 4 : 2, pose: S.view === 'landscape' ? 2 : 1 };
    const view0 = viewState();
    // AI ready → the worker adds people/objects; otherwise (loading, failed)
    // basic mode frames by horizon and saliency right here, so the box always works.
    ai = visionStatus() === 'ready';
    const args = { bmp: ai ? await createImageBitmap(anaCanvas) : anaCanvas, vf: vfr, mode: isAuto() ? pilot.mode() : S.mode, prev: framer.raw, want, pace };
    const res = ai ? await call('frame', args, [args.bmp]) : (await sceneMod()).analyzeFrame(args);
    if (ai) vErrors = 0;
    dset('framing', `${ai ? 'AI' : 'basic'} · ${Math.round(anaMs)} ms/frame · ${res.people ?? 0} people · ${res.crop ? res.kind : 'no subject'}`);
    const t = performance.now();
    // The first frames include model warm-up (up to ~1 s); judging the phone
    // by them switched every device to low-power mode for good.
    if (++anaFrames > 3) {
      anaMs = anaMs ? anaMs * 0.9 + (t - now) * 0.1 : t - now;
      if (!lowPower && anaFrames > 8 && anaMs > 160 && !(params.has('demo') && params.has('fast'))) { lowPower = true; dlog('ai', `slow analysis (${Math.round(anaMs)} ms) → low-power mode`); }
    }
    // image motion right after a zoom/pan is our own doing, not the phone or subject moving
    const vk = `${view0.Z.toFixed(3)},${Math.round(view0.px)},${Math.round(view0.py)}`, ak = `${w}x${h}`;
    if (ak !== lastAnaSize) { if (lastAnaSize && result) res.motion = Math.min(res.motion, result.motion ?? 0); lastAnaSize = ak; } // another picture size isn't movement
    const sameView = vk === lastAnaView; lastAnaView = vk;
    if (sameView && res.motion > 7) lastMoveAt = t;
    if (sameView && res.motion > 16) lastFastAt = t;
    lastLuma = res.luma ?? 128;
    // ignore results computed for a view that has since changed (zoom/snap)
    const v = viewState();
    if (!snapAnim && t > zoomSettle && v.Z === view0.Z && v.px === view0.px && v.py === view0.py) {
      result = res;
      if (isAuto()) { try { pilot.observe(res, t); } catch (e) { autoFault(e); } }
      if (guideOn()) {
        applyAesPick(res, t);
        framer.update(res, F.w / F.h, t, { moving: t - lastFastAt < 450 });
        scoreAesthetics(res, t);
        compareRefs(vfr, t);
      }
    }
    if (res.hist) drawHistogram(res.hist, res.clipHi);
    zebraMask = res.zebra ? zebraFrom(res.zebra) : null;
  } catch (e) {
    dlog(ai ? 'ai' : 'basic', 'frame failed', e);
    // A broken worker (e.g. GPU context lost after backgrounding) → restart it,
    // twice at most; after that basic mode takes over for this session.
    if (ai && ++vErrors >= 3) {
      vErrors = 0;
      if (++vRestarts > 2) visionBroken('frames kept failing');
      else { stopVision(); initVision(); }
    }
  } finally { busy = false; }
}

// Aesthetic re-ranking: every ~1.5 s while the phone is steady, the NIMA model
// (own worker) rates the top few framings; its favourite is preferred for a
// few seconds. If the model is unavailable this simply never kicks in.
let aesPick = null, aesBusy = false, lastAes = 0;
function applyAesPick(res, t) {
  if (!aesPick || t - aesPick.t > 3000 || res.stay || !res.alts?.length) return;
  const m = res.alts.find(a => iou(a.c, aesPick.c) > 0.6);
  if (m) res.crop = m.c;
}
async function scoreAesthetics(res, t) {
  if (lowPower || aesBusy || !aestheticReady() || !res.alts || res.alts.length < 2 || t - lastAes < 2500 || t - lastFastAt < 600 || t - camStartedAt < 4000) return;
  aesBusy = true; lastAes = t;
  try {
    const A = anaCanvas.width / anaCanvas.height, alts = res.alts;
    const bmp = await createImageBitmap(anaCanvas); // snapshot of the frame these crops came from
    const crops = alts.map(({ c }) => {
      const x = clamp(c.x / A, 0, 1), y = clamp(c.y, 0, 1);
      return { x, y, w: Math.min(1 - x, c.w / A), h: Math.min(1 - y, c.h) };
    });
    const scores = await aesthetic(bmp, crops, 4000);
    if (!scores) return;
    let bi = 0, bv = -Infinity;
    alts.forEach((a, i) => { const v = a.score + 0.6 * (scores[i] - 5); if (v > bv) { bv = v; bi = i; } });
    aesPick = { c: alts[bi].c, t: performance.now(), aes: scores[bi] };
  } catch { /* rule-based framing carries on */ } finally { aesBusy = false; }
}

// Reference packs: about once a second in LANDSCAPE, a small copy of the view is
// compared with your reference photos. It's a job of its own in the worker, after the
// live frame has its answer, so the live loop never waits for it. Not in low power.
let likeBusy = false, likeAt = 0;
async function compareRefs(r, t) {
  if (S.view !== 'landscape' || lowPower || likeBusy || !refs || !refs.refCount() || t - likeAt < 950 || t - lastFastAt < 300 || burstBusy || visionStatus() !== 'ready') return;
  likeBusy = true; likeAt = t;
  try {
    const W = anaCanvas.width, H = anaCanvas.height;
    const bmp = await createImageBitmap(anaCanvas, Math.round(r.x * W), Math.round(r.y * H), Math.max(8, Math.round(r.w * W)), Math.max(8, Math.round(r.h * H)));
    const m = (await refs.match([bmp]))?.[0];
    if (m && S.view === 'landscape') { pilot.observeLike(m, refs.packs(), S.pack, performance.now()); paintPackChip(); dset('like', refsDebug(x => x).replace(/<\/?b>/g, '')); }
  } catch (e) { dlog('ai', 'reference check failed', e); likeAt = performance.now() + 4000; } finally { likeBusy = false; }
}
// The chip on the LANDSCAPE screen: Auto (and the pack it found), or the pack you chose.
let packKey = '';
function paintPackChip() {
  const el = $('#pack-chip'), on = S.view === 'landscape' && screen === 'camera';
  const p = S.pack === 'auto' ? pilot.pack : refs?.packById(S.pack);
  const key = `${on}|${S.pack}|${p?.name || ''}`;
  if (key === packKey) return;
  packKey = key;
  el.hidden = !on;
  el.innerHTML = `${icon('album')}<span></span>`;
  el.lastChild.textContent = S.pack === 'auto' ? (p ? `Auto · ${p.name}` : 'Auto') : p?.name || 'Auto';
  el.setAttribute('aria-label', `Reference pack: ${el.lastChild.textContent}`);
}
$('#pack-chip').onclick = async () => {
  const [R, U] = await Promise.all([loadRefsMod(), import('./refs-ui.js')]);
  const pick = await U.choosePack(S.pack);
  if (pick === 'manage') { openRefs(); return; }
  if (!pick) return;
  S.pack = pick; save('pack');
  pilot.observeLike(pilot.match, R.packs(), S.pack, performance.now());
  paintPackChip();
};
const openRefs = async () => { const [, U] = await withSpinner(Promise.all([loadRefsMod(), import('./refs-ui.js')])); U.openRefs({ show, back: () => (openLib(), undefined) }); };

function roundRectPath(g, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
const mixHex = (a, b, t) => '#' + [0, 2, 4].map(i => Math.round(parseInt(a.slice(1 + i, 3 + i), 16) * (1 - t) + parseInt(b.slice(1 + i, 3 + i), 16) * t).toString(16).padStart(2, '0')).join('');

// Thin rounded box with a soft glow, the rest of the viewfinder gently dimmed.
// It eases to the viewfinder edge and turns green (with a slow pulse) when aligned.
function drawOverlay(now) {
  const W = stage.clientWidth, H = stage.clientHeight;
  // iOS can reset a canvas's state (memory pressure, camera restarts), dropping
  // the device-pixel scale and drawing everything at 1/3 size in the corner.
  // Re-apply the scale every frame, and resize if the canvas lost its size.
  const dpr = Math.min(devicePixelRatio || 1, 3);
  if (overlay.width !== Math.round(W * dpr) || overlay.height !== Math.round(H * dpr)) { overlay.width = Math.round(W * dpr); overlay.height = Math.round(H * dpr); }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, W, H);
  if (S.zebra && zebraMask) drawZebras();
  const b = framer.shown;
  if (!guideOn() || !b || !camRunning || !video.videoWidth || !(F.w > 40 && F.h > 40)) return;
  if (![b.x, b.y, b.w, b.h].every(Number.isFinite) || b.w <= 0 || b.h <= 0) return;
  const t = framer.alignT, e = t * t * (3 - 2 * t);
  const lerp = (p, q) => p + (q - p) * e;
  const x = lerp(F.x + b.x * F.h, F.x + 6), y = lerp(F.y + b.y * F.h, F.y + 6);
  const w = lerp(b.w * F.h, F.w - 12), h = lerp(b.h * F.h, F.h - 12);
  const col = mixHex('#ffcf33', '#4ade80', e);
  const manual = !!framer.manual;
  octx.save();
  octx.globalAlpha = b.a;
  // soft dimming outside the box, inside the viewfinder only
  const dim = 0.34 * (1 - e);
  if (dim > 0.01) {
    octx.beginPath(); octx.rect(F.x, F.y, F.w, F.h); roundRectPath(octx, x, y, w, h, 14);
    octx.fillStyle = `rgba(0,0,0,${dim})`; octx.fill('evenodd');
  }
  // dark under-stroke keeps the line readable over bright skies and snow
  octx.beginPath(); roundRectPath(octx, x, y, w, h, 14);
  octx.lineWidth = 3.5; octx.strokeStyle = 'rgba(0,0,0,0.32)'; octx.stroke();
  const pulse = framer.aligned ? 0.5 + 0.5 * Math.sin(((now - framer.alignedSince) / 1300) * Math.PI * 2) : 0;
  octx.shadowColor = col; octx.shadowBlur = 12 + 10 * pulse * e + (manual ? 6 : 0);
  octx.lineWidth = manual ? 2.2 : 1.6; octx.strokeStyle = col; octx.stroke();
  // short corner ticks
  octx.lineWidth = 3; octx.lineCap = 'round';
  const c = Math.min(22, w / 4, h / 4), r = 14;
  octx.beginPath();
  for (const [px, py, sx, sy] of [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]]) {
    octx.moveTo(px, py + sy * (r + c * 0.5)); octx.lineTo(px, py + sy * r); octx.arcTo(px, py, px + sx * r, py, r); octx.lineTo(px + sx * (r + c * 0.5), py);
  }
  octx.stroke();
  // one soft ping the moment it lines up
  const since = framer.alignedSince ? now - framer.alignedSince : 1e9;
  if (since < 650) {
    const k = since / 650;
    octx.shadowBlur = 0; octx.globalAlpha = b.a * (1 - k) * 0.55; octx.lineWidth = 2;
    octx.beginPath(); roundRectPath(octx, x - 10 * k, y - 10 * k, w + 20 * k, h + 20 * k, 14 + 6 * k); octx.stroke();
  }
  octx.restore();
}

// zebra mask (worker, low-res) → striped overlay at screen res
function zebraFrom({ w, h, data }) {
  const c = makeCanvas(w, h), g = c.getContext('2d'), img = g.createImageData(w, h);
  for (let i = 0; i < data.length; i++) { img.data[i * 4 + 3] = data[i]; }
  g.putImageData(img, 0, 0);
  zebraCanvas = null;
  return c;
}
let stripe = null;
function drawZebras() {
  if (!zebraCanvas) {
    zebraCanvas = makeCanvas(F.w, F.h);
    const g = zebraCanvas.getContext('2d');
    g.imageSmoothingEnabled = true;
    g.drawImage(zebraMask, 0, 0, F.w, F.h);
    if (!stripe) {
      const p = makeCanvas(12, 12), pg = p.getContext('2d');
      pg.strokeStyle = 'rgba(255,255,255,0.85)'; pg.lineWidth = 3;
      pg.beginPath(); pg.moveTo(-3, 15); pg.lineTo(15, -3); pg.moveTo(-3, 3); pg.lineTo(3, -3); pg.moveTo(9, 15); pg.lineTo(15, 9); pg.stroke();
      stripe = g.createPattern(p, 'repeat');
    }
    g.globalCompositeOperation = 'source-in';
    g.fillStyle = stripe; g.fillRect(0, 0, F.w, F.h);
  }
  octx.drawImage(zebraCanvas, F.x, F.y);
}

function drawHistogram(hist, clipHi) {
  const c = $('#hist'), d = Math.min(devicePixelRatio || 1, 3), W = 120, H = 56;
  if (c.width !== W * d) { c.width = W * d; c.height = H * d; }
  const g = c.getContext('2d');
  g.setTransform(d, 0, 0, d, 0, 0);
  g.clearRect(0, 0, W, H);
  let mx = 1;
  for (let i = 0; i < 192; i++) mx = Math.max(mx, hist[i]);
  g.globalCompositeOperation = 'lighter';
  for (const [o, col] of [[0, 'rgba(255,80,80,0.7)'], [64, 'rgba(80,220,110,0.7)'], [128, 'rgba(90,140,255,0.75)']]) {
    g.fillStyle = col; g.beginPath(); g.moveTo(0, H);
    for (let i = 0; i < 64; i++) g.lineTo((i / 63) * W, H - Math.sqrt(hist[o + i] / mx) * (H - 4));
    g.lineTo(W, H); g.fill();
  }
  g.globalCompositeOperation = 'source-over';
  if (clipHi > 0.01) { g.fillStyle = '#ff4d4d'; g.fillRect(W - 6, 0, 6, H); }
}

function updateHint() {
  const el = $('#hint');
  let h = null;
  if (S.mode === 'night') h = { key: 'night', text: 'Night · hold still when you shoot', icon: 'moon', muted: true };
  else if (isAuto()) {
    const st = visionStatus(), d = pilot.decision;
    if (aiMsg && performance.now() < aiMsg.until) h = aiMsg;
    else if (!d && (st === 'loading' || st === 'idle')) h = { key: 'aload', text: 'AI loading…', muted: true };
    else if (d) h = { key: 'auto', text: d.text, icon: d.ok ? 'check' : 'auto', ok: d.ok, muted: !d.ok && !d.p && /Looking|Not sure|Tap to shoot/.test(d.text) };
  } else if (guideOn()) {
    const st = visionStatus();
    if (aiMsg && performance.now() < aiMsg.until) h = aiMsg;
    else if (framer.hint) h = framer.hint;
    else if (st === 'loading' || st === 'idle') h = { key: 'load', text: 'AI loading…', muted: true };
    else if (!framer.target) h = { key: 'none', text: S.mode === 'landscape' ? 'Looking for the horizon…' : 'Looking for a subject…', muted: true };
  }
  const key = h ? h.key + h.text : '';
  if (key === hintKey) return;
  hintKey = key;
  el.hidden = !h;
  if (!h) return;
  el.className = 'pill' + (h.ok ? ' ok' : '') + (h.muted ? ' muted' : '');
  el.innerHTML = (h.icon ? icon(h.icon) : '') + `<span>${h.text}</span>`;
}

let lastMatch = -1;
function updatePoseMatch() {
  const el = $('#pose-match');
  if (!S.pose) { el.hidden = true; return; }
  const t = POSES.find(p => p.id === S.pose);
  const m = result?.pts ? poseMatch(t, result.pts) : null;
  const v = m == null ? -1 : Math.round(m / 5) * 5;
  if (v === lastMatch && !el.hidden) return;
  lastMatch = v;
  el.hidden = false;
  el.textContent = m == null ? `Copy the “${t.name}” pose` : `${t.name} match ${v}%`;
  const ok = m != null && m >= 85;
  el.classList.toggle('ok', ok);
  $('#pose-ghost').classList.toggle('match', ok);
}

// Auto-capture: green box held ~0.9 s while the phone is still → shoot, then cool down.
let autoCooldown = 0;
function autoCapture(now) {
  const sh = $('#shutter');
  const armed = S.autoCap && guideOn() && framer.aligned && framer.alignedSince && !counting && !bursting && !shooting && now > autoCooldown && now - lastMoveAt > 400;
  const p = armed ? clamp((now - framer.alignedSince) / 900, 0, 1) : 0;
  sh.style.setProperty('--p', p);
  sh.classList.toggle('arming', p > 0);
  if (p >= 1) { autoCooldown = now + 3000; framer.alignedSince = 0; shoot(); }
}

// ============================================================ AUTO mode
// The pilot (autopilot.js) decides; this part acts: zooms to its framing,
// checks eyes, fires a short burst, keeps the best frame, offers "Not this one".
let cutAt = 0, zoomSettle = 0, autoBusy = false, burstBusy = false, lensAt = 0, autoLensOn = false, aesWarm = false, autoZoomAt = 0, limitSince = 0, stepBackAt = -1e9, autoView = null, userZoomAt = 0, lostAt = 0;
let eyesBusy = false, eyesAt = 0, lastTarget = null, targetMovedAt = 0, autoFaults = 0, autoBroken = false, lastShotId = null, undoTimer = 0, dbgAt = 0;
const MIN_CROP_LONG = 1280; // a digital crop never goes below this many pixels on its long side

function enterAuto(on) {
  if (counting?.auto) counting.cancel = true;
  if (on) { S.autoMode = S.view; save('autoMode'); }
  pilot.setKind(S.autoMode, performance.now());
  lostAt = 0; autoView = null; lastTarget = null; settled = null; lensAt = 0; clearMoment();
  $('#auto-undo').hidden = true;
  $('#auto-debug').hidden = !(on && S.autoDebug);
  if (autoLensOn && cam.lens === 'ultra' && camRunning) { autoLensOn = false; cam.setZoom(1).then(() => { framer.reset(); applyVideoTransform(); renderZoomPills(); }); }
  else if (cam.digital > 1.001 || cam.hw > 1.001) autoZoomOut(true); // each mode starts from the full view
  if (on) {
    framer.reset(); result = null; lastSend = 0;
    initVision().then(ok => { if (ok) warmModels(); });
    if (!needsMotionAsk || store.get('motionAsk', '') === 'granted') enableMotion(); // else the one-tap prompt offers it
    if (S.view === 'landscape') warmModels();
  }
  paintPackChip(); syncChips(); syncFrameTools();
}
// The models a mode needs for its first shot, loaded ahead of it.
function warmModels() {
  if (S.view === 'people') warmFace();
  if (S.view !== 'landscape') return;
  if (!lowPower && !aesWarm) warmAesthetic().then(r => { aesWarm = !!r; });
  loadRefsMod().then(R => {
    if (S.pack !== 'auto' && !R.packById(S.pack)) { S.pack = 'auto'; save('pack'); } // that pack was deleted
    pilot.observeLike(null, R.packs(), S.pack, performance.now()); paintPackChip();
    if (R.refCount() && !lowPower && visionStatus() === 'ready') call('warmEmbed', {}, [], 60000).catch(() => {});
  }).catch(e => dlog('ai', 'reference packs not available', e));
}
function toggleAutoShoot() {
  S.autoShoot = !S.autoShoot; save('autoShoot'); syncChips();
  pilot.cancelArm(performance.now() - 2500);
  toast(S.autoShoot ? 'Auto-shoot on — Lens takes the photo when everything is right' : 'Auto-shoot off — Lens frames and zooms, you press the shutter', 2600);
}
$('#autoshoot-btn').onclick = () => toggleAutoShoot();
function autoFault(e) {
  dlog('auto', 'error', e);
  if (++autoFaults >= 3 && !autoBroken) { autoBroken = true; toast('AUTO paused — you can still tap to shoot', 2500); }
}

// Where the camera should be (hardware zoom × digital crop + pan) so the
// viewfinder shows exactly box t (view units). Hardware zoom is used as far as
// it keeps the box in the picture; the rest is a crop of the full-res stream.
function viewForBox(t) {
  const [VCX, VCY] = vcen(), a = viewState();
  const toC = (X, Y) => [(X - VCX - a.dig * a.px) / a.Z, (Y - VCY - a.dig * a.py) / a.Z];
  const [c0x, c0y] = toC(F.x + t.x * F.h, F.y + t.y * F.h), [c1x, c1y] = toC(F.x + (t.x + t.w) * F.h, F.y + (t.y + t.h) * F.h);
  const ccx = (c0x + c1x) / 2, ccy = (c0y + c1y) / 2, ch = Math.abs(c1y - c0y);
  const base = cam.lens === 'ultra' ? 0.5 : 1;
  const long = Math.max(video.videoWidth, video.videoHeight) || 1920;
  // the crop of the viewfinder at digital zoom 1, in stream pixels
  const r1 = captureRect({ dz: 1, px: 0, py: 0 }), digMax = Math.max(1, Math.max(r1.w, r1.h) / MIN_CROP_LONG);
  const hwMax = cam.hasHwZoom ? cam.caps.zoom.max : 1;
  let Z = F.h / ch, limit = null;
  if (Z < base * 0.995) { Z = base; limit = 'Step back to fit it in'; }
  if (Z > base * hwMax * digMax) { Z = base * hwMax * digMax; limit = 'Step closer'; }
  const fx = F.x + F.w / 2 - VCX, fy = F.y + F.h / 2 - VCY;
  const panFor = (dig) => [(fx - Z * ccx) / dig, (fy - Z * ccy) / dig];
  let pick = null;
  // most hardware zoom first; step down until the box fits inside the zoomed picture
  for (let hw = Math.min(hwMax, Z / base); hw >= 1 - 1e-6; hw = hw > 1.0001 ? Math.max(1, hw / 1.12) : 0) {
    const dig = Z / (base * hw);
    if (dig > digMax * 1.001) break;
    const [px, py] = panFor(dig), [cx, cy] = clampPan(dig, px, py);
    if (Math.abs(cx - px) + Math.abs(cy - py) < 1.5) { pick = { hw, dig, px, py }; break; }
    if (hw <= 1) break;
  }
  if (!pick) { const dig = Math.min(digMax, Math.max(1, Z / base)); const [px, py] = clampPan(dig, ...panFor(dig)); pick = { hw: 1, dig, px, py }; limit ||= 'Move so the subject is centred'; }
  void long;
  return { ...pick, limit };
}
function animateAutoView(to, done) {
  cancelAnimationFrame(snapAnim);
  const from = { hw: cam.hasHwZoom ? cam.hw : 1, dig: cam.digital, px: cam.panX, py: cam.panY };
  // gentle ease-in-out, longer for bigger moves: no jumps, no lurching
  const dist = Math.abs(Math.log((to.hw * to.dig) / (from.hw * from.dig))) + Math.hypot(to.px - from.px, to.py - from.py) / Math.max(200, stage.clientWidth);
  const t0 = performance.now(), D = Math.round(Math.min(950, 450 + 520 * dist));
  let prev = viewState();
  result = null;
  const step = now => {
    const k = Math.min(1, (now - t0) / D), e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    const hw = from.hw * Math.pow(to.hw / from.hw, e), dig = from.dig * Math.pow(to.dig / from.dig, e);
    cam.setView(hw, dig);
    cam.panX = from.px + (to.px - from.px) * e; cam.panY = from.py + (to.py - from.py) * e;
    const cur = viewState();
    framer.remap(box => remapBox(box, prev, cur));
    if (pilot.shot?.box) pilot.shot.box = remapBox(pilot.shot.box, prev, cur); // our own zoom isn't "a new moment"
    prev = cur;
    applyVideoTransform(); renderZoomPills();
    if (k < 1) { snapAnim = requestAnimationFrame(step); return; }
    snapAnim = 0; lastSend = 0;
    zoomSettle = performance.now() + (cam.hasHwZoom ? 280 : 120); // let a real lens catch up before judging frames
    autoView = viewState();
    syncFrameTools(); done?.();
  };
  snapAnim = requestAnimationFrame(step);
}
// Once AUTO has arrived at a composition it holds it: every zoom changes what
// the scorer sees, so it would otherwise keep asking for a slightly tighter
// frame and creep in. Released when the phone, the subject or the scene changes.
let settled = null; // { at, type, box }
function holdsFrame(b) {
  if (!settled) return false;
  if (lastFastAt > settled.at || userZoomAt > settled.at) return !!(settled = null);
  if (pilot.type !== settled.type) {
    if (settled.type !== 'none' || framer.fit < 0.7) return !!(settled = null); // a new scene, or a first guess that no longer fits
    settled.type = pilot.type;
  }
  if (b) { settled.box ||= { ...b }; if (iou(b, settled.box) < 0.6) return !!(settled = null); }
  return true;
}
function autoZoomTo(t) {
  const v = viewForBox(t);
  const now = autoZoomAt = performance.now();
  const cur = { hw: cam.hasHwZoom ? cam.hw : 1, dig: cam.digital };
  // "step back" = subject bigger than the frame: time how long that lasts (brief flips don't reset it)
  if (v.limit === 'Step back to fit it in') { if (now - stepBackAt > 1500) limitSince = now; stepBackAt = now; }
  // just said "too big": don't zoom back in on a wobbling suggestion (it would pump in and out)
  if (now - stepBackAt < 2500 && v.limit !== 'Step back to fit it in' && v.hw * v.dig > cur.hw * cur.dig * 1.03) return;
  pilot.zoomLimit = v.limit;
  if (Math.abs(Math.log((v.hw * v.dig) / (cur.hw * cur.dig))) < 0.03 && Math.abs(v.px - cam.panX) + Math.abs(v.py - cam.panY) < 3) { autoView ||= viewState(); return; }
  settled = null;
  animateAutoView(v, () => { settled = v.limit ? null : { at: performance.now(), type: pilot.type, box: null }; });
}
function autoZoomOut(instant = false) {
  const to = { hw: 1, dig: 1, px: 0, py: 0 };
  if (instant) { cam.setView(1, 1); cam.panX = cam.panY = 0; framer.reset(); applyVideoTransform(); renderZoomPills(); autoView = null; settled = null; return; }
  autoZoomAt = performance.now(); settled = null;
  animateAutoView(to, () => { autoView = null; });
}

function autoTick(now) {
  if (autoBroken) { pilot.decision = { gates: [], fail: 'ai', why: 'paused', p: 0, fire: false, text: 'Tap to shoot', ok: false }; paintShutterRing(0); paintAutoDebug(now); return; }
  const t = framer.target;
  // the user zoomed by hand → leave the zoom to them for a while
  if (autoView && !snapAnim && (Math.abs(cam.zoom - autoView.Z) > 0.02 || Math.abs(cam.panX - autoView.px) + Math.abs(cam.panY - autoView.py) > 2)) { userZoomAt = now; autoView = null; }
  // track how long the suggested frame has stayed put
  if (t && lastTarget && iou(t, lastTarget) > 0.9) { /* steady */ } else { targetMovedAt = now; lastTarget = t ? { ...t } : null; }
  if (t) lostAt = 0; else if (!lostAt) lostAt = now;
  const steadyMs = now - lastMoveAt, aiReady = visionStatus() === 'ready';
  // 1) zoom to the composition the pilot settled on
  const zoomFree = !snapAnim && !autoBusy && now - userZoomAt > 4000 && now - autoZoomAt > 700;
  const holding = !snapAnim && now >= zoomSettle && holdsFrame(result?.box);
  if (zoomFree && steadyMs > 250 && aiReady && autoLens(now)) return;
  if (zoomFree && aiReady && (!isAuto() || pilot.looked(now)) && !pilot.needChange && !holding && t && !framer.aligned && now - targetMovedAt > 200 && steadyMs > 250) { // as soon as there's a subject
    autoZoomTo(t);
  }
  if (zoomFree && lostAt && now - lostAt > 2500 && (cam.digital > 1.01 || cam.hw > 1.01) && autoView) autoZoomOut();
  // something changed since the last shot? (phone moved, subject moved, enough time)
  if (pilot.needChange) pilot.sceneMoved(now, lastFastAt > (pilot.shot?.t ?? 0) ? 'moved' : t && pilot.shot?.box && iou(t, pilot.shot.box) < 0.6 ? 'subject' : null);
  // 2) eyes and smiles: checked a few times a second while people are in the frame
  if (pilot.wantsEyes() && aiReady && !eyesBusy && !burstBusy && t && now - eyesAt > (pilot.score >= 60 ? 250 : 600) && camRunning) {
    eyesBusy = true; eyesAt = now;
    liveEyes().then(r => { if (r) pilot.eyes = { ...r, t: performance.now() }; }).catch(() => {}).finally(() => { eyesBusy = false; });
  }
  // 3) everyone inside the frame (couples / groups)
  let allIn = true;
  if (result?.members?.length > 1) { const A = F.w / F.h, m = 0.015; allIn = result.members.every(b => b.x > m && b.y > -0.02 && b.x + b.w < A - m); }
  // zoomed in and somebody got cut off: let go of this framing and make room
  if (allIn) cutAt = 0; else if (!cutAt) cutAt = now; else if (now - cutAt > 400 && cam.digital * (cam.hasHwZoom ? cam.hw : 1) > 1.01 && settled) settled = null;
  // Can't zoom closer without dropping below full quality: if the whole subject
  // is in the picture, the framing counts as done (better a wider shot than none).
  const A = F.w / F.h, b = result?.box;
  const fits = !!b && b.x > -0.01 && b.y > -0.01 && b.x + b.w < A + 0.01 && b.y + b.h < 1.01;
  const scenery = pilot.kind === 'landscape';
  // scenery wider than the frame: shoot it as wide as the camera goes (or the ultra-wide, where there is one)
  // Too close to fit the ideal framing: after a moment, a close-up is fine as long as the
  // important part is whole (every head for people, most of the animal or thing otherwise).
  let closeOK = false;
  if (now - stepBackAt < 1500 && now - limitSince > 2500 && !snapAnim && b) {
    if (pilot.people) closeOK = !!result.eyes?.length && result.eyes.every(e => e && e.y - 0.5 * (e.head || 0.05) > -0.02 && e.x > 0.02 && e.x < A - 0.02);
    else { const ix = Math.max(0, Math.min(A, b.x + b.w) - Math.max(0, b.x)), iy = Math.max(0, Math.min(1, b.y + b.h) - Math.max(0, b.y)); closeOK = (ix * iy) / (b.w * b.h || 1) > 0.6; }
  }
  // a selfie is as wide as the arm is long: whole heads are enough
  const heads = pilot.people && cam.facing === 'user' && !snapAnim && !!result?.eyes?.length && result.eyes.every(e => e && e.y - 0.6 * (e.head || 0.05) > -0.02 && e.x > 0.04 && e.x < A - 0.04);
  if (heads && cam.zoom < 1.02) closeOK = true;
  const atLimit = closeOK || !!autoView && ( (pilot.zoomLimit === 'Step closer' && (fits || scenery)) || (scenery && !!pilot.zoomLimit));
  const zooming = !!snapAnim || now < zoomSettle;
  const d = pilot.decide({
    now, target: !!t, fit: Math.max(framer.fit, atLimit || holding ? 0.9 : 0), zooming, zoomLimit: atLimit ? null : pilot.zoomLimit,
    luma: lastLuma, clipHi: result?.clipHi, steadyMs, roll, pitch, levelKnown: levelKnown && now - motionAt < 1000,
    elev: elev == null || now - elevAt > 1000 ? null : cam.facing === 'user' ? -elev : elev, front: cam.facing === 'user', zoom: cam.zoom, A,
    allIn, autoShoot: S.autoShoot, busy: autoBusy || shooting || bursting, aiReady, aiFailed: visionStatus() === 'failed',
  });
  paintShutterRing(pilot.type === 'none' ? 0 : d.score / 100, d.score >= GOOD && !d.fail);
  // 4) rolling buffer of the moment: full-quality frames with their live score
  // (LANDSCAPE only: PEOPLE takes a fresh burst after its countdown)
  if (scenery && !pilot.night && !zooming && !autoBusy && !d.fail && d.score >= 55 && now - momentAt > MOMENT_EVERY) bufferMoment(now, d.score);
  if (d.fail && d.fail !== 'eyes' && d.fail !== 'ready' && moment.length) clearMoment();
  if (d.fire) fireAuto();
  paintAutoDebug(now);
}

// The moment buffer: the last ~0.8 s of good frames (same view, full resolution),
// so the saved photo is the best of the moment, not just the last frame.
const MOMENT_MAX = 6, MOMENT_EVERY = 130, MOMENT_AGE = 1200;
let moment = [], momentAt = 0, momentKey = '';
function bufferMoment(now, score) {
  const rect = captureRect(), key = `${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.w)},${Math.round(rect.h)}`;
  if (key !== momentKey) { clearMoment(); momentKey = key; }
  momentAt = now;
  moment.push({ t: now, score, canvas: cam.grab(rect) });
  while (moment.length > MOMENT_MAX || (moment.length && now - moment[0].t > MOMENT_AGE)) freeCanvas(moment.shift().canvas);
}
function clearMoment() { moment.forEach(m => freeCanvas(m.canvas)); moment = []; momentKey = ''; }
// Head areas of the people AUTO is framing (0–1 of the viewfinder), for the eyes check.
function headRois() {
  const r = result, A = F.w / F.h;
  if (!r?.members?.length || !r.eyes?.length) return null;
  return r.members.map((b, i) => {
    const e = r.eyes[i];
    if (!e) return null;
    const side = Math.max(e.head ? 3 * e.head : 0.3 * b.w, 0.06); // ~3 head-widths: the whole face with margin
    return { x: (e.x - side / 2) / A, y: e.y - side * 0.45, w: side / A, h: side };
  }).filter(Boolean);
}
// Eyes and smiles right now: only the head areas are cut out of the live picture.
let blindEyes = 0;
async function liveEyes() {
  const rois = headRois();
  if (!rois?.length) return null;
  const r = captureRect(), crops = [];
  for (const q of rois.slice(0, 6)) {
    const x0 = clamp(q.x, 0, 1), y0 = clamp(q.y, 0, 1), x1 = clamp(q.x + q.w, 0, 1), y1 = clamp(q.y + q.h, 0, 1);
    if ((x1 - x0) * r.w < 12 || (y1 - y0) * r.h < 12) continue;
    const c = cam.grab({ x: r.x + r.w * (cam.mirrored ? 1 - x1 : x0), y: r.y + r.h * y0, w: r.w * (x1 - x0), h: r.h * (y1 - y0) }, 256);
    crops.push(await createImageBitmap(c)); freeCanvas(c);
  }
  if (!crops.length) return null;
  const f = (await checkFaces([crops], 4000))[0];
  if (f.faces) { blindEyes = 0; return { faces: f.faces, open: f.eyes, smile: f.smile }; }
  if (++blindEyes % 3 !== 1) return { faces: 0, open: null, smile: null };
  const c = cam.grab(r, 640), e = await checkEyes(c).catch(() => null); // very close or tilted faces: look at the whole picture
  freeCanvas(c);
  return e && { faces: e.faces, open: e.open, smile: null };
}
// LANDSCAPE picks the lens: 0.5× for wide views, squares and streets; 1× for a
// single building (so it doesn't lean) and at night (the main lens sees more
// light). At most one change until the phone is pointed somewhere else.
function lensFor() {
  const pl = result?.place;
  if (!pl || pilot.type === 'none') return null;
  if (pilot.night || pilot.type === 'architecture') return 1;
  if (pilot.type === 'city') return 0.5;
  // per kind of nature: big views wide; a path, a flower or a small subject at 1×
  const nat = pilot.nature;
  if (nat === 'forest' || nat === 'closeup') return 1;
  if (nat === 'meadow' || nat === 'snow') return pl.subj ? 1 : 0.5;
  if (nat === 'alpine' || nat === 'coast' || nat === 'desert') return pl.skyOpen > 0.12 ? 0.5 : null;
  return pl.skyOpen > 0.3 ? 0.5 : null; // an open view; a forest or a close-up keeps the lens it has
}
function autoLens(now) {
  if (pilot.kind !== 'landscape' || !cam.ultraId || cam.facing !== 'environment' || pilot.needChange || now - pilot.lockedAt < 500) return false;
  if (lensAt && lastFastAt < lensAt) return false;
  const want = lensFor(), have = cam.lens === 'ultra' ? 0.5 : 1;
  if (!want || want === have) return false;
  if (lensAt && now - lensAt < 6000 && pilot.type === 'landscape') return false; // the other lens can look like another kind of place: no back and forth
  lensAt = now;
  setLens(want);
  return true;
}
async function setLens(z) {
  autoZoomAt = performance.now(); zoomSettle = autoZoomAt + 4000; // no judging while the camera changes over
  const a = viewState();
  try {
    await cam.setZoom(z); snapBase = null; autoLensOn = z < 1; settled = null;
    framer.remap(box => remapBox(box, a, viewState())); result = null; lastSend = 0;
    renderZoomPills(); applyVideoTransform();
    autoView = viewState();
  } catch (e) { dlog('auto', 'lens change failed', e); healCamera(); } finally { lensAt = performance.now(); zoomSettle = lensAt + 350; }
}
// The score ring around the shutter: fills as the moment gets better, yellow from 70.
function paintShutterRing(p, good = false) {
  const sh = $('#shutter');
  const q = Math.round(p * 100) / 100;
  if (sh._p !== q) { sh._p = q; sh.style.setProperty('--p', q); }
  sh.classList.toggle('arming', p > 0);
  sh.classList.toggle('good', good);
}

// Sharpness of a canvas (variance of the Laplacian on a 256 px copy) — the
// fallback ranking when the AI can't score the burst.
function localSharp(c) {
  const w = 256, h = Math.max(8, Math.round((256 * c.height) / c.width)), t = makeCanvas(w, h), g = t.getContext('2d', { willReadFrequently: true });
  g.drawImage(c, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data, L = new Float32Array(w * h);
  for (let i = 0; i < L.length; i++) L[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];
  freeCanvas(t);
  let s = 0, s2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x, v = 4 * L[i] - L[i - 1] - L[i + 1] - L[i - w] - L[i + w]; s += v; s2 += v * v; n++; }
  return s2 / n - (s / n) ** 2;
}

// The auto shot. PEOPLE: a short countdown, then 3 fresh frames. LANDSCAPE: the
// buffered frames of this moment plus two fresh ones, or a stack of 6 at night.
async function fireAuto() {
  if (autoBusy || !camRunning || !cam.ready) return;
  autoBusy = true;
  const kind = pilot.kind;
  try {
    if (kind === 'people' && !(await autoCountdown())) return;
    if (!isAuto() || pilot.kind !== kind || !camRunning || !cam.ready) return;
    burstBusy = true;
    if (kind === 'landscape' && pilot.night) await autoNight(); else await autoBurst(kind);
  } catch (e) {
    autoFault(e);
    toast('Auto shot failed — tap to shoot', 1800);
  } finally { autoBusy = burstBusy = false; }
}
// 3-2-1 for selfies, 2-1 with the back camera. The shutter button cancels it; it
// also stops by itself when someone leaves the frame or the phone swings away.
async function autoCountdown() {
  const el = $('#countdown'), n = cam.facing === 'user' ? 3 : 2, ms = cam.facing === 'user' ? 800 : 600, t0 = performance.now();
  const me = counting = { cancel: false, auto: true };
  let badAt = 0, lost = false;
  const watch = () => {
    const now = performance.now(), f = pilot.decision?.fail;
    if (['subject', 'everyone', 'light', 'ai'].includes(f)) badAt ||= now; else badAt = 0;
    lost = lost || (badAt && now - badAt > 500) || lastFastAt > t0 + 150;
    return me.cancel || lost || !camRunning || !isAuto() || screen !== 'camera';
  };
  shutter.classList.add('counting');
  try {
    count: for (let i = n; i > 0; i--) {
      el.hidden = false; el.textContent = i;
      el.classList.remove('tick'); void el.offsetWidth; el.classList.add('tick');
      for (const end = performance.now() + ms; performance.now() < end;) { await sleep(40); if (watch()) break count; }
    }
    // someone just blinked: give them a moment
    for (const end = performance.now() + 700; !watch() && pilot.eyesFresh(performance.now()) && pilot.eyes.faces && pilot.eyes.open < 0.5 && performance.now() < end;) await sleep(40);
  } finally { el.hidden = true; shutter.classList.remove('counting'); if (counting === me) counting = null; }
  if (me.cancel) pilot.cancelArm(performance.now());
  else if (lost) pilot.onReject(performance.now(), 'Moved — hold still for the next one');
  return !me.cancel && !lost && camRunning && isAuto();
}

async function autoBurst(kind) {
  const t0 = performance.now(), type = pilot.type, liveScore = pilot.score, people = kind === 'people', rect = captureRect();
  let cands = [];
  try {
    feedback();
    if (!people) { // the moment so far (same framing only)
      cands = moment.filter(m => t0 - m.t < MOMENT_AGE).map(m => ({ canvas: m.canvas, score: m.score, t: m.t }));
      moment = moment.filter(m => !cands.some(c => c.canvas === m.canvas));
    }
    clearMoment();
    const buffered = cands.length, rois = people ? headRois() : null, b = result?.box, A = F.w / F.h;
    await new Promise(r => requestAnimationFrame(r));
    for (let i = 0; i < (people ? 3 : 2); i++) {
      if (i) { await cam.nextFrame(); await sleep(people ? 90 : 40); }
      cands.push({ canvas: cam.grab(rect), score: liveScore, t: performance.now() });
    }
    const t1 = performance.now();
    const how = await rateBurst(cands, kind, rois, b && { x: clamp(b.x / A, 0, 0.95), y: clamp(b.y, 0, 0.95), w: Math.min(1, b.w / A), h: Math.min(1, b.h) });
    const best = AutoPilot.pick(cands, kind), bs = cands[best], ms = Math.round(performance.now() - t1);
    const why = people && bs.faces && bs.eyes != null && bs.eyes < 0.5 ? 'Eyes closed — trying again' : null;
    pilot.lastBurst = { at: t0, n: cands.length, best, buffered, ms, ...how, scores: cands.map(x => ({ live: x.score, sharp: Math.round(x.sharp), eyes: x.eyes == null ? null : +x.eyes.toFixed(2), aes: x.aes == null ? null : +x.aes.toFixed(2), like: x.like ?? null, out: !!x.out, total: x.total, ago: Math.round(t0 - x.t) })), rejected: why };
    dlog('auto', `burst check: ${ms} ms (${how.steps}) for ${cands.length} frames`);
    if (why) { pilot.onReject(performance.now(), why); cands.forEach(c => freeCanvas(c.canvas)); return; }
    const recs = [];
    for (let i = 0; i < cands.length; i++) recs[i] = i === best || S.autoKeepAll ? await autoRec(cands[i].canvas, type, { score: cands[i].score, burst: S.autoKeepAll, best: i === best }, i) : null;
    flyToThumb(bs.canvas, rect);
    queueSave(recs[best], bs.canvas);
    cands.forEach((c, i) => { if (i === best) return; if (recs[i]) queueSave(recs[i], c.canvas); else freeCanvas(c.canvas); });
    autoDone(recs[best], bs.score);
  } catch (e) { cands.forEach(c => freeCanvas(c.canvas)); throw e; }
}
// The burst check, slimmed to what decides: 1) sharpness of the subject on small
// copies, 2) eyes and smiles (PEOPLE) or 3) the aesthetic model (LANDSCAPE) for
// the few sharpest only. The subject and heads come from the last live frame.
async function rateBurst(cands, kind, rois, box) {
  const ai = visionStatus() === 'ready', ta = performance.now();
  let q = ai ? await burstSharpness(cands.map(c => c.canvas), kind === 'people' ? box : null).catch(() => null) : null;
  const viaAI = !!q;
  q ||= cands.map(c => ({ sharp: localSharp(c.canvas) }));
  cands.forEach((c, i) => { c.sharp = q[i].sharp; c.eyes = null; c.faces = 0; });
  const top = cands.slice().sort((x, y) => y.sharp - x.sharp).slice(0, 3);
  cands.forEach(c => (c.out = !top.includes(c)));
  const tb = performance.now();
  let what = 'sharpness only';
  if (viaAI && kind === 'people' && rois?.length) {
    const r = await checkFaces(await Promise.all(top.map(c => faceCrops(c.canvas, rois)))).catch(() => null);
    if (r?.some(f => f.model)) { what = 'eyes'; top.forEach((c, i) => Object.assign(c, { eyes: r[i].eyes, faces: r[i].faces, smile: r[i].smile })); }
    if (r && !r.some(f => f.faces)) { const e = await checkEyes(top[0].canvas).catch(() => null); if (e?.faces) Object.assign(top[0], { eyes: e.open, faces: e.faces }); } // no face in the cut-outs: look at the whole picture once
  } else if (kind === 'landscape' && aesWarm && !lowPower) {
    const r = await aestheticAll(top.map(c => c.canvas), 900);
    if (r) { what = 'aesthetic'; top.forEach((c, i) => (c.aes = r[i])); }
  }
  // the same three frames against your references
  if (viaAI && kind === 'landscape' && pilot.like != null && !lowPower) {
    const id = pilot.pack.id, m = await refs.match(await Promise.all(top.map(c => toBitmap(c.canvas, 384))), 900).catch(() => null);
    if (m) { what += ' + references'; top.forEach((c, i) => (c.like = m[i]?.packs[id] ?? null)); }
  }
  return { viaAI, eyesChecked: what === 'eyes', steps: `sharpness ${Math.round(tb - ta)} · ${what} ${Math.round(performance.now() - tb)}` };
}
async function autoNight() {
  const type = pilot.type, score = pilot.score, rect = captureRect(), t0 = performance.now();
  clearMoment();
  pilot.flash = { text: 'Night — hold still', until: t0 + 1500 };
  const { captureNight } = await import('./night.js');
  const canvas = await captureNight(cam, rect);
  feedback();
  const rec = await autoRec(canvas, type, { score, night: true });
  Object.assign(rec.edits, { exposure: Math.round(softEv * 50) + 20, shadows: 25, nr: 25 });
  pilot.lastBurst = { at: t0, n: 6, best: 0, buffered: 0, ms: Math.round(performance.now() - t0), viaAI: false, steps: 'night: 6 frames stacked', scores: [], rejected: null };
  flyToThumb(canvas, rect);
  queueSave(rec, canvas);
  autoDone(rec, score);
}
async function autoRec(canvas, type, meta, i = 0) {
  const { freshEdits } = await glMod();
  const edits = freshEdits();
  if (softEv) edits.exposure = Math.round(softEv * 50);
  edits.geo.straighten = pilot.straighten(type); // level horizons and walls, as an editable straighten
  return { id: uid(), created: Date.now() + i, w: canvas.width, h: canvas.height, fav: false, albums: [], edits, smart: null, meta: shotMeta({ mode: 'auto', scene: type, ...(pilot.kind === 'landscape' && pilot.pack ? { pack: pilot.pack.id } : {}), ...(type === 'landscape' && pilot.nature ? { nature: pilot.nature } : {}), ...meta }) };
}
function autoDone(rec, score) {
  lastShotId = rec.id;
  pilot.onShot(performance.now(), { box: framer.target ? { ...framer.target } : null, id: rec.id, score });
  showUndo();
}
function showUndo() {
  const b = $('#auto-undo');
  b.style.top = `${(parseFloat($('#zoom-pills').style.top) || stage.clientHeight - 200) - ($('#pack-chip').hidden ? 50 : 90)}px`; // just above the zoom buttons (and the pack chip)
  b.hidden = false;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => (b.hidden = true), 6000);
}
$('#auto-undo').onclick = async () => {
  const b = $('#auto-undo');
  b.hidden = true; clearTimeout(undoTimer);
  const id = lastShotId; lastShotId = null;
  if (!id) return;
  await saveQueue; // it may still be saving
  const scenery = pilot.kind === 'landscape', pack0 = pilot.pack?.id || null;
  const shot = scenery && refs?.refCount() && !lowPower ? await getPreview(id).catch(() => null) : null;
  try { await deletePhotos([id]); await refreshThumb(); } catch { /* already gone */ }
  pilot.onUndo(performance.now());
  // that look counts a little against views like it (only its fingerprint is kept)
  if (shot) decodeImage(shot, 1e6).then(im => refs.learnNo(im, pack0)).catch(e => dlog('ai', 'could not learn from the deleted photo', e));
};

// Debug panel (Settings › AUTO debug info): what AUTO sees and why it did or didn't shoot.
function paintAutoDebug(now) {
  const el = $('#auto-debug');
  if (!S.autoDebug || !isAuto()) { if (!el.hidden) el.hidden = true; return; }
  if (now - dbgAt < 250) return;
  dbgAt = now;
  el.hidden = false;
  el.style.top = `${F.y + 64}px`;
  const d = pilot.decision, r = result, sc = pilot.ema, esc2 = x => String(x).replace(/[&<]/g, c => (c === '&' ? '&amp;' : '&lt;'));
  const top = Object.entries(sc).sort((a, b) => b[1] - a[1]);
  const pl = r?.place, L = pilot.lastBurst, deg = v => (v == null ? '–' : `${v.toFixed(0)}°`);
  const lines = [
    `<b>${S.view.toUpperCase()}</b> · AI ${visionStatus()}${r?.basic ? ' (rule-based)' : ''} · ${Math.round(anaMs)} ms/frame · zoom ${cam.zoom.toFixed(2)}× (${cam.lens === 'ultra' ? 'ultra-wide ' : ''}lens ${(cam.hasHwZoom ? cam.hw : 1).toFixed(2)} × crop ${cam.digital.toFixed(2)})`,
    `scene <b>${pilot.type}</b> ${sceneName(pilot.type, pilot.count, pilot.nature) ? '(' + sceneName(pilot.type, pilot.count, pilot.nature) + ')' : ''} · confidence ${pilot.conf.toFixed(2)}${pilot.type !== 'none' ? ` · locked ${((now - pilot.lockedAt) / 1000).toFixed(1)} s` : ''} · ` + top.map(([k, v]) => `${k} ${v.toFixed(2)}`).join(' · '),
    r ? `frame: ${r.people ?? 0} people · luma ${Math.round(r.luma ?? 0)} · motion ${(r.motion ?? 0).toFixed(1)} · sharp ${r.sharp ?? '–'}${r.horizon ? ` · horizon ${r.horizon.y.toFixed(2)} / ${r.horizon.angle.toFixed(1)}°` : ''} · camera ${deg(elev == null ? null : cam.facing === 'user' ? -elev : elev)}`
      + (r.light ? ` · face ${r.light.face} / behind ${r.light.back ?? '–'}` : '') + (pl ? ` · urban ${pl.urban} green ${pl.green.toFixed(2)} sky ${pl.skyOpen.toFixed(2)} lines ${pl.vp?.s ?? 0}${r.block ? ` · ${r.block.what} in the way` : ''}${pl.subj ? ` · subject ${pl.subj.what} at ${(pl.subj.x / (F.w / F.h)).toFixed(2)}` : ''}${pl.snow?.share > 0.2 ? ` · snow ${pl.snow.luma}` : ''}${pl.sun ? ' · sun in view' : ''}${pl.haze ? ' · hazy' : ''} · ${Object.entries(pl.natures || {}).filter(e => e[1] >= 0.1).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' ')}` : '') : 'frame: —',
    d?.parts ? `<b>score ${d.score}</b> · ` + Object.keys(d.weights).map(k => `${k} ${Math.round((d.parts[k] ?? 1) * d.weights[k])}/${d.weights[k]}`).join(' · ') + (moment.length ? ` · buffer ${moment.length}` : '') : '',
    pilot.kind === 'landscape' ? refsDebug(esc2) : '',
    d ? 'stops ' + d.gates.map(g => `<span class="${g.ok ? 'yes' : 'no'}">${g.ok ? '✓' : '✗'}${g.id}${g.info ? ' ' + esc2(g.info) : ''}</span>`).join('  ') : '',
    d ? `decision: ${d.fire || counting?.auto ? 'SHOOT — ' + esc2(d.fire ? d.why : pilot.lastFire?.why) : S.autoShoot ? (d.fail ? 'waiting — ' + esc2(d.why) : esc2(d.why)) : 'auto-shoot off'}${d.unsure ? ' · below 70 for 5 s → tap to shoot' : ''}` : '',
    L ? `last shot: <b>burst check: ${L.ms} ms</b> (${L.steps}) · best of ${L.n}${L.buffered ? ` (${L.buffered} buffered)` : ''} → ${L.rejected ? 'rejected: ' + esc2(L.rejected) : 'kept #' + (L.best + 1)}` + (L.scores.length ? ' · ' + L.scores.filter(x => !x.out).map(x => `${x.total}(${x.live}${x.eyes != null ? ' e' + x.eyes : ''}${x.aes != null ? ' a' + x.aes : ''}${x.like != null ? ' l' + x.like : ''})`).join(' ') : '') : 'last shot: —',
  ];
  el.innerHTML = lines.filter(Boolean).join('\n');
}
// Which pack is active, how much the view looks like it, and the nearest references.
function refsDebug(esc2) {
  if (!refs?.refCount()) return 'references: none yet (Library › ⋯ › Reference photos)';
  if (lowPower) return 'references: off in low power';
  const p = pilot.pack, m = pilot.match, near = p && m?.near[p.id], list = p ? refs.refsOf(p.id) : [];
  return `pack <b>${esc2(p?.name || 'none')}</b>${S.pack === 'auto' ? ' (auto)' : ''} · <b>like ${pilot.like ?? '–'}</b>` + (m ? ` · ${refs.packs().filter(q => m.packs[q.id] != null).map(q => `${esc2(q.name)} ${m.packs[q.id]}`).join(' · ')}` : '')
    + (near ? `\nnearest: ${near.map(n => { const i = list.findIndex(r => r.id === n.id); return `${esc2(list[i]?.name || '#' + (i + 1))} ${n.s}`; }).join(' · ')}` : '');
}

// ============================================================ capture
const shutter = $('#shutter');
let counting = null, held = false, saveQueue = Promise.resolve(), pending = 0, bursting = false, shooting = false;

shutter.addEventListener('pointerdown', e => {
  e.preventDefault();
  primeAudio();
  held = true;
  shutter.classList.add('press');
  if (isAuto()) return;
  if (S.burst && !S.timer && !counting && S.mode !== 'night') runBurst();
});
const release = () => { held = false; shutter.classList.remove('press'); };
shutter.addEventListener('pointerup', async () => {
  const wasHeld = held;
  release();
  if (!wasHeld) return;
  if (counting) { toast(counting.auto ? 'Cancelled — tap again to shoot' : 'Timer cancelled', 1200); counting.cancel = true; return; }
  if (isAuto()) {
    if (autoBusy) return;
    // a tap always shoots now (the best buffered moment if AUTO was nearly there)
    pilot.cancelArm(performance.now()); shoot(); return;
  }
  if (S.burst && !S.timer && S.mode !== 'night') return; // burst already running
  if (S.timer && !(await countdown(S.timer))) return;
  if (S.burst && S.mode !== 'night') runBurst(true); else shoot();
});
shutter.addEventListener('pointercancel', release);
shutter.addEventListener('pointerleave', () => { if (!S.burst) release(); });

async function countdown(sec) {
  const el = $('#countdown');
  counting = { cancel: false };
  const me = counting;
  shutter.classList.add('counting');
  for (let i = sec; i > 0; i--) {
    if (me.cancel) break;
    el.hidden = false; el.textContent = i;
    el.classList.remove('tick'); void el.offsetWidth; el.classList.add('tick');
    await sleep(1000);
  }
  el.hidden = true;
  shutter.classList.remove('counting');
  counting = null;
  return !me.cancel;
}

async function runBurst(afterTimer = false) {
  if (bursting || !camRunning) return;
  bursting = true;
  const badge = $('#burst-count'), ids = [];
  // Tap = 5 frames, hold = keep going (max 30). Rate is limited by JPEG encoding.
  while (ids.length < 30 && (ids.length < 5 || (held && !afterTimer))) {
    while (pending >= 2) await sleep(16);
    const id = await captureOne({ burst: true });
    if (!id) break;
    ids.push(id);
    badge.hidden = false; badge.textContent = ids.length;
  }
  await saveQueue;
  await sleep(200);
  badge.hidden = true;
  bursting = false;
  if (ids.length >= 3) (await lib()).bestShot(ids);
}

function feedback() {
  const fl = $('#flash');
  fl.classList.remove('go'); void fl.offsetWidth; fl.classList.add('go');
  vf.classList.remove('squeeze'); void vf.offsetWidth; vf.classList.add('squeeze');
  if (S.sound) shutterSound();
}

// Flash: torch on the rear camera where the browser allows it, a white screen on the front.
async function withFlash(run) {
  const want = S.flash === 'on' || (S.flash === 'auto' && lastLuma < 40);
  if (!want) { flashUsed = 'off'; return run(); }
  if (cam.facing === 'user') {
    const f = $('#screen-flash');
    f.classList.add('on'); flashUsed = 'screen';
    await sleep(280);
    try { return await run(); } finally { f.classList.remove('on'); flashUsed = 'off'; }
  }
  if (cam.hasTorch && (await cam.setTorch(true))) {
    flashUsed = 'torch';
    await sleep(350);
    try { return await run(); } finally { cam.setTorch(false); flashUsed = 'off'; }
  }
  flashUsed = 'unavailable';
  try { return await run(); } finally { flashUsed = 'off'; }
}

// The shot shrinks from the viewfinder into the thumbnail (transform/opacity only).
function flyToThumb(canvas, rect) {
  try {
    const fly = $('#fly'), th = $('#thumb').getBoundingClientRect();
    const s = Math.min(1, 240 / Math.max(canvas.width, canvas.height));
    const c = makeCanvas(Math.max(1, Math.round(canvas.width * s)), Math.max(1, Math.round(canvas.height * s)));
    c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
    fly.style.backgroundImage = `url(${c.toDataURL('image/jpeg', 0.7)})`;
    freeCanvas(c);
    const st = stage.getBoundingClientRect();
    const A = canvas.width / canvas.height;
    let w = F.w, h = w / A; if (h > F.h) { h = F.h; w = h * A; }
    const x0 = st.left + F.x + (F.w - w) / 2, y0 = st.top + F.y + (F.h - h) / 2;
    Object.assign(fly.style, { width: `${w}px`, height: `${h}px`, transition: 'none', opacity: '1', transform: `translate(${x0}px, ${y0}px)` });
    void fly.offsetWidth;
    const k = Math.max(th.width / w, th.height / h);
    fly.style.transition = 'transform .38s var(--ease), opacity .38s ease-in';
    fly.style.transform = `translate(${th.left + th.width / 2 - (w * k) / 2}px, ${th.top + th.height / 2 - (h * k) / 2}px) scale(${k})`;
    fly.style.opacity = '0.35';
    clearTimeout(fly._t);
    fly._t = setTimeout(() => { fly.style.transition = 'opacity .12s'; fly.style.opacity = '0'; }, 380);
  } catch { /* purely cosmetic */ }
}

async function shoot() {
  if (shooting) return;
  shooting = true;
  try { await withFlash(() => (S.mode === 'night' || (S.view === 'landscape' && pilot.night && performance.now() - lastMoveAt > 300) ? captureNightShot() : captureOne())); }
  finally { shooting = false; }
}

// What the camera really reported for this shot (track settings, flash used,
// stream size) and how it will be processed. Shown in the photo's Info panel.
let flashUsed = 'off';
const shotMeta = extra => ({ view: S.view, zoom: +cam.zoom.toFixed(2), aspect: S.ratio, facing: cam.facing, lens: cam.lens, track: cam.snapshot(), flash: flashUsed, processing: S.processing, ...extra });

// What to save: after a snap, the original is the wider view you framed and the
// snap is stored as a (removable) crop — so the photo shows exactly the box, at
// the stream's native resolution. Otherwise the live suggestion is kept, unapplied.
function smartCapture() {
  const rect = captureRect();
  if (snapBase) {
    const base = captureRect(snapBase);
    let x = (rect.x - base.x) / base.w;
    const y = (rect.y - base.y) / base.h, w = rect.w / base.w, h = rect.h / base.h;
    if (cam.mirrored) x = 1 - x - w; // the grab is mirrored for selfies
    const crop = { x: clamp(x, 0, 1 - w), y: clamp(y, 0, 1 - h), w: Math.min(1, w), h: Math.min(1, h) };
    return { rect: base, smart: { crop, applied: true, from: 'snap', geoKey: '0|0', at: Date.now() } };
  }
  const t = framer.target, A = F.w / F.h;
  if (guideOn() && t && !framer.aligned && t.w <= A * 1.001 && t.h <= 1.001) {
    // keep the suggested frame's shape, nudged inside the picture
    const w = t.w / A, h = t.h, inside = (Math.min(1, t.x / A + w) - Math.max(0, t.x / A)) * (Math.min(1, t.y + h) - Math.max(0, t.y)) / (w * h);
    if (inside > 0.8) return { rect, smart: { crop: { x: clamp(t.x / A, 0, 1 - w), y: clamp(t.y, 0, 1 - h), w, h }, applied: false, from: 'live', geoKey: '0|0', at: Date.now() } };
  }
  return { rect, smart: null };
}

async function captureOne({ burst = false } = {}) {
  if (!camRunning || !cam.ready) { toast('Camera isn’t ready'); return null; }
  const { rect, smart } = smartCapture();
  feedback();                                          // instant flash + sound
  await new Promise(r => requestAnimationFrame(r));    // let the flash paint before the grab
  const canvas = cam.grab(rect);
  if (!burst) flyToThumb(canvas, rect);
  const { freshEdits } = await glMod();
  const edits = freshEdits();
  if (softEv) edits.exposure = Math.round(softEv * 50);
  if (smart?.applied) edits.geo.crop = { ...smart.crop };
  const rec = {
    id: uid(), created: Date.now(), w: canvas.width, h: canvas.height, fav: false, albums: [], edits, smart,
    meta: shotMeta({ mode: S.mode, burst }),
  };
  queueSave(rec, canvas, { portrait: S.mode === 'portrait' && !burst });
  if (!burst) await sleep(60);
  return rec.id;
}

async function captureNightShot() {
  if (!camRunning || !cam.ready) { toast('Camera isn’t ready'); return; }
  const ui = $('#night-ui'), bar = $('i', ui);
  ui.hidden = false; bar.style.transform = 'scaleX(0)';
  if (S.sound) shutterSound();
  try {
    const { captureNight } = await import('./night.js');
    const { rect, smart } = smartCapture();
    const canvas = await captureNight(cam, rect, { onProgress: p => (bar.style.transform = `scaleX(${p})`) });
    feedback();
    const { freshEdits } = await glMod();
    const edits = freshEdits();
    // stacked frames are cleaner, so lift the shadows and add gentle NR as editable defaults
    Object.assign(edits, { exposure: Math.round(softEv * 50) + 20, shadows: 25, nr: 25 });
    if (smart?.applied) edits.geo.crop = { ...smart.crop };
    const rec = {
      id: uid(), created: Date.now(), w: canvas.width, h: canvas.height, fav: false, albums: [], edits, smart,
      meta: shotMeta({ mode: 'night', night: true }),
    };
    queueSave(rec, canvas);
    toast('Night shot saved — 6 frames stacked', 1800);
  } catch { toast('Night capture failed — try again'); }
  finally { ui.hidden = true; }
}

function queueSave(rec, canvas, { portrait = false } = {}) {
  pending++;
  saveQueue = saveQueue.then(async () => {
    try {
      const original = await canvasToBlob(canvas, 'image/jpeg', 0.95);
      if (rec.meta?.processing === 'enhanced') await enhanceRec(rec, canvas);
      const { makeDerived } = await renderMod();
      const { preview, thumb } = await makeDerived(rec, canvas);
      rec.thumb = await pack(thumb);
      await addPhoto(rec, original, preview);
      setThumb(thumb);
      if (portrait) portraitJob(rec, canvas).finally(() => queueScore(rec.id));
      else { freeCanvas(canvas); queueScore(rec.id); }
    } catch (e) {
      toast(e?.name === 'QuotaExceededError' ? 'Storage full — delete or back up some photos' : 'Couldn’t save photo');
      freeCanvas(canvas);
    } finally { pending--; }
  });
}

// Settings › Processing › Enhanced: auto tone + sharpening + noise reduction,
// computed from this photo and stored as normal (editable, removable) edits.
// The saved original stays untouched either way.
async function enhanceRec(rec, canvas) {
  try {
    const { measure, recipe } = await import('./styles.js');
    const k = Math.min(1, 384 / Math.max(canvas.width, canvas.height)), small = makeCanvas(canvas.width * k, canvas.height * k);
    small.getContext('2d', { willReadFrequently: true }).drawImage(canvas, 0, 0, small.width, small.height);
    const look = recipe('natural', measure(small)).adj; // same engine as Auto Edit › Natural: tone and colour fitted to this photo
    freeCanvas(small);
    const add = { ...look, sharpness: 22, nr: Math.max(12, look.nr || 0) };
    for (const [key, v] of Object.entries(add)) if (typeof v === 'number') rec.edits[key] = Math.round(clamp((rec.edits[key] || 0) + v, key === 'sharpness' || key === 'nr' ? 0 : -100, 100));
    rec.meta.enhanced = Object.fromEntries(Object.entries(add).filter(([, v]) => typeof v === 'number' && v));
  } catch { rec.meta.processing = 'natural'; }
}

// Portrait mode: segment the person in the background and turn on blur (adjustable later).
async function portraitJob(rec, canvas) {
  try {
    const r = await segmentPerson(canvas);
    if (!r || r.coverage < 0.02) return;
    const c = makeCanvas(r.w, r.h), g = c.getContext('2d'), img = g.createImageData(r.w, r.h);
    for (let i = 0; i < r.data.length; i++) { const v = r.data[i]; img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = 255; }
    g.putImageData(img, 0, 0);
    await putMask(rec.id, await canvasToBlob(c, 'image/png'));
    rec.edits.bokeh = 45;
    const { makeDerived } = await renderMod();
    const { preview, thumb } = await makeDerived(rec, canvas);
    rec.thumb = await pack(thumb);
    await savePhoto(rec, preview);
    setThumb(thumb);
  } catch { /* blur stays off; can be added in the editor */ }
  finally { freeCanvas(canvas); }
}

// Photos are scored when nothing else needs the AI: not while AUTO is lining up or taking a shot.
whenIdle(() => !lowPower && screen !== 'editor' && !autoBusy && !shooting && !bursting && !counting && !pending && (screen !== 'camera' || !isAuto() || pilot.needChange || pilot.score < 45));

let thumbUrl = null;
function setThumb(blob) {
  const t = $('#thumb');
  if (thumbUrl) URL.revokeObjectURL(thumbUrl);
  thumbUrl = blob ? URL.createObjectURL(blob) : null;
  t.style.backgroundImage = thumbUrl ? `url(${thumbUrl})` : '';
  t.classList.remove('pop'); void t.offsetWidth; t.classList.add('pop');
}
async function refreshThumb() {
  try { setThumb(unpack((await latestPhoto())?.thumb)); } catch (e) { dlog('error', 'thumbnail', e); } // the button still opens the library
}

async function flipCamera() {
  $('#flip').classList.toggle('spin');
  framer.reset(); result = null;
  softEv = hwEv = 0; S.ev = 0; save('ev'); $('#ev-badge').hidden = true;
  cam.zoom = 1; S.zoom = 1; save('zoom'); snapBase = null;
  if (isAuto()) { if (counting?.auto) counting.cancel = true; pilot.reset(); autoView = null; settled = null; lastTarget = null; lensAt = 0; autoLensOn = false; clearMoment(); } // AUTO stays on, with a fresh look
  await startCamera(cam.facing === 'user' ? 'environment' : 'user');
}
$('#flip').onclick = flipCamera;
$('#thumb').onclick = openLib;

// ============================================================ navigation
function show(name) {
  for (const s of $$('.screen')) s.classList.toggle('active', s.id === name || s.id === 'camera');
  const leavingCamera = screen === 'camera' && name !== 'camera';
  screen = name;
  if (leavingCamera) stopCamera();
  if (name === 'camera') { packKey = ''; paintPackChip(); if (pendingReload) { location.reload(); return; } startCamera(); refreshThumb(); }
}

// ============================================================ settings sheet
const LICENSES = [
  ['MediaPipe Tasks Vision (pose, face, object, person segmentation, Magic Touch cut-out model, MobileNet-V3 image embedder)', 'Apache License 2.0 · Google LLC'],
  ['TensorFlow.js core, CPU backend and TFLite runtime', 'Apache License 2.0 · Google LLC'],
  ['NIMA aesthetic model (MobileNet), idealo/image-quality-assessment via litert-community', 'Apache License 2.0'],
  ['qrcode-generator', 'MIT License · Kazuhiko Arase'],
  ['Fonts: Archivo Black, Nunito, Bebas Neue, Playfair Display, Abril Fatface, Pacifico, Lobster, Caveat, Righteous, Monoton, Space Mono', 'SIL Open Font License 1.1 · their designers'],
  ['Fonts: Permanent Marker, Special Elite', 'Apache License 2.0 · Font Diner / Astigmatic'],
  ['Lens app, film looks, frames, 64 stickers, effects, icons and artwork', 'Original work'],
];
function openSettings() {
  openSheet(async (s, close) => {
    const row = (label, sub, key, on = S[key]) => `<div class="row"><div>${label}<small>${sub}</small></div><button class="toggle ${on ? 'on' : ''}" data-k="${key}" role="switch" aria-checked="${!!on}" aria-label="${label}"></button></div>`;
    s.innerHTML = `<h2>Settings</h2>
      <div class="privacy">${icon('lock')}<p><b>Photos never leave your phone.</b> No accounts, no tracking, no ads. After the first open, Lens never uses the internet.</p></div>
      <h3 class="sec">Photos</h3>
      <div class="row"><div>My library<small>All photos stored in Lens</small></div><button class="btn small" data-lib>Open</button></div>
      <div class="row"><div>Photo recovery<small>A simple page that lists and saves every photo, even if the app has a problem</small></div><a class="btn small" href="recover.html">Open</a></div>
      <h3 class="sec">Camera</h3>
      ${row('Framing guide', 'The yellow box that suggests the best shot', 'guide')}
      <div class="row"><div>Grid<small data-grid></small></div><button class="btn small" data-grid-btn>Change</button></div>
      ${row('Level', 'Horizon line from the motion sensor', 'level')}
      ${row('Histogram', 'Brightness graph; red edge = clipped highlights', 'hist')}
      ${row('Zebras', 'Stripes over blown-out highlights', 'zebra')}
      ${row('Shutter sound', 'Follows the silent switch', 'sound')}
      ${row('Max resolution', 'Asks the camera for its largest frames (more detail, more battery)', 'maxRes')}
      <div class="row"><div>Pro Capture<small>Opens the iPhone Camera app for full-resolution photos with real camera data, then brings them into Lens</small></div><button class="btn small" data-pro>Open</button></div>
      <h3 class="sec">Processing</h3>
      <div class="row"><div>Photo look<small data-proc-sub></small></div><div class="seg-pick" data-proc><button data-v="natural">Natural</button><button data-v="enhanced">Enhanced</button></div></div>
      <p class="tool-note">Every photo keeps its untouched original. Enhanced adds auto tone, sharpening and noise reduction as normal edits you can change or remove. True RAW isn’t possible in a web app on iPhone — Safari only gives web apps processed video frames.</p>
      <h3 class="sec">AUTO modes (People, Landscape)</h3>
      ${row('Auto-shoot', 'Takes the photo when framing, focus and light are right', 'autoShoot')}
      ${row('Keep all burst frames', 'Each auto shot keeps the best frame; turn on to keep every frame', 'autoKeepAll')}
      ${row('AUTO debug info', 'Shows the mode, scores, burst check time and why it did or didn’t shoot', 'autoDebug')}
      <h3 class="sec">Saving</h3>
      ${row('Save original + edited', 'Saving to your phone starts on “Both”', 'withOriginal', store.get('withOriginal', false))}
      <div class="row"><div>Storage<small data-st>Checking…</small></div><button class="btn small" data-backup>Back up</button></div>
      <h3 class="sec">About</h3>
      <div class="row"><div>Version<small data-ver>Checking…</small></div></div>
      <div class="row" data-inst hidden><div>Home Screen app<small>Install Lens so it opens full-screen and offline</small></div><button class="btn small" data-inst-btn>How</button></div>
      <div class="row"><div>Welcome tour<small>The three intro screens</small></div><button class="btn small" data-tour>Show</button></div>
      <div class="row"><div>Licenses<small>Open-source parts inside Lens</small></div><button class="btn small" data-lic>View</button></div>
      <details class="limits"><summary>What a web camera can’t do on iPhone</summary><ul>
        <li>No RAW/ProRAW, Deep Fusion or Smart HDR: photos come from the live video stream (<b data-res>—</b>). Pro Capture uses the iPhone Camera app for full resolution.</li>
        <li>No manual ISO, shutter speed or focus distance, and no lens EXIF on in-app photos; exposure is saved as an edit when Safari doesn’t expose it.</li>
        <li>Night mode stacks video frames in software, and portrait blur uses person detection, not depth.</li>
        <li>No volume-button shutter or Live Photos; save to Photos with Share › Save Image.</li>
      </ul></details>
      <div class="btns"><button class="btn" data-close>Done</button></div>`;
    const gridLabel = () => ({ off: 'Off', thirds: 'Rule of thirds', golden: 'Golden ratio', center: 'Centre cross' }[S.grid]);
    $('[data-grid]', s).textContent = gridLabel();
    $('[data-grid-btn]', s).onclick = () => { S.grid = cycle(GRIDS, S.grid); save('grid'); syncChips(); drawGrid(); $('[data-grid]', s).textContent = gridLabel(); };
    $$('.toggle', s).forEach(t => (t.onclick = () => {
      const k = t.dataset.k;
      const v = k === 'withOriginal' ? !store.get(k, false) : !S[k];
      if (k === 'withOriginal') store.set(k, v); else { S[k] = v; save(k); }
      t.classList.toggle('on', v); t.setAttribute('aria-checked', v);
      if (k === 'guide') { if (v) { lastSend = 0; initVision(); } hintKey = '-'; syncFrameTools(); syncChips(); }
      if (k === 'level' && v) { if (store.get('motionAsk', '') !== 'granted') store.set('motionAsk', ''); enableMotion(true); }
      if (k === 'hist') $('#hist').hidden = !v;
      if (k === 'zebra') zebraMask = null;
      if (k === 'autoShoot') syncChips();
      if (k === 'autoDebug') dbgAt = 0;
      if (k === 'maxRes') { cam.maxRes = v; if (camRunning) startCamera(); resKey = ''; }
      if ((k === 'hist' || k === 'zebra') && v) initVision();
    }));
    $('[data-close]', s).onclick = () => close();
    $('[data-lib]', s).onclick = () => { close(); openLib(); };
    $('[data-pro]', s).onclick = () => { close(); proCapture(); };
    const procSub = { natural: 'Natural — no app processing, just what the camera saw', enhanced: 'Enhanced — auto tone, sharpening, noise reduction' };
    const syncProc = () => { $$('[data-proc] button', s).forEach(b => b.classList.toggle('on', b.dataset.v === S.processing)); $('[data-proc-sub]', s).textContent = procSub[S.processing]; };
    $('[data-proc]', s).onclick = ev => { const b = ev.target.closest('button'); if (!b) return; S.processing = b.dataset.v; save('processing'); syncProc(); };
    syncProc();
    $('[data-tour]', s).onclick = () => { close(); import('./welcome.js').then(m => m.tour({ force: true })); };
    $('[data-backup]', s).onclick = async () => { close(); (await lib()).openLibrary(); toast('Library › ⋯ › Back up library makes a full backup file', 3500); };
    $('[data-lic]', s).onclick = () => openSheet((l, done) => {
      l.innerHTML = `<h2>Licenses</h2><p>Lens is built with these open-source parts, all bundled on your phone:</p><div class="lic">${LICENSES.map(([n, t]) => `<div class="row"><div>${n}<small>${t}</small></div></div>`).join('')}</div>
        <p class="tool-note">Full license texts ship with the app files (mediapipe-NOTICE.txt, tflite-NOTICE.txt, qrcode-NOTICE.txt).</p><div class="btns"><button class="btn" data-ok>Close</button></div>`;
      $('[data-ok]', l).onclick = () => done();
    });
    if (!isStandalone()) {
      $('[data-inst]', s).hidden = false;
      $('[data-inst-btn]', s).onclick = () => { close(); import('./first-launch.js').then(m => m.firstLaunch({ force: true })); };
    }
    $('[data-res]', s).textContent = video.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : 'camera off';
    $('[data-ver]', s).textContent = offline.version ? `${offline.version.replace('lens-', '')}${offline.complete ? ' · works offline ✓' : ' · still downloading for offline use'}` : 'Not installed for offline use yet';
    const { storageLine } = await lib();
    $('[data-st]', s).textContent = await storageLine();
  });
}

// Friendly messages instead of silent failures (at most one every 20 s).
let lastOops = 0;
function oops(err) {
  const m = String(err?.message || err || '');
  dlog('error', m + (err?.stack ? ' @ ' + String(err.stack).split('\n')[1]?.trim() : ''));
  if (/AbortError|play\(\)|NotAllowedError|ResizeObserver|cancel/i.test(m)) return;
  if (err?.name === 'QuotaExceededError' || /quota/i.test(m)) { toast('Storage is full — delete some photos or make a backup', 4000); return; }
  if (performance.now() - lastOops < 20000) return;
  lastOops = performance.now();
  toast('Something went wrong, but your photos are safe', 2500);
}
addEventListener('error', e => oops(e.error || e.message));
addEventListener('unhandledrejection', e => oops(e.reason));

// ============================================================ start
try { if (sessionStorage.getItem('lens:updated')) { sessionStorage.removeItem('lens:updated'); setTimeout(() => toast('Lens updated ✓', 2000), 600); } } catch { /* private mode */ }
syncChips();
renderModes();
if (isAuto()) enterAuto(true);
renderZoomPills();
renderPosePicker();
$('#hist').hidden = !S.hist;
$('#ev-range').value = S.ev;
layout();
refreshThumb();
if (params.get('demo')) startCamera(); else introDone.then(() => { if (screen === 'camera' && !camRunning) startCamera(); });
requestAnimationFrame(tick);
// Status of the AI, shown in the hint pill (the box itself works either way).
onVisionStatus(st => {
  if (st === 'ready') { anaFrames = 0; lastSend = 0; setTimeout(() => { if (visionStatus() === 'ready' && !lowPower) warmFace(); }, 4000); // eyes model: ready before anyone needs it
    if (isAuto()) warmModels(); else aiMsg = { key: 'ai-ready', text: 'AI ready', ok: true, until: performance.now() + 2000 }; }
  else if (st === 'failed') aiMsg = { key: 'ai-fail', text: 'AI failed — using basic mode', muted: true, until: performance.now() + 5000 };
});
// Test hook, only with ?demo=… (the fake camera used for automated checks).
if (params.get('demo')) window.__lens = { framer, cam, S, get F() { return F; }, captureRect, snapToFrame, unsnap, get snapped() { return !!snapBase; }, viewState, get lastFastAt() { return lastFastAt; }, get aesPick() { return aesPick; }, get camRunning() { return camRunning; }, get heals() { return heals; }, get camStartedAt() { return camStartedAt; }, get vfFrames() { return vfFrames; }, get editor() { return editor; }, get result() { return result; }, pilot, get autoBusy() { return autoBusy; }, get lastShotId() { return lastShotId; }, get lastMoveAt() { return lastMoveAt; }, setView, fireAuto, rateBurst, liveEyes, flipCamera, get counting() { return counting; }, get decision() { return pilot.decision; }, get elev() { return elev; }, viewForBox, openEditor, lib, show, get screen() { return screen; } };
// Prefetch the heavier modules once the camera is up (instant later, cached for offline).
setTimeout(() => { lib().catch(() => {}); import('./editor.js').catch(() => {}); renderMod().catch(() => {}); }, 2500);
window.__lensReady = true; // tells the safety net in index.html that the app started
try { if (sessionStorage.getItem('lens:open') === 'library') { sessionStorage.removeItem('lens:open'); openLib(); } } catch { /* private mode */ }
