/* 书斋 service worker: lets the app open with no network.
   The app's own files are always fetched fresh when online (saved copy only when offline);
   libraries and fonts from the CDNs are kept once downloaded.
   Bump VERSION whenever this file changes. */
const VERSION = 'sz-v7';
const SHARE = 'szshare';   // not 'sz-…', so updates don't wipe files waiting to be added
const SHELL = ['./', './index.html', './config.js', './manifest.webmanifest?v=7', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];
const LIBS = [
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.50.5/dist/umd/supabase.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.6.0/mammoth.browser.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdn.jsdelivr.net/npm/opencc-js@1.0.5/dist/umd/full.js'
];
self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    // cache: 'reload' skips the browser's HTTP cache so a new version never re-saves old files
    await Promise.all(SHELL.map(u => fetch(new Request(u, { cache: 'reload' })).then(r => r.ok && c.put(u, r)).catch(() => {})));
    await Promise.all(LIBS.map(u => c.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    // only 书斋's own old caches: the other apps on rr-9931.github.io keep theirs
    for (const k of await caches.keys()) if (k.startsWith('sz-') && k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', e => {
  const req = e.request;
  // "分享 → 书斋" from the file manager / Downloads: keep the files, then open 书斋 to ask which to add
  if (req.method === 'POST' && new URL(req.url).searchParams.has('share-target')) {
    e.respondWith((async () => {
      try {
        const fd = await req.formData();
        const c = await caches.open(SHARE);
        let i = 0;
        for (const f of fd.getAll('books')) {
          if (!f || typeof f === 'string' || !f.size) continue;
          await c.put('./__shared/' + Date.now() + '-' + (i++), new Response(f, { headers: { 'x-name': encodeURIComponent(f.name || 'book'), 'content-type': f.type || 'application/octet-stream' } }));
        }
      } catch (err) {}
      return Response.redirect('./?shared=1', 303);
    })());
    return;
  }
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname.endsWith('supabase.co')) return;            // sync traffic: never cache
  if (url.origin === self.location.origin) {
    // the app's own files: newest when online, saved copy when offline
    e.respondWith((async () => {
      const c = await caches.open(VERSION);
      try {
        const r = await fetch(req, { cache: 'no-store' });
        if (r.ok) c.put(req.mode === 'navigate' ? './index.html' : req, r.clone());
        return r;
      } catch (err) {
        return (await c.match(req, { ignoreSearch: req.mode === 'navigate' })) || (req.mode === 'navigate' && await c.match('./index.html')) || Response.error();
      }
    })());
    return;
  }
  if (/(^|\.)(jsdelivr\.net|cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)$/.test(url.hostname)) {
    // libraries and fonts: saved copy first, refreshed in the background
    e.respondWith((async () => {
      const c = await caches.open(VERSION);
      const hit = await c.match(req);
      const net = fetch(req).then(r => { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; }).catch(() => null);
      return hit || (await net) || Response.error();
    })());
  }
});
