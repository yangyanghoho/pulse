/* ============================================================
   脉动 Pulse · Service Worker
   策略：
   - 导航：网络优先，离线回落 index（PWA 可离线游玩）
   - 静态资源：stale-while-revalidate
   - 注意：音频是实时合成的，没有音频文件需要缓存
   ============================================================ */

const VERSION = 'pulse-v1.2.0';
const SHELL = VERSION + '-shell';
const RUNTIME = VERSION + '-runtime';

const PRECACHE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './src/styles.css',
  './src/charts.js',
  './src/game.js',
  './src/audio.js',
  './src/ui.js',
  './assets/icons/icon.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/maskable-512.png',
  './assets/icons/apple-touch-icon.png'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(SHELL)
      .then(c => c.addAll(PRECACHE.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
      .catch(err => {
        console.warn('[sw] precache partial', err);
        return self.skipWaiting();
      })
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.map(k =>
        (k !== SHELL && k !== RUNTIME) ? caches.delete(k) : null)))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', e => {
  if (e.data === 'SKIP_WAITING') self.skipWaiting();
});

const isNav = req =>
  req.mode === 'navigate' ||
  ((req.method === 'GET') && (req.headers.get('accept') || '').includes('text/html'));

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (isNav(req)) {
    e.respondWith(
      fetch(req)
        .then(res => {
          const copy = res.clone();
          caches.open(RUNTIME).then(c => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() =>
          caches.match(req)
            .then(hit => hit || caches.match('./index.html'))
            .then(hit => hit || caches.match('./'))
            .then(hit => hit || new Response(
              '<!doctype html><meta charset="utf-8"><title>离线</title>' +
              '<body style="font-family:system-ui;background:#08080f;color:#f2f3f8;display:grid;place-items:center;height:100vh;margin:0">' +
              '<p>离线且未缓存。请联网后重试。</p></body>',
              { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
            ))
        )
    );
    return;
  }

  e.respondWith(
    caches.open(RUNTIME).then(cache =>
      cache.match(req).then(cached => {
        const net = fetch(req)
          .then(res => {
            if (res && res.status === 200 && res.type === 'basic') {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          })
          .catch(() => cached);
        return cached || net;
      })
    )
  );
});
