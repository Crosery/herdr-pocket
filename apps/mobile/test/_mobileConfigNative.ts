// Exercise the real keyboard frame, focus guard and bottom-boundary solver.
// Node supplies a focused handset with the IME closed, no navigation chrome,
// and immediately settled animations instead of a native UI thread.
export const headerSource = "export const useHeaderHeight = () => 0;";
export const configNative = {
  "expo-router/react-navigation": headerSource,
  "react-native-safe-area-context": `
    export const useSafeAreaInsets = () => ({ top: 0, bottom: 0, left: 0, right: 0 });
  `,
  "react-native-reanimated": `
    import { View } from "react-native";
    export default { View };
    export const Easing = { bezier: () => t => t };
    export const useSharedValue = value => ({ value, set(next) { this.value = next; } });
    export const useAnimatedStyle = style => style();
    export const withTiming = target => target;
    export function cancelAnimation() {}
  `,
};

export const keyboardSource = `
  globalThis.requestAnimationFrame ??= callback => setImmediate(() => callback(performance.now()));
  globalThis.cancelAnimationFrame ??= handle => clearImmediate(handle);
  const subscribeNative = () => ({ remove() {} });
  export const Keyboard = { isVisible: () => false, dismiss() {}, addListener: subscribeNative };
  export const AppState = { currentState: "active", addEventListener: subscribeNative };
  export const Dimensions = { get: () => ({ width: 390, height: 844 }), addEventListener: subscribeNative };
  export const useWindowDimensions = () => Dimensions.get("window");
`;
