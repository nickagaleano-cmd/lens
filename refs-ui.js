// The "Reference photos" screen (library menu) and the pack chooser on the LANDSCAPE
// screen. Photos picked here are turned into fingerprints and not kept (refs.js).
import { $, icon, esc, toast, hideToast, openSheet, confirmSheet, askText, decodeImage, fmtDate } from './util.js';
import * as R from './refs.js';

let app = null, target = null, busy = false;
const list = () => $('#refs-list');
// A little picture of the light: average colour of the top, middle and bottom.
const tile = r => `<i class="ref-tile" style="background:linear-gradient(${(r.look?.bands || ['#444', '#333', '#222']).map(c => (/^#[0-9a-f]{6}$/i.test(c) ? c : '#333')).join(',')})"></i>`;
const count = n => `${n} photo${n === 1 ? '' : 's'}`;

export async function openRefs(api) {
  app = api;
  await R.loadRefs();
  $('#refs-back').innerHTML = icon('back');
  $('#refs-back').onclick = () => app.back();
  $('#refs-new').onclick = newPack;
  $('#refs-in').onchange = e => { const f = [...e.target.files]; e.target.value = ''; importRefs(f); };
  draw();
  app.show('refs');
}

function draw() {
  const total = R.refCount(), no = R.learned();
  $('#refs-sub').textContent = total ? count(total) : 'None yet';
  list().innerHTML = `<p class="refs-intro">Pick photos you love for each kind of place. LANDSCAPE then leans toward views like them. 15 to 40 per pack is plenty. Lens keeps only a small fingerprint of each photo, not the photo itself. Crop screenshots to just the photo first.</p>`
    + R.packs().map(p => {
      const refs = R.refsOf(p.id);
      return `<section class="refs-pack" data-id="${esc(p.id)}"><button class="head" data-open><b>${esc(p.name)}</b><small>${refs.length ? count(refs.length) : esc(R.packTip(p))}</small></button>
        ${refs.length ? `<button class="tiles" data-open aria-label="Show the photos in ${esc(p.name)}">${refs.slice(-14).reverse().map(tile).join('')}</button>` : ''}
        <div class="acts"><button class="opt" data-add>${icon('plus')}Add photos</button><button class="opt" data-more aria-label="Rename or delete ${esc(p.name)}">${icon('more')}</button></div></section>`;
    }).join('')
    + (no ? `<div class="refs-no"><span>${no} deleted look${no === 1 ? '' : 's'} count${no === 1 ? 's' : ''} slightly against similar views</span><button class="opt" data-forget>Forget</button></div>` : '');
  list().onclick = async e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.forget !== undefined) { await R.forgetDeleted(); draw(); toast('Forgotten'); return; }
    const p = R.packById(b.closest('.refs-pack')?.dataset.id);
    if (!p) return;
    if (b.dataset.add !== undefined) { if (busy) { toast('Still working on the last photos…'); return; } target = p.id; $('#refs-in').click(); }
    else if (b.dataset.more !== undefined) packMenu(p);
    else if (R.refsOf(p.id).length) packSheet(p);
  };
}

async function importRefs(files) {
  const p = R.packById(target);
  if (!p || !files.length || busy) return;
  busy = true;
  const n = { added: 0, same: 0, full: 0, bad: 0 };
  let why = '';
  try {
    for (let i = 0; i < files.length; i++) {
      toast(`Reading ${i + 1} of ${files.length} for ${p.name}…`, 60000);
      let img = null;
      try {
        img = await decodeImage(files[i], 1.5e6);
        n[await R.addRef(p.id, img, { name: files[i].name || '' })]++;
      } catch (e) { n.bad++; why = e?.message || ''; if (/didn’t load/.test(why)) break; } finally { img?.close?.(); }
    }
  } finally { busy = false; }
  hideToast(); draw();
  const extra = [n.same && `${n.same} already there`, n.full && 'this pack is full', n.bad && (/didn’t load/.test(why) ? why : `${n.bad} couldn’t be read`)].filter(Boolean).join(' · ');
  toast(`Added ${count(n.added)} to ${p.name}${extra ? ` · ${extra}` : ''}`, 3500);
}

const kindRow = (kind, cls = '') => `<div class="opt-row wrap ${cls}" data-kinds>${Object.entries(R.KINDS).map(([k, v]) => `<button class="opt${k === kind ? ' on' : ''}" data-kind="${k}">${v.name}</button>`).join('')}</div>`;
const pickKind = (s, set) => { $('[data-kinds]', s).onclick = e => { const b = e.target.closest('[data-kind]'); if (!b) return; s.querySelectorAll('[data-kind]').forEach(x => x.classList.toggle('on', x === b)); set(b.dataset.kind); }; };

async function newPack() {
  const name = await askText('New pack', { placeholder: 'For example: Dolomites', ok: 'Next' });
  if (!name) return;
  let kind = 'alpine';
  const ok = await openSheet((s, close) => {
    s.innerHTML = `<h2>What kind of place is it?</h2><p>Lens uses that kind’s rules for the lens, the horizon and the light.</p>${kindRow(kind)}<div class="btns"><button class="btn primary" data-ok>Create pack</button><button class="btn" data-x>Cancel</button></div>`;
    pickKind(s, k => (kind = k));
    $('[data-ok]', s).onclick = () => close(true); $('[data-x]', s).onclick = () => close(false);
  });
  if (!ok) return;
  await R.addPack(name, kind); draw(); toast(`“${name}” is ready — add photos to it`);
}

function packMenu(p) {
  openSheet((s, close) => {
    s.innerHTML = `<h2></h2><p>Kind of place</p>${kindRow(p.kind)}<div class="menu"></div>`;
    $('h2', s).textContent = p.name;
    pickKind(s, async k => { await R.setPackKind(p.id, k); draw(); });
    const item = (ic, label, fn) => { const b = document.createElement('button'); b.className = 'menu-row'; b.innerHTML = `${icon(ic)}<span>${label}</span>`; b.onclick = () => { close(); fn(); }; $('.menu', s).append(b); };
    item('brush', 'Rename', async () => { const v = await askText('Rename pack', { value: p.name }); if (v) { await R.renamePack(p.id, v); draw(); } });
    item('trash', 'Delete pack', async () => {
      const n = R.refsOf(p.id).length;
      if (!(await confirmSheet(`Delete “${p.name}”?`, `${n ? `Its ${n} reference${n === 1 ? '' : 's'} will be removed. ` : ''}Your photos in Lens and in Photos stay as they are.`))) return;
      await R.deletePack(p.id); draw(); toast('Pack deleted');
    });
  });
}

// Everything in a pack; tap the ones to remove.
function packSheet(p) {
  const off = new Set();
  openSheet((s, close) => {
    s.innerHTML = `<h2></h2><p>Each tile shows the light of one reference, not the photo (Lens doesn’t keep it). Tap the ones you want to remove.</p><div class="ref-grid"></div><div class="btns"><button class="btn danger" data-rm hidden></button><button class="btn" data-x>Done</button></div>`;
    $('h2', s).textContent = `${p.name} · ${count(R.refsOf(p.id).length)}`;
    const grid = $('.ref-grid', s), rm = $('[data-rm]', s);
    grid.append(...R.refsOf(p.id).slice().reverse().map(r => {
      const b = document.createElement('button');
      b.innerHTML = `${tile(r)}<small></small>`; b.lastChild.textContent = (r.name || '').replace(/\.\w+$/, '') || fmtDate(r.added, false);
      b.onclick = () => { off.has(r.id) ? off.delete(r.id) : off.add(r.id); b.classList.toggle('off', off.has(r.id)); rm.hidden = !off.size; rm.textContent = `Remove ${off.size}`; };
      return b;
    }));
    rm.onclick = async () => { close(); await R.removeRefs(p.id, [...off]); draw(); toast(`Removed ${off.size}`); };
    $('[data-x]', s).onclick = () => close();
  });
}

// The chooser behind the chip. → 'auto', a pack id, 'manage', or nothing
export function choosePack(current) {
  return openSheet((s, close) => {
    s.innerHTML = '<h2>Compare with</h2><div class="menu"></div>';
    const row = (id, ic, label, sub) => {
      const b = document.createElement('button');
      b.className = 'menu-row' + (id === current ? ' on' : '');
      b.innerHTML = `${icon(id === current ? 'check' : ic)}<span></span>${sub ? '<small></small>' : ''}`;
      b.children[1].textContent = label; if (sub) b.lastChild.textContent = sub;
      b.onclick = () => close(id); $('.menu', s).append(b);
    };
    row('auto', 'auto', 'Auto', 'closest pack');
    for (const p of R.packs()) { const n = R.refsOf(p.id).length; row(p.id, 'album', p.name, n ? count(n) : 'rules only'); }
    row('manage', 'plus', 'Reference photos…');
  });
}

// After a photo becomes a favourite: offer it as a reference (always asks).
export async function offerFavourite(rec, img, snack) {
  await R.loadRefs();
  const m = await R.matchPhoto(img, rec.meta?.pack);
  if (!m?.pack) return;
  snack(`Add to ${m.pack.name} references?`, 'Add', async () => {
    try {
      const r = await R.addRef(m.pack.id, img, { name: '', from: rec.id });
      toast(r === 'added' ? `Added to ${m.pack.name} references` : r === 'same' ? 'It’s already one of your references' : `${m.pack.name} is full`, 1800);
    } catch { toast('Couldn’t add it to the references'); }
  }, 7000);
}
