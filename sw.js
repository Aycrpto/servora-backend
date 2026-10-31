/* Servora service worker.
 *
 *   App shell ("/")       cache first, refreshed in the background on every
 *                         visit: opens instantly even on a slow connection,
 *                         and the next visit gets whatever was deployed since.
 *   Other pages           network only (never cached); offline → /offline.html.
 *   Icons, images, fonts  cached, refreshed in the background.
 *   /api/*, /uploads/*    NEVER touched: no respondWith, no cache. Pro listings,
 *                         bookings and everything else from the API is always live.
 *
 * Bump VERSION when this file's caching rules change; old caches are dropped
 * on activate. (Shell content updates don't need a bump: it revalidates.)
 */
const VERSION = 'v1';
const SHELL_CACHE = `servora-shell-${VERSION}`;
const ASSET_CACHE = `servora-assets-${VERSION}`;
const SHELL = ['/', '/offline.html', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/favicon-32.png', '/apple-touch-icon.png'];
const FONT_ORIGINS = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    await cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('servora-') && key !== SHELL_CACHE && key !== ASSET_CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    const p = url.pathname;
    // Live data and user uploads: always straight to the network, never cached.
    if (p === '/api' || p.startsWith('/api/') || p.startsWith('/uploads/') || p === '/sw.js') return;
    if (req.mode === 'navigate') {
      event.respondWith(p === '/' || p === '/index.html' ? appShell(event) : pageOrOffline(req));
      return;
    }
    if (p.startsWith('/icons/') || p.startsWith('/images/') || p === '/manifest.webmanifest' || p === '/apple-touch-icon.png') {
      event.respondWith(staleWhileRevalidate(event, req));
    }
    return;   // anything else: the browser's normal network handling
  }
  if (FONT_ORIGINS.includes(url.origin)) event.respondWith(staleWhileRevalidate(event, req));
});

/** The page: from cache at once if we have it, refreshed for next time. */
async function appShell(event) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match('/');
  const fresh = fetch('/', { cache: 'no-cache' }).then(async (res) => {
    if (res.ok) await cache.put('/', res.clone());
    return res;
  });
  if (cached) {
    event.waitUntil(fresh.catch(() => {}));
    return cached;
  }
  try { return await fresh; } catch { return offlinePage(); }
}

/** Any other page (e.g. the admin page): live only; offline → branded page. */
async function pageOrOffline(req) {
  try { return await fetch(req); } catch { return offlinePage(); }
}

async function offlinePage() {
  return (await caches.match('/offline.html', { cacheName: SHELL_CACHE })) || Response.error();
}

async function staleWhileRevalidate(event, req) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(req);
  const fresh = fetch(req).then(async (res) => {
    if (res.ok || res.type === 'opaque') await cache.put(req, res.clone());
    return res;
  });
  if (cached) {
    event.waitUntil(fresh.catch(() => {}));
    return cached;
  }
  return fresh.catch(() => Response.error());
}
