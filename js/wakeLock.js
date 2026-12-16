let sentinel = null;
let enabled = false;
let active = false;
const listeners = new Set();

function isSupported() {
  return typeof navigator !== 'undefined' && 'wakeLock' in navigator && typeof navigator.wakeLock?.request === 'function';
}

function notify() {
  const snapshot = getWakeLockState();
  for (const fn of listeners) {
    fn(snapshot);
  }
}

export function getWakeLockState() {
  return {
    supported: isSupported(),
    enabled,
    active,
  };
}

export function subscribeWakeLock(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function acquire() {
  if (!enabled || !isSupported()) return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  if (sentinel) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    sentinel = lock;
    active = true;
    lock.addEventListener('release', () => {
      sentinel = null;
      active = false;
      notify();
    });
    notify();
  } catch {
    sentinel = null;
    active = false;
    notify();
  }
}

async function release() {
  if (!sentinel) {
    active = false;
    notify();
    return;
  }
  try {
    const current = sentinel;
    sentinel = null;
    await current.release();
  } catch {
    // Ignore release errors
  }
  active = false;
  notify();
}

export async function setWakeLockEnabled(nextEnabled) {
  enabled = Boolean(nextEnabled);
  if (enabled) {
    await acquire();
  } else {
    await release();
  }
  notify();
}

let initialized = false;
export function initWakeLock(initialEnabled = false) {
  enabled = Boolean(initialEnabled);
  if (!initialized && typeof document !== 'undefined') {
    initialized = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && enabled) {
        acquire();
      }
    });
    window.addEventListener(
      'pointerdown',
      () => {
        if (enabled && !sentinel) {
          acquire();
        }
      },
      { passive: true }
    );
  }
  if (enabled) {
    acquire();
  }
}
