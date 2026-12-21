// First launch: a full-screen check that Lens has finished saving itself for
// offline use. Shows live download progress from the service worker, verifies
// every file is in the cache, then says "Ready offline ✓". Shown until that
// check passes once on this device.
import { fmtBytes } from './util.js';

const KEY = 'lens:readyOffline';
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const inAppBrowser = isIOS && !/Safari\//.test(navigator.userAgent);
const SHARE = '<svg class="i inline" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11M8 7.5l4-4 4 4"/><path d="M8.5 11H6.5v9.5h11V11h-2"/></svg>';

// Animated "Share → Add to Home Screen" guide (iOS) — CSS only, honours reduced motion.
const A2HS = `<div class="a2hs" aria-hidden="true">
    <div class="a2hs-sheet"><div class="a2hs-row"><span>Add to Home Screen</span><i class="plus"></i></div></div>
    <div class="a2hs-bar"><span class="a2hs-share">${SHARE}</span></div>
  </div>`;

export async function firstLaunch() {
  let seen = null;
  try { seen = localStorage.getItem(KEY); } catch { /* private mode */ }
  // the Home Screen app goes straight to the camera (a 2 s toast says when it's offline-ready)
  if (seen || isStandalone() || location.protocol === 'file:') return;
  // On a computer, first offer the QR code to open Lens on a phone.
  const welcome = await import('./welcome.js').catch(() => null);
  const where = welcome?.isDesktop() ? 'this computer' : 'this phone';
  if (where === 'this computer') await welcome.desktopPage();

  const el = document.createElement('div');
  el.id = 'first-launch';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-labelledby', 'fl-title');
  el.innerHTML = `<div class="fl-body">
      <div class="logo"></div>
      <h1 id="fl-title">Setting up Lens</h1>
      <p class="pitch">A smart camera that helps you frame every shot. Private, offline, free.</p>
      <p data-sub>Saving everything to ${where} so it works with no internet.</p>
      <div class="fl-track"><i></i></div>
      <small data-progress aria-live="polite">Starting the offline download…</small>
      <ol data-steps hidden></ol>
      <div class="fl-btns"><button class="btn primary" data-go hidden>Start Lens</button><button class="btn" data-alt hidden></button></div>
    </div>`;
  document.body.append(el);
  const $ = s => el.querySelector(s);
  const bar = $('.fl-track i'), progress = $('[data-progress]'), title = $('#fl-title'), sub = $('[data-sub]');
  const go = $('[data-go]'), alt = $('[data-alt]'), steps = $('[data-steps]');
  let done = false;

  const close = () => { el.classList.add('out'); setTimeout(() => el.remove(), 300); };
  go.onclick = close;

  const fail = msg => {
    if (done) return;
    title.textContent = 'Offline download didn’t finish';
    sub.textContent = msg;
    progress.textContent = '';
    $('.fl-track').classList.add('bad');
    go.hidden = false; go.textContent = 'Try again'; go.onclick = () => location.reload();
    alt.hidden = false; alt.textContent = 'Use it online for now'; alt.onclick = close;
  };

  if (!('serviceWorker' in navigator) || inAppBrowser) {
    fail(inAppBrowser
      ? 'This in-app browser can’t save web apps. Tap ⋯ (or the compass icon) and choose “Open in Safari”.'
      : 'This browser can’t save Lens for offline use. Open the link in Safari or Chrome.');
    return;
  }

  const ready = async d => {
    // double-check from the page: the cache really holds every file
    try {
      const cache = await caches.open(d.version);
      if ((await cache.keys()).length < d.files) return;
    } catch { return; }
    if (done) return;
    done = true;
    try { localStorage.setItem(KEY, d.version); } catch { /* private mode */ }
    bar.style.transform = 'scaleX(1)';
    $('.fl-track').classList.add('done');
    title.textContent = 'Ready offline ✓';
    sub.textContent = `All ${d.files} files (${fmtBytes(d.total)}) are saved on ${where}. Lens now works with no internet.`;
    progress.textContent = '';
    if (!isStandalone()) {
      steps.hidden = false;
      steps.innerHTML = isIOS
        ? `<li>Tap <b>Share</b> ${SHARE} in Safari’s toolbar.</li><li>Scroll down and tap <b>Add to Home Screen</b>, then <b>Add</b>.</li><li>Open <b>Lens</b> from your Home Screen.</li>`
        : '<li>Open your browser menu <b>⋮</b>.</li><li>Tap <b>Install app</b> or <b>Add to Home screen</b>.</li><li>Open <b>Lens</b> from your home screen.</li>';
      if (isIOS) steps.insertAdjacentHTML('beforebegin', A2HS);
    }
    go.hidden = false;
    go.focus();
  };

  const show = d => {
    if (done || !d) return;
    if (d.type === 'status' && d.complete) { ready(d); return; }
    const k = d.total ? Math.min(1, d.bytes / d.total) : 0;
    bar.style.transform = `scaleX(${k})`;
    progress.textContent = `Downloading for offline use · ${fmtBytes(d.bytes)} of ${fmtBytes(d.total)}`;
    if (d.type === 'progress' && d.bytes >= d.total) {
      progress.textContent = 'Checking every file is saved…';
      navigator.serviceWorker.getRegistration().then(r => (r?.active || r?.waiting)?.postMessage({ type: 'status' }));
    }
  };
  navigator.serviceWorker.addEventListener('message', ({ data }) => {
    if (data?.type === 'progress' || data?.type === 'status') show(data);
  });
  navigator.serviceWorker.startMessages?.();

  navigator.serviceWorker.register('sw.js').then(reg => {
    // the worker that's downloading; if it gives up, so does the screen
    const w = reg.installing || reg.waiting;
    w?.addEventListener('statechange', () => {
      if (w.state === 'redundant' && !reg.active) fail('The connection dropped while downloading. Check your internet and try again.');
    });
    reg.active?.postMessage({ type: 'status' });
  }).catch(() => fail('Lens couldn’t start its offline download. Check your internet and try again.'));
  navigator.serviceWorker.ready.then(r => r.active?.postMessage({ type: 'status' }));
}
