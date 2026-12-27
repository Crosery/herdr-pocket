/**
 * React hook wrapper over `solveMobileBottomBoundary` reading live window height,
 * safe-area insets, and soft-keyboard coordinates in ONE unified window-Y coordinate frame.
 */
import { useMemo } from "react";
import { Dimensions, Platform, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  solveMobileBottomBoundary,
  type MobileBottomBoundaryResult,
  type MobileTabBarMode,
} from "./mobileBottomBoundary";
import { useKeyboardState } from "./useKeyboardState";

export interface UseMobileBottomBoundaryOptions {
  tabBarMode: MobileTabBarMode;
  keyboardConsumedByAncestor: boolean;
  /** Pass `focused` on tab screens so background tabs ignore keyboard frames. Defaults to true. */
  active?: boolean;
  headerHeight?: number;
  composerHeight?: number;
  queueStripHeight?: number;
  waitingCardHeight?: number;
}

export function useMobileBottomBoundary(
  opts: UseMobileBottomBoundaryOptions,
): MobileBottomBoundaryResult {
  const { height: winHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { keyboardOpen, keyboardHeight, keyboardScreenY } = useKeyboardState();
  const active = opts.active !== false;
  const screenHeight =
    Platform.OS === "ios"
      ? winHeight
      : Math.max(winHeight, Dimensions.get("screen")?.height || winHeight);

  return useMemo(
    () =>
      solveMobileBottomBoundary({
        platform: Platform.OS === "ios" ? "ios" : Platform.OS === "android" ? "android" : "web",
        windowHeight: winHeight,
        screenHeight,
        safeBottomInset: insets.bottom,
        tabBarMode: opts.tabBarMode,
        keyboardOpen: active && keyboardOpen,
        keyboardHeight,
        keyboardScreenY,
        keyboardConsumedByAncestor: opts.keyboardConsumedByAncestor,
        headerHeight: opts.headerHeight,
        composerHeight: opts.composerHeight,
        queueStripHeight: opts.queueStripHeight,
        waitingCardHeight: opts.waitingCardHeight,
      }),
    [
      active,
      insets.bottom,
      keyboardHeight,
      keyboardOpen,
      keyboardScreenY,
      opts.composerHeight,
      opts.headerHeight,
      opts.keyboardConsumedByAncestor,
      opts.queueStripHeight,
      opts.tabBarMode,
      opts.waitingCardHeight,
      screenHeight,
      winHeight,
    ],
  );
}
