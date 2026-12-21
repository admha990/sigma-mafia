const CACHE_NAME = 'sigma-mafia-static-v1';
const STATIC_FILES = [
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/images/sigma-logo.png',
  '/style.css',
  '/mafia-live.css'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(STATIC_FILES))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(key => key.startsWith('sigma-mafia-') && key !== CACHE_NAME).map(key => caches.delete(key)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);

  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/admin') ||
      url.pathname.startsWith('/api') ||
      url.pathname.startsWith('/mafia') ||
      url.pathname.startsWith('/pes21') ||
      url.pathname.startsWith('/vote')) return;

  if (request.destination === 'document') return;

  event.respondWith(
    caches.open(CACHE_NAME).then(cache => cache.match(request)).then(cached =>
      cached || fetch(request)
    )
  );
});
