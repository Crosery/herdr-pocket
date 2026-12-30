import * as RN from "react-native";

/**
 * Reactive viewport dimensions safe across both React Native runtime and minimal
 * Node TSX test stubs that omit `useWindowDimensions`.
 * Kept separate from `routerReadiness.ts` so pure router/subnav modules never pull
 * `react-native` into Node-only unit test graphs.
 */
export function useSafeWindowDimensions(): { width: number; height: number } {
  const hook = (RN as { useWindowDimensions?: () => { width: number; height: number } }).useWindowDimensions;
  if (typeof hook === "function") {
    return hook();
  }
  const dims = (RN as { Dimensions?: { get?: (k: string) => { width: number; height: number } } }).Dimensions;
  if (typeof dims?.get === "function") {
    const win = dims.get("window");
    if (win && typeof win.width === "number" && typeof win.height === "number") {
      return win;
    }
  }
  return { width: 390, height: 844 };
}
