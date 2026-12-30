import { useEffect, useState, type ComponentType } from "react";
import { View } from "react-native";
import type { PocketKeyboardAvoidingViewProps } from "./PocketKeyboardAvoidingView";

let cachedPocketKav: ComponentType<PocketKeyboardAvoidingViewProps> | null = null;
const pocketKavListeners = new Set<() => void>();

try {
  if (typeof require === "function") {
    const mod = require("./PocketKeyboardAvoidingView") as {
      PocketKeyboardAvoidingView?: ComponentType<PocketKeyboardAvoidingViewProps>;
    };
    if (mod?.PocketKeyboardAvoidingView) cachedPocketKav = mod.PocketKeyboardAvoidingView;
  }
} catch {
  /* Minimal RN test stubs without native Keyboard/Reanimated fall back safely. */
}

if (!cachedPocketKav) {
  void import("./PocketKeyboardAvoidingView")
    .then((mod) => {
      if (mod?.PocketKeyboardAvoidingView) {
        cachedPocketKav = mod.PocketKeyboardAvoidingView;
        for (const fn of pocketKavListeners) fn();
      }
    })
    .catch(() => undefined);
}

/**
 * Modal keyboard-avoidance wrapper that delegates synchronously to `PocketKeyboardAvoidingView`
 * in React Native runtime while avoiding a static top-level `react-native-reanimated` import
 * in Node unit test harnesses.
 */
export function PortalModalKeyboardFrame(props: PocketKeyboardAvoidingViewProps) {
  const [KavComp, setKavComp] = useState<ComponentType<PocketKeyboardAvoidingViewProps> | null>(() => cachedPocketKav);
  useEffect(() => {
    if (cachedPocketKav && KavComp !== cachedPocketKav) setKavComp(() => cachedPocketKav);
    const onReady = () => setKavComp(() => cachedPocketKav);
    pocketKavListeners.add(onReady);
    return () => {
      pocketKavListeners.delete(onReady);
    };
  }, [KavComp]);
  if (KavComp) return <KavComp {...props} />;
  return (
    <View style={props.style} testID={props.testID}>
      {props.children}
    </View>
  );
}
