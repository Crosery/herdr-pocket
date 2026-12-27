import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentRef } from "react";
import { useIsFocused } from "expo-router";
import { Dimensions, Keyboard, Platform, useWindowDimensions, type LayoutChangeEvent, type ViewProps } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { cancelAnimation, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import {
  initialKeyboardFocusGuard,
  stepKeyboardFocusGuard,
  type KeyboardFocusGuardState,
  type RawKeyboardFrameLayout,
} from "../lib/keyboardMetrics";
import { IME_MEASURE_SETTLE_DELAY_MS, resolveAndroidImeAvoidance } from "../lib/keyboardAvoidance";
import { useKeyboardState } from "../lib/useKeyboardState";
import { useReducedMotionFlag } from "../theme/pocketMotion";
import { motion } from "../theme/tokens";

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
  const viewRef = useRef<ComponentRef<typeof Animated.View>>(null);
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
    const raf = requestAnimationFrame(measureSelfInWindow);
    // Re-measure once Android adjustResize or Gboard frame transitions finish settling.
    const settleTimer =
      Platform.OS === "android"
        ? setTimeout(measureSelfInWindow, IME_MEASURE_SETTLE_DELAY_MS)
        : null;
    return () => {
      cancelAnimationFrame(raf);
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

  const pad = useSharedValue(bottomPadding);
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
      pad.set(withTiming(bottomPadding, { duration: kb.animationDuration, easing: motion.glide }));
    } else {
      cancelAnimation(pad);
      pad.set(bottomPadding);
    }
  }, [active, bottomPadding, kb, pad, reducedMotion]);

  useEffect(() => () => cancelAnimation(pad), [pad]);

  const animStyle = useAnimatedStyle(() => ({
    paddingBottom: pad.value,
  }));

  return (
    <Animated.View
      ref={viewRef}
      collapsable={false}
      {...rest}
      onLayout={handleLayout}
      style={[style, animStyle]}
    >
      {children}
    </Animated.View>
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
