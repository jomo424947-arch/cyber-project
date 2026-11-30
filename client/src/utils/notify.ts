/**
 * Audio, vibration, browser notification & settings helper for Waiter & Kitchen screens.
 * Uses Web Audio API so zero external audio files are needed and chimes work offline/mobile.
 */

export interface KitchenDisplaySettings {
  soundEnabled: boolean;
  warnMinutes: number;
  urgentMinutes: number;
}

const KITCHEN_SETTINGS_KEY = 'ccms_kitchen_settings';

export const DEFAULT_KITCHEN_SETTINGS: KitchenDisplaySettings = {
  soundEnabled: true,
  warnMinutes: 10,
  urgentMinutes: 20,
};

export function loadKitchenSettings(): KitchenDisplaySettings {
  try {
    const raw = localStorage.getItem(KITCHEN_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_KITCHEN_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      soundEnabled: parsed.soundEnabled !== false,
      warnMinutes: Math.max(1, Math.min(60, Number(parsed.warnMinutes) || 10)),
      urgentMinutes: Math.max(2, Math.min(120, Number(parsed.urgentMinutes) || 20)),
    };
  } catch {
    return { ...DEFAULT_KITCHEN_SETTINGS };
  }
}

export function saveKitchenSettings(next: Partial<KitchenDisplaySettings>): KitchenDisplaySettings {
  const merged = { ...loadKitchenSettings(), ...next };
  try {
    localStorage.setItem(KITCHEN_SETTINGS_KEY, JSON.stringify(merged));
  } catch {
    // ignore storage errors
  }
  return merged;
}

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || (window as any).webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctx();
  }
  if (sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

/** Call on first click/touch to unlock Web Audio on mobile/Chrome autoplay policies. */
export function unlockAudio(): void {
  try {
    getAudioContext();
  } catch {
    // ignore
  }
}

function playNotes(notes: Array<{ freq: number; start: number; duration: number; type?: OscillatorType; gain?: number }>) {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = n.type ?? 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      const peak = n.gain ?? 0.24;
      gain.gain.setValueAtTime(0.001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(peak, now + n.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + n.start + n.duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.duration + 0.02);
    }
  } catch {
    // ignore audio failure
  }
}

/** Bright 3-note ascending chime for Waiter when an order is ready for pickup. */
export function playOrderReadyChime(): void {
  playNotes([
    { freq: 523.25, start: 0, duration: 0.16, type: 'triangle', gain: 0.28 },    // C5
    { freq: 659.25, start: 0.14, duration: 0.16, type: 'triangle', gain: 0.28 }, // E5
    { freq: 783.99, start: 0.28, duration: 0.34, type: 'triangle', gain: 0.32 }, // G5
  ]);
}

/** Crisp double kitchen bell ding when a new order arrives at Kitchen Display. */
export function playNewKitchenOrderChime(): void {
  playNotes([
    { freq: 880, start: 0, duration: 0.18, type: 'sine', gain: 0.3 },     // A5
    { freq: 1174.66, start: 0.16, duration: 0.32, type: 'sine', gain: 0.32 }, // D6
    { freq: 1174.66, start: 0.52, duration: 0.28, type: 'sine', gain: 0.24 },
  ]);
}

/** Soft descending tone for cancelled/rejected order. */
export function playCancelChime(): void {
  playNotes([
    { freq: 440, start: 0, duration: 0.16, type: 'sine', gain: 0.2 },
    { freq: 329.63, start: 0.15, duration: 0.24, type: 'sine', gain: 0.2 },
  ]);
}

export function triggerVibration(pattern: number | number[] = [180, 90, 180]): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(pattern);
    }
  } catch {
    // ignore
  }
}

let titleFlashTimer: number | null = null;
export function flashDocumentTitle(alertText: string, durationMs = 6000): void {
  if (typeof document === 'undefined') return;
  const original = document.title;
  if (titleFlashTimer) {
    window.clearInterval(titleFlashTimer);
    titleFlashTimer = null;
  }
  let toggle = true;
  document.title = alertText;
  titleFlashTimer = window.setInterval(() => {
    toggle = !toggle;
    document.title = toggle ? alertText : original;
  }, 900);
  window.setTimeout(() => {
    if (titleFlashTimer) {
      window.clearInterval(titleFlashTimer);
      titleFlashTimer = null;
    }
    document.title = original;
  }, durationMs);
}
