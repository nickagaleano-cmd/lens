// Hidden debug panel: triple-tap an empty spot on any top bar. Shows AI,
// GPU, editor and camera status plus the recent log, with a Copy button so a
// problem on a real phone can be pasted into a bug report.
import { diag } from './diag.js';
import { openSheet, esc, toast } from './util.js';

let taps = [];
export function installDebugTaps() {
  document.addEventListener('pointerup', e => {
    if (!e.target.closest?.('header') || e.target.closest('button, input, select')) { taps = []; return; }
    const t = performance.now();
    taps = taps.filter(x => t - x < 700);
    taps.push(t);
    if (taps.length >= 3) { taps = []; openDebug(); }
  }, { passive: true });
}

function facts() {
  const s = diag.state, models = s.aiModels ? Object.entries(s.aiModels).map(([k, v]) => `${k.replace(/\.(task|tflite)$/, '')}: ${v}`).join('\n') : '—';
  return [
    ['AI', s.ai || 'not started'],
    ['Models', models],
    ['GPU', s.gl || 'not used yet'],
    ['Editor', s.editor || 'not opened yet'],
    ['Camera', s.camera || '—'],
    ['Framing', s.framing || '—'],
    ['References', s.refs || 'not opened yet'],
    ['Like', s.like || '—'],
    ['App', `${s.version || '—'} · ${navigator.standalone || matchMedia('(display-mode: standalone)').matches ? 'Home Screen' : 'browser'} · ${navigator.onLine ? 'online' : 'offline'}`],
    ['Device', `${screen.width}×${screen.height} @${devicePixelRatio}x · ${navigator.hardwareConcurrency || '?'} cores`],
    ['Browser', navigator.userAgent],
  ];
}
const report = () => facts().map(([k, v]) => `${k}: ${v}`).join('\n') + '\n\n' + diag.log.map(e => `${(e.t / 1000).toFixed(1)}s [${e.area}] ${e.msg}`).join('\n');

export function openDebug() {
  openSheet((s, close) => {
    s.innerHTML = `<h2>Debug</h2><dl class="dbg-facts"></dl>
      <div class="row-btns"><button class="btn" data-copy>Copy report</button><button class="btn" data-close>Close</button></div>
      <h3 class="sec">Log</h3><pre class="dbg-log"></pre>`;
    const paint = () => {
      $q(s, '.dbg-facts').innerHTML = facts().map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
      $q(s, '.dbg-log').textContent = diag.log.slice().reverse().map(e => `${(e.t / 1000).toFixed(1)}s [${e.area}] ${e.msg}`).join('\n') || 'Nothing yet';
    };
    paint();
    let queued = false;
    const live = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; if ($q(s, '.dbg-log')) paint(); else diag.listeners.delete(live); }); };
    diag.listeners.add(live);
    $q(s, '[data-copy]').onclick = async () => {
      try { await navigator.clipboard.writeText(report()); toast('Debug report copied'); } catch { toast('Couldn’t copy — take a screenshot instead'); }
    };
    $q(s, '[data-close]').onclick = () => { diag.listeners.delete(live); close(); };
  });
}
const $q = (root, sel) => root.querySelector(sel);
