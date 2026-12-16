let deferredPrompt = null;
let isInstalled = false;
let isIOS = false;
let isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
let swReady = false;
const listeners = new Set();

function notify() {
  const snapshot = getPWAState();
  for (const fn of listeners) {
    fn(snapshot);
  }
}

export function getPWAState() {
  return {
    isInstallable: Boolean(deferredPrompt),
    isInstalled,
    isIOS,
    isOnline,
    swReady,
  };
}

export function subscribePWA(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function initPWA() {
  if (typeof window === 'undefined') return;

  isInstalled =
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;

  const ua = window.navigator.userAgent.toLowerCase();
  const isTouchMac =
    window.navigator.platform === 'MacIntel' && (window.navigator.maxTouchPoints || 0) > 1;
  isIOS = /iphone|ipad|ipod/.test(ua) || isTouchMac;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    notify();
  });

  window.addEventListener('appinstalled', () => {
    isInstalled = true;
    deferredPrompt = null;
    notify();
  });

  window.addEventListener('online', () => {
    isOnline = true;
    notify();
  });

  window.addEventListener('offline', () => {
    isOnline = false;
    notify();
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('./sw.js', { scope: './', updateViaCache: 'none' })
      .then((reg) => {
        swReady = true;
        reg.update().catch(() => {});
        notify();
      })
      .catch((err) => console.warn('Service Worker registration skipped:', err));
  }
}

export async function triggerPWAInstall() {
  if (!deferredPrompt) return false;
  await deferredPrompt.prompt();
  const { outcome } = await deferredPrompt.userChoice;
  if (outcome === 'accepted') {
    isInstalled = true;
    deferredPrompt = null;
    notify();
    return true;
  }
  return false;
}

/**
 * Safely reinstalls/updates ONLY this app's Service Worker and CacheStorage buckets
 * (strictly matched by exact relative scope + unique cache prefix), leaving all
 * localStorage saves AND any sibling apps hosted on the same GitHub Pages origin
 * completely untouched.
 */
export async function reinstallAppKeepingSaves(beforeReload) {
  if (typeof beforeReload === 'function') {
    try {
      beforeReload();
    } catch {
      // Continue reinstall even if callback throws
    }
  }

  const appScopeUrl = new URL('./', window.location.href);
  const appScopeHref = appScopeUrl.href;
  const appSwHref = new URL('./sw.js', appScopeUrl).href;
  const scopeKey = encodeURIComponent(appScopeHref);

  if ('serviceWorker' in navigator) {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(
        registrations
          .filter((reg) => {
            const exactScope = reg.scope === appScopeHref;
            const exactScript =
              reg.active?.scriptURL === appSwHref ||
              reg.waiting?.scriptURL === appSwHref ||
              reg.installing?.scriptURL === appSwHref;
            return exactScope || exactScript;
          })
          .map((reg) => reg.unregister())
      );
    } catch {
      // Continue even if SW unregister fails
    }
  }

  if ('caches' in window) {
    try {
      const cacheNames = await caches.keys();
      await Promise.all(
        cacheNames
          .filter((name) => {
            const isLinqStatic =
              name.startsWith('linq-najdi-shpiona') &&
              (!name.includes('-static-') || name.endsWith(`-${scopeKey}`));
            const isLinqFonts = name.startsWith('linq-najdi-shpiona') && name.includes('-fonts-');
            const isLegacyWorkbox = name.includes('workbox') && name.endsWith(`-${appScopeHref}`);
            return isLinqStatic || isLinqFonts || isLegacyWorkbox;
          })
          .map((name) => caches.delete(name))
      );
    } catch {
      // Continue even if cache delete fails
    }
  }

  window.location.reload();
}
