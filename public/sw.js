'use strict';
/**
 * MUŞ ZAMAN MAKİNESİ — servis çalışanı (yalnızca localhost / HTTPS güvenli bağlamında).
 *
 * - Uygulama kabuğu (HTML/CSS/JS/Leaflet): stale-while-revalidate (mus-shell-v1)
 * - Uydu karoları (/api/tile/...): cache-first (mus-tiles-v1) — çevrimdışı paketler de bu depoyu kullanır
 * - Katalog ve sınır (/api/catalog, /api/boundary): network-first, çevrimdışı yedek (mus-api-v1)
 * - Kullanıcı dosyaları (/api/user/raw/...): ağdan (büyük dosyalar önbelleğe alınmaz)
 */
const SHELL = 'mus-shell-v1';
const TILES = 'mus-tiles-v1';
const API = 'mus-api-v1';
const KEEP = new Set([SHELL, TILES, API]);

const SHELL_URLS = [
  '/',
  '/index.html',
  '/css/styles.css',
  '/css/views.css',
  '/js/app.js',
  '/js/api.js',
  '/js/charts.js',
  '/js/icons.js',
  '/js/mapview.js',
  '/js/markdown.js',
  '/vendor/leaflet/leaflet.css',
  '/vendor/leaflet/leaflet.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL)
      .then((cache) => cache.addAll(SHELL_URLS).catch(() => cache.add('/index.html').catch(() => {})))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !KEEP.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isShellAsset(url) {
  return url.pathname.startsWith('/css/') || url.pathname.startsWith('/js/') ||
    url.pathname.startsWith('/vendor/') || url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.webmanifest';
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  // Uydu karoları: cache-first
  if (url.pathname.startsWith('/api/tile/')) {
    event.respondWith(
      caches.open(TILES).then(async (cache) => {
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      })
    );
    return;
  }

  // Katalog / sınır: network-first, önbellek yedeği
  if (url.pathname === '/api/catalog' || url.pathname === '/api/boundary') {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req, { cache: 'no-store' });
          if (res && res.ok) {
            const cache = await caches.open(API);
            cache.put(req, res.clone()).catch(() => {});
          }
          return res;
        } catch (e) {
          const cache = await caches.open(API);
          const hit = await cache.match(req, { ignoreSearch: true });
          if (hit) return hit;
          throw e;
        }
      })()
    );
    return;
  }

  // Kullanıcı dosyaları ve diğer API çağrıları: yalnızca ağ
  if (url.pathname.startsWith('/api/')) return;

  // Sayfa gezinmeleri: ağ öncelikli, çevrimdışıyken kabuk yedeği
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then((res) => {
        if (res && res.ok) {
          caches.open(SHELL).then((cache) => cache.put('/index.html', res.clone()).catch(() => {}));
        }
        return res;
      }).catch(async () => {
        const cache = await caches.open(SHELL);
        const hit = (await cache.match('/index.html')) || (await cache.match('/'));
        return hit || new Response('Çevrimdışı: uygulama kabuğu önbellekte yok. Önce bir kez çevrimiçi açın.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      })
    );
    return;
  }

  // Statik kabuk varlıkları: stale-while-revalidate
  if (isShellAsset(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL);
        const hit = await cache.match(req, { ignoreSearch: true });
        const network = fetch(req).then((res) => {
          if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
          return res;
        }).catch(() => null);
        if (hit) { network.catch(() => {}); return hit; }
        const res = await network;
        return res || new Response('Bulunamadı', { status: 504 });
      })()
    );
  }
});
