// Tone-curve editor: RGB master + per-channel. Tap empty space to add a
// point, drag to shape, drag a point off the top/bottom or double-tap it to remove.
import { clamp } from './util.js';
import { curveSamples } from './gl.js';

const CH = [['m', 'RGB', '#f4f4f1'], ['r', 'Red', '#ff5a5a'], ['g', 'Green', '#4ade80'], ['b', 'Blue', '#5a8cff']];

export class CurveEditor {
  // get(): curves object; onChange(): live redraw; onCommit(label)
  constructor({ get, onChange, onCommit, hist }) {
    this.get = get; this.onChange = onChange; this.onCommit = onCommit; this.hist = hist;
    this.ch = 'm';
    this.el = document.createElement('div');
    this.el.className = 'curve-ui';
    const chips = document.createElement('div');
    chips.className = 'opt-row';
    for (const [id, name] of CH) {
      const b = document.createElement('button');
      b.className = 'opt' + (id === this.ch ? ' on' : '');
      b.textContent = name;
      b.onclick = () => { this.ch = id; chips.querySelectorAll('.opt').forEach(x => x.classList.toggle('on', x === b)); this.draw(); };
      chips.append(b);
    }
    const reset = document.createElement('button');
    reset.className = 'opt'; reset.textContent = 'Reset';
    reset.onclick = () => { this.get()[this.ch] = [[0, 0], [1, 1]]; this.onChange(); this.onCommit('Curves reset'); this.draw(); };
    chips.append(reset);
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'curve-canvas';
    this.el.append(this.canvas, chips);
    this._bind();
    requestAnimationFrame(() => this.draw());
  }

  pts() { return this.get()[this.ch]; }
  _size() {
    const w = Math.min(340, (this.el.clientWidth || 340) - 32), h = 150, d = Math.min(devicePixelRatio || 1, 3);
    if (this.canvas.width !== Math.round(w * d)) { this.canvas.width = Math.round(w * d); this.canvas.height = Math.round(h * d); this.canvas.style.width = w + 'px'; this.canvas.style.height = h + 'px'; }
    return { w, h, d };
  }
  draw() {
    const { w, h, d } = this._size(), g = this.canvas.getContext('2d');
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = '#161618'; g.fillRect(0, 0, w, h);
    if (this.hist) {
      const mx = Math.max(...this.hist) || 1;
      g.fillStyle = 'rgba(255,255,255,0.10)';
      g.beginPath(); g.moveTo(0, h);
      this.hist.forEach((v, i) => g.lineTo((i / (this.hist.length - 1)) * w, h - (v / mx) * h * 0.9));
      g.lineTo(w, h); g.fill();
    }
    g.strokeStyle = 'rgba(255,255,255,0.12)'; g.lineWidth = 1;
    for (let i = 1; i < 4; i++) { g.beginPath(); g.moveTo((w * i) / 4, 0); g.lineTo((w * i) / 4, h); g.moveTo(0, (h * i) / 4); g.lineTo(w, (h * i) / 4); g.stroke(); }
    g.beginPath(); g.moveTo(0, h); g.lineTo(w, 0); g.stroke();
    const col = CH.find(c => c[0] === this.ch)[2];
    const s = curveSamples(this.pts(), 128);
    g.strokeStyle = col; g.lineWidth = 2;
    g.beginPath();
    s.forEach((v, i) => { const x = (i / 127) * w, y = (1 - v) * h; i ? g.lineTo(x, y) : g.moveTo(x, y); });
    g.stroke();
    for (const [x, y] of this.pts()) {
      g.fillStyle = '#111'; g.strokeStyle = col; g.lineWidth = 2;
      g.beginPath(); g.arc(x * w, (1 - y) * h, 6, 0, Math.PI * 2); g.fill(); g.stroke();
    }
  }
  _bind() {
    const c = this.canvas;
    let drag = null, lastTap = 0;
    const pos = e => { const r = c.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height, r]; };
    c.addEventListener('pointerdown', e => {
      e.preventDefault();
      const [x, y, r] = pos(e), pts = this.pts();
      let i = pts.findIndex(p => Math.hypot((p[0] - x) * r.width, (p[1] - y) * r.height) < 22);
      const now = performance.now();
      if (i > 0 && i < pts.length - 1 && now - lastTap < 300) { pts.splice(i, 1); this.onChange(); this.onCommit('Curve point removed'); this.draw(); return; }
      lastTap = now;
      if (i < 0) {
        if (pts.length >= 10) return;
        const v = curveSamples(pts, 256)[Math.round(clamp(x, 0, 1) * 255)];
        pts.push([clamp(x, 0.01, 0.99), v]); pts.sort((a, b) => a[0] - b[0]);
        i = pts.findIndex(p => p[0] === clamp(x, 0.01, 0.99));
      }
      drag = { i };
      c.setPointerCapture(e.pointerId);
      this.draw();
    });
    c.addEventListener('pointermove', e => {
      if (!drag) return;
      const [x, y] = pos(e), pts = this.pts(), i = drag.i;
      const end = i === 0 || i === pts.length - 1;
      drag.remove = !end && (y > 1.25 || y < -0.25);
      const lo = i > 0 ? pts[i - 1][0] + 0.02 : 0, hi = i < pts.length - 1 ? pts[i + 1][0] - 0.02 : 1;
      pts[i] = [end ? pts[i][0] : clamp(x, lo, hi), clamp(y, 0, 1)];
      this.onChange(); this.draw();
    });
    const up = () => {
      if (!drag) return;
      if (drag.remove) this.pts().splice(drag.i, 1);
      drag = null;
      this.onChange(); this.onCommit('Curves'); this.draw();
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
  }
}
