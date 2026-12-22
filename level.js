// The level: a thin split line that follows the horizon while the phone is
// a little crooked (1–10°), snaps flat and turns yellow when level, then fades
// away. Pointing straight down (top-down shots) it becomes two crosshairs that
// merge when the phone is flat. Sensors are smoothed with a one-euro filter:
// steady when you hold still, quick when you turn the phone.

const D = 180 / Math.PI;
const SHOW_MAX = 10, LEVEL_IN = 1, LEVEL_OUT = 1.4; // degrees
const FADE_AFTER = 1000;                             // ms the yellow "level" stays up

// One-euro filter (Casiez et al.): the cutoff rises with speed, so slow drift is
// smoothed hard (no jitter) and fast turns follow without lag.
class OneEuro {
  constructor(minCut = 0.9, beta = 0.6, dCut = 1.2) { Object.assign(this, { minCut, beta, dCut, x: null, dx: 0, t: 0 }); }
  static a(cut, dt) { const r = 2 * Math.PI * cut * dt; return r / (r + 1); }
  filter(v, t) {
    if (this.x == null) { this.x = v; this.t = t; return v; }
    const dt = Math.max(1e-3, Math.min(0.2, (t - this.t) / 1000)); this.t = t;
    const d = (v - this.x) / dt;
    this.dx += OneEuro.a(this.dCut, dt) * (d - this.dx);
    this.x += OneEuro.a(this.minCut + this.beta * Math.abs(this.dx), dt) * (v - this.x);
    return this.x;
  }
  reset() { this.x = null; this.dx = 0; }
}

export class Level {
  constructor(el, { onLevel } = {}) {
    this.el = el; this.onLevel = onLevel;
    el.innerHTML = '<div class="lv-line"><i class="ref l"></i><i class="ref r"></i><div class="lv-bar"><i class="half l"></i><i class="half r"></i></div></div>'
      + '<div class="lv-cross"><i class="cross fixed"></i><i class="cross move"><b></b></i></div>';
    this.line = el.querySelector('.lv-line'); this.bar = el.querySelector('.lv-bar'); this.move = el.querySelector('.cross.move');
    this.f = { x: new OneEuro(), y: new OneEuro(), z: new OneEuro(), b: new OneEuro(0.8, 0.5), g: new OneEuro(0.8, 0.5) };
    this.n = null;               // smoothed gravity direction (device axes, unit length)
    this.ori = null; this.oriAt = 0;
    this.flat = false;           // top-down mode
    this.state = 'hidden';       // hidden | show | level | done (level and faded)
    this.levelAt = 0; this.enabled = true; this.visible = false; this.base = 0; this.a = 0;
    this.roll = 0; this.dev = 99; this.tiltFlat = 90; this.known = false; this.at = 0;
  }

  // accelerationIncludingGravity (m/s²) from devicemotion.
  gravity(g, t) {
    const m = Math.hypot(g.x, g.y, g.z);
    if (!m) return;
    const x = this.f.x.filter(g.x / m, t), y = this.f.y.filter(g.y / m, t), z = this.f.z.filter(g.z / m, t), k = Math.hypot(x, y, z) || 1;
    this.n = { x: x / k, y: y / k, z: z / k }; this.at = t;
    this.update(t);
  }
  // deviceorientation: beta/gamma give a platform-consistent flat tilt (crosshairs).
  orientation(e, t) {
    if (e.beta == null || e.gamma == null) return;
    // only meaningful near flat; |beta| near 180 = screen facing down
    let b = e.beta; if (b > 90) b -= 180; else if (b < -90) b += 180;
    this.ori = { b: this.f.b.filter(b, t), g: this.f.g.filter(e.gamma, t) }; this.oriAt = t;
    if (!this.n || t - this.at > 500) { // no gravity vector from devicemotion: derive one
      const br = this.ori.b / D, gr = this.ori.g / D;
      this.n = { x: -Math.cos(br) * Math.sin(gr), y: Math.sin(br), z: Math.cos(br) * Math.cos(gr) }; this.at = t;
      this.update(t);
    }
  }

  // Angles from the smoothed gravity; screenAngle = the UI's rotation (0 when it's portrait-locked).
  update(t, screenAngle = this.screenAngle || 0) {
    const n = this.n;
    if (!n) return;
    this.tiltFlat = Math.acos(Math.min(1, Math.abs(n.z))) * D;           // 0 = lying flat
    this.flat = this.flat ? this.tiltFlat < 40 : this.tiltFlat < 30;     // hysteresis
    // roll in screen terms; ±180° (iOS vs spec gravity sign) is the same line, so fold to ±90°
    let a = Math.atan2(n.x, n.y) * D + screenAngle;
    a = ((a + 90) % 180 + 180) % 180 - 90;
    // held sideways: measure from the nearest landscape/portrait horizon
    const base = Math.abs(a) > 45 ? (a > 0 ? 90 : -90) : 0;
    this.base = base; this.a = a; this.roll = a - base;
    this.known = !this.flat;
    this.dev = this.flat ? this.tiltFlat : Math.abs(this.roll);
    this.at = t;
  }

  // Called every animation frame while the camera is showing.
  render(now, show) {
    const el = this.el;
    show = show && this.enabled && !!this.n && now - this.at < 1500;
    if (!show) { if (this.visible) { this.visible = false; el.classList.remove('on'); } this.state = 'hidden'; return; }
    el.classList.toggle('flat', this.flat);
    const dev = this.dev;
    // shown while 1–10° off; level → snaps flat, yellow + pulse, fades after 1 s; hidden when way off
    if (dev > SHOW_MAX) this.state = 'hidden';
    else if (this.state === 'level' || this.state === 'done') {
      if (dev > LEVEL_OUT) this.state = 'show';
      else if (this.state === 'level' && now - this.levelAt > FADE_AFTER) this.state = 'done';
    } else if (dev < LEVEL_IN) {
      this.state = 'level'; this.levelAt = now;
      el.classList.remove('pulse'); void el.offsetWidth; el.classList.add('pulse');
      if (navigator.userActivation?.hasBeenActive !== false) navigator.vibrate?.(8); this.onLevel?.();
    } else this.state = 'show';
    const on = this.state === 'show' || this.state === 'level', lvl = this.state === 'level' || this.state === 'done';
    if (on !== this.visible) { this.visible = on; el.classList.toggle('on', on); }
    el.classList.toggle('level', lvl);
    if (this.flat) {
      // the moving cross drifts like a bubble (toward the high side); merges when flat
      const fresh = this.ori && now - this.oriAt < 500;
      const gx = fresh ? -this.ori.g : this.n.x * D, gy = fresh ? -this.ori.b : -this.n.y * D;
      const k = 5.5, m = lvl ? 0 : 1, cap = 60;
      const dx = Math.max(-cap, Math.min(cap, gx * k)) * m, dy = Math.max(-cap, Math.min(cap, gy * k)) * m;
      this.move.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
    } else {
      this.line.style.transform = `rotate(${this.base}deg)`;
      this.bar.style.transform = `rotate(${lvl ? 0 : this.roll.toFixed(2)}deg)`;
    }
  }
}
