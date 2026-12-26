/* Service worker: offline app shell + receives EPUB and PDF files shared from other Android apps. */
importScripts('db.js');
const CACHE = 'alam-reader-v3';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'db.js', 'pdfview.js', 'privacy.html',
  'lib/epub.min.js', 'lib/jszip.min.js',
  'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'];
// The PDF engine is fetched in the background as well, so PDFs open offline. A failure here does not block
// the install: anything missing is cached the first time it is used.
const PDF = ['pdf.min.mjs', 'pdf.worker.min.mjs', 'wasm/openjpeg.wasm', 'wasm/jbig2.wasm', 'wasm/qcms_bg.wasm',
  'iccs/CGATS001Compat-v2-micro.icc',
  'standard_fonts/FoxitDingbats.pfb', 'standard_fonts/FoxitFixed.pfb', 'standard_fonts/FoxitFixedBold.pfb',
  'standard_fonts/FoxitFixedBoldItalic.pfb', 'standard_fonts/FoxitFixedItalic.pfb', 'standard_fonts/FoxitSerif.pfb',
  'standard_fonts/FoxitSerifBold.pfb', 'standard_fonts/FoxitSerifBoldItalic.pfb', 'standard_fonts/FoxitSerifItalic.pfb',
  'standard_fonts/FoxitSymbol.pfb', 'standard_fonts/LiberationSans-Bold.ttf', 'standard_fonts/LiberationSans-BoldItalic.ttf',
  'standard_fonts/LiberationSans-Italic.ttf', 'standard_fonts/LiberationSans-Regular.ttf'].map(f => 'lib/pdfjs/' + f);
const fresh = (u) => new Request(u, { cache: 'reload' });   // skip the browser's own cache so a new version is complete

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(async (c) => {
    await c.addAll(SHELL.map(fresh));
    await Promise.allSettled(PDF.map(u => c.add(fresh(u))));
  }).then(() => self.skipWaiting()));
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
