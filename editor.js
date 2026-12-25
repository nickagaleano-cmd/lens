// Non-destructive editor. The full-resolution original is the GPU texture
// (mipmapped), the preview is rendered at screen resolution, and the stored
// result is only the settings object — re-editable forever.
import { $, $$, clamp, icon, toast, uid, makeCanvas, freeCanvas, confirmSheet, askText, openSheet, canvasToBlob, onTaps, esc, dimsOf, hideSnack } from './util.js';
import { Renderer, withShared, outputSize, geoInfo, geoAffine, normalizeEdits, isNeutral, LOOK_KEYS, HSL_COLORS, MASK_ADJ, DEFAULT_EDITS } from './gl.js';
import { applyFx, composeBase, isCreativeNeutral, preloadLayers } from './creative.js';
import { creativeMethods } from './creative-ui.js';
import { PRESETS, LIGHT, COLOR, SPLIT, GRADE_WHEELS, DETAIL, SECTION_KEYS, PORTRAIT, loadCustomPresets, saveCustomPreset, deleteCustomPreset, applyLook, presetName } from './presets.js';
import { analyzeStill, segmentPerson, analyzeStyle } from './vision.js';
import { STYLES, styleName, suggestStyle, measure, recipe, applyStyle, enhancedIn, setStrength, removeStyle } from './styles.js';
import { seedFor, loadMask, makeDerived } from './render.js';
import { CurveEditor } from './curves.js';
import { MaskOverlay, newMask } from './masks.js';
import { putMask, kvGet, kvSet, addPhoto, savePhoto, getOriginal, getMask, pack } from './db.js';
import { selectSubject, selectSky, selectCanopy, selectPeak, selectFacade, selectLights, selectTrees, streakAngle, GRID_NAME } from './aimask.js';
import { autoLook } from './enhance.js';
import { dlog, dset } from './diag.js';
import { FULL as FULL_CROP, geoKeyOf, sameCrop, isFull, smartValid, pickFrame } from './frames.js';

const FULL = Object.freeze({ x: 0, y: 0, w: 1, h: 1 });
// Stand-in when WebGL can't be created at all: the editor keeps working on the Canvas 2D preview.
const NO_GPU = { W: 1, H: 1, maxTex: 4096, canvas: makeCanvas(1, 1), gl: { isContextLost: () => false }, setImage() {}, setSeg() {}, async setLut() {}, releaseImage() {}, render() { return this.canvas; } };
const meanRGB = d => { let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2]; return Math.round(s / (d.length * 0.75)); };
const RATIOS = [['free', 'Free', null], ['orig', 'Original', 'orig'], ['1:1', '1:1', 1], ['4:5', '4:5', 4 / 5], ['3:4', '3:4', 3 / 4], ['9:16', '9:16', 9 / 16], ['16:9', '16:9', 16 / 9]];
// Bottom tabs (one-thumb), and the tools inside Adjust.
const TABS = [['adjust', 'Adjust', 'sliders'], ['presets', 'Filters', 'filters'], ['frames', 'Frames', 'frameIc'], ['stickers', 'Stickers', 'sticker'], ['text', 'Text', 'textT'], ['effects', 'Effects', 'sparkle'], ['size', 'Size', 'aspect']];
const ADJ = [['light', 'Light'], ['color', 'Color'], ['grade', 'Grading'], ['masks', 'Masks'], ['detail', 'Detail'], ['portrait', 'Portrait'], ['crop', 'Crop']];
const SECTION_NAME = Object.fromEntries([...TABS, ...ADJ].map(([id, n]) => [id, n]));
const topOf = t => (ADJ.some(a => a[0] === t) ? 'adjust' : t);
const ADJ_LABEL = { exposure: 'Exposure', contrast: 'Contrast', saturation: 'Saturation', warmth: 'Warmth', clarity: 'Clarity', tint: 'Tint', highlights: 'Highlights', shadows: 'Shadows', dehaze: 'Dehaze', texture: 'Texture', glow: 'Glow' };
// a photo remembers its reference pack by id; the styles go by what kind of place it is
const packKind = id => import('./refs.js').then(async R => { await R.loadRefs(); return R.packById(id)?.kind || null; }).catch(() => null);
const getP = (o, k) => k.split('.').reduce((a, p) => a?.[p], o);
const setP = (o, k, v) => { const ps = k.split('.'), last = ps.pop(); ps.reduce((a, p) => a[p], o)[last] = v; };

export class Editor {
  constructor({ onDone, onCancel }) {
    this.onDone = onDone; this.onCancel = onCancel;
    this.root = $('#editor');
    this.canvas = $('#ed-canvas');
    this.ctx = this.canvas.getContext('2d');
    this.tool = $('#ed-tool');
    this.cropEl = $('#ed-crop');
    this.box = $('.box', this.cropEl);
    this.renderer = null;
    this.raf = 0;
    this.comparing = false; this.showMask = false;
    this.sel = {};
    this.sub = { light: 'adjust', color: 'adjust' };
    this.maskIdx = -1;
    $('#ed-tablist').replaceChildren(...TABS.map(([id, name, ic]) => {
      const b = document.createElement('button');
      b.dataset.tab = id; b.innerHTML = `${icon(ic)}<span>${name}</span>`; b.setAttribute('role', 'tab');
      b.onclick = () => this.setTab(id);
      return b;
    }));
    for (const [id, ic] of [['#ed-undo', 'undo'], ['#ed-redo', 'redo'], ['#ed-compare', 'compare'], ['#ed-auto', 'wand'], ['#ed-history', 'history'], ['#ed-more', 'more']]) $(id).innerHTML = icon(ic);
    $('#ed-undo').onclick = () => this.undo();
    $('#ed-redo').onclick = () => this.redo();
    $('#ed-done').onclick = () => this.finish();
    $('#ed-cancel').onclick = () => this.cancel();
    $('#ed-auto').onclick = () => this.setTab('auto');
    // Original / Edited: a sticky switch (tap), next to the hold-to-compare button
    $('#ed-ov').innerHTML = '<button data-v="orig">Original</button><button data-v="edit" class="on">Edited</button>';
    $('#ed-ov').onclick = ev => { const b = ev.target.closest('button'); if (b) this.setOriginalView(b.dataset.v === 'orig'); };
    $('#ed-history').onclick = () => this.historyPanel();
    $('#ed-more').onclick = () => this.moreMenu();
    this.overlay = new MaskOverlay(this);
    this._bindCompare();
    this._bindCrop();
    this._initCreative();
    addEventListener('resize', () => this.root.classList.contains('active') && this.draw());
  }

  async open(rec, original) {
    this.rec = rec;
    this.e = normalizeEdits(rec.edits);
    this.smart = rec.smart ? structuredClone(rec.smart) : null;
    this.hist = [{ s: JSON.stringify(this.e), label: 'Opened' }]; this.hi = 0;
    const [W0, H0] = dimsOf(original);
    this.src = original; this.fullW = W0; this.fullH = H0;
    this.firstDraw = true;
    dlog('editor', `open ${W0}×${H0} (${original.constructor.name})`);
    // small proxy for thumbnails, histogram, auto-enhance and the GPU self-check
    const s = Math.min(1, 512 / Math.max(W0, H0));
    this.small = makeCanvas(W0 * s, H0 * s);
    this.small.getContext('2d', { willReadFrequently: true }).drawImage(original, 0, 0, this.small.width, this.small.height);
    this.lumHist = lumaHistogram(this.small);
    this.seg = null; this.segState = 'none'; this.segP = null;
    this.seg = await loadMask(rec.id);
    if (this.seg) this.segState = 'ready';
    this.gpuTries = 0;
    await this._gpu();
    this.custom = await loadCustomPresets().catch(() => []);
    this.ratio = 'free'; this.maskIdx = this.e.masks.length ? 0 : -1;
    this.styleInfo = null; this.tapped = null; this.styleThumbs = new Map(); this.styleBusy = null; this.showOriginal = false; this._syncOv();
    this.thumbs = new Map(); this.frameThumbs = null; this.frameThumbKey = null; this.tones = null;
    this.selId = null; this.stkSeg = 'stickers'; this.pickFn = null; this.adjSub = 'light';
    // fonts and stickers used by this photo, so the first preview is complete
    await Promise.race([preloadLayers(this.e, 1080).catch(() => {}), new Promise(r => setTimeout(r, 1500))]);
    this.setTab('presets');
    this._syncHistoryButtons();
    this._makePresetThumbs();
  }
  close() {
    freeCanvas(this.small); this.small = null;
    // iOS keeps canvas memory until a canvas is shrunk: release the filter previews too
    for (const c of this.thumbs?.values() || []) freeCanvas(c);
    this.thumbs = new Map();
    this.src?.close?.(); this.src = null;
    this.renderer?.releaseImage(); this.overlay.hide();
    for (const c of this.frameThumbs?.values() || []) freeCanvas(c);
    this.frameThumbs = null; this.selId = null; this.drawMode = false; this.pickFn = null;
    hideSnack();
  }

  // ---------- GPU preview, with recovery ----------
  // The preview only needs screen resolution (saving renders from the original
  // separately): a full 12 MP texture took ~65 MB of a phone's GPU memory.
  _previewCap(maxTex) {
    const need = Math.round(Math.max(screen.width, screen.height) * Math.min(devicePixelRatio || 1, 3) * 1.25);
    return Math.min(maxTex, 4096, Math.max(2048, need));
  }
  _newRenderer() {
    try { this.renderer = new Renderer(); } catch (e) { this.renderer = NO_GPU; throw e; }
    const c = this.renderer.canvas;
    c.addEventListener('webglcontextlost', ev => {
      ev.preventDefault();
      if (this.renderer?.canvas !== c || !this.root.classList.contains('active')) return; // rebuilt on next open
      dlog('editor', 'GPU context lost — rebuilding the preview');
      this._gpu().then(() => this.draw());
    });
  }
  // (Re)builds the WebGL preview and checks it really shows the photo. A lost
  // context, a failed upload or a black result gets one retry with a smaller
  // texture; after that the preview falls back to plain Canvas 2D.
  async _gpu(cap) {
    const W0 = this.fullW, H0 = this.fullH;
    try {
      if (!this.renderer || this.renderer === NO_GPU || this.renderer.gl.isContextLost()) this._newRenderer();
      const r = this.renderer;
      const k = Math.min(1, (cap || this._previewCap(r.maxTex)) / Math.max(W0, H0));
      let src = this.src;
      if (k < 1) {
        src = makeCanvas(W0 * k, H0 * k);
        const g = src.getContext('2d'); g.imageSmoothingQuality = 'high';
        g.drawImage(this.src, 0, 0, src.width, src.height);
      }
      r.setImage(src, ...dimsOf(src));
      if (src !== this.src) freeCanvas(src);
      r.setSeg(this.seg || null);
      r.lutName = null;
      await r.setLut(this.e.preset).catch(() => {});
      this.W = r.W; this.H = r.H; this.mode2d = false;
      const check = this._gpuCheck();
      dset('editor', `GPU preview ${r.W}×${r.H} of ${W0}×${H0} · ${check}`);
      if (check !== 'ok') throw new Error(`GPU preview ${check}`);
    } catch (e) {
      dlog('editor', 'GPU preview problem', e);
      if (++this.gpuTries < 2) {
        this.renderer?.gl?.getExtension?.('WEBGL_lose_context')?.loseContext();
        this.renderer = null;
        return this._gpu(2048);
      }
      this.mode2d = true; this.W = W0; this.H = H0;
      dset('editor', `Canvas 2D preview (${e.message})`);
      toast('Simple preview on this phone — your edits still save in full quality', 3000);
    }
  }
  // Renders a tiny unedited frame and compares it with the 2D proxy of the same photo.
  _gpuCheck() {
    const r = this.renderer, gl = r.gl;
    r.render(this.e, 16, 12, { neutral: true, crop: FULL });
    const px = new Uint8Array(16 * 12 * 4);
    gl.readPixels(0, 0, 16, 12, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const t = makeCanvas(16, 12), g = t.getContext('2d', { willReadFrequently: true });
    g.drawImage(this.small, 0, 0, 16, 12);
    const gpu = meanRGB(px), photo = meanRGB(g.getImageData(0, 0, 16, 12).data);
    freeCanvas(t);
    const err = gl.getError();
    dlog('editor', `GPU check: preview brightness ${gpu} vs photo ${photo}, GL error ${err}`);
    if (gl.isContextLost()) return 'context lost';
    if (err === gl.OUT_OF_MEMORY) return 'out of GPU memory';
    if (photo > 12 && gpu < 3) return 'black';
    return 'ok';
  }
  // Canvas 2D fallback: same geometry as the GPU (inverse of geoAffine), with
  // exposure, contrast and saturation applied per pixel (Safari's ctx.filter
  // exists but does nothing) so the main sliders still update live.
  _draw2d(e, ow, oh, crop) {
    const c = makeCanvas(ow, oh), g = c.getContext('2d', { willReadFrequently: true }), W = this.fullW, H = this.fullH;
    const [a, b, cc, d, ee, f] = geoAffine(e.geo, W, H, crop), det = a * d - b * cc;
    g.setTransform(ow * d / (W * det), -oh * b / (W * det), -ow * cc / (H * det), oh * a / (H * det), -ow * (d * ee - cc * f) / det, -oh * (a * f - b * ee) / det);
    g.imageSmoothingQuality = 'high';
    g.drawImage(this.src, 0, 0, W, H);
    if (this.comparing || !(e.exposure || e.contrast || e.saturation)) return c;
    const img = g.getImageData(0, 0, ow, oh), px = img.data, gain = Math.pow(2, e.exposure / 50), con = 1 + e.contrast / 100, sat = 1 + e.saturation / 100;
    const lut = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) lut[i] = ((i / 255) * gain - 0.5) * con * 255 + 127.5;
    for (let i = 0; i < px.length; i += 4) {
      const r = lut[px[i]], gg = lut[px[i + 1]], bb = lut[px[i + 2]], l = 0.2126 * r + 0.7152 * gg + 0.0722 * bb;
      px[i] = l + (r - l) * sat; px[i + 1] = l + (gg - l) * sat; px[i + 2] = l + (bb - l) * sat;
    }
    g.putImageData(img, 0, 0);
    return c;
  }

  // ---------- history ----------
  commit(label = 'Edit') {
    const s = JSON.stringify(this.e);
    if (s === this.hist[this.hi].s) return;
    this.hist = this.hist.slice(0, this.hi + 1);
    this.hist.push({ s, label }); this.hi++;
    this._syncHistoryButtons();
  }
  undo() { if (this.hi > 0) { this.hi--; this._restore(); } }
  redo() { if (this.hi < this.hist.length - 1) { this.hi++; this._restore(); } }
  jump(i) { this.hi = clamp(i, 0, this.hist.length - 1); this._restore(); }
  async _restore() {
    this.e = JSON.parse(this.hist[this.hi].s);
    this.maskIdx = Math.min(this.maskIdx, this.e.masks.length - 1);
    if (!this._sel()) this.selId = null;
    await this.renderer.setLut(this.e.preset).catch(() => {});
    this._syncHistoryButtons();
    this.setTab(this.tab);
  }
  _syncHistoryButtons() {
    $('#ed-undo').disabled = this.hi === 0;
    $('#ed-redo').disabled = this.hi >= this.hist.length - 1;
    $('#ed-revert').hidden = isNeutral(this.e);
    this._syncOv();
  }
  _syncOv() {
    const neutral = isNeutral(this.e);
    if (neutral && this.showOriginal) this.showOriginal = false;
    $('#ed-ov').hidden = neutral;
    $$('#ed-ov button').forEach(b => b.classList.toggle('on', (b.dataset.v === 'orig') === !!this.showOriginal));
  }
  // Shows the untouched original (no edits, no crop) until switched back.
  setOriginalView(on) {
    if (!!on === !!this.showOriginal) return;
    this.showOriginal = !!on;
    this._syncOv();
    $('#ed-label').hidden = !on; $('#ed-label').textContent = on ? 'Original · untouched' : 'Original';
    this.draw();
  }
  get changed() { return JSON.stringify(this.e) !== JSON.stringify(normalizeEdits(this.rec.edits)) || JSON.stringify(this.smartOut()) !== JSON.stringify(this.rec.smart || null); }
  // Smart-crop record to save: "applied" means the current crop *is* the smart frame.
  smartOut() {
    if (!this.smart) return null;
    return { ...this.smart, applied: smartValid(this.smart, this.e.geo) && sameCrop(this.e.geo.crop, this.smart.crop) };
  }

  historyPanel() {
    openSheet((s, close) => {
      s.innerHTML = `<h2>Edit history</h2><p>Tap a step to jump back to it. Later steps stay until you make a new change.</p><div class="hist-list"></div>`;
      const list = $('.hist-list', s);
      this.hist.forEach((h, i) => {
        const b = document.createElement('button');
        b.className = 'hist-row' + (i === this.hi ? ' on' : '') + (i > this.hi ? ' future' : '');
        b.innerHTML = `<span>${i + 1}</span><b>${esc(h.label)}</b>`;
        b.onclick = () => { this.jump(i); close(); };
        list.append(b);
      });
      requestAnimationFrame(() => $('.hist-row.on', list)?.scrollIntoView({ block: 'center' }));
    });
  }

  moreMenu() {
    openSheet(async (s, close) => {
      const clip = await kvGet('clip', null);
      s.innerHTML = `<h2>Edits</h2><div class="menu"></div>`;
      const menu = $('.menu', s);
      const item = (ic, label, fn, disabled = false) => {
        const b = document.createElement('button');
        b.className = 'menu-row'; b.disabled = disabled;
        b.innerHTML = `${icon(ic)}<span>${label}</span>`;
        b.onclick = () => { close(); fn(); };
        menu.append(b);
      };
      item('copy', 'Copy edits', async () => { await kvSet('clip', Object.fromEntries(LOOK_KEYS.map(k => [k, this.e[k]]))); toast('Edits copied — paste on any photo'); });
      item('download', 'Paste edits', async () => { applyLook(this.e, clip); await this.renderer.setLut(this.e.preset).catch(() => {}); this.commit('Paste edits'); this.setTab(this.tab); }, !clip);
      item('star', 'Save as my preset', async () => {
        const name = await askText('Name this preset', { placeholder: 'e.g. Warm evenings' });
        if (!name) return;
        this.custom = await saveCustomPreset(name, this.e);
        this._makePresetThumbs();
        toast(`Saved “${name}”`);
      });
      item('share', 'Save edited to phone', () => this.exportVersion('edited'));
      item('share', 'Save original to phone', () => this.exportVersion('original'));
      item('share', 'Save both to phone', () => this.exportVersion('both'));
      item('history', 'Snapshots…', () => this.snapshotsPanel());
      item('plus', 'Save as a copy', () => this.saveCopy());
      item('undo', 'Reset all edits (keep crop)', () => { const geo = this.e.geo; this.e = normalizeEdits({ geo }); this.commit('Reset all'); this.setTab(this.tab); });
      item('close', 'Revert to original (removes everything)', () => this.revertAll());
    });
  }

  async finish() {
    const rec = this.rec, changed = this.changed;
    if (changed) { rec.edits = structuredClone(this.e); rec.smart = this.smartOut(); }
    this.close();
    await this.onDone(rec, changed);
  }
  async cancel() {
    if (this.changed && !(await confirmSheet('Discard edits?', 'Your changes to this photo will be lost.', 'Discard'))) return;
    this.close();
    this.onCancel();
  }

  // ---------- drawing ----------
  draw() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this._draw(); });
  }
  _draw() {
    if (this.showOriginal) { this._drawOriginal(); return; }
    const e = this.e, tab = this.tab, cropMode = tab === 'crop';
    const crop = cropMode ? FULL : e.geo.crop;
    const [iw, ih] = outputSize(e.geo, this.W, this.H, crop);
    const stage = $('#ed-stage');
    const availW = stage.clientWidth - 24, availH = stage.clientHeight - 24;
    if (availW < 10 || availH < 10) return;
    // full screen sharpness (the old "low-end" 2× cap used the core count, which
    // iPhones under-report, so every 3× screen got a soft preview); ≤ 6 MP for memory
    const dpr = Math.min(devicePixelRatio || 1, 3);
    const fit = Math.min((availW * dpr) / iw, (availH * dpr) / ih, 1, Math.sqrt(6e6 / (iw * ih)));
    const ow = Math.max(1, Math.round(iw * fit)), oh = Math.max(1, Math.round(ih * fit));
    const showMask = tab === 'masks' && this.showMask ? this.maskIdx : -1;
    let out = this.mode2d ? this._draw2d(e, ow, oh, crop) : this.renderer.render(e, ow, oh, { neutral: this.comparing, crop, seed: seedFor(this.rec.id), showMask });
    // effects → frame → Instagram size (stickers and text are on the layer canvas above)
    if (!cropMode && tab !== 'masks' && !this.comparing && !isCreativeNeutral({ ...e, layers: [] })) {
      const seed = seedFor(this.rec.id), fxc = applyFx(out, e.fx, seed);
      const base = composeBase(fxc, e, this.rec, outputSize(e.geo, this.fullW, this.fullH), { seed });
      if (fxc !== out && fxc !== base) freeCanvas(fxc);
      if (base !== out && out !== this.renderer.canvas) freeCanvas(out);
      out = base;
    }
    if (this.canvas.width !== out.width || this.canvas.height !== out.height) { this.canvas.width = out.width; this.canvas.height = out.height; }
    const k = Math.min(availW / out.width, availH / out.height);
    this.canvas.style.width = `${out.width * k}px`;
    this.canvas.style.height = `${out.height * k}px`;
    this.ctx.drawImage(out, 0, 0);
    if (this.firstDraw) {
      this.firstDraw = false;
      const p = this.ctx.getImageData(out.width >> 1, out.height >> 1, 1, 1).data;
      const info = `${ow}×${oh} from ${this.W}×${this.H}${this.mode2d ? ' (2D)' : ''}, centre rgb ${p[0]},${p[1]},${p[2]}`;
      dlog('editor', 'first preview ' + info);
    }
    if (out !== this.renderer.canvas) freeCanvas(out);
    if (cropMode) this._placeCrop();
    if (tab === 'masks') this.overlay.place(); else this.overlay.hide();
    this._placeLayers();
  }

  _drawOriginal() {
    const stage = $('#ed-stage'), availW = stage.clientWidth - 24, availH = stage.clientHeight - 24;
    if (availW < 10 || availH < 10 || !this.src) return;
    const dpr = Math.min(devicePixelRatio || 1, 3), W = this.fullW, H = this.fullH;
    const fit = Math.min((availW * dpr) / W, (availH * dpr) / H, 1);
    const ow = Math.max(1, Math.round(W * fit)), oh = Math.max(1, Math.round(H * fit));
    if (this.canvas.width !== ow || this.canvas.height !== oh) { this.canvas.width = ow; this.canvas.height = oh; }
    const cssW = Math.min(availW, (availH * W) / H), cssH = (cssW * H) / W;
    this.canvas.style.width = `${cssW}px`; this.canvas.style.height = `${cssH}px`;
    this.ctx.imageSmoothingQuality = 'high';
    this.ctx.drawImage(this.src, 0, 0, ow, oh);
    this.cropEl.hidden = true; this.overlay.hide();
    if (this.lc) this.lc.hidden = true;
  }

  // ---------- tabs ----------
  setTab(tab, { redraw = true } = {}) {
    if (tab === 'adjust') tab = this.adjSub || 'light';
    if (ADJ.some(a => a[0] === tab)) this.adjSub = tab;
    if (tab !== this.tab) this.pickFn = null;
    this.tab = tab;
    const top = topOf(tab);
    $$('#ed-tabs [data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === top));
    this.cropEl.hidden = tab !== 'crop';
    // a selected sticker/text only stays selected on its own tab
    const sel = this._sel();
    if (sel && !((tab === 'text' && sel.type === 'text') || (tab === 'stickers' && sel.type !== 'text'))) this.selId = null;
    this.drawMode = tab === 'stickers' && this.stkSeg === 'draw';
    const keep = this.tool.scrollTop;
    this.tool.replaceChildren();
    this.tool.className = 'tool-' + tab;
    if (top === 'adjust') this._adjustBar(tab);
    if (SECTION_KEYS[tab]) this._sectionBar(tab);
    ({ presets: () => this._presetsUI(), frames: () => this._framesUI(), stickers: () => this._stickersUI(), text: () => this._textUI(), size: () => this._sizeUI(),
      light: () => (this.sub.light === 'curves' ? this._curvesUI() : this._sliders('light', LIGHT)),
      color: () => (this.sub.color === 'hsl' ? this._hslUI() : this._sliders('color', COLOR)),
      grade: () => this._gradeUI(), detail: () => this._sliders('detail', DETAIL), effects: () => this._fxUI(), masks: () => this._masksUI(),
      portrait: () => this._portraitUI(), crop: () => this._cropUI(), auto: () => this._autoUI() })[tab]();
    if (!redraw) this.tool.scrollTop = keep;
    if (redraw) this.draw(); else this._placeLayers();
  }
  // Light · Color · Grading · Masks · Detail · Portrait · Crop, inside Adjust.
  _adjustBar(tab) {
    const row = document.createElement('div');
    row.className = 'seg-row chips adjust-bar';
    for (const [id, name] of ADJ) {
      const b = document.createElement('button');
      b.className = 'seg' + (id === tab ? ' on' : ''); b.textContent = name;
      b.onclick = () => this.setTab(id);
      row.append(b);
    }
    this.tool.append(row);
    requestAnimationFrame(() => row.querySelector('.on')?.scrollIntoView({ inline: 'center', block: 'nearest' }));
  }

  // Top row of a section: sub-tool switch (Light › Curves, Color › HSL) and "Reset <section>".
  _sectionBar(tab) {
    const bar = document.createElement('div');
    bar.className = 'section-bar';
    const subs = { light: [['adjust', 'Adjust'], ['curves', 'Curves']], color: [['adjust', 'Adjust'], ['hsl', 'HSL mixer']] }[tab];
    if (subs) for (const [id, label] of subs) {
      const b = document.createElement('button');
      b.className = 'seg' + (this.sub[tab] === id ? ' on' : '');
      b.textContent = label;
      b.onclick = () => { this.sub[tab] = id; this.setTab(tab); };
      bar.append(b);
    }
    const keys = SECTION_KEYS[tab], dirty = keys.some(k => JSON.stringify(this.e[k]) !== JSON.stringify(DEFAULT_EDITS[k]));
    const r = document.createElement('button');
    r.className = 'reset-sec'; r.disabled = !dirty;
    r.textContent = `Reset ${SECTION_NAME[tab].toLowerCase()}`;
    r.onclick = () => this.resetSection(tab);
    bar.append(r);
    this.tool.append(bar);
  }
  async resetSection(tab) {
    for (const k of SECTION_KEYS[tab]) this.e[k] = structuredClone(DEFAULT_EDITS[k]);
    if (tab === 'presets') await this.renderer.setLut(null).catch(() => {});
    if (tab === 'masks') this.maskIdx = -1;
    this.commit(`Reset ${SECTION_NAME[tab].toLowerCase()}`);
    this.setTab(tab);
  }
  // Named versions of this photo's edit, saved on the photo itself.
  snapshotsPanel() {
    openSheet((s, close) => {
      const list = this.rec.snapshots || [];
      s.innerHTML = `<h2>Snapshots</h2><p>Save this version of the edit, then switch between versions any time. Switching is a normal step — undo works.</p>
        <div class="menu" data-list></div><div class="btns"><button class="btn primary" data-save>Save current as snapshot</button></div>`;
      const box = $('[data-list]', s);
      if (!list.length) box.innerHTML = '<p class="tool-note">No snapshots yet.</p>';
      list.forEach(sn => {
        const row = document.createElement('div');
        row.className = 'menu-row snap-row';
        row.innerHTML = `<button class="snap-open">${icon('history')}<span>${esc(sn.name)}<small>${new Date(sn.at).toLocaleString()}</small></span></button><button class="icon danger" aria-label="Delete snapshot">${icon('trash')}</button>`;
        $('.snap-open', row).onclick = async () => {
          close();
          this.e = normalizeEdits(sn.edits);
          await this.renderer.setLut(this.e.preset).catch(() => {});
          this.maskIdx = this.e.masks.length ? 0 : -1;
          this.commit(`Snapshot “${sn.name}”`);
          this.setTab(this.tab);
        };
        $('.danger', row).onclick = async () => {
          this.rec.snapshots = list.filter(x => x !== sn);
          await savePhoto(this.rec);
          close(); this.snapshotsPanel();
        };
        box.append(row);
      });
      $('[data-save]', s).onclick = async () => {
        close();
        const name = await askText('Name this snapshot', { placeholder: `Version ${list.length + 1}` });
        if (name === null || name === undefined) return;
        this.rec.snapshots = [...list, { id: uid(), name: name || `Version ${list.length + 1}`, at: Date.now(), edits: structuredClone(this.e) }];
        await savePhoto(this.rec);
        toast(`Snapshot “${name || `Version ${list.length + 1}`}” saved`);
      };
    });
  }

  // A second photo with the current edit; the original photo is untouched.
  async saveCopy() {
    toast('Saving a copy…', 8000);
    const rec = this.rec;
    const copy = { ...structuredClone(rec), id: uid(), created: Date.now(), edits: structuredClone(this.e),
      smart: this.smartOut(), snapshots: [], fav: false, albums: [], editedAt: Date.now() };
    const [original, mask] = await Promise.all([getOriginal(rec.id), getMask(rec.id).catch(() => null)]);
    const { preview, thumb } = await makeDerived(copy, this.src);
    copy.thumb = await pack(thumb);
    await addPhoto(copy, original, preview, mask);
    toast('Copy saved to your library — this photo is unchanged', 2500);
  }

  // One row of value chips + a slider for the selected one.
  _sliders(tab, defs, get = k => getP(this.e, k), set = (k, v) => setP(this.e, k, v), dflt = k => getP(DEFAULT_EDITS, k) ?? 0, prefix = '') {
    const key = defs.some(d => d[0] === this.sel[tab]) ? this.sel[tab] : defs[0][0];
    const row = document.createElement('div');
    row.className = 'hscroll';
    for (const [k, label] of defs) {
      const b = document.createElement('button');
      const v = get(k);
      b.className = 'tool-chip' + (k === key ? ' on' : '') + (v !== dflt(k) ? ' set' : '');
      b.innerHTML = `<span class="dial">${Math.round(v)}</span><span>${label}</span>`;
      onTaps(b, {
        single: () => { if (this.sel[tab] !== k) { this.sel[tab] = k; this.setTab(this.tab); } },
        double: () => { set(k, dflt(k)); this.commit(`${prefix}${label} reset`); this.setTab(this.tab); },
      });
      row.append(b);
    }
    const [, label, min, max] = defs.find(d => d[0] === key);
    const slider = this._slider(label, () => get(key), v => set(key, v), min, max, 1, () => {
      const chip = $('.tool-chip.on', row);
      $('.dial', chip).textContent = Math.round(get(key));
      chip.classList.toggle('set', get(key) !== dflt(key));
    }, () => dflt(key), prefix);
    if (key.endsWith('.sh') || key.endsWith('.hi')) slider.classList.add('hue');
    this.tool.append(slider, row);
    requestAnimationFrame(() => $('.tool-chip.on', row)?.scrollIntoView({ inline: 'center', block: 'nearest' }));
  }

  _slider(label, get, set, min, max, step = 1, onInput, dflt = () => 0, prefix = '') {
    const row = document.createElement('div');
    row.className = 'slider-row';
    row.innerHTML = `<label></label><input type="range"><output></output>`;
    const [lab, input, out] = row.children;
    lab.textContent = label;
    Object.assign(input, { min, max, step });
    input.value = get();
    input.setAttribute('aria-label', label);
    const fmt = v => (step < 1 ? `${(+v).toFixed(1)}°` : String(Math.round(v)));
    out.textContent = fmt(get());
    input.oninput = () => { set(+input.value); out.textContent = fmt(input.value); onInput?.(); this.draw(); };
    input.onchange = () => this.commit(`${prefix}${label} ${fmt(input.value)}`);
    const reset = () => { set(dflt()); input.value = get(); out.textContent = fmt(get()); onInput?.(); this.commit(`${prefix}${label} reset`); this.draw(); };
    onTaps(out, { double: reset });
    // double-tap the slider itself to reset it (a drag in between doesn't count)
    let lastUp = 0, moved = false;
    input.addEventListener('pointerdown', () => { moved = false; });
    input.addEventListener('input', () => { moved = true; });
    input.addEventListener('pointerup', () => {
      const t = performance.now();
      if (!moved && t - lastUp < 320) { lastUp = 0; reset(); } else lastUp = moved ? 0 : t;
    });
    // tap the slider's name to reset it
    lab.setAttribute('role', 'button'); lab.title = 'Tap to reset';
    lab.onclick = reset;
    return row;
  }

  // ---------- colour grading: shadows / midtones / highlights wheels ----------
  _gradeUI() {
    const wrap = document.createElement('div');
    wrap.className = 'grade-wheels';
    const sp = this.e.split;
    const ang = deg => ((deg - 90) * Math.PI) / 180; // 0° (red) at the top
    for (const [hk, sk, label] of GRADE_WHEELS) {
      const cell = document.createElement('div');
      cell.className = 'wheel';
      cell.innerHTML = `<div class="disc"><canvas width="168" height="168"></canvas><i></i></div><span></span>`;
      const cv = $('canvas', cell), disc = $('.disc', cell), dot = $('i', cell), cap = $('span', cell);
      const g = cv.getContext('2d'), R = 84;
      for (let d = 0; d < 360; d += 2) {
        g.beginPath(); g.moveTo(R, R); g.arc(R, R, R, ang(d), ang(d + 2.6)); g.closePath();
        g.fillStyle = `hsl(${d},85%,55%)`; g.fill();
      }
      const rg = g.createRadialGradient(R, R, 0, R, R, R);
      rg.addColorStop(0, 'rgba(128,128,128,1)'); rg.addColorStop(1, 'rgba(128,128,128,0)');
      g.fillStyle = rg; g.beginPath(); g.arc(R, R, R, 0, Math.PI * 2); g.fill();
      const place = () => {
        const a = ang(sp[hk]), r = (sp[sk] / 100) * 44;
        dot.style.left = `${50 + Math.cos(a) * r}%`; dot.style.top = `${50 + Math.sin(a) * r}%`;
        dot.style.background = sp[sk] ? `hsl(${sp[hk]},85%,60%)` : '#fff';
        cap.textContent = sp[sk] ? `${label} ${Math.round(sp[sk])}` : label;
        cell.classList.toggle('set', !!sp[sk]);
      };
      let dragging = false;
      const at = e => {
        const b = disc.getBoundingClientRect(), dx = e.clientX - (b.left + b.width / 2), dy = e.clientY - (b.top + b.height / 2);
        sp[hk] = Math.round(((Math.atan2(dy, dx) * 180) / Math.PI + 90 + 360) % 360);
        sp[sk] = Math.round(Math.min(100, (Math.hypot(dx, dy) / (b.width * 0.44)) * 100));
        place(); this.draw();
      };
      disc.onpointerdown = e => { dragging = true; disc.setPointerCapture(e.pointerId); at(e); };
      disc.onpointermove = e => { if (dragging) at(e); };
      disc.onpointerup = disc.onpointercancel = () => { if (!dragging) return; dragging = false; this.commit(`${label} grade`); };
      // tap the name to reset this wheel
      cap.setAttribute('role', 'button');
      cap.onclick = () => { sp[sk] = 0; place(); this.commit(`${label} grade reset`); this.draw(); };
      place();
      wrap.append(cell);
    }
    this.tool.append(wrap);
    this._sliders('grade', SPLIT);
  }

  // ---------- presets ----------
  _presetsUI() {
    const row = document.createElement('div');
    row.className = 'hscroll';
    const active = this.e.preset || null;
    const mk = (id, name, apply, { custom } = {}) => {
      const b = document.createElement('button');
      b.className = 'preset' + (custom ? ' custom' : '') + (!custom && active === id ? ' on' : '');
      b.dataset.id = id ?? '';
      if (id === null) b.innerHTML = `<span class="none">∅</span>`;
      else b.append(this.thumbs.get(id) ? cloneCanvas(this.thumbs.get(id)) : makeCanvas(2, 2));
      b.insertAdjacentHTML('beforeend', `<span>${custom ? '★ ' : ''}${esc(name)}</span>`);
      b.onclick = apply;
      if (custom) {
        let t = 0;
        b.addEventListener('pointerdown', () => { t = setTimeout(async () => {
          if (await confirmSheet(`Delete “${name}”?`, 'This removes the preset. Photos already edited keep their look.')) {
            this.custom = await deleteCustomPreset(id.slice(2)); this.setTab('presets');
          }
        }, 600); });
        for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(ev, () => clearTimeout(t));
      }
      return b;
    };
    row.append(mk(null, 'Original', () => { this.e.preset = null; this.commit('Preset off'); this.setTab('presets'); }));
    for (const p of this.custom) row.append(mk('c:' + p.id, p.name, async () => {
      applyLook(this.e, p.look);
      await this.renderer.setLut(this.e.preset).catch(() => {});
      this.commit(`Preset ${p.name}`); this.setTab('presets');
    }, { custom: true }));
    for (const p of PRESETS) row.append(mk(p.id, p.name, async () => {
      if (this.e.preset === p.id) return;
      this.e.preset = p.id;
      await this.renderer.setLut(p.id).catch(() => toast('Preset failed to load'));
      this.commit(`Preset ${p.name}`); this.setTab('presets');
    }));
    this.tool.append(row);
    if (this.e.preset) this.tool.append(this._slider(`${presetName(this.e.preset)} strength`, () => this.e.strength, v => (this.e.strength = v), 0, 100, 1, null, () => 80));
    else {
      const hint = document.createElement('p');
      hint.className = 'tool-note';
      hint.textContent = 'Save your own look from ⋯ › Save as my preset. Long-press a ★ preset to delete it.';
      this.tool.append(hint);
    }
    requestAnimationFrame(() => $('.preset.on', row)?.scrollIntoView({ inline: 'center', block: 'nearest' }));
  }

  // ---------- HSL ----------
  _hslUI() {
    const i = this.sel.hslColor ?? 0;
    const dots = document.createElement('div');
    dots.className = 'hsl-dots';
    HSL_COLORS.forEach((c, j) => {
      const b = document.createElement('button');
      b.className = 'hsl-dot' + (j === i ? ' on' : '') + (this.e.hsl[j].some(Boolean) ? ' set' : '');
      b.style.setProperty('--c', c.css);
      b.setAttribute('aria-label', c.name);
      b.onclick = () => { this.sel.hslColor = j; this.setTab('color'); };
      dots.append(b);
    });
    const name = HSL_COLORS[i].name;
    const t = this.e.hsl[i];
    this.tool.append(dots,
      this._slider(`${name} hue`, () => t[0], v => (t[0] = v), -100, 100, 1, null, () => 0),
      this._slider(`${name} sat`, () => t[1], v => (t[1] = v), -100, 100, 1, null, () => 0),
      this._slider(`${name} light`, () => t[2], v => (t[2] = v), -100, 100, 1, null, () => 0));
  }

  _curvesUI() {
    const ed = new CurveEditor({ get: () => this.e.curves, onChange: () => this.draw(), onCommit: l => this.commit(l), hist: this.lumHist });
    this.tool.append(ed.el);
  }

  // ---------- masks ----------
  _masksUI() {
    const top = document.createElement('div');
    top.className = 'opt-row';
    const add = (type, ic, label) => {
      const b = document.createElement('button');
      b.className = 'opt'; b.innerHTML = `${icon(ic)}<span>${label}</span>`;
      b.disabled = this.e.masks.length >= 4;
      b.onclick = () => { this.e.masks.push(newMask(type)); this.maskIdx = this.e.masks.length - 1; this.commit(`Add ${label.toLowerCase()} mask`); this.setTab('masks'); };
      top.append(b);
    };
    this.e.masks.forEach((m, j) => {
      const b = document.createElement('button');
      b.className = 'opt' + (j === this.maskIdx ? ' on' : '');
      const kind = m.type === 'ai' ? GRID_NAME[m.ai?.kind] || 'Subject' : `${m.type[0].toUpperCase()}${m.type.slice(1)}`;
      b.textContent = `${j + 1} · ${kind}`;
      b.onclick = () => { this.maskIdx = j; this.setTab('masks'); };
      top.append(b);
    });
    // AI selections, computed on the phone
    const ai = (kind, ic, label) => {
      const b = document.createElement('button');
      b.className = 'opt'; b.innerHTML = `${icon(ic)}<span>${label}</span>`;
      b.disabled = this.e.masks.length >= 4;
      b.onclick = async () => {
        toast(`Finding the ${kind}…`, 8000);
        const grid = await Promise.resolve().then(() => (kind === 'sky' ? selectSky(this.small, this.small.width, this.small.height) : kind === 'trees' ? selectTrees(this.small, this.small.width, this.small.height) : selectSubject(this.small, this.small.width, this.small.height))).catch(() => null);
        if (!grid) { toast(kind === 'sky' ? 'No sky found in this photo' : kind === 'trees' ? 'No trees found in this photo' : 'No clear subject found — try Tap object'); return; }
        const m = newMask('ai');
        m.ai = { kind, ...grid };
        if (kind === 'sky') Object.assign(m.adj, { exposure: -20, saturation: 15 }); else if (kind === 'trees') m.adj.exposure = 0; else Object.assign(m.adj, { exposure: 15 });
        this.e.masks.push(m); this.maskIdx = this.e.masks.length - 1;
        this.commit(`Select ${kind}`);
        this.showMask = true; this.setTab('masks');
        toast(`${kind[0].toUpperCase()}${kind.slice(1)} selected — adjust with the sliders`, 2200);
        setTimeout(() => { this.showMask = false; if (this.tab === 'masks') this.setTab('masks'); }, 1500);
      };
      top.append(b);
    };
    ai('subject', 'person', 'Subject'); ai('sky', 'sun', 'Sky'); ai('trees', 'tree', 'Trees');
    const tapB = document.createElement('button');
    tapB.className = 'opt'; tapB.innerHTML = `${icon('hand')}<span>Tap object</span>`; tapB.disabled = this.e.masks.length >= 4;
    tapB.onclick = async () => {
      const grid = await this._tapSubject('Tap an object to select it', 'Select it');
      if (!grid || !this.small) return;
      this.e.masks.push(this._gridMask('tap', grid, { exposure: 15 })); this.maskIdx = this.e.masks.length - 1;
      this.commit('Select tapped object'); this.setTab('masks');
    };
    top.append(tapB);
    add('brush', 'brush', 'Brush'); add('radial', 'radial', 'Radial'); add('linear', 'linear', 'Linear');
    this.tool.append(top);
    const m = this.e.masks[this.maskIdx];
    if (!m) {
      const p = document.createElement('p'); p.className = 'tool-note';
      p.textContent = 'Adjust part of the photo: Subject and Sky are found automatically on your phone; Brush to paint, Radial for a spot, Linear for gradients (up to 4 masks).';
      this.tool.append(p);
      return;
    }
    const tools = document.createElement('div');
    tools.className = 'opt-row';
    const tog = (label, on, fn) => { const b = document.createElement('button'); b.className = 'opt' + (on ? ' on' : ''); b.textContent = label; b.onclick = fn; tools.append(b); };
    tog('Show', this.showMask, () => { this.showMask = !this.showMask; this.setTab('masks'); });
    tog('Invert', m.invert, () => { m.invert = !m.invert; this.commit('Invert mask'); this.setTab('masks'); });
    if (m.type === 'brush') {
      tog('Erase', this.overlay.erase, () => { this.overlay.erase = !this.overlay.erase; this.setTab('masks'); });
      tog('Clear', false, () => { m.strokes = []; this.commit('Clear brush'); this.setTab('masks'); });
    }
    tog('Delete', false, () => { this.e.masks.splice(this.maskIdx, 1); for (const o of this.e.masks) if (o.minus) o.minus = o.minus.filter(x => x !== m.id); this.maskIdx = Math.min(this.maskIdx, this.e.masks.length - 1); this.commit('Delete mask'); this.setTab('masks'); });
    this.tool.append(tools);
    if (this.e.masks.length > 1) {
      // subtract: this mask lets go wherever the chosen masks cover
      const sub = document.createElement('div'); sub.className = 'opt-row';
      sub.innerHTML = '<span class="opt-label">Subtract</span>';
      this.e.masks.forEach((o, j) => {
        if (o === m) return;
        const b = document.createElement('button'), on = m.minus?.includes(o.id);
        b.className = 'opt' + (on ? ' on' : ''); b.textContent = `− ${j + 1} · ${o.type === 'ai' ? GRID_NAME[o.ai?.kind] || 'Subject' : o.type[0].toUpperCase() + o.type.slice(1)}`;
        b.onclick = () => { m.minus = on ? m.minus.filter(x => x !== o.id) : [...(m.minus || []), o.id]; if (!m.minus.length) delete m.minus; this.commit(on ? 'Stop subtracting' : 'Subtract mask'); this.showMask = true; this.setTab('masks'); setTimeout(() => { this.showMask = false; if (this.tab === 'masks') this.draw(); }, 1200); };
        sub.append(b);
      });
      this.tool.append(sub);
    }
    if (m.type === 'brush') this.tool.append(this._slider('Brush size', () => this.overlay.brushSize, v => (this.overlay.brushSize = v), 8, 120, 1, null, () => 36));
    if (m.type === 'radial') this.tool.append(this._slider('Feather', () => Math.round(m.radial.feather * 100), v => (m.radial.feather = v / 100), 2, 100, 1, null, () => 50));
    const defs = MASK_ADJ.map(k => [k, ADJ_LABEL[k], k === 'glow' ? 0 : -100, 100]);
    this._sliders('mask', defs, k => m.adj[k] || 0, (k, v) => (m.adj[k] = v), () => 0, `Mask ${this.maskIdx + 1} `);
  }

  // ---------- portrait ----------
  // Person mask for background blur (Portrait tab, Effects › Blur background).
  _ensureSeg() {
    if (this.segState !== 'none') return this.segP || Promise.resolve(this.segState);
    this.segState = 'busy';
    return (this.segP = (async () => {
      try {
        const people = (await this._analyzeStyle().catch(() => null))?.A?.people;
        const r = await segmentPerson(this.src, people);
        if (!r || (r.partCoverage ?? r.coverage) < (r.partCoverage != null ? 0.03 : 0.01)) this.segState = 'empty';
        else {
          const c = maskCanvas(r);
          this.seg = c; this.renderer.setSeg(c); this.segState = 'ready';
          putMask(this.rec.id, await canvasToBlob(c, 'image/png')).catch(() => {});
        }
      } catch { this.segState = 'failed'; }
      if (this.tab === 'portrait' || this.tab === 'effects') this.setTab(this.tab);
      return this.segState;
    })());
  }
  async _portraitUI() {
    const note = document.createElement('p');
    note.className = 'tool-note';
    this.tool.append(note);
    if (this.segState === 'none') {
      note.textContent = 'Finding the person… (on-device)';
      if ((await this._ensureSeg()) === 'ready' && !this.e.bokeh) { this.e.bokeh = 45; this.commit('Portrait blur 45'); this.setTab('portrait'); }
      return;
    }
    if (this.segState === 'busy') { note.textContent = 'Finding the person…'; return; }
    if (this.segState !== 'ready') {
      note.textContent = this.segState === 'empty' ? 'No person found — portrait blur works on people.' : 'Segmentation couldn’t run on this device.';
      return;
    }
    note.textContent = 'Blur and light the background behind the person. Adjustable any time.';
    this._sliders('portrait', PORTRAIT);
  }

  // ---------- Auto Edit by style ----------
  // Measures the photo (pixels + on-device AI) once, then each style builds
  // adjustments for this photo. Applied as ordinary edits (styles.js).
  _styleCtx(extra = {}) {
    const g = this.e.geo;
    return { geoPlain: !g.rot && !g.flip && Math.abs(g.straighten) < 0.05, aspect: this.fullW / this.fullH, masksUsed: this.e.masks.filter(m => !this.e.autoStyle?.maskIds?.includes(m.id)).length,
      segReady: this.segState === 'ready', letterbox: !!this.e.autoStyle?.letterbox, grids: this.styleInfo?.grids, ...extra };
  }
  _analyzeStyle() {
    return (this.styleBusy ||= (async () => {
      const P = measure(this.small);
      const A = await Promise.race([analyzeStyle(this.small).catch(() => null), new Promise(r => setTimeout(() => r(null), 5000))]);
      if (A) A.aspect = this.small.width / this.small.height;
      const s = this.small, grid = f => { try { return f(); } catch { return null; } }, night = P.p50 < 0.3;
      const sky = grid(() => selectSky(s, s.width, s.height));
      const grids = { sky, canopy: grid(() => selectCanopy(s, s.width, s.height)), peak: grid(() => selectPeak(s, s.width, s.height, sky)),
        facade: night && grid(() => selectFacade(s, s.width, s.height)), lights: night && grid(() => selectLights(s, s.width, s.height)) };
      const m = this.rec.meta || {};
      this.styleInfo = { P, A, grids, fit: suggestStyle({ nature: m.nature, pack: m.pack && (await packKind(m.pack)), P, A }) };
      this._makeStyleThumbs();
      return this.styleInfo;
    })());
  }
  async _makeStyleThumbs() {
    if (!this.small || !this.styleInfo) return;
    const size = 112, rec = this.rec, { P, A, grids } = this.styleInfo;
    const base = structuredClone(this.e);
    removeStyle(base);
    base.masks = []; base.bokeh = 0;
    const [iw, ih] = outputSize(base.geo, this.small.width, this.small.height);
    const sq = Math.min(iw, ih), c = base.geo.crop;
    base.geo.crop = { x: c.x + (c.w * (1 - sq / iw)) / 2, y: c.y + (c.h * (1 - sq / ih)) / 2, w: (c.w * sq) / iw, h: (c.h * sq) / ih };
    await withShared(async r => {
      r.setImage(this.small, this.small.width, this.small.height);
      for (const st of STYLES) {
        if (this.rec !== rec || !this.small) break;
        try {
          const ed = structuredClone(base);
          applyStyle(ed, recipe(st.id, P, A, { geoPlain: false, grids }), 100, {}, enhancedIn(ed, rec.meta?.enhanced));
          await r.setLut(ed.preset);
          r.render(ed, size, size);
          const t = makeCanvas(size, size);
          t.getContext('2d').drawImage(r.canvas, 0, 0);
          this.styleThumbs.set(st.id, t);
          const slot = $(`.style-tile[data-id="${st.id}"] canvas`, this.tool);
          if (slot) slot.replaceWith(cloneCanvas(t));
        } catch { /* leave blank */ }
      }
      r.releaseImage();
    });
  }
  async _autoUI() {
    const cur = this.e.autoStyle;
    const note = document.createElement('p');
    note.className = 'tool-note';
    note.textContent = cur ? `${styleName(cur.id)} — tuned for this photo: ${(cur.r?.notes || []).join(', ') || 'balanced to its light and colour'}.` : 'Pick a style. Each one reads this photo first — light, colour, faces, horizon — and adapts to it. Everything stays editable.';
    const row = document.createElement('div');
    row.className = 'hscroll styles-row';
    const fit = this.styleInfo?.fit, list = fit ? [STYLES.find(s => s.id === fit), ...STYLES.filter(s => s.id !== fit)] : STYLES;
    for (const st of list) {
      const b = document.createElement('button');
      b.className = 'preset style-tile' + (cur?.id === st.id ? ' on' : '');
      b.dataset.id = st.id; b.title = st.desc;
      b.append(this.styleThumbs.get(st.id) ? cloneCanvas(this.styleThumbs.get(st.id)) : makeCanvas(2, 2));
      b.insertAdjacentHTML('beforeend', `<span>${esc(st.name)}</span>${st.id === fit ? '<em class="fit">For this photo</em>' : ''}`);
      b.onclick = () => this.applyStyleId(st.id);
      row.append(b);
    }
    this.tool.append(row);
    if (cur) {
      this.tool.append(this._slider(`${styleName(cur.id)} strength`, () => this.e.autoStyle?.strength ?? 0, v => setStrength(this.e, v), 0, 100, 1, null, () => 100, 'Style '));
      const acts = document.createElement('div');
      acts.className = 'opt-row style-acts';
      const btn = (label, fn, on = false) => { const x = document.createElement('button'); x.className = 'opt' + (on ? ' on' : ''); x.textContent = label; x.onclick = fn; acts.append(x); };
      btn('Revert style', () => this.revertStyle());
      if (cur.id === 'cinematic') btn('Letterbox 2.39:1', () => this.toggleLetterbox(), !!cur.letterbox);
      if (cur.id === 'streaks') {
        btn('Other way', () => { const s = this.e.streak; s.ang = s.ang > 0 ? s.ang - 180 : s.ang + 180; this.commit('Streaks: other way'); this.draw(); });
        btn('Tap another object', () => this.applyStyleId('streaks', { again: true }));
        btn('Adjust streaks', () => { this.sel.effects = 'streak.a'; this.setTab('effects'); });
      }
      btn('Fine-tune', () => this.setTab('light'));
      this.tool.append(acts);
    }
    this.tool.append(note);
    requestAnimationFrame(() => $('.style-tile.on', row)?.scrollIntoView({ inline: 'center', block: 'nearest' }));
    if (!this.styleInfo) { note.textContent = 'Reading this photo…'; await this._analyzeStyle(); if (this.tab === 'auto') this.setTab('auto', { redraw: false }); }
  }
  async applyStyleId(id, extra = {}) {
    if (this.styleApplying) return;
    this.styleApplying = true;
    try {
      const { P, A } = await this._analyzeStyle();
      let streak = null;
      if (id === 'streaks') {
        const own = this.e.masks.filter(m => !this.e.autoStyle?.maskIds?.includes(m.id)).length;
        if (own > 2) { toast('Motion Streaks needs 2 free mask places — delete a mask in Adjust › Masks first', 3600); return; }
        const cur = this.tapped, grid = extra.again || !cur ? await this._tapSubject() : cur.grid;
        if (!grid || !this.small) return;
        const s = this.small, W = s.width, H = s.height;
        if (grid !== cur?.grid) this.tapped = { grid, trees: selectTrees(s, W, H, grid), way: streakAngle(s, W, H, grid) };
        streak = this.tapped;
      }
      if (id === 'portrait' && this.segState !== 'ready') { toast('Finding the person…', 3000); await this._ensureSeg(); }
      const keep = { letterbox: extra.letterbox ?? (this.e.autoStyle?.id === id ? this.e.autoStyle.letterbox : false) };
      const strength = this.e.autoStyle?.id === id ? this.e.autoStyle.strength : 100;
      removeStyle(this.e);
      const R = recipe(id, P, A, this._styleCtx({ letterbox: keep.letterbox, streak }));
      applyStyle(this.e, R, strength, keep, enhancedIn(this.e, this.rec.meta?.enhanced));
      if (R.masks.length) this.maskIdx = this.e.masks.length - 1;
      this.commit(`Auto Edit: ${styleName(id)}`);
      this.setTab('auto');
      if (id === 'cinematic' && keep.letterbox && !R.crop) toast('Letterbox needs an unrotated photo — reset rotation first', 2500);
    } finally { this.styleApplying = false; }
  }
  revertStyle() {
    if (!this.e.autoStyle) return;
    const name = styleName(this.e.autoStyle.id);
    removeStyle(this.e);
    this.maskIdx = Math.min(this.maskIdx, this.e.masks.length - 1);
    this.commit(`Removed ${name}`);
    this.setTab('auto');
    toast(`${name} removed — your own edits are kept`, 1800);
  }
  toggleLetterbox() { const st = this.e.autoStyle; if (st?.id === 'cinematic') this.applyStyleId('cinematic', { letterbox: !st.letterbox }); }

  // Export from the editor: the current edit, or the untouched original.
  async exportVersion(version) {
    const { saveRecs } = await import('./library.js');
    return saveRecs([{ ...this.rec, edits: structuredClone(this.e) }], { version, format: 'jpeg', size: 'full' });
  }

  // ---------- auto enhance ----------
  // AI Auto: histogram-based look, tuned for what's in the photo (people, food,
  // landscape, night) using the on-device scene detection. Works without it too.
  async autoEnhance() {
    toast('Auto enhancing…', 3000);
    const scene = await Promise.race([analyzeStill(this.small).catch(() => null), new Promise(r => setTimeout(() => r(null), 3500))]);
    const { _scene, ...look } = autoLook(this.small, scene?.resolved || scene?.kind || null);
    Object.assign(this.e, look);
    this.commit('Auto enhance');
    this.setTab(this.tab === 'crop' ? 'light' : this.tab);
    const what = { portrait: 'portrait', fullbody: 'portrait', group: 'group', person: 'portrait', food: 'food', landscape: 'landscape', pet: 'pet', night: 'night' }[_scene] || null;
    toast(what ? `Auto enhanced for a ${what} — tweak anything, or undo` : 'Auto enhanced — tweak anything, or undo');
  }

  // ---------- crop ----------
  _cropUI() {
    const row = document.createElement('div');
    row.className = 'opt-row';
    for (const [id, name] of RATIOS) {
      const b = document.createElement('button');
      b.className = 'opt' + (this.ratio === id ? ' on' : '');
      b.textContent = name;
      b.onclick = () => { this.ratio = id; this._applyRatio(); this.setTab('crop'); };
      row.append(b);
    }
    const acts = document.createElement('div');
    acts.className = 'opt-row';
    const act = (ic, label, fn) => {
      const b = document.createElement('button');
      b.className = 'opt';
      b.innerHTML = `${icon(ic)}<span>${label}</span>`;
      b.onclick = fn;
      acts.append(b);
    };
    const applied = smartValid(this.smart, this.e.geo) && sameCrop(this.e.geo.crop, this.smart.crop);
    act('cropSmart', applied ? 'Smart crop ✓' : this.smart ? 'Reapply smart crop' : 'Smart crop', () => this._smartCrop());
    act('cropOff', 'Remove crop', () => this._removeCrop());
    act('frame', 'Top 3', () => this._pickFrame());
    act('level', 'Auto level', () => this._autoCrop(true));
    act('rotate', 'Rotate', () => {
      const g = this.e.geo, c = g.crop;
      g.rot = (g.rot + 1) % 4;
      g.crop = { x: 1 - (c.y + c.h), y: c.x, w: c.h, h: c.w };
      if (this.ratio !== 'orig') this.ratio = 'free';
      this.commit('Rotate'); this.setTab('crop');
    });
    act('mirror', 'Flip', () => {
      const c = this.e.geo.crop;
      this.e.geo.flip = !this.e.geo.flip;
      c.x = 1 - (c.x + c.w);
      this.commit('Flip'); this.draw();
    });
    act('undo', 'Reset', () => {
      this.e.geo = { rot: 0, flip: false, straighten: 0, crop: { ...FULL } };
      this.ratio = 'free';
      this.commit('Reset crop'); this.setTab('crop');
    });
    this.tool.append(this._slider('Straighten', () => this.e.geo.straighten, v => (this.e.geo.straighten = v), -45, 45, 0.1), row, acts);
    this.cropEl.classList.toggle('locked', this.ratio !== 'free');
  }

  // ---------- smart crop (non-destructive) ----------
  // Glides the crop box to `to` over ~250 ms, then records one history step.
  _animateCrop(to, label) {
    const from = { ...this.e.geo.crop }, t0 = performance.now();
    cancelAnimationFrame(this.cropAnim);
    const step = now => {
      const k = Math.min(1, (now - t0) / 250), e = 1 - Math.pow(1 - k, 3);
      this.e.geo.crop = Object.fromEntries(['x', 'y', 'w', 'h'].map(q => [q, from[q] + (to[q] - from[q]) * e]));
      this._draw();
      if (k < 1) { this.cropAnim = requestAnimationFrame(step); return; }
      this.e.geo.crop = { ...to };
      this.commit(label);
      this.setTab('crop');
    };
    this.cropAnim = requestAnimationFrame(step);
  }
  async _smartCrop() {
    if (smartValid(this.smart, this.e.geo)) {
      if (sameCrop(this.e.geo.crop, this.smart.crop)) { toast('Smart crop is already applied'); return; }
      this.ratio = 'free';
      this._animateCrop(this.smart.crop, 'Smart crop');
      toast('Smart crop applied — “Remove crop” brings the original back', 2200);
      return;
    }
    // none stored (or the photo was rotated since): find the best frame now
    const pick = await this._frames(true);
    if (pick) toast('Smart crop applied — “Remove crop” brings the original back', 2200);
  }
  _removeCrop() {
    if (isFull(this.e.geo.crop)) { toast('Already showing the full original'); return; }
    this.ratio = 'free';
    this._animateCrop({ ...FULL_CROP }, 'Remove crop');
    toast(this.smart ? 'Original restored — “Reapply smart crop” brings the frame back' : 'Original restored', 2200);
  }
  _pickFrame() { this._frames(false); }
  async _frames(autoPickBest) {
    toast('Finding the best frames…', 3000);
    const { Wr, Hr } = geoInfo(this.e.geo, this.W, this.H);
    const sc = Math.min(1, 640 / Math.max(Wr, Hr));
    this.renderer.render(this.e, Math.round(Wr * sc), Math.round(Hr * sc), { neutral: true, crop: FULL });
    const c = makeCanvas(this.renderer.canvas.width, this.renderer.canvas.height);
    c.getContext('2d').drawImage(this.renderer.canvas, 0, 0);
    this.draw();
    let pick;
    if (autoPickBest) {
      const { findFrames } = await import('./vision.js');
      const { aspectsFor } = await import('./frames.js');
      const res = await findFrames(c, aspectsFor(c.width / c.height).slice(0, 1)).catch(() => null);
      pick = res?.list?.[0] || { none: true };
    } else pick = await pickFrame(c, { current: this.e.geo.crop });
    freeCanvas(c);
    $('#toast').classList.remove('show');
    if (!pick) return null;
    if (pick.none) { toast('Already well framed — no better crop found'); return null; }
    this.smart = { crop: pick.crop, applied: true, from: autoPickBest ? 'editor' : 'find', geoKey: geoKeyOf(this.e.geo), at: Date.now() };
    this.ratio = 'free';
    this._animateCrop(pick.crop, autoPickBest ? 'Smart crop' : `Smart crop · ${pick.label}`);
    return pick;
  }

  _rn() {
    const id = this.ratio;
    if (id === 'free') return null;
    const { Wr, Hr } = geoInfo(this.e.geo, this.W, this.H);
    const px = id === 'orig' ? Wr / Hr : RATIOS.find(r => r[0] === id)[2];
    return (px * Hr) / Wr;
  }
  _applyRatio() {
    const rn = this._rn();
    if (!rn) return;
    const c = this.e.geo.crop, cx = c.x + c.w / 2, cy = c.y + c.h / 2;
    let w = rn >= 1 ? 1 : rn, h = w / rn;
    if (h > 1) { h = 1; w = rn; }
    this.e.geo.crop = { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h };
    this.commit(`Crop ${this.ratio}`);
  }

  // Framing engine on the straightened full frame (Auto crop), or its horizon
  // estimate (Auto level).
  async _autoCrop(levelOnly) {
    toast(levelOnly ? 'Finding the horizon…' : 'Finding the best crop…', 2500);
    const { Wr, Hr } = geoInfo(this.e.geo, this.W, this.H);
    const s = Math.min(1, 640 / Math.max(Wr, Hr));
    const w = Math.round(Wr * s), h = Math.round(Hr * s);
    this.renderer.render(this.e, w, h, { neutral: true, crop: FULL });
    const c = makeCanvas(w, h);
    c.getContext('2d').drawImage(this.renderer.canvas, 0, 0);
    const cur = this.e.geo.crop, rn = this._rn();
    const pixA = rn ? (rn * Wr) / Hr : (cur.w * Wr) / (cur.h * Hr);
    const res = await analyzeStill(c, { cropA: pixA, current: cur }).catch(() => null);
    freeCanvas(c);
    this.draw();
    if (levelOnly) {
      const a = res?.horizon;
      if (!a || a.strength < 3 || Math.abs(a.angle) < 0.3 || Math.abs(a.angle) > 15) { toast('No clear horizon to level against'); return; }
      this.e.geo.straighten = clamp(+(this.e.geo.straighten - a.angle).toFixed(1), -45, 45);
      this.commit('Auto level'); this.setTab('crop');
      toast(`Levelled by ${(-a.angle).toFixed(1)}°`);
      return;
    }
    if (!res?.crop) { toast('No clear subject found — try cropping by hand'); return; }
    this.e.geo.crop = res.crop;
    this.commit('Auto crop');
    this.setTab('crop');
    toast('Auto-cropped with the framing engine');
  }

  _placeCrop() {
    const cr = this.canvas.getBoundingClientRect(), st = $('#ed-stage').getBoundingClientRect();
    Object.assign(this.cropEl.style, { left: `${cr.left - st.left}px`, top: `${cr.top - st.top}px`, width: `${cr.width}px`, height: `${cr.height}px` });
    const c = this.drag?.cur || this.e.geo.crop;
    Object.assign(this.box.style, { left: `${c.x * cr.width}px`, top: `${c.y * cr.height}px`, width: `${c.w * cr.width}px`, height: `${c.h * cr.height}px` });
  }

  _bindCrop() {
    const MIN = 0.08, ptrs = new Map();
    // two fingers on the box: pinch to resize (keeping its shape) and move
    const pinchMove = () => {
      const p = this.pinchC, [a, b] = [...ptrs.values()], st = p.start;
      const k = Math.hypot(a.x - b.x, a.y - b.y) / p.d;
      let w = st.w * k, h = st.h * k;
      const lim = Math.min(1 / w, 1 / h, 1); if (lim < 1) { w *= lim; h *= lim; }
      if (w < MIN || h < MIN) { const u = Math.max(MIN / w, MIN / h); w *= u; h *= u; }
      const cx = st.x + st.w / 2 + ((a.x + b.x) / 2 - p.m.x) / p.r.width, cy = st.y + st.h / 2 + ((a.y + b.y) / 2 - p.m.y) / p.r.height;
      this.drag = { cur: { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h }, pinch: true };
      this._placeCrop();
    };
    this.box.addEventListener('pointerdown', ev => {
      ptrs.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (ptrs.size === 2) {
        ev.preventDefault();
        this.box.setPointerCapture(ev.pointerId);
        const [a, b] = [...ptrs.values()];
        this.pinchC = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, start: { ...(this.drag?.cur || this.e.geo.crop) }, r: this.cropEl.getBoundingClientRect() };
        return;
      }
    }, true);
    this.box.addEventListener('pointermove', ev => {
      if (!ptrs.has(ev.pointerId)) return;
      ptrs.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (this.pinchC && ptrs.size >= 2) { ev.stopImmediatePropagation(); pinchMove(); }
    }, true);
    const lift = ev => {
      ptrs.delete(ev.pointerId);
      if (this.pinchC && ptrs.size < 2) {
        this.pinchC = null;
        if (this.drag?.pinch) { this.e.geo.crop = this.drag.cur; this.drag = null; this.ratio = this.ratio === 'free' ? 'free' : this.ratio; this.commit('Crop'); this._placeCrop(); }
        ev.stopImmediatePropagation();
      }
    };
    this.box.addEventListener('pointerup', lift, true);
    this.box.addEventListener('pointercancel', lift, true);
    this.box.addEventListener('pointerdown', ev => {
      if (this.pinchC) return;
      ev.preventDefault();
      const mode = ev.target.dataset.h || 'move';
      if (this.ratio !== 'free' && mode.length === 1) return;
      const r = this.cropEl.getBoundingClientRect();
      this.drag = { mode, r, sx: ev.clientX, sy: ev.clientY, start: { ...this.e.geo.crop }, cur: { ...this.e.geo.crop } };
      this.box.setPointerCapture(ev.pointerId);
    });
    this.box.addEventListener('pointermove', ev => {
      const d = this.drag;
      if (!d) return;
      const dx = (ev.clientX - d.sx) / d.r.width, dy = (ev.clientY - d.sy) / d.r.height;
      const s = d.start;
      let l = s.x, t = s.y, r = s.x + s.w, b = s.y + s.h;
      const rn = this._rn();
      if (d.mode === 'move') {
        d.cur = { x: clamp(s.x + dx, 0, 1 - s.w), y: clamp(s.y + dy, 0, 1 - s.h), w: s.w, h: s.h };
      } else if (rn) {
        const dirX = d.mode.includes('e') ? 1 : -1, dirY = d.mode.includes('s') ? 1 : -1;
        const ax = dirX > 0 ? l : r, ay = dirY > 0 ? t : b;
        const px = (dirX > 0 ? r : l) + dx, py = (dirY > 0 ? b : t) + dy;
        let w = Math.max(Math.abs(px - ax), Math.abs(py - ay) * rn);
        w = Math.max(MIN, Math.min(w, dirX > 0 ? 1 - ax : ax, (dirY > 0 ? 1 - ay : ay) * rn));
        const h = w / rn;
        d.cur = { x: dirX > 0 ? ax : ax - w, y: dirY > 0 ? ay : ay - h, w, h };
      } else {
        if (d.mode.includes('w')) l = clamp(l + dx, 0, r - MIN);
        if (d.mode.includes('e')) r = clamp(r + dx, l + MIN, 1);
        if (d.mode.includes('n')) t = clamp(t + dy, 0, b - MIN);
        if (d.mode.includes('s')) b = clamp(b + dy, t + MIN, 1);
        d.cur = { x: l, y: t, w: r - l, h: b - t };
      }
      this._placeCrop();
    });
    const end = () => {
      if (!this.drag) return;
      this.e.geo.crop = this.drag.cur;
      this.drag = null;
      this.commit('Crop');
      this._placeCrop();
    };
    this.box.addEventListener('pointerup', end);
    this.box.addEventListener('pointercancel', end);
  }

  // ---------- compare ----------
  _bindCompare() {
    const on = () => { if (this.tab === 'crop' || this.tab === 'masks') return; this.comparing = true; $('#ed-label').hidden = false; this.draw(); };
    const off = () => { if (!this.comparing) return; this.comparing = false; $('#ed-label').hidden = true; this.draw(); };
    const btn = $('#ed-compare');
    btn.addEventListener('pointerdown', e => { e.preventDefault(); on(); });
    for (const t of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(t, off);
    let timer = 0;
    this.canvas.addEventListener('pointerdown', () => { timer = setTimeout(on, 220); });
    for (const t of ['pointerup', 'pointercancel', 'pointerleave']) this.canvas.addEventListener(t, () => { clearTimeout(timer); off(); });
    this.canvas.addEventListener('contextmenu', e => e.preventDefault());
  }

  // ---------- preset thumbnails ----------
  async _makePresetThumbs() {
    if (!this.small) return; // editor closed while opening
    const size = 128, rec = this.rec;
    const e = structuredClone(this.e);
    e.border = 'none'; e.masks = []; e.bokeh = 0; e.bgExp = 0;
    const [iw, ih] = outputSize(e.geo, this.small.width, this.small.height);
    const s = Math.min(iw, ih), c = e.geo.crop;
    e.geo.crop = { x: c.x + (c.w * (1 - s / iw)) / 2, y: c.y + (c.h * (1 - s / ih)) / 2, w: (c.w * s) / iw, h: (c.h * s) / ih };
    const jobs = [
      ...this.custom.map(p => ['c:' + p.id, applyLook(structuredClone(e), p.look)]),
      ...PRESETS.map(p => [p.id, { ...e, preset: p.id, strength: 100 }]),
    ];
    await withShared(async r => {
      r.setImage(this.small, this.small.width, this.small.height);
      for (const [id, ed] of jobs) {
        if (this.rec !== rec || !this.small) break;
        try {
          await r.setLut(ed.preset);
          r.render(ed, size, size);
          const t = makeCanvas(size, size);
          t.getContext('2d').drawImage(r.canvas, 0, 0);
          this.thumbs.set(id, t);
          const slot = $(`.preset[data-id="${CSS.escape(id)}"] canvas`, this.tool);
          if (slot) slot.replaceWith(cloneCanvas(t));
        } catch { /* missing LUT: leave blank */ }
      }
      r.releaseImage();
    });
  }
}

function cloneCanvas(src) {
  const c = makeCanvas(src.width, src.height);
  c.getContext('2d').drawImage(src, 0, 0);
  return c;
}

function lumaHistogram(c) {
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data, h = new Array(64).fill(0);
  for (let i = 0; i < d.length; i += 4) h[Math.min(63, (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) >> 2)]++;
  return h;
}

// Segmentation result → canvas with the mask in RGB (R is what the shader reads).
function maskCanvas({ w, h, data }) {
  const c = makeCanvas(w, h), g = c.getContext('2d'), img = g.createImageData(w, h);
  for (let i = 0; i < data.length; i++) { const v = data[i]; img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = 255; }
  g.putImageData(img, 0, 0);
  return c;
}

Object.assign(Editor.prototype, creativeMethods);
