import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import * as ExpoRouter from "expo-router";
import * as RN from "react-native";
import type { LayoutChangeEvent, ViewProps, ViewStyle } from "react-native";
const Platform = RN.Platform ?? ({ OS: "web" } as typeof RN.Platform);
const Dimensions = RN.Dimensions ?? ({ get: () => ({ width: 390, height: 844 }) } as unknown as typeof RN.Dimensions);
const Keyboard = RN.Keyboard ?? ({ dismiss: () => undefined } as unknown as typeof RN.Keyboard);
const useWindowDimensions = RN.useWindowDimensions ?? (() => ({ width: 390, height: 844 }));
const useIsFocused = ExpoRouter.useIsFocused ?? (() => true);
const View = RN.View ?? ("View" as unknown as typeof RN.View);
let useSafeAreaInsetsImpl: () => { top: number; bottom: number; left: number; right: number } = () => ({ top: 0, bottom: 0, left: 0, right: 0 });
try {
  if (typeof require === "function") {
    const sa = require("react-native-safe-area-context") as { useSafeAreaInsets?: typeof useSafeAreaInsetsImpl };
    if (typeof sa?.useSafeAreaInsets === "function") useSafeAreaInsetsImpl = sa.useSafeAreaInsets;
  }
} catch {
  // Minimal Node ESM test stubs without safe-area native module fall back to zero insets.
}
const useSafeAreaInsets = useSafeAreaInsetsImpl;
import {
  initialKeyboardFocusGuard,
  stepKeyboardFocusGuard,
  type KeyboardFocusGuardState,
  type RawKeyboardFrameLayout,
} from "../lib/keyboardMetrics";
import { IME_MEASURE_SETTLE_DELAY_MS, resolveAndroidImeAvoidance } from "../lib/keyboardAvoidance";
import { useKeyboardState } from "../lib/useKeyboardState";
import { useReducedMotionFlag } from "../theme/pocketMotion";
import * as tokensMod from "../theme/tokens";

type SharedNumLike = { value: number; set?: (next: number) => void };
type ReanimatedLike = {
  default?: { View?: ComponentType<ViewProps & { ref?: unknown }> };
  View?: ComponentType<ViewProps & { ref?: unknown }>;
  cancelAnimation?: (val: SharedNumLike) => void;
  useAnimatedStyle?: (fn: () => ViewStyle) => ViewStyle;
  useSharedValue?: (initial: number) => SharedNumLike;
  withTiming?: (toValue: number, cfg?: Record<string, unknown>) => number;
};

let reanimatedMod: ReanimatedLike | null = null;
try {
  if (typeof require === "function") {
    reanimatedMod = require("react-native-reanimated") as ReanimatedLike;
  }
} catch {
  reanimatedMod = null;
}

const AnimatedView = (reanimatedMod?.default?.View ?? reanimatedMod?.View ?? View) as ComponentType<ViewProps & { ref?: unknown }>;
const cancelAnimationImpl = reanimatedMod?.cancelAnimation ?? (() => undefined);
const withTimingImpl = reanimatedMod?.withTiming ?? ((toValue: number) => toValue);
const useAnimatedStyleImpl = reanimatedMod?.useAnimatedStyle ?? ((fn: () => ViewStyle) => fn());
const useSharedValueImpl =
  reanimatedMod?.useSharedValue ??
  ((initial: number): SharedNumLike => {
    const box = useRef<SharedNumLike | null>(null);
    if (!box.current) {
      box.current = {
        value: initial,
        set(next: number) {
          this.value = next;
        },
      };
    }
    return box.current;
  });

export interface PocketKeyboardAvoidingViewProps extends ViewProps {
  keyboardVerticalOffset?: number;
  enabled?: boolean;
  /** Set true when rendered inside a React Native `<Modal>` so screen focus gating is skipped. */
  insideModal?: boolean;
}

function framesClose(a: RawKeyboardFrameLayout | null, b: RawKeyboardFrameLayout): boolean {
  if (!a) return false;
  return (
    Math.abs(a.x - b.x) <= 0.5 &&
    Math.abs(a.y - b.y) <= 0.5 &&
    Math.abs(a.width - b.width) <= 0.5 &&
    Math.abs(a.height - b.height) <= 0.5
  );
}

function PocketKeyboardAvoidingInner({
  keyboardVerticalOffset = 0,
  enabled = true,
  active,
  skipStaleGuard,
  insideModal = false,
  style,
  children,
  onLayout,
  ...rest
}: Omit<PocketKeyboardAvoidingViewProps, "insideModal"> & {
  active: boolean;
  skipStaleGuard: boolean;
  insideModal?: boolean;
}) {
  const viewRef = useRef<unknown>(null);
  const [frame, setFrame] = useState<RawKeyboardFrameLayout | null>(null);
  const [windowFrame, setWindowFrame] = useState<RawKeyboardFrameLayout | null>(null);
  const kb = useKeyboardState();
  const reducedMotion = useReducedMotionFlag();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const screenHeight =
    Platform.OS === "ios"
      ? windowHeight
      : Math.max(windowHeight, Dimensions.get("screen").height || windowHeight);

  const guardRef = useRef<KeyboardFocusGuardState | null>(null);
  if (guardRef.current === null) {
    guardRef.current = initialKeyboardFocusGuard({
      active,
      skipStaleGuard,
      keyboardOpen: kb.keyboardOpen,
      showSeq: kb.showSeq,
    });
  }
  const guardResult = stepKeyboardFocusGuard(guardRef.current, {
    active,
    skipStaleGuard,
    keyboardOpen: kb.keyboardOpen,
    showSeq: kb.showSeq,
  });

  useLayoutEffect(() => {
    guardRef.current = guardResult.next;
    if (guardResult.shouldDismissStale) {
      Keyboard.dismiss();
    }
  }, [guardResult.next, guardResult.shouldDismissStale]);

  const measureSelfInWindow = useCallback(() => {
    const node = viewRef.current as
      | { measureInWindow?: (cb: (x: number, y: number, width: number, height: number) => void) => void }
      | null;
    if (!node || typeof node.measureInWindow !== "function") return;
    node.measureInWindow((x: number, y: number, width: number, height: number) => {
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        height <= 0 ||
        y < -2
      ) {
        return;
      }
      const next: RawKeyboardFrameLayout = { x, y, width, height };
      setWindowFrame((prev) => (framesClose(prev, next) ? prev : next));
    });
  }, []);

  const handleLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const next = e.nativeEvent.layout;
      setFrame((prev) => (framesClose(prev, next) ? prev : next));
      measureSelfInWindow();
      onLayout?.(e);
    },
    [measureSelfInWindow, onLayout],
  );

  useEffect(() => {
    if (!active) return;
    measureSelfInWindow();
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(measureSelfInWindow) : null;
    // Re-measure once Android adjustResize or Gboard frame transitions finish settling.
    const settleTimer =
      Platform.OS === "android"
        ? setTimeout(measureSelfInWindow, IME_MEASURE_SETTLE_DELAY_MS)
        : null;
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      if (settleTimer !== null) clearTimeout(settleTimer);
    };
  }, [active, insets.bottom, insets.top, kb.keyboardOpen, kb.keyboardHeight, kb.keyboardScreenY, kb.showSeq, windowHeight, measureSelfInWindow]);

  const avoidance =
    enabled && guardResult.allowPadding
      ? resolveAndroidImeAvoidance({
          platform: Platform.OS,
          frame,
          windowFrame,
          keyboard:
            kb.keyboardOpen && kb.keyboardHeight > 0
              ? { kind: "shown", screenY: kb.keyboardScreenY, height: kb.keyboardHeight }
              : { kind: "hidden" },
          keyboardVerticalOffset,
          windowHeight,
          screenHeight,
          bottomInset: Platform.OS === "android" ? insets.bottom : 0,
          insideModal,
        })
      : { effectiveFrame: windowFrame ?? frame, effectiveOffset: 0, paddingBottom: 0, alreadyResized: false };
  const bottomPadding = avoidance.paddingBottom;

  const pad = useSharedValueImpl(bottomPadding);
  const prevKbRef = useRef(kb);
  const prevActiveRef = useRef(active);

  useEffect(() => {
    const kbChanged = prevKbRef.current !== kb;
    const focusChanged = prevActiveRef.current !== active;
    prevKbRef.current = kb;
    prevActiveRef.current = active;

    if (
      Platform.OS === "ios" &&
      !reducedMotion &&
      active &&
      !focusChanged &&
      kbChanged &&
      kb.animationDuration > 16
    ) {
      const nextVal = withTimingImpl(bottomPadding, { duration: kb.animationDuration, easing: tokensMod.motion?.glide });
      if (typeof pad.set === "function") pad.set(nextVal);
      else pad.value = nextVal;
    } else {
      cancelAnimationImpl(pad);
      if (typeof pad.set === "function") pad.set(bottomPadding);
      else pad.value = bottomPadding;
    }
  }, [active, bottomPadding, kb, pad, reducedMotion]);

  useEffect(() => () => cancelAnimationImpl(pad), [pad]);

  const animStyle = useAnimatedStyleImpl(() => ({
    paddingBottom: pad.value,
  }));

  return (
    <AnimatedView
      ref={viewRef}
      collapsable={false}
      {...rest}
      onLayout={handleLayout}
      style={[style, animStyle]}
    >
      {children}
    </AnimatedView>
  );
}

function FocusedPocketKeyboardAvoiding(props: Omit<PocketKeyboardAvoidingViewProps, "insideModal">) {
  const focused = useIsFocused();
  return <PocketKeyboardAvoidingInner {...props} active={focused} skipStaleGuard={false} />;
}

/**
 * Drop-in replacement for React Native's `KeyboardAvoidingView` that validates native
 * keyboard frames against transient zero coordinates on iOS scene foreground transitions,
 * suppresses stale keyboards during back-navigation transitions, and smoothly animates
 * only its own bottom padding without leaking global `LayoutAnimation`.
 */
export function PocketKeyboardAvoidingView({ insideModal, ...rest }: PocketKeyboardAvoidingViewProps) {
  if (insideModal) {
    return <PocketKeyboardAvoidingInner {...rest} active skipStaleGuard insideModal />;
  }
  return <FocusedPocketKeyboardAvoiding {...rest} />;
}
