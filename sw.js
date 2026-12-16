const APP_CACHE_PREFIX = 'linq-najdi-shpiona-v1';
const CACHE_VERSION = '2026-12-15-2';
const SCOPE_KEY = encodeURIComponent(self.registration.scope || './');
const STATIC_CACHE = `${APP_CACHE_PREFIX}-static-${CACHE_VERSION}-${SCOPE_KEY}`;
const FONTS_CACHE = `${APP_CACHE_PREFIX}-fonts-${CACHE_VERSION}`;

const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon.svg',
  './apple-touch-icon.png',
  './pwa-192x192.png',
  './pwa-512x512.png',
  './pwa-maskable-512x512.png',
  './css/style.css',
  './js/app.js',
  './js/characters.js',
  './js/gameLogic.js',
  './js/i18n.js',
  './js/icons.js',
  './js/pwa.js',
  './js/sound.js',
  './js/storage.js',
  './js/timer.js',
  './js/wakeLock.js',
  './js/wordPacks.js',
  './word-packs/index.json',
  './word-packs/00-dictionary-decripto-en.json',
  './word-packs/01-classic-linq.json',
  './word-packs/01-dictionary-codenames-gagagames-ru.json',
  './word-packs/02-dictionary-codenames-en.json',
  './word-packs/02-noir-espionage.json',
  './word-packs/03-dictionary-codenames-duet-en.json',
  './word-packs/03-double-meaning.json',
  './word-packs/04-dictionary-codenames-undercover-ru.json',
  './word-packs/04-linq-cards.json',
  './word-packs/05-dictionary-codenames-undercover-en.json',
  './word-packs/06-dictionary-pard-ru.json',
  './word-packs/07-dictionary-vpupkin-ru.json',
  './word-packs/08-dictionary-ivanzavorin-ru.json',
  './word-packs/09-dictionary-denull-ru.json',
  './word-packs/10-dictionary-denull-18-ru.json',
  './word-packs/11-dictionary-denull-en.json',
  './word-packs/12-dictionary-denull-18-en.json',
  './word-packs/13-dictionary-esperanto.json',
  './word-packs/14-dictionary-doodledash-ru.json',
  './word-packs/15-dictionary-justone.json',
  './word-packs/16-dictionary-soclover-en.json',
  './word-packs/17-dictionary-lowink-ru.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then(async (cache) => {
        await Promise.all(
          PRECACHE_URLS.map(async (url) => {
            try {
              const req = new Request(url, { cache: 'reload' });
              const res = await fetch(req);
              if (res.ok) {
                await cache.put(url, res);
              }
            } catch {
              // Ignore individual precache failure if offline during reinstall
            }
          })
        );
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => {
              const isOwnStatic =
                key.startsWith(`${APP_CACHE_PREFIX}-static-`) && key.endsWith(`-${SCOPE_KEY}`);
              const isOwnFonts = key.startsWith(`${APP_CACHE_PREFIX}-fonts-`);
              return (isOwnStatic || isOwnFonts) && key !== STATIC_CACHE && key !== FONTS_CACHE;
            })
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Cache Google Fonts stylesheets & font files under our own isolated prefix
  if (url.origin === 'https://fonts.googleapis.com' || url.origin === 'https://fonts.gstatic.com') {
    event.respondWith(
      caches.open(FONTS_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const fresh = await fetch(request);
          if (fresh && (fresh.ok || fresh.type === 'opaque')) {
            cache.put(request, fresh.clone());
          }
          return fresh;
        } catch {
          return cached || Response.error();
        }
      })
    );
    return;
  }

  // Strictly handle same-origin requests within this app's exact scope
  if (url.origin !== self.location.origin) return;
  if (!url.href.startsWith(self.registration.scope)) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(STATIC_CACHE);
        try {
          const networkRes = await fetch(request);
          if (networkRes && networkRes.ok) {
            cache.put('./index.html', networkRes.clone());
            return networkRes;
          }
        } catch {
          // Offline fallback below
        }
        return (
          (await cache.match('./index.html')) ||
          (await cache.match('./')) ||
          Response.error()
        );
      })()
    );
    return;
  }

  // Stale-while-revalidate within our scope cache
  event.respondWith(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      const cached = await cache.match(request, { ignoreSearch: true });

      const networkPromise = fetch(request)
        .then((res) => {
          if (res && res.ok) {
            cache.put(request, res.clone());
          }
          return res;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkPromise);
        return cached;
      }

      const fresh = await networkPromise;
      return fresh || Response.error();
    })()
  );
});
