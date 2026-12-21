// Lens service worker: precaches every file the app needs (JS, CSS, ML
// models, wasm, LUTs, icons, splash screens) so it runs with zero network after
// the first visit. VERSION is a content hash, so any change installs a clean
// new cache and the old one is deleted. Built by tools/build-pages.mjs
// <precache>
const VERSION = 'lens-a11f562001';
const PRECACHE = [
  ['./', 10665],
  ['app.js', 54907],
  ['backup.js', 7812],
  ['blaze_face_short_range.tflite', 229746],
  ['borders.js', 5105],
  ['camera.js', 8438],
  ['curves.js', 4998],
  ['db.js', 4598],
  ['editor.js', 36633],
  ['efficientdet_lite0.tflite', 4602795],
  ['enhance.js', 1557],
  ['face_landmarker.task', 3758596],
  ['favicon-32.png', 387],
  ['first-launch.js', 5193],
  ['frames.js', 3475],
  ['framing.js', 6370],
  ['gl.js', 30045],
  ['icon-180.png', 2241],
  ['icon-192.png', 2506],
  ['icon-512.png', 9313],
  ['index.html', 10665],
  ['install.js', 3806],
  ['library.js', 32437],
  ['lut-amber.png', 718281],
  ['lut-bloom.png', 777426],
  ['lut-chalk.png', 20511],
  ['lut-coast.png', 749726],
  ['lut-dusk.png', 691494],
  ['lut-frost.png', 740019],
  ['lut-honey.png', 601815],
  ['lut-ink.png', 25737],
  ['lut-meadow.png', 707763],
  ['lut-rust.png', 807193],
  ['lut-tide.png', 48597],
  ['lut-vivid.png', 461565],
  ['manifest.json', 692],
  ['maskable-512.png', 7464],
  ['masks.js', 6138],
  ['night.js', 5627],
  ['pose_landmarker_lite.task', 5777746],
  ['poses.js', 3775],
  ['presets.js', 2865],
  ['render.js', 5588],
  ['score.js', 18251],
  ['selfie_segmenter.tflite', 249537],
  ['splash-1080x2340.png', 18392],
  ['splash-1125x2436.png', 19959],
  ['splash-1170x2532.png', 20901],
  ['splash-1179x2556.png', 21583],
  ['splash-1206x2622.png', 22041],
  ['splash-1242x2688.png', 23186],
  ['splash-1260x2736.png', 23718],
  ['splash-1284x2778.png', 24292],
  ['splash-1290x2796.png', 24491],
  ['splash-1320x2868.png', 25465],
  ['splash-750x1334.png', 9042],
  ['splash-828x1792.png', 11863],
  ['style.css', 35869],
  ['util.js', 16894],
  ['vision-worker.js', 16880],
  ['vision.js', 3468],
  ['vision_bundle.mjs', 155990],
  ['vision_wasm_module_internal.js', 336662],
  ['vision_wasm_module_internal.wasm', 14665738],
];
// </precache>
const URLS = PRECACHE.map(p => p[0]);
const TOTAL = PRECACHE.reduce((s, p) => s + p[1], 0);

// Tell every open page how far the offline download has got (bytes).
async function report(msg) {
  for (const c of await self.clients.matchAll({ includeUncontrolled: true })) c.postMessage(msg);
}

// A phone on mobile data drops the odd request; one hiccup shouldn't sink the whole download.
async function fetchRetry(url, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(new Request(url, { cache: 'reload' }));
      if (res.ok) return res;
      if (i >= tries) throw new Error(`${url}: ${res.status}`);
    } catch (err) {
      if (i >= tries) throw err;
    }
    await new Promise(r => setTimeout(r, 1000 * i));
  }
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    const queue = PRECACHE.slice().sort((a, b) => b[1] - a[1]); // big files first, small ones fill in
    let bytes = 0, last = 0;
    // 4 at a time; cache: 'reload' bypasses the HTTP cache so a new version never stores stale files.
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const [url, size] = queue.shift();
        await cache.put(url, await fetchRetry(url));
        bytes += size;
        if (Date.now() - last > 250 || !queue.length) { last = Date.now(); report({ type: 'progress', bytes, total: TOTAL, version: VERSION }); }
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
    await self.clients.claim();
    await report(await cacheStatus());
  })());
});

async function cacheStatus() {
  const cache = await caches.open(VERSION);
  const have = await Promise.all(URLS.map(u => cache.match(u)));
  const bytes = PRECACHE.reduce((s, p, i) => s + (have[i] ? p[1] : 0), 0);
  return { type: 'status', version: VERSION, complete: have.every(Boolean), files: URLS.length, bytes, total: TOTAL };
}

self.addEventListener('message', async e => {
  if (e.data?.type === 'status') e.source?.postMessage(await cacheStatus());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    if (req.mode === 'navigate') return (await cache.match('index.html')) || fetch(req);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    } catch {
      return new Response('', { status: 504, statusText: 'Offline' });
    }
  })());
});
