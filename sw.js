// Network-first service worker: always tries the network so new deployments show up at once,
// and falls back to the last cached copy when the phone is offline (shell + advisor directory).
// API calls (and therefore every logged-in data request) are never cached.
const CACHE = 'umurima-v22';
const SHELL = [
  './', 'index.html', 'login.html', 'farmer.html', 'css/style.css?v=22',
  'js/i18n.js?v=22', 'js/offline.js?v=22', 'js/pin.js?v=22', 'js/outbox.js?v=22', 'js/brain-offline.js?v=22', 'js/ui.js?v=22', 'js/motion.js?v=22', 'js/store.js?v=22', 'js/scanner.js?v=22', 'js/result.js?v=22', 'js/home.js?v=22',
  'js/districts.js?v=22', 'js/nearby.js?v=22', 'js/threads.js?v=22', 'js/farmer.js?v=22', 'js/assistant.js?v=22', 'js/command.js?v=22',
  'data/directory.json', 'manifest.webmanifest', 'icons/icon-192.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Web fonts are the one thing we take from another origin. Cache them the first time
  // they arrive so the type does not vanish the moment the signal does — and never let a
  // font request delay or break a page.
  if (url.origin !== self.location.origin) {
    if (!/^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) return;
    event.respondWith((async () => {
      const hit = await caches.match(req);
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && (res.ok || res.type === 'opaque')) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      } catch {
        return new Response('', { status: 504 });
      }
    })());
    return;
  }

  if (url.pathname.startsWith('/api/')) return;   // live data is never served from a cache here; js/offline.js handles that, openly

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || (req.mode === 'navigate' ? caches.match('index.html') : Response.error())))
  );
});
