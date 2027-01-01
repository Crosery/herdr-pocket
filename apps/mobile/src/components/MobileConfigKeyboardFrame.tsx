/**
 * Keyboard-avoidance flex shell and shared bottom-clearance hook for mobile config scroll screens.
 * Uses unconditional static ESM imports and top-level hooks matching `provider.tsx` / `voice.tsx`.
 */
import type { ReactNode } from "react";
import { Platform, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useHeaderHeight } from "expo-router/react-navigation";
import { solveMobileBottomBoundary } from "../lib/mobileBottomBoundary";
import { PocketKeyboardAvoidingView } from "./PocketKeyboardAvoidingView";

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
  const headerHeight = useHeaderHeight();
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
