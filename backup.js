// Full-library backup as a plain ZIP (stored, uncompressed — JPEGs don't
// compress anyway). Contains lens.json (records, edits, albums, presets) plus
// originals/, previews/, masks/ — readable on any computer. Large libraries are
// split into parts (each a complete, independent zip) to stay within iPhone memory.
import { listPhotos, getRaw, putRaw, kvGet, kvSet } from './db.js';
import { stamp } from './util.js';

const PART_BYTES = 350e6;
const enc = new TextEncoder(), dec = new TextDecoder();

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function dosTime(d) {
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

class ZipWriter {
  constructor() { this.parts = []; this.central = []; this.offset = 0; this.count = 0; }
  add(name, data, when = new Date()) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const nm = enc.encode(name), crc = crc32(bytes), { time, date } = dosTime(when);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, time, true); h.setUint16(12, date, true); h.setUint32(14, crc, true);
    h.setUint32(18, bytes.length, true); h.setUint32(22, bytes.length, true); h.setUint16(26, nm.length, true); h.setUint16(28, 0, true);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
    c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true); c.setUint32(20, bytes.length, true); c.setUint32(24, bytes.length, true);
    c.setUint16(28, nm.length, true); c.setUint32(42, this.offset, true);
    this.parts.push(h.buffer, nm, bytes);
    this.central.push(c.buffer, nm);
    this.offset += 30 + nm.length + bytes.length;
    this.count++;
  }
  get size() { return this.offset; }
  blob() {
    const cdSize = this.central.reduce((s, p) => s + (p.byteLength ?? p.length), 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, this.count, true); e.setUint16(10, this.count, true);
    e.setUint32(12, cdSize, true); e.setUint32(16, this.offset, true);
    return new Blob([...this.parts, ...this.central, e.buffer], { type: 'application/zip' });
  }
}

const ext = t => (t === 'image/png' ? 'png' : t === 'image/heic' ? 'heic' : 'jpg');

// Yields File objects, one per part. onProgress(done, total).
export let skippedPhotos = 0;
export async function* exportBackup(onProgress) {
  const photos = await listPhotos();
  const albums = await kvGet('albums', []), presets = await kvGet('presets', []);
  const refs = await import('./refs.js').then(m => m.exportRefs()).catch(() => null); // reference packs (fingerprints)
  const day = stamp().slice(0, 8);
  let zip = new ZipWriter(), manifest = [], part = 1, done = 0;
  const finish = async last => {
    const meta = { format: 'lens-backup', version: 1, app: 'Lens', created: Date.now(), part, last, photos: manifest, albums, presets, ...(last && refs ? { refs } : {}) };
    zip.add('lens.json', enc.encode(JSON.stringify(meta, null, 1)));
    const name = `Lens-backup-${day}${part > 1 || !last ? `-part${part}` : ''}.zip`;
    return new File([zip.blob()], name, { type: 'application/zip' });
  };
  skippedPhotos = 0;
  for (const rec of photos) {
    const [o, p, m] = await Promise.all([getRaw('originals', rec.id), getRaw('previews', rec.id), getRaw('masks', rec.id)].map(p => p.catch(() => null)));
    if (!o || rec.broken) { skippedPhotos++; continue; } // one unreadable photo doesn't stop the backup
    const size = o.buf.byteLength + (p?.buf.byteLength || 0) + (m?.buf.byteLength || 0);
    if (zip.count && zip.size + size > PART_BYTES) { yield await finish(false); zip = new ZipWriter(); manifest = []; part++; }
    const when = new Date(rec.created), base = `${stamp(rec.created)}_${rec.id}`;
    const files = { original: `originals/${base}.${ext(o.type)}` };
    zip.add(files.original, o.buf, when);
    if (p) { files.preview = `previews/${base}.jpg`; zip.add(files.preview, p.buf, when); }
    if (m) { files.mask = `masks/${base}.png`; zip.add(files.mask, m.buf, when); }
    const { thumb, ...plain } = rec;
    if (thumb) { files.thumb = `thumbs/${base}.jpg`; zip.add(files.thumb, thumb.buf, when); }
    manifest.push({ ...plain, files, types: { original: o.type, preview: p?.type, mask: m?.type } });
    onProgress?.(++done, photos.length);
  }
  yield await finish(true);
}

// Reads one backup zip (File). Skips photos that already exist. Returns counts.
export async function importBackup(file, existingIds, onProgress) {
  const tail = new DataView(await file.slice(Math.max(0, file.size - 65557)).arrayBuffer());
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a zip file');
  const count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
  const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const entries = new Map();
  for (let i = 0, o = 0; i < count; i++) {
    if (cd.getUint32(o, true) !== 0x02014b50) throw new Error('Corrupt zip');
    const method = cd.getUint16(o + 10, true), size = cd.getUint32(o + 20, true);
    const nl = cd.getUint16(o + 28, true), xl = cd.getUint16(o + 30, true), cl = cd.getUint16(o + 32, true), lo = cd.getUint32(o + 42, true);
    const name = dec.decode(new Uint8Array(cd.buffer, o + 46, nl));
    entries.set(name, { method, size, lo });
    o += 46 + nl + xl + cl;
  }
  const read = async name => {
    const e = entries.get(name);
    if (!e) return null;
    if (e.method !== 0) throw new Error('Compressed zips are not supported — use a Lens backup file');
    const h = new DataView(await file.slice(e.lo, e.lo + 30).arrayBuffer());
    const start = e.lo + 30 + h.getUint16(26, true) + h.getUint16(28, true);
    return file.slice(start, start + e.size).arrayBuffer();
  };
  const metaBuf = await read('lens.json');
  if (!metaBuf) throw new Error('This zip isn’t a Lens backup');
  const meta = JSON.parse(dec.decode(metaBuf));
  if (meta.format !== 'lens-backup') throw new Error('This zip isn’t a Lens backup');
  let added = 0, skipped = 0;
  for (const p of meta.photos) {
    if (existingIds.has(p.id)) { skipped++; continue; }
    const { files, types, ...rec } = p;
    const original = await read(files.original);
    if (!original) { skipped++; continue; }
    const preview = files.preview ? await read(files.preview) : null;
    const mask = files.mask ? await read(files.mask) : null;
    const thumb = files.thumb ? await read(files.thumb) : null;
    rec.thumb = thumb ? { buf: thumb, type: 'image/jpeg' } : null;
    await putRaw(rec, {
      original: { buf: original, type: types.original || 'image/jpeg' },
      preview: preview && { buf: preview, type: types.preview || 'image/jpeg' },
      mask: mask && { buf: mask, type: types.mask || 'image/png' },
    });
    existingIds.add(p.id);
    added++;
    onProgress?.(added + skipped, meta.photos.length);
  }
  // merge albums + presets by id/name
  const albums = await kvGet('albums', []);
  for (const a of meta.albums || []) if (!albums.some(x => x.id === a.id)) albums.push(a);
  await kvSet('albums', albums);
  const presets = await kvGet('presets', []);
  for (const p of meta.presets || []) if (!presets.some(x => x.id === p.id)) presets.push(p);
  await kvSet('presets', presets);
  if (meta.refs) await import('./refs.js').then(m => m.importRefs(meta.refs)).catch(() => {});
  return { added, skipped, needsPreview: meta.photos.filter(p => !p.files.preview).map(p => p.id) };
}
