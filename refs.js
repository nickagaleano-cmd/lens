// Reference packs: photos you like, grouped by the kind of place (Alpine, Forest…).
// Only a fingerprint of each photo is kept, never the photo: what the AI sees in it
// (1024 numbers from MobileNet-V3) and a few plain measurements (sky, green, horizon,
// brightness, contrast, warmth). LANDSCAPE compares the live view with them.
// No DOM here; the screen is in refs-ui.js.
import { kvGet, kvSet } from './db.js';
import { call, initVision, toBitmap } from './vision.js';
import { uid } from './util.js';
import { dset } from './diag.js';

// kind = the set of rules AUTO uses for that pack (autopilot.js)
export const KINDS = {
  alpine: { name: 'Alpine', tip: 'Meadows under peaks, ridges, valleys, animals on the slopes' },
  forest: { name: 'Forest', tip: 'Paths, trees, light through leaves, streams' },
  coast: { name: 'Coast and lakes', tip: 'Sea, beaches, lakes, piers, reflections' },
  desert: { name: 'Desert and dry', tip: 'Dunes, canyons, rocky plains' },
  snow: { name: 'Snow', tip: 'Slopes, snowy peaks, gondola views, snowy forest' },
  meadow: { name: 'Meadows and hills', tip: 'Fields, rolling hills, a lone tree or cabin' },
  city: { name: 'City at night', tip: 'Lit streets, old houses, towers' },
};
const DEFAULT_PACKS = Object.entries(KINDS).map(([kind, k]) => ({ id: kind, name: k.name, kind }));
const MAX_PER_PACK = 120, MAX_NO = 40;

let state = null, loading = null, version = 0;
export const refsReady = () => !!state;
// Everything is kept in the existing key-value store: no database change.
export function loadRefs() {
  return (loading ||= (async () => {
    const packs = await kvGet('refPacks', null), list = Array.isArray(packs) ? packs : DEFAULT_PACKS.map(p => ({ ...p })), refs = {};
    for (const p of list) refs[p.id] = (await kvGet('refs:' + p.id, [])).filter(r => r?.emb?.length);
    state = { packs: list, refs, no: (await kvGet('refsNo', [])).filter(r => r?.emb?.length) };
    note();
    return state;
  })().catch(e => { loading = null; throw e; }));
}
function note() { version = Date.now() + Math.random(); dset('refs', state.packs.map(p => `${p.name} ${state.refs[p.id]?.length || 0}`).join(', ') + (state.no.length ? ` · ${state.no.length} deleted looks` : '')); }

export const packs = () => state?.packs || [];
export const packById = id => packs().find(p => p.id === id) || null;
export const refsOf = id => state?.refs[id] || [];
export const refCount = () => packs().reduce((n, p) => n + refsOf(p.id).length, 0);
export const learned = () => state?.no.length || 0;
export const packTip = p => KINDS[p.kind]?.tip || '';

const savePacks = () => kvSet('refPacks', state.packs);
const saveRefs = id => kvSet('refs:' + id, state.refs[id]);

export async function addPack(name, kind) {
  await loadRefs();
  const p = { id: 'p_' + uid(), name, kind };
  state.packs.push(p); state.refs[p.id] = [];
  note(); await savePacks();
  return p;
}
export async function renamePack(id, name) { const p = packById(id); if (p) { p.name = name; note(); await savePacks(); } }
export async function setPackKind(id, kind) { const p = packById(id); if (p) { p.kind = kind; note(); await savePacks(); } }
export async function deletePack(id) {
  state.packs = state.packs.filter(p => p.id !== id); state.refs[id] = []; state.no = state.no.filter(r => r.pack !== id);
  note(); await savePacks(); await saveRefs(id); await kvSet('refsNo', state.no);
}
export async function removeRefs(packId, ids) { state.refs[packId] = refsOf(packId).filter(r => !ids.includes(r.id)); note(); await saveRefs(packId); }
export async function forgetDeleted() { state.no = []; note(); await kvSet('refsNo', []); }

// ---------- fingerprints ----------
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
async function fingerprint(src) {
  if (!(await initVision())) throw new Error('The on-device AI didn’t load');
  const bmp = await toBitmap(src, 512), r = await call('embed', { bmp }, [bmp], 60000);
  if (!r?.emb) throw new Error('The fingerprint model didn’t load');
  return r; // { emb, look, nature }
}
// → 'added', 'same' (already in the pack) or 'full'
export async function addRef(packId, src, info = {}) {
  await loadRefs();
  const fp = await fingerprint(src), list = refsOf(packId);
  if (list.some(r => dot(r.emb, fp.emb) > 0.985)) return 'same';
  if (list.length >= MAX_PER_PACK) return 'full';
  state.refs[packId] = [...list, { id: uid(), added: Date.now(), emb: fp.emb, look: fp.look, ...info }];
  note(); await saveRefs(packId);
  return 'added';
}
// An AUTO photo that was deleted right away: views like it score a little lower from now on.
export async function learnNo(src, packId = null) {
  await loadRefs();
  if (!refCount()) return;
  const fp = await fingerprint(src);
  state.no = [...state.no, { id: uid(), added: Date.now(), emb: fp.emb, pack: packId }].slice(-MAX_NO);
  note(); await kvSet('refsNo', state.no);
}

// ---------- matching (in the vision worker) ----------
// bmps → per picture { packs: { id: like 0–1 }, near: { id: [{ id, s }] }, look, nature }, or null
export async function match(bmps, timeout = 5000) {
  if (!state) return null;
  const ask = () => call('like', { bmps, v: version }, [], timeout);
  let r = await ask();
  if (r?.need) { // the worker is new, or the packs changed
    await call('refs', { v: version, packs: state.packs.map(p => ({ id: p.id, refs: refsOf(p.id).map(({ id, emb, look }) => ({ id, emb, look })) })), no: state.no.map(({ emb, pack }) => ({ emb, pack })) });
    r = await ask();
  }
  bmps.forEach(b => b.close?.());
  return Array.isArray(r) ? r : null;
}
// A saved photo: which pack is it closest to, and how close?
export async function matchPhoto(src, prefer = null) {
  await loadRefs();
  if (!(await initVision())) return null;
  await call('warmEmbed').catch(() => null);
  const m = (await match([await toBitmap(src, 512)], 30000))?.[0];
  if (!m) return null;
  const best = bestPack(m.packs);
  const pick = packById(prefer) || (best && m.packs[best] >= 0.3 ? packById(best) : null) || packs().find(p => p.kind === m.nature) || null;
  return { pack: pick, like: pick ? m.packs[pick.id] ?? null : null, best: best ? m.packs[best] : null, nature: m.nature };
}
export const bestPack = likes => Object.keys(likes).sort((a, b) => likes[b] - likes[a])[0] || null;

// ---------- backup ----------
const b64 = a => { const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => new Float32Array(Uint8Array.from(atob(s), c => c.charCodeAt(0)).buffer);
export async function exportRefs() {
  await loadRefs();
  if (!refCount()) return null;
  return { packs: state.packs, refs: Object.fromEntries(state.packs.map(p => [p.id, refsOf(p.id).map(r => ({ ...r, emb: b64(r.emb) }))])) };
}
export async function importRefs(data) {
  if (!data?.packs) return;
  await loadRefs();
  for (const p of data.packs) {
    if (!packById(p.id)) state.packs.push({ id: p.id, name: p.name, kind: p.kind });
    const have = new Set(refsOf(p.id).map(r => r.id));
    state.refs[p.id] = [...refsOf(p.id), ...(data.refs?.[p.id] || []).filter(r => !have.has(r.id)).map(r => ({ ...r, emb: unb64(r.emb) }))].slice(0, MAX_PER_PACK);
    await saveRefs(p.id);
  }
  note(); await savePacks();
}
