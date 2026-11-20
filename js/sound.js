let audioCtx = null;

function getContext() {
  if (typeof window === 'undefined') return null;
  try {
    if (!audioCtx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
      }
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  } catch {
    return null;
  }
}

export function vibrate(pattern, enabled) {
  if (!enabled || typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') {
    return;
  }
  try {
    navigator.vibrate(pattern);
  } catch {
    // Ignore unsupported environments
  }
}

function scheduleTone(ctx, freq, durationMs, startOffsetSec = 0, type = 'sine', gainPeak = 0.08) {
  try {
    const startAt = ctx.currentTime + Math.max(0, startOffsetSec);
    const durationSec = Math.max(0.025, durationMs / 1000);
    const attackEnd = startAt + Math.min(0.012, durationSec * 0.35);
    const stopAt = startAt + durationSec;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, startAt);

    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(gainPeak, attackEnd);
    gain.gain.exponentialRampToValueAtTime(0.0001, stopAt);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startAt);
    osc.stop(stopAt + 0.02);
  } catch {
    // Ignore Web Audio errors
  }
}

export function playTone(freq, durationMs, type = 'sine', gainPeak = 0.08, enabled = true) {
  if (!enabled) return;
  const ctx = getContext();
  if (!ctx) return;
  scheduleTone(ctx, freq, durationMs, 0, type, gainPeak);
}

export function feedbackTap(soundEnabled, vibrationEnabled) {
  playTone(480, 35, 'triangle', 0.045, soundEnabled);
  vibrate(12, vibrationEnabled);
}

export function feedbackScoreStep(isPositive, soundEnabled, vibrationEnabled) {
  playTone(isPositive ? 620 : 340, 60, 'sine', 0.06, soundEnabled);
  vibrate(isPositive ? 18 : 14, vibrationEnabled);
}

export function feedbackReveal(soundEnabled, vibrationEnabled) {
  if (soundEnabled) {
    const ctx = getContext();
    if (ctx) {
      scheduleTone(ctx, 440, 90, 0, 'sine', 0.07);
      scheduleTone(ctx, 660, 140, 0.07, 'sine', 0.07);
    }
  }
  vibrate([20, 30, 25], vibrationEnabled);
}

export function feedbackHide(soundEnabled, vibrationEnabled) {
  if (soundEnabled) {
    const ctx = getContext();
    if (ctx) {
      scheduleTone(ctx, 520, 60, 0, 'sine', 0.055);
      scheduleTone(ctx, 360, 90, 0.055, 'sine', 0.05);
    }
  }
  vibrate(16, vibrationEnabled);
}

export function feedbackTurn(soundEnabled, vibrationEnabled) {
  playTone(587.33, 85, 'triangle', 0.06, soundEnabled);
  vibrate(20, vibrationEnabled);
}

export function feedbackCountdownStep(finalStep, soundEnabled, vibrationEnabled) {
  if (finalStep) {
    playTone(880, 240, 'triangle', 0.1, soundEnabled);
    vibrate([35, 30, 75], vibrationEnabled);
  } else {
    playTone(560, 110, 'sine', 0.08, soundEnabled);
    vibrate(25, vibrationEnabled);
  }
}

export function feedbackTimerEnd(soundEnabled, vibrationEnabled) {
  if (soundEnabled) {
    const ctx = getContext();
    if (ctx) {
      scheduleTone(ctx, 784, 150, 0, 'triangle', 0.1);
      scheduleTone(ctx, 784, 150, 0.18, 'triangle', 0.1);
      scheduleTone(ctx, 1046, 260, 0.36, 'triangle', 0.1);
    }
  }
  vibrate([100, 60, 100, 60, 180], vibrationEnabled);
}

export function feedbackVictory(soundEnabled, vibrationEnabled) {
  if (soundEnabled) {
    const ctx = getContext();
    if (ctx) {
      scheduleTone(ctx, 523.25, 180, 0, 'sine', 0.08);
      scheduleTone(ctx, 659.25, 180, 0.1, 'sine', 0.08);
      scheduleTone(ctx, 783.99, 280, 0.2, 'sine', 0.08);
    }
  }
  vibrate([35, 45, 70], vibrationEnabled);
}
