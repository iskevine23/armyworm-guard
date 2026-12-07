// Network-first service worker: always tries the network so new deployments show up at once,
// and falls back to the last cached copy when the phone is offline (shell + advisor directory).
// API calls (and therefore every logged-in data request) are never cached.
const CACHE = 'umurima-v17';
const SHELL = [
  './', 'index.html', 'login.html', 'farmer.html', 'css/style.css?v=17',
  'js/i18n.js?v=17', 'js/ui.js?v=17', 'js/motion.js?v=17', 'js/store.js?v=17', 'js/scanner.js?v=17', 'js/result.js?v=17', 'js/home.js?v=17',
  'js/districts.js?v=17', 'js/nearby.js?v=17', 'js/threads.js?v=17', 'js/farmer.js?v=17', 'js/assistant.js?v=17', 'js/command.js?v=17',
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
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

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
