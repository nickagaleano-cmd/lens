// The decision-maker of the two AUTO modes, PEOPLE and LANDSCAPE. Each mode has
// its own scene types, scoring weights, hard stops and hints; the timing (when a
// moment is good enough to shoot) is shared. It turns the per-frame results from
// the vision worker into one steady scene type, rates the moment 0–100 and
// shoots at 80+, or when the score has peaked (70+) and held for 0.3 s.
// No DOM here: app.js feeds it and acts on it.
import { SCENE_MODE, AUTO_TYPES, VP_MIN, leadFit } from './score.js';
import { NATURE } from './nature.js';

export const CONF_MIN = 0.35;    // below this AUTO doesn't know what it's looking at: never shoots
const STEADY_MS = 500;           // phone still this long = full steadiness marks
const UNSURE_MS = 5000;          // below GOOD (or unsure) this long → "Tap to shoot"
const SHARP_MIN = 14;            // detail floor on the analysis grid (blur / no focus)
export const GREAT = 80, GOOD = 70;
const PEAK_HOLD = 300;           // a 70+ peak that holds (or eases off) this long → shoot
const GREAT_HOLD = 120;          // 80+ for this long → shoot (one stray frame can't fire it)
const COACH_MS = 4000;           // coach the angle or light this long, then take the shot anyway
const TURN_MS = 1500;            // "Turn slightly" is shown this long before a flat-on portrait
const CLEAR_MS = 5000;           // wait this long for passers-by to clear, then shoot anyway
const LOOK_MS = 1200;            // a mode never shoots in its first moments
const clamp01 = v => Math.max(0, Math.min(1, v));
const lc = t => (/^[A-Z][A-Z]/.test(t) ? t : t.charAt(0).toLowerCase() + t.slice(1)); // "AI loading" keeps its capitals

export function sceneName(type, count, nature = null) {
  if (type === 'landscape' && NATURE[nature]) return NATURE[nature];
  if (type === 'person') return '1 person';
  if (type === 'couple') return '2 people';
  if (type === 'group') return `${Math.max(3, count || 3)} people`;
  return { landscape: 'Nature', architecture: 'City', city: 'City' }[type] || '';
}

// Light on the faces: 1 = lit, low = the light is behind them. Judged against the
// background right behind the head, so a darker skin tone alone never counts as bad light.
function faceLit(l) {
  if (!l) return 0.85;
  const behind = l.back == null || l.back < 140 ? 1 : clamp01((l.face / l.back - 0.18) / 0.27);
  return Math.min(behind, l.face < 16 ? 0.4 : 1);
}

// ============================================================ PEOPLE
const PEOPLE = {
  types: AUTO_TYPES.people, looking: 'Looking for people…',
  weights: (type, n) => ({ framing: 26, eyes: 16, focus: 14, steady: 10, angle: 9, light: 8, exposure: 8, level: 4, ...(n > 1 ? { together: 5 } : { turn: 5 }) }),
  parts(P, c, r, me) {
    const heads = (r?.eyes || []).filter(Boolean), A = c.A || 0.75;
    P.eyes = !c.aiReady ? 0.75 : !me.eyesFresh(c.now) ? 0.5 : !me.eyes.faces ? 0.7 : clamp01((me.eyes.open - 0.45) / 0.35 + 0.15 * (me.eyes.smile || 0));
    P.light = faceLit(r?.light);
    P.level = c.levelKnown ? clamp01(1 - (Math.abs(c.roll) - 1.5) / 7) : 1;
    // camera height: a little above the eyes, so it looks slightly down (whole bodies: about level)
    const whole = r?.resolved === 'fullbody', hi = whole ? 6 : -1, lo = whole ? -14 : -20, e = c.elev;
    const tilt = e == null ? 0.85 : e > hi ? clamp01(1 - (e - hi) / 14) : e < lo ? clamp01(1 - (lo - e) / 16) : 1;
    // front lens: a face this big at 1× is an arm bent double, and gets stretched
    const near = c.front && heads.length ? Math.max(...heads.map(h => h.head)) / (A * (c.zoom || 1)) : 0;
    const dist = clamp01(1 - (near - 0.46) / 0.16);
    P.angle = Math.min(tilt, dist); me.near = near;
    me.tips.angle = dist < tilt ? 'Hold the phone further away' : e > hi ? 'Raise the phone a little' : 'Lower the phone';
    if (heads.length < 2) {
      const y = heads[0]?.yaw;
      P.turn = y == null ? 0.9 : Math.abs(y) < 0.05 ? 0.45 : Math.abs(y) > 0.75 ? 0.6 : 1;
      me.tips.turn = Math.abs(y ?? 0) > 0.75 ? 'Look towards the camera' : 'Turn slightly';
    } else {
      // similar distance = similar face sizes; big gaps = squeeze in
      const hs = heads.map(h => h.head), ratio = Math.min(...hs) / Math.max(...hs), b = (r.members || []).slice().sort((p, q) => p.x - q.x);
      let gap = 0; for (let i = 1; i < b.length; i++) gap = Math.max(gap, b[i].x - Math.max(...b.slice(0, i).map(q => q.x + q.w)));
      me.gap = gap / A;
      P.together = Math.min(clamp01((ratio - 0.35) / 0.3), clamp01(1 - (gap / A - 0.08) / 0.2));
    }
    me.tips.together = 'Squeeze in'; me.tips.light = 'Turn toward the light'; me.tips.level = 'Level the phone';
    me.tips.eyes = me.eyesFresh(c.now) ? 'Waiting for a better look' : 'Checking eyes…';
  },
  // never shoot through these, whatever the score
  stops(gate0, c, r, me, P, sofar, score) {
    let held = !!sofar; // something more important is on screen
    const gate = (id, ok, ...rest) => { gate0(id, ok, ...rest); held ||= !ok; };
    if (me.count >= 2) gate('everyone', c.allIn !== false, me.gap > 0.12 ? 'Squeeze in' : 'Step back');
    if (c.aiReady) {
      const f = me.eyesFresh(c.now), waited = c.now - me.lockedAt > 3500; // a first look at the eyes always comes before the first shot
      gate('eyes', f ? !(me.eyes.faces && me.eyes.open < 0.45) : waited, f ? 'Waiting for open eyes' : 'Checking eyes…', f ? (me.eyes.faces ? `open ${me.eyes.open.toFixed(2)}` : 'no face') : '…');
    }
    const bad = ['angle', 'light', 'together', 'level'].filter(k => P[k] != null && P[k] < 0.5).sort((a, b) => P[a] - P[b])[0];
    gate('coach', !me.coach(bad, c.now, held), me.tips[bad] || '', bad || '');
    // everything's ready but the face is flat-on: offer the tip for a moment, then shoot
    const flat = !bad && P.turn != null && P.turn < 0.5 && score >= GOOD && !held;
    if (flat) me.flatAt ||= c.now;
    gate('turn', !flat || c.now - me.flatAt > TURN_MS, me.tips.turn);
  },
  pick: { live: 0.3, sharp: 0.3, eyes: 0.32, smile: 0.08, aes: 0 },
};

// Looks like your reference photos: 15 of the 100 points, taken mostly from level and
// steady. Without references (or before the first comparison) nothing changes.
const LIKE = 15;
function withLike(W, me) {
  if (me.like == null) return W;
  const o = { ...W };
  let left = LIKE;
  for (const [k, n] of [['level' in o ? 'level' : 'straight', 7], ['steady', 5], ['framing', 2], ['focus', 1], ['framing', LIKE]]) {
    const t = Math.min(n, left, Math.max(0, (o[k] || 0) - 4)); if (t > 0) { o[k] -= t; left -= t; }
  }
  o.like = LIKE - left;
  return o;
}

// ============================================================ LANDSCAPE (nature and cities)
// What matters differs per kind of nature (each adds up to 100). No kind yet = the general one.
const NATURE_W = {
  alpine: { framing: 22, level: 14, focus: 12, thirds: 10, sky: 8, exposure: 10, steady: 10, ground: 6, layers: 8 },
  forest: { framing: 20, level: 14, focus: 14, exposure: 12, steady: 16, lead: 24 },
  coast: { framing: 20, level: 26, focus: 10, thirds: 16, sky: 10, exposure: 10, steady: 8 },
  desert: { framing: 22, level: 14, focus: 12, lead: 14, warm: 8, thirds: 8, exposure: 12, steady: 10 },
  snow: { framing: 24, level: 16, focus: 12, thirds: 10, exposure: 18, steady: 10, ground: 4, sky: 6 },
  meadow: { framing: 22, level: 14, focus: 12, subject: 14, thirds: 10, sky: 8, exposure: 10, steady: 10 },
  closeup: { framing: 26, focus: 26, soft: 18, exposure: 14, steady: 16 },
};
const NATURE_KEYS = Object.keys(NATURE_W);
const TILT_MAX = 16, TILT_MAX_DAY = 32; // one building: tipped back further than this, walls fall over
const LANDSCAPE = {
  types: AUTO_TYPES.landscape, looking: 'Looking for the view…',
  weights: (type, n, me) => withLike(type === 'landscape'
    ? NATURE_W[me.nature] || { framing: 24, level: 18, focus: 12, thirds: 10, sky: 10, exposure: 10, steady: 10, ground: 6 }
    : { framing: 22, straight: 22, focus: 14, steady: 14, lines: 12, exposure: 10, sky: 6 }, me),
  parts(P, c, r, me) {
    const pl = r?.place || {}, A = c.A || 0.75, hz = r?.horizon, night = me.night;
    if (me.like != null) { P.like = me.like; me.tips.like = `Not much like your ${me.pack.name} photos yet`; }
    P.sky = night ? 0.85 : clamp01(1 - ((pl.skyClip ?? 0) - 0.05) / 0.22);
    if (night) P.exposure = 0.85;
    const kind = r && this.types.includes(me.type) && me.type === 'landscape' ? me.nature : null;
    // into the sun, or light through leaves: a small bright patch high up is the picture, not a mistake
    if (!night && pl.sun) { P.sky = 1; P.exposure = Math.max(P.exposure, c.luma < 40 ? 0.6 : 1); }
    // snow is judged on the snow itself: white is right, grey isn't
    if (kind === 'snow' && pl.snow?.share > 0.2) {
      const s = pl.snow;
      P.exposure = clamp01((s.luma - 145) / 55) * (1 - 0.7 * clamp01((s.clip - 0.45) / 0.4));
      me.tips.exposure = s.luma < 185 ? 'Snow looks grey — raise the brightness' : 'Snow is too bright — lower the brightness';
    }
    // level: the motion sensor, else a straight horizon in the picture
    const off = c.levelKnown ? Math.abs(c.roll) : hz?.line ? Math.abs(hz.angle) : 0.5;
    P.level = clamp01(1 - (off - 0.8) / 4);
    if (hz && (hz.line || hz.strength > 3.5)) {
      const y = hz.y, d = Math.min(Math.abs(y - 1 / 3), Math.abs(y - 2 / 3));
      P.thirds = clamp01(1 - (d - 0.05) / 0.14);
      const goal = Math.abs(y - 1 / 3) < Math.abs(y - 2 / 3) ? 1 / 3 : 2 / 3;
      me.tips.thirds = y > goal ? 'Tilt down a little' : 'Tilt up a little'; // horizon moves up in the picture when the phone tilts down
      if (pl.mirror && kind !== 'alpine') { P.thirds = Math.max(P.thirds, clamp01(1 - (Math.abs(y - 0.5) - 0.04) / 0.1)); } // a reflection: the shore in the middle is right too
      // a peak needs its foreground: skyline in the upper part
      if (kind === 'alpine') { P.thirds = clamp01(1 - (y - 0.45) / 0.2); me.tips.thirds = 'Tilt down for more foreground'; }
    } else P.thirds = 0.8;
    P.ground = pl.fg == null ? 0.8 : clamp01(0.45 + pl.fg * 0.6);
    if (kind) {
      const third = x => clamp01(1 - (Math.min(Math.abs(x - 1 / 3), Math.abs(x - 2 / 3)) - 0.05) / 0.14);
      P.layers = clamp01(0.4 + 0.45 * (pl.layers ?? 0.5) + 0.4 * Math.min(1, pl.fg ?? 0.5)); me.tips.layers = 'Get something in front: rocks, a path, an animal';
      // a path runs to the light at its end: near the centre, or on a third
      const sp = pl.spot, vp = pl.vp?.s >= VP_MIN ? pl.vp : null, at = sp?.s > 0.45 ? sp.x / A : vp ? vp.x / A : null;
      if (kind === 'desert') { P.lead = vp ? 0.6 + 0.4 * leadFit(vp.x / A) : 0.75; P.warm = clamp01(0.55 + (pl.warm ?? 0) * 2.5); me.tips.warm = 'Low sun makes it glow: early or late in the day'; }
      else P.lead = at == null ? 0.7 : 0.6 + 0.4 * leadFit(at);
      me.tips.lead = at == null ? 'Look for a path or light to lead in' : at < 0.5 ? 'Turn left a little' : 'Turn right a little';
      P.subject = !pl.subj ? 0.6 : 0.45 + 0.55 * third(pl.subj.x / A); me.tips.subject = !pl.subj ? 'Find a tree, a cabin or an animal' : 'Put it off-centre';
      P.soft = clamp01(0.5 + (pl.soft ?? 0.4) * 0.8); me.tips.soft = 'Get a little closer';
      if (kind === 'forest') me.tips.level = 'Straighten the trees';
    }
    // walls: straight up, not leaning sideways and not falling together because the phone is tipped back
    const lean = c.levelKnown ? Math.abs(c.roll) : (pl.longV ?? 0) > 0.1 ? Math.abs(r?.vTilt ?? 0) : 0.5;
    const tip = c.levelKnown ? Math.abs(c.pitch) : Math.abs(pl.conv ?? 0) * 1.5;
    // one lit tower or church at night, shot from below: no soft floor, it only gets better by stepping back
    const lone = me.type === 'architecture', max = night ? TILT_MAX : TILT_MAX_DAY;
    P.straight = Math.min(clamp01(1 - (lean - 0.8) / 4.5), Math.max(lone && night ? 0 : 0.35, clamp01(1 - (tip - 6) / (lone && night ? 14 : 20))));
    me.tipped = lone && tip > max ? tip : 0;
    me.tips.straight = me.tipped ? 'Step back and hold the phone upright' : lean > 1.6 ? 'Straighten up' : 'Hold the phone upright';
    // symmetry for a facade that has it; else where the street or river leads
    if (pl.axis != null) {
      const x = pl.axis / A;
      P.lines = clamp01(1 - (Math.abs(x - 0.5) - 0.03) / 0.12);
      me.tips.lines = x < 0.5 ? 'Step left to centre it' : 'Step right to centre it';
    } else if (pl.vp?.s >= VP_MIN) { P.lines = 0.55 + 0.45 * leadFit(pl.vp.x / A); me.tips.lines = pl.vp.x / A < 0.5 ? 'Turn left a little' : 'Turn right a little'; }
    else P.lines = 0.8;
    me.tips.level = 'Level the phone'; me.tips.sky = 'Sky is very bright — tilt down a little'; me.tips.ground = 'Add something in front';
  },
  stops(gate, c, r, me, P, sofar, score) {
    const bad = ['level', 'straight'].filter(k => k in me.W && P[k] < 0.3)[0];
    gate('tilt', !me.tipped, me.tips.straight, `${Math.round(me.tipped)}°`); // no time limit on this one
    gate('coach', !me.coach(bad, c.now, !!sofar), me.tips[bad] || '', bad || '');
    // passers-by and cars: wait for a gap, but not for ever
    const b = r?.block;
    if (b) me.blockSeen = c.now;
    if (!b && c.now - me.blockSeen > 700) me.blockAt = 0;
    else if (b && !me.blockAt && !sofar && score >= GOOD - 5) me.blockAt = c.now; // the clock starts once everything else is ready
    // nobody checked for passers-by yet (the object model may still be loading: don't wait for ever)
    const over = me.blockAt && c.now - me.blockAt > CLEAR_MS, filled = b?.what === 'person' && b.size > 0.3;
    gate('clear', !b || (over && !filled), filled ? 'Swipe to PEOPLE for this one' : 'Waiting for a gap', b ? `${b.what} ${b.why} ${Math.round(b.size * 100)}%${over ? ' · waited 5 s' : ''}` : '');
  },
  pick: { live: 0.2, sharp: 0.3, eyes: 0, smile: 0, aes: 0.3, like: 0.2 },
};
const KINDS = { people: PEOPLE, landscape: LANDSCAPE };

export class AutoPilot {
  constructor(kind = 'people') { this.kind = kind; this.reset(0); }
  get K() { return KINDS[this.kind]; }
  // How much the view looks like the active pack's references (null = nothing to compare).
  get like() { return this.pack && this.likes && performance.now() - this.likeT < 4000 ? this.likes[this.pack.id] ?? null : null; }

  // One comparison with the reference packs, about once a second. packs = the user's packs,
  // choice = a pack's id or 'auto'. On auto the closest pack takes over once it has led for
  // about a second, by a clear margin, so it never flickers.
  observeLike(m, packs, choice, now) {
    const has = packs.filter(p => m?.packs?.[p.id] != null);
    if (m) { this.likes = m.packs; this.likeT = now; this.match = m; }
    const set = p => { this.packCand = null; if (p?.id !== this.pack?.id || p?.kind !== this.pack?.kind) { this.pack = p; this.packAt = now; } };
    this.packPicked = choice !== 'auto';
    if (choice !== 'auto') { set(packs.find(p => p.id === choice) || null); return; }
    const best = has.slice().sort((a, b) => m.packs[b.id] - m.packs[a.id])[0];
    if (!best) { if (!this.pack || !packs.includes(this.pack)) set(null); return; }
    const mine = this.pack && packs.includes(this.pack) ? m.packs[this.pack.id] ?? 0 : -1;
    if (best.id === this.pack?.id) { this.packCand = null; return; }
    if (mine >= 0 && m.packs[best.id] < mine + 0.05) { this.packCand = null; return; }
    if (this.packCand?.id !== best.id) this.packCand = { id: best.id, t: now };
    else if (now - this.packCand.t > 850) set(best);
  }
  looked(now) { return (this.sawP > 0 && this.sawO > 0) || now - this.since > 7000; }

  setKind(kind, now) { this.kind = KINDS[kind] ? kind : 'people'; this.reset(now); }

  reset(now = performance.now()) {
    this.ema = Object.fromEntries(this.K.types.map(t => [t, 0]));
    this.type = 'none'; this.conf = 0; this.count = 0;
    this.cand = null; this.candN = 0;
    this.since = now; this.lockedAt = now;
    this.sharp = []; this.res = null; this.tilts = [];
    this.cancelUntil = 0; this.score = 0; this.parts = null; this.W = {};
    this.peak = null; this.greatAt = 0; this.goodAt = now; this.history = [];
    this.coolUntil = 0; this.shot = null; this.needChange = false;
    this.flash = null; // short message after a shot / rejection
    this.eyes = null; this.decision = null; this.frames = 0;
    this.tips = {}; this.coachAt = 0; this.coachOk = 0; this.near = 0; this.gap = 0;
    this.blockAt = 0; this.blockSeen = -1e9; this.night = false; this.nightN = 0; this.nature = null; this.natures = {}; this.natCand = null; this.natN = 0; this.hazeAt = 0; this.hazeSaid = -1e9; this.tipped = 0; this.pack = null; this.likes = null; this.likeT = -1e9; this.match = null; this.packCand = null; this.sawP = this.sawO = 0; this.said = null; this.turnAt = 0; this.flatAt = 0;
  }
  eyesFresh(now) { return !!this.eyes && now - this.eyes.t < 900; }

  // Hold the shot while there's something worth fixing, for a few seconds at most.
  coach(bad, now, held = false) {
    if (!bad) { if (!this.coachOk) this.coachOk = now; if (now - this.coachOk > 1500) this.coachAt = 0; return false; }
    this.coachOk = 0;
    if (held && !this.coachAt) return true; // the clock starts once the hint can be seen
    this.coachAt ||= now;
    return now - this.coachAt < COACH_MS;
  }

  // One analysed frame (worker result with .scene).
  observe(res, now) {
    if (!res?.scene) return;
    this.res = res; this.frames++;
    const T = this.K.types, sc = res.scene.scores;
    for (const k of T) this.ema[k] += 0.35 * ((sc[k] ?? 0) - this.ema[k]);
    const order = T.slice().sort((a, b) => this.ema[b] - this.ema[a]);
    const top = order[0], tv = this.ema[top];
    const want = tv < 0.15 ? 'none' : top;
    // hysteresis: a new type must lead for 3 frames (2 when nothing is locked yet)
    if (want === this.type) { this.cand = null; this.candN = 0; }
    else {
      this.candN = this.cand === want ? this.candN + 1 : 1; this.cand = want;
      if (this.candN >= (this.type === 'none' ? 2 : 3)) {
        this.type = want; this.cand = null; this.candN = 0; this.lockedAt = now; this.sharp = []; this.eyes = null; this.coachAt = 0;
        if (this.needChange && this.shot && this.shot.type !== want) { this.needChange = false; this.newMoment = { t: now, why: `scene ${this.shot.type} → ${want}` }; }
      }
    }
    // sure of what it is, not of the exact kind: 2 or 3 people, one building or a street
    const same = T.filter(k => this.people || (k === 'landscape') === (this.type === 'landscape'));
    this.conf = this.type === 'none' ? 0 : Math.round(Math.min(1, same.reduce((t, k) => t + this.ema[k], 0)) * 100) / 100;
    if (this.kind === 'people') this.count = res.scene.count || this.count;
    if (this.kind === 'landscape') { this.nightN = Math.max(-3, Math.min(3, (this.nightN || 0) + (res.night ? 1 : -1))); if (Math.abs(this.nightN) === 3) this.night = this.nightN > 0; }
    if (this.kind === 'landscape') this.seeNature(res.place, now);
    if (res.ran?.pose) this.sawP = now; if (res.ran?.objects) this.sawO = now;
    // tilt seen over the last ~4 s (median), so one odd frame can't skew the straighten
    const h = res.horizon;
    this.tilts = (this.tilts || []).filter(q => now - q.t < 4000);
    this.tilts.push({ t: now, hz: h?.line && h.strength > 3 ? h.angle : null, v: res.vTilt ?? null });
    if (res.sharp != null) {
      this.sharp.push({ t: now, v: res.sharp });
      while (this.sharp.length && now - this.sharp[0].t > 3000) this.sharp.shift();
    }
  }

  // Which kind of nature: the pack's kind when the view matches it (or you chose that pack),
  // else the measurements, smoothed, and only after three frames in a row.
  seeNature(pl, now) {
    if (!pl?.natures) return;
    for (const k of NATURE_KEYS) this.natures[k] = (this.natures[k] || 0) + 0.35 * ((pl.natures[k] || 0) - (this.natures[k] || 0));
    const top = NATURE_KEYS.reduce((a, b) => (this.natures[b] > this.natures[a] ? b : a));
    let want = this.natures[top] >= 0.3 ? top : null;
    const pk = this.pack && NATURE_W[this.pack.kind] ? this.pack.kind : null;
    if (pk && want !== 'closeup' && (this.packPicked || (this.like ?? 0) >= 0.35)) want = pk;
    if (want === this.nature) { this.natCand = null; this.natN = 0; }
    else { this.natN = this.natCand === want ? this.natN + 1 : 1; this.natCand = want; if (this.natN >= (this.nature ? 3 : 2)) { this.nature = want; this.natCand = null; this.natN = 0; } }
    // a veil over the whole picture that stays: a fingerprint on the lens
    if (pl.haze) this.hazeAt ||= now; else this.hazeAt = 0;
  }

  // Degrees to rotate a photo of this scene so it comes out level (0 = leave it).
  straighten(type = this.type) {
    const med = a => (a.length ? a.slice().sort((p, q) => p - q)[a.length >> 1] : null);
    const q = this.tilts || [];
    if (type === 'landscape') { const a = q.map(x => x.hz).filter(v => v != null); const m = a.length >= 2 ? med(a) : null; return m != null && Math.abs(m) > 0.3 && Math.abs(m) < 10 ? +(-m).toFixed(1) : 0; }
    if (type === 'architecture' || type === 'city') { const a = q.map(x => x.v).filter(v => v != null); const m = a.length >= 2 ? med(a) : null; return m != null && Math.abs(m) > 0.3 && Math.abs(m) < 8 ? +(-m).toFixed(1) : 0; }
    return 0;
  }

  // The framing mode the worker should compose for.
  mode() { return this.type === 'none' ? (this.kind === 'people' ? 'portrait' : 'landscape') : SCENE_MODE[this.type]; }
  get people() { return this.kind === 'people'; }
  wantsEyes() { return this.people && this.type !== 'none'; }

  // c: live context from the camera. Returns the decision (also kept for the debug panel).
  decide(c) {
    const now = c.now, r = this.res, type = this.type, people = this.people, K = this.K;
    const sharpRef = Math.max(SHARP_MIN, ...this.sharp.map(s => s.v)), sharpMin = this.night ? 5 : SHARP_MIN;
    const sharpNow = r?.sharp ?? 0;
    const stillMax = people ? 4 : 6, motion = r?.motion ?? 99;

    // ---- the score: each part 0–1, weighted by the mode, total 0–100
    const P = {};
    P.framing = clamp01((c.fit - 0.55) / 0.35);
    P.focus = clamp01((sharpNow / sharpRef - 0.45) / 0.45) * (sharpNow >= sharpMin ? 1 : 0.3);
    const L = c.luma, clip = c.clipHi ?? 0;
    P.exposure = (L < 28 ? 0 : L < 70 ? (L - 28) / 42 : L <= 185 ? 1 : L <= 232 ? (232 - L) / 47 : 0) * (1 - clamp01((clip - 0.05) / 0.25));
    if (!people) this.tips = {};
    P.steady = Math.min(clamp01(c.steadyMs / STEADY_MS), clamp01(1.25 - motion / stillMax));
    const W = this.W = K.weights(type, this.count, this);
    K.parts(P, c, r, this);
    let score = 0;
    for (const k in W) score += W[k] * (P[k] ?? 1);
    score *= 0.6 + 0.4 * P.framing;                  // a badly framed shot is never "good enough"
    score *= 0.75 + 0.25 * clamp01(this.conf / (people ? 0.8 : 0.6)); // less sure of the scene → a little lower
    score = Math.round(score);

    // ---- hard stops: never shoot through these, whatever the score
    const G = [];
    const gate = (id, ok, why, info = '') => G.push({ id, ok: !!ok, why, info });
    const failed = () => G.find(g => !g.ok);
    const dark = people ? 28 : 3; // at night LANDSCAPE stacks frames instead of giving up
    gate('ai', c.aiReady && !r?.basic, c.aiFailed ? 'Tap to shoot' : 'AI loading…');
    gate('subject', type !== 'none' && !!c.target, type === 'none' ? K.looking : 'Finding the best framing…');
    gate('confident', this.conf >= CONF_MIN, 'Not sure what this is yet', this.conf.toFixed(2));
    // white snow and a sun in the picture are bright on purpose
    const bright = !people && ((this.nature === 'snow' && type === 'landscape') || r?.place?.sun);
    gate('light', L >= dark && (bright ? L <= 252 : L <= 240 && clip < 0.45), L < dark ? 'Too dark — find some light' : 'Too bright', `luma ${Math.round(L)}${this.night ? ' · night' : ''}`);
    gate('zoom', !c.zooming, 'Zooming…');
    const need = this.night ? 700 : 250;
    gate('steady', c.steadyMs >= need && motion < stillMax * 1.5, c.steadyMs < need ? 'Hold still' : 'Waiting for less movement', `${Math.round(Math.min(c.steadyMs, 9999))} ms · motion ${Math.min(motion, 99).toFixed(1)}`);
    gate('focus', sharpNow >= sharpMin, 'Too blurry — hold still', `${sharpNow}/${Math.round(sharpRef)}`);
    K.stops(gate, c, r, this, P, failed(), score);
    const fresh = !this.needChange;
    // both detectors had a look at least once: the body model alone misses people at the
    // back and passers-by (the object model may still be loading: don't wait for ever)
    gate('looked', this.looked(now), 'Taking a look…');
    const early = now - this.since < LOOK_MS;
    gate('ready', !early && now >= this.coolUntil && fresh && now >= this.cancelUntil, now < this.cancelUntil ? 'Cancelled — tap to shoot' : early ? 'Taking a look…' : fresh ? 'Just shot' : 'Waiting for a new moment');
    const fail = failed();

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

    // ---- the label: what AUTO sees · the one thing that would help most
    const name = sceneName(type, this.count, this.nature);
    if (P.turn != null && P.turn < 0.8) this.turnAt ||= now; else this.turnAt = 0; // a pose tip is an offer: shown for a few seconds only
    const loss = k => W[k] * (1 - (P[k] ?? 1));
    const weakest = Object.keys(W).filter(k => (P[k] ?? 1) < 0.8 && !(k === 'turn' && now - this.turnAt > 4000)).sort((a, b) => loss(b) - loss(a))[0];
    const tips = { framing: c.front && /^Step back/.test(c.zoomLimit || '') ? 'Hold the phone further away' : c.zoomLimit || 'Framing…', focus: 'Focusing…', exposure: L < 70 ? 'More light would help' : 'A bit bright', steady: 'Hold steady', ...this.tips };
    const tip = tips[weakest] || (this.night ? 'Night — hold still' : 'Getting ready…');
    let text, ok = false;
    if (this.flash && now < this.flash.until) { text = this.flash.text; ok = !!this.flash.ok; }
    else if (!c.aiReady) text = c.aiFailed ? 'Tap to shoot' : 'AI loading…';
    else if (unsure && !(fail && ['ready', 'zoom', 'clear', 'coach', 'turn', 'everyone', 'eyes'].includes(fail.id))) text = type === 'none' && fail?.id === 'subject' ? `${K.looking.replace('…', '')} · tap to shoot` : 'Tap to shoot';
    else if (fail) text = ['light', 'subject'].includes(fail.id) ? fail.why : fail.id === 'ready' && !c.autoShoot ? `${name} · tap to shoot` : name ? `${name} · ${lc(fail.why)}` : fail.why;
    else if (score >= GOOD) text = c.autoShoot ? `${name} · hold still` : `${name} · ready — tap to shoot`, ok = !c.autoShoot;
    else text = `${name} · ${lc(tip)}`;
    // a smudge spoils every photo: say so for a few seconds, at most once a minute
    if (this.hazeAt && now - this.hazeAt > 1500 && c.aiReady && !(this.flash && now < this.flash.until)) {
      if (now - this.hazeSaid > 60000) this.hazeSaid = now;
      if (now - this.hazeSaid < 4000) { text = 'Wipe the lens'; ok = false; }
    }
    // a hint stays long enough to read
    if (this.said && this.said.text !== text && now - this.said.t < 700 && !ok && !(this.flash && now < this.flash.until) && fail?.id !== 'ready') { text = this.said.text; ok = this.said.ok; }
    else if (this.said?.text !== text) this.said = { text, ok, t: now };
    this.decision = { gates: G, fail: fail?.id || null, why: fail?.why || why || (score >= GOOD ? 'good — waiting for the peak' : lc(tip)), p: this.score / 100, score: this.score, parts: P, weights: W, fire, text, ok, unsure };
    return this.decision;
  }

  // Best frame of the burst: live score at grab time + measured quality, weighted
  // by the mode (eyes and smiles for PEOPLE, the aesthetic model for LANDSCAPE).
  // Frames dropped by the sharpness round (out: true) can't win.
  static pick(cands, kind = 'people') {
    const w = KINDS[kind].pick, maxSharp = Math.max(1e-6, ...cands.map(x => x.sharp || 0));
    for (const x of cands) {
      const eyes = x.faces && x.eyes != null ? x.eyes : 0.6, aes = x.aes != null ? clamp01((x.aes - 3.5) / 3) : 0.4;
      x.total = +(x.out ? 0 : w.live * (x.score / 100) + w.sharp * ((x.sharp || 0) / maxSharp) + w.eyes * eyes + w.smile * (x.smile || 0) + w.aes * aes + (w.like || 0) * (x.like ?? 0.5)).toFixed(3);
    }
    return cands.reduce((b, x, i) => (x.total > cands[b].total ? i : b), 0);
  }

  // Events from the camera.
  cancelArm(now) { this.peak = null; this.greatAt = 0; this.cancelUntil = now + 2500; }
  onShot(now, info) {
    this.shot = { t: now, type: this.type, ...info };
    this.needChange = true; this.coolUntil = now + 2500; this.goodAt = now + 2500; this.blockAt = 0; this.coachAt = 0; this.flatAt = 0;
    this.flash = { text: 'Captured ✓', ok: true, until: now + 1600 };
  }
  onReject(now, why) { this.coolUntil = now + 900; this.flash = { text: why, until: now + 1800 }; }
  onUndo(now) { this.needChange = false; this.coolUntil = now + 1200; this.goodAt = now; this.flash = { text: 'Removed — still watching', until: now + 1500 }; }
  // something changed since the last shot (phone moved, subject moved): a new moment
  sceneMoved(now, why) { if (this.needChange && why && now - (this.shot?.t ?? 0) > 1500) { this.needChange = false; this.goodAt = now; this.newMoment = { t: now, why }; } }
}
