const CACHE_VERSION = 'clipa-static-v1';
const STATIC_CACHE = CACHE_VERSION;
const CORE_ASSETS = [
  '/manifest.webmanifest',
  '/icon.svg',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/apple-touch-icon.png',
];

const MEDIA_EXT_RE = /\.(mp4|webm|mov|m4v|avi|mkv|mp3|m4a|wav|ogg|aac|flac)(\?.*)?$/i;
const STATIC_EXT_RE = /\.(js|mjs|css|png|jpg|jpeg|webp|svg|ico|woff|woff2|ttf|otf)(\?.*)?$/i;
const SAFE_CDN_HOSTS = new Set([
  'cdn.jsdelivr.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
]);

function buildOfflineHtmlResponse() {
  const html = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="theme-color" content="#0A192F" />
  <title>Offline — ClipA Studio</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: #E6ECF5;
      color: #0A192F;
      font-family: system-ui, -apple-system, sans-serif;
    }
    .card {
      max-width: 380px;
      width: 100%;
      background: #E6ECF5;
      border-radius: 20px;
      padding: 28px 24px;
      text-align: center;
      box-shadow: 8px 8px 18px rgba(163,177,198,.55), -8px -8px 18px rgba(255,255,255,.92);
    }
    h1 { font-size: 1.25rem; margin: 0 0 8px; }
    p { font-size: 0.9rem; color: #475569; margin: 0 0 20px; line-height: 1.5; }
    button {
      border: 0;
      border-radius: 12px;
      background: linear-gradient(145deg, #2B6BF3, #2563EB);
      color: #fff;
      font-weight: 700;
      font-size: 0.92rem;
      padding: 11px 22px;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Koneksi Terputus</h1>
    <p>ClipA Studio sedang dalam mode offline. Periksa koneksi internet Anda lalu coba muat ulang.</p>
    <button type="button" onclick="location.reload()">Coba Lagi</button>
  </div>
</body>
</html>`;
  return new Response(html, {
    status: 503,
    statusText: 'Offline',
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) =>
      Promise.allSettled(CORE_ASSETS.map((asset) => cache.add(asset)))
    )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('clipa-static-') && key !== STATIC_CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Never intercept non-GET requests (POST/PUT/DELETE uploads, login, projects, TTS, MCP)
  if (request.method !== 'GET') return;

  // Never intercept byte-range requests (video/audio streaming & scrubbing)
  if (request.headers.has('range')) return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Only handle http(s)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // NEVER cache /api/* routes (auth, projects, media, TTS, auto-clip, MCP)
  if (url.pathname.startsWith('/api/')) return;

  // Never cache video/audio streams or files
  if (
    request.destination === 'video' ||
    request.destination === 'audio' ||
    MEDIA_EXT_RE.test(url.pathname)
  ) {
    return;
  }

  const isSameOrigin = url.origin === self.location.origin;
  const isSafeCdn = SAFE_CDN_HOSTS.has(url.hostname);

  // Network-First for HTML navigation requests
  const isHtmlNav =
    request.mode === 'navigate' ||
    (request.headers.get('accept') || '').includes('text/html');

  if (isHtmlNav && isSameOrigin) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(STATIC_CACHE).then((cache) => {
              cache.put(request, copy).catch(() => {});
            });
          }
          return response;
        })
        .catch(async () => {
          const cached =
            (await caches.match(request)) || (await caches.match('/'));
          return cached || buildOfflineHtmlResponse();
        })
    );
    return;
  }

  // Stale-While-Revalidate ONLY for static UI assets (JS, CSS, icons, fonts)
  const isStaticAsset =
    (isSameOrigin || isSafeCdn) &&
    (request.destination === 'script' ||
      request.destination === 'style' ||
      request.destination === 'image' ||
      request.destination === 'font' ||
      url.pathname === '/manifest.webmanifest' ||
      STATIC_EXT_RE.test(url.pathname));

  if (!isStaticAsset) return;

  event.respondWith(
    caches.open(STATIC_CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && (response.status === 200 || response.type === 'opaque')) {
            cache.put(request, response.clone()).catch(() => {});
          }
          return response;
        })
        .catch(() => cached);

      return cached || networkFetch;
    })
  );
});
