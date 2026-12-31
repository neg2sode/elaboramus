/* Elaboramus service worker: the app opens and draws with no network.

   The deploy replaces VERSION with the commit sha and adds ?v=<sha> to every
   script and stylesheet link in index.html, so a deployed asset URL never
   changes content. The page and all it loads come from the copy on the device,
   so every launch is the same with a good network, a bad one or none. A new
   deploy is looked for and fetched, whole, behind the loading screen, which
   fills meanwhile (index.html, renew); on a slow network it shows on the launch
   after. (The page
   came from the network first until Dec 31, 2026: the launch after a deploy
   then waited for every new file, white in dark mode too.) Other files come
   from the network, or the copy if it hasn't answered in PATIENCE ms. Locally (VERSION
   'dev') everything goes to the network first, so edits show on reload.

   Only this site's own files are handled; the relay (ntfy.sh) and anything
   else cross-origin passes straight through. */
'use strict';

const VERSION = 'dev';
const CACHE = 'elaboramus-' + VERSION;
const PATIENCE = 1500;

// Everything index.html loads (versioned when deployed); test/sw.test.js
// checks this against index.html. STATIC files keep their plain address: the
// manifest and icons, and the QR decoder that pair-qr.js loads on demand.
const ASSETS = [
  'css/app.css',
  'vendor/qrcode-generator.js',
  'js/model.js',
  'js/store.js',
  'js/peers.js',
  'js/canvas.js',
  'js/page.js',
  'js/select.js',
  'js/files.js',
  'js/relay.js',
  'js/mesh.js',
  'js/pair-qr.js',
  'js/input.js',
  'js/bin.js',
  'js/ui.js',
];
const STATIC = ['vendor/jsQR.js', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

const versioned = p => (VERSION === 'dev' ? p : p + '?v=' + VERSION);

if (typeof module === 'object' && module.exports) {
  module.exports = { ASSETS, STATIC };
} else {
  self.addEventListener('install', e => {
    e.waitUntil(keepAll().then(() => self.skipWaiting()));
  });

  // The version before stays too: a page of it may still be loading its files.
  self.addEventListener('activate', e => {
    e.waitUntil(caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('elaboramus-') && k !== CACHE).slice(0, -1).map(k => caches.delete(k))))
      .then(() => self.clients.claim()));
  });

  self.addEventListener('fetch', e => {
    const req = e.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;
    if (req.mode === 'navigate') {
      // Any address on the site is the one page (#/page/…, #482917, ?sysundo).
      e.respondWith(VERSION === 'dev' ? networkFirst(req, './') : cacheFirst(req, './'));
    } else if (VERSION === 'dev' || !url.searchParams.has('v')) {
      e.respondWith(networkFirst(req, null));
    } else {
      e.respondWith(cacheFirst(req));
    }
  });
}

// Keep this version: its page and everything that page loads. Just after a
// deploy the browser, or the site, may still give out the page before; its
// scripts aren't among these, and it wouldn't open offline. Then nothing is
// kept, the last version stays, and the browser tries again on a later visit.
async function keepAll() {
  const page = await fetch('./', { cache: 'reload' });
  if (!page.ok || (VERSION !== 'dev' && !(await page.clone().text()).includes('?v=' + VERSION))) throw new Error('not this version\'s page');
  const cache = await caches.open(CACHE);
  const files = [...ASSETS.map(versioned), ...STATIC];
  let kept = 0;
  const all = await Promise.all(files.map(async f => {
    const res = await fetch(f, { cache: 'reload' });
    if (!res.ok) throw new Error(f + ': ' + res.status);
    const body = await res.blob();
    tell(++kept, files.length);
    return [f, new Response(body, { headers: res.headers })];
  }));
  await Promise.all(all.map(([f, res]) => cache.put(f, res)));
  await cache.put('./', page);
}
// How far along it is, for the loading screen.
async function tell(kept, of) {
  for (const c of await self.clients.matchAll({ includeUncontrolled: true })) c.postMessage({ kept, of });
}

async function networkFirst(req, fallback) {
  const cache = await caches.open(CACHE);
  const net = (VERSION === 'dev' ? fetchFresh(req.url) : fetch(req)).then(res => {
    // A newer page isn't kept here: its scripts come with its own version.
    if (res.ok && (VERSION === 'dev' || !fallback)) cache.put(fallback || req, res.clone());
    return res;
  });
  const kept = () => cache.match(fallback || req, { ignoreSearch: !fallback && VERSION === 'dev' });
  let timer;
  const late = new Promise(res => { timer = setTimeout(res, PATIENCE); }).then(kept).then(hit => hit || net);
  try {
    return await Promise.race([net, late]);
  } catch (err) {
    const hit = await kept();
    if (hit) return hit;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Local files, checked with the server every time. It sends no cache lifetime,
// so the browser would guess one and reuse an old script beside a new one,
// which breaks the app; the header stops its memory cache doing that too.
async function fetchFresh(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  const headers = new Headers(res.headers);
  headers.set('Cache-Control', 'no-cache');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function cacheFirst(req, page) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(page || req) || (!page && await caches.match(req));
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && !page) cache.put(req, res.clone());      // a page only with its files (keepAll)
  return res;
}
