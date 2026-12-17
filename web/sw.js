// Offline support: keep a copy of the app's files, serve them from the cache, and refresh
// the cache in the background, so the next visit gets any update. Your data isn't here: it
// lives in IndexedDB and is never sent anywhere.
const CACHE = 'opening-study-v4';
const FILES = [
  './', 'index.html', 'app.js', 'api.js', 'core.js', 'store.js', 'engine.js', 'native.js', 'style.css', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/apple-touch-icon.png',
  'vendor/chessground.min.js', 'vendor/chessops.js',
  'vendor/chessground.base.css', 'vendor/chessground.brown.css', 'vendor/chessground.cburnett.css',
  'vendor/stockfish/stockfish-19-lite-single.js', 'vendor/stockfish/stockfish-19-lite-single.wasm',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(req, { ignoreSearch: true });
    const fresh = fetch(req).then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    }).catch(() => cached);
    return cached || fresh;
  }));
});
