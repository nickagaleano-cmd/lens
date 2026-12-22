// The first screen people see when they open the link in a browser: how to put
// Lens on the Home Screen, with a way straight into the app at all times.
// It never waits for the offline download (that carries on in the background),
// and it shows no pictures of browser buttons: people tapped those.
// Settings › Home Screen app opens it again.
import { fmtBytes, toast } from './util.js';

const KEY = 'lens:readyOffline'; // set once this screen has been dismissed (or by older versions, once downloaded)
const UA = navigator.userAgent;
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
const isIPad = /iPad/.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1); // iPads call themselves Macs
const isIOS = /iP(hone|od)/.test(UA) || isIPad;
const isAndroid = /Android/i.test(UA);
// WhatsApp, Instagram and others can open links in their own small browser, which can't install apps.
const inApp = (isIOS && !/Safari\//.test(UA)) || /Instagram|FBAN|FBAV|FB_IAB|Line\/|TikTok|musical_ly|Snapchat|; wv\)/i.test(UA);
const iosVersion = +(/Version\/(\d+)/.exec(UA)?.[1] || 0);
const otherBrowser = /CriOS/.test(UA) ? 'Chrome' : /FxiOS/.test(UA) ? 'Firefox' : /EdgiOS/.test(UA) ? 'Edge' : null;

export const firstVisit = () => {
  if (isStandalone() || location.protocol === 'file:') return false;
  try { return !localStorage.getItem(KEY); } catch { return true; } // private browsing
};

const SHARE = '<svg class="i inline" viewBox="0 0 24 24" role="img" aria-label="Share icon"><path d="M12 3.5v11M8 7.5l4-4 4 4"/><path d="M8.5 11H6.5v9.5h11V11h-2"/></svg>';
const ADD = '<li>In the list, scroll down and tap <b>Add to Home Screen</b>, then <b>Add</b>.</li><li>Open <b>Lens</b> from your Home Screen.</li>';

function guide() {
  if (inApp) {
    return { intro: 'You opened this inside another app, which can’t install Lens. Open it in your normal browser first.',
      steps: `<li>Tap <b>Open in ${isIOS ? 'Safari' : 'Chrome'}</b> below.</li><li>If nothing happens, tap <b>Copy link</b>, open ${isIOS ? 'Safari' : 'Chrome'} yourself and paste it in the address bar.</li>` };
  }
  if (isIOS && otherBrowser) {
    return { intro: `These buttons belong to ${otherBrowser}, outside this page.`,
      steps: `<li>Tap <b>Share</b> ${SHARE} in ${otherBrowser}’s address bar or menu.</li>${ADD}`, help: 'Can’t find it? Open this link in Safari instead.' };
  }
  if (isIOS) {
    const top = isIPad ? `<li>Tap <b>Share</b> ${SHARE} at the top right of Safari.</li>`
      : iosVersion >= 26
        ? `<li>Look at Safari’s <b>address bar</b>, at the edge of the screen. Tap the <b>•••</b> next to it, then <b>Share</b> ${SHARE}.<small>If you see ${SHARE} there already, tap that.</small></li>`
        : `<li>Tap <b>Share</b> ${SHARE} in Safari’s own toolbar, at the edge of the screen.<small>No toolbar? Tap the address first. If you see <b>•••</b> instead, tap it, then <b>Share</b>.</small></li>`;
    return { intro: 'It takes three taps. The buttons belong to Safari, outside this page.', steps: top + ADD,
      help: 'No “Add to Home Screen” in the list? Scroll to the very bottom, and tap “View More” or “Edit Actions” if you see it.' };
  }
  return { intro: 'Install it once and it opens like any other app.',
    steps: '<li>Tap <b>⋮</b> in your browser, at the edge of the screen.</li><li>Tap <b>Install app</b> or <b>Add to Home screen</b>.</li><li>Open <b>Lens</b> from your home screen.</li>' };
}

// Resolves when the person goes on into the app.
export async function firstLaunch({ force = false } = {}) {
  if (!force && !firstVisit()) return;
  const remember = () => { try { localStorage.setItem(KEY, 'seen'); } catch { /* private mode */ } };
  if (!isIOS && !isAndroid) { // on a computer: the QR code, then straight in
    const welcome = await import('./welcome.js').catch(() => null);
    if (force || welcome?.isDesktop()) { await welcome?.desktopPage(); remember(); return; }
  }
  document.querySelector('#first-launch')?.remove();
  const g = guide(), link = location.origin + location.pathname;
  const el = document.createElement('div');
  el.id = 'first-launch';
  el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'fl-title');
  el.innerHTML = `<div class="fl-body">
      <div class="logo"></div>
      <h1 id="fl-title">Put Lens on your Home Screen</h1>
      <p>${g.intro}</p>
      <button class="btn primary" data-install hidden>Install Lens</button>
      <ol>${g.steps}</ol>
      ${g.help ? `<p class="fl-help">${g.help}</p>` : ''}
      <div class="fl-btns">
        ${inApp ? `<a class="btn primary" data-open>Open in ${isIOS ? 'Safari' : 'Chrome'}</a><button class="btn" data-copy>Copy link</button>` : ''}
        <button class="btn" data-go>${force ? 'Close' : 'Use Lens here instead'}</button>
      </div>
      ${force ? '' : '<p class="fl-help">Photos you take here stay in this browser. They don’t move to the installed app.</p>'}
      <small data-progress aria-live="polite"></small>
    </div>`;
  document.body.append(el);
  const $ = s => el.querySelector(s);
  if (inApp) {
    // both open the phone's real browser from inside another app where that app allows it
    $('[data-open]').href = isIOS ? link.replace(/^http/, 'x-safari-http') : `intent://${link.replace(/^https?:\/\//, '')}#Intent;scheme=https;package=com.android.chrome;end`;
    $('[data-copy]').onclick = async e => {
      const b = e.currentTarget;
      try { await navigator.clipboard.writeText(link); b.textContent = 'Link copied ✓'; }
      catch { // no clipboard here: show it so it can be copied by hand
        const i = document.createElement('input'); i.readOnly = true; i.value = link; i.className = 'fl-link'; b.replaceWith(i); i.focus(); i.select();
      }
    };
  }
  // Android and desktop Chrome can install from a real button (caught early in index.html)
  const inst = $('[data-install]'), offer = () => { inst.hidden = !window.__lensInstall; };
  offer();
  addEventListener('lens:caninstall', offer);
  inst.onclick = async () => {
    const p = window.__lensInstall; if (!p) return;
    window.__lensInstall = null; offer();
    p.prompt();
    const r = await p.userChoice.catch(() => null);
    if (r?.outcome === 'accepted') { $('#fl-title').textContent = 'Lens is installing'; $('p').textContent = 'Open it from your home screen in a moment.'; }
  };
  // the offline download only reports here; it never holds anyone up
  const note = $('[data-progress]');
  const onMsg = ({ data: d }) => {
    if (d?.type === 'status' && d.complete) note.textContent = 'Works with no internet ✓';
    else if (d?.type === 'progress' && d.total) note.textContent = `Saving for use without internet · ${fmtBytes(d.bytes)} of ${fmtBytes(d.total)}`;
  };
  const sw = navigator.serviceWorker;
  sw?.addEventListener('message', onMsg);
  sw?.getRegistration().then(r => r?.active?.postMessage({ type: 'status' })).catch(() => {});
  return new Promise(res => {
    $('[data-go]').onclick = () => {
      remember();
      sw?.removeEventListener('message', onMsg); removeEventListener('lens:caninstall', offer);
      el.classList.add('out'); setTimeout(() => el.remove(), 300);
      if (!force) setTimeout(() => toast('To install later: ⋯ › Home Screen app', 3000), 1200);
      res();
    };
  });
}
