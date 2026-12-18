/**
 * Service worker – makes the app installable and usable offline.
 *
 * Strategy
 *  - App files (same origin): network-first, cache fallback. You always get the
 *    latest deploy when online; the last copy works offline. No stale-deploy bugs.
 *  - /api/cse + /api/news GET: network-first, cache fallback (last prices/news offline).
 *  - /api/auth + /api/data: NEVER cached (private, per-user) – always network.
 *  - Pinned CDN libraries + Google Fonts: cache-first (URLs are versioned).
 *
 * Bump VERSION when the precache list changes.
 */
const VERSION = 'v3.19.5';
const CACHE = `cse-portfolio-${VERSION}`;

const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'assets/css/styles.css',
  'assets/icons/icon.svg',
  'assets/icons/icon-192.png',
  'assets/js/theme-init.js',
  'assets/js/main.js',
  'assets/js/core/account.js',
  'assets/js/core/api.js',
  'assets/js/core/dates.js',
  'assets/js/core/finance.js',
  'assets/js/core/insights-math.js',
  'assets/js/core/indicators.js',
  'assets/js/core/loader.js',
  'assets/js/core/prices.js',
  'assets/js/core/router.js',
  'assets/js/core/store.js',
  'assets/js/core/symbols.js',
  'assets/js/core/sync.js',
  'assets/js/core/ui.js',
  'assets/js/core/utils.js',
  'assets/js/core/ticks.js',
  'assets/js/core/tape.js',
  'assets/js/core/today.js',
  'assets/js/core/push.js',
  'assets/js/core/prohints.js',
  'assets/js/core/corporate.js',
  'assets/js/core/sharecheck-math.js',
  'assets/js/views/pro-check.js',
  'assets/js/data/reference.js',
  'assets/js/views/auth.js',
  'assets/js/views/calculator.js',
  'assets/js/views/chatbot.js',
  'assets/js/views/charts.js',
  'assets/js/views/dividends.js',
  'assets/js/views/fundamentals.js',
  'assets/js/views/history.js',
  'assets/js/views/insights.js',
  'assets/js/core/qr.js',
  'assets/js/core/howto.js',
  'assets/js/core/feedback.js',
  'assets/js/core/install.js',
  'assets/js/core/support.js',
  'assets/js/core/premium.js',
  'assets/js/core/portfolios.js',
  'assets/js/core/visits.js',
  'assets/js/views/market.js',
  'assets/js/views/news.js',
  'assets/js/views/portfolio.js',
  'assets/js/views/settings.js',
  'assets/js/views/technical.js',
  'assets/js/views/world.js',
  'assets/js/views/premium.js',
  'assets/js/views/pro-tools.js',
  'assets/js/views/pro-wealth.js',
  'assets/js/views/pro-company.js',
  'assets/js/views/pro-screener.js',
  'assets/js/core/pro-context.js',
];

const CDN_HOSTS = ['cdnjs.cloudflare.com', 'cdn.sheetjs.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Add one by one so a single missing file never breaks installation.
    await Promise.all(SHELL.map((p) => cache.add(new URL(p, self.registration.scope)).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('cse-portfolio-') && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

async function networkFirst(request, fallbackUrl) {
  const cache = await caches.open(CACHE);
  try {
    // 'no-cache': always ask the server (a quick 304 when unchanged), so an installed app never
    // mixes a new page with old scripts from the browser cache.
    const res = await fetch(request, { cache: 'no-cache' });
    if (res.ok) cache.put(request, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(request, { ignoreSearch: request.mode === 'navigate' });
    if (hit) return hit;
    if (fallbackUrl) {
      const shell = await cache.match(new URL(fallbackUrl, self.registration.scope));
      if (shell) return shell;
    }
    throw err;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok || res.type === 'opaque') cache.put(request, res.clone());
  return res;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (url.origin === self.location.origin) {
    // Account + portfolio data are private: let the browser hit the network directly.
    if (url.pathname.endsWith('/api/auth') || url.pathname.endsWith('/api/data')) return;
    // Videos stream with Range requests: never cache them, let the browser fetch directly.
    if (url.pathname.includes('/assets/video/')) return;
    if (request.mode === 'navigate') {
      // Only the app itself works offline. Other pages (Users, About, Privacy, Guides) go
      // straight to the network, so a clean-URL redirect (/admin.html -> /admin) never breaks them.
      const path = new URL(self.registration.scope).pathname;
      if (url.pathname === path || url.pathname === `${path}index.html`) event.respondWith(networkFirst(request, 'index.html'));
      return;
    }
    event.respondWith(networkFirst(request));
    return;
  }
  if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith(cacheFirst(request));
  }
  // Everything else (TradingView, news links) goes straight to the network.
});

/* ---------- Evening notifications (Web Push) ---------- */
self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { body: event.data?.text() || '' }; }
  event.waitUntil(self.registration.showNotification(d.title || 'SL Market Watch', {
    body: d.body || '',
    icon: 'assets/icons/icon-192.png',
    badge: 'assets/icons/icon-192.png',
    tag: d.tag || 'slmw',
    data: { url: d.url || './' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || './', self.registration.scope).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = wins.find((w) => w.url.startsWith(self.registration.scope));
    if (open) { await open.focus(); return open.navigate ? open.navigate(target).catch(() => {}) : null; }
    return self.clients.openWindow(target);
  })());
});
