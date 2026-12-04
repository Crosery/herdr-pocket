/**
 * Pure soft-keyboard coordinate sanitization and avoiding-padding math.
 * Kept free of React Native runtime imports so it can be unit-tested directly in Node.
 */

export interface RawKeyboardCoordinates {
  screenX?: number;
  screenY?: number;
  width?: number;
  height?: number;
}

export interface RawKeyboardFrameLayout {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SanitizedKeyboardFrame =
  | { kind: "invalid" }
  | { kind: "hidden" }
  | { kind: "shown"; screenY: number; height: number };

export interface KeyboardAvoidingCalcInput {
  frame: RawKeyboardFrameLayout | null;
  keyboard: SanitizedKeyboardFrame;
  keyboardVerticalOffset?: number;
  windowHeight: number;
  minRemainingHeight?: number;
}

/**
 * Validates and clamps native keyboard coordinates against the current window bounds.
 * Filters out zero/top-origin transient rects (such as `RCTKeyWindow() == nil` -> `CGRectZero`
 * during iOS foreground transitions), floating iPad keyboards, and off-screen dismiss frames.
 */
export function sanitizeKeyboardCoordinates(
  coords: RawKeyboardCoordinates | null | undefined,
  windowWidth: number,
  windowHeight: number,
  platform: string,
): SanitizedKeyboardFrame {
  if (
    !coords ||
    typeof coords.height !== "number" ||
    typeof coords.screenY !== "number" ||
    typeof coords.width !== "number" ||
    !Number.isFinite(coords.height) ||
    !Number.isFinite(coords.screenY) ||
    !Number.isFinite(coords.width) ||
    coords.height <= 0 ||
    coords.width <= 0
  ) {
    return { kind: "invalid" };
  }

  if (platform === "ios") {
    if (coords.screenY <= 0) {
      return { kind: "invalid" };
    }
    if (windowWidth > 0 && coords.width < windowWidth * 0.7) {
      return { kind: "hidden" };
    }
    if (windowHeight > 0) {
      const top = Math.max(0, coords.screenY);
      const bottom = Math.min(windowHeight, coords.screenY + coords.height);
      const visibleHeight = bottom - top;
      if (coords.screenY >= windowHeight - 2 || visibleHeight <= 2) {
        return { kind: "hidden" };
      }
      if (visibleHeight > windowHeight * 0.82) {
        return { kind: "invalid" };
      }
      return { kind: "shown", screenY: top, height: visibleHeight };
    }
    return { kind: "shown", screenY: coords.screenY, height: coords.height };
  }

  // Non-iOS platforms (e.g. Android)
  if (windowHeight > 0 && coords.screenY >= windowHeight - 2) {
    return { kind: "hidden" };
  }
  if (windowHeight > 0 && coords.screenY > 0) {
    const visibleHeight = Math.min(coords.height, Math.max(0, windowHeight - coords.screenY));
    if (visibleHeight <= 2) {
      return { kind: "hidden" };
    }
    if (visibleHeight > windowHeight * 0.82) {
      return { kind: "invalid" };
    }
    return { kind: "shown", screenY: coords.screenY, height: visibleHeight };
  }
  if (coords.screenY === 0 && windowHeight > coords.height && coords.height <= windowHeight * 0.82) {
    return { kind: "shown", screenY: windowHeight - coords.height, height: coords.height };
  }
  return { kind: "invalid" };
}

/**
 * Computes safe bottom padding to lift a container above a docked keyboard without
 * exceeding the keyboard height or collapsing the container content.
 */
export function computeKeyboardAvoidingPadding(input: KeyboardAvoidingCalcInput): number {
  const { frame, keyboard } = input;
  if (
    !frame ||
    !Number.isFinite(frame.y) ||
    !Number.isFinite(frame.height) ||
    frame.height <= 0 ||
    keyboard.kind !== "shown" ||
    !Number.isFinite(keyboard.screenY) ||
    !Number.isFinite(keyboard.height) ||
    keyboard.height <= 0
  ) {
    return 0;
  }

  const offset =
    typeof input.keyboardVerticalOffset === "number" && Number.isFinite(input.keyboardVerticalOffset)
      ? input.keyboardVerticalOffset
      : 0;
  const keyboardY = keyboard.screenY - offset;
  const rawOverlap = frame.y + frame.height - keyboardY;
  const clampedToKeyboard = Math.min(Math.max(0, rawOverlap), keyboard.height);

  const configuredMinKeep =
    typeof input.minRemainingHeight === "number" && Number.isFinite(input.minRemainingHeight)
      ? Math.max(0, input.minRemainingHeight)
      : 140;
  const minKeep = frame.height >= 260 ? configuredMinKeep : Math.floor(frame.height * 0.35);
  const maxByContainer = Math.max(0, frame.height - minKeep);

  return Math.round(Math.min(clampedToKeyboard, maxByContainer));
}

export interface KeyboardFocusGuardState {
  prevActive: boolean;
  suppressedShowSeq: number | null;
}

export interface KeyboardFocusGuardInput {
  active: boolean;
  skipStaleGuard: boolean;
  keyboardOpen: boolean;
  showSeq: number;
}

export interface KeyboardFocusGuardResult {
  next: KeyboardFocusGuardState;
  /** True when the container may apply avoiding bottom padding for the current keyboard. */
  allowPadding: boolean;
  /** True when a previously blurred screen regained focus while a stale keyboard was still open. */
  shouldDismissStale: boolean;
}

export function initialKeyboardFocusGuard(input: KeyboardFocusGuardInput): KeyboardFocusGuardState {
  if (input.skipStaleGuard) {
    return { prevActive: input.active, suppressedShowSeq: null };
  }
  return {
    prevActive: input.active,
    suppressedShowSeq: input.active && input.keyboardOpen ? input.showSeq : null,
  };
}

/**
 * Pure focus-transition guard preventing stale-keyboard bounce when navigating back to a screen
 * (e.g. `/agent/[key]` -> `(tabs)/index.tsx`) while the previous screen's keyboard is still dismissing.
 */
export function stepKeyboardFocusGuard(
  prev: KeyboardFocusGuardState,
  input: KeyboardFocusGuardInput,
): KeyboardFocusGuardResult {
  if (input.skipStaleGuard) {
    return {
      next: { prevActive: input.active, suppressedShowSeq: null },
      allowPadding: input.active && input.keyboardOpen,
      shouldDismissStale: false,
    };
  }

  if (!input.active) {
    return {
      next: { prevActive: false, suppressedShowSeq: null },
      allowPadding: false,
      shouldDismissStale: false,
    };
  }

  const gainedFocus = !prev.prevActive;
  if (gainedFocus) {
    if (input.keyboardOpen) {
      return {
        next: { prevActive: true, suppressedShowSeq: input.showSeq },
        allowPadding: false,
        shouldDismissStale: true,
      };
    }
    return {
      next: { prevActive: true, suppressedShowSeq: null },
      allowPadding: false,
      shouldDismissStale: false,
    };
  }

  if (!input.keyboardOpen) {
    return {
      next: { prevActive: true, suppressedShowSeq: null },
      allowPadding: false,
      shouldDismissStale: false,
    };
  }

  if (prev.suppressedShowSeq !== null && input.showSeq === prev.suppressedShowSeq) {
    return {
      next: { prevActive: true, suppressedShowSeq: prev.suppressedShowSeq },
      allowPadding: false,
      shouldDismissStale: false,
    };
  }

  return {
    next: { prevActive: true, suppressedShowSeq: null },
    allowPadding: true,
    shouldDismissStale: false,
  };
}
