// Library + viewer: albums, date search, sort, favourites, batch edits,
// export options, backup/restore, crop suggestions and the burst best-shot picker.
import { $, $$, clamp, icon, toast, hideToast, uid, esc, fmtDate, fmtBytes, decodeImage, imageDims, makeCanvas, freeCanvas, openSheet, confirmSheet, askText, shareFiles, store, stamp, snack } from './util.js';
import { listPhotos, savePhoto, getOriginal, getPreview, deletePhotos, pack, unpack, kvGet, kvSet, addPhoto } from './db.js';
import { makeDerived, exportFiles, renderPhoto, EXPORT_SIZES, previewSide } from './render.js';
import { normalizeEdits, freshEdits, withShared, geoInfo, isNeutral } from './gl.js';
import { PRESETS, loadCustomPresets, applyLook } from './presets.js';
import { analyzeStill } from './vision.js';
import { scoreRecs, scoresOf } from './photoscore.js';
import { iou } from './score.js';
import { FULL as FULL_CROP, geoKeyOf, geoCanvas, pickFrame, smartValid, sameCrop } from './frames.js';
import { readExif } from './exif.js';

let app; // { show, openEditor, refreshThumb, screen() }
let photos = [], albums = [], view = [];
// Thumbnail object URLs, kept across renders (keyed by photo + thumb version) so
// reopening the library doesn't re-decode hundreds of images.
const thumbUrls = new Map();
let renderToken = 0;
const F = { kind: 'all', album: null, from: null, to: null };
let sort = store.get('libSort', 'new');
let selecting = false;
const selected = new Set();

export function initLibrary(api) {
  app = api;
  $('#lib-back').innerHTML = icon('back');
  $('#vw-back').innerHTML = icon('back');
  $('#lib-menu').innerHTML = icon('more');
  $('#lib-add').innerHTML = icon('plus');
  for (const [id, ic] of [['#lib-share', 'share'], ['#lib-album', 'album'], ['#lib-batch', 'wand'], ['#lib-fav', 'heart'], ['#lib-del', 'trash'],
    ['#vw-share', 'share'], ['#vw-fav', 'heart'], ['#vw-album', 'album'], ['#vw-suggest-btn', 'frame'], ['#vw-del', 'trash'], ['#vw-info', 'info']]) $(id).innerHTML = icon(ic);

  $('#lib-back').onclick = () => { selecting = false; selected.clear(); app.show('camera'); };
  $('#lib-select').onclick = () => { selecting = !selecting; selected.clear(); render(); };
  $('#lib-menu').onclick = () => libraryMenu();
  $('#lib-add').onclick = () => $('#file-in').click();
  $('#file-in').onchange = e => importFiles([...e.target.files], e.target);
  $('#backup-in').onchange = e => restoreBackup([...e.target.files], e.target);
  $('#lib-del').onclick = () => deleteRecs(selectedRecs());
  $('#lib-fav').onclick = () => toggleFav(selectedRecs());
  $('#lib-share').onclick = () => exportSheet(selectedRecs());
  $('#lib-album').onclick = () => albumSheet(selectedRecs());
  $('#lib-batch').onclick = () => batchSheet(selectedRecs());

  $('#vw-back').onclick = () => { render(); app.show('library'); };
  $('#vw-camera').onclick = () => app.show('camera');
  $('#vw-fav').onclick = async () => { await toggleFav([cur()]); syncViewer(); };
  $('#vw-del').onclick = () => deleteRecs([cur()], true);
  $('#vw-share').onclick = () => exportSheet([cur()]);
  $('#vw-album').onclick = () => albumSheet([cur()]);
  $('#vw-edit').onclick = () => app.openEditor(cur());
  $('#vw-info').onclick = () => openInfo(cur());
  $('#vw-suggest-btn').onclick = () => findBestFrame(cur());
  $('#vw-smart-btn').onclick = () => toggleSmart(cur());
  $('#vw-sg-apply').onclick = () => applySuggestion(cur());
  $('#vw-sg-preview').onclick = () => previewSuggestion(cur());
  $('#vw-sg-dismiss').onclick = () => dismissSuggestion(cur());
  bindSwipe();
}

// ============================================================ data
export async function reload() {
  photos = (await listPhotos()).map(p => ({ albums: [], ...p }));
  albums = await kvGet('albums', []).catch(() => albums);
  // forget URLs of deleted photos
  const ids = new Set(photos.map(p => p.id));
  for (const [id, t] of thumbUrls) if (!ids.has(id)) { URL.revokeObjectURL(t.url); thumbUrls.delete(id); }
  return photos;
}
function thumbUrlFor(p) {
  if (!p.thumb) return '';
  const key = `${p.thumb.buf?.byteLength}:${p.editedAt || 0}`, hit = thumbUrls.get(p.id);
  if (hit && hit.key === key) return hit.url;
  if (hit) URL.revokeObjectURL(hit.url);
  const url = URL.createObjectURL(unpack(p.thumb));
  thumbUrls.set(p.id, { key, url });
  return url;
}
function filtered() {
  let list = photos;
  if (F.kind === 'fav') list = list.filter(p => p.fav);
  else if (F.kind === 'suggest') list = list.filter(p => p.suggest?.crop || p.suggest?.straighten != null);
  else if (F.kind === 'album') list = list.filter(p => p.albums?.includes(F.album));
  if (F.from) list = list.filter(p => p.created >= F.from);
  if (F.to) list = list.filter(p => p.created < F.to);
  const by = {
    new: (a, b) => b.created - a.created,
    old: (a, b) => a.created - b.created,
    fav: (a, b) => (b.fav - a.fav) || b.created - a.created,
    edited: (a, b) => (b.editedAt || 0) - (a.editedAt || 0) || b.created - a.created,
  }[sort];
  return list.slice().sort(by);
}
const selectedRecs = () => photos.filter(p => selected.has(p.id));

export async function openLibrary() {
  // the screen opens first, so a storage problem shows a message instead of nothing
  app.show('library');
  try { await reload(); render(); } catch (e) { libraryProblem(e); }
}
function libraryProblem(e) {
  const box = document.createElement('div');
  box.className = 'lib-problem';
  box.innerHTML = `<p><b>Your photos are still on this phone</b>, but storage didn’t answer.</p><small></small><button class="btn primary">Try again</button><a class="btn" href="recover.html?why=library">Open photo recovery</a>`;
  $('small', box).textContent = e?.message || '';
  $('button', box).onclick = () => openLibrary();
  $('#lib-empty').hidden = true;
  $('#lib-grid').replaceChildren(box);
}

// ============================================================ grid
function render() {
  view = filtered();
  renderFilters();
  const grid = $('#lib-grid');
  let frag = document.createDocumentFragment();
  let lastMonth = '';
  const cell = (p, i) => { try { cellFor(p, i); } catch { cellFor({ id: p.id, created: p.created, broken: true }, i); } }; // one odd photo never stops the rest
  const cellFor = (p, i) => {
    if (sort === 'new' || sort === 'old') {
      const m = new Date(p.created).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
      if (m !== lastMonth) { lastMonth = m; const h = document.createElement('h3'); h.className = 'month'; h.textContent = m; frag.append(h); }
    }
    const c = document.createElement('button');
    c.className = 'cell' + (selected.has(p.id) ? ' sel' : '');
    c.setAttribute('aria-label', `Photo from ${fmtDate(p.created)}`);
    const u = p.broken ? '' : thumbUrlFor(p);
    const badges = (p.fav ? icon('heart') : '') + (p.smart?.applied ? icon('cropSmart') : '') + (p.suggest?.crop || p.suggest?.straighten != null ? icon('auto') : '') + (p.meta?.night ? icon('moon') : '');
    c.innerHTML = `<img alt="" loading="lazy" decoding="async"><span class="tick"></span>${badges ? `<span class="badge">${badges}</span>` : ''}`;
    c.firstElementChild.onerror = () => c.classList.add('broken');
    if (u) c.firstElementChild.src = u; else c.classList.add('broken');
    c.onclick = () => {
      if (selecting) { selected.has(p.id) ? selected.delete(p.id) : selected.add(p.id); c.classList.toggle('sel'); syncSelection(); }
      else openViewer(i);
    };
    frag.append(c);
  };
  // First screenful now, the rest a chunk per frame: the library opens instantly
  // and stays smooth even with hundreds of photos.
  const token = ++renderToken, FIRST = 60, CHUNK = 60;
  view.slice(0, FIRST).forEach((p, i) => cell(p, i));
  grid.replaceChildren(frag);
  const more = from => {
    if (token !== renderToken || from >= view.length) return;
    frag = document.createDocumentFragment();
    view.slice(from, from + CHUNK).forEach((p, k) => cell(p, from + k));
    grid.append(frag);
    requestAnimationFrame(() => more(from + CHUNK));
  };
  requestAnimationFrame(() => more(FIRST));
  $('#lib-empty').hidden = view.length > 0;
  storageLine().then(t => { $('#lib-store').textContent = photos.length ? t : ''; });
  $('#lib-empty p').textContent = photos.length ? 'Nothing matches this filter.' : 'No photos yet.';
  $('#lib-sub').textContent = `${view.length} photo${view.length === 1 ? '' : 's'}`;
  syncSelection();
}
function syncSelection() {
  $('#library').classList.toggle('selecting', selecting);
  $('#lib-actions').hidden = !selecting;
  $('#lib-select').textContent = selecting ? 'Done' : 'Select';
  $('#lib-count').textContent = selected.size ? `${selected.size} selected` : 'Tap photos';
  for (const id of ['#lib-share', '#lib-fav', '#lib-del', '#lib-album', '#lib-batch']) $(id).disabled = !selected.size;
}

function renderFilters() {
  const row = $('#lib-filters');
  row.replaceChildren();
  const chip = (label, on, fn, cls = '') => {
    const b = document.createElement('button');
    b.className = `opt ${cls}` + (on ? ' on' : '');
    b.innerHTML = label; b.onclick = fn;
    row.append(b); return b;
  };
  const set = (kind, album = null) => { F.kind = kind; F.album = album; render(); };
  chip('All', F.kind === 'all', () => set('all'));
  chip(`${icon('heart')}Favorites`, F.kind === 'fav', () => set('fav'));
  if (photos.some(p => p.suggest?.crop || p.suggest?.straighten != null)) chip(`${icon('auto')}Suggested`, F.kind === 'suggest', () => set('suggest'));
  for (const a of albums) {
    const b = chip(`${icon('album')}${esc(a.name)}`, F.kind === 'album' && F.album === a.id, () => set('album', a.id));
    let t = 0;
    b.addEventListener('pointerdown', () => { t = setTimeout(() => albumOptions(a), 600); });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(ev, () => clearTimeout(t));
  }
  chip(`${icon('plus')}Album`, false, async () => { const n = await askText('New album', { placeholder: 'Album name', ok: 'Create' }); if (n) { albums.push({ id: 'a_' + uid(), name: n, created: Date.now() }); await kvSet('albums', albums); render(); } });
  const dateLabel = F.from || F.to ? rangeLabel() : 'Any date';
  chip(`${icon('calendar')}${dateLabel}`, !!(F.from || F.to), dateSheet, 'right');
  chip(`${icon('sort')}${{ new: 'Newest', old: 'Oldest', fav: 'Favorites first', edited: 'Recently edited' }[sort]}`, false, sortSheet);
}
function rangeLabel() {
  const d = ms => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  if (F.from && F.to) return `${d(F.from)} – ${d(F.to - 1)}`;
  return F.from ? `Since ${d(F.from)}` : `Before ${d(F.to)}`;
}

async function albumOptions(a) {
  const choice = await openSheet((s, close) => {
    s.innerHTML = `<h2></h2><div class="btns"><button class="btn" data-v="rename">Rename</button><button class="btn danger" data-v="delete">Delete album</button><button class="btn" data-v="">Cancel</button></div>`;
    $('h2', s).textContent = a.name;
    $$('button', s).forEach(b => (b.onclick = () => close(b.dataset.v)));
  });
  if (choice === 'rename') { const n = await askText('Rename album', { value: a.name }); if (n) { a.name = n; await kvSet('albums', albums); render(); } }
  if (choice === 'delete' && (await confirmSheet(`Delete “${a.name}”?`, 'The album is removed; its photos stay in your library.', 'Delete album'))) {
    albums = albums.filter(x => x.id !== a.id); await kvSet('albums', albums);
    for (const p of photos.filter(p => p.albums?.includes(a.id))) { p.albums = p.albums.filter(x => x !== a.id); await savePhoto(p); }
    if (F.album === a.id) { F.kind = 'all'; F.album = null; }
    render();
  }
}

function dateSheet() {
  openSheet((s, close) => {
    const day = 864e5, now = new Date(), today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const iso = ms => (ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 6e4).toISOString().slice(0, 10) : '');
    s.innerHTML = `<h2>Search by date</h2><div class="opt-row wrap" data-q></div>
      <div class="date-row"><label>From<input type="date" data-from></label><label>To<input type="date" data-to></label></div>
      <div class="btns"><button class="btn primary" data-apply>Show photos</button><button class="btn" data-clear>Any date</button></div>`;
    const q = $('[data-q]', s);
    const quick = [['Today', today, today + day], ['Last 7 days', today - 6 * day, today + day], ['This month', new Date(now.getFullYear(), now.getMonth(), 1).getTime(), today + day],
      ['Last 30 days', today - 29 * day, today + day], ['This year', new Date(now.getFullYear(), 0, 1).getTime(), today + day]];
    for (const [label, a, b] of quick) {
      const btn = document.createElement('button'); btn.className = 'opt'; btn.textContent = label;
      btn.onclick = () => { F.from = a; F.to = b; close(); render(); };
      q.append(btn);
    }
    $('[data-from]', s).value = iso(F.from); $('[data-to]', s).value = iso(F.to ? F.to - day : null);
    $('[data-apply]', s).onclick = () => {
      const f = $('[data-from]', s).value, t = $('[data-to]', s).value;
      F.from = f ? new Date(f + 'T00:00').getTime() : null;
      F.to = t ? new Date(t + 'T00:00').getTime() + day : null;
      close(); render();
    };
    $('[data-clear]', s).onclick = () => { F.from = F.to = null; close(); render(); };
  });
}
function sortSheet() {
  openSheet((s, close) => {
    s.innerHTML = `<h2>Sort</h2><div class="menu"></div>`;
    for (const [id, label] of [['new', 'Newest first'], ['old', 'Oldest first'], ['fav', 'Favorites first'], ['edited', 'Recently edited']]) {
      const b = document.createElement('button');
      b.className = 'menu-row' + (sort === id ? ' on' : '');
      b.innerHTML = `${sort === id ? icon('check') : icon('sort')}<span>${label}</span>`;
      b.onclick = () => { sort = id; store.set('libSort', id); close(); render(); };
      $('.menu', s).append(b);
    }
  });
}

// ============================================================ menu: storage, backup, suggestions
async function libraryMenu() {
  openSheet(async (s, close) => {
    s.innerHTML = `<h2>Library</h2><div class="row"><div>Storage<small data-st>Checking…</small></div></div><div class="menu"></div>`;
    const menu = $('.menu', s);
    const item = (ic, label, fn) => { const b = document.createElement('button'); b.className = 'menu-row'; b.innerHTML = `${icon(ic)}<span>${label}</span>`; b.onclick = () => { close(); fn(); }; menu.append(b); };
    item('box', 'Back up library (.zip)', doBackup);
    item('album', 'Photo recovery page', () => { location.href = 'recover.html'; });
    item('upload', 'Restore from backup', () => $('#backup-in').click());
    item('star', 'Find best photos', findBestPhotos);
    item('auto', 'Find better crops', rescoreAll);
    item('frame', 'Reference photos', () => app.openRefs());
    item('plus', 'Import from Photos', () => $('#file-in').click());
    $('[data-st]', s).textContent = await storageLine();
  });
}
export async function storageLine() {
  // asks again (iOS says yes more readily once the app is on the Home Screen and in use)
  if (!(await navigator.storage?.persisted?.().catch(() => false))) await navigator.storage?.persist?.().catch(() => {});
  try {
    const est = await navigator.storage?.estimate?.();
    const persisted = await navigator.storage?.persisted?.();
    const n = photos.length || (await listPhotos()).length;
    return `${n} photo${n === 1 ? '' : 's'} · ${fmtBytes(est?.usage || 0)} used${est?.quota ? ` of ${fmtBytes(est.quota)}` : ''} · ${persisted ? 'protected from cleanup' : 'not yet protected'}`;
  } catch { return 'Unknown'; }
}

async function doBackup() {
  if (!photos.length) { toast('Nothing to back up yet'); return; }
  const bk = await import('./backup.js'), { exportBackup } = bk;
  try {
    let part = 0;
    for await (const file of exportBackup((d, t) => toast(`Packing ${d} of ${t}…`, 60000))) {
      part++;
      hideToast();
      await shareFiles([file], { title: /part\d/.test(file.name) ? `Backup part ${part} ready` : 'Backup ready', note: `${file.name} · ${fmtBytes(file.size)}. Choose “Save to Files” and keep it somewhere safe (iCloud Drive works).` });
    }
    if (bk.skippedPhotos) toast(`${bk.skippedPhotos} photo${bk.skippedPhotos > 1 ? 's' : ''} couldn’t be read and ${bk.skippedPhotos > 1 ? 'aren’t' : 'isn’t'} in this backup. Try Photo recovery`, 5000);
  } catch (e) { toast('Backup failed: ' + e.message, 4000); }
}
async function restoreBackup(files, input) {
  input.value = '';
  if (!files.length) return;
  const { importBackup } = await import('./backup.js');
  await reload();
  const ids = new Set(photos.map(p => p.id));
  let added = 0, skipped = 0, regen = [];
  for (const f of files) {
    try {
      const r = await importBackup(f, ids, (d, t) => toast(`Restoring ${d} of ${t}…`, 60000));
      added += r.added; skipped += r.skipped; regen.push(...r.needsPreview);
    } catch (e) { toast(`${f.name}: ${e.message}`, 4000); }
  }
  await reload();
  for (const id of regen) { const p = photos.find(x => x.id === id); if (p) await regenerate(p); }
  render(); app.refreshThumb();
  toast(`Restored ${added} photo${added === 1 ? '' : 's'}${skipped ? ` · ${skipped} already here` : ''}`, 3500);
}

// One photo file → library. The file itself is stored as the original, byte for
// byte (EXIF included); its real EXIF data is read once for the Info panel.
async function importOne(f, meta = {}) {
  // Huge photos (48 MP) are downscaled to ≤16 MP for previews/editing; the original file is kept whole.
  const [img, exif, dims] = await Promise.all([decodeImage(f), readExif(f), imageDims(f).catch(() => null)]);
  const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
  const rec = { id: uid(), created: f.lastModified || Date.now(), w, h, fav: false, albums: [], edits: freshEdits(),
    meta: { imported: true, aspect: 'free', exif, file: { name: f.name || '', size: f.size, type: f.type || '', w: dims?.w, h: dims?.h }, ...meta } };
  const { preview, thumb } = await makeDerived(rec, img);
  rec.thumb = await pack(thumb);
  await addPhoto(rec, f, preview);
  img.close?.();
  return rec;
}

// Pro Capture: a photo taken with the iPhone's own camera app (via the file
// picker) comes straight into Lens, then gets framing suggestions.
export async function importPro(file) {
  toast('Bringing your photo into Lens…', 20000);
  let rec;
  try { rec = await importOne(file, { source: 'pro' }); } catch { toast('Couldn’t open that photo'); return; }
  app.refreshThumb();
  await openViewerFor(rec);
  if (cur()?.id === rec.id) rec = cur(); // the viewer reloads from storage: score the record on screen, not our stale copy
  const x = rec.meta.exif, fl = rec.meta.file;
  toast(`Pro photo · ${(((fl?.w || rec.w) * (fl?.h || rec.h)) / 1e6).toFixed(1)} MP${x?.iso ? ` · ISO ${x.iso}` : ''} — checking the framing…`, 3500);
  suggestFor(rec, false).then(sg => { if (cur()?.id === rec.id) { syncViewer(); if (!sg.crop && sg.straighten == null) toast('Framing looks good — tap Edit or Auto Edit to finish it', 2600); } }).catch(() => {});
}

async function importFiles(files, input) {
  input.value = '';
  if (!files.length) return;
  toast(`Importing ${files.length}…`, 60000);
  let ok = 0;
  for (const f of files) {
    try {
      await importOne(f);
      ok++;
      toast(`Importing ${ok} of ${files.length}…`, 60000);
    } catch { /* unsupported file */ }
  }
  await reload(); render(); app.refreshThumb();
  toast(ok === files.length ? `Imported ${ok}` : `Imported ${ok} of ${files.length}`);
}

// ============================================================ batch actions
async function deleteRecs(recs, fromViewer = false) {
  const n = recs.length;
  if (!n || !(await confirmSheet(`Delete ${n} photo${n > 1 ? 's' : ''}?`, 'They’ll be removed from Lens. This can’t be undone (unless you have a backup).'))) return;
  const learn = await learnFrom(recs).catch(() => () => {});
  await deletePhotos(recs.map(r => r.id));
  learn().catch(() => {});
  recs.forEach(r => selected.delete(r.id));
  if (!fromViewer) selecting = false;
  await reload(); app.refreshThumb();
  toast(`Deleted ${n}`);
  if (fromViewer) {
    view = filtered();
    if (!view.length) { render(); app.show('library'); } else openViewer(Math.min(vIndex, view.length - 1));
  } else render();
}
async function toggleFav(recs) {
  const val = !recs.every(r => r.fav);
  for (const r of recs) { r.fav = val; await savePhoto(r); }
  toast(val ? 'Added to Favorites' : 'Removed from Favorites', 1200);
  if (val && recs.length === 1) offerRef(recs[0]).catch(() => {}); // only a question, and never in the way
  if (app.screen() === 'library') render();
}

// A view (no people in it) that you favourited can become a reference photo: Lens asks.
const SCENERY = ['landscape', 'architecture', 'city'];
async function offerRef(rec) {
  if (rec.broken || (rec.meta?.view === 'people')) return;
  if (!SCENERY.includes(rec.meta?.scene)) { // not an AUTO LANDSCAPE photo: only if nobody is in it
    const s = scoresOf(rec) || (await scoreRecs([rec]))[0];
    if (!s || s.faces) return;
  }
  const b = await getPreview(rec.id), img = b && (await decodeImage(b, 1.5e6));
  if (img) await (await import('./refs-ui.js')).offerFavourite(rec, img, snack);
}
// Deleted within two minutes of AUTO LANDSCAPE taking it: that look counts slightly
// against similar views. Only fingerprints are kept.
async function learnFrom(recs) {
  const fresh = recs.filter(r => r.meta?.mode === 'auto' && SCENERY.includes(r.meta.scene) && !r.fav && Date.now() - r.created < 120000).slice(0, 3);
  if (!fresh.length) return () => {};
  const blobs = await Promise.all(fresh.map(r => getPreview(r.id).catch(() => null)));
  return async () => { const R = await import('./refs.js'); for (let i = 0; i < fresh.length; i++) if (blobs[i]) await R.learnNo(await decodeImage(blobs[i], 1e6), fresh[i].meta.pack || null).catch(() => {}); };
}

function albumSheet(recs) {
  if (!recs.length) return;
  openSheet((s, close) => {
    s.innerHTML = `<h2>Add to album</h2><div class="menu"></div><div class="btns"><button class="btn" data-new>New album…</button><button class="btn primary" data-done>Done</button></div>`;
    const menu = $('.menu', s);
    const draw = () => {
      menu.replaceChildren();
      if (!albums.length) menu.innerHTML = '<p>No albums yet.</p>';
      for (const a of albums) {
        const inAll = recs.every(r => r.albums?.includes(a.id));
        const b = document.createElement('button');
        b.className = 'menu-row' + (inAll ? ' on' : '');
        b.innerHTML = `${inAll ? icon('check') : icon('album')}<span>${esc(a.name)}</span>`;
        b.onclick = async () => {
          for (const r of recs) { r.albums = (r.albums || []).filter(x => x !== a.id); if (!inAll) r.albums.push(a.id); await savePhoto(r); }
          draw();
        };
        menu.append(b);
      }
    };
    draw();
    $('[data-new]', s).onclick = async () => {
      close();
      const n = await askText('New album', { placeholder: 'Album name', ok: 'Create' });
      if (!n) return;
      const a = { id: 'a_' + uid(), name: n, created: Date.now() };
      albums.push(a); await kvSet('albums', albums);
      for (const r of recs) { r.albums = [...(r.albums || []), a.id]; await savePhoto(r); }
      toast(`Added to “${n}”`);
      if (app.screen() === 'library') render();
    };
    $('[data-done]', s).onclick = () => { close(); if (app.screen() === 'library') render(); };
  });
}

async function regenerate(rec, source) {
  const { preview, thumb } = await makeDerived(rec, source);
  rec.thumb = await pack(thumb);
  await savePhoto(rec, preview);
}
async function batchApply(recs, label, fn) {
  let i = 0;
  for (const r of recs) {
    toast(`${label} ${++i} of ${recs.length}…`, 60000);
    r.edits = normalizeEdits(r.edits);
    await fn(r);
    r.editedAt = Date.now();
    await regenerate(r);
  }
  toast(`${label}: ${recs.length} photo${recs.length > 1 ? 's' : ''} updated`);
  await reload(); render(); app.refreshThumb();
}
async function batchSheet(recs) {
  if (!recs.length) return;
  const clip = await kvGet('clip', null), custom = await loadCustomPresets();
  openSheet((s, close) => {
    s.innerHTML = `<h2>Edit ${recs.length} photo${recs.length > 1 ? 's' : ''}</h2><p>Changes are non-destructive — originals stay untouched.</p><div class="menu" data-a></div><h2>Apply a preset</h2><div class="opt-row wrap" data-p></div>`;
    const a = $('[data-a]', s);
    const item = (ic, label, fn, disabled) => { const b = document.createElement('button'); b.className = 'menu-row'; b.disabled = !!disabled; b.innerHTML = `${icon(ic)}<span>${label}</span>`; b.onclick = () => { close(); fn(); }; a.append(b); };
    item('download', 'Paste copied edits', () => batchApply(recs, 'Pasting', async r => applyLook(r.edits, clip)), !clip);
    item('wand', 'Auto enhance each', async () => {
      const { autoLook } = await import('./enhance.js');
      batchApply(recs, 'Enhancing', async r => {
        const img = await decodeImage(await getOriginal(r.id), 3e5);
        const c = makeCanvas(img.naturalWidth || img.width, img.naturalHeight || img.height);
        c.getContext('2d').drawImage(img, 0, 0);
        Object.assign(r.edits, autoLook(c)); freeCanvas(c);
      });
    });
    item('undo', 'Remove all edits', () => batchApply(recs, 'Resetting', async r => { const geo = freshEdits().geo; r.edits = freshEdits(); r.edits.geo = geo; }));
    const p = $('[data-p]', s);
    for (const c of custom) { const b = document.createElement('button'); b.className = 'opt'; b.textContent = '★ ' + c.name; b.onclick = () => { close(); batchApply(recs, c.name, async r => applyLook(r.edits, c.look)); }; p.append(b); }
    for (const pr of PRESETS) { const b = document.createElement('button'); b.className = 'opt'; b.textContent = pr.name; b.onclick = () => { close(); batchApply(recs, pr.name, async r => { r.edits.preset = pr.id; r.edits.strength = r.edits.strength || 80; }); }; p.append(b); }
  });
}

// ============================================================ export options
function exportSheet(recs) {
  if (!recs.length) return;
  // Always starts at full size: a remembered small size would quietly make every later save blurry.
  const opts = { format: store.get('exFormat', 'jpeg'), size: 'full', version: store.get('withOriginal', false) ? 'both' : 'edited' };
  const slides = recs.find(r => r.edits?.size?.id === 'carousel')?.edits.size.n, n = recs.length;
  openSheet((s, close) => {
    s.innerHTML = `<h2>Save ${n > 1 ? n + ' photos' : 'photo'}</h2>
      <p>${/iP(hone|ad|od)/.test(navigator.userAgent) ? 'In the share sheet choose “Save Image” to put it in Apple Photos.' : 'Choose where to save in the share sheet.'} Your copy stays in Lens.${slides ? ` Carousel: you’ll get ${slides} slides to post together, in order.` : ''}</p>
      <div class="opt-row wrap" data-v></div><div class="opt-row wrap" data-f></div><div class="opt-row wrap" data-s></div>
      <p class="tool-note" data-vnote></p>
      <div class="btns"><button class="btn primary" data-go>Save</button><button class="btn" data-x>Cancel</button></div>`;
    const sync = () => {
      const orig = opts.version === 'original';
      $('[data-f]', s).hidden = $('[data-s]', s).hidden = orig;
      $('[data-vnote]', s).textContent = orig ? 'The untouched file, exactly as captured or imported, with its camera data.'
        : (opts.size === 'full' ? 'Full resolution, with your edits, frames, stickers and text.' : 'A smaller copy. Choose Full size for the sharpest photo.') + (opts.version === 'both' ? ' The untouched original is saved too.' : '');
    };
    const group = (sel, items, key) => {
      const row = $(sel, s);
      const draw = () => { row.replaceChildren(...items.map(([id, label]) => { const b = document.createElement('button'); b.className = 'opt' + (opts[key] === id ? ' on' : ''); b.textContent = label; b.onclick = () => { opts[key] = id; draw(); sync(); }; return b; })); };
      draw();
    };
    group('[data-v]', [['edited', 'Edited'], ['original', 'Original'], ['both', 'Both']], 'version');
    group('[data-f]', [['jpeg', 'JPEG · best quality'], ['png', 'PNG · lossless']], 'format');
    group('[data-s]', EXPORT_SIZES.map(x => [x.id, x.name]), 'size');
    sync();
    $('[data-x]', s).onclick = () => close();
    $('[data-go]', s).onclick = () => { close(); store.set('exFormat', opts.format); saveRecs(recs, opts); };
  });
}

// The files for one photo. Both = original + edited (just the one file if it has no edits).
export async function filesFor(r, { version = 'edited', format = 'jpeg', size = 'full' } = {}) {
  const orig = version === 'edited' ? null : await originalFile(r);
  if (version === 'original' || (version === 'both' && orig && size === 'full' && isNeutral(r.edits))) return orig ? [orig] : [];
  const edited = await exportFiles(r, { format, size });
  return orig ? [orig, ...edited] : edited;
}
// Phones can't hand over dozens of full-size photos at once, so batches go out
// in groups. Stops at the first group that wasn't saved, and says so.
export async function saveRecs(recs, opts) {
  const n = recs.length;
  let i = 0, saved = 0, bad = 0;
  while (i < n) {
    const files = [], from = i, badBefore = bad;
    let bytes = 0;
    while (i < n && (i === from || (files.length < 10 && bytes < 80e6))) {
      toast(n > 1 ? `Preparing ${i + 1} of ${n}…` : 'Preparing…', 60000);
      try { const fs = await filesFor(recs[i], opts); if (!fs.length) bad++; for (const f of fs) { files.push(f); bytes += f.size; } } catch { bad++; }
      i++;
    }
    if (!files.length) continue;
    const ok = await shareFiles(files, { title: n > 1 && (from || i < n) ? `Photos ${from + 1}–${i} of ${n}` : 'Ready to save', doneText: n > 1 ? `Done: ${saved + i - from - (bad - badBefore)} of ${n}. Copies stay in Lens` : undefined });
    if (!ok) { if (saved) toast(`Stopped: ${saved} of ${n} saved. All are still in Lens`, 3500); return false; }
    saved += i - from - (bad - badBefore);
  }
  if (bad) toast(saved ? `${saved} saved, ${bad} couldn’t be prepared` : 'Couldn’t prepare the photo. Try Original, or a smaller size', 4000);
  return saved > 0;
}

// The untouched original file (never re-encoded).
export async function originalFile(r) {
  const o = await getOriginal(r.id);
  if (!o) return null;
  const ext = (o.type || 'image/jpeg').split('/')[1].replace('jpeg', 'jpg');
  return new File([o], `Lens_${stamp(r.created)}_original.${ext}`, { type: o.type || 'image/jpeg', lastModified: r.created });
}

// ============================================================ viewer
let vIndex = 0, vUrl = null, previewing = false;
const cur = () => view[vIndex];
export async function openViewerFor(rec) {
  await reload();
  F.kind = 'all'; F.album = null; F.from = F.to = null;
  view = filtered();
  openViewer(Math.max(0, view.findIndex(p => p.id === rec.id)));
}
async function openViewer(i) {
  vIndex = clamp(i, 0, view.length - 1);
  const rec = view[vIndex];
  if (!rec) { app.show('library'); return; }
  previewing = false;
  try { syncViewer(); } catch { /* odd details never block the photo */ }
  if (app.screen() !== 'viewer') app.show('viewer');
  // preview first, else the original file; if neither can be read, say so
  let blob = await getPreview(rec.id).catch(() => null);
  if (!blob) blob = await getOriginal(rec.id).catch(() => null);
  if (cur()?.id !== rec.id) return;
  if (vUrl) URL.revokeObjectURL(vUrl);
  vUrl = blob ? URL.createObjectURL(blob) : '';
  const img = $('#vw-img');
  $('#vw-bad').hidden = !!blob;
  img.onerror = () => { if (cur()?.id === rec.id && img.getAttribute('src')) $('#vw-bad').hidden = false; };
  img.onload = () => { $('#vw-bad').hidden = true; };
  if (vUrl) img.src = vUrl; else img.removeAttribute('src');
  if (!rec.broken) sharpen(rec);
}
// The stored preview shows at once; then something sharp enough for this screen
// replaces it: the original itself when the photo has no edits, or a fresh
// screen-size render for older photos whose preview was made at 1600 px.
const remade = new Set();
async function sharpen(rec) {
  try {
    let blob;
    if (isNeutral(rec.edits)) blob = await getOriginal(rec.id);
    else {
      const img = $('#vw-img');
      await img.decode().catch(() => {});
      // big enough for this screen (or as big as this crop gets)? Else render it again from the original.
      if (Math.max(img.naturalWidth, img.naturalHeight) >= previewSide() * 0.9 || remade.has(rec.id) || cur()?.id !== rec.id) return;
      remade.add(rec.id);
      await regenerate(rec);
      blob = await getPreview(rec.id);
    }
    if (!blob || cur()?.id !== rec.id || previewing) return;
    const url = URL.createObjectURL(blob), probe = new Image();
    probe.src = url;
    await probe.decode();
    if (cur()?.id !== rec.id || previewing) { URL.revokeObjectURL(url); return; }
    if (vUrl) URL.revokeObjectURL(vUrl);
    vUrl = url;
    $('#vw-img').src = url;
  } catch { /* the stored preview stays */ }
}
function syncViewer() {
  const rec = cur();
  if (!rec) return;
  $('#vw-title b').textContent = fmtDate(rec.created, false);
  $('#vw-title small').textContent = `${new Date(rec.created).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} · ${vIndex + 1} of ${view.length}`;
  $('#vw-fav').classList.toggle('on', !!rec.fav);
  $('#vw-fav').setAttribute('aria-pressed', String(!!rec.fav));
  const sg = rec.suggest;
  const has = sg && (sg.crop || sg.straighten != null);
  $('#vw-suggest').hidden = !has;
  if (has) $('#vw-sg-text').textContent = sg.crop && sg.straighten != null ? 'Better crop + level found' : sg.crop ? 'Better crop found' : `Horizon is ${Math.abs(sg.tilt).toFixed(1)}° off`;
  $('#vw-sg-preview').textContent = previewing ? 'Original' : 'Preview';
  // smart-crop status: one tap removes it, one tap brings it back
  const sm = rec.smart, chip = $('#vw-smart');
  chip.hidden = !sm?.crop;
  if (sm?.crop) {
    const on = !!sm.applied;
    chip.classList.toggle('on', on);
    $('#vw-smart-txt').textContent = on ? 'Smart crop on' : 'Smart crop off — original shown';
    $('#vw-smart-btn').innerHTML = `${icon(on ? 'cropOff' : 'cropSmart')}<span>${on ? 'Remove' : 'Reapply'}</span>`;
  }
}

async function openInfo(rec) {
  if (!rec) return;
  const { showInfo } = await import('./photoinfo.js');
  showInfo(rec);
}

// ============================================================ smart crop (non-destructive)
async function saveSmart(rec, crop, smart, label) {
  rec.edits = normalizeEdits(rec.edits);
  rec.edits.geo.crop = { ...crop };
  rec.smart = smart;
  rec.editedAt = Date.now();
  toast(label, 4000);
  await regenerate(rec);
  await refreshViewer(rec);
  app.refreshThumb();
}
async function toggleSmart(rec) {
  const sm = rec.smart;
  if (!sm?.crop) return;
  const geo = normalizeEdits(rec.edits).geo;
  if (sm.applied) {
    await saveSmart(rec, FULL_CROP, { ...sm, applied: false }, 'Removing crop…');
    toast('Original restored — tap Reapply to bring the frame back', 2400);
  } else if (smartValid(sm, geo)) {
    await saveSmart(rec, sm.crop, { ...sm, applied: true }, 'Reapplying…');
    toast('Smart crop reapplied', 1600);
  } else findBestFrame(rec); // rotated since: re-find for the new orientation
}
async function findBestFrame(rec) {
  toast('Finding the best frames…', 6000);
  const img = await decodeImage(await getOriginal(rec.id), 1.5e6);
  const W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
  const e = normalizeEdits(rec.edits);
  const c = await geoCanvas(img, W, H, e);
  img.close?.();
  const pick = await pickFrame(c, { current: e.geo.crop });
  freeCanvas(c);
  hideToast();
  if (!pick) return;
  if (pick.none) { toast('Already well framed — no better crop found'); return; }
  await saveSmart(rec, pick.crop, { crop: pick.crop, applied: true, from: 'find', geoKey: geoKeyOf(e.geo), at: Date.now() }, 'Applying…');
  toast(`Applied ${pick.label} — tap Remove to see the original`, 2400);
}
export const refreshViewer = async rec => { await reload(); view = filtered(); const i = view.findIndex(p => p.id === rec.id); openViewer(i < 0 ? 0 : i); };

function bindSwipe() {
  let sx = null, sy = 0;
  const st = $('#vw-stage');
  st.addEventListener('pointerdown', e => { sx = e.clientX; sy = e.clientY; });
  st.addEventListener('pointerup', e => {
    if (sx == null) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    sx = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
      const n = vIndex + (dx < 0 ? 1 : -1);
      if (n >= 0 && n < view.length) openViewer(n);
    } else if (dy > 90 && Math.abs(dy) > Math.abs(dx)) { render(); app.show('library'); }
    else if (dy < -70 && Math.abs(dy) > Math.abs(dx) * 1.2) openInfo(cur()); // swipe up: photo info
  });
}

// ============================================================ crop suggestions (rescoring)
// Renders the photo's current geometry (uncropped) small, for analysis.
async function geoFrame(rec, long = 640) {
  const img = await decodeImage(await getOriginal(rec.id), 1.5e6);
  const W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
  const e = normalizeEdits(rec.edits);
  const { Wr, Hr } = geoInfo(e.geo, W, H);
  const s = Math.min(1, long / Math.max(Wr, Hr));
  const c = makeCanvas(Wr * s, Hr * s);
  await withShared(r => {
    r.setImage(img, W, H);
    r.render(e, c.width, c.height, { neutral: true, crop: { x: 0, y: 0, w: 1, h: 1 } });
    c.getContext('2d').drawImage(r.canvas, 0, 0);
    r.releaseImage();
  });
  img.close?.();
  return { c, e, Wr, Hr };
}
async function suggestFor(rec, interactive = false) {
  if (interactive) toast('Scoring this photo…', 4000);
  const { c, e, Wr, Hr } = await geoFrame(rec);
  const cur = e.geo.crop;
  const res = await analyzeStill(c, { cropA: (cur.w * Wr) / (cur.h * Hr), current: cur }).catch(() => null);
  freeCanvas(c);
  const key = JSON.stringify(e.geo);
  const sg = { key, at: Date.now() };
  if (res?.crop && res.score - res.currentScore > 1.0 && iou(res.crop, cur) < 0.8) { sg.crop = res.crop; sg.gain = +(res.score - res.currentScore).toFixed(2); }
  const h = res?.horizon;
  if (h && h.strength > 3.5 && Math.abs(h.angle) > 0.6 && Math.abs(h.angle) < 10) { sg.straighten = +(e.geo.straighten - h.angle).toFixed(1); sg.tilt = h.angle; }
  rec.suggest = sg;
  await savePhoto(rec);
  if (interactive) {
    hideToast();
    if (!sg.crop && sg.straighten == null) toast('Already well framed — no better crop found');
    syncViewer();
  }
  return sg;
}
async function rescoreAll() {
  await reload();
  const todo = photos.filter(p => p.suggest?.key !== JSON.stringify(normalizeEdits(p.edits).geo));
  if (!todo.length) { toast('All photos are already scored'); return; }
  let found = 0, i = 0;
  for (const p of todo) {
    toast(`Scoring ${++i} of ${todo.length}…`, 60000);
    try { const sg = await suggestFor(p); if (sg.crop || sg.straighten != null) found++; } catch { /* skip */ }
    if (app.screen() === 'camera') break;
  }
  await reload();
  if (found) { F.kind = 'suggest'; }
  render();
  toast(found ? `${found} photo${found > 1 ? 's' : ''} could be framed better — see Suggested` : 'No better crops found', 3500);
}
function suggestedEdits(rec) {
  const e = normalizeEdits(rec.edits), sg = rec.suggest;
  if (sg.straighten != null) e.geo.straighten = sg.straighten;
  if (sg.crop) e.geo.crop = sg.crop;
  return e;
}
async function previewSuggestion(rec) {
  previewing = !previewing;
  if (previewing) {
    const c = await renderPhoto(rec, { maxSide: 1600, edits: suggestedEdits(rec) });
    $('#vw-img').src = c.toDataURL('image/jpeg', 0.85);
    freeCanvas(c);
  } else $('#vw-img').src = vUrl;
  syncViewer();
}
async function applySuggestion(rec) {
  rec.edits = suggestedEdits(rec);
  if (rec.suggest?.crop) rec.smart = { crop: { ...rec.edits.geo.crop }, applied: true, from: 'rescore', geoKey: geoKeyOf(rec.edits.geo), at: Date.now() };
  rec.suggest = { key: JSON.stringify(rec.edits.geo), at: Date.now() };
  rec.editedAt = Date.now();
  toast('Applying…', 4000);
  await regenerate(rec);
  await refreshViewer(rec);
  app.refreshThumb();
  toast('Applied — undo any time in Edit › Crop', 2500);
}
async function dismissSuggestion(rec) {
  rec.suggest = { key: rec.suggest?.key, at: Date.now() };
  await savePhoto(rec);
  previewing = false; $('#vw-img').src = vUrl;
  syncViewer();
}

// ============================================================ best shot (after a burst)
// ============================================================ AI ranking (burst best shot, best photos)
// Raw per-photo signals come from photoscore.js: sharpness, open eyes, smiles,
// framing (MediaPipe + rules) and an aesthetic score (NIMA). They're saved when a
// photo is taken; only photos without scores are looked at here. Any model can be
// missing: the rule-based signals still rank the photos.
async function scoreImages(recs, onProgress) {
  const sc = await scoreRecs(recs, { onProgress, stop: () => app.screen() === 'camera' });
  return sc.map(v => v && { ...v });
}
// Normalises across the whole set and adds total (0–1).
function combineScores(list) {
  const norm = vals => { const lo = Math.min(...vals), hi = Math.max(...vals); return vals.map(v => (hi > lo ? (v - lo) / (hi - lo) : 0.5)); };
  const sharp = norm(list.map(s => Math.log10(1 + s.sharp))), fr = norm(list.map(s => s.framing));
  list.forEach((s, i) => {
    if (!s.faces) { // scenery: no eyes or smiles, but how much it looks like your reference photos
      const w = [[sharp[i], 0.3], [fr[i], 0.2], [s.aes != null ? clamp((s.aes - 3.5) / 3, 0, 1) : null, 0.3], [s.like, 0.2]].filter(q => q[0] != null);
      s.total = w.reduce((t, q) => t + q[0] * q[1], 0) / w.reduce((t, q) => t + q[1], 0);
      return;
    }
    const eyes = s.faces ? s.eyes ?? 0.7 : 0.7, smile = s.faces ? s.smile ?? 0 : 0.3;
    const aes = s.aes != null ? clamp((s.aes - 3.5) / 3, 0, 1) : null;
    s.total = aes != null
      ? 0.28 * sharp[i] + 0.2 * eyes + 0.1 * smile + 0.14 * fr[i] + 0.28 * aes
      : 0.45 * sharp[i] + 0.3 * eyes + 0.1 * smile + 0.15 * fr[i];
  });
  return list;
}

export async function bestShot(ids) {
  await reload();
  const recs = ids.map(id => photos.find(p => p.id === id)).filter(Boolean);
  if (recs.length < 3) return;
  toast('Picking the best shot…', 8000);
  const scores = await scoreRecs(recs).then(l => l.map(v => v && { ...v })).catch(() => null);
  hideToast();
  if (!scores || scores.some(v => !v)) return;
  combineScores(scores);
  const total = scores.map(s => s.total);
  const aesOK = scores.some(s => s.aes != null);
  let best = total.indexOf(Math.max(...total));
  const urlsB = recs.map(r => URL.createObjectURL(unpack(r.thumb)));
  await openSheet((s, close) => {
    s.innerHTML = `<h2>Best shot</h2><p>Ranked on your phone by sharpness, ${scores.some(q => q.faces) ? 'open eyes, smiles, ' : ''}framing${aesOK ? ' and an aesthetics model' : ''}. Tap another to choose it.</p><div class="burst-row"></div>
      <div class="btns"><button class="btn primary" data-keep></button><button class="btn" data-all>Keep all ${recs.length}</button></div>`;
    const row = $('.burst-row', s);
    const draw = () => {
      row.replaceChildren(...recs.map((r, i) => {
        const b = document.createElement('button');
        b.className = 'burst-cell' + (i === best ? ' on' : '');
        const sc = scores[i];
        b.innerHTML = `<img alt=""><span class="score">${Math.round(total[i] * 100)}</span>${i === total.indexOf(Math.max(...total)) ? '<span class="tag">⭐ Best</span>' : ''}${sc.faces && sc.eyes != null && sc.eyes < 0.5 ? '<span class="tag warn">Eyes closed</span>' : ''}`;
        b.firstElementChild.src = urlsB[i];
        b.onclick = () => { best = i; draw(); };
        return b;
      }));
      $('[data-keep]', s).textContent = `Keep this one, delete ${recs.length - 1}`;
    };
    draw();
    requestAnimationFrame(() => $('.burst-cell.on', row)?.scrollIntoView({ inline: 'center' }));
    $('[data-all]', s).onclick = () => close();
    $('[data-keep]', s).onclick = async () => {
      close();
      await deletePhotos(recs.filter((_, i) => i !== best).map(r => r.id));
      app.refreshThumb();
      toast(`Kept the best shot · deleted ${recs.length - 1}`);
    };
  });
  urlsB.forEach(u => URL.revokeObjectURL(u));
}

// "Find best photos": ranks the library (most recent 300) and shows the top picks.
async function findBestPhotos() {
  await reload();
  const recs = photos.slice().sort((a, b) => b.created - a.created).slice(0, 300);
  if (recs.length < 2) { toast('Take a few photos first'); return; }
  toast('Ranking your photos…', 60000);
  const sc = await scoreImages(recs, (n, of) => toast(`Ranking your photos… ${n} of ${of} new`, 60000)).catch(() => []);
  hideToast();
  if (app.screen() === 'camera') return;
  const scored = recs.map((rec, i) => sc[i] && { rec, ...sc[i] }).filter(Boolean);
  if (scored.length < 2) { toast('Couldn’t rank photos — the on-device models didn’t load'); return; }
  combineScores(scored).sort((a, b) => b.total - a.total);
  const n = Math.min(12, Math.max(3, Math.round(scored.length * 0.2)));
  const top = scored.slice(0, n), aesOK = scored.some(s => s.aes != null);
  const urls = top.map(t => URL.createObjectURL(unpack(t.rec.thumb)));
  await openSheet((s, close) => {
    s.innerHTML = `<h2>Best photos</h2><p>Your top ${top.length} of ${scored.length}, ranked on your phone by sharpness, ${scored.some(q => q.s?.faces ?? q.faces) ? 'open eyes, smiles, ' : ''}framing${aesOK ? ' and an aesthetics model' : ''}. Tap one to open it.</p>
      <div class="pick-grid"></div>
      <div class="btns"><button class="btn primary" data-fav>♥ Add these to Favorites</button><button class="btn" data-crops>Find better crops for these</button></div>`;
    const grid = $('.pick-grid', s);
    top.forEach((t, i) => {
      const b = document.createElement('button');
      b.className = 'burst-cell on';
      b.innerHTML = `<img alt=""><span class="score">${Math.round(t.total * 100)}</span>${i < 3 ? '<span class="tag">⭐</span>' : ''}${t.faces && t.eyes != null && t.eyes < 0.5 ? '<span class="tag warn">Eyes closed</span>' : ''}`;
      b.firstElementChild.src = urls[i];
      b.onclick = () => { close(); openViewerFor(t.rec); };
      grid.append(b);
    });
    $('[data-fav]', s).onclick = async () => {
      for (const t of top) { t.rec.fav = true; await savePhoto(t.rec); }
      close(); await reload(); render();
      toast(`Added ${top.length} to Favorites`);
    };
    $('[data-crops]', s).onclick = async () => {
      close();
      let found = 0, i = 0;
      for (const t of top) {
        toast(`Looking for better crops… ${++i} of ${top.length}`, 60000);
        try { const sg = await suggestFor(t.rec); if (sg.crop || sg.straighten != null) found++; } catch { /* skip */ }
      }
      await reload();
      if (found) F.kind = 'suggest';
      render();
      toast(found ? `${found} could be framed better — see Suggested (nothing is changed until you apply)` : 'These are already well framed', 3500);
    };
  });
  urls.forEach(u => URL.revokeObjectURL(u));
}
