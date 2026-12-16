let sentinel = null;
let enabled = false;
let active = false;
let failedOnce = false;
const listeners = new Set();

function isSupported() {
  return (
    typeof navigator !== 'undefined' &&
    'wakeLock' in navigator &&
    typeof navigator.wakeLock?.request === 'function'
  );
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
  if (!enabled || !isSupported() || sentinel || failedOnce) return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

  try {
    const lock = await navigator.wakeLock.request('screen');
    sentinel = lock;
    failedOnce = false;
    const changed = !active;
    active = true;
    lock.addEventListener('release', () => {
      sentinel = null;
      if (active) {
        active = false;
        notify();
      }
    });
    if (changed) notify();
  } catch {
    sentinel = null;
    failedOnce = true;
    if (active) {
      active = false;
      notify();
    }
  }
}

async function release() {
  failedOnce = false;
  if (!sentinel) {
    if (active) {
      active = false;
      notify();
    }
    return;
  }
  try {
    const current = sentinel;
    sentinel = null;
    await current.release();
  } catch {
    // Ignore release errors
  }
  if (active) {
    active = false;
    notify();
  }
}

export async function setWakeLockEnabled(nextEnabled) {
  const next = Boolean(nextEnabled);
  const changed = enabled !== next;
  enabled = next;
  failedOnce = false;
  if (enabled) {
    await acquire();
  } else {
    await release();
  }
  if (changed) notify();
}

let initialized = false;
export function initWakeLock(initialEnabled = false) {
  enabled = Boolean(initialEnabled);
  if (!initialized && typeof document !== 'undefined') {
    initialized = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && enabled) {
        failedOnce = false;
        acquire();
      }
    });
  }
  if (enabled) {
    acquire();
  }
}
