// Robo-Sniper: offline copy of the game.
//
// The game is one page plus a recorded voice pack. This keeps a copy of both (and the icons)
// so the game starts at once and still works with no network. Only https:// and localhost can
// use a service worker; opening index.html straight from a folder works without one.
//
// Everything is asked from the network first. When the network answers within WAIT_MS that
// answer wins, so a new deploy shows up at once; when it is slow, the copy is used at once and
// the network's answer replaces it in the background.
//
// CACHE is the one thing to change by hand: bump it whenever an old copy must not be served
// any more (the old cache is deleted when the new version activates).

const CACHE = 'robo-sniper-2026-12-28';
const WAIT_MS = 1500;

const SCOPE = new URL('./', self.location.href);            // .../robo-sniper/
const INDEX = new URL('index.html', SCOPE);                 // the one page (also what "/" serves)
const FILES = ['index.html', 'voice-pack.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'].map(f => new URL(f, SCOPE).pathname);
const PRECACHE = ['index.html', 'voice-pack.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'].map(f => new URL(f, SCOPE).href);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(PRECACHE.map(async url => {
      try {
        // cache: 'reload' skips the browser's HTTP cache, so the copy is what the server has now
        const res = await fetch(url, { cache: 'reload' });
        if (res.ok) await cache.put(url, res);
      } catch (e) { /* offline during install: whatever is missing is filled in as it loads */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name !== CACHE).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

// The copy is kept under the plain address, so "index.html?selftest=1" and "index.html" share it.
function copyKey(request) {
  const url = new URL(request.url);
  url.search = '';
  url.hash = '';
  if (url.pathname === SCOPE.pathname) url.pathname = INDEX.pathname;
  return url.href;
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  const key = copyKey(request);
  const cached = await cache.match(key);
  let timer = null;
  const slow = new Promise(resolve => { timer = setTimeout(() => resolve(null), WAIT_MS); });
  const network = fetch(request).then(res => {
    if (res.ok) cache.put(key, res.clone());      // the copy follows whatever the server says now
    return res;
  }).catch(() => null);
  const first = await Promise.race([network, slow]);
  clearTimeout(timer);
  if (first) return first;
  if (cached) return cached;                      // the network answer, if it ever comes, still refreshes the copy
  return (await network) || Response.error();
}

function handles(request) {
  if (request.method !== 'GET') return false;
  const url = new URL(request.url);
  if (url.origin !== SCOPE.origin) return false;
  if (!url.pathname.startsWith(SCOPE.pathname)) return false;
  if (request.mode === 'navigate') return url.pathname === SCOPE.pathname || url.pathname === INDEX.pathname;
  return FILES.includes(url.pathname);
}

self.addEventListener('fetch', event => {
  if (!handles(event.request)) return;
  event.respondWith(networkFirst(event.request));
});
