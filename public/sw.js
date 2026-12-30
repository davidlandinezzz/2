/*
 * Service Worker de DR.OSS SOAP notes.
 * - Precarga la interfaz para que abra rápido e instale como PWA.
 * - NUNCA almacena respuestas de /api/* ni datos clínicos; el WebSocket /live
 *   no pasa por el Service Worker.
 * - Navegación, JS y CSS: red primero (respeta la sesión y evita mezclar una
 *   página nueva con código viejo); la caché es solo el respaldo sin conexión.
 */
const VERSION = 'dross-v1.3.1';
const SHELL_CACHE = `${VERSION}-shell`;

const PUBLIC_ASSETS = [
  '/login.html',
  '/login.js',
  '/styles.css',
  '/manifest.json',
  '/icons/icon.svg',
  '/icons/icon-32.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];

// Requieren sesión: se guardan solo si el servidor responde 200 sin redirección.
const APP_ASSETS = ['/', '/js/update.js', '/js/app.js', '/js/util.js', '/js/dotmatrix.js', '/js/capture.js', '/js/images.js', '/pcm-worklet.js'];

function cacheable(res) {
  return res && res.ok && res.status === 200 && !res.redirected && res.type === 'basic';
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await cache.addAll(PUBLIC_ASSETS);
      await Promise.all(
        APP_ASSETS.map(async (url) => {
          try {
            const res = await fetch(url, { credentials: 'same-origin', cache: 'no-cache' });
            if (cacheable(res)) await cache.put(url, res);
          } catch {
            /* sin sesión o sin red: se cacheará en el primer uso */
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith('dross-') && k !== SHELL_CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/live' || url.pathname === '/healthz') return;

  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          if (cacheable(res) && (url.pathname === '/' || url.pathname === '/index.html')) {
            const cache = await caches.open(SHELL_CACHE);
            cache.put('/', res.clone());
          }
          return res;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          return (
            (await cache.match(url.pathname === '/login.html' ? '/login.html' : '/')) ||
            (await cache.match('/login.html')) ||
            new Response('Sin conexión', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
          );
        }
      })()
    );
    return;
  }

  // Recursos estáticos: RED primero (así JS y CSS siempre coinciden con la página
  // recién descargada) y caché solo como respaldo sin conexión. Los íconos sí
  // salen de la caché: no cambian entre versiones.
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      if (url.pathname.startsWith('/icons/')) {
        const hit = await cache.match(req);
        if (hit) return hit;
      }
      try {
        const res = await fetch(req, { cache: 'no-cache' });
        if (cacheable(res)) cache.put(req, res.clone());
        return res;
      } catch {
        return (await cache.match(req, { ignoreSearch: true })) || new Response('', { status: 504 });
      }
    })()
  );
});
