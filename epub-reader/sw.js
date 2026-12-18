/* Service worker: offline app shell + receives EPUBs shared from other Android apps. */
importScripts('db.js');
const CACHE = 'alam-reader-v1';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'db.js', 'lib/epub.min.js', 'lib/jszip.min.js',
  'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Android share sheet -> POST share-target
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const form = await e.request.formData();
        for (const f of form.getAll('books')) {
          if (f && f.size) await DB.add('inbox', { name: f.name, blob: f });
        }
      } catch (err) { /* ignore */ }
      const all = await self.clients.matchAll({ type: 'window' });
      all.forEach(c => c.postMessage('inbox'));
      return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // cache first, then refresh in background (stale-while-revalidate)
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    const hit = await cache.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then(res => { if (res.ok) cache.put(e.request, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});
