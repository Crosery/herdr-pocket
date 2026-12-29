/**
 * Unified mobile motion timing, critically-damped springs, reduced-motion
 * observer, and opt-in single-commit haptic helper.
 *
 * Timing budgets (design charter §04):
 * - Press feedback: 80–110ms (95ms)
 * - In-place content swap: 140–180ms (160ms)
 * - Same-origin transition (row -> chat / expand): 220–280ms (250ms)
 * - Reduced motion: 0ms displacement & 0ms delay, no repeated haptics.
 */
import { useEffect, useState } from "react";
import * as ReactNative from "react-native";

export const POCKET_MOTION_MS = {
  press: 95,
  chipPress: 85,
  fadeOut: 90,
  hudTick: 110,
  swap: 160,
  fadeIn: 210,
  morph: 250,
  calmDotCycle: 1950,
  calmDotStagger: 150,
} as const;

export const POCKET_SPRING = {
  /** Snappy press & small state morph (critically damped, zero overshoot). */
  press: { stiffness: 620, damping: 49.8, mass: 1 },
  /** Zero-jitter tactical HUD press detent (critically damped, fast release). */
  tactile: { stiffness: 540, damping: 44, mass: 0.9 },
  /** Fast-settle HUD rail & surface snap (near-critical, crisp stop with zero wobble). */
  hudSnap: { stiffness: 760, damping: 52, mass: 1 },
  /** Zero-relayout tactile card/button press (0.7 damping ratio on scale 0.95). */
  pressCard: { stiffness: 400, damping: 28, mass: 1 },
  /** Lively micro-icon button press (0.5 damping ratio on scale 0.86). */
  pressIcon: { stiffness: 400, damping: 20, mass: 1 },
  /** 300ms near-critical in-place hero / shared-element morph (damping ratio 0.97). */
  morph: { stiffness: 438.65, damping: 40.6, mass: 1 },
  /** Crisp critically-damped side-panel / drawer settle. */
  panel: { stiffness: 1500, damping: 77.5, mass: 1 },
  /** Default UI transition: sheet snap, header condense, composer expand. */
  snappy: { stiffness: 320, damping: 35.8, mass: 1 },
  /** Weighty container settle: swipe snap-back, section fold. */
  settle: { stiffness: 210, damping: 29.0, mass: 1 },
} as const;

/** Returns 0ms when OS reduced-motion is enabled so transitions have zero displacement/delay. */
export function resolveMotionDuration(ms: number, reducedMotion: boolean): number {
  if (reducedMotion || !Number.isFinite(ms) || ms <= 0) return 0;
  return Math.round(ms);
}

/**
 * Resolves a zero-jitter tactile press scale factor while strictly honoring reduced motion.
 * Defaults to 0.96 for game-grade HUD tiles; clamps safely within [0.85, 1].
 */
export function resolveTactilePressScale(
  pressed: boolean,
  reducedMotion: boolean,
  pressedScale = 0.96,
): number {
  if (!pressed || reducedMotion) return 1;
  if (!Number.isFinite(pressedScale)) return 0.96;
  return Math.min(1, Math.max(0.85, pressedScale));
}

type ReducedMotionA11y = {
  isReduceMotionEnabled?: () => Promise<boolean>;
  addEventListener?: (
    eventName: "reduceMotionChanged",
    handler: (enabled: boolean) => void,
  ) => { remove?: () => void } | null | undefined;
};

type ReducedMotionChannel = {
  value: boolean | null;
  sawLiveEvent: boolean;
  generation: number;
  listeners: Set<(next: boolean | null) => void>;
  sub: { remove?: () => void } | null | undefined;
};

const reducedMotionChannels = new WeakMap<object, ReducedMotionChannel>();

function getOrCreateReducedMotionChannel(a11y: ReducedMotionA11y): ReducedMotionChannel {
  let ch = reducedMotionChannels.get(a11y as object);
  if (!ch) {
    ch = { value: null, sawLiveEvent: false, generation: 0, listeners: new Set(), sub: null };
    reducedMotionChannels.set(a11y as object, ch);
  }
  return ch;
}

/**
 * Single-source reduced-motion observer:
 * - Unknown state defaults to static (`reduced = true`) until confirmed `false`.
 * - Subscribes to `reduceMotionChanged` BEFORE reading the async snapshot; if any live event
 *   arrives before the initial snapshot resolves, the stale snapshot is discarded.
 * - Automatically releases listeners & resets state when all subscribers unmount.
 */
export function subscribeReducedMotion(
  a11y: ReducedMotionA11y | null | undefined,
  onChange: (reduced: boolean | null) => void,
): () => void {
  if (!a11y) return () => {};
  const ch = getOrCreateReducedMotionChannel(a11y);
  const wasEmpty = ch.listeners.size === 0;
  ch.listeners.add(onChange);
  if (ch.value !== null) {
    onChange(ch.value);
  }
  if (wasEmpty) {
    const gen = ++ch.generation;
    ch.sawLiveEvent = false;
    ch.value = null;
    ch.sub =
      typeof a11y.addEventListener === "function"
        ? a11y.addEventListener("reduceMotionChanged", (val) => {
            if (ch.generation !== gen) return;
            ch.sawLiveEvent = true;
            const next = Boolean(val);
            if (ch.value !== next) {
              ch.value = next;
              for (const fn of ch.listeners) fn(next);
            }
          })
        : null;
    if (typeof a11y.isReduceMotionEnabled === "function") {
      void a11y
        .isReduceMotionEnabled()
        .then((val) => {
          if (ch.generation !== gen || ch.sawLiveEvent) return;
          const next = Boolean(val);
          if (ch.value !== next) {
            ch.value = next;
            for (const fn of ch.listeners) fn(next);
          }
        })
        .catch(() => undefined);
    }
  }
  return () => {
    ch.listeners.delete(onChange);
    if (ch.listeners.size === 0) {
      ch.generation += 1;
      ch.sub?.remove?.();
      ch.sub = null;
      ch.value = null;
      ch.sawLiveEvent = false;
    }
  };
}

/** Reactive reduced-motion flag safe in both React Native runtime and virtual Node test stubs. */
export function useReducedMotionFlag(): boolean {
  const a11y = (ReactNative as { AccessibilityInfo?: ReducedMotionA11y }).AccessibilityInfo;
  const [reduced, setReduced] = useState<boolean | null>(() => {
    if (!a11y) return null;
    return reducedMotionChannels.get(a11y as object)?.value ?? null;
  });

  useEffect(() => subscribeReducedMotion(a11y, (next) => setReduced(next)), [a11y]);

  // Unknown (null) stays static (`true`) until OS explicitly confirms reduced motion is off (`false`).
  return reduced !== false;
}

type HapticsModule = { selectionAsync?: () => Promise<void> } | null;
let cachedHaptics: HapticsModule | undefined;
let hapticsImportPromise: Promise<HapticsModule> | null = null;

function loadHapticsCached(): Promise<HapticsModule> {
  if (cachedHaptics !== undefined) return Promise.resolve(cachedHaptics);
  if (!hapticsImportPromise) {
    hapticsImportPromise = import("expo-haptics")
      .then((mod) => {
        cachedHaptics = (mod as HapticsModule) ?? null;
        return cachedHaptics;
      })
      .catch(() => {
        cachedHaptics = null;
        return null;
      });
  }
  return hapticsImportPromise;
}

/** Pre-warms `expo-haptics` once at app startup so the first user tap fires synchronously. */
export function warmCommitHaptics(): void {
  if (cachedHaptics !== undefined || hapticsImportPromise) return;
  void loadHapticsCached();
}

/**
 * Fires ONE subtle tactile tick on state-changing threshold crossing or explicit commit.
 * Automatically suppressed when reduced-motion is enabled or haptics are disabled.
 * Uses a cached module reference so repeated taps incur zero dynamic-import overhead.
 */
export function triggerCommitHaptic(reducedMotion: boolean, enabled = true): void {
  if (reducedMotion || !enabled) return;
  if (cachedHaptics !== undefined) {
    if (typeof cachedHaptics?.selectionAsync === "function") {
      void Promise.resolve(cachedHaptics.selectionAsync()).catch(() => undefined);
    }
    return;
  }
  void loadHapticsCached().then((Haptics) => {
    if (typeof Haptics?.selectionAsync === "function") {
      return Haptics.selectionAsync();
    }
    return undefined;
  }).catch(() => undefined);
}

type AppStateApi = {
  currentState?: string;
  addEventListener?: (
    eventName: "change",
    handler: (nextState: string) => void,
  ) => { remove?: () => void } | null | undefined;
};

let sharedAppActive = true;
const appActiveListeners = new Set<(active: boolean) => void>();
let appActiveSub: { remove?: () => void } | null | undefined = null;

function subscribeAppActive(onChange: (active: boolean) => void): () => void {
  const api = (ReactNative as { AppState?: AppStateApi }).AppState;
  if (!api || typeof api.addEventListener !== "function") return () => {};
  if (appActiveListeners.size === 0) {
    sharedAppActive = !api.currentState || api.currentState === "active";
    appActiveSub = api.addEventListener("change", (next) => {
      const active = next === "active";
      if (sharedAppActive !== active) {
        sharedAppActive = active;
        for (const fn of appActiveListeners) fn(active);
      }
    });
  }
  appActiveListeners.add(onChange);
  onChange(sharedAppActive);
  return () => {
    appActiveListeners.delete(onChange);
    if (appActiveListeners.size === 0) {
      appActiveSub?.remove?.();
      appActiveSub = null;
    }
  };
}

/** Shared foreground flag (1 native AppState listener across the whole app) for pausing background pulse loops. */
export function useAppActiveFlag(): boolean {
  const api = (ReactNative as { AppState?: AppStateApi }).AppState;
  const [active, setActive] = useState<boolean>(() =>
    appActiveListeners.size > 0
      ? sharedAppActive
      : !api?.currentState || api.currentState === "active",
  );
  useEffect(() => subscribeAppActive(setActive), []);
  return active;
}
