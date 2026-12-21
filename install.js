// First open from a link (e.g. sent over WhatsApp): Lens downloads itself for
// offline use and walks you through "Add to Home Screen". Only shown in a
// browser tab, never once Lens runs from the Home Screen.
import { $, openSheet, fmtBytes } from './util.js';

export const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// WhatsApp/Instagram/etc. open links in their own web view, which can't install apps.
const inAppBrowser = isIOS && !/Safari\//.test(navigator.userAgent);

let deferred = null; // Android/desktop Chrome's own install prompt
addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; });

const SHARE = '<svg class="i inline" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11M8 7.5l4-4 4 4"/><path d="M8.5 11H6.5v9.5h11V11h-2"/></svg>';

export function showInstall({ force = false } = {}) {
  if (isStandalone() && !force) return;
  try { if (!force && sessionStorage.getItem('lens:installShown')) return; sessionStorage.setItem('lens:installShown', '1'); } catch { /* private mode */ }
  const sw = 'serviceWorker' in navigator;
  openSheet((s, close) => {
    const steps = inAppBrowser || !sw
      ? `<li>Tap <b>⋯</b> (or the compass icon) and choose <b>Open in Safari</b> — apps like WhatsApp can’t install web apps.</li>
         <li>In Safari, wait for <b>Ready offline</b>, then tap <b>Share</b> ${SHARE} › <b>Add to Home Screen</b>.</li>`
      : isIOS
        ? `<li>Wait for <b>Ready offline</b> below (about 50 MB, once).</li>
           <li>Tap <b>Share</b> ${SHARE} in Safari’s toolbar, then <b>Add to Home Screen</b>.</li>
           <li>Open <b>Lens</b> from your Home Screen — from then on it works with no internet.</li>`
        : `<li>Wait for <b>Ready offline</b> below (about 50 MB, once).</li>
           <li>Tap <b>Install</b> below, or your browser menu › <b>Install app</b> / <b>Add to Home screen</b>.</li>`;
    s.innerHTML = `<div class="install">
        <div class="logo"></div>
        <h2>Get Lens on your Home Screen</h2>
        <div class="dl" ${sw ? '' : 'hidden'}><div class="dl-track"><i></i></div><small data-dl>Starting the offline download…</small></div>
        <ol>${steps}</ol>
        <div class="btns"><button class="btn primary" data-install hidden>Install</button><button class="btn" data-ok>Use it in the browser for now</button></div>
      </div>`;
    const bar = $('.dl-track i', s), label = $('[data-dl]', s), inst = $('[data-install]', s);
    const show = d => {
      if (!d || !s.isConnected) return;
      const done = d.type === 'status' ? d.complete : d.bytes >= d.total;
      const k = d.total ? Math.min(1, d.bytes / d.total) : 0;
      bar.style.transform = `scaleX(${done ? 1 : k})`;
      bar.parentElement.classList.toggle('done', done);
      label.textContent = done ? '✓ Ready offline — Lens is fully downloaded' : `Downloading for offline use · ${fmtBytes(d.bytes)} of ${fmtBytes(d.total)}`;
    };
    const onMsg = ({ data }) => { if (data?.type === 'progress' || data?.type === 'status') show(data); };
    if (sw) {
      navigator.serviceWorker.addEventListener('message', onMsg);
      navigator.serviceWorker.startMessages?.();
      // already installed (repeat visit)? ask the active worker where it's at
      navigator.serviceWorker.getRegistration().then(r => r?.active?.postMessage({ type: 'status' }));
    }
    if (deferred) {
      inst.hidden = false;
      inst.onclick = async () => { deferred.prompt(); await deferred.userChoice.catch(() => {}); deferred = null; inst.hidden = true; };
    }
    $('[data-ok]', s).onclick = () => close();
  });
}
