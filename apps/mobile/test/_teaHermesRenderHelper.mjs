/**
 * ESM JSX/TSX runtime compilation, Hermes no-WebCrypto simulation, and interactive React Native
 * render harness for `p0-mobile-tea-hermes-crypto-and-ux.test.ts`.
 *
 * Uses static top-level Node imports so `.test.ts` files remain 100% free of dynamic `node:fs`
 * imports or `.tsx` source regexes.
 */
import nodeCrypto from "node:crypto";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

let hooksRegistered = false;
const loadedModuleTrace = [];
const capturedHandlers = new Map();
const capturedHandlersByLabel = new Map();
const capturedPressedStyles = new Map();
const sharedPayloads = [];
const routerPushes = [];
const routerReplaces = [];
let capturedBarcodeHandler = null;

export function createOsCsprngProvider(options = {}) {
  const { includeRandomUUID = true, mode = "pocket-native" } = options;
  const stats = { calls: 0, totalBytes: 0 };
  const provider =
    mode === "pocket-native"
      ? {
          randomBytes(length) {
            stats.calls += 1;
            stats.totalBytes += length;
            return nodeCrypto.randomBytes(length);
          },
        }
      : {
          getRandomValues(typedArray) {
            stats.calls += 1;
            stats.totalBytes += typedArray.byteLength;
            nodeCrypto.randomFillSync(typedArray);
            return typedArray;
          },
        };
  if (includeRandomUUID) {
    provider.randomUUID = () => nodeCrypto.randomUUID();
  }
  return { provider, stats };
}

const defaultBridge = createOsCsprngProvider({ mode: "pocket-native" });
globalThis.__teaHermesNativeModules = {
  PocketNative: defaultBridge.provider,
  ExpoCrypto: null,
};
globalThis.__teaHermesCapturedHandlers = capturedHandlers;
globalThis.__teaHermesCapturedHandlersByLabel = capturedHandlersByLabel;
globalThis.__teaHermesCapturedPressedStyles = capturedPressedStyles;
globalThis.__teaHermesSharedPayloads = sharedPayloads;
globalThis.__teaHermesRouterPushes = routerPushes;
globalThis.__teaHermesRouterReplaces = routerReplaces;
globalThis.__teaHermesSetBarcodeHandler = (fn) => {
  capturedBarcodeHandler = fn;
};

export function setHermesNativeCryptoProviders(providers) {
  globalThis.__teaHermesNativeModules = {
    PocketNative: providers?.PocketNative ?? null,
    ExpoCrypto: providers?.ExpoCrypto ?? null,
  };
}

export function getDefaultHermesCsprngStats() {
  return defaultBridge.stats;
}

export function getLoadedModuleTrace() {
  return [...loadedModuleTrace];
}

export function getSharedPayloads() {
  return [...sharedPayloads];
}

export function clearSharedPayloads() {
  sharedPayloads.length = 0;
}

export function getRouterPushes() {
  return [...routerPushes];
}

export function clearRouterPushes() {
  routerPushes.length = 0;
}

export function getRouterReplaces() {
  return [...routerReplaces];
}

export function clearRouterReplaces() {
  routerReplaces.length = 0;
}

export function getCapturedPressedStyle(testID) {
  return capturedPressedStyles.get(testID) ?? null;
}

export function triggerScannedBarcode(data) {
  if (typeof capturedBarcodeHandler !== "function") {
    throw new Error("No CameraView onBarcodeScanned handler captured");
  }
  capturedBarcodeHandler({ data });
}

/**
 * Temporarily shadows `globalThis.crypto` with `undefined` (matching React Native Hermes where
 * WebCrypto is absent), runs `fn`, and restores the exact original property descriptor in `finally`.
 */
export async function withShadowedGlobalCrypto(fn) {
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", {
    value: undefined,
    writable: true,
    configurable: true,
    enumerable: true,
  });
  try {
    return await fn();
  } finally {
    if (originalDesc) {
      Object.defineProperty(globalThis, "crypto", originalDesc);
    } else {
      delete globalThis.crypto;
    }
  }
}

/**
 * Uses the TypeScript AST parser to return the ordered list of static top-level import specifiers
 * for a file under `apps/mobile/`.
 */
export function getTopLevelImportSpecifiers(relPath) {
  const fileUrl = new URL(`../${relPath}`, import.meta.url);
  const src = fs.readFileSync(fileUrl, "utf8");
  const sf = ts.createSourceFile(fileURLToPath(fileUrl), src, ts.ScriptTarget.Latest, true);
  const specs = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      specs.push(stmt.moduleSpecifier.text);
    }
  }
  return specs;
}

const virtualModules = new Map([
  [
    "react-native",
    `
      import React from "react";
      function flattenStyle(style) {
        if (!style) return {};
        if (Array.isArray(style)) {
          return Object.assign({}, ...style.map(flattenStyle));
        }
        return typeof style === "object" ? style : {};
      }
      function cleanProps(props) {
        const out = {};
        if (props.testID) out["data-testid"] = props.testID;
        if (props.accessibilityRole) out["data-a11y-role"] = props.accessibilityRole;
        if (props.accessibilityLabel) out["data-a11y-label"] = props.accessibilityLabel;
        if (props.accessibilityHint) out["data-a11y-hint"] = props.accessibilityHint;
        if (props.accessibilityState && typeof props.accessibilityState.expanded === "boolean") {
          out["data-a11y-expanded"] = String(props.accessibilityState.expanded);
        }
        const resolvedStyle = typeof props.style === "function" ? props.style({ pressed: false }) : props.style;
        const flat = flattenStyle(resolvedStyle);
        if (typeof flat.backgroundColor === "string") out["data-bg"] = flat.backgroundColor;
        if (typeof flat.color === "string") out["data-color"] = flat.color;
        if (typeof flat.borderColor === "string") out["data-border"] = flat.borderColor;
        return out;
      }
      function makeBox(tag) {
        return React.forwardRef(function RnBox(props, _ref) {
          return React.createElement(tag, cleanProps(props), props.children);
        });
      }
      export const View = makeBox("div");
      export const ScrollView = makeBox("div");
      export const KeyboardAvoidingView = makeBox("div");
      export const SafeAreaView = makeBox("div");
      export const Text = makeBox("span");
      export const Pressable = React.forwardRef(function RnPressable(props, _ref) {
        if (typeof props.onPress === "function" && !props.disabled) {
          if (props.testID) globalThis.__teaHermesCapturedHandlers.set(props.testID, props.onPress);
          if (props.accessibilityLabel) {
            globalThis.__teaHermesCapturedHandlersByLabel.set(props.accessibilityLabel, props.onPress);
          }
        }
        if (props.testID && typeof props.style === "function") {
          globalThis.__teaHermesCapturedPressedStyles.set(props.testID, flattenStyle(props.style({ pressed: true })));
        }
        const ch = typeof props.children === "function" ? props.children({ pressed: false }) : props.children;
        return React.createElement("button", { type: "button", ...cleanProps(props) }, ch);
      });
      export const TouchableOpacity = Pressable;
      export const TextInput = React.forwardRef(function RnTextInput(props, _ref) {
        return React.createElement("input", {
          ...cleanProps(props),
          value: props.value ?? "",
          placeholder: props.placeholder ?? "",
          readOnly: true,
        });
      });
      export const Image = function RnImage(props) {
        const src = typeof props.source === "string" ? props.source : (props.source && typeof props.source === "object" ? props.source.uri ?? "" : "");
        return React.createElement("img", { ...cleanProps(props), "data-rn-image": "true", src });
      };
      Image.resolveAssetSource = (s) => (typeof s === "string" ? { uri: s } : s);
      export const FlatList = React.forwardRef(function RnFlatList(props, _ref) {
        const items = Array.isArray(props.data) ? props.data : [];
        if (items.length === 0) return React.createElement("div", cleanProps(props), props.ListEmptyComponent ?? null);
        return React.createElement(
          "div",
          cleanProps(props),
          items.map((item, idx) =>
            React.createElement("div", { key: props.keyExtractor ? props.keyExtractor(item, idx) : idx }, props.renderItem({ item, index: idx })),
          ),
        );
      });
      export const Modal = function RnModal(props) {
        if (!props.visible) return null;
        return React.createElement("div", { "data-rn-modal": "true", ...cleanProps(props) }, props.children);
      };
      export const RefreshControl = () => null;
      export const ActivityIndicator = () => React.createElement("span", { "data-rn-spinner": "true" });
      export const Keyboard = { dismiss() {}, addListener: () => ({ remove() {} }) };
      export const Platform = { OS: "android", select: (m) => m.android ?? m.default };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: flattenStyle, absoluteFillObject: {} };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }), addEventListener: () => ({ remove() {} }) };
      export function useWindowDimensions() { return { width: 390, height: 844, scale: 2, fontScale: 1 }; }
      export function useColorScheme() { return "light"; }
      export const Easing = { inOut: (x) => x, out: (x) => x, cubic: (t) => t, sin: (t) => t, linear: (t) => t };
      class AnimVal { constructor(v) { this._v = v; } setValue(v) { this._v = v; } stopAnimation() {} interpolate() { return this; } }
      export const Animated = {
        Value: AnimVal,
        View,
        Text,
        Image,
        multiply: (a) => a,
        timing: () => ({ start() {}, stop() {} }),
        spring: () => ({ start() {}, stop() {} }),
        sequence: () => ({ start() {}, stop() {} }),
        parallel: () => ({ start() {}, stop() {} }),
        loop: () => ({ start() {}, stop() {} }),
      };
      export const PanResponder = { create: () => ({ panHandlers: {} }) };
      export const BackHandler = { addEventListener: () => ({ remove() {} }) };
      export const Linking = { openURL: async () => {}, canOpenURL: async () => false, addEventListener: () => ({ remove() {} }), getInitialURL: async () => null };
      export const PixelRatio = { get: () => 2, roundToNearestPixel: (n) => Math.round(n) };
      export const LayoutAnimation = { configureNext() {}, Presets: { easeInEaseOut: {} } };
      export const StatusBar = { setBarStyle() {}, currentHeight: 0 };
      export const Alert = { alert() {} };
      export const Share = {
        share: async (payload) => {
          globalThis.__teaHermesSharedPayloads.push(payload);
          return { action: "sharedAction" };
        },
      };
      export const Switch = (props) => React.createElement("input", { type: "checkbox", checked: Boolean(props.value), readOnly: true });
      export const UIManager = { setLayoutAnimationEnabledExperimental() {} };
      export const InteractionManager = { runAfterInteractions: (cb) => { cb?.(); return { cancel() {} }; } };
      export const I18nManager = { isRTL: false };
    `,
  ],
  [
    "react-native-paper",
    `
      import React from "react";
      export function Text(props) {
        const out = {};
        if (props.testID) out["data-testid"] = props.testID;
        if (props.style && typeof props.style === "object" && typeof props.style.color === "string") {
          out["data-color"] = props.style.color;
        }
        return React.createElement("span", out, props.children);
      }
      export function PaperProvider({ children }) { return children; }
      export const MD3DarkTheme = { colors: {}, fonts: {} };
      export const MD3LightTheme = { colors: {}, fonts: {} };
    `,
  ],
  [
    "@expo/vector-icons",
    `
      import React from "react";
      export function MaterialCommunityIcons(props) {
        return React.createElement("span", { "data-icon": props.name });
      }
    `,
  ],
  [
    "expo-clipboard",
    `export async function setStringAsync() {} export async function getStringAsync() { return ""; }`,
  ],
  [
    "expo-haptics",
    `
      export async function selectionAsync() {}
      export async function notificationAsync() {}
      export const NotificationFeedbackType = { Success: "success", Warning: "warning", Error: "error" };
    `,
  ],
  [
    "expo-router",
    `
      export const router = {
        push(target) { globalThis.__teaHermesRouterPushes.push(target); },
        replace(target) { globalThis.__teaHermesRouterReplaces.push(target); },
        back() {},
        canGoBack() { return true; },
      };
      export function useFocusEffect() {}
      export function useIsFocused() { return true; }
    `,
  ],
  [
    "expo-camera",
    `
      import React from "react";
      export function useCameraPermissions() {
        return [{ granted: true, canAskAgain: true }, async () => ({ granted: true })];
      }
      export function CameraView(props) {
        if (typeof props.onBarcodeScanned === "function") {
          globalThis.__teaHermesSetBarcodeHandler(props.onBarcodeScanned);
        }
        return React.createElement("div", { "data-camera-view": "true" }, props.children);
      }
    `,
  ],
  ["expo-system-ui", `export async function setBackgroundColorAsync() {}`],
  [
    "expo-linear-gradient",
    `
      import React from "react";
      export function LinearGradient({ children }) { return React.createElement("div", null, children); }
    `,
  ],
  [
    "react-native-safe-area-context",
    `export function useSafeAreaInsets() { return { top: 0, bottom: 0, left: 0, right: 0 }; }`,
  ],
  [
    "react-native-svg",
    `
      import React from "react";
      const El = ({ children }) => React.createElement("svg", null, children);
      export default El;
      export const Circle = El;
      export const Defs = El;
      export const Ellipse = El;
      export const G = El;
      export const LinearGradient = El;
      export const Path = El;
      export const Rect = El;
      export const Stop = El;
      export const SvgXml = El;
    `,
  ],
  [
    "react-native-reanimated",
    `
      import React from "react";
      export const Easing = { bezier: () => (t) => t, inOut: (x) => x, sin: (t) => t };
      export function useSharedValue(v) { return { value: v }; }
      export function useAnimatedStyle() { return {}; }
      export function withTiming(v) { return v; }
      export function withSpring(v) { return v; }
      export function withSequence(...args) { return args[0]; }
      export function withRepeat(v) { return v; }
      export function withDelay(_d, v) { return v; }
      export function cancelAnimation() {}
      export const FadeInDown = { duration: () => ({}) };
      export const FadeOut = { duration: () => ({}) };
      export default { View: ({ children }) => React.createElement("div", null, children) };
    `,
  ],
  [
    "@react-native-async-storage/async-storage",
    `
      const mem = new Map();
      export default {
        getItem: async (k) => mem.get(k) ?? null,
        setItem: async (k, v) => { mem.set(k, v); },
        removeItem: async (k) => { mem.delete(k); },
      };
    `,
  ],
  [
    "expo-secure-store",
    `
      const store = globalThis.__teaHermesSecureStore;
      export async function getItemAsync(k) {
        if (k === "herdr-pocket.device-token") return "tok_tea_hermes_test";
        return store.get(k) ?? null;
      }
      export async function setItemAsync(k, v) { store.set(k, v); }
      export async function deleteItemAsync(k) { store.delete(k); }
    `,
  ],
  ["expo-constants", `export default { expoConfig: { version: "0.3.46-beta.4" } };`],
  [
    "expo",
    `
      export function requireOptionalNativeModule(name) {
        return globalThis.__teaHermesNativeModules?.[name] ?? null;
      }
      export function requireNativeViewManager() { return null; }
    `,
  ],
  [
    "zustand",
    `
      function createImpl(initializer) {
        let state;
        const listeners = new Set();
        const getState = () => state;
        const setState = (partial, replace) => {
          const next = typeof partial === "function" ? partial(state) : partial;
          if (next === state) return;
          const prev = state;
          state = replace ? next : Object.assign({}, state, next);
          for (const l of listeners) l(state, prev);
        };
        const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
        const api = { getState, setState, subscribe };
        state = initializer(setState, getState, api);
        const useStore = (selector) => (typeof selector === "function" ? selector(state) : state);
        Object.assign(useStore, api);
        return useStore;
      }
      export function create(initializer) {
        return typeof initializer === "function" ? createImpl(initializer) : (fn) => createImpl(fn);
      }
    `,
  ],
  [
    "zustand/middleware",
    `
      export function createJSONStorage(fn) { return fn(); }
      export function persist(initializer) {
        return (set, get, api) => initializer(set, get, api);
      }
    `,
  ],
]);

export function registerMobileTeaHermesHooks() {
  if (hooksRegistered) return;
  hooksRegistered = true;

  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  globalThis.__teaHermesSecureStore = new Map();

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: protoUrl, shortCircuit: true };
      }
      if (specifier.endsWith("/modules/pocket-native") || specifier.endsWith("modules/pocket-native")) {
        return { url: "virtual-tea-hermes:pocket-native", shortCircuit: true };
      }
      if (virtualModules.has(specifier)) {
        return { url: `virtual-tea-hermes:${encodeURIComponent(specifier)}`, shortCircuit: true };
      }
      if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
        const base = new URL(specifier, context.parentURL);
        const candidates = [
          base.href,
          `${base.href}.ts`,
          `${base.href}.tsx`,
          `${base.href}/index.ts`,
          `${base.href}/index.tsx`,
        ];
        for (const candidate of candidates) {
          try {
            if (fs.existsSync(fileURLToPath(new URL(candidate)))) {
              return { url: candidate, shortCircuit: true };
            }
          } catch {
            // Try next candidate
          }
        }
      }
      if (context.parentURL?.startsWith("virtual-tea-hermes:")) {
        return nextResolve(specifier, { ...context, parentURL: import.meta.url });
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.includes("cryptoPolyfill.ts") || url.includes("packages/protocol/src/index.ts")) {
        loadedModuleTrace.push(url);
      }
      if (url === "virtual-tea-hermes:pocket-native") {
        return {
          format: "module",
          source: "export const PocketAnimatedImageView = null; export const PocketNative = null;",
          shortCircuit: true,
        };
      }
      if (url.startsWith("virtual-tea-hermes:")) {
        const key = decodeURIComponent(url.slice("virtual-tea-hermes:".length));
        return { format: "module", source: virtualModules.get(key) ?? "", shortCircuit: true };
      }
      if (
        url.startsWith("file:") &&
        (url.endsWith(".tsx") || (url.endsWith(".ts") && url.includes("/apps/mobile/src/")))
      ) {
        const raw = fs.readFileSync(new URL(url), "utf8");
        const { outputText } = ts.transpileModule(raw, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
          },
        });
        const rewritten = outputText.replace(
          /require\(\s*["']([^"']+\.(?:webp|png|jpg|jpeg|gif))["']\s*\)/g,
          (_m, relAsset) => JSON.stringify(relAsset),
        );
        return { format: "module", source: rewritten, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

export function renderThemedMobileTeaHouse(ThemeRoot, MobileTeaHouseView, props) {
  capturedHandlers.clear();
  capturedHandlersByLabel.clear();
  capturedPressedStyles.clear();
  capturedBarcodeHandler = null;
  return renderToStaticMarkup(
    React.createElement(ThemeRoot, null, React.createElement(MobileTeaHouseView, props)),
  );
}

/**
 * Invokes the real `onPress` handler captured from a rendered `Pressable` by `testID`.
 */
export async function clickRenderedTestId(testID) {
  const handler = capturedHandlers.get(testID);
  if (typeof handler !== "function") {
    throw new Error(`No enabled Pressable onPress handler captured for testID="${testID}"`);
  }
  await handler({ stopPropagation() {} });
}

/**
 * Invokes the real `onPress` handler captured from a rendered `Pressable` by `accessibilityLabel`.
 */
export async function clickRenderedLabel(label) {
  const handler = capturedHandlersByLabel.get(label);
  if (typeof handler !== "function") {
    throw new Error(`No enabled Pressable onPress handler captured for accessibilityLabel="${label}"`);
  }
  await handler({ stopPropagation() {} });
}

export function hasCapturedHandler(testID) {
  return typeof capturedHandlers.get(testID) === "function";
}
