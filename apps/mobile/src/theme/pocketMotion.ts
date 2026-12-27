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
  swap: 160,
  morph: 250,
} as const;

export const POCKET_SPRING = {
  /** Snappy press & small state morph (critically damped, zero overshoot). */
  press: { stiffness: 620, damping: 49.8, mass: 1 },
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

/** Reactive reduced-motion flag safe in both React Native runtime and virtual Node test stubs. */
export function useReducedMotionFlag(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    let alive = true;
    const a11y = (ReactNative as { AccessibilityInfo?: typeof ReactNative.AccessibilityInfo }).AccessibilityInfo;
    if (typeof a11y?.isReduceMotionEnabled === "function") {
      void a11y
        .isReduceMotionEnabled()
        .then((val) => {
          if (alive) setReduced(Boolean(val));
        })
        .catch(() => undefined);
    }
    const sub =
      typeof a11y?.addEventListener === "function"
        ? a11y.addEventListener("reduceMotionChanged", (val) => {
            if (alive) setReduced(Boolean(val));
          })
        : null;
    return () => {
      alive = false;
      sub?.remove?.();
    };
  }, []);

  return reduced;
}

/**
 * Fires ONE subtle tactile tick on state-changing threshold crossing or explicit commit.
 * Automatically suppressed when reduced-motion is enabled or haptics are disabled.
 */
export function triggerCommitHaptic(reducedMotion: boolean, enabled = true): void {
  if (reducedMotion || !enabled) return;
  void import("expo-haptics")
    .then((Haptics) => {
      if (typeof Haptics?.selectionAsync === "function") {
        return Haptics.selectionAsync();
      }
      return undefined;
    })
    .catch(() => undefined);
}
