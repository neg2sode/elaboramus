/* Elaboramus service worker: the app opens and draws with no network.

   The deploy replaces VERSION with the commit sha and adds ?v=<sha> to every
   script and stylesheet link in index.html, so a deployed asset URL never
   changes content: those are served from the cache first. The page itself is
   fetched from the network first (so a new deploy shows up on the next
   visit) and falls back to the cached copy when offline. Locally (VERSION
   'dev') everything goes to the network first, so edits show on reload.

   Only this site's own files are handled; the relay (ntfy.sh) and anything
   else cross-origin passes straight through. */
'use strict';

const VERSION = 'dev';
const CACHE = 'elaboramus-' + VERSION;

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
    e.waitUntil(caches.open(CACHE)
      .then(c => c.addAll(['./', ...ASSETS.map(versioned), ...STATIC]))
      .then(() => self.skipWaiting()));
  });

  self.addEventListener('activate', e => {
    e.waitUntil(caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('elaboramus-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()));
  });

  self.addEventListener('fetch', e => {
    const req = e.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;
    if (req.mode === 'navigate') {
      // Any address on the site is the one page (#/page/…, #482917, ?sysundo).
      e.respondWith(networkFirst(req, './'));
    } else if (VERSION === 'dev' || !url.searchParams.has('v')) {
      e.respondWith(networkFirst(req, null));
    } else {
      e.respondWith(cacheFirst(req));
    }
  });
}

async function networkFirst(req, fallback) {
  const cache = await caches.open(CACHE);
  try {
    const res = await (VERSION === 'dev' ? fetchFresh(req.url) : fetch(req));
    if (res.ok) cache.put(fallback || req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(fallback || req, { ignoreSearch: !fallback && VERSION === 'dev' });
    if (hit) return hit;
    throw err;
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

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}
