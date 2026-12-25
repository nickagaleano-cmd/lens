// Lens service worker: precaches every file the app needs (JS, CSS, ML
// models, wasm, LUTs, icons, splash screens) so it runs with zero network after
// the first visit. VERSION is a content hash, so any change installs a clean
// new cache and the old one is deleted. Built by tools/build-pages.mjs
// <precache>
const VERSION = 'lens-733860833c';
const PRECACHE = [
  ['./', 15227, 'a2431fdcdc6c5600'],
  ['abrilfatface.woff2', 13128, '804040b2e060e7ed'],
  ['aesthetic-worker.js', 2543, 'b2eb084e8c491c82'],
  ['aesthetic.js', 3058, 'c6bce336279d19db'],
  ['aimask.js', 14195, '938259269f441c3a'],
  ['app.js', 128735, 'ed15e513ac1bc56e'],
  ['archivoblack.woff2', 9792, '4eca2abdbbc1998c'],
  ['autopilot.js', 30228, '0422d14dbe0011fb'],
  ['backup.js', 8226, 'cbb88a4846830c4f'],
  ['bebasneue.woff2', 8596, '441b026df205d289'],
  ['blaze_face_short_range.tflite', 229746, 'b4578f35940bf5a1'],
  ['borders.js', 1378, '4cc01afb07038eca'],
  ['camera.js', 14735, 'e87129dcd0423fc3'],
  ['caveat.woff2', 51068, 'b0dcb468db618149'],
  ['creative-ui.js', 49403, '0a15b2e5dcf63a96'],
  ['creative.js', 52065, '950cf8eedbef1ff1'],
  ['curves.js', 4998, 'b93b7d50be60d049'],
  ['db.js', 9194, 'ce251c4808f8aac1'],
  ['debug.js', 2894, '30ac4d7dc157edc9'],
  ['diag.js', 801, '1946d66b75b8bd01'],
  ['editor.js', 67702, '41a6ca0f148f384e'],
  ['efficientdet_lite0.tflite', 4602795, '0720bf247bd76e65'],
  ['enhance.js', 2799, 'be60f637ec110bf7'],
  ['exif.js', 5610, 'eb1c3ec9fd0876e4'],
  ['face_landmarker.task', 3758596, '64184e229b263107'],
  ['favicon-32.png', 387, '7414a6cbfbb21933'],
  ['first-launch.js', 7453, '937cf079e95cc67b'],
  ['fonts.js', 2071, '6617a89accac2943'],
  ['frames.js', 3475, 'a889a6a8065168d2'],
  ['framing.js', 6542, 'a862b98371ccc149'],
  ['gl.js', 46999, 'a037a1302953254a'],
  ['icon-180.png', 2241, 'ba97fe5db851a4ac'],
  ['icon-192.png', 2506, '4f7450841e7a54f7'],
  ['icon-512.png', 9313, 'a2144aa9cca0441a'],
  ['index.html', 15227, 'a2431fdcdc6c5600'],
  ['level.js', 6247, '924c642962681607'],
  ['library.js', 47457, 'ba29345dbdf3ba19'],
  ['lobster.woff2', 17068, '91f29167fda1cb92'],
  ['lut-amber.png', 718281, 'd72f0cf76429501e'],
  ['lut-bloom.png', 777426, 'be68bf88aec054d7'],
  ['lut-chalk.png', 20511, '14b0049e1a9e1fb9'],
  ['lut-coast.png', 749726, 'd2472e9b61af182a'],
  ['lut-dusk.png', 691494, '468fec31c4ffebb2'],
  ['lut-frost.png', 740019, 'fcf1df7ba65dc26e'],
  ['lut-honey.png', 601815, '279d57e5f00e4e39'],
  ['lut-ink.png', 25737, 'dcd8af18cbdc03da'],
  ['lut-meadow.png', 707763, '5b6aa6bbf979eb0b'],
  ['lut-rust.png', 807193, '56582585e9baf895'],
  ['lut-tide.png', 48597, '20ec02204c02c66d'],
  ['lut-vivid.png', 461565, '795bf5eda350c0e6'],
  ['magic_touch.tflite', 6227884, 'e24338a717c1b7ad'],
  ['manifest.json', 744, '5dbbe4675871c131'],
  ['maskable-512.png', 7464, 'c68d9781b3298dee'],
  ['masks.js', 6138, 'b23d8a04ced72ab5'],
  ['mobilenet_v3_small.tflite', 4117670, 'bbbb4c51a55a5390'],
  ['monoton.woff2', 16492, 'b7967c18b0fd51c8'],
  ['nature.js', 8438, '35119fc075687643'],
  ['night.js', 5627, '2d2993a0f4ef1aff'],
  ['nima_aesthetic_fp16.tflite', 6448632, 'a5051a0fcced7356'],
  ['nunito.woff2', 16480, 'cb6caab0b391d604'],
  ['pacifico.woff2', 22296, '1a47a54e53bbfd3c'],
  ['permanentmarker.woff2', 29296, '37202f2915830dbf'],
  ['photoinfo.js', 9885, '2ee9d8477e0bd429'],
  ['photoscore.js', 4697, '19e1cca3dd8c5af7'],
  ['playfairdisplay.woff2', 23220, '7b6f88da291e0848'],
  ['pose_landmarker_lite.task', 5777746, '59929e1d1ee95287'],
  ['poses.js', 3775, '91f15ec5bc2556e7'],
  ['presets.js', 3463, 'b24ffc3d0371817f'],
  ['qrcode.js', 56694, '18ae399f81182bc9'],
  ['recover.html', 13841, '6f47a94134795c28'],
  ['refs-ui.js', 8667, '3d4e02fba0b6d273'],
  ['refs.js', 7411, 'b24d3fc927c3adc1'],
  ['render.js', 6890, '55912c8f56f384c6'],
  ['righteous.woff2', 12136, '17bb3e21ead29ad2'],
  ['scene.js', 19088, 'c7d384b121c3846f'],
  ['score.js', 44396, '2a31cb6c09abaab4'],
  ['selfie_segmenter.tflite', 249537, '191ac9529ae506ee'],
  ['spacemono.woff2', 9552, 'af7cf6d2b897ec45'],
  ['specialelite.woff2', 53040, '3cf06771841c778d'],
  ['splash-1080x2340.png', 18392, '524f73f56111fb67'],
  ['splash-1125x2436.png', 19959, 'd463076f590ccadf'],
  ['splash-1170x2532.png', 20901, 'e293b492af8a1295'],
  ['splash-1179x2556.png', 21583, 'f4da6fde4c649662'],
  ['splash-1206x2622.png', 22041, '422e436d09079694'],
  ['splash-1242x2688.png', 23186, 'c40fbf647c6e8f21'],
  ['splash-1260x2736.png', 23718, '73ab41528917bc49'],
  ['splash-1284x2778.png', 24292, '990fb989ea88858d'],
  ['splash-1290x2796.png', 24491, '53b6283a09621ecc'],
  ['splash-1320x2868.png', 25465, '411d2cfab948d4ee'],
  ['splash-750x1334.png', 9042, '15537b83d09b21d5'],
  ['splash-828x1792.png', 11863, '1e52058eb830d13e'],
  ['stickers.js', 14701, 'ff905c785b039534'],
  ['style.css', 66823, '898c7b93b1858bb8'],
  ['styles.js', 34019, '28526d709fa33d11'],
  ['tf-backend-cpu.min.js', 132422, '4f232e90455e04cc'],
  ['tf-core.min.js', 294062, '0924438788ff7da5'],
  ['tf-tflite.min.js', 1219490, '2fb09bf069728bf4'],
  ['tflite_web_api_cc_simd.js', 78797, 'd5c71816525140d7'],
  ['tflite_web_api_cc_simd.wasm', 3689633, '40f49cc2d458ec09'],
  ['util.js', 24088, 'd280e5b7f681fbe2'],
  ['vision-worker.js', 23869, 'f890075fabe7e410'],
  ['vision.js', 9565, '0614f146bcafc48e'],
  ['vision_bundle.mjs', 155990, 'fb0c02c296f44ce0'],
  ['vision_wasm_module_internal.js', 336662, 'd299962494903617'],
  ['vision_wasm_module_internal.wasm', 14665738, 'a269e84b12aefc93'],
  ['welcome.js', 6594, 'f868b21f52427c2e'],
];
// </precache>
const URLS = PRECACHE.map(p => p[0]);
const TOTAL = PRECACHE.reduce((s, p) => s + p[1], 0);

// Tell every open page how far the offline download has got (bytes).
async function report(msg) {
  for (const c of await self.clients.matchAll({ includeUncontrolled: true })) c.postMessage(msg);
}

// A phone on mobile data drops the odd request; one hiccup shouldn't sink the whole download.
// Every download is checked against its content hash. Hosting can serve one file
// from an older version for some minutes after an update; storing such a mix once
// broke the library for good ("Importing binding name … is not found"). A wrong
// file is asked for again under a unique address; if it stays wrong, the update
// is dropped and the version that works stays.
async function fetchRetry(url, hash, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      const ask = i === 1 ? url : `${url}${url.includes('?') ? '&' : '?'}v=${hash}-${i}`;
      const res = await fetch(new Request(ask, { cache: 'reload' }));
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      const buf = await res.arrayBuffer();
      if (hash && (await shortHash(buf)) !== hash) throw new Error(`${url}: not this version`);
      return stored(buf, res.headers);
    } catch (err) {
      if (i >= tries) throw err;
    }
    await new Promise(r => setTimeout(r, 1000 * i));
  }
}

// Updates reuse every file the previous version already holds with the same
// content hash, so an update downloads only what changed (KBs, not ~49 MB) and
// finishes before iOS suspends a closed Home Screen app.
const shortHash = async buf => [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
// 'no-cache': Safari must ask this worker each time instead of reusing a copy it
// kept in memory from the previous version.
const stored = (buf, from) => { const h = new Headers(from); h.set('Cache-Control', 'no-cache'); return new Response(buf, { status: 200, statusText: 'OK', headers: h }); };
async function fromOldCache(url, hash) {
  if (!hash) return null;
  for (const k of await caches.keys()) {
    if (k === VERSION || !k.startsWith('lens-')) continue;
    const old = await (await caches.open(k)).match(url);
    if (!old) continue;
    const buf = await old.arrayBuffer();
    if ((await shortHash(buf)) === hash) return stored(buf, old.headers);
  }
  return null;
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    const queue = PRECACHE.slice().sort((a, b) => b[1] - a[1]); // big files first, small ones fill in
    let bytes = 0, last = 0;
    // 4 at a time; cache: 'reload' bypasses the HTTP cache so a new version never stores stale files.
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const [url, size, hash] = queue.shift();
        await cache.put(url, (await fromOldCache(url, hash).catch(() => null)) || (await fetchRetry(url, hash)));
        bytes += size;
        if (Date.now() - last > 250 || !queue.length) { last = Date.now(); report({ type: 'progress', bytes, total: TOTAL, version: VERSION }); }
      }
    }));
    if (await oldIsMixed()) await self.skipWaiting(); // the running version can't work: don't wait for it
    // A first install activates at once. An update waits until the app says so
    // (on a fresh launch, or when you tap "Update available"), so a running page
    // never mixes files from two versions.
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const wasMixed = await oldIsMixed();
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k); // old app files only; photos live in IndexedDB
    await self.clients.claim();
    // a page whose app code never started can't reload itself
    if (wasMixed) for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate(c.url).catch(() => {});
    await report(await cacheStatus());
  })());
});

// Version ee983753a4 went out without the hash check above. If this phone holds a
// mixed copy of it, its app can't fix itself, so this update takes over directly.
const EE98 = { 'aesthetic-worker.js': '30f56a9c5b2e013d', 'aesthetic.js': '6a6576f39d123904', 'aimask.js': '3ef96f8e12e4a733', 'app.js': '540b549cfe1d207c', 'autopilot.js': '0c30d3314f8278e7', 'backup.js': 'abfb758d6e25bc87', 'borders.js': '4cc01afb07038eca', 'camera.js': '0b4fc5b8ec6b992d', 'creative-ui.js': '8bac210600395d1b', 'creative.js': '950cf8eedbef1ff1', 'curves.js': 'b93b7d50be60d049', 'db.js': '0c9a4c691030159c', 'debug.js': 'c3566bcd1c9aeea3', 'diag.js': '1946d66b75b8bd01', 'editor.js': 'e44d102bb64e6c75', 'enhance.js': 'be60f637ec110bf7', 'exif.js': 'eb1c3ec9fd0876e4', 'first-launch.js': '861cfbb6f5a73042', 'fonts.js': '6617a89accac2943', 'frames.js': 'a889a6a8065168d2', 'framing.js': 'a862b98371ccc149', 'gl.js': '60697c53ecced3cd', 'index.html': 'cd42b6f523c0cf06', 'install.js': '1bd1ec6ede426460', 'level.js': '924c642962681607', 'library.js': '34a02e058bdeba20', 'masks.js': 'b23d8a04ced72ab5', 'night.js': '2d2993a0f4ef1aff', 'photoinfo.js': '8297c112b7ba28e9', 'poses.js': '91f15ec5bc2556e7', 'presets.js': '1f313133d42ee0d8', 'render.js': '86355440a61dc604', 'scene.js': '4674e5844961189f', 'score.js': '9eca1725a1a90b62', 'stickers.js': 'ff905c785b039534', 'styles.js': 'd9e5d0a10fbfc3cb', 'util.js': '4945be43b97633e0', 'vision-worker.js': 'ee8813169e9df4a4', 'vision.js': '5d8ea0aa60a273e1', 'welcome.js': 'f868b21f52427c2e' };
async function oldIsMixed() {
  try {
    if (!(await caches.has('lens-ee983753a4'))) return false;
    const old = await caches.open('lens-ee983753a4');
    for (const [f, h] of Object.entries(EE98)) {
      const r = await old.match(f);
      if (!r || (await shortHash(await r.arrayBuffer())) !== h) return true;
    }
  } catch { /* can't tell: update the normal way */ }
  return false;
}

// "Repair app" (recovery page): re-checks every stored app file and downloads
// the wrong or missing ones again. Photos are in IndexedDB and never touched.
async function repair() {
  const cache = await caches.open(VERSION);
  let fixed = 0, failed = 0;
  for (const [url, , hash] of PRECACHE) {
    const hit = await cache.match(url);
    if (hit && (await shortHash(await hit.arrayBuffer())) === hash) continue;
    try { await cache.put(url, await fetchRetry(url, hash, 2)); fixed++; } catch { failed++; }
  }
  return { type: 'repaired', version: VERSION, fixed, failed };
}

async function cacheStatus() {
  const cache = await caches.open(VERSION);
  const have = await Promise.all(URLS.map(u => cache.match(u)));
  const bytes = PRECACHE.reduce((s, p, i) => s + (have[i] ? p[1] : 0), 0);
  return { type: 'status', version: VERSION, complete: have.every(Boolean), files: URLS.length, bytes, total: TOTAL };
}

self.addEventListener("message", async e => {
  if (e.data?.type === 'skipWaiting') { self.skipWaiting(); return; }
  if (e.data?.type === 'status') e.source?.postMessage(await cacheStatus());
  if (e.data?.type === 'repair') { const src = e.source; e.waitUntil(repair().then(r => src?.postMessage(r))); }
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    if (req.mode === 'navigate') {
      const page = /recover(\.html)?$/.test(new URL(req.url).pathname) ? 'recover.html' : 'index.html';
      return (await cache.match(page)) || fetch(req);
    }
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      // an app file missing from the cache: fetch it, but keep it only if it belongs to this version
      const path = new URL(req.url).pathname, base = new URL('./', location.href).pathname, own = PRECACHE.find(p => base + p[0] === path);
      if (!own) return await fetch(req);
      try {
        const res = await fetchRetry(own[0], own[2], 1);
        cache.put(own[0], res.clone());
        return res;
      } catch { return await fetch(req); } // iOS cleared the cache and a newer version is online: use it as it is, don't store it
    } catch {
      return new Response('', { status: 504, statusText: 'Offline' });
    }
  })());
});
