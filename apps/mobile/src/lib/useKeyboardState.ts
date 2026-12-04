import { useSyncExternalStore } from "react";
import {
  AppState,
  Dimensions,
  Keyboard,
  Platform,
  TextInput,
  type EmitterSubscription,
  type KeyboardEvent,
  type NativeEventSubscription,
  type ScaledSize,
} from "react-native";
import { sanitizeKeyboardCoordinates } from "./keyboardMetrics";

export interface KeyboardState {
  keyboardOpen: boolean;
  keyboardHeight: number;
  keyboardScreenY: number;
  /** Monotonic open-session counter incremented on genuine keyboard show events. */
  showSeq: number;
  /** Native animation duration (ms) for this transition (0 when instant or interactive drag). */
  animationDuration: number;
}

type KeyboardStateListener = (state: KeyboardState) => void;

const CLOSED_STATE: KeyboardState = {
  keyboardOpen: false,
  keyboardHeight: 0,
  keyboardScreenY: 0,
  showSeq: 0,
  animationDuration: 0,
};

const subscribers = new Set<KeyboardStateListener>();
let currentState: KeyboardState = CLOSED_STATE;
let showSeqCounter = 0;
let lastShowSeqBumpAt = 0;
let lastValidDockedHeight = 0;
let lastShownAt = 0;
let hiding = false;
let activeCleanup: (() => void) | null = null;
let reconcileTimers: ReturnType<typeof setTimeout>[] = [];

function clearReconcileTimers() {
  for (const t of reconcileTimers) clearTimeout(t);
  reconcileTimers = [];
}

function isAnyInputFocused(): boolean {
  try {
    return Boolean(TextInput.State?.currentlyFocusedInput?.());
  } catch {
    return false;
  }
}

function readWindowBounds(): { width: number; height: number } {
  const win = Dimensions.get("window");
  return { width: win.width, height: win.height };
}

function resolveAnimationDuration(duration?: number): number {
  if (
    Platform.OS !== "ios" ||
    AppState.currentState !== "active" ||
    typeof duration !== "number" ||
    !Number.isFinite(duration) ||
    duration <= 16
  ) {
    return 0;
  }
  return Math.min(450, Math.round(duration));
}

function nextShowSeqFor(eventName: string): number {
  const now = Date.now();
  if (!currentState.keyboardOpen || (eventName === "keyboardWillShow" && now - lastShowSeqBumpAt > 80)) {
    showSeqCounter += 1;
    lastShowSeqBumpAt = now;
  }
  return showSeqCounter;
}

function makeClosedState(animationDuration = 0): KeyboardState {
  if (showSeqCounter === 0 && animationDuration === 0) return CLOSED_STATE;
  return {
    keyboardOpen: false,
    keyboardHeight: 0,
    keyboardScreenY: 0,
    showSeq: showSeqCounter,
    animationDuration,
  };
}

function readCurrentKeyboardState(): KeyboardState {
  const visible = typeof Keyboard.isVisible === "function" ? Keyboard.isVisible() : false;
  if (!visible) return makeClosedState(0);
  const metrics = typeof Keyboard.metrics === "function" ? Keyboard.metrics() : undefined;
  const { width, height } = readWindowBounds();
  const parsed = sanitizeKeyboardCoordinates(metrics, width, height, Platform.OS);
  if (parsed.kind === "shown") {
    if (parsed.height >= 120) lastValidDockedHeight = parsed.height;
    if (showSeqCounter === 0) {
      showSeqCounter = 1;
      lastShowSeqBumpAt = Date.now();
    }
    return {
      keyboardOpen: true,
      keyboardHeight: parsed.height,
      keyboardScreenY: parsed.screenY,
      showSeq: showSeqCounter,
      animationDuration: 0,
    };
  }
  return makeClosedState(0);
}

function statesEqual(a: KeyboardState, b: KeyboardState): boolean {
  return (
    a.keyboardOpen === b.keyboardOpen &&
    a.showSeq === b.showSeq &&
    Math.abs(a.keyboardHeight - b.keyboardHeight) < 0.5 &&
    Math.abs(a.keyboardScreenY - b.keyboardScreenY) < 0.5
  );
}

function commitState(next: KeyboardState) {
  if (statesEqual(currentState, next)) return;

  // Never call global `LayoutAnimation.configureNext` here: it leaks onto unrelated views
  // (tab bar, stack transitions, list items) and causes double-jumps. Each
  // `PocketKeyboardAvoidingView` animates only its own `paddingBottom` via Reanimated.
  currentState = next;
  for (const listener of [...subscribers]) {
    listener(currentState);
  }
}

function handleShowOrChange(e: KeyboardEvent, eventName: string) {
  if (eventName === "keyboardWillShow") {
    hiding = false;
  } else if (eventName === "keyboardDidShow" && isAnyInputFocused()) {
    hiding = false;
  } else if (hiding && (eventName === "keyboardWillChangeFrame" || eventName === "keyboardDidChangeFrame")) {
    // Ignore stray intermediate frame notifications emitted while iOS keyboard is mid-dismiss.
    return;
  }

  const { width: winW, height: winH } = readWindowBounds();
  const parsed = sanitizeKeyboardCoordinates(e?.endCoordinates, winW, winH, Platform.OS);
  const duration = resolveAnimationDuration(e?.duration);

  if (parsed.kind === "shown") {
    if (parsed.height >= 120) lastValidDockedHeight = parsed.height;
    lastShownAt = Date.now();
    const showSeq = nextShowSeqFor(eventName);
    commitState({
      keyboardOpen: true,
      keyboardHeight: parsed.height,
      keyboardScreenY: parsed.screenY,
      showSeq,
      animationDuration: duration,
    });
    return;
  }

  if (parsed.kind === "hidden") {
    commitState(makeClosedState(duration));
    return;
  }

  // `parsed.kind === "invalid"`: e.g. `CGRectZero` when `RCTKeyWindow()` is nil during iOS foreground switch.
  if (currentState.keyboardOpen && currentState.keyboardHeight > 0) {
    return;
  }
  if (
    (eventName === "keyboardWillShow" || eventName === "keyboardDidShow") &&
    lastValidDockedHeight > 0 &&
    winH > lastValidDockedHeight &&
    isAnyInputFocused()
  ) {
    lastShownAt = Date.now();
    const showSeq = nextShowSeqFor(eventName);
    commitState({
      keyboardOpen: true,
      keyboardHeight: lastValidDockedHeight,
      keyboardScreenY: winH - lastValidDockedHeight,
      showSeq,
      animationDuration: duration,
    });
  }
}

function handleHide(e: KeyboardEvent, eventName: "keyboardWillHide" | "keyboardDidHide") {
  hiding = eventName === "keyboardWillHide";
  commitState(makeClosedState(resolveAnimationDuration(e?.duration)));
}

function reconcileAfterForeground(activatedAt: number, settled: boolean) {
  const visible = typeof Keyboard.isVisible === "function" ? Keyboard.isVisible() : false;
  const focused = isAnyInputFocused();
  const metrics = typeof Keyboard.metrics === "function" ? Keyboard.metrics() : undefined;
  const { width: winW, height: winH } = readWindowBounds();

  if (!visible && (!focused || (settled && lastShownAt < activatedAt))) {
    hiding = false;
    commitState(makeClosedState(0));
    return;
  }

  if (visible && metrics) {
    const parsed = sanitizeKeyboardCoordinates(metrics, winW, winH, Platform.OS);
    if (parsed.kind === "shown") {
      hiding = false;
      if (parsed.height >= 120) lastValidDockedHeight = parsed.height;
      const showSeq = nextShowSeqFor("reconcile");
      commitState({
        keyboardOpen: true,
        keyboardHeight: parsed.height,
        keyboardScreenY: parsed.screenY,
        showSeq,
        animationDuration: 0,
      });
    } else if (parsed.kind === "hidden") {
      hiding = false;
      commitState(makeClosedState(0));
    } else if (
      focused &&
      !currentState.keyboardOpen &&
      lastValidDockedHeight > 0 &&
      winH > lastValidDockedHeight
    ) {
      hiding = false;
      const showSeq = nextShowSeqFor("reconcile");
      commitState({
        keyboardOpen: true,
        keyboardHeight: lastValidDockedHeight,
        keyboardScreenY: winH - lastValidDockedHeight,
        showSeq,
        animationDuration: 0,
      });
    }
  }
}

function getKeyboardSnapshot(): KeyboardState {
  if (!activeCleanup) {
    const next = readCurrentKeyboardState();
    if (!statesEqual(currentState, next)) {
      currentState = next;
    }
  }
  return currentState;
}

function ensureStarted() {
  if (activeCleanup) return;
  hiding = false;
  const initial = readCurrentKeyboardState();
  if (!statesEqual(currentState, initial)) {
    currentState = initial;
  }

  const kbSubs: EmitterSubscription[] =
    Platform.OS === "ios"
      ? [
          Keyboard.addListener("keyboardWillShow", (e) => handleShowOrChange(e, "keyboardWillShow")),
          Keyboard.addListener("keyboardWillChangeFrame", (e) => handleShowOrChange(e, "keyboardWillChangeFrame")),
          Keyboard.addListener("keyboardDidShow", (e) => handleShowOrChange(e, "keyboardDidShow")),
          Keyboard.addListener("keyboardDidChangeFrame", (e) => handleShowOrChange(e, "keyboardDidChangeFrame")),
          Keyboard.addListener("keyboardWillHide", (e) => handleHide(e, "keyboardWillHide")),
          Keyboard.addListener("keyboardDidHide", (e) => handleHide(e, "keyboardDidHide")),
        ]
      : [
          Keyboard.addListener("keyboardDidShow", (e) => handleShowOrChange(e, "keyboardDidShow")),
          Keyboard.addListener("keyboardDidHide", (e) => handleHide(e, "keyboardDidHide")),
        ];

  let prevAppState: string = AppState.currentState ?? "active";
  const appSub: NativeEventSubscription = AppState.addEventListener("change", (nextAppState) => {
    const wasInactive = prevAppState !== "active";
    prevAppState = nextAppState;
    if (nextAppState !== "active") {
      clearReconcileTimers();
      return;
    }
    if (!wasInactive) return;

    clearReconcileTimers();
    const activatedAt = Date.now();
    reconcileAfterForeground(activatedAt, false);
    reconcileTimers = [
      setTimeout(() => reconcileAfterForeground(activatedAt, false), 80),
      setTimeout(() => reconcileAfterForeground(activatedAt, true), 220),
    ];
  });

  const dimSub: NativeEventSubscription = Dimensions.addEventListener("change", ({ window }: { window: ScaledSize }) => {
    if (!currentState.keyboardOpen) return;
    const metrics = typeof Keyboard.metrics === "function" ? Keyboard.metrics() : undefined;
    if (metrics) {
      const parsed = sanitizeKeyboardCoordinates(metrics, window.width, window.height, Platform.OS);
      if (parsed.kind === "shown") {
        commitState({
          keyboardOpen: true,
          keyboardHeight: parsed.height,
          keyboardScreenY: parsed.screenY,
          showSeq: currentState.showSeq,
          animationDuration: 0,
        });
        return;
      }
      if (parsed.kind === "hidden") {
        commitState(makeClosedState(0));
        return;
      }
    }
    if (window.height > 0 && currentState.keyboardHeight > window.height * 0.82) {
      commitState(makeClosedState(0));
    }
  });

  activeCleanup = () => {
    clearReconcileTimers();
    hiding = false;
    for (const sub of kbSubs) sub.remove();
    appSub.remove();
    dimSub.remove();
    activeCleanup = null;
  };
}

function subscribeKeyboardStore(listener: KeyboardStateListener): () => void {
  subscribers.add(listener);
  ensureStarted();
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0 && activeCleanup) {
      activeCleanup();
    }
  };
}

/**
 * Tracks soft-keyboard visibility, height, screen-Y, open-session sequence, and animation duration
 * across foreground/background transitions, filtering out transient zero/off-screen coordinates
 * on iOS UIScene apps without triggering global `LayoutAnimation`.
 */
export function useKeyboardState(): KeyboardState {
  return useSyncExternalStore(subscribeKeyboardStore, getKeyboardSnapshot, getKeyboardSnapshot);
}
