import { CHARACTERS, UNUSED_NOTEBOOK_ID } from './characters.js';
import {
  buildAllSeats,
  generateRoundState,
  getWordKeys,
  pluralizePoints,
} from './gameLogic.js';
import { icon } from './icons.js';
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
  APP_ID,
  readStorageJson,
  removeStorageKey,
  STORAGE_KEYS,
  writeStorageJson,
} from './storage.js';
import { TimerController } from './timer.js';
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
  soundEnabled: true,
  vibrationEnabled: true,
  theme: 'light',
};

const DEFAULT_CHARACTER_NAMES = new Set(CHARACTERS.map((c) => c.name.toLowerCase()));
const HOLD_DURATION_MS = 700;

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
  return saved;
}

const initialSession = loadInitialSession();

const state = {
  packs: [],
  packsLoading: true,
  packFeedback: null,
  expandedPackId: null,

  config: (() => {
    const saved = readStorageJson(STORAGE_KEYS.CONFIG, 'linq-config-v1');
    return saved && typeof saved === 'object' ? { ...DEFAULT_CONFIG, ...saved } : { ...DEFAULT_CONFIG };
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

  currentPage: initialSession?.round ? initialSession.currentPage || 'PASS_REVEAL' : 'PLAYERS_SETUP',
  resumePage: initialSession?.round ? initialSession.resumePage || 'PASS_REVEAL' : 'PLAYERS_SETUP',
  round: initialSession?.round ?? null,
  usedWordKeys: new Set(initialSession?.usedWordKeys ?? []),

  activeSlotIdx: 0,
  revealed: false,
  confirmEndOpen: false,
  confirmJumpOpen: false,
  showIOSGuide: false,
  updatingApp: false,
  victoryAwardedRound: null,

  votingCountdownLabel: null,
  votingCounting: false,
  pwa: getPWAState(),
};

const timerController = new TimerController();
let votingTimeouts = [];
let holdRafId = null;
let holdStartMs = null;

function clearVotingTimeouts() {
  for (const id of votingTimeouts) {
    window.clearTimeout(id);
  }
  votingTimeouts = [];
  state.votingCounting = false;
  state.votingCountdownLabel = null;
}

function stopHoldAnimation() {
  if (holdRafId !== null) {
    cancelAnimationFrame(holdRafId);
    holdRafId = null;
  }
  holdStartMs = null;
  const fillEl = document.querySelector('[data-hold-fill]');
  if (fillEl) fillEl.style.width = '0%';
  const labelEl = document.querySelector('[data-hold-text]');
  if (labelEl) labelEl.textContent = 'Удерживайте, чтобы показать роль';
}

function getActivePlayers() {
  const count = Math.min(8, Math.max(3, state.config.playerCount));
  return state.seats.slice(0, count);
}

function applyTheme() {
  const isDark = state.config.theme === 'dark';
  document.documentElement.classList.toggle('dark', isDark);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', isDark ? '#0F1218' : '#F2EFE9');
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
  state.playerHistory = next.slice(0, 20);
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

function startRound({ roundNumber, firstPlayerIndex, currentPlayers, currentUsedWordKeys, lastPassword }) {
  const { round, poolReset } = generateRoundState({
    roundNumber,
    firstPlayerIndex,
    players: currentPlayers,
    packs: state.packs,
    config: state.config,
    usedWordKeys: currentUsedWordKeys,
    lastPassword,
  });

  const updatedUsed = poolReset ? new Set() : new Set(currentUsedWordKeys);
  for (const key of getWordKeys(round.password)) {
    updatedUsed.add(key);
  }

  state.usedWordKeys = updatedUsed;
  state.round = round;
  state.revealed = false;
  state.confirmJumpOpen = false;
  state.victoryAwardedRound = null;
  clearVotingTimeouts();
  state.currentPage = 'PASS_REVEAL';
  state.resumePage = 'PASS_REVEAL';
  persistSession();
  render();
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
  return `
    <div>
      <div class="${primaryClass}">${esc(word.ru)}</div>
      <div class="${subClass}">${esc(word.en)}</div>
    </div>
  `;
}

function renderPWAButton(compact = false) {
  const { isInstallable, isInstalled, isIOS } = state.pwa;
  if (isInstalled) return '';
  if (isInstallable) {
    return `
      <button type="button" data-action="pwa-install" class="btn btn-blue ${compact ? 'btn-sm' : 'btn-lg'}">
        ${icon('download')}
        Установить офлайн
      </button>
    `;
  }
  if (isIOS) {
    return `
      <button type="button" data-action="pwa-ios-guide" class="btn btn-secondary ${compact ? 'btn-sm' : 'btn-lg'}">
        ${icon('download')}
        Установить на iPhone
      </button>
    `;
  }
  return '';
}

function renderTopBar() {
  const inActiveGame = state.round !== null;
  const isDark = state.config.theme === 'dark';
  const c = state.config;

  return `
    <header class="topbar">
      <div class="topbar-inner">
        <button type="button" data-action="brand-home" class="brand-btn">LINQ</button>

        <nav class="topbar-nav">
          ${
            !inActiveGame
              ? `
                <button type="button" data-nav="PLAYERS_SETUP" aria-label="1. Игроки" title="1. Игроки" class="icon-btn ${state.currentPage === 'PLAYERS_SETUP' ? 'active' : ''}">
                  ${icon('users')}
                </button>
                <button type="button" data-nav="PACKS_AND_RULES" aria-label="2. Паки и правила" title="2. Паки и правила" class="icon-btn ${state.currentPage === 'PACKS_AND_RULES' ? 'active' : ''}">
                  ${icon('layers')}
                </button>
              `
              : ''
          }
        </nav>

        <div class="topbar-actions">
          <button type="button" data-action="toggle-theme" aria-label="${isDark ? 'Включить светлую тему' : 'Включить тёмную тему'}" title="${isDark ? 'Светлая тема' : 'Тёмная тема'}" class="icon-btn">
            ${icon(isDark ? 'sun' : 'moon')}
          </button>

          <button type="button" data-action="toggle-sound" aria-label="${c.soundEnabled ? 'Выключить звук' : 'Включить звук'}" title="${c.soundEnabled ? 'Звук включён' : 'Звук выключен'}" class="icon-btn ${c.soundEnabled ? '' : 'muted'}">
            ${icon(c.soundEnabled ? 'volume2' : 'volumeX')}
          </button>

          <button type="button" data-action="toggle-vibration" aria-label="${c.vibrationEnabled ? 'Выключить вибрацию' : 'Включить вибрацию'}" title="${c.vibrationEnabled ? 'Вибрация включена' : 'Вибрация выключена'}" class="icon-btn ${c.vibrationEnabled ? '' : 'muted'}">
            ${icon('smartphone')}
          </button>

          <button type="button" data-action="toggle-rules" aria-label="Правила игры" title="Правила игры" class="icon-btn ${state.currentPage === 'RULES' ? 'active' : ''}">
            ${icon('bookOpen')}
          </button>

          ${
            inActiveGame && state.currentPage === 'RULES'
              ? `<button type="button" data-action="resume-game" class="btn btn-primary btn-sm" style="margin-left:0.15rem;">К игре</button>`
              : ''
          }

          ${
            inActiveGame && state.currentPage !== 'RULES'
              ? `<button type="button" data-action="open-end-match" aria-label="Завершить партию" title="Завершить партию" class="icon-btn danger">${icon('x')}</button>`
              : ''
          }
        </div>
      </div>
    </header>
  `;
}

function renderPlayersSetupPage() {
  const players = getActivePlayers();
  if (state.activeSlotIdx >= players.length) {
    state.activeSlotIdx = Math.max(0, players.length - 1);
  }
  const safeIdx = Math.min(state.activeSlotIdx, Math.max(0, players.length - 1));
  const { dupIds, effective } = computeDuplicateSet(players);
  const hasDuplicates = dupIds.size > 0;
  const currentNamesLower = new Set(effective);

  return `
    <div class="page page-xl">
      <div class="page-header">
        <div>
          <div class="eyebrow">Шаг 1 из 2</div>
          <h1 class="page-title">Состав игроков</h1>
          <p class="page-subtitle">Имена сохраняются автоматически. Нажмите на сохранённое имя ниже, чтобы быстро подставить его в выбранный слот.</p>
        </div>
        <div class="header-actions">
          ${renderPWAButton(true)}
          <button type="button" data-action="go-packs" ${hasDuplicates ? 'disabled' : ''} class="btn btn-primary btn-lg desktop-only">
            Далее: паки и правила
            ${icon('chevronRight')}
          </button>
        </div>
      </div>

      <div class="split-grid">
        <section class="card">
          <div class="card-header-row">
            <div>
              <h2 class="section-title">Количество участников</h2>
              <p class="section-sub">От 3 до 8 игроков за столом</p>
            </div>
            <button type="button" data-action="reset-names" aria-label="Сбросить имена на имена персонажей" title="Сбросить имена" class="icon-btn" style="background:var(--surface-subtle);">
              ${icon('rotateCcw')}
            </button>
          </div>

          <div class="seg-grid-6">
            ${[3, 4, 5, 6, 7, 8]
              .map(
                (count) => `
              <button type="button" data-player-count="${count}" class="seg-btn font-mono ${state.config.playerCount === count ? 'active-red' : ''}">
                ${count}
              </button>`
              )
              .join('')}
          </div>

          ${
            state.config.playerCount === 3
              ? `<div class="banner banner-amber" style="margin-top:1rem;">Для 3 игроков в партии участвует 4-й неиспользуемый блокнот на столе (Пегги) — один из шпионов может оказаться в нём.</div>`
              : ''
          }

          <div data-dup-banner class="banner banner-red ${hasDuplicates ? '' : 'hidden'}" style="margin-top:1rem;display:flex;align-items:flex-start;gap:0.6rem;color:var(--accent-red-text);">
            ${icon('alertTriangle')}
            <span>У двух или более игроков совпадают имена. Сделайте все имена уникальными, чтобы избежать путаницы при передаче телефона и подсказках.</span>
          </div>

          <div class="slots-list">
            ${players
              .map((player, idx) => {
                const char = CHARACTERS[idx] ?? CHARACTERS[0];
                const isActive = idx === safeIdx;
                const isDup = dupIds.has(player.id);
                return `
                <div data-slot-row="${idx}" data-player-id="${esc(player.id)}" class="slot-row ${isDup ? 'duplicate-slot' : isActive ? 'active-slot' : ''}">
                  <span class="slot-badge" style="background-color:${char.accentColor};">${idx + 1}</span>
                  <div class="slot-input-wrap">
                    <label for="player-name-${esc(player.id)}" class="sr-only">Имя игрока ${idx + 1}</label>
                    <input
                      id="player-name-${esc(player.id)}"
                      data-player-input="${esc(player.id)}"
                      data-slot-idx="${idx}"
                      type="text"
                      maxlength="24"
                      value="${esc(player.name)}"
                      placeholder="${esc(char.name)}"
                      class="slot-input"
                    />
                    <div data-dup-hint="${esc(player.id)}" class="dup-hint ${isDup ? '' : 'hidden'}">Дублирующееся имя</div>
                  </div>
                  <span class="slot-char-label">${esc(char.name)}</span>
                  <button
                    type="button"
                    data-clear-player="${esc(player.id)}"
                    data-slot-idx="${idx}"
                    aria-label="Очистить имя игрока ${idx + 1}"
                    title="Очистить поле"
                    class="icon-btn ${player.name.trim() === '' ? 'hidden' : ''}"
                    style="border:none;background:transparent;color:var(--text-muted);"
                  >
                    ${icon('x')}
                  </button>
                </div>
              `;
              })
              .join('')}
          </div>
        </section>

        <section class="card">
          <div class="card-header-row">
            <div>
              <h2 class="section-title">Ранее играли</h2>
              <p data-history-sub class="section-sub">Нажмите, чтобы подставить в слот №${safeIdx + 1}</p>
            </div>
            <span style="color:var(--text-secondary);">${icon('userPlus')}</span>
          </div>

          ${
            state.playerHistory.length === 0
              ? `<div class="subcard" style="margin-top:1rem;font-size:0.75rem;line-height:1.55;color:var(--text-secondary);">После запуска первой партии все введённые имена сохранятся здесь для быстрого выбора в следующих играх.</div>`
              : `<div class="history-grid">
                  ${state.playerHistory
                    .map((savedName) => {
                      const lower = savedName.trim().toLowerCase();
                      const alreadyInRoster = currentNamesLower.has(lower);
                      const isInOtherSeat = players.some(
                        (_, idx) => idx !== safeIdx && effective[idx] === lower
                      );
                      return `
                      <div class="history-item">
                        <button type="button" data-pick-history="${esc(savedName)}" ${isInOtherSeat ? 'disabled' : ''} class="history-pick-btn">
                          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(savedName)}</span>
                          <span style="font-size:0.75rem;font-weight:400;color:var(--text-secondary);flex-shrink:0;">${alreadyInRoster ? 'В составе' : 'Добавить'}</span>
                        </button>
                        <button type="button" data-remove-history="${esc(savedName)}" aria-label="Удалить ${esc(savedName)} из истории" title="Удалить из истории" class="icon-btn danger" style="border:none;background:transparent;color:var(--text-muted);">
                          ${icon('trash2')}
                        </button>
                      </div>`;
                    })
                    .join('')}
                </div>`
          }
        </section>
      </div>

      <div class="mobile-sticky-bar mobile-only">
        <button type="button" data-action="go-packs" data-mobile-next ${hasDuplicates ? 'disabled' : ''} class="btn btn-primary btn-lg btn-block">
          <span data-mobile-next-label>${hasDuplicates ? 'Исправьте дубликаты имён' : 'Далее: паки и правила'}</span>
          ${icon('chevronRight')}
        </button>
      </div>
    </div>
  `;
}

function renderPacksAndRulesPage() {
  const playerCount = getActivePlayers().length;
  const selectedPacks = state.packs.filter((p) => state.config.selectedPackIds.includes(p.id));
  const totalWords = selectedPacks.reduce((sum, p) => sum + p.words.length, 0);
  const hintsApplicable = playerCount >= 7;
  const c = state.config;

  return `
    <div class="page page-2xl">
      <div class="page-header">
        <div>
          <div class="eyebrow">Шаг 2 из 2 · ${playerCount} игроков</div>
          <h1 class="page-title">Выбор паков и правила</h1>
          <p class="page-subtitle">
            Паки из <code class="code-chip">word-packs/</code> подключаются с описанием и словами (RU + EN) и работают полностью офлайн.
          </p>
        </div>
        <div class="header-actions desktop-only-flex" style="display:none;">
          <button type="button" data-action="back-to-players" class="btn btn-secondary btn-lg">
            ${icon('chevronLeft')}
            Игроки
          </button>
          <button type="button" data-action="start-game" ${selectedPacks.length === 0 ? 'disabled' : ''} class="btn btn-primary btn-lg">
            Начать игру
            ${icon('chevronRight')}
          </button>
        </div>
      </div>

      <div class="split-grid">
        <section class="card">
          <div class="card-header-row">
            <div>
              <h2 class="section-title">Паки слов (${state.packs.length})</h2>
              <div class="section-sub tabular-nums" style="display:flex;flex-wrap:wrap;gap:0.4rem 0.75rem;align-items:center;">
                <span>Выбрано: ${selectedPacks.length} · Слов в пуле: ${totalWords}</span>
                ${
                  state.packs.length > 1
                    ? `<span style="display:inline-flex;align-items:center;gap:0.45rem;">
                        <button type="button" data-action="select-all-packs" class="link-btn">Выбрать все</button>
                        <span style="opacity:0.3;">·</span>
                        <button type="button" data-action="select-base-pack" class="link-btn muted">Только базовый</button>
                      </span>`
                    : ''
                }
              </div>
            </div>

            <div style="display:flex;align-items:center;gap:0.35rem;flex-shrink:0;">
              <button type="button" data-action="refresh-packs" ${state.packsLoading ? 'disabled' : ''} aria-label="Обновить паки" title="Обновить паки" class="icon-btn" style="min-width:44px;min-height:44px;background:var(--surface-subtle);">
                ${icon('refreshCw')}
              </button>
              <button type="button" data-action="trigger-upload-pack" aria-label="Загрузить .json пак" title="Загрузить .json пак" class="icon-btn active" style="min-width:44px;min-height:44px;">
                ${icon('upload')}
              </button>
              <button type="button" data-action="download-template" aria-label="Скачать шаблон .json" title="Скачать шаблон .json" class="icon-btn" style="min-width:44px;min-height:44px;background:var(--surface-subtle);">
                ${icon('download')}
              </button>
              <input id="pack-file-input" type="file" accept=".json,application/json" class="hidden" />
            </div>
          </div>

          ${
            state.packFeedback
              ? `<div class="banner ${state.packFeedback.ok ? 'banner-green' : 'banner-red'}" style="margin-top:1rem;font-size:0.75rem;">${esc(state.packFeedback.text)}</div>`
              : ''
          }

          <div class="packs-scroll">
            ${state.packs
              .map((pack) => {
                const selected = c.selectedPackIds.includes(pack.id);
                const isExpanded = state.expandedPackId === pack.id;
                return `
                <article class="pack-card ${selected ? 'selected' : ''}">
                  <div class="pack-row">
                    <button type="button" data-toggle-pack="${esc(pack.id)}" class="pack-select-btn">
                      <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
                        <span class="pack-checkbox ${selected ? 'checked' : ''}">${icon('check')}</span>
                        <span class="font-display" style="font-size:1.125rem;font-weight:600;">${esc(pack.title)}</span>
                        ${pack.isCustom ? `<span class="pill-badge pill-neutral">Свой</span>` : ''}
                      </div>
                      <p style="margin:0.35rem 0 0;font-size:0.75rem;line-height:1.5;color:var(--text-secondary);">${esc(pack.description)}</p>
                      <div class="tabular-nums" style="margin-top:0.5rem;font-size:0.75rem;color:var(--text-muted);">
                        ${pack.words.length} слов · ${esc(pack.difficulty)} · ${esc(pack.fileName)}
                      </div>
                    </button>

                    <div style="display:flex;align-items:center;gap:0.35rem;flex-shrink:0;">
                      ${
                        pack.isCustom
                          ? `<button type="button" data-delete-pack="${esc(pack.id)}" aria-label="Удалить пользовательский пак ${esc(pack.title)}" title="Удалить пользовательский пак" class="icon-btn danger" style="min-width:44px;min-height:44px;">${icon('trash2')}</button>`
                          : ''
                      }
                      <button type="button" data-expand-pack="${esc(pack.id)}" aria-label="${isExpanded ? 'Свернуть слова' : 'Показать слова'}" title="${isExpanded ? 'Свернуть слова' : 'Просмотр слов'}" class="icon-btn" style="min-width:44px;min-height:44px;">
                        ${icon(isExpanded ? 'chevronUp' : 'chevronDown')}
                      </button>
                    </div>
                  </div>

                  ${
                    isExpanded
                      ? `<div class="pack-words-grid">
                          ${pack.words
                            .map(
                              (w) => `
                            <div class="word-chip">
                              <div style="font-size:0.75rem;font-weight:600;">${esc(w.ru)}</div>
                              <div style="font-size:0.6875rem;color:var(--text-secondary);">${esc(w.en)}</div>
                            </div>`
                            )
                            .join('')}
                        </div>`
                      : ''
                  }
                </article>
              `;
              })
              .join('')}
          </div>
        </section>

        <section class="card" style="display:flex;flex-direction:column;gap:1rem;">
          <div style="border-bottom:1px solid var(--border-subtle);padding-bottom:0.85rem;">
            <div style="font-size:0.6875rem;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--accent-red);">Подстройка правил</div>
            <h2 class="section-title" style="font-size:1.5rem;margin-top:0.15rem;">Режимы, таймер и очки</h2>
            <p class="section-sub">Настройте правила под свою компанию перед стартом партии.</p>
          </div>

          <label class="subcard rule-toggle-row">
            <div>
              <div style="font-size:0.875rem;font-weight:600;">Режим «Лидеры миссии»</div>
              <div style="margin-top:0.2rem;font-size:0.75rem;line-height:1.5;color:var(--text-secondary);">Первый игрок зачитывает роль и задаёт тему-ограничение для слов всего раунда.</div>
            </div>
            <input type="checkbox" data-rule-toggle="enableMissionLeaders" ${c.enableMissionLeaders ? 'checked' : ''} class="rule-checkbox" />
          </label>

          <div class="banner ${hintsApplicable ? 'banner-blue' : 'banner-amber'}" style="padding:0.9rem;">
            <label class="rule-toggle-row">
              <div>
                <div style="display:flex;flex-wrap:wrap;align-items:center;gap:0.45rem;">
                  <span style="font-size:0.875rem;font-weight:600;color:var(--text-primary);">Подсказки мирным гражданам</span>
                  <span class="pill-badge ${hintsApplicable ? 'pill-blue-soft' : 'pill-amber'}">
                    ${hintsApplicable ? `Активно · ${playerCount} игроков` : `Только при 7–8 игроках (сейчас ${playerCount})`}
                  </span>
                </div>
                <div style="margin-top:0.3rem;font-size:0.75rem;line-height:1.5;color:var(--text-secondary);">
                  Применяются <strong style="color:var(--text-primary);">только при 7–8 игроках</strong>: каждый честный гражданин получает имя гарантированно честного участника.
                  ${
                    !hintsApplicable
                      ? `<span style="display:block;margin-top:0.25rem;color:var(--accent-amber-text);">При ${playerCount} игроках подсказки в этой партии выдаваться не будут.</span>`
                      : ''
                  }
                </div>
              </div>
              <input type="checkbox" data-rule-toggle="enableCitizenHints" ${c.enableCitizenHints ? 'checked' : ''} class="rule-checkbox" />
            </label>

            ${
              c.enableCitizenHints
                ? `<div style="margin-top:0.75rem;padding-top:0.75rem;border-top:1px solid var(--border-subtle);">
                    <div style="font-size:0.75rem;font-weight:500;color:var(--text-secondary);">Режим подсказки (для 7–8 игроков):</div>
                    <div class="seg-grid-2">
                      <button type="button" data-hint-mode="CLASSIC_SINGLE" class="seg-btn ${c.citizenHintMode === 'CLASSIC_SINGLE' ? 'active-blue' : ''}" style="min-height:40px;font-size:0.75rem;">Один общий (классика)</button>
                      <button type="button" data-hint-mode="UNIQUE_EACH" class="seg-btn ${c.citizenHintMode === 'UNIQUE_EACH' ? 'active-blue' : ''}" style="min-height:40px;font-size:0.75rem;">Каждому разный</button>
                    </div>
                    <p style="margin:0.4rem 0 0;font-size:0.6875rem;line-height:1.5;color:var(--text-muted);">
                      ${
                        c.citizenHintMode === 'CLASSIC_SINGLE'
                          ? 'Как в настольной версии: все честные граждане видят одного и того же гарантированно честного игрока.'
                          : 'Каждому гражданину показывается свой честный игрок без повторений.'
                      }
                    </p>
                  </div>`
                : ''
            }
          </div>

          <div>
            <div style="font-size:0.875rem;font-weight:600;">Таймер на ход и раздумье</div>
            <div class="seg-grid-5">
              ${[0, 30, 45, 60, 90]
                .map(
                  (sec) => `
                <button type="button" data-timer-sec="${sec}" class="seg-btn font-mono ${c.timerSeconds === sec ? 'active-blue' : ''}" style="font-size:0.75rem;">
                  ${sec === 0 ? 'Выкл' : `${sec}с`}
                </button>`
                )
                .join('')}
            </div>
          </div>

          <div>
            <div style="font-size:0.875rem;font-weight:600;">Язык слова-пароля</div>
            <div class="seg-grid-3">
              ${[
                { id: 'BOTH', label: 'RU + EN' },
                { id: 'RU_ONLY', label: 'RU' },
                { id: 'EN_ONLY', label: 'EN' },
              ]
                .map(
                  (item) => `
                <button type="button" data-lang-mode="${item.id}" class="seg-btn ${c.languageMode === item.id ? 'active-dark' : ''}" style="font-size:0.75rem;">
                  ${item.label}
                </button>`
                )
                .join('')}
            </div>
          </div>

          <div>
            <div style="font-size:0.875rem;font-weight:600;">Очков до победы</div>
            <div class="seg-grid-3">
              ${[3, 5, 7]
                .map(
                  (pts) => `
                <button type="button" data-target-score="${pts}" class="seg-btn font-mono ${c.targetScore === pts ? 'active-dark' : ''}" style="font-size:0.75rem;">
                  ${pts}
                </button>`
                )
                .join('')}
            </div>
          </div>

          <div class="subcard">
            <div style="font-size:0.75rem;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;">Кто получает очки по итогам голосования</div>
            <ul style="margin:0.6rem 0 0;padding-left:0;list-style:none;display:flex;flex-direction:column;gap:0.45rem;font-size:0.75rem;line-height:1.5;color:var(--text-secondary);">
              <li>
                <strong style="color:var(--accent-blue-text);">+2 очка гражданам:</strong> получает каждый мирный, верно указавший на обоих шпионов (угадавший одного — 0).
              </li>
              <li>
                <strong style="color:var(--accent-red-text);">+2 очка шпионам:</strong> если ни один мирный не назвал обоих шпионов, а ${
                  playerCount === 3
                    ? 'шпионы узнали друг друга (или единственный шпион указал на себя и 4-й блокнот).'
                    : 'оба шпиона указали друг на друга.'
                }
              </li>
              <li>
                <strong style="color:var(--accent-green-text);">+1 очко всем мирным:</strong> если мирные не нашли пару и шпионы ошиблись, не узнав друг друга (сбой связи).
              </li>
            </ul>
            ${
              playerCount === 3
                ? `<div style="margin-top:0.6rem;padding-top:0.5rem;border-top:1px solid var(--border-subtle);font-size:0.6875rem;line-height:1.5;color:var(--accent-amber-text);">
                    Для 3 игроков на столе участвует 4-й блокнот (Пегги) — один из шпионов может оказаться в нём.
                  </div>`
                : ''
            }
          </div>
        </section>
      </div>

      <div class="mobile-sticky-bar mobile-only">
        <button type="button" data-action="back-to-players" aria-label="Назад к выбору игроков" class="btn btn-secondary" style="min-width:48px;min-height:48px;padding:0;">
          ${icon('chevronLeft')}
        </button>
        <button type="button" data-action="start-game" ${selectedPacks.length === 0 ? 'disabled' : ''} class="btn btn-primary btn-lg" style="flex:1;">
          Начать игру
          ${icon('chevronRight')}
        </button>
      </div>
    </div>
  `;
}

function renderPassRevealPage() {
  const players = getActivePlayers();
  const round = state.round;
  const ordered = players.map((_, off) => players[(round.firstPlayerIndex + off) % players.length]);
  const currentPlayer = ordered[round.revealIndex] ?? ordered[0];
  const isLast = round.revealIndex >= ordered.length - 1;
  const isSpy = round.spyPlayerIds.includes(currentPlayer.id);
  const hintTarget = round.citizenHints[currentPlayer.id];
  const isSelfAnchor =
    Boolean(round.citizenHintAnchorId) && round.citizenHintAnchorId === currentPlayer.id;

  return `
    <div class="page page-sm">
      <div class="card-header-row eyebrow tabular-nums">
        <span>Раунд ${round.roundNumber} · Раздача ролей</span>
        <span>Игрок ${round.revealIndex + 1} из ${ordered.length}</span>
      </div>

      <div class="reveal-progress" style="grid-template-columns:repeat(${ordered.length}, minmax(0, 1fr));">
        ${ordered
          .map(
            (_, idx) =>
              `<div class="reveal-step ${idx < round.revealIndex ? 'done' : idx === round.revealIndex ? 'current' : ''}"></div>`
          )
          .join('')}
      </div>

      ${
        !state.revealed && round.missionConstraint && round.revealIndex === 0
          ? `<div class="banner banner-amber" style="margin-top:1.25rem;">
              <div style="display:flex;align-items:center;gap:0.45rem;font-size:0.75rem;font-weight:700;">
                ${icon('shieldAlert')}
                Лидер миссии: ${esc(round.missionConstraint.leaderName)} · Персонаж «${esc(round.missionConstraint.leaderCharacterName)}»
              </div>
              <p style="margin:0.4rem 0 0;font-size:0.75rem;font-style:italic;">«${esc(round.missionConstraint.leaderBio)}»</p>
              <div style="margin-top:0.65rem;padding-top:0.65rem;border-top:1px solid var(--accent-amber-border);">
                <div style="font-size:0.75rem;font-weight:700;">Ограничение: ${esc(round.missionConstraint.title)}</div>
                <p style="margin:0.2rem 0 0;font-size:0.875rem;color:var(--text-primary);">${esc(round.missionConstraint.constraint)}</p>
                <p style="margin:0.25rem 0 0;font-size:0.75rem;">Примеры: ${esc(round.missionConstraint.examples)}</p>
              </div>
            </div>`
          : ''
      }

      ${
        !state.revealed
          ? `<section class="card" style="margin-top:1.25rem;text-align:center;padding:1.75rem;">
              <div style="margin:0 auto;width:3.5rem;height:3.5rem;border-radius:1rem;background:var(--surface-hover);display:flex;align-items:center;justify-content:center;">
                ${icon('eyeOff', 'icon-svg-lg')}
              </div>
              <p style="margin:1.25rem 0 0;font-size:0.875rem;font-weight:500;color:var(--text-secondary);">Передайте телефон игроку</p>
              <h1 class="font-display" style="margin-top:0.25rem;font-size:2.35rem;font-weight:700;">${esc(currentPlayer.name)}</h1>
              ${
                round.revealIndex === 0
                  ? `<p style="margin:0.35rem 0 0;font-size:0.75rem;font-weight:600;color:var(--accent-amber-strong);">Ходит первым в этом раунде</p>`
                  : ''
              }
              <p style="margin:1rem auto 0;max-width:22rem;font-size:0.75rem;line-height:1.6;color:var(--text-secondary);">
                Убедитесь, что никто другой не смотрит на экран. Зажмите кнопку ниже и удерживайте её, чтобы открыть роль и пароль.
              </p>

              <button type="button" data-hold-reveal class="hold-btn" aria-label="Удерживайте кнопку для показа роли">
                <span data-hold-fill class="hold-btn-fill" style="width:0%;"></span>
                <span class="hold-btn-label">
                  ${icon('eye')}
                  <span data-hold-text>Удерживайте, чтобы показать роль</span>
                </span>
              </button>
            </section>`
          : `<section class="card card-paper" style="margin-top:1.25rem;padding:1.75rem;">
              <div class="card-header-row tabular-nums" style="font-size:0.75rem;font-weight:600;color:#525866;">
                <span>${esc(currentPlayer.name)}</span>
                <span>Блокнот: ${esc(currentPlayer.characterName)}</span>
              </div>

              ${
                isSpy
                  ? `<div style="margin-top:1.25rem;">
                      <span class="pill-badge pill-red" style="text-transform:uppercase;letter-spacing:0.05em;padding:0.25rem 0.7rem;">Вы — Шпион</span>
                      <div style="margin-top:1.25rem;border-radius:0.75rem;border:1px solid rgba(20,23,31,0.14);background:#f7f5f0;padding:1.25rem;text-align:center;">
                        <div style="font-size:0.75rem;font-weight:500;color:#525866;">Ваш секретный пароль (${esc(round.packTitle)})</div>
                        <div style="margin-top:0.5rem;">${renderWordDisplay(round.password, 'lg')}</div>
                      </div>
                      <ul style="margin:1.25rem 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:0.45rem;font-size:0.75rem;line-height:1.5;color:#374151;">
                        <li>• Найдите второго шпиона по словам на бумаге.</li>
                        <li>• Пишите ассоциации к паролю, но не выдавайте себя гражданам.</li>
                        <li>• Запрещено писать сам пароль или однокоренные слова.</li>
                      </ul>
                    </div>`
                  : `<div style="margin-top:1.25rem;">
                      <span class="pill-badge pill-blue" style="text-transform:uppercase;letter-spacing:0.05em;padding:0.25rem 0.7rem;">Честный гражданин</span>
                      <div style="margin-top:1.25rem;border-radius:0.75rem;border:1px solid rgba(20,23,31,0.14);background:#f7f5f0;padding:1.25rem;">
                        <div style="font-size:1rem;font-weight:700;color:#14171f;">В этом раунде вы не шпион</div>
                        <p style="margin:0.4rem 0 0;font-size:0.875rem;line-height:1.55;color:#374151;">
                          Вычислите обоих шпионов по связи между их словами. Пишите любые слова или путайте шпионов чужими ассоциациями.
                        </p>
                      </div>
                      ${
                        hintTarget
                          ? `<div style="margin-top:1rem;border-radius:0.75rem;border:1px solid rgba(37,99,235,0.3);background:#eff6ff;padding:1rem;">
                              <div style="display:flex;align-items:center;gap:0.45rem;font-size:0.75rem;font-weight:700;color:#1d4ed8;">
                                ${icon('shieldCheck')}
                                Подсказка (7–8 игроков)
                              </div>
                              <p style="margin:0.35rem 0 0;font-size:0.875rem;font-weight:600;color:#1e3a8a;">
                                ${
                                  isSelfAnchor
                                    ? 'Общая подсказка этого раунда указывает на вас — все остальные граждане знают, что вы честный.'
                                    : `${esc(hintTarget)} — точно честный гражданин в этом раунде.`
                                }
                              </p>
                              <p style="margin:0.25rem 0 0;font-size:0.75rem;color:rgba(30,64,175,0.85);">Запрещено делиться этой подсказкой с другими игроками.</p>
                            </div>`
                          : ''
                      }
                    </div>`
              }

              ${
                round.missionConstraint
                  ? `<div style="margin-top:1.25rem;border-radius:0.75rem;border:1px solid rgba(217,119,6,0.3);background:#fef3c7;padding:0.85rem;font-size:0.75rem;color:#78350f;">
                      <div><strong>Ограничение лидера (${esc(round.missionConstraint.title)}):</strong> ${esc(round.missionConstraint.constraint)}</div>
                      <div style="margin-top:0.25rem;color:#92400e;"><strong>Примеры:</strong> ${esc(round.missionConstraint.examples)}</div>
                    </div>`
                  : ''
              }

              <button type="button" data-action="hide-and-pass" class="btn btn-black btn-xl btn-block" style="margin-top:1.5rem;">
                ${isLast ? 'Скрыть и начать запись слов' : 'Скрыть и передать дальше'}
                ${icon('chevronRight')}
              </button>
            </section>`
      }
    </div>
  `;
}

function renderEncodingStagePage() {
  const players = getActivePlayers();
  const round = state.round;
  const ordered = players.map((_, off) => players[(round.firstPlayerIndex + off) % players.length]);
  const activePlayer = ordered[round.encodingTurnOffset] ?? ordered[0];
  const isFinalTurn = round.encodingCircle === 2 && round.encodingTurnOffset >= ordered.length - 1;
  const canStepBack = round.encodingCircle === 2 || round.encodingTurnOffset > 0;
  const totalTurns = ordered.length * 2;
  const currentTurn = (round.encodingCircle - 1) * ordered.length + round.encodingTurnOffset + 1;
  const remainingTurns = Math.max(0, totalTurns - currentTurn + 1);

  return `
    <div class="page page-lg">
      <div class="card-header-row eyebrow tabular-nums" style="flex-wrap:wrap;">
        <span>Раунд ${round.roundNumber} · Пак «${esc(round.packTitle)}»</span>
        <span style="font-weight:700;color:var(--text-primary);">Круг ${round.encodingCircle} из 2</span>
      </div>

      <h1 class="page-title" style="margin-top:0.25rem;">Фаза кодирования</h1>
      <p class="page-subtitle">Игроки по очереди пишут по 1 слову на бумажке и произносят его вслух.</p>

      ${
        round.missionConstraint
          ? `<div class="banner banner-amber" style="margin-top:1rem;">
              <div style="display:flex;align-items:center;gap:0.45rem;font-size:0.75rem;font-weight:700;">
                ${icon('shieldAlert')}
                Тема лидера миссии (${esc(round.missionConstraint.leaderCharacterName)}): ${esc(round.missionConstraint.title)}
              </div>
              <p style="margin:0.35rem 0 0;font-size:0.875rem;color:var(--text-primary);">${esc(round.missionConstraint.constraint)}</p>
              <p style="margin:0.25rem 0 0;font-size:0.75rem;">Примеры: ${esc(round.missionConstraint.examples)}</p>
            </div>`
          : ''
      }

      <div class="split-grid split-grid-even" style="margin-top:1.25rem;">
        <div style="display:flex;flex-direction:column;gap:1rem;">
          <section class="card card-accent">
            <div class="card-header-row eyebrow tabular-nums">
              <span>Ход ${round.encodingTurnOffset + 1} из ${ordered.length}</span>
              <span>${round.encodingCircle === 1 ? 'Первое слово' : 'Второе слово'}</span>
            </div>

            <div style="margin-top:0.85rem;display:flex;align-items:center;gap:0.85rem;">
              <div style="width:3rem;height:3rem;border-radius:0.75rem;background:var(--accent-red);color:#fff;display:flex;align-items:center;justify-content:center;flex-shrink:0;">
                ${icon('penLine', 'icon-svg-lg')}
              </div>
              <div>
                <div class="eyebrow">Сейчас пишет на бумаге</div>
                <div class="font-display" style="font-size:1.85rem;font-weight:700;line-height:1.15;">${esc(activePlayer.name)}</div>
              </div>
            </div>

            <div class="subcard" style="margin-top:1rem;font-size:0.75rem;line-height:1.55;color:var(--text-secondary);">
              Запишите 1 слово на своём листке и зачитайте его вслух. Шпионам нельзя писать пароль и однокоренные слова.
            </div>

            <div class="desktop-only-flex" style="display:none;gap:0.65rem;margin-top:1.25rem;">
              ${
                canStepBack
                  ? `<button type="button" data-action="prev-encoding-turn" class="btn btn-secondary btn-lg" aria-label="Отменить последний переход" title="Шаг назад">${icon('undo2')} Назад</button>`
                  : ''
              }
              <button type="button" data-action="next-encoding-turn" class="btn btn-primary btn-lg" style="flex:1;">
                ${
                  isFinalTurn
                    ? 'Завершить запись и перейти к голосованию'
                    : round.encodingTurnOffset >= ordered.length - 1
                      ? 'Слово записано — начать 2-й круг'
                      : 'Слово записано — следующий игрок'
                }
                ${icon('chevronRight')}
              </button>
            </div>
          </section>

          <div id="timer-slot"></div>
        </div>

        <section class="card">
          <div class="card-header-row" style="align-items:center;">
            <h2 class="section-title" style="font-size:1.125rem;">Очередь (Круг ${round.encodingCircle})</h2>
            <button type="button" data-action="request-jump-voting" class="btn btn-secondary btn-sm" style="background:var(--surface-subtle);">
              ${icon('fastForward')}
              К голосованию
            </button>
          </div>

          <div class="divide-list" style="margin-top:1rem;">
            ${ordered
              .map((player, idx) => {
                const isDone = idx < round.encodingTurnOffset;
                const isCurrent = idx === round.encodingTurnOffset;
                return `
                <div class="queue-row" style="color:${isCurrent ? 'var(--text-primary)' : isDone ? 'var(--text-secondary)' : 'var(--text-muted)'};">
                  <div style="display:flex;align-items:center;gap:0.75rem;min-width:0;">
                    <span class="queue-num ${isDone ? 'done' : isCurrent ? 'current' : ''}">
                      ${isDone ? icon('check') : idx + 1}
                    </span>
                    <div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:0.875rem;font-weight:600;">
                      ${esc(player.name)}
                      ${idx === 0 ? `<span style="margin-left:0.4rem;font-size:0.75rem;font-weight:400;color:var(--text-secondary);">Первый</span>` : ''}
                    </div>
                  </div>
                  <span style="font-size:0.75rem;font-weight:500;flex-shrink:0;">
                    ${isDone ? 'Готово' : isCurrent ? 'Пишет' : 'Ожидает'}
                  </span>
                </div>
              `;
              })
              .join('')}
          </div>
        </section>
      </div>

      <div class="mobile-sticky-bar mobile-only">
        ${
          canStepBack
            ? `<button type="button" data-action="prev-encoding-turn" aria-label="Шаг назад" title="Шаг назад" class="btn btn-secondary" style="min-width:48px;min-height:48px;padding:0;">${icon('undo2')}</button>`
            : ''
        }
        <button type="button" data-action="next-encoding-turn" class="btn btn-primary btn-lg" style="flex:1;">
          ${
            isFinalTurn
              ? 'К голосованию'
              : round.encodingTurnOffset >= ordered.length - 1
                ? 'Начать 2-й круг'
                : 'Следующий игрок'
          }
          ${icon('chevronRight')}
        </button>
      </div>

      ${
        state.confirmJumpOpen
          ? `<div class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="early-voting-title">
              <div class="modal-card">
                <h2 id="early-voting-title" class="section-title" style="font-size:1.45rem;">Перейти к голосованию досрочно?</h2>
                <p style="margin:0.6rem 0 0;font-size:0.875rem;line-height:1.55;color:var(--text-secondary);">
                  Сейчас идёт ${round.encodingCircle}-й круг (ход игрока <strong style="color:var(--text-primary);">${esc(activePlayer.name)}</strong>). Осталось ходов до завершения записи: <strong class="font-mono" style="color:var(--text-primary);">${remainingTurns}</strong>.
                </p>
                <div style="margin-top:1.4rem;display:flex;gap:0.75rem;">
                  <button type="button" data-action="cancel-jump-voting" class="btn btn-muted btn-sm" style="flex:1;min-height:44px;">Остаться</button>
                  <button type="button" data-action="confirm-jump-voting" class="btn btn-primary btn-sm" style="flex:1;min-height:44px;">К голосованию</button>
                </div>
              </div>
            </div>`
          : ''
      }
    </div>
  `;
}

function renderVotingStagePage() {
  const playerCount = getActivePlayers().length;
  const round = state.round;

  return `
    <div class="page page-md">
      <div class="card-header-row eyebrow tabular-nums" style="align-items:center;">
        <span>Раунд ${round.roundNumber} · Голосование</span>
        <button type="button" data-action="back-to-encoding" class="btn btn-secondary btn-xs">
          ${icon('undo2')}
          К записи слов
        </button>
      </div>

      <h1 class="page-title" style="margin-top:0.25rem;">Фаза голосования</h1>

      <div class="banner banner-red" style="margin-top:1rem;padding:1.15rem;">
        <div style="font-weight:700;font-size:0.875rem;">Обсуждение догадок запрещено.</div>
        <ul style="margin:0.55rem 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:0.4rem;font-size:0.8125rem;color:var(--text-secondary);">
          <li>• <strong style="color:var(--accent-red-text);">Шпионы</strong> на счёт «3» указывают на себя и на напарника.</li>
          <li>• <strong style="color:var(--accent-blue-text);">Граждане</strong> указывают на двух игроков, которых считают шпионами.</li>
          ${
            playerCount === 3
              ? `<li>• В партии для 3 игроков можно указывать на <strong style="color:var(--accent-amber-strong);">4-й блокнот на столе (Пегги)</strong>, если считаете, что второй шпион там.</li>`
              : ''
          }
        </ul>
      </div>

      <div style="margin-top:1.25rem;display:flex;flex-direction:column;gap:1rem;">
        <div id="timer-slot"></div>

        <div class="card">
          <div class="eyebrow">Когда все подняли руки — запустите отсчёт</div>
          <div style="margin-top:0.65rem;display:flex;align-items:center;justify-content:space-between;gap:0.75rem;">
            <span data-countdown-label class="font-display" style="font-size:1.5rem;font-weight:700;">
              ${esc(state.votingCountdownLabel ?? 'Готовы указать?')}
            </span>
            <button type="button" data-action="start-123" ${state.votingCounting ? 'disabled' : ''} class="btn btn-muted btn-lg">
              ${icon('volume2')}
              1–2–3
            </button>
          </div>
        </div>
      </div>

      <div class="desktop-only" style="margin-top:1.5rem;width:100%;">
        <button type="button" data-action="reveal-result" class="btn btn-primary btn-xl btn-block">
          ${icon('eye')}
          Показать шпионов и начислить очки
        </button>
      </div>

      <div class="mobile-sticky-bar mobile-only">
        <button type="button" data-action="back-to-encoding" aria-label="Вернуться к записи слов" title="К записи слов" class="btn btn-secondary" style="min-width:48px;min-height:48px;padding:0;">
          ${icon('undo2')}
        </button>
        <button type="button" data-action="reveal-result" class="btn btn-primary btn-lg" style="flex:1;">
          ${icon('eye')}
          Показать шпионов и очки
        </button>
      </div>
    </div>
  `;
}

function renderRoundResultPage() {
  const players = getActivePlayers();
  const round = state.round;
  const targetScore = state.config.targetScore;
  const spySet = new Set(round.spyPlayerIds);
  const hasUnusedSpy = spySet.has(UNUSED_NOTEBOOK_ID);
  const spyNames = round.spyPlayerIds
    .map((id) =>
      id === UNUSED_NOTEBOOK_ID
        ? 'Пегги (4-й блокнот на столе)'
        : players.find((p) => p.id === id)?.name ?? ''
    )
    .join(' и ');

  const livePlayers = players.map((p) => {
    const earned = round.roundPoints[p.id] ?? 0;
    return { ...p, earned, liveTotal: p.score + earned };
  });

  const winners = livePlayers.filter((p) => p.liveTotal >= targetScore);
  const isMatchOver = winners.length > 0;

  if (isMatchOver && state.victoryAwardedRound !== round.roundNumber) {
    state.victoryAwardedRound = round.roundNumber;
    feedbackVictory(state.config.soundEnabled, state.config.vibrationEnabled);
  } else if (!isMatchOver) {
    state.victoryAwardedRound = null;
  }

  return `
    <div class="page page-md">
      <div class="eyebrow tabular-nums">
        Раунд ${round.roundNumber} завершён · Победа от ${targetScore} ${pluralizePoints(targetScore)}
      </div>
      <h1 class="page-title" style="margin-top:0.2rem;">Раскрытие и очки</h1>

      <div class="grid-2" style="margin-top:1rem;">
        <section class="banner banner-red" style="padding:1.25rem;border-radius:1rem;">
          <div style="font-size:0.75rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--accent-red-text);">Шпионы этого раунда</div>
          <div class="font-display" style="margin-top:0.35rem;font-size:1.75rem;font-weight:700;">${esc(spyNames)}</div>
          <p style="margin:0.4rem 0 0;font-size:0.75rem;color:var(--text-secondary);">Все остальные игроки за столом — честные граждане.</p>
        </section>

        <section class="card card-paper" style="box-shadow:none;">
          <div style="font-size:0.75rem;font-weight:600;color:#525866;">Загаданный пароль</div>
          <div style="margin-top:0.4rem;">${renderWordDisplay(round.password, 'md')}</div>
        </section>
      </div>

      <section class="card" style="margin-top:1rem;padding:1rem;">
        <div style="font-size:0.75rem;font-weight:700;">Как начисляются очки за раунд:</div>
        <ul style="margin:0.45rem 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:0.3rem;font-size:0.75rem;line-height:1.5;color:var(--text-secondary);">
          <li><strong style="color:var(--accent-blue-text);">+2 очка гражданам</strong> — кто верно указал на обоих шпионов (угадавший только одного не получает очков).</li>
          <li><strong style="color:var(--accent-red-text);">+2 очка шпионам</strong> — если ни один гражданин не нашёл обоих шпионов, а ${
            hasUnusedSpy
              ? 'единственный шпион за столом указал на себя и на 4-й блокнот.'
              : 'оба шпиона указали друг на друга.'
          }</li>
          <li><strong style="color:var(--accent-green-text);">+1 очко всем гражданам</strong> — если граждане не нашли пару и шпионы не узнали друг друга (сбой коммуникации).</li>
        </ul>
      </section>

      ${
        isMatchOver
          ? `<section class="banner banner-amber" style="margin-top:1rem;padding:1.25rem;border-radius:1rem;">
              <div style="display:flex;align-items:center;gap:0.45rem;font-size:0.75rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;">
                ${icon('trophy')}
                Цель достигнута (${targetScore}+ ${pluralizePoints(targetScore)})
              </div>
              <div class="font-display" style="margin-top:0.3rem;font-size:1.5rem;font-weight:700;color:var(--text-primary);">
                ${
                  winners.length === 1
                    ? `Победитель: ${esc(winners[0].name)}`
                    : `Победители: ${winners.map((w) => esc(w.name)).join(', ')}`
                }
              </div>
            </section>`
          : ''
      }

      <section class="card" style="margin-top:1rem;">
        <div class="card-header-row" style="align-items:center;">
          <h2 class="section-title">Начисление очков</h2>
          <span class="eyebrow">В раунде / Всего</span>
        </div>

        <div class="divide-list" style="margin-top:1rem;">
          ${livePlayers
            .map((player) => {
              const isSpy = spySet.has(player.id);
              const isLeader = player.liveTotal >= targetScore;
              return `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:0.75rem;padding:0.85rem 0;">
                <div style="min-width:0;flex:1;">
                  <div style="display:flex;flex-wrap:wrap;align-items:baseline;gap:0.5rem;">
                    <span style="font-size:0.95rem;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(player.name)}</span>
                    <span style="font-size:0.75rem;font-weight:600;color:${isSpy ? 'var(--accent-red-text)' : 'var(--accent-blue-text)'};">${isSpy ? 'Шпион' : 'Гражданин'}</span>
                    ${isLeader ? `<span style="font-size:0.75rem;font-weight:600;color:var(--accent-amber-strong);">· Победитель</span>` : ''}
                  </div>
                  <div class="font-mono tabular-nums" style="margin-top:0.2rem;font-size:0.75rem;color:var(--text-secondary);">
                    В раунде: +${player.earned} · Всего: ${player.liveTotal} / ${targetScore}
                  </div>
                </div>

                <div style="display:flex;align-items:center;gap:0.5rem;flex-shrink:0;">
                  <button type="button" data-score-player="${esc(player.id)}" data-score-delta="-1" ${player.earned <= 0 ? 'disabled' : ''} aria-label="Уменьшить очки игрока ${esc(player.name)}" class="icon-btn" style="min-width:44px;min-height:44px;border-radius:0.75rem;background:var(--surface-subtle);">
                    ${icon('minus')}
                  </button>
                  <span class="font-mono tabular-nums" style="width:2rem;text-align:center;font-size:1rem;font-weight:700;">+${player.earned}</span>
                  <button type="button" data-score-player="${esc(player.id)}" data-score-delta="1" aria-label="Добавить очко игроку ${esc(player.name)}" class="icon-btn active" style="min-width:44px;min-height:44px;border-radius:0.75rem;">
                    ${icon('plus')}
                  </button>
                </div>
              </div>
            `;
            })
            .join('')}
        </div>
      </section>

      <div class="desktop-only-flex" style="display:none;gap:0.75rem;margin-top:1.5rem;">
        ${
          !isMatchOver
            ? `<button type="button" data-action="commit-next-round" class="btn btn-primary btn-xl" style="flex:1;">Следующий раунд ${icon('chevronRight')}</button>`
            : `<button type="button" data-action="rematch" class="btn btn-primary btn-xl" style="flex:1;">${icon('rotateCcw')} Новая партия с теми же игроками</button>
               <button type="button" data-action="new-setup" class="btn btn-secondary btn-xl">К настройкам</button>`
        }
      </div>

      <div class="mobile-sticky-bar mobile-only">
        ${
          !isMatchOver
            ? `<button type="button" data-action="commit-next-round" class="btn btn-primary btn-lg" style="flex:1;">Следующий раунд ${icon('chevronRight')}</button>`
            : `<button type="button" data-action="rematch" class="btn btn-primary btn-lg" style="flex:1;">${icon('rotateCcw')} Новая партия</button>
               <button type="button" data-action="new-setup" class="btn btn-secondary btn-lg">Состав</button>`
        }
      </div>
    </div>
  `;
}

function renderRulesPage() {
  const inActiveGame = state.round !== null;
  const backLabel = inActiveGame ? 'К игре' : 'Назад';
  const targetScore = state.config.targetScore;

  return `
    <div class="page page-lg">
      <div class="page-header">
        <div>
          <h1 class="page-title">Правила игры LINQ</h1>
          <p class="page-subtitle">Официальные правила для 3–8 игроков со скрытыми ролями и записью слов на бумаге.</p>
        </div>
        <button type="button" data-action="close-rules" class="btn btn-dark">
          ${icon('chevronLeft')}
          ${backLabel}
        </button>
      </div>

      <div style="display:flex;flex-direction:column;gap:1.25rem;">
        <section class="card">
          <h2 class="section-title">01. Суть и случайная раздача ролей</h2>
          <p style="margin:0.5rem 0 0;font-size:0.875rem;line-height:1.6;color:var(--text-secondary);">
            В начале каждого раунда приложение случайным образом выбирает двоих <strong style="color:var(--accent-red-text);">Шпионов</strong> и одно секретное слово-пароль из выбранных паков. Остальные игроки становятся <strong style="color:var(--accent-blue-text);">Честными гражданами</strong>.
          </p>
          <p style="margin:0.5rem 0 0;font-size:0.875rem;line-height:1.6;color:var(--text-secondary);">
            Телефон передаётся по кругу, чтобы каждый тайно посмотрел свою роль и пароль (если он шпион). Чтобы случайно не открыть чужую карту, кнопку показа нужно удерживать.
          </p>
        </section>

        <section class="card">
          <h2 class="section-title">02. Фаза кодирования (на бумаге)</h2>
          <ul style="margin:0.75rem 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:0.5rem;font-size:0.875rem;line-height:1.6;color:var(--text-secondary);">
            <li><strong style="color:var(--text-primary);">Два круга по 1 слову:</strong> начиная с первого игрока по часовой стрелке, каждый пишет на своём листке 1 слово, произносит его вслух и передаёт ход. Затем проходит второй круг — у каждого оказывается по 2 слова.</li>
            <li><strong style="color:var(--text-primary);">Для шпионов:</strong> пишите ассоциации к паролю так, чтобы напарник вас узнал, но граждане не догадались. Запрещено писать сам пароль или однокоренные слова.</li>
            <li><strong style="color:var(--text-primary);">Для граждан:</strong> пишите любые слова или подстраивайтесь под слова предыдущих игроков, чтобы запутать шпионов. Разрешены имена собственные и слова через дефис.</li>
          </ul>
        </section>

        <section class="card">
          <h2 class="section-title">03. Фаза голосования</h2>
          <p style="margin:0.5rem 0 0;font-size:0.875rem;line-height:1.6;color:var(--text-secondary);">
            Во время голосования <strong style="color:var(--text-primary);">запрещено обсуждать догадки</strong>. Когда все готовы, на счёт «3» игроки одновременно указывают на двоих:
          </p>
          <ul style="margin:0.6rem 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:0.35rem;font-size:0.875rem;color:var(--text-secondary);">
            <li><strong style="color:var(--accent-red-text);">Шпион</strong> указывает на себя и на игрока, которого считает своим напарником.</li>
            <li><strong style="color:var(--accent-blue-text);">Гражданин</strong> указывает на двух игроков, которых считает шпионами.</li>
          </ul>
        </section>

        <section class="card">
          <h2 class="section-title">04. Подсчёт очков и победа</h2>
          <div class="grid-3" style="margin-top:0.85rem;">
            <div class="banner banner-blue">
              <div style="font-size:0.875rem;font-weight:700;color:var(--accent-blue-text);">Шпионы раскрыты</div>
              <p style="margin:0.35rem 0 0;font-size:0.75rem;line-height:1.5;color:var(--text-secondary);">Хотя бы один гражданин верно указал на обоих шпионов. Каждый такой гражданин получает по 2 очка (угадавший только одного — 0).</p>
            </div>
            <div class="banner banner-red">
              <div style="font-size:0.875rem;font-weight:700;color:var(--accent-red-text);">Шпионы вышли на связь</div>
              <p style="margin:0.35rem 0 0;font-size:0.75rem;line-height:1.5;color:var(--text-secondary);">Ни один гражданин не нашёл обоих шпионов, а шпионы указали друг на друга. Каждый шпион получает по 2 очка.</p>
            </div>
            <div class="banner banner-green">
              <div style="font-size:0.875rem;font-weight:700;color:var(--accent-green-text);">Сбой коммуникации</div>
              <p style="margin:0.35rem 0 0;font-size:0.75rem;line-height:1.5;color:var(--text-secondary);">Граждане не нашли обоих шпионов, но и шпионы ошиблись (хотя бы один). Все граждане получают по 1 очку.</p>
            </div>
          </div>
          <p style="margin:0.9rem 0 0;font-size:0.75rem;color:var(--text-secondary);">
            После раскрытия шпионов ведущий выставляет заработанные очки кнопками «+» и «−». Побеждает игрок, первым набравший целевое количество очков (сейчас выбрано: <strong style="color:var(--text-primary);">${targetScore} ${pluralizePoints(targetScore)}</strong>; по классическим правилам — 3 очка; возможна совместная победа).
          </p>
        </section>

        <section class="card">
          <h2 class="section-title">05. Особые режимы</h2>
          <div style="margin-top:0.75rem;display:flex;flex-direction:column;gap:0.65rem;font-size:0.875rem;line-height:1.6;color:var(--text-secondary);">
            <div><strong style="color:var(--text-primary);">Подсказки для 7–8 игроков:</strong> в классическом варианте все честные граждане видят имя одного и того же честного игрока (в альтернативном режиме — каждому показывается свой честный игрок без повторений). Делиться подсказкой нельзя.</div>
            <div><strong style="color:var(--text-primary);">«Лидеры миссии»:</strong> первый игрок раунда зачитывает вслух описание своего персонажа и его особое тематическое ограничение (например, «Опасные слова»). Все слова раунда должны соответствовать теме.</div>
            <div><strong style="color:var(--text-primary);">Вариант для 3 игроков:</strong> используются 4 блокнота (лишний блокнот Пегги лежит в центре стола). Если вы считаете, что один из шпионов «достался» неиспользуемому блокноту, при голосовании указывайте на него.</div>
          </div>
        </section>

        <section class="card">
          <h2 class="section-title">06. Автономная работа и обновление</h2>
          <p style="margin:0.5rem 0 0;font-size:0.875rem;line-height:1.6;color:var(--text-secondary);">
            Программа изолирована под уникальным идентификатором <code class="code-chip">${APP_ID}</code> и работает полностью офлайн без влияния на другие приложения на вашем домене.
          </p>
          <p style="margin:0.35rem 0 0;font-size:0.75rem;line-height:1.55;color:var(--text-secondary);">
            Нажатие кнопки ниже очистит только офлайн-кэш этой программы и загрузит свежую версию с сервера. Все сохранённые имена игроков, история, настройки и добавленные паки слов останутся нетронутыми.
          </p>
          <div style="margin-top:1rem;display:flex;flex-wrap:wrap;gap:0.75rem;align-items:center;">
            <button type="button" data-action="reinstall-app" ${state.updatingApp ? 'disabled' : ''} class="btn btn-secondary btn-lg">
              ${icon('refreshCw')}
              ${state.updatingApp ? 'Обновляем программу...' : 'Переустановить / обновить программу (без потери сохранений)'}
            </button>
            ${renderPWAButton(false)}
          </div>
        </section>
      </div>
    </div>
  `;
}

function renderModals() {
  let html = '';

  if (state.confirmEndOpen) {
    html += `
      <div class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="end-match-title">
        <div class="modal-card">
          <h2 id="end-match-title" class="section-title" style="font-size:1.5rem;">Завершить партию?</h2>
          <p style="margin:0.5rem 0 0;font-size:0.875rem;line-height:1.5;color:var(--text-secondary);">Очки текущей партии будут сброшены, но имена игроков останутся сохранёнными.</p>
          <div style="margin-top:1.4rem;display:flex;gap:0.75rem;">
            <button type="button" data-action="cancel-end-match" class="btn btn-muted btn-sm" style="flex:1;min-height:44px;">Отмена</button>
            <button type="button" data-action="confirm-end-match" class="btn btn-primary btn-sm" style="flex:1;min-height:44px;">Завершить</button>
          </div>
        </div>
      </div>
    `;
  }

  if (state.showIOSGuide) {
    html += `
      <div class="modal-backdrop" role="dialog" aria-modal="true">
        <div class="modal-card">
          <h3 class="section-title" style="font-size:1.25rem;">Установка на iPhone / iPad</h3>
          <ol style="margin:0.75rem 0 0;padding-left:1.15rem;display:flex;flex-direction:column;gap:0.45rem;font-size:0.875rem;color:var(--text-secondary);">
            <li>Нажмите кнопку «Поделиться» на нижней панели Safari.</li>
            <li>Выберите пункт «На экран “Домой”».</li>
            <li>Нажмите «Добавить» — игра будет работать полностью офлайн.</li>
          </ol>
          <button type="button" data-action="close-ios-guide" class="btn btn-primary btn-block" style="margin-top:1.25rem;">Понятно</button>
        </div>
      </div>
    `;
  }

  return html;
}

function render() {
  stopHoldAnimation();
  timerController.destroy();

  const appEl = document.getElementById('app');
  if (!appEl) return;

  const inActiveGame = state.round !== null;
  const isRulesOpen = state.currentPage === 'RULES';
  const activeGameStage = inActiveGame && isRulesOpen ? state.resumePage : state.currentPage;

  let mainContent = '';
  if (!inActiveGame && state.currentPage === 'PLAYERS_SETUP') {
    mainContent = renderPlayersSetupPage();
  } else if (!inActiveGame && state.currentPage === 'PACKS_AND_RULES') {
    mainContent = renderPacksAndRulesPage();
  } else if (isRulesOpen) {
    mainContent += renderRulesPage();
  }

  if (inActiveGame && state.round && !isRulesOpen) {
    if (activeGameStage === 'PASS_REVEAL') {
      mainContent = renderPassRevealPage();
    } else if (activeGameStage === 'ENCODING') {
      mainContent = renderEncodingStagePage();
    } else if (activeGameStage === 'VOTING') {
      mainContent = renderVotingStagePage();
    } else if (activeGameStage === 'ROUND_RESULT') {
      mainContent = renderRoundResultPage();
    }
  }

  const offlineHtml = !state.pwa.isOnline
    ? `<div class="offline-pill">${icon('wifiOff')} Автономный режим</div>`
    : '';

  appEl.innerHTML = `
    ${renderTopBar()}
    <main>${mainContent}</main>
    ${offlineHtml}
    ${renderModals()}
  `;

  // Mount reload-resilient timer on Encoding or Voting stages
  if (inActiveGame && state.round && !isRulesOpen) {
    const timerSlot = document.getElementById('timer-slot');
    if (timerSlot && activeGameStage === 'ENCODING') {
      timerController.mount(timerSlot, {
        initialSeconds: state.config.timerSeconds,
        resetKey: `${state.round.roundId ?? state.round.roundNumber}-${state.round.encodingCircle}-${state.round.encodingTurnOffset}`,
        autoStart: state.config.timerSeconds > 0,
        paused: isRulesOpen,
        soundEnabled: state.config.soundEnabled,
        vibrationEnabled: state.config.vibrationEnabled,
        label: 'Таймер на ход',
      });
    } else if (timerSlot && activeGameStage === 'VOTING') {
      timerController.mount(timerSlot, {
        initialSeconds: state.config.timerSeconds,
        resetKey: `vote-${state.round.roundId ?? state.round.roundNumber}`,
        autoStart: false,
        paused: isRulesOpen,
        soundEnabled: state.config.soundEnabled,
        vibrationEnabled: state.config.vibrationEnabled,
        label: 'Таймер на раздумье',
      });
    }
  }

  bindInteractions();
}

function updatePlayerValidationInPlace() {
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

  document.querySelectorAll('[data-action="go-packs"]').forEach((btn) => {
    btn.disabled = hasDuplicates;
  });

  const mobileLabel = document.querySelector('[data-mobile-next-label]');
  if (mobileLabel) {
    mobileLabel.textContent = hasDuplicates
      ? 'Исправьте дубликаты имён'
      : 'Далее: паки и правила';
  }
}

function bindInteractions() {
  const appEl = document.getElementById('app');
  if (!appEl) return;

  // Player slot inputs (update in-place without destroying focus)
  appEl.querySelectorAll('[data-player-input]').forEach((input) => {
    input.addEventListener('focus', () => {
      const idx = Number(input.dataset.slotIdx);
      state.activeSlotIdx = idx;
      const sub = document.querySelector('[data-history-sub]');
      if (sub) sub.textContent = `Нажмите, чтобы подставить в слот №${idx + 1}`;
      updatePlayerValidationInPlace();
    });

    input.addEventListener('input', () => {
      const id = input.dataset.playerId || input.dataset.playerInput;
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
      const idx = Number(row.dataset.slotRow);
      state.activeSlotIdx = idx;
      render();
    });
  });

  // File upload input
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
        state.packFeedback = { ok: false, text: 'Некорректный JSON-файл. Проверьте формат.' };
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
      const labelEl = holdBtn.querySelector('[data-hold-text]');
      const fillEl = holdBtn.querySelector('[data-hold-fill]');
      if (labelEl) labelEl.textContent = 'Удерживайте...';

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

// Single delegated click handler on #app
document.getElementById('app').addEventListener('click', async (e) => {
  const target = e.target.closest('button');
  if (!target || target.disabled) return;

  const { action, nav, playerCount, clearPlayer, pickHistory, removeHistory, togglePack, expandPack, deletePack, hintMode, timerSec, langMode, targetScore, scorePlayer, scoreDelta } = target.dataset;
  const c = state.config;

  if (nav) {
    if (nav === 'PACKS_AND_RULES') {
      const { dupIds } = computeDuplicateSet(getActivePlayers());
      if (dupIds.size > 0) return;
      normalizeActiveSeats();
    }
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    if (state.round === null && nav !== 'RULES') {
      state.resumePage = nav;
    }
    state.currentPage = nav;
    persistSession();
    render();
    return;
  }

  if (playerCount) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    state.config.playerCount = Math.min(8, Math.max(3, Number(playerCount)));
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

  if (expandPack) {
    feedbackTap(c.soundEnabled, c.vibrationEnabled);
    state.expandedPackId = state.expandedPackId === expandPack ? null : expandPack;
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
    case 'brand-home':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      if (state.round === null) {
        state.currentPage = 'PLAYERS_SETUP';
        state.resumePage = 'PLAYERS_SETUP';
        render();
      }
      break;

    case 'toggle-theme':
      c.theme = c.theme === 'dark' ? 'light' : 'dark';
      applyTheme();
      persistConfig();
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      render();
      break;

    case 'toggle-sound':
      c.soundEnabled = !c.soundEnabled;
      persistConfig();
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      render();
      break;

    case 'toggle-vibration':
      c.vibrationEnabled = !c.vibrationEnabled;
      persistConfig();
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      render();
      break;

    case 'toggle-rules':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      if (state.currentPage === 'RULES') {
        state.currentPage = state.round !== null ? state.resumePage : state.resumePage || 'PLAYERS_SETUP';
      } else {
        timerController.freezeForOverlay();
        state.resumePage = state.currentPage;
        state.revealed = false;
        state.currentPage = 'RULES';
      }
      persistSession();
      render();
      break;

    case 'close-rules':
    case 'resume-game':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.currentPage = state.round !== null ? state.resumePage : state.resumePage || 'PLAYERS_SETUP';
      persistSession();
      render();
      break;

    case 'open-end-match':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.confirmEndOpen = true;
      render();
      break;

    case 'cancel-end-match':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.confirmEndOpen = false;
      render();
      break;

    case 'confirm-end-match':
    case 'new-setup':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.confirmEndOpen = false;
      state.round = null;
      state.revealed = false;
      clearVotingTimeouts();
      state.seats = state.seats.map((s) => ({ ...s, score: 0 }));
      persistSeats();
      state.currentPage = 'PLAYERS_SETUP';
      state.resumePage = 'PLAYERS_SETUP';
      persistSession();
      render();
      break;

    case 'reset-names':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.seats = state.seats.map((s, idx) => ({
        ...s,
        name: CHARACTERS[idx]?.name ?? s.characterName,
      }));
      persistSeats();
      render();
      break;

    case 'go-packs':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      normalizeActiveSeats();
      state.currentPage = 'PACKS_AND_RULES';
      state.resumePage = 'PACKS_AND_RULES';
      render();
      break;

    case 'back-to-players':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.currentPage = 'PLAYERS_SETUP';
      state.resumePage = 'PLAYERS_SETUP';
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
        description: 'Описание тематики набора, которое подхватит приложение.',
        descriptionEn: 'Short pack description.',
        author: 'Ваше имя',
        difficulty: 'Средний',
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

    case 'start-game': {
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      normalizeActiveSeats();
      state.seats = state.seats.map((s) => ({ ...s, score: 0 }));
      persistSeats();
      const cleanPlayers = getActivePlayers();
      startRound({
        roundNumber: 1,
        firstPlayerIndex: 0,
        currentPlayers: cleanPlayers,
        currentUsedWordKeys: new Set(),
        lastPassword: null,
      });
      break;
    }

    case 'hide-and-pass': {
      if (!state.round) return;
      state.revealed = false;
      feedbackHide(c.soundEnabled, c.vibrationEnabled);
      const players = getActivePlayers();
      if (state.round.revealIndex < players.length - 1) {
        state.round.revealIndex += 1;
      } else {
        state.round.encodingCircle = 1;
        state.round.encodingTurnOffset = 0;
        state.currentPage = 'ENCODING';
        state.resumePage = 'ENCODING';
      }
      persistSession();
      render();
      break;
    }

    case 'next-encoding-turn': {
      if (!state.round) return;
      feedbackTurn(c.soundEnabled, c.vibrationEnabled);
      const players = getActivePlayers();
      if (state.round.encodingTurnOffset < players.length - 1) {
        state.round.encodingTurnOffset += 1;
      } else if (state.round.encodingCircle === 1) {
        state.round.encodingCircle = 2;
        state.round.encodingTurnOffset = 0;
      } else {
        state.currentPage = 'VOTING';
        state.resumePage = 'VOTING';
      }
      persistSession();
      render();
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
        state.currentPage = 'VOTING';
        state.resumePage = 'VOTING';
        persistSession();
        render();
      } else {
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
      state.currentPage = 'VOTING';
      state.resumePage = 'VOTING';
      persistSession();
      render();
      break;

    case 'back-to-encoding':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      clearVotingTimeouts();
      state.currentPage = 'ENCODING';
      state.resumePage = 'ENCODING';
      persistSession();
      render();
      break;

    case 'start-123': {
      if (state.votingCounting) return;
      clearVotingTimeouts();
      state.votingCounting = true;
      state.votingCountdownLabel = '1...';
      feedbackCountdownStep(false, c.soundEnabled, c.vibrationEnabled);
      const lbl = document.querySelector('[data-countdown-label]');
      if (lbl) lbl.textContent = '1...';
      target.disabled = true;

      const t1 = window.setTimeout(() => {
        state.votingCountdownLabel = '2...';
        feedbackCountdownStep(false, c.soundEnabled, c.vibrationEnabled);
        const l = document.querySelector('[data-countdown-label]');
        if (l) l.textContent = '2...';
      }, 850);

      const t2 = window.setTimeout(() => {
        state.votingCountdownLabel = '3 — Укажите на двоих!';
        state.votingCounting = false;
        feedbackCountdownStep(true, c.soundEnabled, c.vibrationEnabled);
        const l = document.querySelector('[data-countdown-label]');
        if (l) l.textContent = '3 — Укажите на двоих!';
        target.disabled = false;
      }, 1700);

      votingTimeouts = [t1, t2];
      break;
    }

    case 'reveal-result':
      clearVotingTimeouts();
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.currentPage = 'ROUND_RESULT';
      state.resumePage = 'ROUND_RESULT';
      persistSession();
      render();
      break;

    case 'commit-next-round': {
      if (!state.round) return;
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.seats = state.seats.map((s) => ({
        ...s,
        score: s.score + (state.round.roundPoints[s.id] ?? 0),
      }));
      persistSeats();
      const updatedPlayers = getActivePlayers();
      startRound({
        roundNumber: state.round.roundNumber + 1,
        firstPlayerIndex: (state.round.firstPlayerIndex + 1) % updatedPlayers.length,
        currentPlayers: updatedPlayers,
        currentUsedWordKeys: state.usedWordKeys,
        lastPassword: state.round.password,
      });
      break;
    }

    case 'rematch': {
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      state.seats = state.seats.map((s) => ({ ...s, score: 0 }));
      persistSeats();
      const resetPlayers = getActivePlayers();
      startRound({
        roundNumber: 1,
        firstPlayerIndex: 0,
        currentPlayers: resetPlayers,
        currentUsedWordKeys: new Set(),
        lastPassword: state.round?.password ?? null,
      });
      break;
    }

    case 'pwa-install':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
      await triggerPWAInstall();
      break;

    case 'pwa-ios-guide':
      feedbackTap(c.soundEnabled, c.vibrationEnabled);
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
      await reinstallAppKeepingSaves();
      break;
  }
});

// Delegated change handler for rule checkboxes
document.getElementById('app').addEventListener('change', (e) => {
  const input = e.target.closest('[data-rule-toggle]');
  if (!input) return;
  const key = input.dataset.ruleToggle;
  feedbackTap(state.config.soundEnabled, state.config.vibrationEnabled);
  state.config[key] = Boolean(input.checked);
  persistConfig();
  render();
});

async function bootstrap() {
  applyTheme();
  initPWA();
  subscribePWA((pwa) => {
    state.pwa = pwa;
    render();
  });

  render();

  state.packs = await loadStaticWordPacks();
  state.packsLoading = false;
  syncSelectedPacks();
  render();
}

bootstrap();
