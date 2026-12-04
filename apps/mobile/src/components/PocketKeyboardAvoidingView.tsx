import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useIsFocused } from "expo-router";
import { Keyboard, Platform, useWindowDimensions, type LayoutChangeEvent, type ViewProps } from "react-native";
import Animated, { cancelAnimation, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import {
  computeKeyboardAvoidingPadding,
  initialKeyboardFocusGuard,
  stepKeyboardFocusGuard,
  type KeyboardFocusGuardState,
  type RawKeyboardFrameLayout,
} from "../lib/keyboardMetrics";
import { useKeyboardState } from "../lib/useKeyboardState";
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
  style,
  children,
  onLayout,
  ...rest
}: Omit<PocketKeyboardAvoidingViewProps, "insideModal"> & { active: boolean; skipStaleGuard: boolean }) {
  const [frame, setFrame] = useState<RawKeyboardFrameLayout | null>(null);
  const kb = useKeyboardState();
  const { height: windowHeight } = useWindowDimensions();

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

  const handleLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const next = e.nativeEvent.layout;
      setFrame((prev) => (framesClose(prev, next) ? prev : next));
      onLayout?.(e);
    },
    [onLayout],
  );

  const bottomPadding =
    enabled && guardResult.allowPadding
      ? computeKeyboardAvoidingPadding({
          frame,
          keyboard:
            kb.keyboardOpen && kb.keyboardHeight > 0
              ? { kind: "shown", screenY: kb.keyboardScreenY, height: kb.keyboardHeight }
              : { kind: "hidden" },
          keyboardVerticalOffset,
          windowHeight,
        })
      : 0;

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
  }, [active, bottomPadding, kb, pad]);

  useEffect(() => () => cancelAnimation(pad), [pad]);

  const animStyle = useAnimatedStyle(() => ({
    paddingBottom: pad.value,
  }));

  return (
    <Animated.View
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
    return <PocketKeyboardAvoidingInner {...rest} active skipStaleGuard />;
  }
  return <FocusedPocketKeyboardAvoiding {...rest} />;
}
