// AUTO mode's decision-maker. It turns the per-frame scene guesses from the
// vision worker into one steady scene type, rates the moment 0–100 (framing,
// focus, exposure, steadiness, level, eyes/expression) and shoots at the best
// moment: at 80+, or when the score has peaked (70+) and held for 0.3 s.
// A few hard stops (blur, closed eyes, dark, no subject, moving) always win.
// No DOM here: app.js feeds it and acts on it.
import { SCENE_MODE, SCENE_TYPES } from './score.js';

const PEOPLE = new Set(['person', 'couple', 'group']);
export const CONF_MIN = 0.35;    // below this AUTO doesn't know what it's looking at: never shoots
const STEADY_MS = 500;           // phone still this long = full steadiness marks
const UNSURE_MS = 5000;          // below GOOD (or unsure) this long → "Tap to shoot"
const SHARP_MIN = 14;            // detail floor on the analysis grid (blur / no focus)
export const GREAT = 80, GOOD = 70;
const PEAK_HOLD = 300;           // a 70+ peak that holds (or eases off) this long → shoot
const GREAT_HOLD = 120;          // 80+ for this long → shoot (one stray frame can't fire it)
const clamp01 = v => Math.max(0, Math.min(1, v));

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
    this.cancelUntil = 0; this.score = 0; this.parts = null;
    this.peak = null; this.greatAt = 0; this.goodAt = now; this.history = [];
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
        if (this.needChange && this.shot && this.shot.type !== want) { this.needChange = false; this.newMoment = { t: now, why: `scene ${this.shot.type} → ${want}` }; }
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
    const now = c.now, r = this.res, type = this.type, people = this.people;
    const sharpRef = Math.max(SHARP_MIN, ...this.sharp.map(s => s.v));
    const sharpNow = r?.sharp ?? 0;
    const eyesFresh = this.eyes && now - this.eyes.t < 900;
    const stillMax = type === 'pet' ? 2.5 : people ? 4 : 6, motion = r?.motion ?? 99;
    const levelNeed = (type === 'landscape' || type === 'architecture') && c.levelKnown;

    // ---- the score: each part 0–1, weighted by scene, total 0–100
    const P = {};
    P.framing = clamp01((c.fit - 0.55) / 0.35);
    P.focus = clamp01((sharpNow / sharpRef - 0.45) / 0.45) * (sharpNow >= SHARP_MIN ? 1 : 0.3);
    const L = c.luma, clip = c.clipHi ?? 0;
    P.exposure = (L < 28 ? 0 : L < 70 ? (L - 28) / 42 : L <= 185 ? 1 : L <= 232 ? (232 - L) / 47 : 0) * (1 - clamp01((clip - 0.05) / 0.25));
    P.steady = Math.min(clamp01(c.steadyMs / STEADY_MS), clamp01(1.25 - motion / stillMax));
    P.level = !levelNeed ? 1 : clamp01(1 - (Math.abs(c.roll) - 0.5) / 2.5) * (type === 'architecture' ? clamp01(1 - (Math.abs(c.pitch) - 5) / 10) : 1);
    if (people) {
      const e = this.eyes;
      P.eyes = !c.aiReady ? 0.75 : !eyesFresh ? 0.5 : !e.faces ? 0.7 : clamp01((e.open - 0.45) / 0.35 + 0.15 * (e.smile || 0));
    }
    const W = people ? { framing: 30, focus: 20, exposure: 15, steady: 15, level: 5, eyes: 15 }
      : levelNeed ? { framing: 30, focus: 20, exposure: 20, steady: 15, level: 15 }
        : { framing: 35, focus: 25, exposure: 20, steady: 15, level: 5 };
    let score = 0;
    for (const k in W) score += W[k] * (P[k] ?? 1);
    score *= 0.6 + 0.4 * P.framing;                  // a badly framed shot is never "good enough"
    score *= 0.75 + 0.25 * clamp01(this.conf / 0.8); // less sure of the scene → a little lower
    score = Math.round(score);

    // ---- hard stops: never shoot through these, whatever the score
    const G = [];
    const gate = (id, ok, why, info = '') => G.push({ id, ok, why, info });
    gate('ai', !c.broken, 'Auto paused');
    gate('subject', type !== 'none' && !!c.target, type === 'none' ? 'Looking for a subject…' : 'Finding the subject…');
    gate('confident', this.conf >= CONF_MIN, 'Not sure what this is yet', this.conf.toFixed(2));
    gate('light', L >= 28 && L <= 240 && clip < 0.45, L < 28 ? 'Too dark — find some light' : 'Too bright', `luma ${Math.round(L)}`);
    gate('zoom', !c.zooming, 'Zooming…');
    if (people && this.count >= 2) gate('everyone', c.allIn !== false, 'Fit everyone in');
    gate('steady', c.steadyMs >= 250 && motion < stillMax * 1.5, c.steadyMs < 250 ? 'Hold still' : type === 'pet' ? 'Waiting for a still moment' : 'Waiting for less movement', `${Math.round(Math.min(c.steadyMs, 9999))} ms · motion ${Math.min(motion, 99).toFixed(1)}`);
    gate('focus', sharpNow >= SHARP_MIN, 'Too blurry — hold still', `${sharpNow}/${Math.round(sharpRef)}`);
    if (people && c.aiReady) gate('eyes', !(eyesFresh && this.eyes.faces && this.eyes.open < 0.45), 'Waiting for open eyes', eyesFresh ? (this.eyes.faces ? `open ${this.eyes.open.toFixed(2)}` : 'no face') : '…');
    const fresh = !this.needChange;
    gate('ready', now >= this.coolUntil && fresh && now >= this.cancelUntil, now < this.cancelUntil ? 'Cancelled — tap to shoot' : fresh ? 'Just shot' : 'Waiting for a new moment');
    const fail = G.find(g => !g.ok);

    // ---- when to shoot: 80+ (held briefly), or a 70+ peak that has held/eased for 0.3 s
    let fire = false, why = '';
    if (fail) { this.peak = null; this.greatAt = 0; }
    else {
      if (score >= GREAT) { this.greatAt ||= now; if (now - this.greatAt >= GREAT_HOLD) { fire = true; why = `score ${score} ≥ ${GREAT}`; } } else this.greatAt = 0;
      if (score >= GOOD) {
        if (!this.peak || score > this.peak.v) this.peak = { v: score, t: now };
        else if (!fire && now - this.peak.t >= PEAK_HOLD) { fire = true; why = `peaked at ${this.peak.v}, held ${now - this.peak.t | 0} ms`; }
      } else this.peak = null;
    }
    if (!c.autoShoot || c.busy) fire = false;
    if (fire) { this.peak = null; this.greatAt = 0; this.lastFire = { t: now, why, score }; }
    if (!fail && score >= GOOD) this.goodAt = now;
    this.score = fail ? Math.min(score, GOOD - 1) : score; this.parts = P;
    this.history.push({ t: now, s: this.score }); while (this.history.length && now - this.history[0].t > 2000) this.history.shift();
    const unsure = now - Math.max(this.goodAt, this.since) > UNSURE_MS;

    // the label: what AUTO sees · what it's doing
    const name = sceneName(type, this.count);
    const lc = t => t.charAt(0).toLowerCase() + t.slice(1);
    const weakest = Object.keys(W).filter(k => (P[k] ?? 1) < 0.85).sort((a, b) => W[b] * (1 - (P[b] ?? 1)) - W[a] * (1 - (P[a] ?? 1)))[0];
    const tip = { framing: c.zoomLimit || 'Framing…', focus: 'Focusing…', exposure: L < 70 ? 'More light would help' : 'A bit bright', steady: 'Hold steady', level: 'Level the phone', eyes: eyesFresh ? 'Waiting for a better look' : 'Checking eyes…' }[weakest] || 'Getting ready…';
    let text, ok = false;
    if (this.flash && now < this.flash.until) { text = this.flash.text; ok = !!this.flash.ok; }
    else if (c.broken) text = 'Tap to shoot';
    else if (unsure && !(fail && ['ready', 'zoom'].includes(fail.id))) text = 'Tap to shoot';
    else if (fail) text = ['steady', 'light', 'subject'].includes(fail.id) ? fail.why : fail.id === 'ready' && !c.autoShoot ? `${name} · tap to shoot` : name ? `${name} · ${lc(fail.why)}` : fail.why;
    else if (score >= GOOD) text = c.autoShoot ? 'Hold still' : `${name} · ready — tap to shoot`, ok = !c.autoShoot;
    else text = `${name} · ${lc(tip)}`;
    this.decision = { gates: G, fail: fail?.id || null, why: fail?.why || why || (score >= GOOD ? 'good — waiting for the peak' : lc(tip)), p: this.score / 100, score: this.score, parts: P, weights: W, fire, text, ok, unsure };
    return this.decision;
  }

  // Best-moment pick from buffered frames: live score at grab time + measured quality.
  static pick(cands) {
    const maxSharp = Math.max(1e-6, ...cands.map(x => x.sharp || 0));
    for (const x of cands) x.total = +(0.5 * (x.score / 100) + 0.3 * ((x.sharp || 0) / maxSharp) + (x.faces && x.eyes != null ? 0.17 * x.eyes + 0.03 * (x.smile || 0) : 0.2)).toFixed(3);
    return cands.reduce((b, x, i) => (x.total > cands[b].total ? i : b), 0);
  }

  // Events from the camera.
  cancelArm(now) { this.peak = null; this.greatAt = 0; this.cancelUntil = now + 2500; }
  onShot(now, info) {
    this.shot = { t: now, type: this.type, ...info };
    this.needChange = true; this.coolUntil = now + 2500; this.goodAt = now + 2500;
    this.flash = { text: 'Captured ✓', ok: true, until: now + 1600 };
  }
  onReject(now, why) { this.coolUntil = now + 900; this.flash = { text: why, until: now + 1800 }; }
  onUndo(now) { this.needChange = false; this.coolUntil = now + 1200; this.goodAt = now; this.flash = { text: 'Removed — still watching', until: now + 1500 }; }
  // something changed since the last shot (phone moved, subject moved): a new moment
  sceneMoved(now, why) { if (this.needChange && why && now - (this.shot?.t ?? 0) > 1500) { this.needChange = false; this.goodAt = now; this.newMoment = { t: now, why }; } }
}
