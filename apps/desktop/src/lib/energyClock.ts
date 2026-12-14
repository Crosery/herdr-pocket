import { useEffect, useState } from "react";

/** Shared 1-second UI clock cadence for elapsed durations, call timers, and transport indicators. */
export const ENERGY_CLOCK_SECOND_TICK_MS = 1_000;

/** Native event name emitted by Rust `energy.rs` / `mainwin.rs` when macOS window occlusion or focus changes. */
export const NATIVE_WINDOW_VISIBILITY_EVENT = "pocket:window-visibility";
/** Native event name emitted by Rust `resources.rs` when battery / OS low-power mode changes. */
export const NATIVE_POWER_STATE_EVENT = "pocket:power-state";

export interface NativeWindowVisibilityPayload {
  visible?: boolean;
  focused?: boolean;
}

export interface EnergyClockDiagnostics {
  secondSubscribers: number;
  secondTimerActive: boolean;
  domHidden: boolean;
  nativeVisible: boolean;
  nativeFocused: boolean;
  effectivelyHidden: boolean;
  totalTimerFires: number;
  totalListenerDeliveries: number;
}

type SecondTickListener = (nowMs: number) => void;
type VisibilityListener = (hidden: boolean, focused: boolean) => void;

const secondListeners = new Set<SecondTickListener>();
const visibilityListeners = new Set<VisibilityListener>();

let secondTimer: ReturnType<typeof setInterval> | null = null;
let nativeVisible = true;
let nativeFocused = true;
let domVisibilityBound = false;
let totalTimerFires = 0;
let totalListenerDeliveries = 0;

function readDomHidden(): boolean {
  return typeof document !== "undefined" && Boolean(document.hidden);
}

/**
 * Returns `true` when the desktop window is hidden/minimized OR natively occluded (e.g. macOS
 * behind another fullscreen window / Space, where WKWebView `document.hidden` can stay `false`).
 */
export function isWindowEffectivelyHidden(): boolean {
  return readDomHidden() || !nativeVisible;
}

/** Returns `true` when the window is both effectively visible and focused. */
export function isWindowEffectivelyFocused(): boolean {
  if (isWindowEffectivelyHidden()) return false;
  if (typeof document !== "undefined" && typeof document.hasFocus === "function") {
    return nativeFocused && document.hasFocus();
  }
  return nativeFocused;
}

function stopSecondTimer(): void {
  if (secondTimer !== null) {
    clearInterval(secondTimer);
    secondTimer = null;
  }
}

function deliverSecondTick(nowMs: number): void {
  if (secondListeners.size === 0) return;
  for (const fn of [...secondListeners]) {
    try {
      totalListenerDeliveries += 1;
      fn(nowMs);
    } catch {
      // Isolate subscriber errors so one broken UI component never stops the shared heartbeat.
    }
  }
}

function syncSecondTimer(): void {
  const shouldRun = secondListeners.size > 0 && !isWindowEffectivelyHidden();
  if (!shouldRun) {
    stopSecondTimer();
    return;
  }
  if (secondTimer !== null) return;
  secondTimer = setInterval(() => {
    if (secondListeners.size === 0 || isWindowEffectivelyHidden()) {
      stopSecondTimer();
      return;
    }
    totalTimerFires += 1;
    deliverSecondTick(Date.now());
  }, ENERGY_CLOCK_SECOND_TICK_MS);
  (secondTimer as { unref?: () => void }).unref?.();
}

function notifyVisibilityChange(wasHidden: boolean): void {
  const hiddenNow = isWindowEffectivelyHidden();
  const focusedNow = isWindowEffectivelyFocused();
  syncSecondTimer();
  if (wasHidden && !hiddenNow && secondListeners.size > 0) {
    // Immediate catch-up tick when returning to screen so elapsed badges refresh without 1s lag.
    deliverSecondTick(Date.now());
  }
  for (const fn of [...visibilityListeners]) {
    try {
      fn(hiddenNow, focusedNow);
    } catch {
      // ignore subscriber failure
    }
  }
}

function ensureDomVisibilityBound(): void {
  if (domVisibilityBound || typeof document === "undefined") return;
  domVisibilityBound = true;
  let prevHidden = isWindowEffectivelyHidden();
  const onDomVisibilityChange = () => {
    const was = prevHidden;
    prevHidden = isWindowEffectivelyHidden();
    notifyVisibilityChange(was);
  };
  document.addEventListener("visibilitychange", onDomVisibilityChange);
}

/**
 * Updates the native macOS/desktop visibility & focus state received from Rust `pocket:window-visibility`.
 * Automatically pauses the shared coalesced clock when occluded and delivers a catch-up tick on return.
 */
export function setNativeWindowVisibility(visible: boolean, focused?: boolean): void {
  const wasHidden = isWindowEffectivelyHidden();
  const prevVisible = nativeVisible;
  const prevFocused = nativeFocused;
  nativeVisible = visible;
  if (typeof focused === "boolean") {
    nativeFocused = focused;
  } else if (!visible) {
    nativeFocused = false;
  }
  if (prevVisible !== nativeVisible || prevFocused !== nativeFocused) {
    notifyVisibilityChange(wasHidden);
  }
}

/** Subscribes to unified DOM + native visibility/occlusion transitions. */
export function subscribeWindowVisibility(listener: VisibilityListener): () => void {
  ensureDomVisibilityBound();
  visibilityListeners.add(listener);
  return () => {
    visibilityListeners.delete(listener);
  };
}

/**
 * Subscribes a callback to the single global phase-aligned 1-second UI heartbeat.
 * Guarantees at most ONE OS timer across the entire Desktop WebView regardless of subscriber count,
 * and ZERO active timers whenever the window is hidden/occluded or 0 subscribers are mounted.
 */
export function subscribeSecondTick(listener: SecondTickListener): () => void {
  ensureDomVisibilityBound();
  secondListeners.add(listener);
  syncSecondTimer();
  return () => {
    secondListeners.delete(listener);
    if (secondListeners.size === 0) {
      stopSecondTimer();
    }
  };
}

/** React hook returning a coalesced `Date.now()` timestamp updated at 1 Hz only while `enabled` and visible. */
export function useCoalescedNow(enabled: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNowMs(Date.now());
    return subscribeSecondTick((ts) => setNowMs(ts));
  }, [enabled]);
  return nowMs;
}

/** React hook returning a coalesced monotonically increasing tick counter at 1 Hz while `enabled` and visible. */
export function useCoalescedSecondTick(enabled: boolean): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    return subscribeSecondTick(() => setTick((n) => n + 1));
  }, [enabled]);
  return tick;
}

/** Returns diagnostic counters for tests and performance telemetry. */
export function getEnergyClockDiagnostics(): EnergyClockDiagnostics {
  return {
    secondSubscribers: secondListeners.size,
    secondTimerActive: secondTimer !== null,
    domHidden: readDomHidden(),
    nativeVisible,
    nativeFocused,
    effectivelyHidden: isWindowEffectivelyHidden(),
    totalTimerFires,
    totalListenerDeliveries,
  };
}

/** Resets all internal state for deterministic unit/stress tests. */
export function resetEnergyClockForTest(): void {
  stopSecondTimer();
  secondListeners.clear();
  visibilityListeners.clear();
  nativeVisible = true;
  nativeFocused = true;
  totalTimerFires = 0;
  totalListenerDeliveries = 0;
}
