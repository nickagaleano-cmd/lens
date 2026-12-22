// getUserMedia wrapper: lens choice, hardware + digital zoom, focus/exposure/
// white balance where the browser exposes them, and frame grabs.
import { clamp, makeCanvas } from './util.js';

const SUPPORTED = navigator.mediaDevices?.getSupportedConstraints?.() || {};

export class Camera {
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.track = null;
    this.caps = {};
    this.facing = 'environment';
    this.lens = 'wide';          // 'wide' | 'ultra'
    this.ultraId = null;
    this.zoom = 1;               // what the user sees on the pills
    this.hw = 1;                 // zoom applied by the camera itself
    this.digital = 1;            // extra crop we apply
    this.panX = 0; this.panY = 0; // digital pan (screen px, before digital zoom) — used by "snap to frame"
    this.maxZoom = 10;
    this.wbLocked = false;
    this.demo = null;            // DemoSource for testing without a camera
    this.maxRes = true;          // ask for the highest resolution the camera allows
    this._zoomBusy = false; this._zoomNext = null;
    this._gen = 0;               // goes up with every start and stop, so an overtaken start gives up
    this._best = {};             // highest resolution seen per camera, re-applied after coming back
  }

  get mirrored() { return this.facing === 'user'; }
  get ready() { return this.video.videoWidth > 0 && this.video.readyState >= 2; }
  get minZoom() { return this.facing === 'environment' && this.ultraId ? 0.5 : 1; }
  get hasHwZoom() { const z = this.caps.zoom; return !!(z && z.max > z.min); }
  get hasTorch() { return !!this.caps.torch; }
  async setTorch(on) {
    if (!this.hasTorch) return false;
    try { await this.track.applyConstraints({ advanced: [{ torch: on }] }); return true; } catch { return false; }
  }
  get hasHwExposure() { const e = this.caps.exposureCompensation; return !!(e && e.max > e.min); }
  get hasWbLock() { return !!this.caps.whiteBalanceMode?.some(m => m === 'manual' || m === 'single-shot'); }

  // Leaving the app while the camera is still starting used to leave a stream
  // nobody stops, which iOS then freezes. Now the overtaken start is thrown away.
  _check(gen, stream) {
    if (gen === this._gen) return;
    stream?.getTracks().forEach(t => t.stop());
    throw Object.assign(new Error('superseded'), { name: 'Superseded' });
  }
  async start(facing = this.facing, lens = 'wide') {
    this.stop();
    const gen = this._gen;
    this.facing = facing;
    let stream;
    if (this.demo) {
      stream = await this.demo.stream();
      this._check(gen);
      lens = 'wide';
    } else {
      const video = this.maxRes ? { width: { ideal: 4032 }, height: { ideal: 3024 }, frameRate: { ideal: 30 } } : { width: { ideal: 1920 }, height: { ideal: 1440 }, frameRate: { ideal: 30 } };
      if (lens === 'ultra' && this.ultraId) video.deviceId = { exact: this.ultraId };
      else video.facingMode = { ideal: facing };
      // Right after coming back, iOS can still be handing the camera over: try again briefly.
      for (let i = 0; ; i++) {
        try { stream = await navigator.mediaDevices.getUserMedia({ video, audio: false }); break; }
        catch (e) {
          this._check(gen);
          if (i >= 2 || !['NotReadableError', 'AbortError', 'InvalidStateError'].includes(e.name)) throw e;
          await new Promise(r => setTimeout(r, 300 + i * 500));
          this._check(gen);
        }
      }
      this._check(gen, stream);
    }
    this.stream = stream;
    this.lens = lens;
    this.track = stream.getVideoTracks()[0];
    this.caps = this.track?.getCapabilities?.() || {};
    if (this.demo?.hwZoom) this.caps = { ...this.caps, zoom: { min: 1, max: 4 } }; // test aid: simulated optical zoom
    this.hw = 1; this.wbLocked = false;
    this.video.srcObject = stream;
    await this.video.play().catch(() => {});
    await new Promise(res => {
      if (this.ready) return res();
      const on = () => { if (this.ready) { this.video.removeEventListener('loadeddata', on); this.video.removeEventListener('resize', on); res(); } };
      this.video.addEventListener('loadeddata', on);
      this.video.addEventListener('resize', on);
      setTimeout(res, 4000);
    });
    this._check(gen, stream);
    if (!this.demo && this.maxRes) await this._raiseResolution();
    if (!this.demo) await this._continuous();
    this._check(gen, stream);
    if (!this.demo && facing === 'environment' && this.ultraId === null) await this._findLenses();
  }

  // Max resolution: if the camera says it can stream larger frames than it
  // gave us, ask for its maximum (same shape). Kept only if it really grew.
  async _raiseResolution() {
    const key = this.facing + this.lens, best = this._best[key] || {}, st = this.track?.getSettings?.() || {};
    const cw = this.caps.width?.max || best.w, ch = this.caps.height?.max || best.h;
    const keep = () => { const s = this.track?.getSettings?.() || {}; if (s.width * s.height > (best.w * best.h || 0)) this._best[key] = { w: s.width, h: s.height }; };
    if (!cw || !ch || !st.width || cw * ch <= st.width * st.height * 1.05) { keep(); return; }
    try {
      await this.track.applyConstraints({ width: { ideal: cw }, height: { ideal: ch }, frameRate: { ideal: 30 } });
      await new Promise(r => setTimeout(r, 350));
      keep();
    } catch { /* keeps the resolution it had */ }
  }
  // A fresh stream can start with the focus where it last was: ask for
  // continuous focus and exposure where the camera offers them.
  async _continuous() {
    const adv = {};
    for (const k of ['focusMode', 'exposureMode', 'whiteBalanceMode']) if (this.caps[k]?.includes?.('continuous')) adv[k] = 'continuous';
    if (Object.keys(adv).length) await this.track.applyConstraints({ advanced: [adv] }).catch(() => {});
  }

  // The real numbers the camera reports for the current frame (getSettings).
  // Only values the browser actually provides are kept — nothing is invented.
  snapshot() {
    const st = this.track?.getSettings?.() || {}, out = {};
    const num = (k, as = k) => { if (typeof st[k] === 'number' && Number.isFinite(st[k]) && st[k] > 0) out[as] = st[k]; };
    num('width', 'w'); num('height', 'h'); num('frameRate', 'fps'); num('iso'); num('colorTemperature'); num('focusDistance');
    if (typeof st.exposureTime === 'number' && st.exposureTime > 0) out.exposure = st.exposureTime / 10000; // spec unit: 100 µs → seconds
    if (typeof st.zoom === 'number' && st.zoom > 0) out.hwZoom = st.zoom;
    for (const k of ['whiteBalanceMode', 'exposureMode', 'focusMode', 'facingMode']) if (typeof st[k] === 'string' && st[k]) out[k] = st[k];
    if (typeof st.torch === 'boolean') out.torch = st.torch;
    if (this.track?.label) out.label = this.track.label;
    return out;
  }

  async _findLenses() {
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      const ultra = devs.find(d => /ultra ?wide/i.test(d.label));
      this.ultraId = ultra ? ultra.deviceId : '';
    } catch { this.ultraId = ''; }
  }

  stop() {
    this._gen++;
    this.demo?.stop();
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null; this.track = null;
    this.video.srcObject = null;
  }

  // Sets the user-facing zoom. Switches to the ultra-wide device for < 1×,
  // uses hardware zoom where the track supports it, and crops for the rest.
  async setZoom(z, { live = false, keepPan = false } = {}) {
    if (!keepPan) { this.panX = 0; this.panY = 0; }
    z = clamp(z, this.minZoom, this.maxZoom);
    const wantUltra = !!(this.ultraId && this.facing === 'environment' && z < 0.95);
    if (!live && wantUltra !== (this.lens === 'ultra')) {
      await this.start(this.facing, wantUltra ? 'ultra' : 'wide');
    }
    const base = this.lens === 'ultra' ? 0.5 : 1;
    z = Math.max(z, base);
    this.zoom = z;
    const rel = z / base;
    let hw = 1;
    if (this.hasHwZoom) {
      hw = clamp(rel, this.caps.zoom.min, this.caps.zoom.max);
      if (Math.abs(hw - this.hw) > 0.01) this._applyHwZoom(hw);
    }
    this.digital = Math.max(1, rel / (this.hasHwZoom ? hw : 1));
    return z;
  }

  // AUTO: hardware zoom `hw` (if the camera has it) times digital crop `dig`.
  setView(hw, dig) {
    if (this.hasHwZoom) {
      hw = clamp(hw, this.caps.zoom.min, this.caps.zoom.max);
      if (Math.abs(hw - this.hw) > 0.004) this._applyHwZoom(hw);
    } else hw = 1;
    this.digital = clamp(dig, 1, 8);
    this.zoom = (this.lens === 'ultra' ? 0.5 : 1) * hw * this.digital;
  }

  // Digital zoom only (no hardware change) — smooth and exact, used for snapping.
  setDigital(d) {
    this.digital = clamp(d, 1, 8);
    this.zoom = (this.lens === 'ultra' ? 0.5 : 1) * (this.hasHwZoom ? this.hw : 1) * this.digital;
  }

  async _applyHwZoom(hw) {
    this.hw = hw;
    if (this._zoomBusy) { this._zoomNext = hw; return; }
    this._zoomBusy = true;
    if (this.demo?.hwZoom) { await new Promise(r => setTimeout(r, 40)); this.demo.hz = hw; } // simulated lens: some latency, like a real camera
    else try { await this.track?.applyConstraints({ advanced: [{ zoom: hw }] }); } catch { /* not supported after all */ }
    this._zoomBusy = false;
    if (this._zoomNext != null) { const n = this._zoomNext; this._zoomNext = null; this._applyHwZoom(n); }
  }

  // x, y normalised in the video frame. Returns true if the camera accepted it.
  async focusAt(x, y) {
    if (!this.track) return false;
    const c = this.caps, adv = {};
    if (SUPPORTED.pointsOfInterest) adv.pointsOfInterest = [{ x, y }];
    if (c.focusMode?.includes('single-shot')) adv.focusMode = 'single-shot';
    else if (c.focusMode?.includes('continuous')) adv.focusMode = 'continuous';
    if (c.exposureMode?.includes('single-shot')) adv.exposureMode = 'single-shot';
    if (!Object.keys(adv).length) return false;
    try { await this.track.applyConstraints({ advanced: [adv] }); return true; } catch { return false; }
  }

  // ev in stops. Returns true when the camera applied it.
  async setExposure(ev) {
    if (!this.hasHwExposure) return false;
    const e = this.caps.exposureCompensation;
    try { await this.track.applyConstraints({ advanced: [{ exposureCompensation: clamp(ev, e.min, e.max) }] }); return true; } catch { return false; }
  }

  // Locks white balance at the current colour temperature where supported.
  async setWbLock(on, keep = null) {
    if (!this.hasWbLock) return false;
    const modes = this.caps.whiteBalanceMode;
    const adv = on ? { whiteBalanceMode: modes.includes('manual') ? 'manual' : 'single-shot' } : { whiteBalanceMode: 'continuous' };
    const temp = keep || this.track.getSettings?.().colorTemperature;
    this.wbTemp = on ? temp : null;
    if (on && temp && this.caps.colorTemperature) adv.colorTemperature = temp;
    try { await this.track.applyConstraints({ advanced: [adv] }); this.wbLocked = on; return true; } catch { return false; }
  }

  // Resolves on the next decoded video frame (distinct frames for stacking).
  nextFrame() {
    const v = this.video;
    if (v.requestVideoFrameCallback) return new Promise(r => v.requestVideoFrameCallback(() => r()));
    return new Promise(r => setTimeout(r, 34));
  }

  // rect: region in video pixels. Mirrors for the front camera so the saved
  // photo matches the preview.
  grab(rect, maxSide = Infinity) {
    const s = Math.min(1, maxSide / Math.max(rect.w, rect.h));
    const c = makeCanvas(rect.w * s, rect.h * s);
    const g = c.getContext('2d');
    if (this.mirrored) { g.translate(c.width, 0); g.scale(-1, 1); }
    g.drawImage(this.video, rect.x, rect.y, rect.w, rect.h, 0, 0, c.width, c.height);
    return c;
  }
}

// Fake camera for desktop testing: ?demo=path/to/photo.jpg animates a still
// with a slow drift so the framing engine has something to track.
// Test aids: &still=1 (no drift), &dx/&dy (shift, fraction of frame), &ds (scale),
// &shake=N (N× faster, larger hand-shake, for "fast movement"), &dim=0.2 (low
// light: darker + sensor noise), &hwzoom=1 (pretend the camera has optical zoom),
// &tilt=deg (rotate the picture, like a crooked phone), &hd=1 (2160×2880 stream).
export class DemoSource {
  constructor(url, { still = false, dx = 0, dy = 0, ds = 1, shake = 0, dim = 1, hwZoom = false, tilt = 0, hd = false } = {}) { Object.assign(this, { url, raf: 0, amp: still ? 0 : shake ? 2.5 : 1, speed: shake || 1, dx, dy, ds, dim, hwZoom, hz: 1, tilt, hd }); }
  async stream() {
    const img = new Image();
    img.src = this.url;
    await img.decode();
    const c = this.hd ? makeCanvas(2160, 2880) : makeCanvas(1080, 1440), g = c.getContext('2d'), u = c.width / 1080;
    const t0 = performance.now();
    let noise = null;
    if (this.dim < 1) { // fixed grain pattern, shifted every frame
      noise = makeCanvas(256, 256);
      const ng = noise.getContext('2d'), id = ng.createImageData(256, 256);
      for (let i = 0; i < id.data.length; i += 4) { const v = Math.random() * 255; id.data[i] = id.data[i + 1] = id.data[i + 2] = v; id.data[i + 3] = 255; }
      ng.putImageData(id, 0, 0);
    }
    const draw = () => {
      const t = ((performance.now() - t0) / 1000) * this.speed;
      const s = Math.max(c.width / img.width, c.height / img.height) * (1.12 + 0.05 * this.amp * Math.sin(t * 0.3)) * this.ds * this.hz;
      const w = img.width * s, h = img.height * s;
      g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height);
      g.save();
      if (this.tilt) { // like a crooked phone: the scene turns and still fills the frame (no empty corners)
        const a = (Math.abs(this.tilt) * Math.PI) / 180, k = Math.cos(a) + Math.sin(a) * Math.max(c.width / c.height, c.height / c.width);
        g.translate(c.width / 2, c.height / 2); g.rotate((this.tilt * Math.PI) / 180); g.scale(k, k); g.translate(-c.width / 2, -c.height / 2);
      }
      g.drawImage(img, (c.width - w) / 2 + (this.dx * c.width + this.amp * Math.sin(t * 0.4) * 70 * u) * this.hz, (c.height - h) / 2 + (this.dy * c.height + this.amp * Math.cos(t * 0.33) * 30 * u) * this.hz, w, h);
      g.restore();
      if (this.dim < 1) {
        g.fillStyle = `rgba(0,0,0,${1 - this.dim})`; g.fillRect(0, 0, c.width, c.height);
        g.globalAlpha = 0.07; g.globalCompositeOperation = 'lighter';
        g.fillStyle = g.createPattern(noise, 'repeat'); g.save(); g.translate((Math.random() * 256) | 0, (Math.random() * 256) | 0); g.fillRect(-256, -256, c.width + 256, c.height + 256); g.restore();
        g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
      }
      this.raf = requestAnimationFrame(draw);
    };
    draw();
    return c.captureStream(30);
  }
  stop() { cancelAnimationFrame(this.raf); }
}
