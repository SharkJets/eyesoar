// Offline cache. Template: the build (astro.config.mjs) fills in the version and file list below and writes dist/sw.js.
// Cache-first for everything the build produced; a new build changes VERSION, so phones pick it up next time online.
const CACHE = 'eyesoar-__VERSION__';
const FILES = __FILES__;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      // "/scan" and "/scan/" are the same page
      const hit = (await cache.match(url.pathname)) ?? (await cache.match(url.pathname.replace(/\/?$/, '/')));
      return hit ?? fetch(e.request);
    })(),
  );
});
