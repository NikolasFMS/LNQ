import { readStorageJson, STORAGE_KEYS, writeStorageJson } from './storage.js';

const CORE_PACK_ORDER = [
  '01-classic-linq.json',
  '02-noir-espionage.json',
  '03-double-meaning.json',
  '04-linq-cards.json',
];

const BUILTIN_DICTIONARY_FILES = [
  '00-dictionary-decripto-en.json',
  '01-dictionary-codenames-gagagames-ru.json',
  '02-dictionary-codenames-en.json',
  '03-dictionary-codenames-duet-en.json',
  '04-dictionary-codenames-undercover-ru.json',
  '05-dictionary-codenames-undercover-en.json',
  '06-dictionary-pard-ru.json',
  '07-dictionary-vpupkin-ru.json',
  '08-dictionary-ivanzavorin-ru.json',
  '09-dictionary-denull-ru.json',
  '10-dictionary-denull-18-ru.json',
  '11-dictionary-denull-en.json',
  '12-dictionary-denull-18-en.json',
  '13-dictionary-esperanto.json',
  '14-dictionary-doodledash-ru.json',
  '15-dictionary-justone.json',
  '16-dictionary-soclover-en.json',
  '17-dictionary-lowink-ru.json',
];

const PROTECTED_PACK_FILES = new Set([...CORE_PACK_ORDER, ...BUILTIN_DICTIONARY_FILES]);

export const PROTECTED_PACK_IDS = new Set([
  'classic-linq',
  'noir-espionage',
  'double-meaning',
  'linq-cards',
  ...CORE_PACK_ORDER.map((f) => f.replace(/\.json$/i, '')),
  ...BUILTIN_DICTIONARY_FILES.map((f) => f.replace(/\.json$/i, '')),
]);

function getPackSortRank(fileName, isCustom) {
  const coreIdx = CORE_PACK_ORDER.indexOf(String(fileName || '').toLowerCase());
  if (coreIdx !== -1) return coreIdx;
  return isCustom ? 2000 : 1000;
}

function comparePacks(a, b) {
  const rankDiff = getPackSortRank(a.fileName, a.isCustom) - getPackSortRank(b.fileName, b.isCustom);
  if (rankDiff !== 0) return rankDiff;
  return a.fileName.localeCompare(b.fileName);
}

function unwrapWordText(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item !== '"' && item !== "'")
      .join(' ')
      .trim();
  }
  return '';
}

function normalizeWordEntries(rawWords) {
  if (!Array.isArray(rawWords)) return [];
  const list = [];
  for (const item of rawWords) {
    if (typeof item === 'string') {
      const s = item.trim();
      if (s) list.push({ ru: s, en: s });
      continue;
    }
    if (item && typeof item === 'object') {
      const ru = unwrapWordText(item.ru);
      const en = unwrapWordText(item.en);
      if (ru || en) {
        list.push({ ru: ru || en, en: en || ru });
      }
    }
  }
  return list;
}

function normalizePackRecord(data, fileName, isCustom = false) {
  if (!data || typeof data !== 'object') return null;
  const words = normalizeWordEntries(data.words);
  if (words.length === 0) return null;
  const baseId = fileName.replace(/\.json$/i, '');
  return {
    id: typeof data.id === 'string' && data.id.trim() ? data.id.trim() : baseId,
    fileName,
    title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : baseId,
    titleEn: typeof data.titleEn === 'string' ? data.titleEn.trim() : '',
    description:
      typeof data.description === 'string' && data.description.trim()
        ? data.description.trim()
        : 'Набор слов из файла.',
    descriptionEn: typeof data.descriptionEn === 'string' ? data.descriptionEn.trim() : '',
    author:
      typeof data.author === 'string' && data.author.trim() ? data.author.trim() : 'Пользователь',
    difficulty:
      typeof data.difficulty === 'string' && data.difficulty.trim()
        ? data.difficulty.trim()
        : 'Стандарт',
    words,
    isCustom: typeof data.isCustom === 'boolean' ? data.isCustom : isCustom,
  };
}

export function readCustomPacksFromStorage() {
  const raw = readStorageJson(STORAGE_KEYS.CUSTOM_PACKS) ?? [];
  if (!Array.isArray(raw)) return [];
  return raw
    .map((p) => {
      if (!p || !Array.isArray(p.words) || p.words.length === 0) return null;
      const safeId = PROTECTED_PACK_IDS.has(p.id) ? `custom-${p.id}` : p.id;
      return {
        ...p,
        id: safeId,
        fileName: PROTECTED_PACK_FILES.has(String(p.fileName || '').toLowerCase())
          ? `${safeId}.json`
          : p.fileName,
        isCustom: true,
      };
    })
    .filter(Boolean);
}

export function mergePackLists(basePacks, customPacks = []) {
  const byId = new Map();
  for (const pack of basePacks) {
    byId.set(pack.id, pack);
  }
  for (const custom of customPacks) {
    if (PROTECTED_PACK_IDS.has(custom.id)) continue;
    const existing = byId.get(custom.id);
    if (existing && !existing.isCustom) continue;
    byId.set(custom.id, { ...custom, isCustom: true });
  }
  return Array.from(byId.values()).sort(comparePacks);
}

export async function loadStaticWordPacks() {
  const custom = readCustomPacksFromStorage();
  try {
    const indexRes = await fetch('./word-packs/index.json', { cache: 'no-cache' });
    if (!indexRes.ok) {
      return mergePackLists([], custom);
    }
    const indexJson = await indexRes.json();
    const files = Array.isArray(indexJson?.files) ? indexJson.files : [];

    const results = await Promise.all(
      files
        .filter((f) => typeof f === 'string' && f.endsWith('.json') && f.toLowerCase() !== 'index.json')
        .map(async (fileName) => {
          try {
            const res = await fetch(`./word-packs/${encodeURIComponent(fileName)}`, {
              cache: 'no-cache',
            });
            if (!res.ok) return null;
            const parsed = await res.json();
            const isCustom = !PROTECTED_PACK_FILES.has(fileName.toLowerCase());
            return normalizePackRecord(parsed, fileName, isCustom);
          } catch {
            return null;
          }
        })
    );

    const basePacks = results.filter(Boolean);
    return mergePackLists(basePacks, custom);
  } catch {
    return mergePackLists([], custom);
  }
}

export function saveCustomPackToStorage(rawJson) {
  if (!rawJson || typeof rawJson !== 'object') {
    return { ok: false, message: 'Некорректный JSON-объект.' };
  }
  const normalized = normalizePackRecord(rawJson, `${Date.now()}.json`, true);
  if (!normalized || normalized.words.length < 5) {
    return { ok: false, message: 'В паке должно быть минимум 5 слов.' };
  }

  let safeSlug =
    normalized.id
      .toLowerCase()
      .replace(/[^a-z0-9а-яё_-]+/gi, '-')
      .replace(/^-+|-+$/g, '') || `pack-${Date.now()}`;

  const collidesWithProtected =
    PROTECTED_PACK_IDS.has(safeSlug) || PROTECTED_PACK_FILES.has(`${safeSlug}.json`);
  if (collidesWithProtected) {
    safeSlug = `custom-${safeSlug}-${Date.now().toString(36)}`;
  }

  const finalPack = {
    ...normalized,
    id: safeSlug,
    fileName: `${safeSlug}.json`,
    isCustom: true,
  };

  const existingCustom = readCustomPacksFromStorage().filter((p) => p.id !== finalPack.id);
  const updatedCustom = [...existingCustom, finalPack];
  writeStorageJson(STORAGE_KEYS.CUSTOM_PACKS, updatedCustom);

  return {
    ok: true,
    pack: finalPack,
    message: collidesWithProtected
      ? `Пак «${finalPack.title}» сохранён локально с отдельным ID «${finalPack.id}» (штатные паки защищены).`
      : `Пак «${finalPack.title}» сохранён локально и готов к игре офлайн.`,
  };
}

export function deleteCustomPackFromStorage(packId) {
  if (PROTECTED_PACK_IDS.has(packId)) return;
  const existingCustom = readCustomPacksFromStorage();
  const updatedCustom = existingCustom.filter((p) => p.id !== packId);
  writeStorageJson(STORAGE_KEYS.CUSTOM_PACKS, updatedCustom);
}
