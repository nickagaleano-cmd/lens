// Main-thread side of smart framing: turns the worker's suggested crops into
// a calm, gliding box and one clear hint. Geometry is in view units
// (x ∈ [0, A], y ∈ [0, 1], A = viewfinder width / height).
import { iou } from './score.js';

const OMEGA = 16;          // spring stiffness: settles in ~250 ms, no overshoot
const KEYS = ['x', 'y', 'w', 'h'];

export class Framer {
  constructor() { this.bias = null; this.reset(); }
  reset() {
    this.target = null; this.raw = null; this.shown = null; this.vel = { x: 0, y: 0, w: 0, h: 0 };
    this.pending = null; this.lastSeen = 0; this.manual = null;
    this.hint = null; this.pendingHint = null; this.pendingSince = 0;
    this.kind = null; this.resolved = null; this.alignedSince = 0; this.alignT = 0;
  }

  // Your pinch adjustment, remembered as a scale + offset relative to the auto frame.
  applyBias(c) {
    const b = this.bias;
    if (!b) return c;
    const h = c.h * b.s, w = c.w * b.s;
    return { x: c.x + c.w / 2 + b.dx * c.h - w / 2, y: c.y + c.h / 2 + b.dy * c.h - h / 2, w, h };
  }
  learnBias(adj) {
    const r = this.raw;
    if (!r) return null;
    const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
    this.bias = {
      s: clamp(adj.h / r.h, 0.5, 1.6),
      dx: clamp((adj.x + adj.w / 2 - (r.x + r.w / 2)) / r.h, -0.5, 0.5),
      dy: clamp((adj.y + adj.h / 2 - (r.y + r.h / 2)) / r.h, -0.5, 0.5),
    };
    return this.bias;
  }

  // res: worker frame result. While the phone moves fast we hold the box still
  // instead of chasing every frame; big jumps must repeat before we follow them.
  update(res, A, now, { moving = false } = {}) {
    this.A = A;
    if (this.manual) return;
    if (!res?.crop) {
      if (now - this.lastSeen > 900) { this.target = null; this.raw = null; this.kind = null; }
      return;
    }
    this.lastSeen = now;
    this.kind = res.kind; this.resolved = res.resolved;
    if (moving && this.target) return;
    this.raw = { ...res.crop };
    const c = this.applyBias(res.crop);
    const t = this.target;
    if (!t) { this.target = { x: c.x, y: c.y, w: c.w, h: c.h }; this.pending = null; return; }
    if (iou(c, t) > 0.55) {
      this.pending = null;
      // dead-band, then blend: small wobbles in detection don't move the box
      if (Math.max(Math.abs(c.x - t.x), Math.abs(c.y - t.y), Math.abs(c.h - t.h)) < 0.012) return;
      for (const k of KEYS) t[k] += (c[k] - t[k]) * 0.6;
      return;
    }
    // A different framing entirely: only switch once it shows up twice in a row.
    if (this.pending && iou(this.pending, c) > 0.6) { this.target = { x: c.x, y: c.y, w: c.w, h: c.h }; this.pending = null; }
    else this.pending = { ...c };
  }

  // Every animation frame: critically damped spring toward the target.
  step(dt, now, ctx) {
    this.ctx = ctx;
    const t = this.manual || this.target;
    if (!t) {
      if (this.shown) { this.shown.a -= dt * 4; if (this.shown.a <= 0) this.shown = null; }
      this.alignedSince = 0; this.alignT = 0;
      this._setHint(ctx.dark ? { key: 'dark', text: 'Too dark to frame — find some light', icon: 'sun', muted: true } : null, now);
      return;
    }
    if (!this.shown) { this.shown = { ...t, a: 0 }; this.vel = { x: 0, y: 0, w: 0, h: 0 }; }
    const s = this.shown;
    // sub-step for stability on slow frames
    const n = Math.ceil(dt / (1 / 120)), h = dt / n;
    for (let i = 0; i < n; i++) for (const k of KEYS) {
      const v = this.vel[k] + (OMEGA * OMEGA * (t[k] - s[k]) - 2 * OMEGA * this.vel[k]) * h;
      this.vel[k] = v; s[k] += v * h;
    }
    s.a = Math.min(1, s.a + dt * 4);
    const al = this.aligned;
    if (al && !this.alignedSince) this.alignedSince = now;
    if (!al) this.alignedSince = 0;
    this.alignT = Math.min(1, Math.max(0, this.alignT + (al ? dt : -dt) / 0.25));
    this._setHint(this._computeHint(), now);
  }

  get tilt() { const c = this.ctx; return c?.levelKnown ? Math.abs(c.roll) : 0; }
  // how well the view matches the suggested frame (0–1), for AUTO's score
  get fit() { const t = this.target; return t ? iou(t, { x: 0, y: 0, w: this.A, h: 1 }) : 0; }
  get aligned() {
    const t = this.manual || this.target;
    if (!t || this.manual) return false;
    const levelOK = this.resolved !== 'landscape' || this.tilt < 1.5;
    return levelOK && iou(t, { x: 0, y: 0, w: this.A, h: 1 }) > 0.86;
  }

  _computeHint() {
    const c = this.manual || this.target, A = this.A, ctx = this.ctx || {};
    if (this.manual) return { key: 'adj', text: 'Pinch to resize and move', icon: 'frame', muted: true };
    if (ctx.moving) return { key: 'still', text: 'Hold still', icon: 'hand' };
    const land = this.resolved === 'landscape';
    const opts = [];
    if (ctx.levelKnown && this.tilt > (land ? 1.5 : 4)) opts.push({ m: this.tilt / (land ? 6 : 12), key: 'lvl', text: 'Level the phone', icon: 'level' });
    if (this.aligned && !opts.length) return { key: 'ok', text: 'Looks good — shoot', icon: 'check', ok: true };
    const dx = (c.x + c.w / 2 - A / 2) / A, dy = c.y + c.h / 2 - 0.5, ds = c.h;
    if (!land) {
      if (ds < 0.9) opts.push({ m: (1 - ds) * 1.2, key: 'zin', text: 'Zoom in', icon: 'zoomIn' });
      if (ds > 1.08) opts.push({ m: (ds - 1) * 1.2, key: 'zout', text: ctx.zoom > 1.05 ? 'Zoom out' : 'Step back', icon: 'zoomOut' });
      if (Math.abs(dx) > 0.05) opts.push({ m: Math.abs(dx) * 1.5, key: dx < 0 ? 'l' : 'r', text: dx < 0 ? 'Move left' : 'Move right', icon: dx < 0 ? 'arrowL' : 'arrowR' });
    }
    if (Math.abs(dy) > 0.05) {
      const up = dy < 0;
      opts.push({ m: Math.abs(dy) * 1.4, key: up ? 'u' : 'd', text: land ? (up ? 'Tilt up — horizon on a third' : 'Tilt down — horizon on a third') : up ? 'Tilt up' : 'Tilt down', icon: up ? 'arrowU' : 'arrowD' });
    }
    opts.sort((a, b) => b.m - a.m);
    return opts[0] || { key: 'ok', text: 'Almost there', icon: 'check', ok: true };
  }
  // A new hint must hold for 350 ms before it replaces the old one.
  _setHint(h, now) {
    const key = h?.key ?? null;
    if (key === (this.hint?.key ?? null)) { this.pendingHint = null; this.hint = h; return; }
    if (this.pendingHint?.key !== key) { this.pendingHint = h || { key: null }; this.pendingSince = now; return; }
    if (now - this.pendingSince > 350) { this.hint = h; this.pendingHint = null; }
  }

  // The view itself changed (zoom/pan): move every box so it stays on the same content.
  remap(fn) {
    for (const k of ['target', 'raw', 'pending', 'shown', 'manual']) if (this[k]) Object.assign(this[k], fn(this[k]));
  }
}
