// Offline cache. Template: the build (astro.config.mjs) fills in the version and file list below and writes dist/sw.js.
// Pages: network first, so a phone that can reach the site always runs the current code (a cached old scan page
// can't read newer frames); the cached copy only when offline. Everything else the build produced has a hashed
// name, so cache-first is safe for it. A new build changes VERSION, which refreshes the whole cache.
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
      const cached = async () => (await cache.match(url.pathname)) ?? (await cache.match(url.pathname.replace(/\/?$/, '/')));
      if (e.request.mode === 'navigate') {
        try {
          return await fetch(e.request, { signal: AbortSignal.timeout(3000) }); // a dead Wi-Fi shouldn't hang the app
        } catch {
          return (await cached()) ?? Response.error();
        }
      }
      return (await cached()) ?? fetch(e.request);
    })(),
  );
});
