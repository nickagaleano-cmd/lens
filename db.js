// IndexedDB library. Images are stored as ArrayBuffers (most robust across
// iOS versions); metadata + small thumbnail live in `photos`, the untouched
// original in `originals`, an edited screen-size render in `previews`, the
// portrait segmentation in `masks`, and albums/presets/etc. in `kv`.
// v1 → v2 adds `masks` + `kv`; existing photos are kept as-is.
const NAME = 'lens', VERSION = 2;
const IMG_STORES = ['originals', 'previews', 'masks'];
let dbp;

function open() {
  return (dbp ||= new Promise((resolve, reject) => {
    const r = indexedDB.open(NAME, VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'id' }).createIndex('created', 'created');
      for (const s of IMG_STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    r.onsuccess = () => {
      const db = r.result;
      db.onversionchange = () => db.close(); // let a newer tab upgrade
      resolve(db);
    };
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('Close other Lens tabs to finish updating'));
  }));
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = t => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error); });

export const pack = async blob => ({ buf: await blob.arrayBuffer(), type: blob.type || 'image/jpeg' });
export const unpack = p => (p ? new Blob([p.buf], { type: p.type }) : null);

// rec: { id, created, w, h, meta, edits, fav, albums, thumb:{buf,type}, suggest? }
export async function addPhoto(rec, original, preview, mask = null) {
  const [o, p, m] = await Promise.all([pack(original), pack(preview), mask ? pack(mask) : null]);
  const db = await open();
  const t = db.transaction(['photos', ...IMG_STORES], 'readwrite');
  t.objectStore('photos').put(rec);
  t.objectStore('originals').put(o, rec.id);
  t.objectStore('previews').put(p, rec.id);
  if (m) t.objectStore('masks').put(m, rec.id);
  return done(t);
}

// Restore path (backup import): raw packed objects, no re-encoding.
export async function putRaw(rec, { original, preview, mask }) {
  const db = await open();
  const t = db.transaction(['photos', ...IMG_STORES], 'readwrite');
  t.objectStore('photos').put(rec);
  t.objectStore('originals').put(original, rec.id);
  if (preview) t.objectStore('previews').put(preview, rec.id);
  if (mask) t.objectStore('masks').put(mask, rec.id);
  return done(t);
}

export async function savePhoto(rec, preview) {
  const p = preview ? await pack(preview) : null;
  const db = await open();
  const t = db.transaction(['photos', 'previews'], 'readwrite');
  t.objectStore('photos').put(rec);
  if (p) t.objectStore('previews').put(p, rec.id);
  return done(t);
}

export async function listPhotos() {
  const db = await open();
  const all = await req(db.transaction('photos').objectStore('photos').getAll());
  return all.sort((a, b) => b.created - a.created);
}
export async function getPhoto(id) {
  const db = await open();
  return req(db.transaction('photos').objectStore('photos').get(id));
}
async function getFrom(store, id) {
  const db = await open();
  return req(db.transaction(store).objectStore(store).get(id));
}
export const getOriginal = async id => unpack(await getFrom('originals', id));
export const getPreview = async id => unpack(await getFrom('previews', id));
export const getMask = async id => unpack(await getFrom('masks', id));
export const getRaw = (store, id) => getFrom(store, id);

export async function putMask(id, blob) {
  const m = await pack(blob);
  const db = await open();
  const t = db.transaction('masks', 'readwrite');
  t.objectStore('masks').put(m, id);
  return done(t);
}

export async function deletePhotos(ids) {
  const db = await open();
  const t = db.transaction(['photos', ...IMG_STORES], 'readwrite');
  for (const id of ids) for (const s of ['photos', ...IMG_STORES]) t.objectStore(s).delete(id);
  return done(t);
}

// ---- key/value: albums, custom presets, edit clipboard ----
export async function kvGet(key, fallback = null) {
  const db = await open();
  const v = await req(db.transaction('kv').objectStore('kv').get(key));
  return v === undefined ? fallback : v;
}
export async function kvSet(key, value) {
  const db = await open();
  const t = db.transaction('kv', 'readwrite');
  t.objectStore('kv').put(value, key);
  return done(t);
}
