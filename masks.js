// Local-adjustment masks: brush, radial and linear. Mask geometry lives in
// source-image uv space (pre-crop/rotate), so masks stay put when you re-crop.
import { $, clamp, uid } from './util.js';
import { geoAffine, srcToOut, geoInfo, MASK_ADJ } from './gl.js';

export function newMask(type) {
  const m = { id: uid(), type, invert: false, adj: Object.fromEntries(MASK_ADJ.map(k => [k, 0])) };
  if (type === 'radial') m.radial = { cx: 0.5, cy: 0.45, rx: 0.22, ry: 0.28, rot: 0, feather: 0.5 };
  if (type === 'linear') m.linear = { x0: 0.5, y0: 0.05, x1: 0.5, y1: 0.5 };
  if (type === 'brush') m.strokes = [];
  // sensible starting adjustments so the mask is visible straight away
  if (type === 'linear') m.adj.exposure = -25;
  else m.adj.exposure = 20;
  return m;
}

const NS = 'http://www.w3.org/2000/svg';

export class MaskOverlay {
  constructor(editor) {
    this.ed = editor;
    this.svg = $('#ed-mask');
    this.brushSize = 36; // screen px radius
    this.erase = false;
    this._bind();
  }
  get mask() { return this.ed.e.masks[this.ed.maskIdx]; }
  // SVG elements have no .hidden property (it's HTML-only), so use the attribute.
  hide() { this.svg.toggleAttribute('hidden', true); }

  // Geometry helpers between screen (px in the canvas box) and source uv.
  _map() {
    const ed = this.ed, r = ed.canvas.getBoundingClientRect(), st = $('#ed-stage').getBoundingClientRect();
    const aff = geoAffine(ed.e.geo, ed.W, ed.H);
    const toScreen = (sx, sy) => { const [u, v] = srcToOut(aff, sx, sy); return [u * r.width, v * r.height]; };
    const fromScreen = (x, y) => { const u = x / r.width, v = y / r.height; return [aff[0] * u + aff[2] * v + aff[4], aff[1] * u + aff[3] * v + aff[5]]; };
    const { Wr, k } = geoInfo(ed.e.geo, ed.W, ed.H);
    const srcPxPerScreen = (ed.e.geo.crop.w * Wr) / k / r.width;
    return { r, st, toScreen, fromScreen, aspect: ed.W / ed.H, srcPxPerScreen };
  }

  place() {
    const m = this.mask, svg = this.svg;
    if (!m) { this.hide(); return; }
    const { r, st, toScreen, aspect } = this._map();
    svg.toggleAttribute('hidden', false);
    Object.assign(svg.style, { left: `${r.left - st.left}px`, top: `${r.top - st.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    svg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
    svg.classList.toggle('brushing', m.type === 'brush');
    svg.replaceChildren();
    const el = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); svg.append(e); return e; };
    const handle = (x, y, h) => el('circle', { cx: x, cy: y, r: 11, class: 'mh', 'data-h': h });
    if (m.type === 'radial') {
      const q = m.radial;
      for (const [s, cls] of [[1, 'ml'], [1 - q.feather, 'ml dash']]) {
        const pts = [];
        for (let i = 0; i <= 48; i++) {
          const t = (i / 48) * Math.PI * 2;
          pts.push(toScreen(q.cx + (q.rx * s * Math.cos(t)) / aspect, q.cy + q.ry * s * Math.sin(t)).join(','));
        }
        el('polyline', { points: pts.join(' '), class: cls });
      }
      handle(...toScreen(q.cx, q.cy), 'c');
      handle(...toScreen(q.cx + q.rx / aspect, q.cy), 'rx');
      handle(...toScreen(q.cx, q.cy - q.ry), 'ry');
    } else if (m.type === 'linear') {
      const q = m.linear, a = toScreen(q.x0, q.y0), b = toScreen(q.x1, q.y1);
      const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1, nx = -dy / len, ny = dx / len, L = Math.hypot(r.width, r.height);
      for (const [p, cls] of [[a, 'ml'], [b, 'ml dash']]) el('line', { x1: p[0] - nx * L, y1: p[1] - ny * L, x2: p[0] + nx * L, y2: p[1] + ny * L, class: cls });
      el('line', { x1: a[0], y1: a[1], x2: b[0], y2: b[1], class: 'ml thin' });
      handle(...a, 'p0'); handle(...b, 'p1');
    }
  }

  _bind() {
    const svg = this.svg;
    let drag = null;
    const local = e => { const r = svg.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    svg.addEventListener('pointerdown', e => {
      const m = this.mask;
      if (!m) return;
      e.preventDefault();
      svg.setPointerCapture(e.pointerId);
      const { fromScreen, srcPxPerScreen } = this._map();
      const [x, y] = local(e);
      const h = e.target.dataset?.h;
      if (m.type === 'brush') {
        const [sx, sy] = fromScreen(x, y);
        const stroke = { pts: [[sx, sy]], r: (this.brushSize * srcPxPerScreen) / this.ed.H, soft: 0.5, erase: this.erase };
        m.strokes.push(stroke);
        drag = { brush: stroke };
        this.ed.showMask = true; this.ed.draw();
        return;
      }
      if (!h) return;
      const [sx, sy] = fromScreen(x, y);
      drag = { h, sx, sy, start: structuredClone(m.radial || m.linear) };
      this.ed.showMask = true; this.ed.draw();
    });
    svg.addEventListener('pointermove', e => {
      if (!drag) return;
      const m = this.mask, { fromScreen, aspect } = this._map();
      const [sx, sy] = fromScreen(...local(e));
      if (drag.brush) {
        const last = drag.brush.pts[drag.brush.pts.length - 1];
        if (Math.hypot(sx - last[0], sy - last[1]) > drag.brush.r * 0.25) { drag.brush.pts.push([+sx.toFixed(4), +sy.toFixed(4)]); this.ed.draw(); }
        return;
      }
      if (m.type === 'radial') {
        const q = m.radial;
        if (drag.h === 'c') { q.cx = clamp(drag.start.cx + sx - drag.sx, -0.2, 1.2); q.cy = clamp(drag.start.cy + sy - drag.sy, -0.2, 1.2); }
        else { const d = Math.hypot((sx - q.cx) * aspect, sy - q.cy); q[drag.h] = clamp(d, 0.02, 2); }
      } else {
        const q = m.linear;
        if (drag.h === 'p0') { q.x0 = sx; q.y0 = sy; } else { q.x1 = sx; q.y1 = sy; }
      }
      this.place(); this.ed.draw();
    });
    const up = () => {
      if (!drag) return;
      const label = drag.brush ? (drag.brush.erase ? 'Brush erase' : 'Brush') : this.mask.type === 'radial' ? 'Radial mask' : 'Linear mask';
      drag = null;
      this.ed.showMask = false;
      this.ed.commit(label);
      this.ed.draw();
    };
    svg.addEventListener('pointerup', up);
    svg.addEventListener('pointercancel', up);
  }
}
