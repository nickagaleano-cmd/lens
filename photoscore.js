// Photo scores (sharpness, eyes, smile, framing, aesthetic): worked out once
// after a photo is saved, while the camera is idle, and kept on its record as
// rec.scores. The library ranks with the saved scores and only works out the
// ones that are missing (older and imported photos).
import { getPhoto, getPreview, saveScores } from './db.js';
import { scoreBurst, visionStatus, call, toBitmap } from './vision.js';
import { aestheticAll } from './aesthetic.js';
import { loadRefs, refCount, match, bestPack } from './refs.js';
import { decodeImage } from './util.js';
import { dlog } from './diag.js';

const V = 2; // goes up when the scoring changes, so old scores are redone
// Still valid? An edited photo has a new picture, so its old scores don't count.
export const scoresOf = rec => (rec?.scores?.v === V && rec.scores.e === (rec.editedAt || 0) ? rec.scores : null);

// Scores for a list of photos, in the same order (null = couldn't be scored).
export async function scoreRecs(recs, { onProgress = null, stop = null } = {}) {
  const out = recs.map(scoresOf), todo = recs.map((r, i) => i).filter(i => !out[i]);
  for (let k = 0; k < todo.length; k += 8) {
    if (stop?.()) return out;
    onProgress?.(Math.min(k + 8, todo.length), todo.length);
    const part = [], imgs = [];
    for (const i of todo.slice(k, k + 8)) { try { const b = await getPreview(recs[i].id); if (b) { imgs.push(await decodeImage(b)); part.push(i); } } catch { /* unreadable: no score */ } }
    if (!imgs.length) continue;
    const vis = await scoreBurst(imgs).catch(() => null);
    const aes = vis ? await aestheticAll(imgs).catch(() => null) : null; // all pictures in one message
    const likes = vis ? await likesOf(imgs, vis, part.map(i => recs[i])).catch(() => null) : null;
    imgs.forEach(im => im.close?.());
    if (!vis) return out;
    part.forEach((i, j) => {
      const s = out[i] = { v: V, e: recs[i].editedAt || 0, sharp: vis[j].sharp, eyes: vis[j].eyes, smile: vis[j].smile, faces: vis[j].faces, framing: vis[j].framing, aes: aes?.[j] ?? null, like: likes?.[j] ?? null };
      if (s.aes != null) { recs[i].scores = s; saveScores(recs[i].id, s).catch(() => {}); } // incomplete scores are used once, not kept
    });
  }
  await fillLikes(recs, out, stop).catch(() => {});
  return out;
}

// Scored before there were reference photos: only the match is missing.
async function fillLikes(recs, out, stop) {
  await loadRefs();
  const todo = refCount() ? recs.map((r, i) => i).filter(i => out[i] && !out[i].faces && out[i].like == null) : [];
  for (let k = 0; k < todo.length && !stop?.(); k += 8) {
    const part = [], imgs = [];
    for (const i of todo.slice(k, k + 8)) { try { const b = await getPreview(recs[i].id); if (b) { imgs.push(await decodeImage(b, 1e6)); part.push(i); } } catch { /* unreadable */ } }
    if (!imgs.length) continue;
    const likes = await likesOf(imgs, part.map(() => ({ faces: 0 })), part.map(i => recs[i]));
    imgs.forEach(im => im.close?.());
    if (!likes) return;
    part.forEach((i, j) => { if (likes[j] == null) return; out[i] = { ...out[i], like: likes[j] }; if (out[i].aes != null) { recs[i].scores = out[i]; saveScores(recs[i].id, out[i]).catch(() => {}); } });
  }
}

// How much each picture without faces looks like your reference photos (null without any).
async function likesOf(imgs, vis, recs) {
  await loadRefs();
  if (!refCount()) return null;
  await call('warmEmbed', {}, [], 60000);
  const m = await match(await Promise.all(imgs.map(im => toBitmap(im, 384))), 20000);
  return m && m.map((r, i) => (vis[i].faces ? null : r.packs[recs[i].meta?.pack] ?? r.packs[bestPack(r.packs)] ?? null));
}

// ---------- after a photo is saved ----------
const queue = [];
let timer = 0, running = false, idle = () => true;
export const whenIdle = fn => { idle = fn; };
export function queueScore(id) {
  if (queue.length < 60) queue.push(id); // more than that: the library catches up later
  arm(1200);
}
function arm(ms) { clearTimeout(timer); timer = setTimeout(pump, ms); } // Safari has no requestIdleCallback
async function pump() {
  if (running || !queue.length) return;
  const st = visionStatus();
  if (st !== 'ready' && st !== 'loading') { queue.length = 0; return; } // never load the AI just for this
  if (st !== 'ready' || document.hidden || !idle()) { arm(700); return; }
  running = true;
  try {
    const rec = await getPhoto(queue.shift());
    if (rec && !scoresOf(rec)) { const t = performance.now(); await scoreRecs([rec]); dlog('ai', `photo scored in ${Math.round(performance.now() - t)} ms`); }
  } catch (e) { dlog('ai', 'scoring skipped', e); } finally { running = false; if (queue.length) arm(300); }
}
