// Reads EXIF camera data from a photo file (JPEG APP1, or a TIFF block found
// inside HEIC/PNG/other containers). Returns only the fields that are really
// there — nothing is guessed or filled in. Fully offline, no libraries.
const TAGS = {
  0x010f: 'make', 0x0110: 'model', 0x0112: 'orientation', 0x0131: 'software', 0x0132: 'dateTime',
  0x8769: 'exifIfd',
  0x829a: 'exposure', 0x829d: 'fnumber', 0x8827: 'iso', 0x9003: 'dateOriginal', 0x9011: 'offset',
  0x9201: 'shutterApex', 0x9202: 'apertureApex', 0x9204: 'bias', 0x9209: 'flash', 0x920a: 'focal',
  0xa002: 'pxW', 0xa003: 'pxH', 0xa402: 'expMode', 0xa403: 'wb', 0xa405: 'focal35', 0xa433: 'lensMake', 0xa434: 'lens',
};
const SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

function readIfd(v, tiff, off, le, out, depth = 0) {
  if (off + 2 > v.byteLength || depth > 2) return;
  const n = v.getUint16(off, le);
  for (let i = 0; i < n; i++) {
    const e = off + 2 + i * 12;
    if (e + 12 > v.byteLength) return;
    const tag = v.getUint16(e, le), type = v.getUint16(e + 2, le), count = v.getUint32(e + 4, le);
    const name = TAGS[tag];
    if (!name) continue;
    const size = (SIZES[type] || 1) * count;
    const at = size <= 4 ? e + 8 : tiff + v.getUint32(e + 8, le);
    if (at + size > v.byteLength) continue;
    let val;
    if (type === 2) { // ASCII
      let s = '';
      for (let k = 0; k < count; k++) { const c = v.getUint8(at + k); if (!c) break; s += String.fromCharCode(c); }
      val = s.trim();
    } else if (type === 3) val = v.getUint16(at, le);
    else if (type === 4 || type === 9) val = type === 9 ? v.getInt32(at, le) : v.getUint32(at, le);
    else if (type === 5 || type === 10) {
      const a = type === 10 ? v.getInt32(at, le) : v.getUint32(at, le), b = type === 10 ? v.getInt32(at + 4, le) : v.getUint32(at + 4, le);
      val = b ? a / b : null;
    } else if (type === 1 || type === 7) val = v.getUint8(at);
    if (name === 'exifIfd') readIfd(v, tiff, tiff + val, le, out, depth + 1);
    else if (val !== null && val !== undefined && val !== '') out[name] = val;
  }
}

function parseTiff(v, tiff) {
  const bo = v.getUint16(tiff);
  if (bo !== 0x4949 && bo !== 0x4d4d) return null;
  const le = bo === 0x4949;
  if (v.getUint16(tiff + 2, le) !== 42) return null;
  const raw = {};
  readIfd(v, tiff, tiff + v.getUint32(tiff + 4, le), le, raw);
  return raw;
}

// Finds the TIFF header: the JPEG APP1 "Exif" segment, or (other formats) the
// first TIFF signature in the file's first 512 KB.
function findTiff(v) {
  if (v.getUint16(0) === 0xffd8) {
    let o = 2;
    while (o + 4 < v.byteLength) {
      const m = v.getUint16(o);
      if ((m & 0xff00) !== 0xff00) break;
      const len = v.getUint16(o + 2);
      if (m === 0xffe1 && v.getUint32(o + 4) === 0x45786966) return o + 10; // "Exif\0\0"
      if (m === 0xffda) break; // image data: no EXIF before it
      o += 2 + len;
    }
    return -1;
  }
  for (let i = 0; i + 8 < v.byteLength; i++) {
    const a = v.getUint32(i);
    if ((a === 0x4d4d002a && v.getUint32(i + 4) === 8) || (a === 0x49492a00 && v.getUint32(i + 4) === 0x08000000)) return i;
  }
  return -1;
}

const exifDate = (s, off) => {
  const m = /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(s || '');
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${/^[+-]\d\d:\d\d$/.test(off || '') ? off : ''}`;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

// → { make, model, lens, software, taken, iso, exposure (s), fnumber, focal (mm),
//     focal35, wb ('Auto'|'Manual'), flash: { fired, text }, bias, w, h } — only present fields.
export async function readExif(blob) {
  try {
    const v = new DataView(await blob.slice(0, 512 * 1024).arrayBuffer());
    const t = findTiff(v);
    if (t < 0) return null;
    const r = parseTiff(v, t);
    if (!r) return null;
    const x = {};
    if (r.make) x.make = r.make;
    if (r.model) x.model = r.model;
    if (r.lens) x.lens = r.lens;
    if (r.software) x.software = r.software;
    const taken = exifDate(r.dateOriginal || r.dateTime, r.offset);
    if (taken) x.taken = taken;
    const wall = exifDate(r.dateOriginal || r.dateTime, null); // the clock time where it was taken
    if (wall) x.wall = (r.dateOriginal || r.dateTime).replace(/^(\d+):(\d+):(\d+) /, '$1-$2-$3T').slice(0, 19);
    if (r.iso > 0) x.iso = r.iso;
    const exp = r.exposure > 0 ? r.exposure : r.shutterApex != null ? 2 ** -r.shutterApex : null;
    if (exp > 0 && exp < 3600) x.exposure = exp;
    const f = r.fnumber > 0 ? r.fnumber : r.apertureApex != null ? Math.sqrt(2) ** r.apertureApex : null;
    if (f > 0 && f < 100) x.fnumber = Math.round(f * 100) / 100;
    if (r.focal > 0) x.focal = Math.round(r.focal * 100) / 100;
    if (r.focal35 > 0) x.focal35 = r.focal35;
    if (r.wb === 0 || r.wb === 1) x.wb = r.wb ? 'Manual' : 'Auto';
    if (typeof r.flash === 'number') {
      const fired = !!(r.flash & 1), mode = (r.flash >> 3) & 3, none = !!(r.flash & 0x20);
      x.flash = { fired, text: none ? 'No flash' : fired ? 'Fired' : mode === 2 ? 'Off' : 'Did not fire' };
    }
    if (typeof r.bias === 'number' && Math.abs(r.bias) < 10) x.bias = Math.round(r.bias * 10) / 10;
    if (r.pxW > 0 && r.pxH > 0) { x.w = r.pxW; x.h = r.pxH; }
    if (r.orientation) x.orientation = r.orientation;
    return Object.keys(x).length ? x : null;
  } catch { return null; }
}

// Formatting for the info card.
export const fmtShutter = s => (s >= 1 ? `${+s.toFixed(1)} s` : `1/${Math.round(1 / s)} s`);
export const fmtAperture = f => `ƒ/${+f.toFixed(2)}`;
