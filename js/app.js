import { CHARACTERS, UNUSED_NOTEBOOK_ID } from './characters.js';
import {
  buildAllSeats,
  generateRoundState,
  getDeckStats,
  getPackRemainingCount,
  getWordKeys,
  isWordUsed,
  pluralizePoints,
} from './gameLogic.js';
import { CHARACTER_I18N_EN, getT } from './i18n.js';
import { brandEmblem, icon } from './icons.js';
import {
  getPWAState,
  initPWA,
  reinstallAppKeepingSaves,
  subscribePWA,
  triggerPWAInstall,
} from './pwa.js';
import {
  feedbackCountdownStep,
  feedbackHide,
  feedbackReveal,
  feedbackScoreStep,
  feedbackTap,
  feedbackTurn,
  feedbackVictory,
} from './sound.js';
import {
  readStorageJson,
  removeStorageKey,
  STORAGE_KEYS,
  writeStorageJson,
} from './storage.js';
import { TimerController } from './timer.js';
import {
  getWakeLockState,
  initWakeLock,
  setWakeLockEnabled,
  subscribeWakeLock,
} from './wakeLock.js';
import {
  deleteCustomPackFromStorage,
  loadStaticWordPacks,
  saveCustomPackToStorage,
} from './wordPacks.js';

const DEFAULT_CONFIG = {
  playerCount: 5,
  selectedPackIds: [],
  enableMissionLeaders: false,
  enableCitizenHints: true,
  citizenHintMode: 'CLASSIC_SINGLE',
  timerSeconds: 45,
  targetScore: 3,
  languageMode: 'BOTH',
  uiLang: 'ru',
  soundEnabled: true,
  vibrationEnabled: true,
  theme: 'light',
  keepScreenAwake: true,
  reloadGuard: true,
};

const DEFAULT_CHARACTER_NAMES = new Set(CHARACTERS.map((c) => c.name.toLowerCase()));
const HOLD_DURATION_MS = 650;

const GAME_PAGES = new Set([
  'MISSION_BRIEF',
  'PASS_REVEAL',
  'ENCODING',
  'VOTING',
  'ROUND_REVEAL',
  'ROUND_SCORING',
  'MATCH_VICTORY',
]);

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function loadInitialSession() {
  const saved = readStorageJson(STORAGE_KEYS.ACTIVE_SESSION);
  if (!saved || !saved.round) return null;
  // Migrate legacy page names if present
  if (saved.currentPage === 'ROUND_RESULT') saved.currentPage = 'ROUND_SCORING';
  if (saved.resumePage === 'ROUND_RESULT') saved.resumePage = 'ROUND_SCORING';
  if (saved.currentPage === 'VOTING_COUNTDOWN') saved.currentPage = 'VOTING';
  if (saved.resumePage === 'VOTING_COUNTDOWN') saved.resumePage = 'VOTING';
  return saved;
}

function loadInitialUsedWords(session) {
  const persistent = readStorageJson(STORAGE_KEYS.USED_WORDS);
  const set = new Set();
  if (Array.isArray(persistent)) {
    for (const k of persistent) {
      if (typeof k === 'string') set.add(k);
    }
  }
  if (Array.isArray(session?.usedWordKeys)) {
    for (const k of session.usedWordKeys) {
      if (typeof k === 'string') set.add(k);
    }
  }
  return set;
}

const initialSession = loadInitialSession();

const state = {
  packs: [],
  packsLoading: true,
  packFeedback: null,

  config: (() => {
    const saved = readStorageJson(STORAGE_KEYS.CONFIG, 'linq-config-v1');
    const merged = saved && typeof saved === 'object' ? { ...DEFAULT_CONFIG, ...saved } : { ...DEFAULT_CONFIG };
    merged.playerCount = Math.min(8, Math.max(3, Number(merged.playerCount) || DEFAULT_CONFIG.playerCount));
    return merged;
  })(),

  seats: (() => {
    const saved = readStorageJson(STORAGE_KEYS.PLAYERS, 'linq-players-v1');
    const allSeats = buildAllSeats(Array.isArray(saved) ? saved : undefined);
    const scores = initialSession?.playerScores;
    return allSeats.map((seat) => ({
      ...seat,
      score: initialSession?.round && scores ? scores[seat.id] ?? 0 : 0,
    }));
  })(),

  playerHistory: (() => {
    const saved = readStorageJson(STORAGE_KEYS.PLAYER_HISTORY, 'linq-player-history-v1');
    if (Array.isArray(saved)) {
      return saved.filter((n) => typeof n === 'string' && n.trim().length > 0);
    }
    return [];
  })(),

  usedWordKeys: loadInitialUsedWords(initialSession),
  round: initialSession?.round ?? null,
  currentPage: (() => {
    if (initialSession?.round) {
      if (initialSession.currentPage === 'HOME') return 'HOME';
      if (GAME_PAGES.has(initialSession.currentPage)) return initialSession.currentPage;
      if (GAME_PAGES.has(initialSession.resumePage)) return initialSession.resumePage;
      return 'PASS_REVEAL';
    }
    return 'HOME';
  })(),
  resumePage: (() => {
    if (initialSession?.round) {
      if (GAME_PAGES.has(initialSession.resumePage)) return initialSession.resumePage;
      if (GAME_PAGES.has(initialSession.currentPage)) return initialSession.currentPage;
      return 'PASS_REVEAL';
    }
    return 'HOME';
  })(),
  rulesReturnPage: 'HOME',

  navDirection: 'fade',
  activeSlotIdx: 0,
  revealed: false,
  rulesTabIdx: 0,

  // Modals / Bottom Sheets
  settingsOpen: false,
  exitModalOpen: false,
  deleteSavedModalOpen: false,
  historySheetOpen: false,
  inspectPackId: null,
  queueSheetOpen: false,
  confirmJumpOpen: false,
  showIOSGuide: false,

  updatingApp: false,
  bypassUnloadGuard: false,
  toastMessage: null,

  votingCountdownLabel: null,
  votingCounting: false,
  votingCountdownDone: false,
  victoryAwardedRound: null,

  pwa: getPWAState(),
  wakeLock: getWakeLockState(),
};

const timerController = new TimerController();
let votingTimeouts = [];
let holdRafId = null;
let holdStartMs = null;
let toastTimerId = null;
let lastRenderedPage = null;
let lastRenderedModalKey = null;

function T() {
  return getT(state.config.uiLang);
}

function showToast(message) {
  state.toastMessage = message;
  if (toastTimerId) window.clearTimeout(toastTimerId);
  toastTimerId = window.setTimeout(() => {
    state.toastMessage = null;
    const el = document.querySelector('[data-toast-banner]');
    if (el) el.remove();
  }, 2800);
}

function clearVotingTimeouts() {
  for (const id of votingTimeouts) {
    window.clearTimeout(id);
  }
  votingTimeouts = [];
  state.votingCounting = false;
  state.votingCountdownLabel = null;
  state.votingCountdownDone = false;
}

function stopHoldAnimation() {
  if (holdRafId !== null) {
    cancelAnimationFrame(holdRafId);
    holdRafId = null;
  }
  holdStartMs = null;
  const btn = document.querySelector('[data-hold-reveal]');
  if (btn) btn.classList.remove('holding');
  const fillEl = document.querySelector('[data-hold-fill]');
  if (fillEl) fillEl.style.width = '0%';
  const labelEl = document.querySelector('[data-hold-text]');
  if (labelEl) labelEl.textContent = T().holdToReveal;
}

function getActivePlayers() {
  const count = Math.min(8, Math.max(3, Number(state.config.playerCount) || 5));
  return state.seats.slice(0, count);
}

function getCharacterLocalized(charOrId) {
  const char =
    typeof charOrId === 'string'
      ? CHARACTERS.find((c) => c.id === charOrId) ?? CHARACTERS[0]
      : charOrId ?? CHARACTERS[0];
  if (state.config.uiLang === 'en' && CHARACTER_I18N_EN[char.id]) {
    return { ...char, ...CHARACTER_I18N_EN[char.id] };
  }
  return char;
}

function getPackTitle(pack) {
  if (state.config.uiLang === 'en' && pack.titleEn) return pack.titleEn;
  return pack.title;
}

function getPackDesc(pack) {
  if (state.config.uiLang === 'en' && pack.descriptionEn) return pack.descriptionEn;
  return pack.description;
}

function applyThemeAndLang() {
  const isDark = state.config.theme === 'dark';
  document.documentElement.classList.toggle('dark', isDark);
  document.documentElement.lang = state.config.uiLang === 'en' ? 'en' : 'ru';
  document.title = state.config.uiLang === 'en' ? 'LINQ: Find the Spy' : 'LINQ: Найди шпиона';

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', isDark ? '#090C14' : '#F4F5F7');
  const metaApple = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (metaApple) metaApple.setAttribute('content', isDark ? 'black-translucent' : 'default');
}

function persistConfig() {
  writeStorageJson(STORAGE_KEYS.CONFIG, state.config);
}

function persistSeats() {
  writeStorageJson(STORAGE_KEYS.PLAYERS, state.seats);
}

function persistHistory() {
  writeStorageJson(STORAGE_KEYS.PLAYER_HISTORY, state.playerHistory);
}

function persistUsedWords() {
  writeStorageJson(STORAGE_KEYS.USED_WORDS, Array.from(state.usedWordKeys));
}

function persistSession() {
  if (!state.round) {
    removeStorageKey(STORAGE_KEYS.ACTIVE_SESSION);
    removeStorageKey(STORAGE_KEYS.TIMER_STATE);
    return;
  }
  const playerScores = {};
  for (const s of state.seats) {
    playerScores[s.id] = s.score;
  }
  writeStorageJson(STORAGE_KEYS.ACTIVE_SESSION, {
    currentPage: state.currentPage,
    resumePage: state.resumePage,
    round: state.round,
    usedWordKeys: Array.from(state.usedWordKeys),
    playerScores,
  });
}

function syncSelectedPacks() {
  if (state.packs.length === 0) return;
  const valid = state.config.selectedPackIds.filter((id) => state.packs.some((p) => p.id === id));
  if (valid.length > 0) {
    if (valid.length !== state.config.selectedPackIds.length) {
      state.config.selectedPackIds = valid;
      persistConfig();
    }
  } else {
    state.config.selectedPackIds = [state.packs[0].id];
    persistConfig();
  }
}

function computeDuplicateSet(players) {
  const counts = new Map();
  const effective = players.map((p, idx) => {
    const char = CHARACTERS[idx] ?? CHARACTERS[0];
    const key = (p.name.trim() || char.name).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return key;
  });
  const dupIds = new Set();
  players.forEach((p, idx) => {
    if ((counts.get(effective[idx]) ?? 0) > 1) {
      dupIds.add(p.id);
    }
  });
  return { dupIds, effective };
}

function recordNamesIntoHistory(roster) {
  const next = [...state.playerHistory];
  const existingLower = new Set(next.map((n) => n.toLowerCase()));
  for (const p of roster) {
    const trimmed = p.name.trim();
    if (!trimmed) continue;
    if (DEFAULT_CHARACTER_NAMES.has(trimmed.toLowerCase())) continue;
    if (!existingLower.has(trimmed.toLowerCase())) {
      existingLower.add(trimmed.toLowerCase());
      next.unshift(trimmed);
    }
  }
  state.playerHistory = next.slice(0, 24);
  persistHistory();
}

function normalizeActiveSeats() {
  const activeCount = getActivePlayers().length;
  state.seats = state.seats.map((s) => ({
    ...s,
    name: s.name.trim() || s.characterName,
  }));
  persistSeats();
  recordNamesIntoHistory(state.seats.slice(0, activeCount));
}

function navigateTo(page, direction = 'forward') {
  state.navDirection = direction;
  state.currentPage = page;
  if (GAME_PAGES.has(page)) {
    state.resumePage = page;
  }
  persistSession();
  render();
}

function startRound({ roundNumber, firstPlayerIndex, currentPlayers, lastPassword }) {
  const { round, poolReset, resetPoolKeys } = generateRoundState({
    roundNumber,
    firstPlayerIndex,
    players: currentPlayers,
    packs: state.packs,
    config: state.config,
    usedWordKeys: state.usedWordKeys,
    lastPassword,
  });

  const updatedUsed = new Set(state.usedWordKeys);
  if (poolReset) {
    for (const k of resetPoolKeys) {
      updatedUsed.delete(k);
    }
    showToast(T().deckReshuffledToast);
  }
  for (const key of getWordKeys(round.password)) {
    updatedUsed.add(key);
  }

  state.usedWordKeys = updatedUsed;
  persistUsedWords();

  state.round = round;
  state.revealed = false;
  state.confirmJumpOpen = false;
  state.queueSheetOpen = false;
  state.victoryAwardedRound = null;
  clearVotingTimeouts();

  const firstPage = round.missionConstraint ? 'MISSION_BRIEF' : 'PASS_REVEAL';
  navigateTo(firstPage, 'forward');
}

function getPhaseLabel(page) {
  const t = T();
  switch (page) {
    case 'MISSION_BRIEF':
      return t.phaseMission;
    case 'PASS_REVEAL':
      return t.phaseReveal;
    case 'ENCODING':
      return t.phaseEncoding;
    case 'VOTING':
      return t.phaseVoting;
    case 'ROUND_REVEAL':
      return t.phaseRevealSummary;
    case 'ROUND_SCORING':
      return t.phaseScoring;
    case 'MATCH_VICTORY':
      return t.phaseVictory;
    default:
      return t.phaseReveal;
  }
}

function renderWordDisplay(word, size = 'lg') {
  const primaryClass = size === 'lg' ? 'word-lg' : 'word-md';
  const subClass = size === 'lg' ? 'word-sub-lg' : 'word-sub-md';
  if (state.config.languageMode === 'RU_ONLY') {
    return `<div class="${primaryClass}">${esc(word.ru)}</div>`;
  }
  if (state.config.languageMode === 'EN_ONLY') {
    return `<div class="${primaryClass}">${esc(word.en)}</div>`;
  }
  if (state.config.uiLang === 'en') {
    return `
      <div>
        <div class="${primaryClass}">${esc(word.en)}</div>
        <div class="${subClass}">${esc(word.ru)}</div>
      </div>
    `;
  }
  return `
    <div>
      <div class="${primaryClass}">${esc(word.ru)}</div>
      <div class="${subClass}">${esc(word.en)}</div>
    </div>
  `;
}

/* ============================================================
   TOP BAR (ONLY: Logo Exit Trigger | Language Switch | Settings)
   ============================================================ */
function renderTopBar() {
  const t = T();
  const nextLangLabel = state.config.uiLang === 'ru' ? 'RU' : 'EN';
  const isHome = state.currentPage === 'HOME';

  return `
    <header class="topbar">
      <div class="topbar-inner">
        <button
          type="button"
          data-action="logo-tap"
          class="brand-btn"
          aria-label="${isHome ? 'LINQ' : esc(t.exitTitle)}"
          title="${isHome ? 'LINQ' : esc(t.exitTitle)}"
        >
          ${brandEmblem('brand-emblem-svg')}
          <span class="brand-wordmark">LINQ</span>
        </button>

        <div class="topbar-right">
          <button
            type="button"
            data-action="toggle-ui-lang"
            class="lang-toggle-btn"
            aria-label="Language: ${nextLangLabel}"
          >
            ${icon('globe', 'icon-svg-sm')}
            <span>${nextLangLabel}</span>
          </button>

          <button
            type="button"
            data-action="open-settings"
            class="icon-btn"
            aria-label="${esc(t.settingsTitle)}"
            title="${esc(t.settingsTitle)}"
          >
            ${icon('settings')}
          </button>
        </div>
      </div>
    </header>
  `;
}

/* ============================================================
   SCREEN 0: HOME
   ============================================================ */
function renderHomeScreen() {
  const t = T();
  const hasSavedGame = state.round !== null;
  const activePlayers = getActivePlayers();
  const deckStats = getDeckStats(
    state.packs,
    state.config.selectedPackIds,
    state.usedWordKeys,
    state.config.languageMode
  );

  return `
    <div class="screen-frame screen-narrow anim-${state.navDirection}">
      <div class="home-stage">
        <div class="home-hero">
          <div class="home-emblem-wrap">
            <img
              src="./pwa-192x192.png"
              alt="LINQ"
              class="home-emblem-img"
              width="88"
              height="88"
              referrerpolicy="no-referrer"
            />
          </div>

          <div>
            <h1 class="home-title">LINQ</h1>
            <div class="home-subtitle">${esc(t.appSubtitle)}</div>
          </div>

          <p class="home-tagline">${esc(t.homeTagline)}</p>

          <div class="meta-line home-meta tabular-nums">
            <span>${esc(t.homePlayersMeta)}</span>
            <span class="meta-sep">·</span>
            <span>${esc(t.homeOfflineMeta)}</span>
            ${
              deckStats.total > 0
                ? `<span class="meta-sep">·</span><span>${esc(t.deckStatus(deckStats.remaining, deckStats.total))}</span>`
                : ''
            }
          </div>
        </div>

        <div class="home-actions">
          ${
            hasSavedGame
              ? `
                <section class="saved-game-card">
                  <div class="saved-game-top">
                    <div>
                      <div class="meta-line" style="color:var(--accent-blue-text);">${esc(t.savedGameLabel)}</div>
                      <div class="section-heading tabular-nums" style="margin-top:0.15rem;">
                        ${esc(t.roundShort(state.round.roundNumber))} · ${esc(getPhaseLabel(state.resumePage))}
                      </div>
                    </div>
                    <div class="meta-line tabular-nums">${esc(t.playersShort(activePlayers.length))}</div>
                  </div>
                  <div class="saved-game-btns">
                    <button type="button" data-action="continue-saved-game" class="btn btn-blue btn-lg btn-grow">
                      ${icon('play')}
                      <span>${esc(t.continueGame)}</span>
                    </button>
                    <button
                      type="button"
                      data-action="open-delete-saved"
                      class="icon-btn icon-btn-danger"
                      style="min-width:52px;min-height:52px;border-radius:0.85rem;"
                      aria-label="${esc(t.deleteSavedGame)}"
                      title="${esc(t.deleteSavedGame)}"
                    >
                      ${icon('trash2')}
                    </button>
                  </div>
                </section>
              `
              : ''
          }

          <button type="button" data-action="start-new-setup" class="btn ${hasSavedGame ? 'btn-secondary' : 'btn-primary'} btn-lg btn-block">
            <span>${esc(t.startNewGame)}</span>
            ${icon('chevronRight')}
          </button>

          <div class="home-secondary-row">
            <button type="button" data-action="open-rules" class="btn btn-subtle btn-sm btn-block">
              ${icon('bookOpen', 'icon-svg-sm')}
              <span>${esc(t.rulesBtn)}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  `;
}

/* ============================================================
   SCREEN 1: SETUP STEP 1 — PLAYERS
   ============================================================ */
function renderSetupPlayersScreen() {
  const t = T();
  const players = getActivePlayers();
  if (state.activeSlotIdx >= players.length) {
    state.activeSlotIdx = Math.max(0, players.length - 1);
  }
  const safeIdx = Math.min(state.activeSlotIdx, Math.max(0, players.length - 1));
  const { dupIds } = computeDuplicateSet(players);
  const hasDuplicates = dupIds.size > 0;

  return `
    <div class="screen-frame screen-medium anim-${state.navDirection}">
      <div class="step-bars" style="grid-template-columns:repeat(3, minmax(0, 1fr));">
        <div class="step-bar current"></div>
        <div class="step-bar"></div>
        <div class="step-bar"></div>
      </div>

      <div class="screen-head">
        <div>
          <div class="meta-line">${esc(t.step1Eyebrow)}</div>
          <h1 class="screen-title">${esc(t.playersTitle)}</h1>
        </div>
        <div style="display:flex;align-items:center;gap:0.4rem;">
          <button type="button" data-action="open-history-sheet" class="btn btn-secondary btn-xs">
            ${icon('history', 'icon-svg-sm')}
            <span>${esc(t.historyBtn)}</span>
          </button>
          <button
            type="button"
            data-action="reset-names"
            class="icon-btn icon-btn-subtle"
            style="min-width:36px;min-height:36px;"
            aria-label="${esc(t.resetNamesTitle)}"
            title="${esc(t.resetNamesTitle)}"
          >
            ${icon('rotateCcw', 'icon-svg-sm')}
          </button>
        </div>
      </div>

      <div style="flex-shrink:0;margin-bottom:0.55rem;">
        <div class="seg-row seg-6">
          ${[3, 4, 5, 6, 7, 8]
            .map(
              (count) => `
            <button type="button" data-player-count="${count}" class="seg-btn font-mono ${Number(state.config.playerCount) === count ? 'active-red' : ''}">
              ${count}
            </button>`
            )
            .join('')}
        </div>
      </div>

      ${
        Number(state.config.playerCount) === 3
          ? `<div class="notice-box notice-amber" style="flex-shrink:0;margin-bottom:0.5rem;">${icon('info', 'icon-svg-sm')}<span>${esc(t.threePlayersNote)}</span></div>`
          : ''
      }

      <div data-dup-banner class="notice-box notice-red ${hasDuplicates ? '' : 'hidden'}" style="flex-shrink:0;margin-bottom:0.5rem;">
        ${icon('alertTriangle', 'icon-svg-sm')}
        <span>${esc(t.dupWarning)}</span>
      </div>

      <div class="screen-scroll">
        <div class="players-list">
          ${players
            .map((player, idx) => {
              const char = getCharacterLocalized(CHARACTERS[idx] ?? CHARACTERS[0]);
              const isActive = idx === safeIdx;
              const isDup = dupIds.has(player.id);
              const canRemove = players.length > 3;
              return `
                <div data-slot-row="${idx}" data-player-id="${esc(player.id)}" class="slot-row ${isDup ? 'duplicate-slot' : isActive ? 'active-slot' : ''}">
                  <span class="slot-badge" style="background-color:${char.accentColor};">${idx + 1}</span>
                  <div class="slot-input-wrap">
                    <label for="player-name-${esc(player.id)}" class="sr-only">${esc(char.name)}</label>
                    <input
                      id="player-name-${esc(player.id)}"
                      data-player-input="${esc(player.id)}"
                      data-slot-idx="${idx}"
                      type="text"
                      maxlength="24"
                      value="${esc(player.name)}"
                      placeholder="${esc(t.playerPlaceholder(char.name))}"
                      class="slot-input"
                    />
                    <span data-dup-hint="${esc(player.id)}" class="slot-dup-text ${isDup ? '' : 'hidden'}">${esc(t.dupHint)}</span>
                    <button
                      type="button"
                      data-clear-player="${esc(player.id)}"
                      data-slot-idx="${idx}"
                      aria-label="${esc(t.clearNameAria)}"
                      title="${esc(t.clearNameAria)}"
                      class="icon-btn icon-btn-ghost slot-action-btn ${player.name.trim() === '' ? 'hidden' : ''}"
                    >
                      ${icon('x', 'icon-svg-sm')}
                    </button>
                  </div>
                  <button
                    type="button"
                    data-remove-player="${idx}"
                    ${canRemove ? '' : 'disabled'}
                    aria-label="${esc(t.removePlayerAria)}"
                    title="${esc(t.removePlayerAria)}"
                    class="icon-btn icon-btn-ghost slot-remove-btn"
                  >
                    ${icon('trash2', 'icon-svg-sm')}
                  </button>
                </div>
              `;
            })
            .join('')}
        </div>
        ${
          players.length < 8
            ? `
              <button type="button" data-action="add-player" class="btn btn-subtle btn-sm btn-block" style="margin-top:0.55rem;border-style:dashed;">
                ${icon('plus', 'icon-svg-sm')}
                <span>${esc(t.addPlayerBtn)}</span>
              </button>
            `
            : ''
        }
      </div>
    </div>

    <div class="bottom-dock">
      <div class="bottom-dock-inner screen-medium">
        <button type="button" data-action="go-home-direct" class="btn btn-secondary">
          ${icon('chevronLeft')}
          <span>${esc(t.backHome)}</span>
        </button>
        <button type="button" data-action="go-setup-packs" data-next-packs-btn ${hasDuplicates ? 'disabled' : ''} class="btn btn-primary btn-grow">
          <span data-next-packs-label>${esc(hasDuplicates ? t.fixDuplicates : t.nextPacks)}</span>
          ${icon('chevronRight')}
        </button>
      </div>
    </div>
  `;
}

/* ============================================================
   SCREEN 2: SETUP STEP 2 — WORD PACKS
   ============================================================ */
function renderSetupPacksScreen() {
  const t = T();
  const c = state.config;
  const selectedPacks = state.packs.filter((p) => c.selectedPackIds.includes(p.id));
  const deckStats = getDeckStats(state.packs, c.selectedPackIds, state.usedWordKeys, c.languageMode);

  return `
    <div class="screen-frame screen-wide anim-${state.navDirection}">
      <div class="step-bars" style="grid-template-columns:repeat(3, minmax(0, 1fr));">
        <div class="step-bar done"></div>
        <div class="step-bar current"></div>
        <div class="step-bar"></div>
      </div>

      <div class="screen-head">
        <div>
          <div class="meta-line tabular-nums">
            <span>${esc(t.step2Eyebrow)}</span>
            <span class="meta-sep">·</span>
            <span>${esc(t.selectedSummary(selectedPacks.length, deckStats.remaining, deckStats.total))}</span>
          </div>
          <h1 class="screen-title">${esc(t.packsTitle)}</h1>
        </div>
      </div>

      <div class="packs-toolbar">
        <div style="display:flex;align-items:center;gap:0.35rem;">
          <button type="button" data-action="select-all-packs" class="btn btn-subtle btn-xs">${esc(t.selectAll)}</button>
          <button type="button" data-action="select-base-pack" class="btn btn-subtle btn-xs">${esc(t.selectBase)}</button>
        </div>

        <div class="packs-tools-right">
          <button type="button" data-action="refresh-packs" ${state.packsLoading ? 'disabled' : ''} class="icon-btn icon-btn-subtle" style="min-width:38px;min-height:38px;" aria-label="${esc(t.refreshPacksTitle)}" title="${esc(t.refreshPacksTitle)}">
            ${icon('refreshCw', 'icon-svg-sm')}
          </button>
          <button type="button" data-action="trigger-upload-pack" class="icon-btn icon-btn-accent" style="min-width:38px;min-height:38px;" aria-label="${esc(t.uploadPackTitle)}" title="${esc(t.uploadPackTitle)}">
            ${icon('upload', 'icon-svg-sm')}
          </button>
          <button type="button" data-action="download-template" class="icon-btn icon-btn-subtle" style="min-width:38px;min-height:38px;" aria-label="${esc(t.downloadTplTitle)}" title="${esc(t.downloadTplTitle)}">
            ${icon('download', 'icon-svg-sm')}
          </button>
          <input id="pack-file-input" type="file" accept=".json,application/json" class="hidden" />
        </div>
      </div>

      ${
        state.packFeedback
          ? `<div class="notice-box ${state.packFeedback.ok ? 'notice-green' : 'notice-red'}" style="flex-shrink:0;margin-bottom:0.55rem;">${esc(state.packFeedback.text)}</div>`
          : ''
      }

      <div class="screen-scroll">
        <div class="packs-list">
          ${state.packs
            .map((pack) => {
              const selected = c.selectedPackIds.includes(pack.id);
              const rem = getPackRemainingCount(pack, state.usedWordKeys, c.languageMode);
              return `
                <article class="pack-item ${selected ? 'selected' : ''}">
                  <button type="button" data-toggle-pack="${esc(pack.id)}" class="pack-main-btn">
                    <span class="pack-check ${selected ? 'checked' : ''}">${icon('check', 'icon-svg-sm')}</span>
                    <div class="pack-text">
                      <div class="pack-title-row">
                        <span class="pack-title">${esc(getPackTitle(pack))}</span>
                        ${pack.isCustom ? `<span class="meta-line" style="color:var(--accent-blue-text);">${esc(t.customTag)}</span>` : ''}
                      </div>
                      <p class="pack-desc">${esc(getPackDesc(pack))}</p>
                      <div class="meta-line tabular-nums" style="margin-top:0.25rem;">
                        <span>${esc(t.wordsLeftShort(rem, pack.words.length))}</span>
                        <span class="meta-sep">·</span>
                        <span>${esc(pack.difficulty)}</span>
                      </div>
                    </div>
                  </button>

                  <div style="display:flex;align-items:center;gap:0.25rem;flex-shrink:0;">
                    ${
                      pack.isCustom
                        ? `<button type="button" data-delete-pack="${esc(pack.id)}" class="icon-btn icon-btn-ghost" style="min-width:38px;min-height:38px;color:var(--accent-red-text);" aria-label="Delete">${icon('trash2', 'icon-svg-sm')}</button>`
                        : ''
                    }
                    <button type="button" data-inspect-pack="${esc(pack.id)}" class="icon-btn icon-btn-subtle" style="min-width:38px;min-height:38px;" aria-label="Inspect">
                      ${icon('eye', 'icon-svg-sm')}
                    </button>
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>
      </div>
    </div>

    <div class="bottom-dock">
      <div class="bottom-dock-inner screen-wide">
        <button type="button" data-action="back-to-players" class="btn btn-secondary">
          ${icon('chevronLeft')}
          <span>${esc(t.backPlayers)}</span>
        </button>
        <button type="button" data-action="go-setup-rules" ${selectedPacks.length === 0 ? 'disabled' : ''} class="btn btn-primary btn-grow">
          <span>${esc(t.nextRules)}</span>
          ${icon('chevronRight')}
        </button>
      </div>
    </div>
  `;
}

/* ============================================================
   SCREEN 3: SETUP STEP 3 — RULES & PARAMETERS (100% 1 Screen)
   ============================================================ */
function renderSetupRulesScreen() {
  const t = T();
  const c = state.config;
  const playerCount = getActivePlayers().length;
  const hintsApplicable = playerCount >= 7;

  return `
    <div class="screen-frame screen-medium anim-${state.navDirection}">
      <div class="step-bars" style="grid-template-columns:repeat(3, minmax(0, 1fr));">
        <div class="step-bar done"></div>
        <div class="step-bar done"></div>
        <div class="step-bar current"></div>
      </div>

      <div class="screen-head">
        <div>
          <div class="meta-line tabular-nums">
            <span>${esc(t.step3Eyebrow)}</span>
            <span class="meta-sep">·</span>
            <span>${esc(t.playersShort(playerCount))}</span>
          </div>
          <h1 class="screen-title">${esc(t.paramsTitle)}</h1>
        </div>
      </div>

      <div class="screen-scroll">
        <div class="params-stack">
          <div class="param-group">
            <div class="param-label"><span>${esc(t.timerLabel)}</span></div>
            <div class="seg-row seg-5">
              ${[0, 30, 45, 60, 90]
                .map(
                  (sec) => `
                <button type="button" data-timer-sec="${sec}" class="seg-btn font-mono ${c.timerSeconds === sec ? 'active-blue' : ''}">
                  ${sec === 0 ? esc(t.timerOff) : esc(t.secShort(sec))}
                </button>`
                )
                .join('')}
            </div>
          </div>

          <div class="desktop-grid-2" style="display:grid;gap:0.75rem;">
            <div class="param-group">
              <div class="param-label"><span>${esc(t.targetScoreLabel)}</span></div>
              <div class="seg-row seg-3">
                ${[3, 5, 7]
                  .map(
                    (pts) => `
                  <button type="button" data-target-score="${pts}" class="seg-btn font-mono ${c.targetScore === pts ? 'active-dark' : ''}">
                    ${pts}
                  </button>`
                  )
                  .join('')}
              </div>
            </div>

            <div class="param-group">
              <div class="param-label"><span>${esc(t.wordLangLabel)}</span></div>
              <div class="seg-row seg-3">
                ${[
                  { id: 'BOTH', label: 'RU + EN' },
                  { id: 'RU_ONLY', label: 'RU' },
                  { id: 'EN_ONLY', label: 'EN' },
                ]
                  .map(
                    (item) => `
                  <button type="button" data-lang-mode="${item.id}" class="seg-btn ${c.languageMode === item.id ? 'active-dark' : ''}">
                    ${item.label}
                  </button>`
                  )
                  .join('')}
              </div>
            </div>
          </div>

          <label class="toggle-card">
            <div>
              <div class="toggle-title">${esc(t.missionLeaderLabel)}</div>
              <div class="toggle-sub">${esc(t.missionLeaderSub)}</div>
            </div>
            <input type="checkbox" data-rule-toggle="enableMissionLeaders" ${c.enableMissionLeaders ? 'checked' : ''} class="switch-input" />
          </label>

          <div class="toggle-card-col">
            <label style="display:flex;align-items:center;justify-content:space-between;gap:0.85rem;cursor:pointer;">
              <div>
                <div class="toggle-title">${esc(t.citizenHintsLabel)}</div>
                <div class="toggle-sub" style="color:${hintsApplicable ? 'var(--accent-blue-text)' : 'var(--accent-amber-strong)'};">
                  ${esc(hintsApplicable ? t.citizenHintsActive : t.citizenHintsInactive(playerCount))}
                </div>
              </div>
              <input type="checkbox" data-rule-toggle="enableCitizenHints" ${c.enableCitizenHints ? 'checked' : ''} class="switch-input" />
            </label>

            ${
              c.enableCitizenHints
                ? `<div class="seg-row seg-2">
                    <button type="button" data-hint-mode="CLASSIC_SINGLE" class="seg-btn ${c.citizenHintMode === 'CLASSIC_SINGLE' ? 'active-blue' : ''}" style="min-height:38px;font-size:0.76rem;">
                      ${esc(t.hintClassic)}
                    </button>
                    <button type="button" data-hint-mode="UNIQUE_EACH" class="seg-btn ${c.citizenHintMode === 'UNIQUE_EACH' ? 'active-blue' : ''}" style="min-height:38px;font-size:0.76rem;">
                      ${esc(t.hintUnique)}
                    </button>
                  </div>`
                : ''
            }
          </div>
        </div>
      </div>
    </div>

    <div class="bottom-dock">
      <div class="bottom-dock-inner screen-medium">
        <button type="button" data-action="back-to-packs" class="btn btn-secondary">
          ${icon('chevronLeft')}
          <span>${esc(t.backPacks)}</span>
        </button>
        <button type="button" data-action="start-game" class="btn btn-primary btn-grow">
          <span>${esc(t.launchGame)}</span>
          ${icon('chevronRight')}
        </button>
      </div>
    </div>
  `;
}

/* ============================================================
   SCREEN 4A: MISSION BRIEF (Optional Dedicated Screen)
   ============================================================ */
function renderMissionBriefScreen() {
  const t = T();
  const round = state.round;
  const mc = round.missionConstraint;
  const locChar = getCharacterLocalized(mc?.leaderCharId || 'shura');

  return `
    <div class="screen-frame screen-narrow anim-${state.navDirection}">
      <div class="screen-center">
        <section class="card card-accent-amber" style="padding:1.4rem;display:flex;flex-direction:column;gap:0.9rem;">
          <div style="display:flex;align-items:center;gap:0.75rem;">
            <div class="player-avatar-circle" style="width:48px;height:48px;font-size:1.25rem;background:${locChar.accentColor};">
              ${icon('shieldAlert', 'icon-svg-lg')}
            </div>
            <div>
              <div class="meta-line" style="color:var(--accent-amber-strong);">${esc(t.roundShort(round.roundNumber))} · ${esc(t.missionLeaderEyebrow)}</div>
              <h1 class="screen-title" style="font-size:1.55rem;">${esc(mc.leaderName)}</h1>
            </div>
          </div>

          <p class="muted-copy" style="font-style:italic;">«${esc(locChar.bio)}»</p>

          <div style="padding-top:0.85rem;border-top:1px solid var(--border-subtle);display:flex;flex-direction:column;gap:0.35rem;">
            <div class="meta-line" style="color:var(--accent-amber-strong);">${esc(t.missionConstraintLabel)}</div>
            <div class="font-display" style="font-size:1.4rem;font-weight:700;">${esc(locChar.missionTitle)}</div>
            <p style="margin:0.15rem 0 0;font-size:0.9rem;line-height:1.5;">${esc(locChar.missionConstraint)}</p>
            <div class="meta-line" style="margin-top:0.25rem;">
              <span>${esc(t.missionExamplesLabel)}: ${esc(locChar.missionExamples)}</span>
            </div>
          </div>
        </section>
      </div>
    </div>

    <div class="bottom-dock">
      <div class="bottom-dock-inner screen-narrow">
        <button type="button" data-action="ack-mission" class="btn btn-primary btn-lg btn-block">
          <span>${esc(t.missionContinue)}</span>
          ${icon('chevronRight')}
        </button>
      </div>
    </div>
  `;
}

/* ============================================================
   SCREEN 4B: PASS & REVEAL (Hold to Reveal -> 3D Card Flip)
   ============================================================ */
function renderPassRevealScreen() {
  const t = T();
  const players = getActivePlayers();
  const round = state.round;
  const ordered = players.map((_, off) => players[(round.firstPlayerIndex + off) % players.length]);
  const currentPlayer = ordered[round.revealIndex] ?? ordered[0];
  const char = getCharacterLocalized(currentPlayer.characterId);
  const isLast = round.revealIndex >= ordered.length - 1;
  const isSpy = round.spyPlayerIds.includes(currentPlayer.id);
  const hintTarget = round.citizenHints[currentPlayer.id];
  const isSelfAnchor = Boolean(round.citizenHintAnchorId) && round.citizenHintAnchorId === currentPlayer.id;
  const packTitle = state.config.uiLang === 'en' && round.packTitleEn ? round.packTitleEn : round.packTitle;
  const missionLoc = round.missionConstraint ? getCharacterLocalized(round.missionConstraint.leaderCharId) : null;

  return `
    <div class="screen-frame screen-narrow anim-${state.navDirection}">
      <div class="meta-line tabular-nums" style="justify-content:space-between;margin-bottom:0.45rem;flex-shrink:0;">
        <span>${esc(t.revealEyebrow(round.roundNumber, round.revealIndex + 1, ordered.length))}</span>
        <span>${esc(t.notebookLabel(char.name))}</span>
      </div>

      <div class="step-bars" style="grid-template-columns:repeat(${ordered.length}, minmax(0, 1fr));">
        ${ordered
          .map(
            (_, idx) =>
              `<div class="step-bar ${idx < round.revealIndex ? 'done' : idx === round.revealIndex ? 'current' : ''}"></div>`
          )
          .join('')}
      </div>

      <div class="screen-center">
        <div class="reveal-card-stage">
          ${
            !state.revealed
              ? `
                <section class="card pass-card">
                  <div class="player-avatar-circle" style="background:${char.accentColor};">
                    ${esc((currentPlayer.name || char.name).slice(0, 1).toUpperCase())}
                  </div>
                  <div>
                    <div class="meta-line" style="justify-content:center;">${esc(t.passPhoneTo)}</div>
                    <h1 class="pass-player-name font-display" style="margin-top:0.2rem;">${esc(currentPlayer.name)}</h1>
                    ${
                      round.revealIndex === 0
                        ? `<div class="first-turn-text" style="margin-top:0.35rem;">${esc(t.firstTurnBadge)}</div>`
                        : ''
                    }
                  </div>
                  <p class="muted-copy" style="max-width:19rem;">${esc(t.privacyHint)}</p>

                  <button type="button" data-hold-reveal class="hold-btn" aria-label="${esc(t.holdToReveal)}">
                    <span data-hold-fill class="hold-btn-fill"></span>
                    <span class="hold-btn-label">
                      ${icon('fingerprint', 'icon-svg-lg')}
                      <span data-hold-text>${esc(t.holdToReveal)}</span>
                    </span>
                  </button>
                </section>
              `
              : `
                <section class="card-paper revealed-card">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:0.5rem;">
                    <span class="role-kicker ${isSpy ? 'role-kicker-spy' : 'role-kicker-citizen'}">
                      ${esc(isSpy ? t.roleSpy : t.roleCitizen)}
                    </span>
                    <span style="font-size:0.75rem;font-weight:700;color:#475569;">${esc(currentPlayer.name)}</span>
                  </div>

                  ${
                    isSpy
                      ? `
                        <div class="password-plate">
                          <div style="font-size:0.72rem;font-weight:600;color:#475569;">${esc(t.secretPasswordLabel(packTitle))}</div>
                          <div style="margin-top:0.4rem;">${renderWordDisplay(round.password, 'lg')}</div>
                        </div>
                        <ul class="dossier-tips">
                          <li>• ${esc(t.spyTip1)}</li>
                          <li>• ${esc(t.spyTip2)}</li>
                        </ul>
                      `
                      : `
                        <div class="password-plate" style="text-align:left;">
                          <div class="font-display" style="font-size:1.3rem;font-weight:700;color:#0f172a;">${esc(t.citizenHeading)}</div>
                          <p style="margin:0.35rem 0 0;font-size:0.84rem;line-height:1.5;color:#334155;">${esc(t.citizenBody)}</p>
                        </div>
                        ${
                          hintTarget
                            ? `
                              <div class="hint-plate">
                                <div style="display:flex;align-items:center;gap:0.4rem;font-size:0.74rem;font-weight:700;color:#1d4ed8;">
                                  ${icon('shieldCheck', 'icon-svg-sm')}
                                  <span>${esc(t.hintBoxTitle)}</span>
                                </div>
                                <div style="margin-top:0.25rem;font-size:0.86rem;font-weight:700;">
                                  ${esc(isSelfAnchor ? t.hintSelfAnchor : t.hintTargetText(hintTarget))}
                                </div>
                                <div style="margin-top:0.15rem;font-size:0.72rem;opacity:0.85;">${esc(t.hintSecretNote)}</div>
                              </div>
                            `
                            : ''
                        }
                      `
                  }

                  ${
                    missionLoc
                      ? `<div class="mission-mini-plate"><strong>${esc(missionLoc.missionTitle)}:</strong> ${esc(missionLoc.missionConstraint)}</div>`
                      : ''
                  }
                </section>
              `
          }
        </div>
      </div>
    </div>

    ${
      state.revealed
        ? `
          <div class="bottom-dock">
            <div class="bottom-dock-inner screen-narrow">
              <button type="button" data-action="hide-and-pass" class="btn btn-ink btn-lg btn-block">
                <span>${esc(isLast ? t.hideAndStartEncoding : t.hideAndNext)}</span>
                ${icon('chevronRight')}
              </button>
            </div>
          </div>
        `
        : ''
    }
  `;
}

/* ============================================================
   SCREEN 5: ENCODING STAGE (100% 1 Screen — Spotlight + Track + Timer)
   ============================================================ */
function renderEncodingScreen() {
  const t = T();
  const players = getActivePlayers();
  const round = state.round;
  const ordered = players.map((_, off) => players[(round.firstPlayerIndex + off) % players.length]);
  const activePlayer = ordered[round.encodingTurnOffset] ?? ordered[0];
  const activeChar = getCharacterLocalized(activePlayer.characterId);
  const isFinalTurn = round.encodingCircle === 2 && round.encodingTurnOffset >= ordered.length - 1;
  const canStepBack = round.encodingCircle === 2 || round.encodingTurnOffset > 0;
  const missionLoc = round.missionConstraint ? getCharacterLocalized(round.missionConstraint.leaderCharId) : null;

  return `
    <div class="screen-frame screen-medium anim-${state.navDirection}">
      <div class="screen-head" style="margin-bottom:0.55rem;">
        <div>
          <div class="meta-line tabular-nums">
            <span>${esc(t.encodingEyebrow(round.roundNumber, round.encodingCircle))}</span>
          </div>
          <h1 class="screen-title">${esc(t.phaseEncoding)}</h1>
        </div>

        <div style="display:flex;align-items:center;gap:0.35rem;">
          <button type="button" data-action="open-queue-sheet" class="btn btn-secondary btn-xs">
            ${icon('listOrdered', 'icon-svg-sm')}
            <span>${esc(t.queueBtn)}</span>
          </button>
          <button type="button" data-action="request-jump-voting" class="btn btn-subtle btn-xs">
            ${icon('fastForward', 'icon-svg-sm')}
            <span>${esc(t.toVotingShort)}</span>
          </button>
        </div>
      </div>

      ${
        missionLoc
          ? `<div class="notice-box notice-amber" style="flex-shrink:0;margin-bottom:0.55rem;">${icon('shieldAlert', 'icon-svg-sm')}<span><strong>${esc(missionLoc.missionTitle)}:</strong> ${esc(missionLoc.missionConstraint)}</span></div>`
          : ''
      }

      <div class="screen-center" style="justify-content:flex-start;padding-top:0.2rem;">
        <section class="card card-accent-red encoding-spotlight">
          <div class="meta-line tabular-nums" style="justify-content:space-between;">
            <span>${esc(t.turnOf(round.encodingTurnOffset + 1, ordered.length))}</span>
            <span style="color:var(--accent-red-text);font-weight:700;">
              ${esc(round.encodingCircle === 1 ? t.firstWordLabel : t.secondWordLabel)}
            </span>
          </div>

          <div class="spotlight-head">
            <div class="player-avatar-circle" style="width:52px;height:52px;font-size:1.4rem;background:${activeChar.accentColor};">
              ${icon('penLine', 'icon-svg-lg')}
            </div>
            <div style="min-width:0;">
              <div class="meta-line">${esc(t.nowWriting)}</div>
              <div class="spotlight-name font-display" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                ${esc(activePlayer.name)}
              </div>
            </div>
          </div>

          <p class="muted-copy">${esc(t.encodingHint)}</p>

          <div class="turn-track">
            ${ordered
              .map((player, idx) => {
                const isDone = idx < round.encodingTurnOffset;
                const isCurrent = idx === round.encodingTurnOffset;
                return `
                  <span class="turn-chip ${isDone ? 'done' : isCurrent ? 'current' : ''}">
                    ${isDone ? icon('check', 'icon-svg-sm') : `<span class="font-mono">${idx + 1}</span>`}
                    <span>${esc(player.name)}</span>
                  </span>
                `;
              })
              .join('')}
          </div>
        </section>

        <div id="timer-slot"></div>
      </div>
    </div>

    <div class="bottom-dock">
      <div class="bottom-dock-inner screen-medium">
        ${
          canStepBack
            ? `<button type="button" data-action="prev-encoding-turn" class="icon-btn" style="min-width:52px;min-height:52px;border-radius:0.85rem;" aria-label="Undo">${icon('undo2')}</button>`
            : ''
        }
        <button type="button" data-action="next-encoding-turn" class="btn btn-primary btn-lg btn-grow">
          <span>
            ${esc(
              isFinalTurn
                ? t.finishEncoding
                : round.encodingTurnOffset >= ordered.length - 1
                  ? t.startCircle2
                  : t.nextPlayer
            )}
          </span>
          ${icon('chevronRight')}
        </button>
      </div>
    </div>
  `;
}

/* ============================================================
   SCREEN 6: VOTING (Rules + Timer + 1-2-3 Countdown -> Reveal Spies CTA)
   ============================================================ */
function renderVotingPrimaryCtaHtml() {
  const t = T();
  if (state.votingCountdownDone && !state.votingCounting) {
    return `
      <button type="button" data-action="reveal-spies" class="btn btn-primary btn-lg btn-grow anim-reveal-btn">
        ${icon('eye')}
        <span>${esc(t.revealSpiesBtn)}</span>
      </button>
    `;
  }
  return `
    <button
      type="button"
      data-action="start-123"
      ${state.votingCounting ? 'disabled' : ''}
      class="btn btn-blue btn-lg btn-grow"
    >
      ${icon('volume2')}
      <span>${esc(state.votingCounting ? t.countdownRunning : t.countdownBtn)}</span>
    </button>
  `;
}

function renderVotingScreen(animClass) {
  const t = T();
  const round = state.round;
  const playerCount = getActivePlayers().length;
  const labelText = state.votingCountdownLabel ?? t.countdownReady;
  const isGo = state.votingCountdownDone && !state.votingCounting;
  const isNum = state.votingCountdownLabel === '1' || state.votingCountdownLabel === '2';

  return `
    <div class="screen-frame screen-narrow ${animClass}">
      <div class="screen-head" style="margin-bottom:0.5rem;">
        <div>
          <div class="meta-line tabular-nums">${esc(t.votingEyebrow(round.roundNumber))}</div>
          <h1 class="screen-title">${esc(t.votingTitle)}</h1>
        </div>
      </div>

      <div class="voting-stack">
        <section class="card card-accent-red voting-rules-card">
          <div style="font-size:0.86rem;font-weight:800;color:var(--accent-red-text);">${esc(t.noDiscussBanner)}</div>
          <ul style="margin:0.45rem 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:0.3rem;font-size:0.8rem;line-height:1.4;color:var(--text-secondary);">
            <li>• ${esc(t.voteSpyRule)}</li>
            <li>• ${esc(t.voteCitizenRule)}</li>
            ${playerCount === 3 ? `<li style="color:var(--accent-amber-strong);">• ${esc(t.votePeggyRule)}</li>` : ''}
          </ul>
        </section>

        <div id="timer-slot"></div>

        <section class="card countdown-stage">
          <div data-countdown-orb class="countdown-orb ${isGo ? 'is-go' : state.votingCounting ? 'is-counting' : ''}">
            <div data-countdown-label class="countdown-display ${isNum ? 'is-big-num pop' : isGo ? 'go pop' : ''}">
              ${esc(labelText)}
            </div>
          </div>

          <div data-countdown-repeat-slot class="countdown-repeat-slot">
            ${
              isGo
                ? `
                  <button type="button" data-action="start-123" class="btn btn-subtle btn-xs anim-reveal-btn">
                    ${icon('rotateCcw', 'icon-svg-sm')}
                    <span>${esc(t.countdownRepeatBtn)}</span>
                  </button>
                `
                : ''
            }
          </div>
        </section>
      </div>
    </div>

    <div class="bottom-dock">
      <div class="bottom-dock-inner screen-narrow">
        <button type="button" data-action="back-to-encoding" class="icon-btn" style="min-width:52px;min-height:52px;border-radius:0.85rem;" aria-label="Back">
          ${icon('undo2')}
        </button>
        <div data-voting-cta-slot style="display:flex;flex:1;min-width:0;">
          ${renderVotingPrimaryCtaHtml()}
        </div>
      </div>
    </div>
  `;
}

/* ============================================================
   SCREEN 7A: ROUND REVEAL SUMMARY (100% 1 Screen — Dramatic Reveal)
   ============================================================ */
function renderRoundRevealScreen() {
  const t = T();
  const players = getActivePlayers();
  const round = state.round;
  const spySet = new Set(round.spyPlayerIds);
  const hasUnusedSpy = spySet.has(UNUSED_NOTEBOOK_ID);
  const spyNames = round.spyPlayerIds
    .map((id) =>
      id === UNUSED_NOTEBOOK_ID
        ? t.peggyNotebook
        : players.find((p) => p.id === id)?.name ?? ''
    )
    .join(' & ');

  return `
    <div class="screen-frame screen-narrow anim-${state.navDirection}">
      <div class="screen-head" style="margin-bottom:0.55rem;">
        <div>
          <div class="meta-line tabular-nums">${esc(t.revealSummaryEyebrow(round.roundNumber))}</div>
          <h1 class="screen-title">${esc(t.revealSummaryTitle)}</h1>
        </div>
      </div>

      <div class="screen-center" style="justify-content:flex-start;padding-top:0.15rem;">
        <section class="card card-accent-red spies-banner">
          <div class="meta-line" style="justify-content:center;color:var(--accent-red-text);">${esc(t.spiesOfRound)}</div>
          <div class="spies-names font-display">${esc(spyNames)}</div>
        </section>

        <section class="card-paper" style="text-align:center;padding:1.1rem;">
          <div style="font-size:0.74rem;font-weight:700;color:#475569;">${esc(t.passwordOfRound)}</div>
          <div style="margin-top:0.35rem;">${renderWordDisplay(round.password, 'md')}</div>
        </section>

        <section class="card card-compact">
          <div class="meta-line" style="margin-bottom:0.45rem;">${esc(t.scoringRulesShort)}</div>
          <ul style="margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:0.35rem;font-size:0.78rem;line-height:1.45;color:var(--text-secondary);">
            <li><strong style="color:var(--accent-blue-text);">●</strong> ${esc(t.ruleCit2)}</li>
            <li><strong style="color:var(--accent-red-text);">●</strong> ${esc(hasUnusedSpy ? t.ruleSpy2Peggy : t.ruleSpy2)}</li>
            <li><strong style="color:var(--accent-green-text);">●</strong> ${esc(t.ruleFail1)}</li>
          </ul>
        </section>
      </div>
    </div>

    <div class="bottom-dock">
      <div class="bottom-dock-inner screen-narrow">
        <button type="button" data-action="go-to-scoring" class="btn btn-primary btn-lg btn-block">
          <span>${esc(t.goToScoring)}</span>
          ${icon('chevronRight')}
        </button>
      </div>
    </div>
  `;
}

/* ============================================================
   SCREEN 7B: ROUND SCORING (Quick Presets + Player Steppers)
   ============================================================ */
function renderRoundScoringScreen() {
  const t = T();
  const players = getActivePlayers();
  const round = state.round;
  const targetScore = state.config.targetScore;
  const spySet = new Set(round.spyPlayerIds);

  const livePlayers = players.map((p) => {
    const earned = round.roundPoints[p.id] ?? 0;
    return { ...p, earned, liveTotal: p.score + earned };
  });
  const winners = livePlayers.filter((p) => p.liveTotal >= targetScore);
  const hasWinner = winners.length > 0;

  return `
    <div class="screen-frame screen-medium anim-${state.navDirection}">
      <div class="screen-head" style="margin-bottom:0.5rem;">
        <div>
          <div class="meta-line tabular-nums">
            ${esc(t.scoringEyebrow(round.roundNumber, targetScore, pluralizePoints(targetScore, state.config.uiLang)))}
          </div>
          <h1 class="screen-title">${esc(t.scoringTitle)}</h1>
        </div>
      </div>

      <div class="quick-score-bar">
        <button type="button" data-action="preset-spies-2" class="btn btn-danger-soft btn-xs">${esc(t.quickSpies2)}</button>
        <button type="button" data-action="preset-citizens-1" class="btn btn-subtle btn-xs">${esc(t.quickCitizens1)}</button>
        <button type="button" data-action="preset-reset-scores" class="btn btn-secondary btn-xs">${esc(t.quickReset)}</button>
      </div>

      <div class="screen-scroll">
        <div class="score-list">
          ${livePlayers
            .map((player) => {
              const isSpy = spySet.has(player.id);
              const isWinner = player.liveTotal >= targetScore;
              return `
                <div class="score-row ${isWinner ? 'is-winner' : ''}">
                  <div style="min-width:0;flex:1;">
                    <div style="display:flex;align-items:baseline;gap:0.45rem;flex-wrap:wrap;">
                      <span style="font-size:0.92rem;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(player.name)}</span>
                      <span style="font-size:0.72rem;font-weight:700;color:${isSpy ? 'var(--accent-red-text)' : 'var(--accent-blue-text)'};">
                        ${esc(isSpy ? t.spyTag : t.citizenTag)}
                      </span>
                      ${isWinner ? `<span style="font-size:0.72rem;font-weight:800;color:var(--accent-amber-strong);">· ${esc(t.winnerTag)}</span>` : ''}
                    </div>
                    <div class="meta-line font-mono tabular-nums" style="margin-top:0.15rem;">
                      ${esc(t.totalPoints(player.liveTotal, targetScore))}
                    </div>
                  </div>

                  <div class="score-stepper">
                    <button
                      type="button"
                      data-score-player="${esc(player.id)}"
                      data-score-delta="-1"
                      ${player.earned <= 0 ? 'disabled' : ''}
                      class="icon-btn icon-btn-subtle"
                      style="min-width:40px;min-height:40px;"
                      aria-label="-1"
                    >
                      ${icon('minus', 'icon-svg-sm')}
                    </button>
                    <span class="score-delta tabular-nums">+${player.earned}</span>
                    <button
                      type="button"
                      data-score-player="${esc(player.id)}"
                      data-score-delta="1"
                      class="icon-btn icon-btn-accent"
                      style="min-width:40px;min-height:40px;"
                      aria-label="+1"
                    >
                      ${icon('plus', 'icon-svg-sm')}
                    </button>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    </div>

    <div class="bottom-dock">
      <div class="bottom-dock-inner screen-medium">
        <button type="button" data-action="back-to-reveal-summary" class="icon-btn" style="min-width:52px;min-height:52px;border-radius:0.85rem;" aria-label="Back">
          ${icon('chevronLeft')}
        </button>
        <button type="button" data-action="commit-round-scores" class="btn btn-primary btn-lg btn-grow">
          <span>${esc(hasWinner ? t.finishMatchBtn : t.nextRoundBtn)}</span>
          ${icon(hasWinner ? 'trophy' : 'chevronRight')}
        </button>
      </div>
    </div>
  `;
}

/* ============================================================
   SCREEN 8: MATCH VICTORY PODIUM (Celebratory Confetti & Medals)
   ============================================================ */
const VICTORY_CONFETTI = [
  { x: 6, delay: 0, dur: 2.3, color: '#F59E0B', drift: 18, rot: 220, w: 7, h: 12 },
  { x: 13, delay: 0.14, dur: 2.6, color: '#F43F5E', drift: -22, rot: -260, w: 8, h: 8 },
  { x: 20, delay: 0.06, dur: 2.2, color: '#3B82F6', drift: 26, rot: 310, w: 6, h: 13 },
  { x: 27, delay: 0.24, dur: 2.7, color: '#10B981', drift: -16, rot: -190, w: 8, h: 10 },
  { x: 34, delay: 0.09, dur: 2.4, color: '#FDE68A', drift: 14, rot: 280, w: 6, h: 11 },
  { x: 41, delay: 0.18, dur: 2.5, color: '#F43F5E', drift: -24, rot: -320, w: 7, h: 13 },
  { x: 48, delay: 0.03, dur: 2.2, color: '#F59E0B', drift: 20, rot: 250, w: 8, h: 9 },
  { x: 55, delay: 0.21, dur: 2.8, color: '#3B82F6', drift: -18, rot: -240, w: 6, h: 12 },
  { x: 62, delay: 0.11, dur: 2.3, color: '#FDE68A', drift: 22, rot: 290, w: 7, h: 10 },
  { x: 69, delay: 0.27, dur: 2.6, color: '#10B981', drift: -20, rot: -210, w: 8, h: 8 },
  { x: 76, delay: 0.05, dur: 2.4, color: '#F59E0B', drift: 16, rot: 330, w: 6, h: 13 },
  { x: 83, delay: 0.17, dur: 2.5, color: '#F43F5E', drift: -25, rot: -280, w: 7, h: 11 },
  { x: 90, delay: 0.08, dur: 2.3, color: '#3B82F6', drift: -14, rot: 240, w: 7, h: 10 },
  { x: 16, delay: 0.42, dur: 2.7, color: '#F59E0B', drift: 24, rot: 300, w: 6, h: 11 },
  { x: 31, delay: 0.36, dur: 2.5, color: '#F43F5E', drift: -19, rot: -270, w: 7, h: 9 },
  { x: 46, delay: 0.48, dur: 2.9, color: '#10B981', drift: 15, rot: 260, w: 6, h: 12 },
  { x: 58, delay: 0.34, dur: 2.4, color: '#F59E0B', drift: -21, rot: -310, w: 8, h: 10 },
  { x: 72, delay: 0.44, dur: 2.7, color: '#3B82F6', drift: 18, rot: 220, w: 6, h: 11 },
  { x: 86, delay: 0.38, dur: 2.6, color: '#FDE68A', drift: -16, rot: -250, w: 7, h: 9 },
  { x: 24, delay: 0.56, dur: 2.8, color: '#FDE68A', drift: 12, rot: 210, w: 6, h: 10 },
  { x: 64, delay: 0.52, dur: 2.7, color: '#F43F5E', drift: -14, rot: -230, w: 7, h: 12 },
];

function renderMatchVictoryScreen(playCelebration = true) {
  const t = T();
  const players = getActivePlayers();
  const round = state.round;
  const targetScore = state.config.targetScore;
  const sorted = [...players].sort((a, b) => b.score - a.score);
  const topScore = sorted[0]?.score ?? 0;
  const winners = sorted.filter((p) => p.score >= targetScore || p.score === topScore);
  const winnerIds = new Set(winners.map((w) => w.id));

  const confettiHtml = playCelebration
    ? `
      <div class="victory-confetti-layer" aria-hidden="true">
        ${VICTORY_CONFETTI.map(
          (p) =>
            `<span class="confetti-piece" style="left:${p.x}%;width:${p.w}px;height:${p.h}px;background:${p.color};--c-delay:${p.delay}s;--c-dur:${p.dur}s;--c-drift:${p.drift}px;--c-rot:${p.rot}deg;"></span>`
        ).join('')}
      </div>
    `
    : '';

  return `
    <div class="screen-frame screen-narrow victory-screen ${playCelebration ? 'is-celebrating' : ''} anim-${state.navDirection}">
      ${confettiHtml}
      <div class="victory-layout">
        <section class="card card-accent-amber victory-card ${playCelebration ? 'is-celebrating' : ''}">
          <div class="victory-sheen" aria-hidden="true"></div>
          <div class="victory-trophy-wrap">
            <span class="victory-ring" aria-hidden="true"></span>
            <span class="victory-ring victory-ring-2" aria-hidden="true"></span>
            <span class="victory-spark victory-spark-1" aria-hidden="true"></span>
            <span class="victory-spark victory-spark-2" aria-hidden="true"></span>
            <span class="victory-spark victory-spark-3" aria-hidden="true"></span>
            <div class="victory-trophy">${icon('trophy', 'icon-svg-lg')}</div>
          </div>

          <div class="meta-line tabular-nums">${esc(t.victoryEyebrow(round.roundNumber))}</div>
          <div class="victory-kicker">${esc(winners.length === 1 ? t.victorySingle : t.victoryMulti)}</div>

          <h1 class="victory-winner-names font-display">
            ${esc(winners.map((w) => w.name).join(', '))}
          </h1>

          <div class="victory-score-badge font-mono tabular-nums">
            ${icon('crown', 'icon-svg-sm')}
            <span>${esc(t.victoryScoreLabel(topScore, pluralizePoints(topScore, state.config.uiLang)))}</span>
          </div>
        </section>

        <div class="screen-scroll">
          <div class="victory-board">
            ${sorted
              .map((p, idx) => {
                const isWinner = winnerIds.has(p.id);
                const char = getCharacterLocalized(p.characterId);
                const medalClass =
                  idx === 0
                    ? 'rank-gold'
                    : idx === 1
                      ? 'rank-silver'
                      : idx === 2
                        ? 'rank-bronze'
                        : 'rank-plain';
                return `
                  <div class="victory-rank-row ${isWinner ? 'is-winner' : ''}" style="--row-i:${idx};">
                    <div style="display:flex;align-items:center;gap:0.65rem;min-width:0;">
                      <span class="victory-medal ${medalClass}">
                        ${idx === 0 ? icon('crown', 'icon-svg-sm') : idx + 1}
                      </span>
                      <span class="victory-avatar-dot" style="background:${char.accentColor};"></span>
                      <span style="font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(p.name)}</span>
                    </div>
                    <span class="victory-row-score font-mono tabular-nums ${isWinner ? 'is-winner' : ''}">
                      ${p.score}
                    </span>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      </div>
    </div>

    <div class="bottom-dock">
      <div class="bottom-dock-inner screen-narrow">
        <button type="button" data-action="victory-home" class="btn btn-secondary btn-lg victory-dock-home">
          ${icon('home', 'icon-svg-sm')}
          <span>${esc(t.toHomeBtn)}</span>
        </button>
        <button type="button" data-action="rematch" class="btn btn-primary btn-lg btn-grow">
          ${icon('rotateCcw', 'icon-svg-sm')}
          <span>${esc(t.rematchBtn)}</span>
        </button>
      </div>
    </div>
  `;
}

/* ============================================================
   SCREEN 9: RULES (Single-Screen Tabbed Rules!)
   ============================================================ */
function renderRulesScreen() {
  const t = T();
  const activeTab = Math.min(t.rulesContent.length - 1, Math.max(0, state.rulesTabIdx));
  const section = t.rulesContent[activeTab];

  return `
    <div class="screen-frame screen-medium anim-${state.navDirection}">
      <div class="screen-head" style="margin-bottom:0.65rem;">
        <div>
          <h1 class="screen-title">${esc(t.rulesTitle)}</h1>
        </div>
      </div>

      <div class="rules-tabs" role="tablist">
        ${t.rulesTabs
          .map(
            (label, idx) => `
          <button type="button" role="tab" aria-selected="${idx === activeTab}" data-rules-tab="${idx}" class="rules-tab-btn ${idx === activeTab ? 'active' : ''}">
            ${esc(label)}
          </button>`
          )
          .join('')}
      </div>

      <div class="screen-scroll">
        <section class="card anim-fade">
          <h2 class="section-heading font-display" style="font-size:1.3rem;">${esc(section.title)}</h2>
          <ul class="rules-list">
            ${section.items.map((item) => `<li>${esc(item)}</li>`).join('')}
          </ul>
        </section>
      </div>
    </div>

    <div class="bottom-dock">
      <div class="bottom-dock-inner screen-medium">
        <button type="button" data-action="close-rules" class="btn btn-dark btn-lg btn-block">
          ${icon('chevronLeft')}
          <span>${esc(t.close)}</span>
        </button>
      </div>
    </div>
  `;
}

/* ============================================================
   MODALS & BOTTOM SHEETS
   ============================================================ */
function getActiveModalKey() {
  if (state.showIOSGuide) return 'ios-guide';
  if (state.confirmJumpOpen) return 'confirm-jump';
  if (state.queueSheetOpen) return 'queue';
  if (state.inspectPackId) return `pack-${state.inspectPackId}`;
  if (state.historySheetOpen) return 'history';
  if (state.settingsOpen) return 'settings';
  if (state.deleteSavedModalOpen) return 'delete-saved';
  if (state.exitModalOpen) return 'exit';
  return null;
}

function renderModals(isEnteringModal) {
  const t = T();
  const c = state.config;
  const enterCls = isEnteringModal ? 'is-entering' : '';
  let html = '';

  // 1. Logo Exit Modal
  if (state.exitModalOpen) {
    const inGame = GAME_PAGES.has(state.currentPage) && state.round !== null;
    html += `
      <div class="modal-backdrop ${enterCls}" data-backdrop="close-exit" role="dialog" aria-modal="true" aria-labelledby="exit-title">
        <div class="sheet-card">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <h2 id="exit-title" class="section-heading font-display" style="font-size:1.3rem;">${esc(t.exitTitle)}</h2>
            <button type="button" data-action="close-exit" class="icon-btn icon-btn-ghost" aria-label="${esc(t.close)}">${icon('x')}</button>
          </div>
          <div class="sheet-body">
            <p class="muted-copy">${esc(inGame ? t.exitActiveDesc : t.exitSetupDesc)}</p>
            <div style="display:flex;flex-direction:column;gap:0.55rem;margin-top:0.25rem;">
              ${
                inGame
                  ? `
                    <button type="button" data-action="exit-save-home" class="btn btn-blue btn-lg btn-block">
                      ${icon('home')}
                      <span>${esc(t.saveAndHome)}</span>
                    </button>
                    <button type="button" data-action="exit-delete-home" class="btn btn-danger-soft btn-lg btn-block">
                      ${icon('trash2')}
                      <span>${esc(t.endAndDelete)}</span>
                    </button>
                  `
                  : `
                    <button type="button" data-action="go-home-direct" class="btn btn-primary btn-lg btn-block">
                      ${icon('home')}
                      <span>${esc(t.goHomeSimple)}</span>
                    </button>
                  `
              }
              <button type="button" data-action="close-exit" class="btn btn-subtle btn-block">${esc(t.cancel)}</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // 2. Delete Saved Game Confirm Modal (from Home)
  if (state.deleteSavedModalOpen) {
    html += `
      <div class="modal-backdrop ${enterCls}" data-backdrop="close-delete-saved" role="dialog" aria-modal="true" aria-labelledby="del-saved-title">
        <div class="sheet-card">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <h2 id="del-saved-title" class="section-heading font-display" style="font-size:1.3rem;">${esc(t.deleteSavedTitle)}</h2>
            <button type="button" data-action="close-delete-saved" class="icon-btn icon-btn-ghost" aria-label="${esc(t.close)}">${icon('x')}</button>
          </div>
          <div class="sheet-body">
            <p class="muted-copy">${esc(t.deleteSavedDesc)}</p>
          </div>
          <div class="sheet-footer">
            <button type="button" data-action="close-delete-saved" class="btn btn-subtle btn-grow">${esc(t.cancel)}</button>
            <button type="button" data-action="confirm-delete-saved" class="btn btn-primary btn-grow">${esc(t.deleteConfirm)}</button>
          </div>
        </div>
      </div>
    `;
  }

  // 3. Settings Bottom Sheet / Modal
  if (state.settingsOpen) {
    const deckStats = getDeckStats(state.packs, c.selectedPackIds, state.usedWordKeys, c.languageMode);
    const { isInstallable, isInstalled, isIOS } = state.pwa;
    const wl = state.wakeLock;

    html += `
      <div class="modal-backdrop ${enterCls}" data-backdrop="close-settings" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div class="sheet-card">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <h2 id="settings-title" class="section-heading font-display" style="font-size:1.35rem;">${esc(t.settingsTitle)}</h2>
            <button type="button" data-action="close-settings" class="icon-btn icon-btn-ghost" aria-label="${esc(t.close)}">${icon('x')}</button>
          </div>
          <div class="sheet-body">
            <div class="settings-group">
              <div class="settings-group-title">${esc(t.themeLabel)}</div>
              <div class="seg-row seg-2">
                <button type="button" data-set-theme="light" class="seg-btn ${c.theme === 'light' ? 'active-dark' : ''}" style="display:flex;align-items:center;justify-content:center;gap:0.4rem;">
                  ${icon('sun', 'icon-svg-sm')}
                  <span>${esc(t.themeLight)}</span>
                </button>
                <button type="button" data-set-theme="dark" class="seg-btn ${c.theme === 'dark' ? 'active-dark' : ''}" style="display:flex;align-items:center;justify-content:center;gap:0.4rem;">
                  ${icon('moon', 'icon-svg-sm')}
                  <span>${esc(t.themeDark)}</span>
                </button>
              </div>
            </div>

            <div class="settings-group">
              <label class="settings-row" style="cursor:pointer;">
                <div>
                  <div class="toggle-title">${esc(t.keepAwakeLabel)}</div>
                  <div class="toggle-sub">
                    ${
                      !wl.supported
                        ? esc(t.keepAwakeUnsupported)
                        : wl.active && c.keepScreenAwake
                          ? `${esc(t.keepAwakeDesc)} · ${esc(t.keepAwakeActive)}`
                          : esc(t.keepAwakeDesc)
                    }
                  </div>
                </div>
                <input type="checkbox" data-setting-toggle="keepScreenAwake" ${c.keepScreenAwake ? 'checked' : ''} ${!wl.supported ? 'disabled' : ''} class="switch-input" />
              </label>

              <label class="settings-row" style="cursor:pointer;">
                <div class="toggle-title">${esc(t.soundLabel)}</div>
                <input type="checkbox" data-setting-toggle="soundEnabled" ${c.soundEnabled ? 'checked' : ''} class="switch-input" />
              </label>

              <label class="settings-row" style="cursor:pointer;">
                <div class="toggle-title">${esc(t.vibrationLabel)}</div>
                <input type="checkbox" data-setting-toggle="vibrationEnabled" ${c.vibrationEnabled ? 'checked' : ''} class="switch-input" />
              </label>

              <label class="settings-row" style="cursor:pointer;">
                <div>
                  <div class="toggle-title">${esc(t.reloadGuardLabel)}</div>
                  <div class="toggle-sub">${esc(t.reloadGuardDesc)}</div>
                </div>
                <input type="checkbox" data-setting-toggle="reloadGuard" ${c.reloadGuard ? 'checked' : ''} class="switch-input" />
              </label>
            </div>

            <div class="settings-group">
              <div class="settings-group-title">${esc(t.deckMemoryTitle)}</div>
              <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:0.6rem;">
                <div class="muted-copy tabular-nums">${esc(t.deckMemoryDesc(deckStats.used, deckStats.total))}</div>
                <button type="button" data-action="reset-used-words" ${state.usedWordKeys.size === 0 ? 'disabled' : ''} class="btn btn-secondary btn-sm btn-block">
                  ${icon('rotateCcw', 'icon-svg-sm')}
                  <span>${esc(t.resetDeckBtn)}</span>
                </button>
              </div>
            </div>

            <div class="settings-group">
              <div class="settings-group-title">${esc(t.offlineSectionTitle)}</div>
              <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:0.6rem;">
                <div class="muted-copy">${esc(t.offlineSectionDesc)}</div>

                ${
                  isInstalled
                    ? `<div class="notice-box notice-green">${icon('shieldCheck', 'icon-svg-sm')}<span>${esc(t.installedBadge)}</span></div>`
                    : isInstallable
                      ? `<button type="button" data-action="pwa-install" class="btn btn-blue btn-sm btn-block">${icon('download', 'icon-svg-sm')}<span>${esc(t.installBtn)}</span></button>`
                      : isIOS
                        ? `<button type="button" data-action="pwa-ios-guide" class="btn btn-blue btn-sm btn-block">${icon('share', 'icon-svg-sm')}<span>${esc(t.installIosBtn)}</span></button>`
                        : `<button type="button" data-action="pwa-ios-guide" class="btn btn-secondary btn-sm btn-block">${icon('download', 'icon-svg-sm')}<span>${esc(t.installBtn)}</span></button>`
                }

                <button type="button" data-action="reinstall-app" ${state.updatingApp ? 'disabled' : ''} class="btn btn-secondary btn-sm btn-block">
                  ${icon('refreshCw', 'icon-svg-sm')}
                  <span>${esc(state.updatingApp ? t.reinstallingBtn : t.reinstallBtn)}</span>
                </button>
                <div style="font-size:0.71rem;line-height:1.45;color:var(--text-muted);">${esc(t.reinstallHint)}</div>
              </div>
            </div>

            <button type="button" data-action="open-rules-from-settings" class="btn btn-subtle btn-block">
              ${icon('bookOpen', 'icon-svg-sm')}
              <span>${esc(t.openRulesInSettings)}</span>
            </button>
          </div>
        </div>
      </div>
    `;
  }

  // 4. Player History Sheet
  if (state.historySheetOpen) {
    const players = getActivePlayers();
    const safeIdx = Math.min(state.activeSlotIdx, Math.max(0, players.length - 1));
    const { effective } = computeDuplicateSet(players);
    const currentNamesLower = new Set(effective);

    html += `
      <div class="modal-backdrop ${enterCls}" data-backdrop="close-history-sheet" role="dialog" aria-modal="true">
        <div class="sheet-card">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <div>
              <h2 class="section-heading font-display" style="font-size:1.3rem;">${esc(t.historyModalTitle)}</h2>
              <div class="meta-line">${esc(t.historyModalSub(safeIdx + 1))}</div>
            </div>
            <button type="button" data-action="close-history-sheet" class="icon-btn icon-btn-ghost" aria-label="${esc(t.close)}">${icon('x')}</button>
          </div>
          <div class="sheet-body">
            ${
              state.playerHistory.length === 0
                ? `<p class="muted-copy">${esc(t.historyEmpty)}</p>`
                : state.playerHistory
                    .map((savedName) => {
                      const lower = savedName.trim().toLowerCase();
                      const alreadyInRoster = currentNamesLower.has(lower);
                      const isInOtherSeat = players.some(
                        (_, idx) => idx !== safeIdx && effective[idx] === lower
                      );
                      return `
                        <div class="settings-row" style="padding:0.4rem 0.55rem;">
                          <button type="button" data-pick-history="${esc(savedName)}" ${isInOtherSeat ? 'disabled' : ''} class="btn btn-grow" style="justify-content:space-between;min-height:40px;padding:0 0.5rem;background:transparent;">
                            <span style="overflow:hidden;text-overflow:ellipsis;">${esc(savedName)}</span>
                            <span style="font-size:0.74rem;font-weight:600;color:var(--text-secondary);">${esc(alreadyInRoster ? t.inRoster : t.addLabel)}</span>
                          </button>
                          <button type="button" data-remove-history="${esc(savedName)}" class="icon-btn icon-btn-ghost" style="min-width:36px;min-height:36px;color:var(--accent-red-text);" aria-label="Remove">
                            ${icon('trash2', 'icon-svg-sm')}
                          </button>
                        </div>
                      `;
                    })
                    .join('')
            }
          </div>
        </div>
      </div>
    `;
  }

  // 5. Pack Words Inspector Sheet
  if (state.inspectPackId) {
    const pack = state.packs.find((p) => p.id === state.inspectPackId);
    if (pack) {
      html += `
        <div class="modal-backdrop ${enterCls}" data-backdrop="close-inspect-pack" role="dialog" aria-modal="true">
          <div class="sheet-card">
            <div class="sheet-handle"></div>
            <div class="sheet-head">
              <div>
                <h2 class="section-heading font-display" style="font-size:1.25rem;">${esc(getPackTitle(pack))}</h2>
                <div class="meta-line tabular-nums">${pack.words.length} · ${esc(pack.difficulty)}</div>
              </div>
              <button type="button" data-action="close-inspect-pack" class="icon-btn icon-btn-ghost" aria-label="${esc(t.close)}">${icon('x')}</button>
            </div>
            <div class="sheet-body">
              <div class="words-grid">
                ${pack.words
                  .map((w) => {
                    const used = isWordUsed(w, state.usedWordKeys, c.languageMode);
                    return `
                      <div class="word-cell ${used ? 'is-used' : ''}">
                        <div style="font-size:0.78rem;font-weight:700;">${esc(w.ru)}</div>
                        <div style="font-size:0.7rem;color:var(--text-secondary);">${esc(w.en)}${used ? ` · ${esc(t.packWordsUsedTag)}` : ''}</div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>
            </div>
          </div>
        </div>
      `;
    }
  }

  // 6. Queue Order Sheet (Encoding)
  if (state.queueSheetOpen && state.round) {
    const players = getActivePlayers();
    const round = state.round;
    const ordered = players.map((_, off) => players[(round.firstPlayerIndex + off) % players.length]);

    html += `
      <div class="modal-backdrop ${enterCls}" data-backdrop="close-queue-sheet" role="dialog" aria-modal="true">
        <div class="sheet-card">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <h2 class="section-heading font-display" style="font-size:1.25rem;">${esc(t.queueModalTitle(round.encodingCircle))}</h2>
            <button type="button" data-action="close-queue-sheet" class="icon-btn icon-btn-ghost" aria-label="${esc(t.close)}">${icon('x')}</button>
          </div>
          <div class="sheet-body">
            ${ordered
              .map((player, idx) => {
                const isDone = idx < round.encodingTurnOffset;
                const isCurrent = idx === round.encodingTurnOffset;
                return `
                  <div class="settings-row" style="border-color:${isCurrent ? 'var(--accent-red)' : 'var(--border-subtle)'};">
                    <div style="display:flex;align-items:center;gap:0.65rem;min-width:0;">
                      <span class="slot-badge" style="width:1.85rem;height:1.85rem;background:${isDone ? 'var(--accent-green)' : isCurrent ? 'var(--accent-red)' : 'var(--surface-hover-strong)'};color:${isDone || isCurrent ? '#fff' : 'var(--text-secondary)'};">
                        ${isDone ? icon('check', 'icon-svg-sm') : idx + 1}
                      </span>
                      <span style="font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                        ${esc(player.name)} ${idx === 0 ? `<span style="font-size:0.74rem;color:var(--text-muted);font-weight:500;">· ${esc(t.firstTag)}</span>` : ''}
                      </span>
                    </div>
                    <span style="font-size:0.74rem;font-weight:700;color:${isCurrent ? 'var(--accent-red-text)' : isDone ? 'var(--accent-green-text)' : 'var(--text-muted)'};">
                      ${esc(isDone ? t.statusDone : isCurrent ? t.statusWriting : t.statusWaiting)}
                    </span>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      </div>
    `;
  }

  // 7. Confirm Early Jump to Voting
  if (state.confirmJumpOpen && state.round) {
    const players = getActivePlayers();
    const round = state.round;
    const ordered = players.map((_, off) => players[(round.firstPlayerIndex + off) % players.length]);
    const activePlayer = ordered[round.encodingTurnOffset] ?? ordered[0];
    const totalTurns = ordered.length * 2;
    const currentTurn = (round.encodingCircle - 1) * ordered.length + round.encodingTurnOffset + 1;
    const remainingTurns = Math.max(0, totalTurns - currentTurn + 1);

    html += `
      <div class="modal-backdrop ${enterCls}" data-backdrop="cancel-jump-voting" role="dialog" aria-modal="true">
        <div class="sheet-card">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <h2 class="section-heading font-display" style="font-size:1.3rem;">${esc(t.earlyVoteTitle)}</h2>
            <button type="button" data-action="cancel-jump-voting" class="icon-btn icon-btn-ghost" aria-label="${esc(t.close)}">${icon('x')}</button>
          </div>
          <div class="sheet-body">
            <p class="muted-copy">${esc(t.earlyVoteDesc(round.encodingCircle, activePlayer.name, remainingTurns))}</p>
          </div>
          <div class="sheet-footer">
            <button type="button" data-action="cancel-jump-voting" class="btn btn-subtle btn-grow">${esc(t.stayHere)}</button>
            <button type="button" data-action="confirm-jump-voting" class="btn btn-primary btn-grow">${esc(t.goVote)}</button>
          </div>
        </div>
      </div>
    `;
  }

  // 8. iOS / Offline Install Guide Modal
  if (state.showIOSGuide) {
    html += `
      <div class="modal-backdrop ${enterCls}" data-backdrop="close-ios-guide" role="dialog" aria-modal="true">
        <div class="sheet-card">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <h2 class="section-heading font-display" style="font-size:1.3rem;">${esc(t.iosGuideTitle)}</h2>
            <button type="button" data-action="close-ios-guide" class="icon-btn icon-btn-ghost" aria-label="${esc(t.close)}">${icon('x')}</button>
          </div>
          <div class="sheet-body">
            <ol style="margin:0;padding-left:1.2rem;display:flex;flex-direction:column;gap:0.65rem;font-size:0.86rem;line-height:1.5;color:var(--text-secondary);">
              <li>${esc(t.iosStep1)}</li>
              <li>${esc(t.iosStep2)}</li>
              <li>${esc(t.iosStep3)}</li>
            </ol>
          </div>
          <div class="sheet-footer">
            <button type="button" data-action="close-ios-guide" class="btn btn-primary btn-block">${esc(t.gotIt)}</button>
          </div>
        </div>
      </div>
    `;
  }

  return html;
}

/* ============================================================
   MAIN RENDER (Preserves sheet/list scroll & avoids replay jitter)
   ============================================================ */
function render() {
  stopHoldAnimation();
  timerController.destroy();

  const appEl = document.getElementById('app');
  if (!appEl) return;

  const modalKey = getActiveModalKey();
  const isEnteringModal = modalKey !== null && modalKey !== lastRenderedModalKey;
  const isSameModalOpen = modalKey !== null && modalKey === lastRenderedModalKey;
  const pageChanged = state.currentPage !== lastRenderedPage;
  const screenAnimClass = pageChanged ? `anim-${state.navDirection}` : '';

  // Save scroll positions so interacting inside a sheet/list never jumps to top
  const prevSheetScrollTop = isSameModalOpen
    ? appEl.querySelector('.sheet-body')?.scrollTop ?? 0
    : 0;
  const prevStageScrollTop = !pageChanged
    ? appEl.querySelector('.screen-scroll')?.scrollTop ?? 0
    : 0;

  const t = T();
  let stageHtml = '';

  switch (state.currentPage) {
    case 'HOME':
      stageHtml = renderHomeScreen();
      break;
    case 'SETUP_PLAYERS':
      stageHtml = renderSetupPlayersScreen();
      break;
    case 'SETUP_PACKS':
      stageHtml = renderSetupPacksScreen();
      break;
    case 'SETUP_RULES':
      stageHtml = renderSetupRulesScreen();
      break;
    case 'MISSION_BRIEF':
      stageHtml = state.round ? renderMissionBriefScreen() : renderHomeScreen();
      break;
    case 'PASS_REVEAL':
      stageHtml = state.round ? renderPassRevealScreen() : renderHomeScreen();
      break;
    case 'ENCODING':
      stageHtml = state.round ? renderEncodingScreen() : renderHomeScreen();
      break;
    case 'VOTING':
      stageHtml = state.round ? renderVotingScreen(screenAnimClass) : renderHomeScreen();
      break;
    case 'ROUND_REVEAL':
      stageHtml = state.round ? renderRoundRevealScreen() : renderHomeScreen();
      break;
    case 'ROUND_SCORING':
      stageHtml = state.round ? renderRoundScoringScreen() : renderHomeScreen();
      break;
    case 'MATCH_VICTORY':
      stageHtml = state.round ? renderMatchVictoryScreen(pageChanged) : renderHomeScreen();
      break;
    case 'RULES':
      stageHtml = renderRulesScreen();
      break;
    default:
      stageHtml = renderHomeScreen();
  }

  // Strip screen entrance animation if staying on the same page (e.g. toggling settings/checkboxes)
  if (!pageChanged) {
    stageHtml = stageHtml.replace(/\banim-(forward|back|fade)\b/g, '');
  }

  const offlineHtml = !state.pwa.isOnline
    ? `<div class="offline-strip">${icon('wifiOff', 'icon-svg-sm')}<span>${esc(t.offlineBanner)}</span></div>`
    : '';

  const toastHtml = state.toastMessage
    ? `<div data-toast-banner class="toast-banner">${esc(state.toastMessage)}</div>`
    : '';

  appEl.innerHTML = `
    ${renderTopBar()}
    ${offlineHtml}
    <main class="app-stage">${stageHtml}</main>
    ${toastHtml}
    ${renderModals(isEnteringModal)}
  `;

  lastRenderedPage = state.currentPage;
  lastRenderedModalKey = modalKey;

  // Restore scroll positions cleanly
  if (isSameModalOpen && prevSheetScrollTop > 0) {
    const sheetBody = appEl.querySelector('.sheet-body');
    if (sheetBody) sheetBody.scrollTop = prevSheetScrollTop;
  }
  if (!pageChanged && prevStageScrollTop > 0) {
    const stageScroll = appEl.querySelector('.screen-scroll');
    if (stageScroll) stageScroll.scrollTop = prevStageScrollTop;
  }

  // Mount timer if active on Encoding or Voting
  const overlayPaused = state.settingsOpen || state.exitModalOpen || state.queueSheetOpen || state.confirmJumpOpen;
  if (state.round && (state.currentPage === 'ENCODING' || state.currentPage === 'VOTING')) {
    const timerSlot = document.getElementById('timer-slot');
    if (timerSlot && state.currentPage === 'ENCODING') {
      timerController.mount(timerSlot, {
        initialSeconds: state.config.timerSeconds,
        resetKey: `${state.round.roundId ?? state.round.roundNumber}-${state.round.encodingCircle}-${state.round.encodingTurnOffset}`,
        autoStart: state.config.timerSeconds > 0,
        paused: overlayPaused,
        soundEnabled: state.config.soundEnabled,
        vibrationEnabled: state.config.vibrationEnabled,
        uiLang: state.config.uiLang,
        label: t.timerTurnLabel,
        expiredText: t.timerExpired,
        warningText: t.timerWarning,
      });
    } else if (timerSlot && state.currentPage === 'VOTING') {
      timerController.mount(timerSlot, {
        initialSeconds: state.config.timerSeconds,
        resetKey: `vote-${state.round.roundId ?? state.round.roundNumber}`,
        autoStart: false,
        paused: overlayPaused,
        soundEnabled: state.config.soundEnabled,
        vibrationEnabled: state.config.vibrationEnabled,
        uiLang: state.config.uiLang,
        label: t.timerThinkLabel,
        expiredText: t.timerExpired,
        warningText: t.timerWarning,
      });
    }
  }

  bindInteractions();
}

function updatePlayerValidationInPlace() {
  const t = T();
  const players = getActivePlayers();
  const { dupIds } = computeDuplicateSet(players);
  const hasDuplicates = dupIds.size > 0;

  const dupBanner = document.querySelector('[data-dup-banner]');
  if (dupBanner) dupBanner.classList.toggle('hidden', !hasDuplicates);

  players.forEach((p, idx) => {
    const row = document.querySelector(`[data-slot-row="${idx}"]`);
    const hint = document.querySelector(`[data-dup-hint="${p.id}"]`);
    const clearBtn = document.querySelector(`[data-clear-player="${p.id}"]`);
    const isDup = dupIds.has(p.id);
    if (row) {
      row.classList.toggle('duplicate-slot', isDup);
      row.classList.toggle('active-slot', !isDup && idx === state.activeSlotIdx);
    }
    if (hint) hint.classList.toggle('hidden', !isDup);
    if (clearBtn) clearBtn.classList.toggle('hidden', p.name.trim() === '');
  });

  const nextBtn = document.querySelector('[data-next-packs-btn]');
  if (nextBtn) nextBtn.disabled = hasDuplicates;
  const nextLabel = document.querySelector('[data-next-packs-label]');
  if (nextLabel) nextLabel.textContent = hasDuplicates ? t.fixDuplicates : t.nextPacks;
}

function bindInteractions() {
  const appEl = document.getElementById('app');
  if (!appEl) return;

  // Player inputs (live in-place update without losing keyboard focus)
  appEl.querySelectorAll('[data-player-input]').forEach((input) => {
    input.addEventListener('focus', () => {
      state.activeSlotIdx = Number(input.dataset.slotIdx || 0);
      updatePlayerValidationInPlace();
    });

    input.addEventListener('input', () => {
      const id = input.dataset.playerInput;
      const seat = state.seats.find((s) => s.id === id);
      if (seat) {
        seat.name = input.value;
        persistSeats();
        updatePlayerValidationInPlace();
      }
    });
  });

  appEl.querySelectorAll('[data-slot-row]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button') || e.target.closest('input')) return;
      state.activeSlotIdx = Number(row.dataset.slotRow || 0);
      updatePlayerValidationInPlace();
    });
  });

  // Pack file upload
  const fileInput = document.getElementById('pack-file-input');
  if (fileInput) {
    fileInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      state.packFeedback = null;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const res = saveCustomPackToStorage(parsed);
        state.packFeedback = { ok: res.ok, text: res.message };
        if (res.ok) {
          state.packs = await loadStaticWordPacks();
          syncSelectedPacks();
        }
      } catch {
        state.packFeedback = { ok: false, text: T().invalidJson };
      } finally {
        fileInput.value = '';
        render();
      }
    });
  }

  // Hold-to-reveal button
  const holdBtn = appEl.querySelector('[data-hold-reveal]');
  if (holdBtn) {
    const startHold = () => {
      if (state.revealed || holdStartMs !== null) return;
      holdStartMs = performance.now();
      holdBtn.classList.add('holding');
      const labelEl = holdBtn.querySelector('[data-hold-text]');
      const fillEl = holdBtn.querySelector('[data-hold-fill]');
      if (labelEl) labelEl.textContent = T().holdingLabel;

      const step = (now) => {
        if (holdStartMs === null) return;
        const pct = Math.min(100, ((now - holdStartMs) / HOLD_DURATION_MS) * 100);
        if (fillEl) fillEl.style.width = `${pct}%`;
        if (pct >= 100) {
          stopHoldAnimation();
          state.revealed = true;
          feedbackReveal(state.config.soundEnabled, state.config.vibrationEnabled);
          render();
          return;
        }
        holdRafId = requestAnimationFrame(step);
      };
      holdRafId = requestAnimationFrame(step);
    };

    holdBtn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      startHold();
    });
    holdBtn.addEventListener('pointerup', stopHoldAnimation);
    holdBtn.addEventListener('pointerleave', stopHoldAnimation);
    holdBtn.addEventListener('pointercancel', stopHoldAnimation);
    holdBtn.addEventListener('contextmenu', (e) => e.preventDefault());
    holdBtn.addEventListener('keydown', (e) => {
      if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
        e.preventDefault();
        startHold();
      }
    });
    holdBtn.addEventListener('keyup', (e) => {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        stopHoldAnimation();
      }
    });
  }
}

/* ============================================================
   GLOBAL DELEGATED EVENTS
   ============================================================ */
document.getElementById('app').addEventListener('click', async (e) => {
  // Click on modal backdrop closes sheet
  const backdrop = e.target.closest('[data-backdrop]');
  if (backdrop && e.target === backdrop) {
    const closeAction = backdrop.dataset.backdrop;
    feedbackTap(state.config.soundEnabled, state.config.vibrationEnabled);
    if (closeAction === 'close-exit') state.exitModalOpen = false;
    if (closeAction === 'close-delete-saved') state.deleteSavedModalOpen = false;
    if (closeAction === 'close-settings') state.settingsOpen = false;
    if (closeAction === 'close-history-sheet') state.historySheetOpen = false;
    if (closeAction === 'close-inspect-pack') state.inspectPackId = null;
    if (closeAction === 'close-queue-sheet') state.queueSheetOpen = false;
    if (closeAction === 'cancel-jump-voting') state.confirmJumpOpen = false;
    if (closeAction === 'close-ios-guide') state.showIOSGuide = false;
    render();
    return;
  }

  const target = e.target.closest('button');
  if (!target || target.disabled) return;

  const {
    action,
    playerCount,
    clearPlayer,
    removePlayer,
    pickHistory,
    removeHistory,
    togglePack,
    inspectPack,
    deletePack,
    hintMode,
    timerSec,
    langMode,
    targetScore,
    scorePlayer,
    scoreDelta,
    rulesTab,
    setTheme,
  } = target.dataset;
  const c = state.config;

  if (setTheme) {
    c.theme = setTheme === 'dark' ? 'dark' : 'light';
    applyThemeAndLang();
    persistConfig();
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    render();
    return;
  }

  if (rulesTab !== undefined) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    state.rulesTabIdx = Number(rulesTab);
    render();
    return;
  }

  if (playerCount !== undefined) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    c.playerCount = Math.min(8, Math.max(3, Number(playerCount) || 5));
    state.activeSlotIdx = Math.min(state.activeSlotIdx, c.playerCount - 1);
    persistConfig();
    render();
    return;
  }

  if (removePlayer !== undefined) {
    e.stopPropagation();
    const count = getActivePlayers().length;
    const idx = Number(removePlayer);
    if (count <= 3 || Number.isNaN(idx) || idx < 0 || idx >= count) return;
    feedbackTap(c.soundEnabled, c.vibrationEnabled);

    // Shift subsequent active players up so the tapped player visibly leaves the roster
    for (let i = idx; i < count - 1; i += 1) {
      state.seats[i].name = state.seats[i + 1].name;
    }

    // Assign an unused default character name to the freed trailing slot to avoid future duplicates
    const remainingLower = new Set(
      state.seats
        .slice(0, count - 1)
        .map((s, i) => (s.name.trim() || CHARACTERS[i]?.name || s.characterName).toLowerCase())
    );
    const freed = state.seats[count - 1];
    if (freed) {
      const unusedChar =
        CHARACTERS.find((ch) => !remainingLower.has(ch.name.toLowerCase())) ??
        CHARACTERS[count - 1];
      freed.name = unusedChar ? unusedChar.name : freed.characterName;
      freed.score = 0;
    }

    c.playerCount = Math.max(3, count - 1);
    state.activeSlotIdx = Math.min(state.activeSlotIdx, c.playerCount - 1);
    persistSeats();
    persistConfig();
    render();
    return;
  }

  if (clearPlayer) {
    e.stopPropagation();
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    state.activeSlotIdx = Number(target.dataset.slotIdx || 0);
    const seat = state.seats.find((s) => s.id === clearPlayer);
    if (seat) seat.name = '';
    persistSeats();
    render();
    const inputEl = document.getElementById(`player-name-${clearPlayer}`);
    if (inputEl) inputEl.focus();
    return;
  }

  if (pickHistory) {
    const players = getActivePlayers();
    const safeIdx = Math.min(state.activeSlotIdx, Math.max(0, players.length - 1));
    const targetPlayer = players[safeIdx];
    if (!targetPlayer) return;
    const lower = pickHistory.trim().toLowerCase();
    const { effective } = computeDuplicateSet(players);
    const isTaken = players.some((_, idx) => idx !== safeIdx && effective[idx] === lower);
    if (isTaken) return;

    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    targetPlayer.name = pickHistory;
    if (safeIdx < players.length - 1) {
      state.activeSlotIdx = safeIdx + 1;
    }
    persistSeats();
    render();
    return;
  }

  if (removeHistory) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    state.playerHistory = state.playerHistory.filter((item) => item !== removeHistory);
    persistHistory();
    render();
    return;
  }

  if (togglePack) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    const exists = c.selectedPackIds.includes(togglePack);
    c.selectedPackIds = exists
      ? c.selectedPackIds.filter((id) => id !== togglePack)
      : [...c.selectedPackIds, togglePack];
    persistConfig();
    render();
    return;
  }

  if (inspectPack) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    state.inspectPackId = inspectPack;
    render();
    return;
  }

  if (deletePack) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    deleteCustomPackFromStorage(deletePack);
    c.selectedPackIds = c.selectedPackIds.filter((id) => id !== deletePack);
    persistConfig();
    state.packs = await loadStaticWordPacks();
    syncSelectedPacks();
    render();
    return;
  }

  if (hintMode) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    c.citizenHintMode = hintMode;
    persistConfig();
    render();
    return;
  }

  if (timerSec !== undefined) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    c.timerSeconds = Number(timerSec);
    persistConfig();
    render();
    return;
  }

  if (langMode) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    c.languageMode = langMode;
    persistConfig();
    render();
    return;
  }

  if (targetScore !== undefined) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    c.targetScore = Number(targetScore);
    persistConfig();
    render();
    return;
  }

  if (scorePlayer && scoreDelta) {
    if (!state.round) return;
    const delta = Number(scoreDelta);
    const current = state.round.roundPoints[scorePlayer] ?? 0;
    const next = Math.max(0, Math.min(10, current + delta));
    if (next === current) return;
    feedbackScoreStep(delta > 0, c.soundEnabled, c.vibrationEnabled);
    state.round.roundPoints[scorePlayer] = next;
    persistSession();
    render();
    return;
  }

  switch (action) {
    // Header actions (strictly 3)
    case 'logo-tap':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      if (state.currentPage !== 'HOME') {
        timerController.freezeForOverlay();
        state.exitModalOpen = true;
        render();
      }
      break;

    case 'toggle-ui-lang':
      c.uiLang = c.uiLang === 'ru' ? 'en' : 'ru';
      applyThemeAndLang();
      persistConfig();
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      render();
      break;

    case 'open-settings':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      timerController.freezeForOverlay();
      state.settingsOpen = true;
      render();
      break;

    case 'close-settings':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.settingsOpen = false;
      render();
      break;

    // Exit modal actions
    case 'close-exit':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.exitModalOpen = false;
      render();
      break;

    case 'exit-save-home':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      timerController.freezeForOverlay();
      state.exitModalOpen = false;
      state.revealed = false;
      clearVotingTimeouts();
      if (GAME_PAGES.has(state.currentPage)) {
        state.resumePage = state.currentPage;
      }
      navigateTo('HOME', 'back');
      break;

    case 'exit-delete-home':
    case 'confirm-delete-saved':
    case 'victory-home':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.exitModalOpen = false;
      state.deleteSavedModalOpen = false;
      state.round = null;
      state.revealed = false;
      clearVotingTimeouts();
      state.seats = state.seats.map((s) => ({ ...s, score: 0 }));
      persistSeats();
      state.resumePage = 'HOME';
      navigateTo('HOME', 'back');
      break;

    case 'go-home-direct':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.exitModalOpen = false;
      navigateTo('HOME', 'back');
      break;

    // Home actions
    case 'continue-saved-game':
      if (!state.round) return;
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      navigateTo(GAME_PAGES.has(state.resumePage) ? state.resumePage : 'PASS_REVEAL', 'forward');
      break;

    case 'open-delete-saved':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.deleteSavedModalOpen = true;
      render();
      break;

    case 'close-delete-saved':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.deleteSavedModalOpen = false;
      render();
      break;

    case 'start-new-setup':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      navigateTo('SETUP_PLAYERS', 'forward');
      break;

    case 'open-rules':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.rulesReturnPage = state.currentPage;
      navigateTo('RULES', 'forward');
      break;

    case 'open-rules-from-settings':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.settingsOpen = false;
      if (state.currentPage !== 'RULES') {
        state.rulesReturnPage = state.currentPage;
      }
      navigateTo('RULES', 'forward');
      break;

    case 'close-rules':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      navigateTo(state.rulesReturnPage || 'HOME', 'back');
      break;

    // Setup step navigation
    case 'open-history-sheet':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.historySheetOpen = true;
      render();
      break;

    case 'close-history-sheet':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.historySheetOpen = false;
      render();
      break;

    case 'add-player': {
      const count = getActivePlayers().length;
      if (count >= 8) return;
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      c.playerCount = Math.min(8, count + 1);
      state.activeSlotIdx = c.playerCount - 1;
      persistConfig();
      render();
      break;
    }

    case 'reset-names':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.seats = state.seats.map((s, idx) => ({
        ...s,
        name: CHARACTERS[idx]?.name ?? s.characterName,
      }));
      persistSeats();
      render();
      break;

    case 'go-setup-packs': {
      const { dupIds } = computeDuplicateSet(getActivePlayers());
      if (dupIds.size > 0) return;
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      normalizeActiveSeats();
      navigateTo('SETUP_PACKS', 'forward');
      break;
    }

    case 'back-to-players':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      navigateTo('SETUP_PLAYERS', 'back');
      break;

    case 'go-setup-rules':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      navigateTo('SETUP_RULES', 'forward');
      break;

    case 'back-to-packs':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      navigateTo('SETUP_PACKS', 'back');
      break;

    case 'close-inspect-pack':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.inspectPackId = null;
      render();
      break;

    case 'select-all-packs':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      c.selectedPackIds = state.packs.map((p) => p.id);
      persistConfig();
      render();
      break;

    case 'select-base-pack':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      if (state.packs[0]) {
        c.selectedPackIds = [state.packs[0].id];
        persistConfig();
      }
      render();
      break;

    case 'refresh-packs':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.packsLoading = true;
      render();
      state.packs = await loadStaticWordPacks();
      state.packsLoading = false;
      syncSelectedPacks();
      render();
      break;

    case 'trigger-upload-pack':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      document.getElementById('pack-file-input')?.click();
      break;

    case 'download-template': {
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      const template = {
        id: 'custom-pack-example',
        title: 'Мой набор слов',
        titleEn: 'My Custom Deck',
        description: 'Описание тематики набора.',
        descriptionEn: 'Short pack description.',
        author: 'Player',
        difficulty: 'Стандарт',
        words: [
          { ru: 'компас', en: 'compass' },
          { ru: 'театр', en: 'theater' },
          { ru: 'якорь', en: 'anchor' },
          { ru: 'сигнал', en: 'signal' },
          { ru: 'зеркало', en: 'mirror' },
        ],
      };
      const blob = new Blob([JSON.stringify(template, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'linq-pack-template.json';
      a.click();
      URL.revokeObjectURL(url);
      break;
    }

    // Start new match (preserves persistent usedWordKeys deck!)
    case 'start-game': {
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      normalizeActiveSeats();
      state.seats = state.seats.map((s) => ({ ...s, score: 0 }));
      persistSeats();
      startRound({
        roundNumber: 1,
        firstPlayerIndex: 0,
        currentPlayers: getActivePlayers(),
        lastPassword: state.round?.password ?? null,
      });
      break;
    }

    case 'ack-mission':
      if (!state.round) return;
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.round.missionAcknowledged = true;
      navigateTo('PASS_REVEAL', 'forward');
      break;

    case 'hide-and-pass': {
      if (!state.round) return;
      state.revealed = false;
      feedbackHide(c.soundEnabled, c.vibrationEnabled);
      const players = getActivePlayers();
      if (state.round.revealIndex < players.length - 1) {
        state.round.revealIndex += 1;
        state.navDirection = 'forward';
        persistSession();
        render();
      } else {
        state.round.encodingCircle = 1;
        state.round.encodingTurnOffset = 0;
        navigateTo('ENCODING', 'forward');
      }
      break;
    }

    case 'open-queue-sheet':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      timerController.freezeForOverlay();
      state.queueSheetOpen = true;
      render();
      break;

    case 'close-queue-sheet':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.queueSheetOpen = false;
      render();
      break;

    case 'next-encoding-turn': {
      if (!state.round) return;
      feedbackTurn(c.soundEnabled, c.vibrationEnabled);
      const players = getActivePlayers();
      if (state.round.encodingTurnOffset < players.length - 1) {
        state.round.encodingTurnOffset += 1;
        state.navDirection = 'fade';
        persistSession();
        render();
      } else if (state.round.encodingCircle === 1) {
        state.round.encodingCircle = 2;
        state.round.encodingTurnOffset = 0;
        state.navDirection = 'forward';
        persistSession();
        render();
      } else {
        navigateTo('VOTING', 'forward');
      }
      break;
    }

    case 'prev-encoding-turn': {
      if (!state.round) return;
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      const players = getActivePlayers();
      if (state.round.encodingTurnOffset > 0) {
        state.round.encodingTurnOffset -= 1;
      } else if (state.round.encodingCircle === 2) {
        state.round.encodingCircle = 1;
        state.round.encodingTurnOffset = Math.max(0, players.length - 1);
      }
      state.navDirection = 'back';
      persistSession();
      render();
      break;
    }

    case 'request-jump-voting': {
      if (!state.round) return;
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      const players = getActivePlayers();
      const isFinalTurn =
        state.round.encodingCircle === 2 && state.round.encodingTurnOffset >= players.length - 1;
      if (isFinalTurn) {
        navigateTo('VOTING', 'forward');
      } else {
        timerController.freezeForOverlay();
        state.confirmJumpOpen = true;
        render();
      }
      break;
    }

    case 'cancel-jump-voting':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.confirmJumpOpen = false;
      render();
      break;

    case 'confirm-jump-voting':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.confirmJumpOpen = false;
      navigateTo('VOTING', 'forward');
      break;

    case 'back-to-encoding':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      clearVotingTimeouts();
      navigateTo('ENCODING', 'back');
      break;

    case 'start-123': {
      if (state.votingCounting) return;
      clearVotingTimeouts();
      state.votingCounting = true;
      state.votingCountdownDone = false;

      const syncVotingActions = () => {
        const ctaSlot = document.querySelector('[data-voting-cta-slot]');
        if (ctaSlot) ctaSlot.innerHTML = renderVotingPrimaryCtaHtml();
        const repeatSlot = document.querySelector('[data-countdown-repeat-slot]');
        if (repeatSlot) {
          repeatSlot.innerHTML =
            state.votingCountdownDone && !state.votingCounting
              ? `
                <button type="button" data-action="start-123" class="btn btn-subtle btn-xs anim-reveal-btn">
                  ${icon('rotateCcw', 'icon-svg-sm')}
                  <span>${esc(T().countdownRepeatBtn)}</span>
                </button>
              `
              : '';
        }
      };

      const updateCountdownUI = (txt, mode) => {
        state.votingCountdownLabel = txt;
        const lbl = document.querySelector('[data-countdown-label]');
        const orb = document.querySelector('[data-countdown-orb]');
        if (orb) {
          orb.classList.toggle('is-counting', mode === 'num');
          orb.classList.toggle('is-go', mode === 'go');
        }
        if (lbl) {
          lbl.textContent = txt;
          lbl.classList.remove('pop', 'go', 'is-big-num');
          void lbl.offsetWidth;
          lbl.classList.add('pop');
          if (mode === 'num') lbl.classList.add('is-big-num');
          if (mode === 'go') lbl.classList.add('go');
        }
      };

      syncVotingActions();
      updateCountdownUI('1', 'num');
      feedbackCountdownStep(false, c.soundEnabled, c.vibrationEnabled);

      const t1 = window.setTimeout(() => {
        updateCountdownUI('2', 'num');
        feedbackCountdownStep(false, c.soundEnabled, c.vibrationEnabled);
      }, 820);

      const t2 = window.setTimeout(() => {
        state.votingCounting = false;
        state.votingCountdownDone = true;
        updateCountdownUI(T().countdownGo, 'go');
        syncVotingActions();
        feedbackCountdownStep(true, c.soundEnabled, c.vibrationEnabled);
      }, 1640);

      votingTimeouts = [t1, t2];
      break;
    }

    case 'reveal-spies':
      clearVotingTimeouts();
      feedbackReveal(c.soundEnabled, c.vibrationEnabled);
      navigateTo('ROUND_REVEAL', 'forward');
      break;

    case 'go-to-scoring':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      navigateTo('ROUND_SCORING', 'forward');
      break;

    case 'back-to-reveal-summary':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      navigateTo('ROUND_REVEAL', 'back');
      break;

    case 'preset-spies-2': {
      if (!state.round) return;
      feedbackScoreStep(true, c.soundEnabled, c.vibrationEnabled);
      const spySet = new Set(state.round.spyPlayerIds);
      for (const p of getActivePlayers()) {
        state.round.roundPoints[p.id] = spySet.has(p.id) ? 2 : 0;
      }
      persistSession();
      render();
      break;
    }

    case 'preset-citizens-1': {
      if (!state.round) return;
      feedbackScoreStep(true, c.soundEnabled, c.vibrationEnabled);
      const spySet = new Set(state.round.spyPlayerIds);
      for (const p of getActivePlayers()) {
        state.round.roundPoints[p.id] = spySet.has(p.id) ? 0 : 1;
      }
      persistSession();
      render();
      break;
    }

    case 'preset-reset-scores': {
      if (!state.round) return;
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      for (const p of getActivePlayers()) {
        state.round.roundPoints[p.id] = 0;
      }
      persistSession();
      render();
      break;
    }

    case 'commit-round-scores': {
      if (!state.round) return;
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.seats = state.seats.map((s) => ({
        ...s,
        score: s.score + (state.round.roundPoints[s.id] ?? 0),
      }));
      persistSeats();
      const updatedPlayers = getActivePlayers();
      const hasWinner = updatedPlayers.some((p) => p.score >= c.targetScore);

      if (hasWinner) {
        feedbackVictory(c.soundEnabled, c.vibrationEnabled);
        navigateTo('MATCH_VICTORY', 'forward');
      } else {
        startRound({
          roundNumber: state.round.roundNumber + 1,
          firstPlayerIndex: (state.round.firstPlayerIndex + 1) % updatedPlayers.length,
          currentPlayers: updatedPlayers,
          lastPassword: state.round.password,
        });
      }
      break;
    }

    case 'rematch': {
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.seats = state.seats.map((s) => ({ ...s, score: 0 }));
      persistSeats();
      startRound({
        roundNumber: 1,
        firstPlayerIndex: 0,
        currentPlayers: getActivePlayers(),
        lastPassword: state.round?.password ?? null,
      });
      break;
    }

    // Settings actions
    case 'reset-used-words':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.usedWordKeys = new Set();
      persistUsedWords();
      persistSession();
      showToast(T().deckResetDone);
      render();
      break;

    case 'pwa-install':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      await triggerPWAInstall();
      break;

    case 'pwa-ios-guide':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.settingsOpen = false;
      state.showIOSGuide = true;
      render();
      break;

    case 'close-ios-guide':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.showIOSGuide = false;
      render();
      break;

    case 'reinstall-app':
      if (state.updatingApp) return;
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.updatingApp = true;
      render();
      await reinstallAppKeepingSaves(() => {
        state.bypassUnloadGuard = true;
        timerController.freezeForOverlay();
        persistConfig();
        persistSeats();
        persistHistory();
        persistUsedWords();
        persistSession();
      });
      break;
  }
});

// Delegated toggle switches
document.getElementById('app').addEventListener('change', async (e) => {
  const ruleInput = e.target.closest('[data-rule-toggle]');
  if (ruleInput) {
    const key = ruleInput.dataset.ruleToggle;
    feedbackTap(state.config.soundEnabled, state.config.vibrationEnabled);
    state.config[key] = Boolean(ruleInput.checked);
    persistConfig();
    render();
    return;
  }

  const settingInput = e.target.closest('[data-setting-toggle]');
  if (settingInput) {
    const key = settingInput.dataset.settingToggle;
    const checked = Boolean(settingInput.checked);
    state.config[key] = checked;
    persistConfig();
    feedbackTap(state.config.soundEnabled, state.config.vibrationEnabled);
    if (key === 'keepScreenAwake') {
      await setWakeLockEnabled(checked);
    }
    render();
  }
});

// Accidental Reload Protection + Auto-Flush on pagehide
window.addEventListener('beforeunload', (e) => {
  timerController.freezeForOverlay();
  persistSession();
  if (state.bypassUnloadGuard) return;
  if (state.config.reloadGuard && state.round && GAME_PAGES.has(state.currentPage)) {
    e.preventDefault();
    e.returnValue = '';
  }
});

window.addEventListener('pagehide', () => {
  timerController.freezeForOverlay();
  persistSession();
});

async function bootstrap() {
  applyThemeAndLang();
  initPWA();
  initWakeLock(state.config.keepScreenAwake);

  subscribePWA((pwa) => {
    state.pwa = pwa;
    render();
  });

  subscribeWakeLock((wl) => {
    state.wakeLock = wl;
    if (state.settingsOpen) render();
  });

  render();

  state.packs = await loadStaticWordPacks();
  state.packsLoading = false;
  syncSelectedPacks();
  render();
}

bootstrap();
