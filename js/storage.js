export const APP_ID = 'linq_najdi_shpiona_v1';

export const STORAGE_KEYS = {
  CONFIG: `${APP_ID}_config`,
  PLAYERS: `${APP_ID}_players`,
  PLAYER_HISTORY: `${APP_ID}_player_history`,
  CUSTOM_PACKS: `${APP_ID}_custom_packs`,
  ACTIVE_SESSION: `${APP_ID}_active_session`,
  TIMER_STATE: `${APP_ID}_timer_state`,
  USED_WORDS: `${APP_ID}_used_words`,
};

export function readStorageJson(key, legacyKey) {
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      return JSON.parse(raw);
    }
    if (legacyKey) {
      const legacyRaw = localStorage.getItem(legacyKey);
      if (legacyRaw) {
        const parsed = JSON.parse(legacyRaw);
        localStorage.setItem(key, legacyRaw);
        return parsed;
      }
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

export function writeStorageJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private mode errors
  }
}

export function removeStorageKey(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}
