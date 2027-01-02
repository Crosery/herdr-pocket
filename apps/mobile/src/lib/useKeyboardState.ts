import { useSyncExternalStore } from "react";
import * as RN from "react-native";
import type {
  EmitterSubscription,
  KeyboardEvent,
  NativeEventSubscription,
  ScaledSize,
} from "react-native";
const Platform = RN.Platform ?? ({ OS: "web" } as typeof RN.Platform);
const Dimensions = RN.Dimensions ?? ({ get: () => ({ width: 390, height: 844 }), addEventListener: () => ({ remove() {} }) } as unknown as typeof RN.Dimensions);
const Keyboard = RN.Keyboard ?? ({ addListener: () => ({ remove() {} }), metrics: () => undefined } as unknown as typeof RN.Keyboard);
const TextInput = RN.TextInput ?? ({ State: undefined } as unknown as typeof RN.TextInput);
import { sanitizeKeyboardCoordinates } from "./keyboardMetrics";
import { shouldIgnoreForeignKeyboardEvent } from "./keyboardAvoidance";
import { resolveKeyboardFrameTransition, resolveNextKeyboardShowSeq } from "./mobileKeyboardLayout";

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

/** Post-foreground fast keyboard reconcile delay (ms) after iOS/Android app resume. */
const FOREGROUND_RECONCILE_FAST_DELAY_MS = 80;
/** Post-foreground settle keyboard reconcile delay (ms) after iOS UIScene / IME animation finishes. */
const FOREGROUND_RECONCILE_SETTLE_DELAY_MS = 220;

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
let hidingSince = 0;
let hideSafetyTimer: ReturnType<typeof setTimeout> | null = null;
let activeCleanup: (() => void) | null = null;
let reconcileTimers: ReturnType<typeof setTimeout>[] = [];

function clearReconcileTimers() {
  for (const t of reconcileTimers) clearTimeout(t);
  reconcileTimers = [];
}

function clearHideSafetyTimer() {
  if (hideSafetyTimer !== null) {
    clearTimeout(hideSafetyTimer);
    hideSafetyTimer = null;
  }
}

function isAnyInputFocused(): boolean {
  try {
    return Boolean(TextInput.State?.currentlyFocusedInput?.());
  } catch {
    return false;
  }
}

function readWindowBounds(): { width: number; height: number; screenHeight: number } {
  const win = Dimensions.get("window");
  const scr = Dimensions.get("screen");
  const screenHeight =
    Platform.OS === "ios"
      ? win.height
      : Math.max(win.height, typeof scr?.height === "number" && Number.isFinite(scr.height) ? scr.height : win.height);
  return { width: win.width, height: win.height, screenHeight };
}

function resolveAnimationDuration(duration?: number): number {
  if (
    Platform.OS !== "ios" ||
    (RN.AppState?.currentState ?? "active") !== "active" ||
    typeof duration !== "number" ||
    !Number.isFinite(duration) ||
    duration <= 16
  ) {
    return 0;
  }
  return Math.min(450, Math.round(duration));
}

function nextShowSeqFor(eventName: string): number {
  const res = resolveNextKeyboardShowSeq({
    eventName,
    platform: Platform.OS,
    keyboardOpen: currentState.keyboardOpen,
    currentSeq: showSeqCounter,
    lastBumpAt: lastShowSeqBumpAt,
    now: Date.now(),
  });
  showSeqCounter = res.showSeq;
  lastShowSeqBumpAt = res.lastBumpAt;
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
  const { width, height, screenHeight } = readWindowBounds();
  const parsed = sanitizeKeyboardCoordinates(metrics, width, height, Platform.OS, screenHeight);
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

/**
 * Unlocks a freshly mounted screen's keyboard focus guard when the user explicitly focuses
 * an input on that screen while the soft keyboard is already visible (e.g., transitioning
 * directly from search into an agent chat composer on Android/iOS).
 */
export function bumpKeyboardShowSeq(): void {
  if (!currentState.keyboardOpen) return;
  showSeqCounter += 1;
  lastShowSeqBumpAt = Date.now();
  commitState({
    ...currentState,
    showSeq: showSeqCounter,
    animationDuration: 0,
  });
}

function handleShowOrChange(e: KeyboardEvent, eventName: string) {
  if (shouldIgnoreForeignKeyboardEvent(Platform.OS, e as KeyboardEvent & { isEventFromThisApp?: boolean })) {
    return;
  }
  const { width: winW, height: winH, screenHeight } = readWindowBounds();
  const parsed = sanitizeKeyboardCoordinates(e?.endCoordinates, winW, winH, Platform.OS, screenHeight);
  const visible = typeof Keyboard.isVisible === "function" ? Keyboard.isVisible() : undefined;
  const startCoordinates = e && "startCoordinates" in e ? e.startCoordinates : undefined;
  const transition = resolveKeyboardFrameTransition({
    eventName,
    platform: Platform.OS,
    now: Date.now(),
    startCoordinates,
    endCoordinates: e?.endCoordinates,
    parsed,
    anyInputFocused: isAnyInputFocused(),
    keyboardVisible: visible,
    prev: { hiding, hidingSince },
  });
  hiding = transition.next.hiding;
  hidingSince = transition.next.hidingSince;
  if (!hiding) clearHideSafetyTimer();
  if (transition.ignore) return;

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
  const effectiveH = Platform.OS === "ios" ? winH : screenHeight;
  if (
    (eventName === "keyboardWillShow" || eventName === "keyboardDidShow") &&
    lastValidDockedHeight > 0 &&
    effectiveH > lastValidDockedHeight &&
    isAnyInputFocused()
  ) {
    lastShownAt = Date.now();
    const showSeq = nextShowSeqFor(eventName);
    commitState({
      keyboardOpen: true,
      keyboardHeight: lastValidDockedHeight,
      keyboardScreenY: effectiveH - lastValidDockedHeight,
      showSeq,
      animationDuration: duration,
    });
  }
}

function handleHide(e: KeyboardEvent, eventName: "keyboardWillHide" | "keyboardDidHide") {
  clearHideSafetyTimer();
  if (eventName === "keyboardWillHide") {
    hiding = true;
    hidingSince = Date.now();
    // Safety recovery: if iOS interactive drag-cancel suppresses `keyboardDidHide`, reconcile
    // after the animation window so `hiding` can never deadlock the composer behind the IME.
    hideSafetyTimer = setTimeout(() => {
      hideSafetyTimer = null;
      if (!hiding) return;
      hiding = false;
      hidingSince = 0;
      const recovered = readCurrentKeyboardState();
      if (recovered.keyboardOpen && isAnyInputFocused()) {
        const showSeq = nextShowSeqFor("reconcile");
        commitState({ ...recovered, showSeq, animationDuration: 0 });
      }
    }, 500);
  } else {
    hiding = false;
    hidingSince = 0;
  }
  commitState(makeClosedState(resolveAnimationDuration(e?.duration)));
}

function reconcileAfterForeground(activatedAt: number, settled: boolean) {
  const visible = typeof Keyboard.isVisible === "function" ? Keyboard.isVisible() : false;
  const focused = isAnyInputFocused();
  const metrics = typeof Keyboard.metrics === "function" ? Keyboard.metrics() : undefined;
  const { width: winW, height: winH, screenHeight } = readWindowBounds();
  const effectiveH = Platform.OS === "ios" ? winH : screenHeight;

  if (!visible && (!focused || (settled && lastShownAt < activatedAt))) {
    hiding = false;
    hidingSince = 0;
    clearHideSafetyTimer();
    commitState(makeClosedState(0));
    return;
  }

  if (visible && metrics) {
    const parsed = sanitizeKeyboardCoordinates(metrics, winW, winH, Platform.OS, screenHeight);
    if (parsed.kind === "shown") {
      hiding = false;
      hidingSince = 0;
      clearHideSafetyTimer();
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
      hidingSince = 0;
      clearHideSafetyTimer();
      commitState(makeClosedState(0));
    } else if (
      focused &&
      !currentState.keyboardOpen &&
      lastValidDockedHeight > 0 &&
      effectiveH > lastValidDockedHeight
    ) {
      hiding = false;
      hidingSince = 0;
      clearHideSafetyTimer();
      const showSeq = nextShowSeqFor("reconcile");
      commitState({
        keyboardOpen: true,
        keyboardHeight: lastValidDockedHeight,
        keyboardScreenY: effectiveH - lastValidDockedHeight,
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
  hidingSince = 0;
  clearHideSafetyTimer();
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
          Keyboard.addListener("keyboardDidChangeFrame", (e) => handleShowOrChange(e, "keyboardDidChangeFrame")),
          Keyboard.addListener("keyboardDidHide", (e) => handleHide(e, "keyboardDidHide")),
        ];

  let prevAppState: string = RN.AppState?.currentState ?? "active";
  const appSub: NativeEventSubscription | undefined = RN.AppState?.addEventListener?.("change", (nextAppState) => {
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
      setTimeout(() => reconcileAfterForeground(activatedAt, false), FOREGROUND_RECONCILE_FAST_DELAY_MS),
      setTimeout(() => reconcileAfterForeground(activatedAt, true), FOREGROUND_RECONCILE_SETTLE_DELAY_MS),
    ];
  });

  const dimSub: NativeEventSubscription = Dimensions.addEventListener("change", ({ window, screen }: { window: ScaledSize; screen: ScaledSize }) => {
    if (!currentState.keyboardOpen) return;
    const screenH =
      Platform.OS === "ios"
        ? window.height
        : Math.max(window.height, typeof screen?.height === "number" && Number.isFinite(screen.height) ? screen.height : window.height);
    const metrics = typeof Keyboard.metrics === "function" ? Keyboard.metrics() : undefined;
    if (metrics) {
      const parsed = sanitizeKeyboardCoordinates(metrics, window.width, window.height, Platform.OS, screenH);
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
    if (screenH > 0 && currentState.keyboardHeight > screenH * 0.82) {
      commitState(makeClosedState(0));
    }
  });

  activeCleanup = () => {
    clearReconcileTimers();
    clearHideSafetyTimer();
    hiding = false;
    hidingSince = 0;
    for (const sub of kbSubs) sub.remove();
    appSub?.remove();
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
