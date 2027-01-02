/**
 * Keyboard-avoidance flex shell and shared bottom-clearance hook for mobile config scroll screens.
 * Uses unconditional static ESM imports and top-level hooks matching `provider.tsx` / `voice.tsx`.
 */
import type { ReactNode } from "react";
import * as RN from "react-native";
import type { StyleProp, ViewStyle } from "react-native";
import { solveMobileBottomBoundary } from "../lib/mobileBottomBoundary";
import { PocketKeyboardAvoidingView } from "./PocketKeyboardAvoidingView";

const Platform = RN.Platform ?? ({ OS: "web" } as typeof RN.Platform);
const useWindowDimensions = RN.useWindowDimensions ?? (() => ({ width: 390, height: 844 }));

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

let useHeaderHeightImpl: () => number = () => 0;
try {
  if (typeof require === "function") {
    const navMod = require("expo-router/react-navigation") as { useHeaderHeight?: () => number };
    if (typeof navMod?.useHeaderHeight === "function") useHeaderHeightImpl = navMod.useHeaderHeight;
  }
} catch {
  // Minimal Node ESM test stubs without react-navigation fall back to 0 header height.
}

export const CONFIG_SCROLL_FRAME_STYLE: ViewStyle = {
  flex: 1,
  minHeight: 0,
};

/**
 * Computes single-source-of-truth ScrollView `contentContainerStyle.paddingBottom` for pushed
 * config screens (`tabBarMode: "none"`). On iOS, `contentInsetAdjustmentBehavior="automatic"`
 * already consumes the Home Indicator inset, so passing `safeBottomInset: 0` avoids double padding.
 */
export function useConfigScrollBottomPad(): number {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const platform = Platform.OS === "ios" ? "ios" : Platform.OS === "android" ? "android" : "web";
  return solveMobileBottomBoundary({
    platform,
    windowHeight: height,
    safeBottomInset: Platform.OS === "ios" ? 0 : insets.bottom,
    tabBarMode: "none",
    keyboardOpen: false,
    keyboardHeight: 0,
    keyboardConsumedByAncestor: true,
  }).listTailPadding;
}

export interface MobileConfigKeyboardFrameProps {
  testID?: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

export function MobileConfigKeyboardFrame({
  testID,
  style,
  children,
}: MobileConfigKeyboardFrameProps) {
  const headerHeight = useHeaderHeightImpl();
  return (
    <PocketKeyboardAvoidingView
      testID={testID}
      style={[CONFIG_SCROLL_FRAME_STYLE, style]}
      keyboardVerticalOffset={headerHeight}
    >
      {children}
    </PocketKeyboardAvoidingView>
  );
}
