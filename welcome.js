// First-time experience: the desktop "open it on your phone" page (with a QR
// code generated on the device), the 3-screen tour, and plain-language steps
// for turning the camera back on. Loaded lazily.
import { $, store } from './util.js';

const UA = navigator.userAgent;
export const isIOS = /iP(hone|ad|od)/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isAndroid = /Android/i.test(UA);
export const isDesktop = () => !isIOS && !isAndroid && matchMedia('(pointer: fine)').matches && !navigator.maxTouchPoints;

const LOGO = '<div class="logo" aria-hidden="true"></div>';

function loadQR() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = new URL('./qrcode.js', import.meta.url).href;
    s.onload = () => res(window.qrcode);
    s.onerror = rej;
    document.head.append(s);
  });
}

// Desktop: Lens is made for phones. Show a QR code of this page; resolves when
// the person chooses to carry on here anyway.
export async function desktopPage() {
  const url = location.origin + location.pathname;
  const el = document.createElement('div');
  el.id = 'desk';
  el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'desk-title');
  el.innerHTML = `<div class="desk-card">${LOGO}
      <h1 id="desk-title">Lens is made for your phone</h1>
      <p>Scan this code with your phone’s camera to open Lens. It installs in a few seconds, then works with no internet.</p>
      <div class="qr" role="img" aria-label="QR code for ${url}"></div>
      <small class="url">${url}</small>
      <button class="btn" data-here>Use it on this computer</button>
    </div>`;
  document.body.append(el);
  try {
    const qrcode = await loadQR();
    const q = qrcode(0, 'M'); q.addData(url); q.make();
    $('.qr', el).innerHTML = q.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
  } catch { $('.qr', el).textContent = url; }
  return new Promise(res => {
    $('[data-here]', el).onclick = () => { el.classList.add('out'); setTimeout(() => el.remove(), 250); res(); };
  });
}

// Three skippable screens on the first launch of the installed app.
const SLIDES = [
  {
    title: 'Follow the yellow box',
    text: 'Lens finds the best framing for you. Move until the box turns green, then shoot. The frame button at the top hides it.',
    art: '<svg viewBox="0 0 120 90" aria-hidden="true"><rect x="4" y="4" width="112" height="82" rx="8" class="t-bg"/><circle cx="68" cy="36" r="9" class="t-fg"/><path d="M52 78c2-16 10-24 16-24s14 8 16 24" class="t-fg"/><rect x="38" y="14" width="64" height="66" rx="4" class="t-box"/></svg>',
  },
  {
    title: 'Edit like a pro',
    text: 'Filters, light, color, grading and AI masks for the subject or sky. Everything runs on your phone, no internet needed.',
    art: '<svg viewBox="0 0 120 90" aria-hidden="true"><rect x="4" y="4" width="112" height="82" rx="8" class="t-bg"/><g class="t-sl"><path d="M18 28h84"/><circle cx="40" cy="28" r="6" class="k1"/><path d="M18 46h84"/><circle cx="76" cy="46" r="6" class="k2"/><path d="M18 64h84"/><circle cx="56" cy="64" r="6" class="k3"/></g></svg>',
  },
  {
    title: 'Nothing is permanent',
    text: 'Your original photo is always kept. Undo, tap any step in the history, or Revert to original at any time.',
    art: '<svg viewBox="0 0 120 90" aria-hidden="true"><rect x="4" y="4" width="112" height="82" rx="8" class="t-bg"/><path d="M44 36h30a16 16 0 0 1 0 32H52" class="t-undo"/><path d="M52 26l-10 10 10 10" class="t-undo"/></svg>',
  },
];

export function tour({ force = false } = {}) {
  if (!force && store.get('tourDone', false)) return Promise.resolve();
  store.set('tourDone', true);
  const el = document.createElement('div');
  el.id = 'tour';
  el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Welcome to Lens');
  el.innerHTML = `<button class="tour-skip" data-skip>Skip</button>
    <div class="tour-track">${SLIDES.map((s, i) => `<section class="tour-slide" aria-hidden="${i ? 'true' : 'false'}"><div class="tour-art">${s.art}</div><h2>${s.title}</h2><p>${s.text}</p></section>`).join('')}</div>
    <div class="tour-dots" aria-hidden="true">${SLIDES.map(() => '<i></i>').join('')}</div>
    <button class="btn primary tour-next" data-next>Next</button>`;
  document.body.append(el);
  let i = 0;
  const track = $('.tour-track', el), next = $('[data-next]', el), dots = [...el.querySelectorAll('.tour-dots i')], slides = [...el.querySelectorAll('.tour-slide')];
  const go = k => {
    i = Math.max(0, Math.min(SLIDES.length - 1, k));
    track.style.transform = `translateX(${-i * 100}%)`;
    dots.forEach((d, j) => d.classList.toggle('on', j === i));
    slides.forEach((s, j) => s.setAttribute('aria-hidden', String(j !== i)));
    next.textContent = i === SLIDES.length - 1 ? 'Start shooting' : 'Next';
    $('h2', slides[i]).focus?.();
  };
  go(0);
  // swipe between slides
  let sx = null;
  el.addEventListener('pointerdown', e => { sx = e.clientX; });
  el.addEventListener('pointerup', e => { if (sx == null) return; const dx = e.clientX - sx; sx = null; if (Math.abs(dx) > 40) go(i + (dx < 0 ? 1 : -1)); });
  return new Promise(res => {
    const done = () => { el.classList.add('out'); setTimeout(() => el.remove(), 250); res(); };
    $('[data-skip]', el).onclick = done;
    next.onclick = () => (i === SLIDES.length - 1 ? done() : go(i + 1));
  });
}

// Steps to re-enable a blocked camera, for this device.
export function cameraHelp(standalone) {
  if (isIOS) {
    return `<ol class="help">
      <li>Open the <b>Settings</b> app.</li>
      <li>Go to <b>Apps › Safari › Camera</b> (on iOS 17 and earlier: <b>Safari › Camera</b>).</li>
      <li>Choose <b>Ask</b> or <b>Allow</b>.</li>
      <li>Come back to Lens${standalone ? ', close it (swipe up) and open it again' : ' and reload the page'}.</li></ol>`;
  }
  if (isAndroid) {
    return standalone
      ? `<ol class="help"><li>Press and hold the <b>Lens</b> icon › <b>App info</b>.</li><li><b>Permissions › Camera › Allow</b>.</li><li>Open Lens again.</li></ol>`
      : `<ol class="help"><li>Tap the <b>lock / settings</b> icon left of the address.</li><li><b>Permissions › Camera › Allow</b>.</li><li>Reload the page.</li></ol>`;
  }
  return `<ol class="help"><li>Click the <b>camera</b> or <b>lock</b> icon in the address bar.</li><li>Allow the camera for this site.</li><li>Reload the page.</li></ol>`;
}
