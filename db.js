// IndexedDB library. Images are stored as ArrayBuffers (most robust across
// iOS versions); metadata + small thumbnail live in `photos`, the untouched
// original in `originals`, an edited screen-size render in `previews`, the
// portrait segmentation in `masks`, and albums/presets/etc. in `kv`.
// v1 → v2 adds `masks` + `kv`; existing photos are kept as-is.
// RULES: never rename or delete this database or a store, and never remove
// records in an upgrade. Upgrades only ever add missing stores.
const NAME = 'lens', VERSION = 2;
const IMG_STORES = ['originals', 'previews', 'masks'];
let dbp = null;

// The connection is reopened whenever it's gone: iOS can drop it while the app
// is in the background, and sometimes never answers the first open request.
function open() {
  if (dbp) return dbp;
  const p = (async () => {
    for (let i = 0; ; i++) {
      try { return await openOnce(4000 + i * 4000); }
      catch (e) { if (i >= 2) throw e; await new Promise(r => setTimeout(r, 250)); }
    }
  })();
  dbp = p;
  p.catch(() => { if (dbp === p) dbp = null; }); // a failure is never remembered
  return p;
}
const forget = db => { db._lost = true; dbp = null; };
function openOnce(ms) {
  return new Promise((resolve, reject) => {
    let over = false;
    const timer = setTimeout(() => { over = true; reject(new Error('The photo database didn’t answer')); }, ms);
    const r = indexedDB.open(NAME, VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'id' }).createIndex('created', 'created');
      for (const s of IMG_STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    r.onsuccess = () => {
      clearTimeout(timer);
      const db = r.result;
      if (over) { db.close(); return; } // answered too late: a newer request took over
      db.onversionchange = () => { db.close(); forget(db); }; // let a newer tab upgrade
      db.onclose = () => forget(db);
      resolve(db);
    };
    r.onerror = () => { clearTimeout(timer); reject(r.error); };
    // onblocked: another tab is still open on an old version. It closes by itself; keep waiting (the timeout covers the rest).
  });
}
// Runs a database job; if the connection turned out to be dead, reopens it once
// and runs the job again. Jobs are idempotent (get / put / delete by key).
const STALE = /connection|closing|closed|lost|InvalidState/i;
async function run(job) {
  const db = await open();
  try { return await job(db); } catch (e) {
    if (!(db._lost || e?.name === 'InvalidStateError' || STALE.test(e?.message || ''))) throw e;
    forget(db);
    try { db.close(); } catch { /* already gone */ }
    return job(await open());
  }
}
// After the app was in the background: check the connection before it's needed.
export const checkDb = () => run(db => req(db.transaction('kv').objectStore('kv').count())).then(() => true, () => false);
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = t => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error); });

export const pack = async blob => ({ buf: await blob.arrayBuffer(), type: blob.type || 'image/jpeg' });
export function unpack(p) {
  if (!p) return null;
  if (p instanceof Blob) return p;
  if (p.blob instanceof Blob) return p.blob;
  return p.buf ? new Blob([p.buf], { type: p.type || 'image/jpeg' }) : null;
}

// rec: { id, created, w, h, meta, edits, fav, albums, thumb:{buf,type}, suggest? }
export async function addPhoto(rec, original, preview, mask = null) {
  const [p, m] = await Promise.all([pack(preview), mask ? pack(mask) : null]);
  return store(rec, original, p, m);
}
// Full-resolution originals are stored as a Blob, then read back. Some iOS
// versions fail to store or return a Blob; the same bytes then go in as an
// ArrayBuffer, the way older photos are stored. Both kinds are read by unpack().
async function store(rec, original, p, m) {
  const type = original.type || 'image/jpeg';
  const write = o => run(db => {
    const t = db.transaction(['photos', ...IMG_STORES], 'readwrite');
    t.objectStore('photos').put(rec);
    t.objectStore('originals').put(o, rec.id);
    if (p) t.objectStore('previews').put(p, rec.id);
    if (m) t.objectStore('masks').put(m, rec.id);
    return done(t);
  });
  try {
    await write({ blob: new Blob([original], { type }), type });
    const back = await getOriginal(rec.id);
    if (back?.size === original.size && (await back.slice(-32).arrayBuffer()).byteLength === Math.min(32, back.size)) return;
  } catch (e) { if (e?.name === 'QuotaExceededError') throw e; }
  await write(await pack(original));
}

// Restore path (backup import): raw packed objects, no re-encoding.
export const putRaw = (rec, { original, preview, mask }) => store(rec, unpack(original), preview, mask);

export async function savePhoto(rec, preview) {
  if (preview) delete rec.scores; // the picture changed: its scores are worked out again
  const p = preview ? await pack(preview) : null;
  if (rec.broken) return; // a placeholder for an unreadable record must never overwrite it
  return run(db => {
    const t = db.transaction(['photos', 'previews'], 'readwrite');
    t.objectStore('photos').put(rec);
    if (p) t.objectStore('previews').put(p, rec.id);
    return done(t);
  });
}

// Adds the scores to a photo's record, and touches nothing else on it. Skipped if
// the photo was deleted or edited in the meantime.
export const saveScores = (id, scores) => run(db => {
  const t = db.transaction('photos', 'readwrite'), st = t.objectStore('photos'), r = st.get(id);
  r.onsuccess = () => { const p = r.result; if (p && p.id === id && (p.editedAt || 0) === scores.e) st.put({ ...p, scores }); };
  return done(t);
});

// Every photo, newest first, read one by one: a damaged record becomes a
// placeholder ({ broken: true }) instead of failing the whole library.
const timeOf = id => { const t = parseInt(String(id).slice(0, -6), 36); return t > 1e12 && t < 1e13 ? t : 0; }; // ids start with the time taken
export async function listPhotos() {
  return run(async db => {
    const keys = await req(db.transaction('photos').objectStore('photos').getAllKeys());
    const out = [];
    for (let i = 0; i < keys.length; i += 50) {
      const st = db.transaction('photos').objectStore('photos');
      out.push(...await Promise.all(keys.slice(i, i + 50).map(id => new Promise((res, rej) => {
        const bad = () => res({ id, broken: true, created: timeOf(id), w: 0, h: 0, meta: {}, edits: null, albums: [] });
        try {
          const r = st.get(id);
          r.onsuccess = () => { const p = r.result; p && typeof p === 'object' ? res(Number.isFinite(p.created) ? p : { ...p, created: timeOf(id) }) : bad(); };
          r.onerror = ev => { ev.preventDefault(); ev.stopPropagation(); STALE.test(r.error?.message || '') ? rej(r.error) : bad(); };
        } catch (e) { STALE.test(e?.message || '') || e?.name === 'InvalidStateError' ? rej(e) : bad(); }
      }))));
    }
    return out.sort((a, b) => b.created - a.created);
  });
}
// Just the newest photo (for the camera's thumbnail) without loading the rest.
export const latestPhoto = () => run(db => new Promise((res, rej) => {
  const r = db.transaction('photos').objectStore('photos').index('created').openCursor(IDBKeyRange.upperBound(8.64e15), 'prev'); // real dates only
  r.onsuccess = () => res(r.result?.value || null);
  r.onerror = () => rej(r.error);
}));
export const getPhoto = id => run(db => req(db.transaction('photos').objectStore('photos').get(id)));
const getFrom = (store, id) => run(db => req(db.transaction(store).objectStore(store).get(id)));
export const getOriginal = async id => unpack(await getFrom('originals', id));
export const getPreview = async id => unpack(await getFrom('previews', id));
export const getMask = async id => unpack(await getFrom('masks', id));
export async function getRaw(name, id) { // always { buf, type }, however it is stored
  const v = await getFrom(name, id);
  return !v || v.buf ? v : { buf: await unpack(v).arrayBuffer(), type: v.type || 'image/jpeg' };
}

export async function putMask(id, blob) {
  const m = await pack(blob);
  return run(db => { const t = db.transaction('masks', 'readwrite'); t.objectStore('masks').put(m, id); return done(t); });
}

export async function deletePhotos(ids) {
  return run(db => {
    const t = db.transaction(['photos', ...IMG_STORES], 'readwrite');
    for (const id of ids) for (const s of ['photos', ...IMG_STORES]) t.objectStore(s).delete(id);
    return done(t);
  });
}

// ---- key/value: albums, custom presets, edit clipboard ----
export async function kvGet(key, fallback = null) {
  const v = await run(db => req(db.transaction('kv').objectStore('kv').get(key)));
  return v === undefined ? fallback : v;
}
export async function kvSet(key, value) {
  return run(db => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(value, key); return done(t); });
}
