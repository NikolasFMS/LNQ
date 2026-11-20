let deferredPrompt = null;
let isInstalled = false;
let isIOS = false;
let isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
const listeners = new Set();

function notify() {
  for (const fn of listeners) {
    fn(getPWAState());
  }
}

export function getPWAState() {
  return {
    isInstallable: Boolean(deferredPrompt),
    isInstalled,
    isIOS,
    isOnline,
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
  isIOS = /iphone|ipad|ipod/.test(ua);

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
      .register('./sw.js', { scope: './' })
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
 * (exact scope + unique prefix), leaving all localStorage saves and any other apps
 * on the same GitHub Pages origin completely untouched.
 */
export async function reinstallAppKeepingSaves() {
  const appScopeUrl = new URL('./', window.location.href);
  const appScopeHref = appScopeUrl.href;
  const appSwHref = new URL('./sw.js', appScopeUrl).href;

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
          .filter(
            (name) =>
              name.startsWith('linq-najdi-shpiona') ||
              (name.includes('workbox') && name.endsWith(`-${appScopeHref}`))
          )
          .map((name) => caches.delete(name))
      );
    } catch {
      // Continue even if cache delete fails
    }
  }

  window.location.reload();
}
