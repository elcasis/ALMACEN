'use strict';

const CACHE_NAME = 'dulcestock-shell-v1';
const CDN_CACHE_NAME = 'dulcestock-cdn-v1';

const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icon.svg'
];

const SCANNER_CDN_URLS = [
  'https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shellCache = await caches.open(CACHE_NAME);
    await shellCache.addAll(CORE_ASSETS);

    // Pre-cachear la librería de escaneo sin bloquear la instalación si falla la red
    const cdnCache = await caches.open(CDN_CACHE_NAME);
    await Promise.allSettled(
      SCANNER_CDN_URLS.map(async (url) => {
        try {
          const response = await fetch(url, { mode: 'cors' });
          if (response.ok) {
            await cdnCache.put(url, response);
          }
        } catch (_) {
          // Se cacheará bajo demanda en la siguiente conexión
        }
      })
    );

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key !== CACHE_NAME && key !== CDN_CACHE_NAME)
        .map((key) => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Estrategia Cache-First para CDN inmutable (html5-qrcode)
  if (url.hostname === 'cdn.jsdelivr.net' || url.hostname === 'unpkg.com') {
    event.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) return cached;

      try {
        const networkResponse = await fetch(request);
        if (networkResponse && networkResponse.ok) {
          cache.put(request, networkResponse.clone());
        }
        return networkResponse;
      } catch (err) {
        return cached || Response.error();
      }
    })());
    return;
  }

  // Solo gestionar peticiones del mismo origen (GitHub Pages)
  if (url.origin !== self.location.origin) return;

  // Estrategia Stale-While-Revalidate: arranque instantáneo + actualización en segundo plano
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request, { ignoreSearch: true });

    const networkPromise = fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          cache.put(request, response.clone());
        }
        return response;
      })
      .catch(() => null);

    if (cached) {
      event.waitUntil(networkPromise);
      return cached;
    }

    const networkResponse = await networkPromise;
    if (networkResponse) return networkResponse;

    if (request.mode === 'navigate') {
      return (await cache.match('./index.html')) || Response.error();
    }

    return Response.error();
  })());
});
