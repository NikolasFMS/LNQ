import { icon } from './icons.js';
import { feedbackTap, feedbackTimerEnd } from './sound.js';
import { readStorageJson, STORAGE_KEYS, writeStorageJson } from './storage.js';

function saveTimerState(state) {
  if (state.initialSeconds <= 0) return;
  writeStorageJson(STORAGE_KEYS.TIMER_STATE, state);
}

function resolveTimerState(resetKeyStr, initialSeconds, autoStart, paused) {
  if (initialSeconds <= 0) {
    return {
      secondsLeft: 0,
      maxSeconds: 0,
      running: false,
      endAtMs: null,
      endedNotified: false,
    };
  }

  const saved = readStorageJson(STORAGE_KEYS.TIMER_STATE);
  if (saved && saved.resetKey === resetKeyStr && saved.initialSeconds === initialSeconds) {
    const safeMax = Math.max(initialSeconds, saved.maxSeconds || initialSeconds);

    if (saved.running) {
      if (typeof saved.endAtMs === 'number') {
        const remaining = Math.max(0, Math.ceil((saved.endAtMs - Date.now()) / 1000));
        if (remaining > 0) {
          const resolvedEndAt = paused ? null : saved.endAtMs;
          const resolved = {
            secondsLeft: remaining,
            maxSeconds: Math.max(safeMax, remaining),
            running: true,
            endAtMs: resolvedEndAt,
            endedNotified: false,
          };
          if (paused) {
            saveTimerState({
              resetKey: resetKeyStr,
              initialSeconds,
              maxSeconds: resolved.maxSeconds,
              running: true,
              endAtMs: null,
              remainingSeconds: remaining,
              endedNotified: false,
            });
          }
          return resolved;
        }

        const expired = {
          secondsLeft: 0,
          maxSeconds: safeMax,
          running: false,
          endAtMs: null,
          endedNotified: true,
        };
        saveTimerState({
          resetKey: resetKeyStr,
          initialSeconds,
          maxSeconds: safeMax,
          running: false,
          endAtMs: null,
          remainingSeconds: 0,
          endedNotified: true,
        });
        return expired;
      }

      const frozenRemaining = Math.max(0, saved.remainingSeconds ?? initialSeconds);
      const nextEndAt = !paused && frozenRemaining > 0 ? Date.now() + frozenRemaining * 1000 : null;
      return {
        secondsLeft: frozenRemaining,
        maxSeconds: safeMax,
        running: frozenRemaining > 0,
        endAtMs: nextEndAt,
        endedNotified: frozenRemaining === 0 ? true : Boolean(saved.endedNotified),
      };
    }

    const pausedRemaining = Math.max(0, saved.remainingSeconds ?? initialSeconds);
    return {
      secondsLeft: pausedRemaining,
      maxSeconds: safeMax,
      running: false,
      endAtMs: null,
      endedNotified: Boolean(saved.endedNotified),
    };
  }

  const shouldRun = autoStart && initialSeconds > 0;
  const freshEndAt = shouldRun && !paused ? Date.now() + initialSeconds * 1000 : null;
  const fresh = {
    secondsLeft: initialSeconds,
    maxSeconds: initialSeconds,
    running: shouldRun,
    endAtMs: freshEndAt,
    endedNotified: false,
  };
  saveTimerState({
    resetKey: resetKeyStr,
    initialSeconds,
    maxSeconds: initialSeconds,
    running: shouldRun,
    endAtMs: freshEndAt,
    remainingSeconds: initialSeconds,
    endedNotified: false,
  });
  return fresh;
}

export class TimerController {
  constructor() {
    this.intervalId = null;
    this.container = null;
    this.props = null;
    this.state = null;
  }

  destroy() {
    if (this.intervalId !== null) {
      window.clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.container = null;
  }

  freezeForOverlay() {
    if (!this.props || !this.state || !this.state.running || this.state.endAtMs === null) {
      return;
    }
    const rem = Math.max(0, Math.ceil((this.state.endAtMs - Date.now()) / 1000));
    this.state.secondsLeft = rem;
    this.state.endAtMs = null;
    saveTimerState({
      resetKey: String(this.props.resetKey),
      initialSeconds: this.props.initialSeconds,
      maxSeconds: this.state.maxSeconds,
      running: rem > 0,
      endAtMs: null,
      remainingSeconds: rem,
      endedNotified: rem === 0 ? true : this.state.endedNotified,
    });
  }

  mount(container, props) {
    this.destroy();
    if (!container || props.initialSeconds <= 0) {
      return;
    }

    this.container = container;
    this.props = props;
    const resetKeyStr = String(props.resetKey);
    this.state = resolveTimerState(resetKeyStr, props.initialSeconds, props.autoStart, props.paused);

    if (props.paused && this.state.endAtMs !== null) {
      const rem = Math.max(0, Math.ceil((this.state.endAtMs - Date.now()) / 1000));
      this.state.secondsLeft = rem;
      this.state.endAtMs = null;
      saveTimerState({
        resetKey: resetKeyStr,
        initialSeconds: props.initialSeconds,
        maxSeconds: this.state.maxSeconds,
        running: this.state.running,
        endAtMs: null,
        remainingSeconds: rem,
        endedNotified: this.state.endedNotified,
      });
    } else if (this.state.running && !props.paused) {
      if (this.state.endAtMs === null || this.state.endAtMs <= Date.now()) {
        this.state.endAtMs = Date.now() + this.state.secondsLeft * 1000;
      }
      saveTimerState({
        resetKey: resetKeyStr,
        initialSeconds: props.initialSeconds,
        maxSeconds: this.state.maxSeconds,
        running: true,
        endAtMs: this.state.endAtMs,
        remainingSeconds: this.state.secondsLeft,
        endedNotified: false,
      });
    }

    this.render();
    this.syncInterval();
  }

  syncInterval() {
    if (this.intervalId !== null) {
      window.clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (!this.props || !this.state) return;
    if (!this.state.running || this.props.paused || this.state.secondsLeft <= 0) return;

    this.intervalId = window.setInterval(() => {
      if (!this.state || this.state.endAtMs === null || !this.props) return;
      const remaining = Math.max(0, Math.ceil((this.state.endAtMs - Date.now()) / 1000));
      this.state.secondsLeft = remaining;

      if (remaining <= 0) {
        this.state.running = false;
        this.state.endAtMs = null;
        if (!this.state.endedNotified) {
          this.state.endedNotified = true;
          feedbackTimerEnd(this.props.soundEnabled, this.props.vibrationEnabled);
        }
        saveTimerState({
          resetKey: String(this.props.resetKey),
          initialSeconds: this.props.initialSeconds,
          maxSeconds: this.state.maxSeconds,
          running: false,
          endAtMs: null,
          remainingSeconds: 0,
          endedNotified: true,
        });
        this.syncInterval();
      }
      this.updateDisplay();
    }, 250);
  }

  render() {
    if (!this.container || !this.props || !this.state) return;
    const label = this.props.label || 'Таймер хода';
    this.container.innerHTML = `
      <div class="card">
        <div class="card-header-row" style="align-items:center;">
          <div>
            <div class="eyebrow">${label}</div>
            <div style="margin-top:0.25rem;display:flex;align-items:baseline;gap:0.65rem;">
              <span data-timer-digits class="timer-display">00:00</span>
              <span data-timer-status style="font-size:0.75rem;font-weight:600;"></span>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:0.5rem;">
            <button type="button" data-timer-toggle class="btn btn-muted" style="min-width:44px;padding:0;" aria-label="Запустить или поставить на паузу"></button>
            <button type="button" data-timer-plus class="btn btn-muted btn-sm" style="min-height:44px;" aria-label="Добавить 15 секунд" title="Добавить 15 секунд">${icon('plus')} 15с</button>
            <button type="button" data-timer-reset class="btn btn-muted" style="min-width:44px;padding:0;" aria-label="Сбросить таймер" title="Сбросить таймер">${icon('rotateCcw')}</button>
          </div>
        </div>
        <div class="timer-bar-track">
          <div data-timer-bar class="timer-bar-fill"></div>
        </div>
      </div>
    `;

    this.container.querySelector('[data-timer-toggle]').addEventListener('click', () => {
      if (!this.props || !this.state) return;
      feedbackTap(this.props.soundEnabled, this.props.vibrationEnabled);
      const resetKeyStr = String(this.props.resetKey);

      if (this.state.secondsLeft === 0) {
        const nextEndAt = !this.props.paused ? Date.now() + this.props.initialSeconds * 1000 : null;
        this.state.endedNotified = false;
        this.state.endAtMs = nextEndAt;
        this.state.secondsLeft = this.props.initialSeconds;
        this.state.maxSeconds = this.props.initialSeconds;
        this.state.running = true;
        saveTimerState({
          resetKey: resetKeyStr,
          initialSeconds: this.props.initialSeconds,
          maxSeconds: this.props.initialSeconds,
          running: true,
          endAtMs: nextEndAt,
          remainingSeconds: this.props.initialSeconds,
          endedNotified: false,
        });
      } else if (this.state.running) {
        const currentRemaining = this.state.endAtMs
          ? Math.max(0, Math.ceil((this.state.endAtMs - Date.now()) / 1000))
          : this.state.secondsLeft;
        this.state.endAtMs = null;
        this.state.secondsLeft = currentRemaining;
        this.state.running = false;
        saveTimerState({
          resetKey: resetKeyStr,
          initialSeconds: this.props.initialSeconds,
          maxSeconds: this.state.maxSeconds,
          running: false,
          endAtMs: null,
          remainingSeconds: currentRemaining,
          endedNotified: this.state.endedNotified,
        });
      } else {
        const nextEndAt = !this.props.paused ? Date.now() + this.state.secondsLeft * 1000 : null;
        this.state.endAtMs = nextEndAt;
        this.state.running = true;
        saveTimerState({
          resetKey: resetKeyStr,
          initialSeconds: this.props.initialSeconds,
          maxSeconds: this.state.maxSeconds,
          running: true,
          endAtMs: nextEndAt,
          remainingSeconds: this.state.secondsLeft,
          endedNotified: this.state.endedNotified,
        });
      }

      this.syncInterval();
      this.updateDisplay();
    });

    this.container.querySelector('[data-timer-plus]').addEventListener('click', () => {
      if (!this.props || !this.state) return;
      feedbackTap(this.props.soundEnabled, this.props.vibrationEnabled);
      this.state.endedNotified = false;
      const currentRemaining =
        this.state.running && !this.props.paused && this.state.endAtMs
          ? Math.max(0, Math.ceil((this.state.endAtMs - Date.now()) / 1000))
          : this.state.secondsLeft;
      const nextSeconds = currentRemaining + 15;
      const nextMax = Math.max(this.state.maxSeconds, nextSeconds);
      const nextEndAt =
        this.state.running && !this.props.paused ? Date.now() + nextSeconds * 1000 : null;
      this.state.endAtMs = nextEndAt;
      this.state.secondsLeft = nextSeconds;
      this.state.maxSeconds = nextMax;
      saveTimerState({
        resetKey: String(this.props.resetKey),
        initialSeconds: this.props.initialSeconds,
        maxSeconds: nextMax,
        running: this.state.running,
        endAtMs: nextEndAt,
        remainingSeconds: nextSeconds,
        endedNotified: false,
      });
      this.updateDisplay();
    });

    this.container.querySelector('[data-timer-reset]').addEventListener('click', () => {
      if (!this.props || !this.state) return;
      feedbackTap(this.props.soundEnabled, this.props.vibrationEnabled);
      this.state.endedNotified = false;
      this.state.endAtMs = null;
      this.state.running = false;
      this.state.secondsLeft = this.props.initialSeconds;
      this.state.maxSeconds = this.props.initialSeconds;
      saveTimerState({
        resetKey: String(this.props.resetKey),
        initialSeconds: this.props.initialSeconds,
        maxSeconds: this.props.initialSeconds,
        running: false,
        endAtMs: null,
        remainingSeconds: this.props.initialSeconds,
        endedNotified: false,
      });
      this.syncInterval();
      this.updateDisplay();
    });

    this.updateDisplay();
  }

  updateDisplay() {
    if (!this.container || !this.state) return;
    const digitsEl = this.container.querySelector('[data-timer-digits]');
    const statusEl = this.container.querySelector('[data-timer-status]');
    const toggleEl = this.container.querySelector('[data-timer-toggle]');
    const barEl = this.container.querySelector('[data-timer-bar]');
    if (!digitsEl || !statusEl || !toggleEl || !barEl) return;

    const secsLeft = this.state.secondsLeft;
    const mins = Math.floor(secsLeft / 60);
    const secs = secsLeft % 60;
    digitsEl.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

    const isExpired = secsLeft === 0;
    const isWarning = secsLeft > 0 && secsLeft <= 10;

    digitsEl.style.color = isExpired
      ? 'var(--accent-red-text)'
      : isWarning
        ? 'var(--accent-amber-strong)'
        : 'var(--text-primary)';

    if (isExpired) {
      statusEl.textContent = 'Время вышло';
      statusEl.style.color = 'var(--accent-red-text)';
    } else if (isWarning) {
      statusEl.textContent = 'Пора записывать';
      statusEl.style.color = 'var(--accent-amber-strong)';
    } else {
      statusEl.textContent = '';
    }

    toggleEl.innerHTML = this.state.running ? icon('pause') : icon('play');
    toggleEl.setAttribute('aria-label', this.state.running ? 'Пауза' : 'Запустить таймер');
    toggleEl.setAttribute('title', this.state.running ? 'Пауза' : 'Запустить');

    const ratio = Math.min(1, Math.max(0, secsLeft / Math.max(1, this.state.maxSeconds)));
    barEl.style.transform = `scaleX(${ratio})`;
    barEl.className = `timer-bar-fill${isExpired ? ' expired' : isWarning ? ' warn' : ''}`;
  }
}
