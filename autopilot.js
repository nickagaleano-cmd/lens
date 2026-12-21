// AUTO mode's decision-maker. It turns the per-frame scene guesses from the
// vision worker into one steady scene type, checks every condition for a good
// shot (framing, light, focus, steadiness, open eyes…), and says in plain
// words what it's waiting for. No DOM here: app.js feeds it and acts on it.
import { SCENE_MODE, SCENE_TYPES } from './score.js';

const PEOPLE = new Set(['person', 'couple', 'group']);
export const CONF_MIN = 0.5;     // below this, AUTO never shoots on its own
const ARM_MS = 650;              // countdown ring before the shutter fires
const STEADY_MS = 500;           // phone still for this long
const UNSURE_MS = 5000;          // not confident after this long → "Tap to shoot"
const SHARP_MIN = 14;            // detail floor on the analysis grid (blur / no focus)

export function sceneName(type, count) {
  if (type === 'person') return '1 person';
  if (type === 'couple') return '2 people';
  if (type === 'group') return `${Math.max(3, count || 3)} people`;
  return { street: 'Street', pet: 'Pet', food: 'Food', object: 'Object', landscape: 'Landscape', architecture: 'Architecture' }[type] || '';
}

export class AutoPilot {
  constructor() { this.reset(0); }

  reset(now = performance.now()) {
    this.ema = Object.fromEntries(SCENE_TYPES.map(t => [t, 0]));
    this.type = 'none'; this.conf = 0; this.count = 0;
    this.cand = null; this.candN = 0;
    this.since = now; this.lockedAt = 0;
    this.sharp = []; this.res = null;
    this.armedAt = 0; this.cancelUntil = 0;
    this.coolUntil = 0; this.shot = null; this.needChange = false;
    this.flash = null; // short message after a shot / rejection
    this.eyes = null; this.decision = null; this.frames = 0;
  }

  // One analysed frame (worker result with .scene).
  observe(res, now) {
    if (!res?.scene) return;
    this.res = res; this.frames++;
    const sc = res.scene.scores;
    for (const k of SCENE_TYPES) this.ema[k] += 0.35 * ((sc[k] ?? 0) - this.ema[k]);
    const order = SCENE_TYPES.slice().sort((a, b) => this.ema[b] - this.ema[a]);
    const top = order[0], tv = this.ema[top], sv = this.ema[order[1]];
    const want = tv < 0.15 ? 'none' : top;
    // hysteresis: a new type must lead for 3 frames (2 when nothing is locked yet)
    if (want === this.type) { this.cand = null; this.candN = 0; }
    else {
      this.candN = this.cand === want ? this.candN + 1 : 1; this.cand = want;
      if (this.candN >= (this.type === 'none' ? 2 : 3)) {
        this.type = want; this.cand = null; this.candN = 0; this.lockedAt = now; this.sharp = []; this.eyes = null;
        if (this.needChange && this.shot && this.shot.type !== want) this.needChange = false;
      }
    }
    this.conf = this.type === 'none' ? 0 : Math.round(Math.min(1, this.ema[this.type] * Math.min(1, Math.max(0.6, 0.6 + (tv - sv) * 1.6))) * 100) / 100;
    if (PEOPLE.has(this.type) || this.type === 'street') this.count = res.scene.count || this.count;
    // tilt seen over the last ~4 s (median), so one odd frame can't skew the straighten
    const h = res.horizon;
    this.tilts = (this.tilts || []).filter(q => now - q.t < 4000);
    this.tilts.push({ t: now, hz: h?.line && h.strength > 3 ? h.angle : null, v: res.vTilt ?? null });
    if (res.sharp != null) {
      this.sharp.push({ t: now, v: res.sharp });
      while (this.sharp.length && now - this.sharp[0].t > 3000) this.sharp.shift();
    }
  }

  // Degrees to rotate a photo of this scene so it comes out level (0 = leave it).
  straighten(type = this.type) {
    const med = a => (a.length ? a.slice().sort((p, q) => p - q)[a.length >> 1] : null);
    const q = this.tilts || [];
    if (type === 'landscape') { const a = q.map(x => x.hz).filter(v => v != null); const m = a.length >= 2 ? med(a) : null; return m != null && Math.abs(m) > 0.3 && Math.abs(m) < 10 ? +(-m).toFixed(1) : 0; }
    if (type === 'architecture') { const a = q.map(x => x.v).filter(v => v != null); const m = a.length >= 2 ? med(a) : null; return m != null && Math.abs(m) > 0.3 && Math.abs(m) < 8 ? +(-m).toFixed(1) : 0; }
    return 0;
  }

  // The framing mode the worker should compose for.
  mode() { return this.type === 'none' ? 'auto' : SCENE_MODE[this.type]; }
  get people() { return PEOPLE.has(this.type); }
  wantsEyes() { return this.people; }

  // c: live context from the camera. Returns the decision (also kept for the debug panel).
  decide(c) {
    const now = c.now, r = this.res, type = this.type;
    const sharpRef = Math.max(SHARP_MIN, ...this.sharp.map(s => s.v));
    const sharpNow = r?.sharp ?? 0;
    const eyesFresh = this.eyes && now - this.eyes.t < 900;
    const G = [];
    const gate = (id, ok, why, info = '') => G.push({ id, ok, why, info });
    gate('ai', !c.broken, 'Auto paused');
    gate('subject', type !== 'none' && !!c.target, type === 'none' ? 'Looking for a subject…' : 'Finding the subject…');
    gate('confident', this.conf >= CONF_MIN, 'Not sure what this is yet', this.conf.toFixed(2));
    gate('light', c.luma >= 28 && c.luma <= 232 && (c.clipHi ?? 0) < 0.3, c.luma < 28 ? 'Too dark — find some light' : 'Too bright', `luma ${Math.round(c.luma)}`);
    gate('framed', c.aligned && !c.zooming, c.zooming ? 'Zooming…' : c.zoomLimit ? c.zoomLimit : 'Framing…');
    if (this.people && this.count >= 2) gate('everyone', c.allIn !== false, 'Fit everyone in');
    const levelNeed = type === 'landscape' || type === 'architecture';
    gate('level', !levelNeed || !c.levelKnown || Math.abs(c.roll) < 1.5, 'Level the phone', c.levelKnown ? `${c.roll.toFixed(1)}°` : 'n/a');
    if (type === 'architecture') gate('upright', !c.levelKnown || Math.abs(c.pitch) < 8, 'Hold the phone upright — keeps lines straight', c.levelKnown ? `${c.pitch.toFixed(0)}°` : 'n/a');
    gate('steady', c.steadyMs >= STEADY_MS, 'Hold still', `${Math.round(Math.min(c.steadyMs, 9999))} ms`);
    const stillMax = type === 'pet' ? 2.5 : this.people ? 4 : 6;
    gate('still', (r?.motion ?? 99) < stillMax, type === 'pet' ? 'Waiting for a still moment' : 'Waiting for less movement', `motion ${(r?.motion ?? 0).toFixed(1)}`);
    gate('focus', sharpNow >= SHARP_MIN && sharpNow >= 0.55 * sharpRef, sharpNow < SHARP_MIN ? 'Too blurry — hold still' : 'Focusing…', `${sharpNow}/${Math.round(sharpRef)}`);
    if (this.wantsEyes()) {
      const unknown = !c.aiReady;
      gate('eyes', unknown || (eyesFresh && (this.eyes.faces === 0 || this.eyes.open >= 0.5)), eyesFresh ? 'Waiting for open eyes' : 'Checking eyes…', eyesFresh ? (this.eyes.faces ? `open ${this.eyes.open.toFixed(2)}` : 'no face') : unknown ? 'AI off' : '…');
    }
    const fresh = !this.needChange;
    gate('ready', now >= this.coolUntil && fresh && now >= this.cancelUntil, now < this.cancelUntil ? 'Cancelled — tap to shoot' : fresh ? 'Just shot' : 'Waiting for a new moment');

    const fail = G.find(g => !g.ok);
    const unsure = (type === 'none' || this.conf < CONF_MIN) && now - this.since > UNSURE_MS;
    let p = 0, fire = false;
    if (!fail && c.autoShoot && !c.busy) {
      if (!this.armedAt) this.armedAt = now;
      p = Math.min(1, (now - this.armedAt) / ARM_MS);
      if (p >= 1) { fire = true; this.armedAt = 0; }
    } else this.armedAt = 0;

    // the label: what AUTO sees · what it's doing
    const name = sceneName(type, this.count);
    let text, ok = false;
    if (this.flash && now < this.flash.until) { text = this.flash.text; ok = !!this.flash.ok; }
    else if (c.broken) text = 'Tap to shoot';
    else if (unsure && (!fail || ['subject', 'confident'].includes(fail.id))) text = 'Tap to shoot';
    else if (!fail) text = c.autoShoot ? 'Hold still' : `${name} · ready — tap to shoot`, ok = !c.autoShoot;
    else if (fail.id === 'steady' || fail.id === 'light' || fail.id === 'subject') text = fail.why;
    else if (fail.id === 'framed') text = `${name} · ${fail.why.charAt(0).toLowerCase()}${fail.why.slice(1)}`;
    else if (fail.id === 'ready' && !c.autoShoot) text = `${name} · tap to shoot`;
    else text = name ? `${name} · ${fail.why.charAt(0).toLowerCase()}${fail.why.slice(1)}` : fail.why;
    this.decision = { gates: G, fail: fail?.id || null, why: fail?.why || (fire ? 'shooting' : p ? 'counting down' : c.autoShoot ? 'ready' : 'ready — auto-shoot off'), p, fire, text, ok, unsure };
    return this.decision;
  }

  // Events from the camera.
  cancelArm(now) { this.armedAt = 0; this.cancelUntil = now + 2500; }
  onShot(now, info) {
    this.shot = { t: now, type: this.type, ...info };
    this.needChange = true; this.coolUntil = now + 2500;
    this.flash = { text: 'Captured ✓', ok: true, until: now + 1600 };
  }
  onReject(now, why) { this.coolUntil = now + 900; this.flash = { text: why, until: now + 1800 }; }
  onUndo(now) { this.needChange = false; this.coolUntil = now + 1200; this.flash = { text: 'Removed — still watching', until: now + 1500 }; }
  // something changed since the last shot (phone moved, subject moved): a new moment
  sceneMoved(now, why) { if (this.needChange && why && now - (this.shot?.t ?? 0) > 1500) this.needChange = false; }
}
