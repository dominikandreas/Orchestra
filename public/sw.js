const CACHE_VERSION = 'v1';
const STATIC_CACHE = `orchestra-static-${CACHE_VERSION}`;

const EXCLUDED_PREFIXES = [
  '/api/',
  '/deployment/',
  '/preview/',
  '/console/',
  '/__orchestra/'
];

const EXCLUDED_EXACT = new Set([
  '/api',
  '/deployment',
  '/preview',
  '/console',
  '/__orchestra',
  '/sw.js',
  '/manifest.webmanifest'
]);

const MUTABLE_ICON_PATHS = new Set([
  '/favicon.svg',
  '/apple-touch-icon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-192.png',
  '/icon-maskable-512.png'
]);

const STATIC_ASSET_RE = /\.(?:js|mjs|css|woff2?|ttf|otf|png|svg|ico|webp|jpg|jpeg|gif)$/i;
const STATIC_DESTINATIONS = new Set(['script', 'style', 'font', 'image']);

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover"/>
  <meta name="theme-color" content="#0b0d11"/>
  <title>Offline — Orchestra</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #0b0d11;
      --panel: #141821;
      --line: #222938;
      --text: #eef1f6;
      --muted: #a6b0c3;
      --accent: #5e6ad2;
      --accent-hover: #6e7ae2;
      --on-accent: #ffffff;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f7fb;
        --panel: #ffffff;
        --line: #d9dfeb;
        --text: #0f172a;
        --muted: #475569;
        --accent: #5e6ad2;
        --accent-hover: #4e5bc4;
        --on-accent: #ffffff;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif;
    }
    main {
      width: 100%;
      max-width: 420px;
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 28px;
      text-align: center;
    }
    .brand {
      width: 48px;
      height: 48px;
      margin: 0 auto 16px;
      border-radius: 12px;
      background: var(--accent);
      color: var(--on-accent);
      display: grid;
      place-items: center;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 20px;
      font-weight: 650;
      letter-spacing: -0.01em;
    }
    p {
      margin: 0 0 20px;
      font-size: 14px;
      line-height: 1.5;
      color: var(--muted);
    }
    button {
      appearance: none;
      border: 0;
      border-radius: 8px;
      background: var(--accent);
      color: var(--on-accent);
      font: inherit;
      font-size: 14px;
      font-weight: 600;
      padding: 10px 20px;
      cursor: pointer;
    }
    button:hover { background: var(--accent-hover); }
  </style>
</head>
<body>
  <main>
    <div class="brand" aria-hidden="true">
      <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <line x1="6" y1="3" x2="6" y2="15"/>
        <circle cx="18" cy="6" r="3"/>
        <circle cx="6" cy="18" r="3"/>
        <path d="M18 9a9 9 0 0 1-9 9"/>
      </svg>
    </div>
    <h1>Orchestra is offline</h1>
    <p>Unable to reach the Orchestra server. Check your connection or wait for a restart to finish, then retry.</p>
    <form method="get">
      <button type="submit">Retry</button>
    </form>
  </main>
</body>
</html>`;

function isExcludedPath(pathname) {
  if (EXCLUDED_EXACT.has(pathname)) return true;
  for (let i = 0; i < EXCLUDED_PREFIXES.length; i++) {
    if (pathname.startsWith(EXCLUDED_PREFIXES[i])) return true;
  }
  return false;
}

function isStaticAsset(url, request) {
  return STATIC_ASSET_RE.test(url.pathname) || STATIC_DESTINATIONS.has(request.destination);
}

function isCacheableResponse(response) {
  if (!response || !response.ok || response.type !== 'basic') return false;
  const cacheControl = (response.headers.get('cache-control') || '').toLowerCase();
  if (cacheControl.includes('no-store') || cacheControl.includes('private')) return false;
  return true;
}

function offlineFallbackResponse() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    statusText: 'Service Unavailable',
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(STATIC_CACHE));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== STATIC_CACHE).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING' || (event.data && event.data.type === 'SKIP_WAITING')) {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  if (request.headers.has('authorization')) return;

  const accept = request.headers.get('accept') || '';
  if (accept.includes('text/event-stream')) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isExcludedPath(url.pathname)) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(() => offlineFallbackResponse())
    );
    return;
  }

  if (!isStaticAsset(url, request)) return;

  event.respondWith(
    caches.open(STATIC_CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) {
        if (MUTABLE_ICON_PATHS.has(url.pathname)) {
          event.waitUntil(
            fetch(request)
              .then((fresh) => {
                if (isCacheableResponse(fresh)) return cache.put(request, fresh.clone());
              })
              .catch(() => undefined)
          );
        }
        return cached;
      }

      const response = await fetch(request);
      if (isCacheableResponse(response)) {
        await cache.put(request, response.clone());
      }
      return response;
    })
  );
});
