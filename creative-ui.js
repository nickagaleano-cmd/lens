// Editor tabs for the creative tools — Frames, Stickers (with cut-outs and
// drawing), Text, Effects and Size — plus the layer gestures (drag, pinch,
// two-finger rotate, tap to edit) and "Revert to original". Mixed into Editor.
import { $, clamp, icon, toast, uid, makeCanvas, freeCanvas, openSheet, confirmSheet, canvasToBlob, esc, store, decodeBitmap, dimsOf, snack } from './util.js';
import { normalizeEdits, isNeutral, outputSize, DEFAULT_EDITS, MASK_ADJ } from './gl.js';
import { packCutout, unpackGrid, selectTrees, streakAngle, GRID_NAME } from './aimask.js';
import { FRAMES, FRAME_CATS, frameById, FX, DUO_PAIRS, MOTION_DIRS, SIZES, sizeDims, SAFE, composeBase, photoRect, remapLayers, applyFx, photoTones, frameStroke, frameHairline, lumOf, drawLayers, layerBox, hitLayer, setAssetListener, assetImage, rememberAsset, contrastInk, stickerAspect } from './creative.js';
import { STICKER_CATS, STICKERS } from './stickers.js';
import { FONTS, fontCss, loadFont } from './fonts.js';
import { kvGet, kvSet, pack } from './db.js';
import { cutoutAt } from './vision.js';
import { seedFor } from './render.js';

const SWATCHES = ['#ffffff', '#111111', '#ff3b30', '#ff9f0a', '#ffd60a', '#34c759', '#5ac8fa', '#0a84ff', '#5e5ce6', '#ff2d55', '#f3f0e8', '#b98d5c'];
// Border colours: soft neutrals (no pure white / black) — the photo's own tones come first.
const FRAME_SWATCHES = ['#f4f1ea', '#faf8f3', '#e9e4d8', '#d6cfc1', '#b3ab9c', '#7b756b', '#3b3936', '#1c1c1e'];
const DATE_INKS = ['#ff8a2a', '#ff5c33', '#ffc04a', '#f4f1ea'];
const BRUSHES = [['pen', 'Pen'], ['marker', 'Marker'], ['neon', 'Neon'], ['erase', 'Eraser']];
const TYPE_TAB = { text: 'text', sticker: 'stickers', image: 'stickers', draw: 'stickers' };
const KIND = { text: 'text', sticker: 'sticker', image: 'sticker', draw: 'drawing' };
const dpr = () => Math.min(devicePixelRatio || 1, 3);
const stickerUrls = new Map();
const stickerUrl = key => { if (!stickerUrls.has(key)) stickerUrls.set(key, URL.createObjectURL(new Blob([STICKERS[key]], { type: 'image/svg+xml' }))); return stickerUrls.get(key); };
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const btn = (cls, html, fn, label) => { const b = el('button', cls, html); if (label) b.setAttribute('aria-label', label); b.onclick = fn; return b; };

const maskName = m => (m.type === 'ai' ? GRID_NAME[m.ai?.kind] || 'Subject' : `${m.type[0].toUpperCase()}${m.type.slice(1)}`);
// ready colours for the gradient map's dark, middle and light parts
const GMAP_INKS = [['#1b1464', '#0b1d3a', '#2d0b4e', '#0b3d2e', '#3a0d12', '#111111'], ['#8e3fd0', '#3f6fd0', '#d0457e', '#2f9e8f', '#c8643c', '#808080'], ['#ffd84a', '#ffb37a', '#ffe9c4', '#a8f0d8', '#ff9ecb', '#ffffff']];

export const creativeMethods = {
  _initCreative() {
    this.lc = $('#ed-layers'); this.lg = this.lc.getContext('2d');
    this.selId = null; this.drawMode = false; this.pickFn = null;
    this.brush = { b: 'pen', c: '#ffffff', w: 12 };
    this.stkCat = 'faces'; this.stkSeg = 'stickers'; this.frameCat = 'classic';
    this.safe = store.get('safeZones', 'story');
    const rv = $('#ed-revert');
    rv.innerHTML = `${icon('undo')}<span>Revert to original</span>`;
    rv.onclick = () => this.revertAll();
    this._bindLayers();
    setAssetListener(() => { if (this.root.classList.contains('active')) this.draw(); });
  },

  // ---------------------------------------------------------- layers overlay
  // Layers are drawn on their own canvas over the photo, so moving a sticker
  // never re-renders the photo underneath.
  _layersOn() { return this.tab !== 'crop' && this.tab !== 'masks' && !this.showOriginal; },
  _placeLayers() {
    const lc = this.lc;
    lc.hidden = !this._layersOn();
    lc.classList.toggle('pick', !!this.pickFn);
    lc.classList.toggle('drawing', this.drawMode);
    if (lc.hidden) return;
    const cr = this.canvas.getBoundingClientRect(), st = $('#ed-stage').getBoundingClientRect();
    Object.assign(lc.style, { left: `${cr.left - st.left}px`, top: `${cr.top - st.top}px`, width: `${cr.width}px`, height: `${cr.height}px` });
    const W = Math.max(1, Math.round(cr.width * dpr())), H = Math.max(1, Math.round(cr.height * dpr()));
    if (lc.width !== W || lc.height !== H) { lc.width = W; lc.height = H; }
    this.drawLayers();
  },
  _sel() { return this.e.layers.find(l => l.id === this.selId) || null; },
  drawLayers() {
    const lc = this.lc, g = this.lg, W = lc.width, H = lc.height, k = dpr();
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, W, H);
    if (this.comparing || !this._layersOn()) return;
    drawLayers(g, W, H, this.e.layers);
    const guides = ['size', 'stickers', 'text'].includes(this.tab);
    const sz = this.e.size;
    // Story safe zones: on the Instagram Story size, and for the Auto Edit Story style (a 9:16 crop)
    const storyStyle = this.tab === 'auto' && this.e.autoStyle?.id === 'story' && Math.abs(W / H - 9 / 16) < 0.03;
    if ((guides && sz.id === 'story' && this.safe !== 'off') || storyStyle) {
      const z = SAFE[this.safe === 'off' ? 'story' : this.safe];
      g.fillStyle = 'rgba(255,59,48,.16)';
      g.fillRect(0, 0, W, z.top * H); g.fillRect(0, H - z.bottom * H, W, z.bottom * H);
      if (z.right) g.fillRect(W - z.right * W, z.top * H, z.right * W, H - (z.top + z.bottom) * H);
      g.strokeStyle = 'rgba(255,255,255,.75)'; g.setLineDash([5 * k, 5 * k]); g.lineWidth = k;
      g.strokeRect(0.5, z.top * H, W - (z.right * W) - 1, H - (z.top + z.bottom) * H);
      g.setLineDash([]);
      g.fillStyle = 'rgba(255,255,255,.9)'; g.font = `600 ${11 * k}px -apple-system, system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.textAlign = 'right';
      g.fillText(`Instagram covers this · ${this.safe === 'reel' && !storyStyle ? 'Reel' : 'Story'}`, W - 10 * k, (z.top * H) * 0.72);
      g.textAlign = 'center';
      g.fillText('Keep text and faces out of the red', (W - z.right * W) / 2, H - (z.bottom * H) / 2);
    }
    if (guides && sz.id === 'carousel') {
      g.strokeStyle = 'rgba(255,255,255,.8)'; g.setLineDash([6 * k, 6 * k]); g.lineWidth = 1.5 * k;
      for (let i = 1; i < sz.n; i++) { g.beginPath(); g.moveTo((i * W) / sz.n, 0); g.lineTo((i * W) / sz.n, H); g.stroke(); }
      g.setLineDash([]);
      g.fillStyle = 'rgba(0,0,0,.45)'; g.font = `700 ${11 * k}px -apple-system, system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
      for (let i = 0; i < sz.n; i++) { const x = ((i + 0.5) * W) / sz.n; g.fillRect(x - 14 * k, 8 * k, 28 * k, 18 * k); g.fillStyle = '#fff'; g.fillText(String(i + 1), x, 17 * k); g.fillStyle = 'rgba(0,0,0,.45)'; }
    }
    if (this.snapGuide) {
      g.strokeStyle = 'rgba(255,207,51,.9)'; g.lineWidth = k;
      if (this.snapGuide.x) { g.beginPath(); g.moveTo(W / 2, 0); g.lineTo(W / 2, H); g.stroke(); }
      if (this.snapGuide.y) { g.beginPath(); g.moveTo(0, H / 2); g.lineTo(W, H / 2); g.stroke(); }
    }
    const l = this._sel();
    if (l && !this.drawMode) {
      const b = layerBox(l, W), pad = 7 * k;
      g.save();
      g.translate(l.x * W, l.y * H); g.rotate(l.r || 0); if (l.flip) g.scale(-1, 1);
      g.strokeStyle = 'rgba(255,255,255,.95)'; g.lineWidth = 1.5 * k; g.setLineDash([6 * k, 5 * k]);
      g.shadowColor = 'rgba(0,0,0,.6)'; g.shadowBlur = 3 * k;
      g.strokeRect(b.ox - b.w / 2 - pad, b.oy - b.h / 2 - pad, b.w + pad * 2, b.h + pad * 2);
      g.restore();
    }
  },

  _bindLayers() {
    const lc = this.lc, ptrs = new Map();
    let G = null;
    const at = ev => { const r = lc.getBoundingClientRect(); return { x: ((ev.clientX - r.left) * lc.width) / r.width, y: ((ev.clientY - r.top) * lc.height) / r.height }; };
    const two = () => { const [a, b] = [...ptrs.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, a: Math.atan2(b.y - a.y, b.x - a.x), m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }; };
    lc.addEventListener('pointerdown', ev => {
      ev.preventDefault();
      try { lc.setPointerCapture(ev.pointerId); } catch { /* synthetic pointer */ }
      const p = at(ev); ptrs.set(ev.pointerId, p);
      const W = lc.width, H = lc.height;
      if (this.pickFn) { this._pickColor(p); return; }
      if (this.drawMode) { if (ptrs.size === 1) this._strokeStart(p); return; }
      if (ptrs.size === 1) {
        const sel = this._sel();
        const hit = (sel && hitLayer([sel], W, H, p.x, p.y, 16 * dpr())) || hitLayer(this.e.layers, W, H, p.x, p.y, 10 * dpr());
        if (hit) {
          G = { mode: 'move', l: hit, x0: hit.x, y0: hit.y, p0: p, moved: false, was: hit.id === this.selId };
          if (hit.id !== this.selId) { this.selId = hit.id; this.drawLayers(); }
        } else if (this.tab === 'size' && sizeDims(this.e.size) && this.e.size.fit === 'fill') {
          G = { mode: 'pan', p0: p, px0: this.e.size.px, py0: this.e.size.py, moved: false };
        } else {
          const had = this.selId;
          this.selId = null;
          if (had) { this._refreshTool(); this.drawLayers(); }
          G = { mode: 'compare', p0: p, timer: setTimeout(() => this._compare(true), 260) };
        }
      } else if (ptrs.size === 2) {
        if (G?.mode === 'compare') { clearTimeout(G.timer); this._compare(false); }
        const l = this._sel();
        if (!l) { G = null; return; }
        const t = two();
        G = { mode: 'pinch', l, t0: t, s0: l.s, r0: l.r || 0, x0: l.x, y0: l.y, moved: true };
      }
    });
    lc.addEventListener('pointermove', ev => {
      if (!ptrs.has(ev.pointerId)) return;
      const p = at(ev); ptrs.set(ev.pointerId, p);
      const W = lc.width, H = lc.height;
      if (this.drawMode) { this._strokeMove(p); return; }
      if (!G) return;
      if (G.mode === 'move') {
        if (!G.moved && Math.hypot(p.x - G.p0.x, p.y - G.p0.y) < 6 * dpr()) return;
        G.moved = true;
        let x = clamp(G.x0 + (p.x - G.p0.x) / W, -0.25, 1.25), y = clamp(G.y0 + (p.y - G.p0.y) / H, -0.25, 1.25);
        const sx = Math.abs(x - 0.5) < 6 / (W / dpr()), sy = Math.abs(y - 0.5) < 6 / (H / dpr());
        if (sx) x = 0.5; if (sy) y = 0.5;
        this.snapGuide = sx || sy ? { x: sx, y: sy } : null;
        G.l.x = x; G.l.y = y;
        this.drawLayers();
      } else if (G.mode === 'pinch' && ptrs.size >= 2) {
        const t = two(), l = G.l;
        l.s = clamp(G.s0 * (t.d / G.t0.d), 0.02, 4);
        let r = G.r0 + (t.a - G.t0.a);
        const q = Math.round(r / (Math.PI / 2)) * (Math.PI / 2);
        if (Math.abs(r - q) < 0.06) r = q; // snap level / quarter turns
        l.r = r;
        l.x = clamp(G.x0 + (t.m.x - G.t0.m.x) / W, -0.25, 1.25); l.y = clamp(G.y0 + (t.m.y - G.t0.m.y) / H, -0.25, 1.25);
        this.drawLayers();
      } else if (G.mode === 'pan') {
        G.moved = true;
        this._reshape(() => {
          this.e.size.px = clamp(G.px0 - ((p.x - G.p0.x) / W) * 1.6, 0, 1);
          this.e.size.py = clamp(G.py0 - ((p.y - G.p0.y) / H) * 1.6, 0, 1);
        });
        this.draw();
      } else if (G.mode === 'compare' && Math.hypot(p.x - G.p0.x, p.y - G.p0.y) > 10 * dpr()) clearTimeout(G.timer);
    });
    const up = ev => {
      if (!ptrs.has(ev.pointerId)) return;
      ptrs.delete(ev.pointerId);
      if (this.drawMode) { if (!ptrs.size) this._strokeEnd(); return; }
      if (!G) return;
      if (G.mode === 'pinch') {
        if (ptrs.size < 2) { this.commit(`Resize ${KIND[G.l.type]}`); G = null; }
        return;
      }
      if (ptrs.size) return;
      const g = G; G = null; this.snapGuide = null;
      if (g.mode === 'move') {
        const want = TYPE_TAB[g.l.type];
        if (g.moved) this.commit(`Move ${KIND[g.l.type]}`);
        else if (g.was && g.l.type === 'text') { this._editText(g.l); return; }
        if (this.tab !== want) { if (want === 'stickers') this.stkSeg = g.l.type === 'draw' && this.stkSeg === 'draw' ? 'draw' : 'stickers'; this.setTab(want, { redraw: false }); }
        else this._refreshTool();
        this.drawLayers();
      } else if (g.mode === 'pan') { if (g.moved) this.commit('Reposition photo'); }
      else if (g.mode === 'compare') { clearTimeout(g.timer); this._compare(false); }
    };
    lc.addEventListener('pointerup', up);
    lc.addEventListener('pointercancel', up);
    lc.addEventListener('contextmenu', e => e.preventDefault());
  },
  _compare(on) {
    if (on === this.comparing) return;
    this.comparing = on; $('#ed-label').hidden = !on; this.draw();
  },

  // Change frame/size settings while stickers stay on the same spot of the photo.
  _reshape(fn) {
    const [pw, ph] = outputSize(this.e.geo, this.fullW, this.fullH), a = photoRect(this.e, pw, ph);
    fn();
    if (this.e.layers.length) remapLayers(this.e.layers, a, photoRect(this.e, pw, ph));
  },

  // ---------------------------------------------------------- common bits
  _refreshTool() { this.setTab(this.tab, { redraw: false }); },
  _addLayer(l, label) {
    const n = this.e.layers.length, j = ((n % 5) - 2) * 0.035;
    Object.assign(l, { id: uid(), x: l.x ?? 0.5 + j, y: l.y ?? 0.5 + j, r: l.r ?? 0, o: l.o ?? 1 });
    this.e.layers.push(l);
    this.selId = l.id;
    this.commit(label);
    this._refreshTool();
  },
  // Opacity, layer order, duplicate, flip, delete for the selected layer.
  _layerControls(l) {
    const box = el('div', 'layer-ctl');
    const row = el('div', 'opt-row');
    const act = (ic, label, fn, dis = false) => { const b = btn('opt', `${icon(ic)}<span>${label}</span>`, fn); b.disabled = dis; row.append(b); };
    const i = this.e.layers.indexOf(l), kind = KIND[l.type];
    if (l.type === 'text') act('brush', 'Edit text', () => this._editText(l));
    act('arrowU', 'Forward', () => { this.e.layers.splice(i, 1); this.e.layers.splice(i + 1, 0, l); this.commit(`Bring ${kind} forward`); this._refreshTool(); this.drawLayers(); }, i === this.e.layers.length - 1);
    act('arrowD', 'Back', () => { this.e.layers.splice(i, 1); this.e.layers.splice(i - 1, 0, l); this.commit(`Send ${kind} back`); this._refreshTool(); this.drawLayers(); }, i === 0);
    act('copy', 'Duplicate', () => { const c = { ...structuredClone(l), x: l.x + 0.04, y: l.y + 0.04 }; delete c.id; this._addLayer(c, `Duplicate ${kind}`); this.drawLayers(); });
    if (l.type === 'sticker' || l.type === 'image') act('mirror', 'Flip', () => { l.flip = !l.flip; this.commit(`Flip ${kind}`); this.drawLayers(); });
    act('trash', 'Delete', () => { this.e.layers.splice(i, 1); this.selId = null; this.commit(`Delete ${kind}`); this._refreshTool(); this.drawLayers(); });
    row.lastChild.classList.add('danger');
    box.append(row, this._lslider('Opacity', () => Math.round((l.o ?? 1) * 100), v => (l.o = v / 100), 5, 100, 100, `${kind[0].toUpperCase()}${kind.slice(1)} opacity`));
    return box;
  },
  // A slider for layer properties: only the layer canvas redraws while dragging.
  _lslider(label, get, set, min, max, dflt, histLabel = label) {
    const row = el('div', 'slider-row', '<label></label><input type="range"><output></output>');
    const [lab, input, out] = row.children;
    lab.textContent = label; Object.assign(input, { min, max, step: 1 }); input.value = get(); out.textContent = Math.round(get());
    input.setAttribute('aria-label', label);
    input.oninput = () => { set(+input.value); out.textContent = input.value; this.drawLayers(); };
    input.onchange = () => this.commit(`${histLabel} ${input.value}`);
    lab.setAttribute('role', 'button'); lab.onclick = () => { set(dflt); input.value = dflt; out.textContent = dflt; this.commit(`${histLabel} reset`); this.drawLayers(); };
    return row;
  },
  // Colour swatches + full picker + eyedropper (tap the photo). opts.tones: colours
  // suggested from the photo (shown first); opts.palette replaces the default swatches.
  _colorRow(get, set, label, after, { palette = SWATCHES, tones = null } = {}) {
    const row = el('div', 'swatches');
    const cur = (get() || '').toLowerCase(), known = [...palette, ...(tones || [])];
    const choose = c => { set(c); this.commit(`${label} colour`); after(); };
    const sw = (c, cls) => { const b = btn(cls + (cur === c ? ' on' : ''), '', () => choose(c), c); b.style.setProperty('--c', c); row.append(b); };
    if (tones?.length) { tones.forEach(c => sw(c, 'swatch tone')); row.append(el('i', 'sw-div')); }
    palette.forEach(c => sw(c, 'swatch'));
    const pick = el('label', 'swatch custom' + (cur && !known.includes(cur) ? ' on' : ''), '<input type="color" aria-label="Pick any colour">');
    const input = $('input', pick); input.value = /^#[0-9a-f]{6}$/i.test(cur) ? cur : '#ff7eb3';
    if (cur && !known.includes(cur)) pick.style.setProperty('--c', cur);
    input.onchange = () => choose(input.value.toLowerCase());
    row.append(pick);
    row.append(btn('swatch eyedrop', icon('eyedrop'), () => { this.pickFn = c => choose(c); this._placeLayers(); toast('Tap the photo to pick its colour', 2500); }, 'Pick a colour from the photo'));
    return row;
  },
  _pickColor(p) {
    const fn = this.pickFn; this.pickFn = null;
    const c = this.canvas, x = Math.floor((p.x / this.lc.width) * c.width), y = Math.floor((p.y / this.lc.height) * c.height);
    const d = this.ctx.getImageData(clamp(x, 0, c.width - 1), clamp(y, 0, c.height - 1), 1, 1).data;
    const hex = '#' + [d[0], d[1], d[2]].map(v => v.toString(16).padStart(2, '0')).join('');
    this._placeLayers();
    fn(hex);
  },
  _segRow(items, cur, fn, cls = 'seg-row') {
    const row = el('div', cls);
    for (const [id, label] of items) row.append(btn('seg' + (cur === id ? ' on' : ''), esc(label), () => fn(id)));
    return row;
  },
  _note(text) { return el('p', 'tool-note', esc(text)); },

  // ---------------------------------------------------------- frames
  _framesUI() {
    const F = frameById(this.e.frame.id), f = this.e.frame;
    this.tool.append(this._segRow(FRAME_CATS, this.frameCat, id => { this.frameCat = id; this._refreshTool(); }));
    const row = el('div', 'hscroll');
    const thumbs = this._frameThumbs();
    for (const fr of FRAMES.filter(x => x.cat === this.frameCat || x.id === 'none')) {
      const b = el('button', 'preset' + (F.id === fr.id ? ' on' : ''));
      if (fr.id === 'none') b.innerHTML = '<span class="none">∅</span>';
      else b.append(thumbs.get(fr.id) ? cloneC(thumbs.get(fr.id)) : makeCanvas(2, 2));
      b.insertAdjacentHTML('beforeend', `<span>${esc(fr.name)}</span>`);
      b.onclick = () => {
        if (this.e.frame.id === fr.id) return;
        this._reshape(() => { this.e.frame = { ...DEFAULT_EDITS.frame, size: this.e.frame.size, id: fr.id }; });
        this.commit(fr.id === 'none' ? 'Frame off' : `Frame ${fr.name}`); this.setTab('frames');
      };
      row.append(b);
    }
    this.tool.append(row);
    requestAnimationFrame(() => $('.preset.on', row)?.scrollIntoView({ inline: 'center', block: 'nearest' }));
    if (F.id === 'none') { this.tool.append(this._note(`${FRAMES.length - 1} frames. Each one is part of the exported photo and can be changed or removed any time.`)); return; }
    const text = F.id === 'date', lines = F.line !== false;
    const defs = [['size', text ? 'Text size' : 'Border', text ? 40 : 0, 200]];
    if (!text && !F.film) defs.push(['radius', 'Corners', 0, 100], ['shadow', 'Shadow', 0, 100]);
    if (lines) defs.push(['stroke', 'Outline', 0, 100]);
    const val = k => (k === 'stroke' ? frameStroke(F, f) : f[k] ?? F[k] ?? (k === 'size' ? 100 : 0));
    const dflt = k => (k === 'size' ? 100 : F[k] ?? 0);
    this._sliders('frame', defs, val, (k, v) => (k === 'size' ? this._reshape(() => { f.size = v; }) : (f[k] = v)), dflt, 'Frame ');
    if (lines) {
      const on = frameHairline(F, f), opts = el('div', 'opt-row');
      opts.append(btn('opt' + (on ? ' on' : ''), 'Inner hairline', () => { f.hairline = !on; this.commit(`Hairline ${on ? 'off' : 'on'}`); this.setTab('frames', { redraw: false }); this.draw(); }));
      this.tool.append(opts);
    }
    this.tones ||= this.small ? photoTones(this.small) : [];
    if (F.color) {
      this.tool.append(el('p', 'row-label', text ? 'Date colour' : 'Border colour · first ones match your photo'),
        this._colorRow(() => f.color || F.ink || F.bg, c => (f.color = c), 'Frame', () => this.setTab('frames'), text ? { palette: DATE_INKS } : { palette: FRAME_SWATCHES, tones: this.tones }));
    }
    if (lines && frameStroke(F, f) > 0) {
      const light = lumOf(f.color || F.bg || '#f4f1ea') > 0.5;
      this.tool.append(el('p', 'row-label', 'Outline colour'),
        this._colorRow(() => f.strokeColor || (light ? '#3a3835' : '#ebe6da'), c => (f.strokeColor = c), 'Outline', () => this.setTab('frames'), { palette: FRAME_SWATCHES, tones: this.tones }));
    }
  },
  // Picker thumbnails: your edited photo through the same pipeline as the export
  // (look → effects → frame at the chosen Instagram size → stickers & text), just smaller.
  _frameThumbs() {
    const e = this.e, key = JSON.stringify({ ...e, frame: e.frame.size });
    if (this.frameThumbs && this.frameThumbKey === key) return this.frameThumbs;
    for (const c of this.frameThumbs?.values() || []) freeCanvas(c);
    const m = new Map(), T = 192, seed = seedFor(this.rec.id);
    const [iw, ih] = outputSize(e.geo, this.W, this.H), s = Math.min(1, 320 / Math.max(iw, ih));
    const w = Math.max(1, Math.round(iw * s)), h = Math.max(1, Math.round(ih * s));
    let flat = null;
    try {
      const r = this.mode2d ? this._draw2d(e, w, h, e.geo.crop) : this.renderer.render(e, w, h, { crop: e.geo.crop, seed });
      flat = makeCanvas(w, h); flat.getContext('2d').drawImage(r, 0, 0, w, h);
      if (r !== this.renderer?.canvas) freeCanvas(r);
    } catch { flat = null; }
    if (!flat) { flat = makeCanvas(this.small.width, this.small.height); flat.getContext('2d').drawImage(this.small, 0, 0); }
    const fx = applyFx(flat, e.fx, seed), dims = outputSize(e.geo, this.fullW, this.fullH), ig = sizeDims(e.size);
    const out = ig ? (q => [Math.round(ig[0] * q), Math.round(ig[1] * q)])(320 / Math.max(...ig)) : null;
    const [pw, ph] = outputSize(e.geo, this.fullW, this.fullH);
    for (const f of FRAMES) {
      if (f.id === 'none') continue;
      const e2 = { ...e, frame: f.id === e.frame.id ? e.frame : { ...DEFAULT_EDITS.frame, size: e.frame.size, id: f.id } };
      try {
        const c = composeBase(fx, e2, this.rec, dims, { out, seed });
        if (e.layers.length) {
          const ls = structuredClone(e.layers); remapLayers(ls, photoRect(e, pw, ph), photoRect(e2, pw, ph));
          drawLayers(c.getContext('2d'), c.width, c.height, ls);
        }
        const t = makeCanvas(T, T), g = t.getContext('2d'), k = Math.min(T / c.width, T / c.height);
        g.imageSmoothingQuality = 'high';
        g.drawImage(c, Math.round((T - c.width * k) / 2), Math.round((T - c.height * k) / 2), Math.round(c.width * k), Math.round(c.height * k));
        if (c !== fx) freeCanvas(c);
        m.set(f.id, t);
      } catch { /* leave blank */ }
    }
    if (fx !== flat) freeCanvas(fx);
    freeCanvas(flat);
    this.frameThumbKey = key;
    return (this.frameThumbs = m);
  },

  // ---------------------------------------------------------- stickers
  _stickersUI() {
    const l = this._sel();
    this.tool.append(this._segRow([['stickers', 'Stickers'], ['cutout', 'Cut out'], ['draw', 'Draw']], this.stkSeg, id => { this.stkSeg = id; if (id !== 'draw' && this._sel()?.type === 'draw') this.selId = null; this._refreshTool(); this.drawLayers(); }));
    if (this.stkSeg === 'draw') return this._drawUI();
    if (l && l.type !== 'text') this.tool.append(this._layerControls(l));
    if (this.stkSeg === 'cutout') return this._cutoutUI();
    this.tool.append(this._segRow(STICKER_CATS.map(([id, name]) => [id, name]), this.stkCat, id => { this.stkCat = id; this._refreshTool(); }, 'seg-row chips'));
    const grid = el('div', 'stk-grid');
    const [, , set] = STICKER_CATS.find(c => c[0] === this.stkCat);
    for (const key of Object.keys(set)) {
      const b = btn('stk', `<img alt="" src="${stickerUrl(key)}">`, () => {
        const wide = stickerAspect(key) < 0.6;
        this._addLayer({ type: 'sticker', key, s: wide ? 0.42 : 0.26 }, 'Add sticker');
        this.drawLayers();
      }, `Add ${key} sticker`);
      grid.append(b);
    }
    this.tool.append(grid);
  },

  // ---------------------------------------------------------- cut-out stickers
  async _cutoutUI() {
    const row = el('div', 'opt-row');
    row.append(btn('opt', `${icon('person')}<span>From this photo</span>`, () => this._cutoutFlow(this.src)));
    row.append(btn('opt', `${icon('plus')}<span>Choose a photo…</span>`, () => {
      const inp = el('input'); inp.type = 'file'; inp.accept = 'image/*';
      inp.onchange = async () => { const f = inp.files?.[0]; if (!f) return; try { this._cutoutFlow(await decodeBitmap(f, 4e6), true); } catch { toast('Couldn’t open that photo'); } };
      inp.click();
    }));
    this.tool.append(row, this._note('Tap the thing you want and it’s cut out on your phone (no internet), then becomes a sticker you can reuse.'));
    const mine = await kvGet('cutouts', []);
    if (this.tab !== 'stickers' || this.stkSeg !== 'cutout') return;
    if (!mine.length) return;
    const grid = el('div', 'stk-grid');
    for (const c of mine) {
      const b = el('button', 'stk mine');
      const cv = makeCanvas(96, 96); b.append(cv);
      const paint = () => { const img = assetImage(c.id); if (!img) return false; const g = cv.getContext('2d'), k = Math.min(96 / img.width, 96 / img.height); g.clearRect(0, 0, 96, 96); g.drawImage(img, (96 - img.width * k) / 2, (96 - img.height * k) / 2, img.width * k, img.height * k); return true; };
      if (!paint()) { const t = setInterval(() => { if (paint() || !b.isConnected) clearInterval(t); }, 150); }
      b.onclick = () => { this._addLayer({ type: 'image', asset: c.id, ar: c.ar, s: 0.42 }, 'Add cut-out'); this.drawLayers(); };
      let hold = 0;
      b.addEventListener('pointerdown', () => { hold = setTimeout(async () => {
        if (!(await confirmSheet('Delete this cut-out?', 'It’s removed from your stickers. Photos already using it keep it until you remove it there.'))) return;
        await kvSet('cutouts', (await kvGet('cutouts', [])).filter(x => x.id !== c.id));
        this._refreshTool();
      }, 650); });
      for (const t of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(t, () => clearTimeout(hold));
      grid.append(b);
    }
    this.tool.append(grid, this._note('Long-press a cut-out to delete it.'));
  },
  _cutoutFlow(src, owned = false) {
    const [w0, h0] = dimsOf(src);
    let result = null, outline = true, busy = false, point = { x: 0.5, y: 0.52 };
    openSheet((s, close) => {
      s.innerHTML = `<h2>Cut out a sticker</h2><p data-msg>Finding the subject…</p><div class="cut-stage"><canvas data-photo></canvas><canvas data-cut></canvas><i class="cut-dot"></i></div>
        <div class="opt-row"><button class="opt on" data-outline>White outline</button></div>
        <div class="btns"><button class="btn primary" data-ok disabled>Add sticker</button><button class="btn" data-x>Cancel</button></div>`;
      const pc = $('[data-photo]', s), cc = $('[data-cut]', s), msg = $('[data-msg]', s), ok = $('[data-ok]', s), dot = $('.cut-dot', s);
      const k = Math.min(1, 640 / Math.max(w0, h0));
      pc.width = cc.width = Math.round(w0 * k); pc.height = cc.height = Math.round(h0 * k);
      pc.getContext('2d').drawImage(src, 0, 0, pc.width, pc.height);
      const show = () => {
        const g = cc.getContext('2d'); g.clearRect(0, 0, cc.width, cc.height);
        cc.classList.toggle('on', !!result);
        if (!result) return;
        const c = result.canvas, f = Math.min(cc.width / c.width, cc.height / c.height) * 0.9;
        g.drawImage(c, (cc.width - c.width * f) / 2, (cc.height - c.height * f) / 2, c.width * f, c.height * f);
      };
      const run = async () => {
        if (busy) return; busy = true; ok.disabled = true;
        Object.assign(dot.style, { left: `${point.x * 100}%`, top: `${point.y * 100}%` }); dot.hidden = false;
        msg.textContent = 'Cutting out… (on your phone)';
        try {
          const m = await cutoutAt(src, point.x, point.y);
          if (!m || m.coverage < 0.004) throw new Error('nothing');
          result?.canvas && freeCanvas(result.canvas);
          result = { mask: m, canvas: buildCutout(src, m, outline) };
          if (!result.canvas) throw new Error('nothing');
          msg.textContent = 'Looks good? Tap Add sticker. Not quite? Tap the picture to pick something else.';
          ok.disabled = false;
        } catch (e) {
          result = null;
          msg.textContent = /timed out|failed|load/i.test(e?.message || '') ? 'The cut-out tool couldn’t start on this phone.' : 'Nothing found there — tap right on the thing you want.';
        }
        busy = false; dot.hidden = true; show();
      };
      const stage = $('.cut-stage', s);
      stage.onclick = ev => {
        if (result) { result = null; show(); msg.textContent = 'Tap the thing you want to cut out.'; return; }
        const r = pc.getBoundingClientRect();
        point = { x: clamp((ev.clientX - r.left) / r.width, 0, 1), y: clamp((ev.clientY - r.top) / r.height, 0, 1) };
        run();
      };
      $('[data-outline]', s).onclick = ev => { outline = !outline; ev.currentTarget.classList.toggle('on', outline); if (result) { freeCanvas(result.canvas); result.canvas = buildCutout(src, result.mask, outline); show(); } };
      $('[data-x]', s).onclick = () => close(null);
      ok.onclick = () => close(result);
      run();
    }).then(async res => {
      if (owned) src.close?.();
      if (!res?.canvas) return;
      const id = uid(), c = res.canvas, ar = c.height / c.width;
      const blob = await canvasToBlob(c, 'image/png');
      freeCanvas(c);
      await kvSet('cut:' + id, await pack(blob));
      await kvSet('cutouts', [{ id, ar, at: Date.now() }, ...(await kvGet('cutouts', []))]);
      rememberAsset(id, await createImageBitmap(blob));
      this.stkSeg = 'stickers';
      this._addLayer({ type: 'image', asset: id, ar, s: 0.45 }, 'Add cut-out');
      this.drawLayers();
      toast('Cut-out added — it’s saved in Stickers › Cut out', 2400);
    });
  },

  // ---------------------------------------------------------- drawing
  _drawUI() {
    const b = this.brush;
    this.tool.append(this._segRow(BRUSHES, b.b, id => { b.b = id; this._refreshTool(); }, 'seg-row chips'));
    if (b.b !== 'erase') this.tool.append(this._colorRow(() => b.c, c => (b.c = c), 'Brush', () => this._refreshTool()));
    const sl = this._lslider('Size', () => b.w, v => (b.w = v), 2, 60, 12);
    sl.querySelector('input').onchange = null; sl.querySelector('label').onclick = () => { b.w = 12; this._refreshTool(); };
    this.tool.append(sl);
    const l = this._sel();
    const row = el('div', 'opt-row');
    row.append(btn('opt', `${icon('plus')}<span>New drawing</span>`, () => { this.selId = null; this._refreshTool(); this.drawLayers(); }));
    if (l?.type === 'draw') row.append(btn('opt danger', `${icon('trash')}<span>Delete drawing</span>`, () => { this.e.layers.splice(this.e.layers.indexOf(l), 1); this.selId = null; this.commit('Delete drawing'); this._refreshTool(); this.drawLayers(); }));
    row.append(btn('opt on', `${icon('check')}<span>Done</span>`, () => { this.stkSeg = 'stickers'; this._refreshTool(); this.drawLayers(); }));
    this.tool.append(row, this._note(b.b === 'erase' ? 'Rub out parts of the selected drawing.' : 'Draw on the photo with one finger. Undo takes back the last line. Each drawing can be moved and resized later.'));
  },
  _strokeStart(p) {
    const W = this.lc.width, H = this.lc.height, b = this.brush;
    let l = this._sel();
    if (l?.type !== 'draw') {
      if (b.b === 'erase') { l = [...this.e.layers].reverse().find(x => x.type === 'draw'); if (!l) { toast('Nothing drawn to erase yet'); return; } }
      else { l = { type: 'draw', strokes: [], x: 0.5, y: 0.5, s: 1, r: 0, o: 1, id: uid() }; this.e.layers.push(l); }
      this.selId = l.id;
    }
    const st = { b: b.b, c: b.c, w: +(b.w / 1000 / l.s).toFixed(5), p: [] };
    l.strokes.push(st);
    this.stroke = { l, st, last: null };
    this._strokeMove(p, true);
  },
  _strokeMove(p, first = false) {
    const S = this.stroke; if (!S) return;
    if (!first && S.last && Math.hypot(p.x - S.last.x, p.y - S.last.y) < 2 * dpr()) return;
    S.last = p;
    const W = this.lc.width, H = this.lc.height, l = S.l;
    const dx = p.x - l.x * W, dy = p.y - l.y * H, c = Math.cos(-l.r), s = Math.sin(-l.r);
    S.st.p.push(+((dx * c - dy * s) / (W * l.s)).toFixed(4), +((dx * s + dy * c) / (W * l.s)).toFixed(4));
    this.drawLayers();
  },
  _strokeEnd() {
    const S = this.stroke; this.stroke = null;
    if (!S) return;
    this.commit(S.st.b === 'erase' ? 'Erase' : 'Draw');
    this._refreshTool();
  },

  // ---------------------------------------------------------- text
  _textUI() {
    const l = this._sel()?.type === 'text' ? this._sel() : null;
    const add = btn('btn primary add-text', `${icon('plus')}<span>Add text</span>`, async () => {
      const text = await this._askText('');
      if (!text) return;
      await loadFont('archivoblack');
      this._addLayer({ type: 'text', text, font: 'archivoblack', color: '#ffffff', align: 'center', outline: false, shadow: true, pill: false, curve: 0, s: 0.085 }, 'Add text');
      this.drawLayers();
    });
    if (!l) {
      this.tool.append(add, this._note(`${FONTS.length} fonts, colours, outline, shadow, background and curve. Tap text on the photo to select it, tap again to edit; pinch to resize and twist to rotate.`));
      return;
    }
    const fonts = el('div', 'hscroll font-row');
    for (const f of FONTS) {
      const b = btn('font-chip' + (l.font === f.id ? ' on' : ''), `<b>Aa</b><span>${esc(f.name)}</span>`, async () => { await loadFont(f.id); l.font = f.id; this.commit(`Font ${f.name}`); this._refreshTool(); this.drawLayers(); });
      loadFont(f.id).then(() => { $('b', b).style.font = fontCss(f.id, 22); });
      fonts.append(b);
    }
    const styles = el('div', 'opt-row');
    const tog = (key, label) => styles.append(btn('opt' + (l[key] ? ' on' : ''), esc(label), () => { l[key] = !l[key]; this.commit(`${label} ${l[key] ? 'on' : 'off'}`); this._refreshTool(); this.drawLayers(); }));
    tog('outline', 'Outline'); tog('shadow', 'Shadow'); tog('pill', 'Background');
    const al = { left: 'Left', center: 'Centre', right: 'Right' }, next = { left: 'center', center: 'right', right: 'left' };
    styles.append(btn('opt', `Align: ${al[l.align || 'center']}`, () => { l.align = next[l.align || 'center']; this.commit(`Align ${al[l.align]}`); this._refreshTool(); this.drawLayers(); }));
    this.tool.append(fonts, this._colorRow(() => l.color, c => (l.color = c), 'Text', () => { this._refreshTool(); this.drawLayers(); }), styles,
      this._lslider('Curve', () => l.curve || 0, v => (l.curve = v), -100, 100, 0, 'Text curve'),
      this._layerControls(l), add);
    add.classList.remove('primary'); add.classList.add('small');
    requestAnimationFrame(() => $('.font-chip.on', fonts)?.scrollIntoView({ inline: 'center', block: 'nearest' }));
  },
  async _editText(l) {
    const text = await this._askText(l.text);
    if (text == null) return;
    if (!text) { this.e.layers.splice(this.e.layers.indexOf(l), 1); this.selId = null; this.commit('Delete text'); }
    else if (text !== l.text) { l.text = text; this.commit('Edit text'); }
    if (this.tab !== 'text') this.setTab('text', { redraw: false }); else this._refreshTool();
    this.drawLayers();
  },
  _askText(value) {
    return openSheet((s, close) => {
      s.innerHTML = `<h2>${value ? 'Edit text' : 'Add text'}</h2><textarea class="text-in big" rows="3" maxlength="300" placeholder="Type something"></textarea><div class="btns"><button class="btn primary" data-ok>Done</button><button class="btn" data-x>Cancel</button></div>`;
      const ta = $('textarea', s); ta.value = value;
      $('[data-ok]', s).onclick = () => close(ta.value.replace(/\s+$/, ''));
      $('[data-x]', s).onclick = () => close(null);
      setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 60);
    }).then(v => (v === undefined ? null : v));
  },

  // ---------------------------------------------------------- effects
  _fxUI() {
    const defs = [...FX.map(([k, n]) => [`fx.${k}`, n, 0, 100]), ['bokeh', 'Blur background', 0, 100], ['vignette', 'Vignette', -100, 100], ['grain', 'Grain', 0, 100], ['fade', 'Fade', 0, 100],
      ['streak.a', 'Streaks', 0, 100], ['gmap.a', 'Gradient map', 0, 100], ['halation', 'Halation', 0, 100], ['dither', 'Dither', 0, 100]];
    this._sliders('effects', defs);
    const key = defs.some(d => d[0] === this.sel.effects) ? this.sel.effects : defs[0][0];
    if (key === 'fx.duo') {
      const row = el('div', 'opt-row duo-row');
      DUO_PAIRS.forEach(([a, b], i) => { const x = btn('duo' + ((this.e.fx.duoPair || 0) === i ? ' on' : ''), '', () => { this.e.fx.duoPair = i; if (!this.e.fx.duo) this.e.fx.duo = 100; this.commit('Duotone colours'); this.setTab('effects'); }, `Duotone ${i + 1}`); x.style.background = `linear-gradient(90deg, ${a}, ${b})`; row.append(x); });
      this.tool.append(row);
    }
    if (key === 'streak.a') this._streakUI();
    if (key === 'gmap.a') this._gmapUI();
    if (key === 'fx.motion') this.tool.append(this._segRow(MOTION_DIRS.map(([n, a]) => [a, n]), this.e.fx.motionDir || 0, a => { this.e.fx.motionDir = a; if (!this.e.fx.motion) this.e.fx.motion = 40; this.commit('Motion direction'); this.setTab('effects'); }, 'seg-row chips'));
    if (key === 'bokeh') {
      const note = this._note('');
      this.tool.append(note);
      this._ensureSeg().then(state => {
        if (!note.isConnected) return;
        note.textContent = state === 'ready' ? 'Blurs what’s behind the person — found on your phone.' : state === 'busy' ? 'Finding the person… (on your phone)' : 'Background blur works on photos of people.';
      });
    }
  },

  // Tap the thing that moves (or any object): found by the cut-out AI on this phone.
  // Resolves to a small mask kept with the edit, or null.
  _tapSubject(title = 'Tap the thing that moves', okText = 'Use this') {
    const src = this.src, [w0, h0] = dimsOf(src);
    return openSheet((s, close) => {
      s.innerHTML = `<h2>${esc(title)}</h2><p data-msg>Tap right on it in the picture.</p><div class="cut-stage tap"><canvas data-photo></canvas><canvas data-cut></canvas><i class="cut-dot" hidden></i></div>
        <div class="btns"><button class="btn primary" data-ok disabled>${esc(okText)}</button><button class="btn" data-x>Cancel</button></div>`;
      const pc = $('[data-photo]', s), cc = $('[data-cut]', s), msg = $('[data-msg]', s), ok = $('[data-ok]', s), dot = $('.cut-dot', s), k = Math.min(1, 640 / Math.max(w0, h0));
      let grid = null, busy = false;
      pc.width = cc.width = Math.round(w0 * k); pc.height = cc.height = Math.round(h0 * k);
      pc.getContext('2d').drawImage(src, 0, 0, pc.width, pc.height);
      $('.cut-stage', s).onclick = async ev => {
        if (busy) return;
        const r = pc.getBoundingClientRect(), x = clamp((ev.clientX - r.left) / r.width, 0, 1), y = clamp((ev.clientY - r.top) / r.height, 0, 1);
        busy = true; ok.disabled = true; grid = null; cc.classList.remove('on');
        Object.assign(dot.style, { left: `${x * 100}%`, top: `${y * 100}%` }); dot.hidden = false; msg.textContent = 'Finding its shape… (on your phone)';
        try {
          const m = await cutoutAt(src, x, y);
          if (!m || m.coverage < 0.002) throw new Error('nothing');
          if (m.coverage > 0.7) throw new Error('all');
          grid = packCutout(m, w0, h0);
          // show what was found in yellow
          const g = cc.getContext('2d'), t = makeCanvas(grid.w, grid.h), tg = t.getContext('2d'), id = tg.createImageData(grid.w, grid.h);
          unpackGrid(grid).forEach((v, i) => id.data.set([255, 207, 51, v * 0.62], i * 4)); tg.putImageData(id, 0, 0);
          g.clearRect(0, 0, cc.width, cc.height); g.imageSmoothingQuality = 'high'; g.drawImage(t, 0, 0, cc.width, cc.height); freeCanvas(t);
          cc.classList.add('on'); ok.disabled = false;
          msg.textContent = 'Yellow is what will move. Not right? Tap another spot.';
        } catch (e) { grid = null; msg.textContent = /timed out|failed|load/i.test(e?.message || '') ? 'The cut-out tool couldn’t start on this phone.' : 'No clear object there — tap right on the thing itself.'; }
        busy = false; dot.hidden = true;
      };
      $('[data-x]', s).onclick = () => close(null);
      ok.onclick = () => close(grid);
    }).then(g => g || null);
  },
  _gridMask(kind, grid, adj = {}) { return { id: uid(), type: 'ai', invert: false, ai: { kind, ...grid }, adj: { ...Object.fromEntries(MASK_ADJ.map(k => [k, 0])), ...adj } }; },
  // Streaks from the Effects tab: tap the object, keep the streaks off the trees.
  async _pickStreak() {
    const free = 4 - this.e.masks.filter(m => m.id !== this.e.streak.mask).length;
    if (free < 1) { toast('All 4 mask places are in use — delete one in Adjust › Masks first', 3200); return; }
    const grid = await this._tapSubject();
    if (!grid || !this.small) return;
    const W = this.small.width, H = this.small.height, way = streakAngle(this.small, W, H, grid);
    this.e.masks = this.e.masks.filter(m => m.id !== this.e.streak.mask);
    const m = this._gridMask('tap', grid), trees = free > 1 && !this.e.masks.some(x => x.ai?.kind === 'trees') ? selectTrees(this.small, W, H, grid) : null;
    this.e.masks.push(m);
    if (trees) this.e.masks.push(this._gridMask('trees', trees));
    this.e.streak = { ...this.e.streak, a: this.e.streak.a || 100, ang: way.ang, mask: m.id, minus: this.e.masks.filter(x => x.ai?.kind === 'trees').map(x => x.id) };
    this.maskIdx = this.e.masks.length - 1;
    this.commit('Motion streaks'); this.setTab('effects');
  },
  _streakUI() {
    const s = this.e.streak, on = this.e.masks.some(m => m.id === s.mask), row = el('div', 'opt-row');
    row.append(btn('opt' + (on ? '' : ' on'), `${icon('hand')}<span>${on ? 'Tap another object' : 'Tap the thing that moves'}</span>`, () => this._pickStreak()));
    if (on) row.append(btn('opt', `${icon('mirror')}<span>Other way</span>`, () => { s.ang = s.ang > 0 ? s.ang - 180 : s.ang + 180; this.commit('Streaks: other way'); this.setTab('effects'); }));
    this.tool.append(row);
    if (!on) { this.tool.append(this._note('A car, a gondola, a skier: tap it, and Lens pulls it into long streaks. Trees stay clean.')); return; }
    const others = this.e.masks.filter(m => m.id !== s.mask && (m.type === 'ai' || m.type === 'brush'));
    if (others.length) {
      const r = el('div', 'opt-row'); r.append(el('span', 'opt-label', 'Keep off'));
      for (const m of others) r.append(btn('opt' + (s.minus.includes(m.id) ? ' on' : ''), esc(maskName(m)), () => { s.minus = s.minus.includes(m.id) ? s.minus.filter(x => x !== m.id) : [...s.minus, m.id]; this.commit('Streaks: keep off'); this.setTab('effects'); }));
      this.tool.append(r);
    }
    for (const [k, label, lo, hi] of [['len', 'Length', 0, 100], ['ang', 'Direction', -180, 180], ['vary', 'Uneven', 0, 100], ['ends', 'Bright ends', 0, 100]])
      this.tool.append(this._slider(label, () => s[k], v => (s[k] = v), lo, hi, 1, null, () => (k === 'ang' ? 0 : DEFAULT_EDITS.streak[k]), 'Streaks '));
  },
  _gmapUI() {
    const g = this.e.gmap, i = this.sel.gmap ?? 0, names = ['Shadows', 'Midtones', 'Highlights'], row = el('div', 'opt-row');
    names.forEach((n, j) => row.append(btn('opt' + (i === j ? ' on' : ''), `<i class="gm-dot" style="background:${g.c[j]}"></i><span>${n}</span>`, () => { this.sel.gmap = j; this.setTab('effects'); })));
    this.tool.append(row, this._colorRow(() => g.c[i], c => { g.c = g.c.map((x, j) => (j === i ? c : x)); if (!g.a) g.a = 65; }, names[i], () => this.setTab('effects'), { palette: GMAP_INKS[i] }));
  },

  // ---------------------------------------------------------- size
  _sizeUI() {
    const sz = this.e.size;
    const row = el('div', 'opt-row');
    for (const s of SIZES) row.append(btn('opt' + (sz.id === s.id ? ' on' : ''), `<span class="ar ar-${s.id}"></span><span>${esc(s.name)}</span>`, () => {
      if (sz.id === s.id) return;
      this._reshape(() => { Object.assign(sz, { id: s.id, px: 0.5, py: 0.5 }); });
      this.commit(`Size ${s.name}`); this.setTab('size');
    }));
    this.tool.append(row);
    if (sz.id === 'orig') { this.tool.append(this._note('Pick an Instagram shape. Fill crops to the shape (drag the photo to choose what shows); Fit keeps the whole photo on a blurred or coloured background.')); return; }
    if (sz.id === 'carousel') {
      this.tool.append(this._segRow([2, 3, 4, 5].map(n => [n, `${n} slides`]), sz.n, n => { this._reshape(() => { sz.n = n; }); this.commit(`Carousel ${n} slides`); this.setTab('size'); }));
      this.tool.append(this._segRow([['4:5', 'Portrait 4:5'], ['1:1', 'Square 1:1']], sz.ar, a => { this._reshape(() => { sz.ar = a; }); this.commit(`Carousel ${a}`); this.setTab('size'); }));
    }
    this.tool.append(this._segRow([['fill', 'Fill · crop'], ['fit', 'Fit · whole photo']], sz.fit, f => { this._reshape(() => { sz.fit = f; }); this.commit(f === 'fit' ? 'Fit whole photo' : 'Fill'); this.setTab('size'); }));
    if (sz.fit === 'fit') {
      this.tool.append(this._segRow([['blur', 'Blurred background'], ['color', 'Colour background']], sz.bg, b => { sz.bg = b; this.commit(b === 'blur' ? 'Blurred background' : 'Colour background'); this.setTab('size'); }));
      if (sz.bg === 'color') this.tool.append(this._colorRow(() => sz.color, c => (sz.color = c), 'Background', () => this.setTab('size')));
    }
    if (sz.id === 'story') this.tool.append(this._segRow([['story', 'Story guides'], ['reel', 'Reel guides'], ['off', 'Guides off']], this.safe, v => { this.safe = v; store.set('safeZones', v); this._refreshTool(); this.drawLayers(); }, 'seg-row chips'));
    this.tool.append(this._note(sz.id === 'carousel' ? 'One wide picture, cut into seamless slides when you export. Stickers can sit across the joins.'
      : sz.fit === 'fill' ? 'Drag the photo to choose what shows. Exports at exactly ' + sizeDims(sz).join('×') + '.'
      : 'Nothing is cropped. Exports at exactly ' + sizeDims(sz).join('×') + '.'));
  },
  _wide() { const [w, h] = outputSize(this.e.geo, this.fullW, this.fullH); return w / h > 1.6; },

  // ---------------------------------------------------------- revert
  // One tap: every edit, frame, sticker, text and effect gone; "Undo revert" for 5 s.
  async revertAll() {
    if (isNeutral(this.e)) { toast('This is already the original photo'); return; }
    const before = JSON.stringify(this.e), smart = this.smart ? structuredClone(this.smart) : null, tab = this.tab;
    this.e = normalizeEdits(null);
    this.smart = this.smart ? { ...this.smart, applied: false } : null;
    this.maskIdx = -1; this.selId = null; this.stkSeg = 'stickers'; this.pickFn = null;
    await this.renderer.setLut(null).catch(() => {});
    this.commit('Revert to original');
    this.setTab(tab === 'crop' || tab === 'masks' ? 'presets' : tab);
    snack('Back to the original photo', 'Undo revert', async () => {
      this.e = JSON.parse(before); this.smart = smart;
      this.maskIdx = this.e.masks.length ? 0 : -1;
      await this.renderer.setLut(this.e.preset).catch(() => {});
      this.commit('Undo revert');
      this.setTab(this.tab);
    });
  },
};

function cloneC(src) { const c = makeCanvas(src.width, src.height); c.getContext('2d').drawImage(src, 0, 0); return c; }

// Mask (from the segmenter) + photo → trimmed transparent sticker, optional white outline.
function buildCutout(src, m, outline) {
  const { w, h, data } = m;
  const c = makeCanvas(w, h), g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high'; g.drawImage(src, 0, 0, w, h);
  const img = g.getImageData(0, 0, w, h), p = img.data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const a = data[y * w + x];
    p[(y * w + x) * 4 + 3] = a;
    if (a > 40) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) { freeCanvas(c); return null; }
  g.putImageData(img, 0, 0);
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1, ow = outline ? Math.max(3, Math.round(Math.max(bw, bh) * 0.03)) : 1;
  const out = makeCanvas(bw + ow * 2 + 2, bh + ow * 2 + 2), og = out.getContext('2d');
  if (outline) {
    const sil = makeCanvas(out.width, out.height), sg = sil.getContext('2d');
    sg.drawImage(c, x0, y0, bw, bh, ow + 1, ow + 1, bw, bh);
    sg.globalCompositeOperation = 'source-in'; sg.fillStyle = '#fff'; sg.fillRect(0, 0, sil.width, sil.height);
    for (let i = 0; i < 24; i++) { const a = (i / 24) * Math.PI * 2; og.drawImage(sil, Math.cos(a) * ow, Math.sin(a) * ow); }
    og.drawImage(sil, 0, 0);
    freeCanvas(sil);
  }
  og.drawImage(c, x0, y0, bw, bh, ow + 1, ow + 1, bw, bh);
  freeCanvas(c);
  return out;
}
