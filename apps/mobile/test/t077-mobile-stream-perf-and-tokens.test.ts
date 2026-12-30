/**
 * Permanent real-runtime & compiled-component regression suite covering:
 * 1. Dual-spinner deduplication across Assistant (`isAssistantTailLive` + `hasFloatingStatusActive`)
 *    and Agent Chat (`findActiveInlineTraceTailRow` skipping queued/pending sends).
 * 2. Transient `not_found` session-stream recovery (`SocketLink` auto-resubscribe on host online +
 *    bounded `planTransientNotFoundRetry`) and cross-account 16MiB SWR cache server-scope isolation
 *    + `stopLink()` full wipe.
 * 3. `AssistantScreen` streaming render isolation (`React.memo` on `ExperimentalAssistantHub`,
 *    sinking `items` subscription into `AssistantChatBody`) plus T-05 single phone entry button
 *    and reactive onboarding phone launch while `/` is already focused.
 * 4. Dark-mode WCAG AA contrast (`faint` & `syntax.comment >= 4.5:1`), `ExpSheet` opaque surface
 *    fallback, and `custom-upload` + `hairTintHex` rendering in `ProductBrandAvatar`/`LiveDynamicAvatar`.
 * 5. In-place 「重试」 & 「换模型重试」 for failed / stopped / 429 / unverified replies across
 *    Collaboration Direct/Group Rooms (`POST botRoomRetryPath(roomId)` locked Relay contract,
 *    409 idempotency, 404/405 safe prefill without duplicate user bubbles), Main Assistant, and Agent Chat.
 * 6. Cross-calendar-day date dividers (`今天` / `昨天` / `12月28日` / `YYYY年M月D日`) across all 3 timelines.
 * 7. Fluid Motion invariants (trigger-origin spring, mid-flight rapid reverse interruption with zero jump,
 *    forward vs back shared-axis direction, reduced-motion equivalence, zero video/GIF progress media).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, AssistantItem, ConvEvent } from "@herdr-pocket/protocol";
import type { BotRoomMessage, BotRoomRecord } from "../src/lib/mobileBotCollaborationClient";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualZustandMiddlewareSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_T077_P0_PERF_HOST__";
const STATE_KEY = "__HP_T077_P0_PERF_STATE__";

if (typeof globalThis.requestAnimationFrame !== "function") {
  (globalThis as unknown as { requestAnimationFrame: (cb: (t: number) => void) => ReturnType<typeof setTimeout> }).requestAnimationFrame = (cb) => {
    const t = setTimeout(() => cb(Date.now()), 0);
    (t as { unref?: () => void }).unref?.();
    return t;
  };
}
if (typeof globalThis.cancelAnimationFrame !== "function") {
  (globalThis as unknown as { cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => void }).cancelAnimationFrame = (id) => clearTimeout(id);
}

const host = createInteractiveReactHost();
const rtState = {
  reducedMotion: false,
  keyboardOpen: false,
  keyboardHeight: 0,
  hapticCalls: 0,
  copiedTexts: [] as string[],
  selectorCallsByComponent: new Map<string, number>(),
  currentRenderComponent: "",
  queryData: undefined as { events?: ConvEvent[]; more?: boolean; sessionKey?: string } | undefined,
  routerPushes: [] as string[],
  routerNavigates: [] as string[],
  assistantSelectorsSeen: [] as Array<(s: unknown) => unknown>,
};

(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[STATE_KEY] = rtState;

const reactSource = `
const H = () => globalThis[${JSON.stringify(HOST_KEY)}];
export function useState(init) { return H().useState(init); }
export function useRef(init) { return H().useRef(init); }
export function useCallback(fn) { return fn; }
export function useMemo(fn) { return fn(); }
export function useEffect(fn, deps) { return H().useEffect(fn, deps); }
export function useLayoutEffect(fn, deps) { return H().useEffect(fn, deps); }
let uidSeq = 0;
export function useId() { return "uid-" + (++uidSeq); }
export function useDeferredValue(v) { return v; }
export function useTransition() { return [false, (fn) => fn?.()]; }
export function startTransition(fn) { fn?.(); }
export function isValidElement(x) { return Boolean(x && typeof x === "object" && x.$$type === "el"); }
export function cloneElement(el, props, ...children) { return createElement(el.type, { ...(el.props || {}), ...(props || {}) }, ...(children.length ? children : [el.props?.children])); }
export class Component { constructor(props) { this.props = props; this.state = {}; } setState(p) { Object.assign(this.state, typeof p === "function" ? p(this.state, this.props) : p); } }
export class PureComponent extends Component {}
export const Children = { toArray: (c) => (Array.isArray(c) ? c.flat() : c == null ? [] : [c]) };
export function useSyncExternalStore(_sub, getSnapshot) { return getSnapshot(); }
export function createContext(defaultValue) {
  const ctx = { _currentValue: defaultValue };
  ctx.Provider = ({ value, children }) => {
    const prev = ctx._currentValue;
    ctx._currentValue = value;
    const Restore = () => { ctx._currentValue = prev; return null; };
    return createElement(Fragment, null, children, createElement(Restore, {}));
  };
  return ctx;
}
export function useContext(ctx) { return ctx ? ctx._currentValue : undefined; }
export function memo(c, cmp) {
  try { Object.defineProperty(c, "__hpMemo", { value: true, configurable: true }); } catch {}
  try { Object.defineProperty(c, "__hpMemoCompare", { value: cmp ?? null, configurable: true }); } catch {}
  return c;
}
export function forwardRef(fn) { return function Forwarded(props) { return fn(props, props?.ref ?? null); }; }
export const Fragment = Symbol.for("react.fragment");
export function createElement(type, props, ...children) {
  const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
  return { $$type: "el", type, props: { ...(props || {}), ...(flat !== undefined ? { children: flat } : {}) } };
}
export default { useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect, useSyncExternalStore, createContext, useContext, memo, forwardRef, Fragment, createElement };
`;

const zustandSource = `
const st = globalThis[${JSON.stringify(STATE_KEY)}];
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
  const useStore = (selector) => {
    if (typeof selector === "function" && st.currentRenderComponent === "AssistantScreen" && state && Array.isArray(state.items) && "busy" in state && "reminders" in state) {
      st.assistantSelectorsSeen.push(selector);
    }
    return typeof selector === "function" ? selector(state) : state;
  };
  Object.assign(useStore, api);
  return useStore;
}
export function create(initializer) {
  return typeof initializer === "function" ? createImpl(initializer) : createImpl;
}
`;

const rnSource = `
import { createElement } from "react";
const st = globalThis[${JSON.stringify(STATE_KEY)}];
export const Platform = { OS: "ios", Version: "18.0", select: (o) => o?.ios ?? o?.default, constants: {} };
export const StyleSheet = { hairlineWidth: 1, absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }, create: (s) => s, flatten: (s) => Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : (s || {}) };
export const Dimensions = { get: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }) };
export const useWindowDimensions = () => ({ width: 390, height: 844, scale: 3, fontScale: 1 });
export const useColorScheme = () => "dark";
export const PixelRatio = { get: () => 3, roundToNearestPixel: (n) => Math.round(n) };
export const Appearance = { getColorScheme: () => "dark", addChangeListener: () => ({ remove() {} }) };
export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
export const Keyboard = { dismiss: () => {}, addListener: () => ({ remove() {} }) };
export const Linking = { openURL: async () => true, canOpenURL: async () => true, getInitialURL: async () => null, addEventListener: () => ({ remove() {} }) };
export const AccessibilityInfo = { isReduceMotionEnabled: async () => st.reducedMotion, addEventListener: () => ({ remove() {} }) };
export const InteractionManager = { runAfterInteractions: (cb) => { cb?.(); return { cancel() {} }; } };
export const PanResponder = { create: (h) => ({ panHandlers: h || {} }) };
export const LayoutAnimation = { configureNext: () => {}, Presets: { easeInEaseOut: {} } };
export const Easing = { linear: (v) => v, inOut: (f) => f, out: (f) => f, cubic: (v) => v, quad: (v) => v, sin: (v) => v, bezier: () => (v) => v };
const makeComp = (name) => function RNComp(props) { return createElement(name, props, props?.children); };
export const Alert = { alert: () => {} };
export const Share = { share: async () => ({ action: "dismissedAction" }) };
export const StatusBar = makeComp("StatusBar");
export const Switch = makeComp("Switch");
export const TouchableOpacity = makeComp("TouchableOpacity");
export const TouchableWithoutFeedback = makeComp("TouchableWithoutFeedback");
export const SafeAreaView = makeComp("SafeAreaView");
export const SectionList = makeComp("SectionList");
export const View = makeComp("View");
export const Text = makeComp("Text");
export const Image = makeComp("Image");
export const TextInput = makeComp("TextInput");
export const ScrollView = makeComp("ScrollView");
export const KeyboardAvoidingView = makeComp("KeyboardAvoidingView");
export const Modal = function Modal(props) { return props?.visible === false ? null : createElement("Modal", props, props?.children); };
export const RefreshControl = makeComp("RefreshControl");
export const ActivityIndicator = makeComp("ActivityIndicator");
export const Pressable = function Pressable(props) {
  const style = typeof props?.style === "function" ? props.style({ pressed: false }) : props?.style;
  const children = typeof props?.children === "function" ? props.children({ pressed: false }) : props?.children;
  return createElement("Pressable", { ...props, style }, children);
};
export const FlatList = function FlatList(props) {
  const data = Array.isArray(props?.data) ? props.data : [];
  const header = props?.ListHeaderComponent
    ? (typeof props.ListHeaderComponent === "function" ? createElement(props.ListHeaderComponent, {}) : props.ListHeaderComponent)
    : null;
  const footer = props?.ListFooterComponent
    ? (typeof props.ListFooterComponent === "function" ? createElement(props.ListFooterComponent, {}) : props.ListFooterComponent)
    : null;
  const items = data.map((item, index) => {
    const key = props?.keyExtractor ? props.keyExtractor(item, index) : String(index);
    return createElement("FlatListItem", { key }, props?.renderItem ? props.renderItem({ item, index }) : null);
  });
  return createElement("FlatList", { ...props, data }, header, ...items, footer);
};
class AnimVal {
  constructor(v) { this._v = v; }
  setValue(v) { this._v = v; }
  stopAnimation() {}
  interpolate(cfg) { return this._v >= 1 ? cfg?.outputRange?.[1] ?? 1 : cfg?.outputRange?.[0] ?? 0; }
}
export const Animated = {
  Value: AnimVal,
  View: makeComp("AnimatedView"),
  Text: makeComp("AnimatedText"),
  timing: (v, cfg) => ({ start: (cb) => { v?.setValue?.(cfg?.toValue); cb?.({ finished: true }); }, stop: () => {} }),
  spring: (v, cfg) => ({ start: (cb) => { v?.setValue?.(cfg?.toValue); cb?.({ finished: true }); }, stop: () => {} }),
  delay: () => ({ start: (cb) => cb?.({ finished: true }), stop: () => {} }),
  sequence: () => ({ start: (cb) => cb?.({ finished: true }), stop: () => {} }),
  parallel: () => ({ start: (cb) => cb?.({ finished: true }), stop: () => {} }),
  stagger: () => ({ start: (cb) => cb?.({ finished: true }), stop: () => {} }),
  loop: () => ({ start: () => {}, stop: () => {} }),
};
export default { Platform, StyleSheet, Dimensions, useWindowDimensions, useColorScheme, PixelRatio, Appearance, AppState, Keyboard, Linking, AccessibilityInfo, InteractionManager, PanResponder, LayoutAnimation, Easing, View, Text, Image, TextInput, ScrollView, KeyboardAvoidingView, Modal, RefreshControl, ActivityIndicator, Pressable, FlatList, Animated };
`;

const paperSource = `
import { createElement, Fragment } from "react";
export const Text = (props) => createElement("Text", props, props?.children);
export const Button = (props) => createElement("Pressable", props, props?.children);
export const Portal = ({ children }) => createElement(Fragment, null, children);
export const Provider = ({ children }) => createElement(Fragment, null, children);
export const ActivityIndicator = (props) => createElement("ActivityIndicator", props);
export const IconButton = (props) => createElement("Pressable", props);
export const Surface = (props) => createElement("View", props, props?.children);
export const Divider = (props) => createElement("View", props);
export const Chip = (props) => createElement("Pressable", props, props?.children);
export const Dialog = Object.assign((props) => props?.visible ? createElement("View", props, props?.children) : null, {
  Title: (p) => createElement("Text", p, p?.children),
  Content: (p) => createElement("View", p, p?.children),
  Actions: (p) => createElement("View", p, p?.children),
});
export const Modal = (props) => props?.visible ? createElement("View", props, props?.children) : null;
export const MD3DarkTheme = { colors: {} };
export const MD3LightTheme = { colors: {} };
export default { Text, Button, Portal, Provider, ActivityIndicator, IconButton, Surface, Divider, Chip, Dialog, Modal, MD3DarkTheme, MD3LightTheme };
`;

const reanimatedSource = `
import { createElement } from "react";
const View = (props) => createElement("AnimatedView", props, props?.children);
export const useReducedMotion = () => globalThis[${JSON.stringify(STATE_KEY)}].reducedMotion;
export const useSharedValue = (v) => ({ value: v, get: () => v, set: () => {} });
export const useAnimatedStyle = (fn) => (typeof fn === "function" ? fn() : {});
export const useDerivedValue = (fn) => ({ value: typeof fn === "function" ? fn() : 0 });
export const withTiming = (v) => v;
export const withSpring = (v) => v;
export const withRepeat = (v) => v;
export const withSequence = (...vals) => vals[vals.length - 1];
export const withDelay = (_d, v) => v;
export const cancelAnimation = () => {};
export const runOnJS = (fn) => fn;
export const Easing = { inOut: (f) => f, out: (f) => f, sin: (v) => v, quad: (v) => v, cubic: (v) => v, linear: (v) => v, bezier: () => (v) => v };
const animBuilder = { duration: () => animBuilder, delay: () => animBuilder, springify: () => animBuilder };
export const FadeIn = animBuilder;
export const FadeOut = animBuilder;
export const FadeInDown = animBuilder;
export const FadeInUp = animBuilder;
export const FadeOutDown = animBuilder;
export const FadeOutUp = animBuilder;
export const Layout = animBuilder;
export const createAnimatedComponent = (C) => C;
export default { View, createAnimatedComponent };
`;

const svgSource = `
import { createElement } from "react";
const mk = (name) => (props) => createElement(name, props, props?.children);
export const Svg = mk("Svg");
export const Path = mk("Path");
export const Circle = mk("Circle");
export const Rect = mk("Rect");
export const Line = mk("Line");
export const Ellipse = mk("Ellipse");
export const G = mk("G");
export const Defs = mk("Defs");
export const LinearGradient = mk("LinearGradient");
export const RadialGradient = mk("RadialGradient");
export const Stop = mk("Stop");
export const ClipPath = mk("ClipPath");
export const Polygon = mk("Polygon");
export const Polyline = mk("Polyline");
export const SvgXml = mk("SvgXml");
export default Svg;
`;

const virtualNamespace = "t077-p0-perf";
const virtualUrl = (k: string) => `virtual-${virtualNamespace}:${encodeURIComponent(k)}`;

installMobileTsxHooks({
  namespace: virtualNamespace,
  transpileTs: true,
  stubs: {
    react: reactSource,
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react/jsx-dev-runtime": createVirtualJsxRuntimeSource(),
    "react-native": rnSource,
    "react-native-paper": paperSource,
    "react-native-reanimated": reanimatedSource,
    "react-native-worklets": `export function scheduleOnRN(fn) { fn(); }`,
    "react-native-svg": svgSource,
    zustand: zustandSource,
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "@expo/vector-icons": `import { createElement } from "react"; export const MaterialCommunityIcons = (props) => createElement("Icon", props); export default { MaterialCommunityIcons };`,
    "react-native-safe-area-context": `export const useSafeAreaInsets = () => ({ top: 44, right: 0, bottom: 34, left: 0 }); export const SafeAreaProvider = ({ children }) => children;`,
    "expo": `import { createElement } from "react"; export function requireOptionalNativeModule() { return null; } export function requireNativeModule() { return {}; } export function requireNativeView(name) { return (p) => createElement(String(name || "NativeView"), p, p?.children); } export default {};`,
    "expo-linking": `export const openURL = async () => true; export const canOpenURL = async () => true; export const getInitialURL = async () => null; export const addEventListener = () => ({ remove() {} }); export const createURL = (p) => "herdr://" + String(p || "");`,
    "expo-network": `export const getNetworkStateAsync = async () => ({ isConnected: true, isInternetReachable: true, type: "WIFI" }); export const addNetworkStateListener = () => ({ remove() {} });`,
    "expo-device": `export const modelName = "TestPhone"; export const deviceName = "TestPhone"; export const osName = "iOS"; export const osVersion = "18.0";`,
    "expo-application": `export const nativeApplicationVersion = "0.3.47"; export const nativeBuildVersion = "47";`,
    "expo-router": `const st = globalThis[${JSON.stringify(STATE_KEY)}]; export const router = { push: (p) => st.routerPushes.push(String(p)), navigate: (p) => st.routerNavigates.push(String(p)), replace: () => {}, back: () => {} }; export const useIsFocused = () => true; export const useFocusEffect = (cb) => { if (typeof cb === "function") cb(); }; export const useLocalSearchParams = () => ({});`,
    "expo-haptics": `const st = globalThis[${JSON.stringify(STATE_KEY)}]; export const ImpactFeedbackStyle = { Light: "light", Medium: "medium" }; export const impactAsync = async () => { st.hapticCalls += 1; }; export const selectionAsync = async () => { st.hapticCalls += 1; };`,
    "expo-clipboard": `const st = globalThis[${JSON.stringify(STATE_KEY)}]; export const setStringAsync = async (t) => { st.copiedTexts.push(String(t)); };`,
    "expo-linear-gradient": `import { createElement } from "react"; export const LinearGradient = (props) => createElement("LinearGradient", props, props?.children);`,
    "expo-image": `import { createElement } from "react"; export const Image = (props) => createElement("ExpoImage", props);`,
    "expo-secure-store": `const mem = new Map(); export const getItemAsync = async (k) => mem.get(k) ?? null; export const setItemAsync = async (k, v) => { mem.set(k, v); }; export const deleteItemAsync = async (k) => { mem.delete(k); };`,
    "expo-crypto": `export const digestStringAsync = async (_a, s) => s; export const CryptoDigestAlgorithm = { SHA256: "SHA-256" }; export const getRandomBytes = (n) => new Uint8Array(n).fill(7);`,
    "expo-file-system": `export const documentDirectory = "/tmp/doc/"; export const cacheDirectory = "/tmp/cache/"; export const readAsStringAsync = async () => ""; export const writeAsStringAsync = async () => {}; export const getInfoAsync = async () => ({ exists: false }); export const makeDirectoryAsync = async () => {}; export const deleteAsync = async () => {}; export const EncodingType = { Base64: "base64", UTF8: "utf8" };`,
    "expo-file-system/legacy": `export const documentDirectory = "/tmp/doc/"; export const cacheDirectory = "/tmp/cache/"; export const readAsStringAsync = async () => ""; export const writeAsStringAsync = async () => {}; export const getInfoAsync = async () => ({ exists: false }); export const makeDirectoryAsync = async () => {}; export const deleteAsync = async () => {}; export const EncodingType = { Base64: "base64", UTF8: "utf8" };`,
    "expo-document-picker": `export const getDocumentAsync = async () => ({ canceled: true });`,
    "expo-image-picker": `export const launchImageLibraryAsync = async () => ({ canceled: true }); export const requestMediaLibraryPermissionsAsync = async () => ({ granted: true });`,
    "expo-av": `export const Audio = { Sound: { createAsync: async () => ({ sound: { unloadAsync: async () => {} } }) } };`,
    "expo-web-browser": `export const openBrowserAsync = async () => ({ type: "cancel" });`,
    "expo-sharing": `export const isAvailableAsync = async () => false; export const shareAsync = async () => {};`,
    "expo-constants": `export default { expoConfig: { version: "0.3.47-test", extra: {} } };`,
    "@react-native-async-storage/async-storage": `const mem = new Map(); export default { getItem: async (k) => mem.get(k) ?? null, setItem: async (k, v) => { mem.set(k, v); }, removeItem: async (k) => { mem.delete(k); }, multiRemove: async (ks) => { for (const k of ks) mem.delete(k); }, getAllKeys: async () => [...mem.keys()] };`,
    "@shopify/flash-list": `import { createElement } from "react"; export const FlashList = (props) => { const data = Array.isArray(props?.data) ? props.data : []; const items = data.map((item, index) => createElement("FlashListItem", { key: props?.keyExtractor ? props.keyExtractor(item, index) : String(index) }, props?.renderItem ? props.renderItem({ item, index }) : null)); return createElement("FlashList", { ...props, data }, ...items); };`,
    "@tanstack/react-query": `const st = globalThis[${JSON.stringify(STATE_KEY)}]; export const useQuery = () => ({ data: st.queryData, isLoading: false, isFetching: false, isError: false, error: null, refetch: async () => ({ data: st.queryData }) }); export const useQueryClient = () => ({ removeQueries: () => {}, invalidateQueries: () => {}, setQueryData: () => {}, getQueryData: () => undefined });`,
    "react-native-markdown-display": `import { createElement } from "react"; export default function Markdown(props) { return createElement("Markdown", props, props?.children); }`,
    "react-native-gesture-handler": `import { createElement } from "react"; export const GestureHandlerRootView = ({ children }) => createElement("View", {}, children);`,
    "react-native-webview": `import { createElement } from "react"; export const WebView = (props) => createElement("WebView", props); export default WebView;`,
    "__stub_theme": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(globalThis[${JSON.stringify(HOST_KEY)}].isDark()); }`,
    "__stub_kb": `const st = globalThis[${JSON.stringify(STATE_KEY)}]; export const useKeyboardState = () => ({ keyboardOpen: st.keyboardOpen, keyboardHeight: st.keyboardHeight, keyboardScreenY: 844 - st.keyboardHeight, showSeq: 0, animationDuration: 0 }); export const bumpKeyboardShowSeq = () => {};`,
    "__stub_md": `import { createContext, createElement } from "react"; export const MdImageContext = createContext(null); export const Md = ({ children }) => createElement("Md", {}, children);`,
    "__stub_phone_sheet": `import { createElement } from "react"; export const MobileAssistantPhoneSheet = (props) => props?.visible ? createElement("MockMobilePhoneSheet", { testID: "mock-mobile-phone-sheet", initialTab: props.initialTab, initialAssistantId: props.initialAssistantId }) : null;`,
    "__stub_pocket": `import { createElement } from "react"; export const PocketButton = (p) => createElement("Pressable", p, createElement("Text", {}, p?.children)); export const PocketSpinner = (p) => createElement("PocketSpinner", p);`,
    "__stub_voice": `export function dismissCallMessage() {} export async function startCall() { return null; } export function useVoice(sel) { return sel({ status: "idle", message: null }); }`,
    "__stub_tea": `export function useTeaHouse(sel) { return sel({ totalUnread: 0 }); }`,
    "__stub_calendar": `import { createElement } from "react"; export const MobileCalendarTab = () => createElement("View", {});`,
    "__stub_teahouse_view": `import { createElement } from "react"; export const MobileTeaHouseView = () => createElement("View", {});`,
    "__stub_call_screen": `import { createElement } from "react"; export const CallBar = () => createElement("View", {}); export const CallScreen = () => createElement("View", {});`,
    "__stub_reminders": `import { createElement } from "react"; export const RemindersSheet = () => createElement("View", {});`,
  },
  resolveOverride(specifier: string, context: { parentURL?: string }) {
    if (specifier.endsWith("/theme/theme") || specifier === "../theme/theme" || specifier === "../../theme/theme") {
      return { url: virtualUrl("__stub_theme"), shortCircuit: true };
    }
    if (specifier.endsWith("/useKeyboardState") || specifier === "../lib/useKeyboardState" || specifier === "../../lib/useKeyboardState") {
      return { url: virtualUrl("__stub_kb"), shortCircuit: true };
    }
    if (specifier === "./md" || specifier === "../../components/md") {
      return { url: virtualUrl("__stub_md"), shortCircuit: true };
    }
    if (specifier === "./MobileAssistantPhoneSheet" || specifier === "../MobileAssistantPhoneSheet") {
      return { url: virtualUrl("__stub_phone_sheet"), shortCircuit: true };
    }
    if (specifier === "../pocket" && context.parentURL?.includes("ExperimentalAssistantHub")) {
      return { url: virtualUrl("__stub_pocket"), shortCircuit: true };
    }
    if (specifier === "../../lib/voice") {
      return { url: virtualUrl("__stub_voice"), shortCircuit: true };
    }
    if (specifier === "../../lib/teaHouse") {
      return { url: virtualUrl("__stub_tea"), shortCircuit: true };
    }
    if (specifier === "../../components/MobileCalendarTab") {
      return { url: virtualUrl("__stub_calendar"), shortCircuit: true };
    }
    if (specifier === "../../components/MobileTeaHouseView") {
      return { url: virtualUrl("__stub_teahouse_view"), shortCircuit: true };
    }
    if (specifier === "../../components/CallScreen") {
      return { url: virtualUrl("__stub_call_screen"), shortCircuit: true };
    }
    if (specifier === "../../components/reminders") {
      return { url: virtualUrl("__stub_reminders"), shortCircuit: true };
    }
    return null;
  },
});

const protocolMod = await import("@herdr-pocket/protocol");
const { botRoomRetryPath, BUILTIN_THEMES, createDefaultLiveAvatarRig } = protocolMod as {
  botRoomRetryPath: (id: string) => string;
  BUILTIN_THEMES?: readonly Parameters<typeof tokensMod.makePalette>[1][];
  createDefaultLiveAvatarRig: (presetId?: import("@herdr-pocket/protocol").LiveAvatarBuiltinPresetId) => import("@herdr-pocket/protocol").LiveAvatarRigConfigV1;
};
const motionMod = await import("../src/theme/pocketMotion.ts");
const physics = await import("../src/lib/mobileMusePhysics.ts");
const recovery = await import("../src/lib/mobileChatRecoveryAndDate.ts");
const cacheMod = await import("../src/lib/mobileSessionEventsCache.ts");
const relayMod = await import("../src/lib/relay.ts");
const retryMod = await import("../src/lib/streamRetry.ts");
const tokensMod = await import("../src/theme/tokens.ts");
const storeMod = await import("../src/lib/store.ts");
const asstMod = await import("../src/lib/assistant.ts");
const asstConfigMod = await import("../src/lib/assistantConfig.ts");
const collabMod = await import("../src/lib/mobileBotCollaborationClient.ts");
const projectBotMod = await import("../src/lib/mobileProjectBotClient.ts");
const onboardingPhoneMod = await import("../src/components/MobileOnboardingPhoneCard.tsx");
const productAvatarMod = await import("../src/components/ProductBrandAvatar.tsx");
const liveAvatarMod = await import("../src/components/LiveDynamicAvatar.tsx");
const activeRoomMod = await import("../src/components/experimental/ExperimentalActiveRoomView.tsx");
const hubMod = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const chatMod = await import("../src/components/chat.tsx");
const indexMod = await import("../src/app/(tabs)/index.tsx");

function relativeLuminance(hex: string): number {
  const clean = hex.replace(/^#/, "");
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function wcagContrast(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-1/hc:a1",
    deviceId: "host-1",
    name: "worker-1",
    title: "Worker 1",
    program: "claude",
    harness: "claude",
    status: "working",
    sessionKey: "sess-1",
    updatedAt: Date.now(),
    statusSince: Date.now() - 4_000,
    ...overrides,
  } as Agent;
}

describe("P0-1: Dual-spinner deduplication in AssistantScreen & Agent Chat", () => {
  test("isAssistantTailLive & shouldRenderBottomThinkingIndicator guarantee <= 1 running indicator", () => {
    host.reset();
    host.setDark(true);
    const settledReply: AssistantItem = {
      id: "a-settled",
      ts: Date.now() - 5_000,
      role: "assistant",
      text: "上一轮已经完成的回答",
      streaming: false,
      thinkingStreaming: false,
    };
    assert.equal(physics.isAssistantTailLive(settledReply, true), false);
    assert.equal(
      physics.shouldRenderBottomThinkingIndicator({ isWorking: true, tailRow: settledReply }),
      true,
    );
    assert.equal(
      physics.shouldRenderBottomThinkingIndicator({
        isWorking: true,
        tailRow: settledReply,
        hasFloatingStatusActive: true,
      }),
      false,
    );

    const liveStreamingReply: AssistantItem = {
      id: "a-live",
      ts: Date.now(),
      role: "assistant",
      text: "正在流式输出…",
      streaming: true,
    };
    assert.equal(physics.isAssistantTailLive(liveStreamingReply, true), true);
    assert.equal(
      physics.shouldRenderBottomThinkingIndicator({ isWorking: true, tailRow: liveStreamingReply }),
      false,
    );

    storeMod.useSettings.setState({ server: "mock://demo", mobileUiV3: false, textScale: 1 });
    asstMod.useAssistant.setState({
      loaded: true,
      ready: true,
      busy: true,
      busyLabel: "正在思考",
      items: [
        { id: "u-1", ts: Date.now() - 8_000, role: "user", text: "你好" },
        settledReply,
      ],
    });
    const tree = host.render(indexMod.default, {});
    const orbs = findNodes(tree, (n: RenderedNode) => n.props.testID === "mobile-assistant-thinking-orb");
    const inlineSpinners = findNodes(tree, (n: RenderedNode) => n.tag === "ActivityIndicator");
    assert.equal(orbs.length, 1, "settled tail during busy=true must show bottom thinking orb");
    assert.equal(inlineSpinners.length, 0, "settled tail must NEVER show a second inline ActivityIndicator");
  });

  test("findActiveInlineTraceTailRow skips queued pending rows and prevents duplicate WorkingBadge in ChatView", () => {
    host.reset();
    const activeToolsRow = {
      type: "tools",
      id: "g-tools-1",
      items: [{ id: "tc-1", result: undefined, orphaned: false, call: { id: "e-tc-1", kind: "tool_call", call_id: "c1", name: "bash", input: {}, session: "s1", ts: Date.now() } }],
    };
    const pendingQueuedRow = {
      type: "pending",
      id: "pend-1",
      text: "排队中的新指令",
      agentKey: "host-1/hc:a1",
    };
    const userRow = { type: "user", id: "u-prev", text: "上一条提问", ts: Date.now() - 10_000 };

    const found = physics.findActiveInlineTraceTailRow([pendingQueuedRow, activeToolsRow, userRow]);
    assert.equal(found, activeToolsRow);
    assert.equal(
      physics.shouldRenderBottomThinkingIndicator({
        isWorking: true,
        tailRow: found,
        hasInlineTraceActive: true,
      }),
      false,
    );
    const stoppedAtUser = physics.findActiveInlineTraceTailRow([pendingQueuedRow, userRow, activeToolsRow]);
    assert.equal(stoppedAtUser?.type, "user", "must stop scanning at a user turn boundary and never reach stale prior traces");
    assert.equal(
      physics.shouldRenderBottomThinkingIndicator({ isWorking: true, tailRow: stoppedAtUser, hasInlineTraceActive: false }),
      true,
    );

    const now = Date.now();
    const agent = makeAgent({ key: "host-1/hc:dedup", status: "working", sessionKey: "sess-dedup" });
    storeMod.useLive.setState({
      link: "online",
      devices: { "host-1": { id: "host-1", name: "Mac", kind: "host", online: true } as never },
    });
    storeMod.usePending.setState({
      byAgent: {
        [agent.key]: [{ id: "p-q-1", text: "稍后请顺便检查单测", state: "queued", ts: now }],
      },
    });
    rtState.queryData = {
      sessionKey: "sess-dedup",
      more: false,
      events: [
        { id: "e1", kind: "user_message", text: "先跑构建", session: "sess-dedup", ts: now - 5_000 },
        { id: "e2", kind: "tool_call", call_id: "call-1", name: "bash", input: { command: "pnpm build" }, session: "sess-dedup", ts: now - 3_000 },
      ],
    };
    host.render(chatMod.ChatView, { agent, active: true, bottomInset: 0 });
    host.flushEffects();
    const tree = host.render(chatMod.ChatView, { agent, active: true, bottomInset: 0 });
    assert.equal(collectText(tree).includes("正在思考 ·"), false, "bottom WorkingBadge must be suppressed when active trace is under a queued pending send");
    storeMod.usePending.setState({ byAgent: {} });
  });
});

describe("P0-2: Transient not_found stream recovery & cross-account 16MiB history cache isolation", () => {
  test("cache isolates keys by serverUrl scope and stopLink() wipes 16MiB history cache cleanly", () => {
    cacheMod.clearMobileSessionEventsCache();
    const evA: ConvEvent[] = [
      { id: "a1", kind: "user_message", text: "机密账号A对话", session: "sess-shared", ts: Date.now() - 2_000 },
    ];
    cacheMod.setMobileSessionEventsCacheScope("https://account-a.example.com/");
    cacheMod.setCachedMobileSessionEvents("host-1/hc:1", undefined, "sess-shared", evA, null, { more: false });
    assert.equal(
      cacheMod.getCachedMobileSessionEvents("host-1/hc:1", undefined, "sess-shared")?.events[0]?.id,
      "a1",
    );

    cacheMod.setMobileSessionEventsCacheScope("https://account-b.example.com");
    assert.equal(
      cacheMod.getCachedMobileSessionEvents("host-1/hc:1", undefined, "sess-shared"),
      null,
      "account B must never read account A's cached session events",
    );

    cacheMod.setCachedMobileSessionEvents("host-1/hc:1", undefined, "sess-shared", evA, null, { more: false });
    assert.ok(cacheMod.getCachedMobileSessionEvents("host-1/hc:1", undefined, "sess-shared"));
    relayMod.stopLink();
    assert.equal(cacheMod.getMobileSessionEventsCacheScope(), "");
    cacheMod.setMobileSessionEventsCacheScope("https://account-b.example.com");
    assert.equal(
      cacheMod.getCachedMobileSessionEvents("host-1/hc:1", undefined, "sess-shared"),
      null,
      "stopLink() must invoke clearMobileSessionEventsCache()",
    );
  });

  test("SocketLink keeps session stream across transient not_found and auto-resubscribes when host comes online", async () => {
    const sentFrames: Array<Record<string, unknown>> = [];
    const sockets: FakeSocket[] = [];

    class FakeSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readyState = FakeSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string) {
        sockets.push(this);
        queueMicrotask(() => {
          this.onopen?.();
          this.emit({ type: "welcome", deviceId: "phone-1", devices: [], agents: {} });
        });
      }
      send(raw: string) {
        sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
      }
      close() {
        this.readyState = FakeSocket.CLOSED;
      }
      emit(frame: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
    }

    const prevWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
    try {
      storeMod.useSettings.setState({ server: "https://relay-resub.example.com" });
      relayMod.startLink("https://relay-resub.example.com", "tok-test");
      await new Promise((r) => setTimeout(r, 15));
      const ws = sockets[sockets.length - 1]!;
      assert.ok(ws, "FakeSocket should have connected");

      const states: Array<{ status: string; code?: string }> = [];
      const stopSub = relayMod.subscribe(
        "host-1",
        "session",
        { agent: "host-1/hc:9", session: "s-9" },
        () => {},
        (s) => states.push(s),
      );

      const firstOpen = sentFrames.find((f) => f.type === "stream_subscribe" && f.stream === "session");
      assert.ok(firstOpen, "initial stream_subscribe must be sent");

      ws.emit({ type: "stream_open", id: firstOpen!.id, error: { code: "not_found", message: "session binding" } });
      assert.equal(states[states.length - 1]?.code, "not_found");

      const openCountBefore = sentFrames.filter((f) => f.type === "stream_subscribe" && f.stream === "session").length;
      ws.emit({
        type: "device",
        device: { id: "host-1", name: "Studio", kind: "host", online: true },
      });
      const openCountAfter = sentFrames.filter((f) => f.type === "stream_subscribe" && f.stream === "session").length;
      assert.equal(
        openCountAfter,
        openCountBefore + 1,
        "SocketLink must retain transient-not_found session stream and auto-resubscribe when host comes online",
      );

      stopSub();
      relayMod.stopLink();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs;
    }

    assert.deepEqual(retryMod.planStreamRetry("not_found", { hostOnline: true, failures: 0 }), {
      retry: false,
      reason: "terminal",
    });
    const r0 = physics.planTransientNotFoundRetry({ code: "not_found", hostOnline: true, exitedToShell: false, isShell: false, agentAlive: true, retries: 0 });
    const r3 = physics.planTransientNotFoundRetry({ code: "not_found", hostOnline: true, exitedToShell: false, isShell: false, agentAlive: true, retries: 3 });
    const r4 = physics.planTransientNotFoundRetry({ code: "not_found", hostOnline: true, exitedToShell: false, isShell: false, agentAlive: true, retries: 4 });
    assert.equal(r0.retry, true);
    assert.equal(r3.retry, true);
    assert.ok(r3.delayMs > r0.delayMs);
    assert.equal(r4.retry, false, "transient not_found retries must stop after bounded ceiling");
    assert.equal(
      physics.planTransientNotFoundRetry({ code: "not_found", hostOnline: true, exitedToShell: true, isShell: false, agentAlive: true, retries: 0 }).retry,
      false,
    );
  });
});

describe("P0-3: Streaming render isolation + T-05 single phone entry & reactive launch", () => {
  test("ExperimentalAssistantHub is React.memo-wrapped, AssistantScreen selectors stay invariant on streaming deltas, enforces T-05 single phone entry & reactive onboarding launch", async () => {
    host.reset();
    host.setDark(true);
    assert.equal(
      (hubMod.ExperimentalAssistantHub as unknown as { __hpMemo?: boolean }).__hpMemo,
      true,
      "ExperimentalAssistantHub must be wrapped in React.memo",
    );

    const emptyCounts = { waiting: 0, working: 0, done: 0, needs_you: 0, planned: 0, canceled: 0 };
    projectBotMod.useMobileProjectBots.setState({
      overview: {
        generatedAt: Date.now(),
        llmCalls: 0,
        activeProjectId: "bot-1",
        totalProjects: 3,
        totals: { ...emptyCounts },
        projects: [
          { bot: { projectId: "bot-1", name: "产品专员", repoPath: "", color: "#000", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 }, counts: { ...emptyCounts }, totalItems: 0, latestUpdatedAt: 1 },
          { bot: { projectId: "bot-2", name: "研发专员", repoPath: "", color: "#000", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 }, counts: { ...emptyCounts }, totalItems: 0, latestUpdatedAt: 1 },
          { bot: { projectId: "bot-3", name: "运维专员", repoPath: "", color: "#000", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 }, counts: { ...emptyCounts }, totalItems: 0, latestUpdatedAt: 1 },
        ],
      },
    });
    collabMod.useMobileBotCollaboration.setState({ activeRoomId: null, rooms: [] });
    storeMod.useSettings.setState({ server: "mock://demo", mobileUiV3: true, textScale: 1 });
    asstMod.useAssistant.setState({
      loaded: true,
      ready: true,
      busy: true,
      busyLabel: "正在思考",
      items: [
        { id: "u-stream", ts: Date.now() - 2_000, role: "user", text: "给我写一段总结" },
        { id: "a-stream", ts: Date.now() - 1_000, role: "assistant", text: "第 0 块", streaming: true },
      ],
    });

    // Capture all useAssistant selectors evaluated directly by AssistantScreen
    rtState.assistantSelectorsSeen = [];
    rtState.currentRenderComponent = "AssistantScreen";
    host.beginRender();
    const shallowEl = indexMod.default();
    rtState.currentRenderComponent = "";
    assert.ok(shallowEl, "AssistantScreen must return element");
    const baseState = asstMod.useAssistant.getState();
    const snapBefore = rtState.assistantSelectorsSeen.map((sel) => sel(baseState));
    // Verify NO AssistantScreen selector returns the raw `items` array reference
    assert.equal(
      snapBefore.some((v) => v === baseState.items),
      false,
      "AssistantScreen MUST NOT subscribe directly to raw useAssistant(s => s.items)",
    );

    // Pump 20 streaming token deltas -> EVERY selector subscribed by AssistantScreen MUST return identical primitives!
    for (let i = 1; i <= 20; i += 1) {
      asstMod.useAssistant.setState((prev) => ({
        items: prev.items.map((it) => (it.id === "a-stream" ? { ...it, text: `第 ${i} 块流式内容` } : it)),
      }));
      const nextState = asstMod.useAssistant.getState();
      const snapAfter = rtState.assistantSelectorsSeen.map((sel) => sel(nextState));
      assert.deepEqual(snapAfter, snapBefore, `AssistantScreen selectors must remain invariant on streaming delta #${i}`);
    }

    // Full tree render verifies T-05 single phone entry button (0 multi-avatar party rails) + live streamed text
    host.reset();
    const tree0 = host.render(indexMod.default, {});
    host.flushEffects();
    assert.equal(
      findNodes(tree0, (n: RenderedNode) => n.props.testID === "mobile-single-phone-entry-btn").length,
      1,
      "T-05: must render strictly 1 single phone entry button even with 3 collaboration bots",
    );
    assert.equal(
      findNodes(tree0, (n: RenderedNode) => n.props.testID === "mobile-party-rail").length,
      0,
      "T-05: must NEVER render multi-avatar party rail on main hub",
    );
    assert.ok(collectText(tree0).includes("第 20 块流式内容"), "AssistantChatBody must still render latest streamed text");

    // Reactive onboarding launch while `/` is already focused immediately opens MobileAssistantPhoneSheet
    onboardingPhoneMod.requestPendingMobilePhoneLaunch({ tab: "messages", assistantId: "main" });
    host.flushEffects();
    const treeAfterLaunch = host.render(indexMod.default, {});
    host.flushEffects();
    await new Promise((r) => setTimeout(r, 20));
    const treeAfterSheetImport = host.render(indexMod.default, {});
    assert.equal(
      findNodes(treeAfterSheetImport, (n: RenderedNode) => n.props.testID === "mock-mobile-phone-sheet").length +
        findNodes(treeAfterLaunch, (n: RenderedNode) => n.props.testID === "mock-mobile-phone-sheet").length >= 1,
      true,
      "subscribePendingMobilePhoneLaunch must open phone sheet immediately when `/` is already focused",
    );
  });
});

describe("P1-4: Dark-mode WCAG AA contrast, ExpSheet opaque fallback, custom-upload avatar & hairTintHex", () => {
  test("makePalette(true) & theme-pack dark palettes satisfy WCAG AA >= 4.5:1 for faint and syntax.comment", () => {
    const darkDefault = tokensMod.makePalette(true);
    assert.equal(darkDefault.faint, "#9CA3AF");
    assert.equal(darkDefault.syntax.comment, "#94A3B8");
    assert.ok(wcagContrast(darkDefault.faint, darkDefault.surface2) >= 4.5);
    assert.ok(wcagContrast(darkDefault.syntax.comment, darkDefault.surface2) >= 4.5);

    const minimalWhite = (BUILTIN_THEMES ?? []).find((tp) => tp?.id === "minimal-white") ?? ({
      schema: "herdr-theme.v1",
      id: "minimal-white",
      name: "Minimal White",
      variants: {
        dark: {
          tokens: {
            faint: "#71717A",
            "syn-comment": "#71717A",
            "surface-2": "#18181B",
          },
        },
        light: { tokens: {} },
      },
    } as unknown as NonNullable<Parameters<typeof tokensMod.makePalette>[1]>);
    const darkPackPal = tokensMod.makePalette(true, minimalWhite);
    assert.ok(
      wcagContrast(darkPackPal.faint, darkPackPal.surface2) >= 4.5,
      `minimal-white dark faint (${darkPackPal.faint}) must meet WCAG AA >= 4.5:1 on ${darkPackPal.surface2}`,
    );
    assert.ok(
      wcagContrast(darkPackPal.syntax.comment, darkPackPal.surface2) >= 4.5,
      `minimal-white dark syntax.comment (${darkPackPal.syntax.comment}) must meet WCAG AA >= 4.5:1 on ${darkPackPal.surface2}`,
    );
  });

  test("ExpSheet fallback card has opaque surface background & ink title color in Dark & Light modes", () => {
    for (const isDark of [false, true]) {
      host.reset();
      host.setDark(isDark);
      const pal = tokensMod.makePalette(isDark);
      const hubProps = {
        palette: pal,
        assistantName: "小羊",
        online: true,
        busy: false,
        busyLabel: null,
        renderCompanion: () => null,
        renderChatBody: () => null,
        renderComposer: () => null,
        onOpenPicker: () => {},
        onError: () => {},
        onSendFollowUp: async () => true,
      };
      const tree = host.render(hubMod.ExperimentalAssistantHub, hubProps);
      const teamBtn = findNodes(tree, (n: RenderedNode) => n.props.testID === "experimental-team-btn")[0];
      assert.ok(teamBtn, "team button must exist");
      (teamBtn!.props.onPress as () => void)();
      const openTree = host.render(hubMod.ExperimentalAssistantHub, hubProps);
      const titleNode = findNodes(openTree, (n: RenderedNode) => n.tag === "Text" && collectText([n]) === "团队与对话")[0];
      assert.ok(titleNode, "ExpSheet fallback title must render");
      assert.equal(flattenStyle(titleNode!.props.style).color, pal.ink);
      const cardNode = findNodes(
        openTree,
        (n: RenderedNode) =>
          n.tag === "View" &&
          flattenStyle(n.props.style).backgroundColor === pal.surface &&
          flattenStyle(n.props.style).maxHeight === "76%",
      )[0];
      assert.ok(cardNode, "ExpSheet fallback card must use opaque palette.surface background");
    }
  });

  test("ProductBrandAvatar & LiveDynamicAvatar support custom-upload (blocking SVG XSS) and wire hairTintHex", () => {
    host.reset();
    const safePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const xssSvg = "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+";

    assert.equal(
      liveAvatarMod.resolveLiveAvatarCustomImageUri({ presetId: "custom-upload", customImageDataUrl: safePng } as never),
      safePng,
    );
    assert.equal(
      liveAvatarMod.resolveLiveAvatarCustomImageUri({ presetId: "custom-upload", customImageDataUrl: xssSvg } as never),
      null,
      "SVG data URLs must be strictly blocked",
    );

    const customRig = {
      version: 1,
      presetId: "custom-upload",
      customImageDataUrl: safePng,
      appearance: { hairTintHex: null, coatTintHex: null, accessory: "none" },
      motion: { idleSway: 1, breathDepth: 1, blinkRate: 1, headTrack: 1 },
    };
    const brandMeta = productAvatarMod.resolveMobileProductBrandAvatarMeta({
      companionId: "live-rig:custom-upload",
      liveAvatarDiyEnabled: true,
      liveAvatarRig: customRig as never,
    });
    assert.equal(brandMeta.customImageUri, safePng);
    storeMod.useSettings.setState({
      companionId: "live-rig:custom-upload",
      liveAvatarDiyEnabled: true,
      liveAvatarRig: customRig as never,
    });
    const brandTree = host.render(productAvatarMod.ProductBrandAvatar, { size: 40 });
    assert.equal(
      findNodes(brandTree, (n: RenderedNode) => n.tag === "Image" && (n.props.source as { uri?: string })?.uri === safePng).length,
      1,
      "ProductBrandAvatar must render custom-upload Image",
    );

    for (const size of [36, 96]) {
      host.reset();
      const liveTree = host.render(liveAvatarMod.LiveDynamicAvatar, {
        rig: {
          version: 1,
          presetId: "custom-upload",
          customImageDataUrl: safePng,
          appearance: { hairTintHex: null, coatTintHex: null, accessory: "none" },
          motion: { idleSway: 1, breathDepth: 1, blinkRate: 1, headTrack: 1 },
        } as never,
        size,
      });
      assert.equal(
        findNodes(liveTree, (n: RenderedNode) => n.tag === "Image" && (n.props.source as { uri?: string })?.uri === safePng).length,
        1,
        `LiveDynamicAvatar(size=${size}) must render custom-upload image`,
      );
    }

    host.reset();
    const baseRig = createDefaultLiveAvatarRig("cloud-lamb");
    const hairTintTree = host.render(liveAvatarMod.LiveDynamicAvatar, {
      rig: {
        ...baseRig,
        appearance: { ...baseRig.appearance, hairTintHex: "#B57B63" },
      },
      size: 96,
    });
    const hairTints = findNodes(hairTintTree, (n: RenderedNode) => n.tag === "Ellipse" && n.props.fill === "#B57B63");
    assert.ok(hairTints.length >= 1, "hairTintHex must render a real tint overlay on hair layer(s)");
  });
});

describe("P0-5 & P0-6: Failure/Stopped/429/Unverified In-Place Retry, Switch-Model Retry & Cross-Day Date Dividers", () => {
  test("classifyMobileReplyOutcome uses protocol BotTurnFailureCode & catches legacy receipts without false positives", () => {
    assert.equal(recovery.isMobileBotTurnFailureCode("rate_limited_429"), true);
    assert.equal(recovery.isMobileBotTurnFailureCode("not_a_real_code"), false);

    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "system", failureCode: "rate_limited_429", text: "上游限流" }).kind,
      "rate_limited",
    );
    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "system", runStatus: "failed", text: "未收到有效回复，请检查模型后重试。" }).kind,
      "failed",
    );
    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "system", runStatus: "stopped", text: "本次回复已停止。需要继续时，请重新发送。" }).kind,
      "stopped",
    );
    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "system", runStatus: "unverified", text: "服务中断，无法确认本次回复，未自动重发。请先核对记录。" }).kind,
      "unverified",
    );
    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "assistant", text: "HTTP 429 Too Many Requests: rate limit exceeded" }).kind,
      "rate_limited",
    );
    assert.equal(
      recovery.classifyMobileReplyOutcome({ role: "assistant", error: true, text: "连接上游超时" }).kind,
      "failed",
    );

    const normalCodeReply =
      "在 REST API 设计中，遇到限流时会返回 HTTP 429。\n```ts\nif (res.status === 429) retryLater();\n```\n" +
      "详细说明。".repeat(40);
    assert.equal(recovery.classifyMobileReplyOutcome({ role: "assistant", text: normalCodeReply }).kind, "ok");
  });

  test("retryMobileBotRoomMessage strictly obeys locked POST botRoomRetryPath contract (200/409/404/dedup/switch-model)", async () => {
    recovery.resetMobileRetryGuards();
    const roomId = "room-direct-pm";
    const initialMsgs: BotRoomMessage[] = [
      { id: "u-100", messageId: "u-100", roomId, role: "user", text: "帮我拆解发版清单", sequence: 1, runId: "run-bad-1", createdAt: 1000, ts: 1000 },
      { id: "s-101", messageId: "s-101", roomId, role: "system", text: "未收到有效回复，请检查模型后重试。", replyToMessageId: "u-100", runId: "run-bad-1", runStatus: "failed", failureCode: "empty_reply", sequence: 2, createdAt: 2000, ts: 2000 },
    ];
    collabMod.useMobileBotCollaboration.setState({
      rooms: [{ roomId, kind: "direct", directBotId: "bot-pm", name: "产品专员", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead", sequence: 2, stoppedThroughSequence: 0, busy: false }],
      messagesByRoom: { [roomId]: initialMsgs },
    });

    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    const mockFetchOk: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? "GET", body: JSON.parse(String(init?.body ?? "{}")) });
      await gate;
      return new Response(
        JSON.stringify({
          room: { roomId, kind: "direct", directBotId: "bot-pm", name: "产品专员", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead", sequence: 2, stoppedThroughSequence: 0, busy: true },
          runId: "run-retry-2",
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const p1 = recovery.retryMobileBotRoomMessage(roomId, {
      messageId: "u-100",
      runId: "run-bad-1",
      fallbackPrompt: "帮我拆解发版清单",
      server: "https://relay.example.com",
      token: "tok",
      fetchImpl: mockFetchOk,
    });
    const p2 = recovery.retryMobileBotRoomMessage(roomId, {
      messageId: "u-100",
      runId: "run-bad-1",
      fallbackPrompt: "帮我拆解发版清单",
      server: "https://relay.example.com",
      token: "tok",
      fetchImpl: mockFetchOk,
    });
    const res2 = await p2;
    assert.equal(res2.ok, false);
    assert.equal("deduplicated" in res2 && res2.deduplicated, true, "second concurrent tap must be deduplicated");
    releaseFetch();
    const res1 = await p1;
    assert.equal(res1.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `https://relay.example.com${botRoomRetryPath(roomId)}`);
    assert.equal(calls[0]!.body.messageId, "u-100");
    assert.equal(calls[0]!.body.runId, "run-bad-1");
    assert.equal(typeof calls[0]!.body.requestId, "string");
    assert.equal(collabMod.useMobileBotCollaboration.getState().messagesByRoom[roomId]!.length, 2, "must NEVER insert duplicate user bubble");

    const res409 = await recovery.retryMobileBotRoomMessage(roomId, {
      messageId: "u-100",
      runId: "run-bad-1",
      fallbackPrompt: "帮我拆解发版清单",
      server: "https://relay.example.com",
      token: "tok",
      fetchImpl: (async () => new Response(JSON.stringify({ error: { code: "busy", message: "正在重试中" } }), { status: 409 })) as typeof fetch,
    });
    assert.equal(res409.ok, false);
    assert.equal("busyOrConflict" in res409 && res409.busyOrConflict, true);
    assert.equal(collabMod.useMobileBotCollaboration.getState().messagesByRoom[roomId]!.length, 2);

    const legacyUrls: string[] = [];
    const res404 = await recovery.retryMobileBotRoomMessage(roomId, {
      messageId: "u-100",
      runId: "run-bad-1",
      fallbackPrompt: "帮我拆解发版清单",
      server: "https://relay.example.com",
      token: "tok",
      fetchImpl: (async (input: string | URL | Request) => {
        legacyUrls.push(String(input));
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      }) as typeof fetch,
    });
    assert.equal(res404.ok, false);
    assert.equal("legacyUnsupported" in res404 && res404.legacyUnsupported, true);
    assert.equal("fallbackPrompt" in res404 ? res404.fallbackPrompt : "", "帮我拆解发版清单");
    assert.equal(legacyUrls.some((u) => u.endsWith("/messages")), false, "404 legacy relay must NEVER secretly post to /messages");

    const switchSeq: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const resSwitch = await recovery.switchModelAndRetryBotRoomMessage(
      { roomId, kind: "direct", directBotId: "bot-pm" },
      { key: "openai:gpt-5.4", kind: "cloud", providerId: "openai", model: "gpt-5.4", label: "gpt-5.4", subtitle: "OpenAI", isCurrent: false },
      {
        messageId: "u-100",
        runId: "run-bad-1",
        fallbackPrompt: "帮我拆解发版清单",
        server: "https://relay.example.com",
        token: "tok",
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const method = init?.method ?? "GET";
          switchSeq.push({ method, url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
          if (method === "GET") {
            return new Response(JSON.stringify({ profile: { revision: "rev-1" } }), { status: 200 });
          }
          return new Response(JSON.stringify({ room: { roomId, kind: "direct", directBotId: "bot-pm", name: "产品专员", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead", sequence: 2, stoppedThroughSequence: 0, busy: true }, runId: "run-switched-3" }), { status: 200 });
        }) as typeof fetch,
      },
    );
    assert.equal(resSwitch.ok, true);
    assert.equal(switchSeq.length, 3);
    assert.equal(switchSeq[0]!.method, "GET");
    assert.equal(switchSeq[1]!.method, "PATCH");
    assert.ok(switchSeq[1]!.url.endsWith("/v1/assistant/bot-rooms/direct/bot-pm/profile"));
    assert.equal(switchSeq[1]!.body.model, "gpt-5.4");
    assert.equal(switchSeq[1]!.body.revision, "rev-1");
    assert.equal(switchSeq[2]!.method, "POST");
    assert.equal(switchSeq[2]!.url, `https://relay.example.com${botRoomRetryPath(roomId)}`);
  });

  test("Cross-calendar-day date dividers & in-place failed-reply cards render across ExperimentalActiveRoomView, AssistantScreen, and ChatView", () => {
    const now = new Date(2026, 11, 29, 22, 30, 0).getTime();
    const dec28Night = new Date(2026, 11, 28, 23, 38, 0).getTime();
    const dec29Night = new Date(2026, 11, 29, 22, 17, 0).getTime();
    const dec27 = new Date(2026, 11, 27, 10, 0, 0).getTime();
    assert.equal(recovery.formatMobileDateDividerLabel(dec29Night, now), "今天");
    assert.equal(recovery.formatMobileDateDividerLabel(dec28Night, now), "昨天");
    assert.equal(recovery.formatMobileDateDividerLabel(dec27, now), "12月27日");
    assert.equal(recovery.formatMobileDateDividerLabel(new Date(2025, 11, 28, 9, 0, 0).getTime(), now), "2025年12月28日");

    const asc = recovery.projectAscendingWithDateDividers(
      [{ id: "m1", ts: dec28Night }, { id: "m2", ts: dec29Night }],
      (x) => x.ts,
      now,
    );
    assert.deepEqual(
      asc.map((e) => (e.kind === "date_divider" ? `DIV:${e.label}` : e.item.id)),
      ["DIV:昨天", "m1", "DIV:今天", "m2"],
    );

    const inv = recovery.projectInvertedWithDateDividers(
      [{ id: "m2", ts: dec29Night }, { id: "m1", ts: dec28Night }],
      (x) => x.ts,
      now,
    );
    assert.deepEqual(
      inv.map((e) => (e.kind === "date_divider" ? `DIV:${e.label}` : e.item.id)),
      ["m2", "DIV:今天", "m1", "DIV:昨天"],
      "inverted timeline must place each divider immediately AFTER the oldest row of its day",
    );

    // 1. ExperimentalActiveRoomView
    host.reset();
    const pal = tokensMod.makePalette(true);
    const roomId = "room-cross-day";
    const todayTs = Date.now();
    const yesterdayTs = todayTs - 86_400_000;
    const room: BotRoomRecord = {
      roomId,
      kind: "direct",
      directBotId: "bot-pm",
      name: "产品专员",
      memberBotIds: ["bot-pm"],
      leadBotId: "bot-pm",
      replyMode: "lead",
      sequence: 4,
      stoppedThroughSequence: 0,
      busy: false,
    };
    collabMod.useMobileBotCollaboration.setState({
      rooms: [room],
      activeRoomId: roomId,
      messagesByRoom: {
        [roomId]: [
          { id: "rm-u1", messageId: "rm-u1", roomId, role: "user", text: "昨晚的问题", sequence: 1, runId: "r-1", createdAt: yesterdayTs, ts: yesterdayTs },
          { id: "rm-f1", messageId: "rm-f1", roomId, role: "system", text: "未收到有效回复，请检查模型后重试。", replyToMessageId: "rm-u1", runId: "r-1", runStatus: "failed", failureCode: "empty_reply", sequence: 2, createdAt: yesterdayTs + 1_000, ts: yesterdayTs + 1_000 },
          { id: "rm-u2", messageId: "rm-u2", roomId, role: "user", text: "今晚继续排查", sequence: 3, runId: "r-2", createdAt: todayTs - 2_000, ts: todayTs - 2_000 },
          { id: "rm-s2", messageId: "rm-s2", roomId, role: "system", text: "本次回复已停止。需要继续时，请重新发送。", replyToMessageId: "rm-u2", runId: "r-2", runStatus: "stopped", failureCode: "stopped", sequence: 4, createdAt: todayTs, ts: todayTs },
        ],
      },
    });
    const roomTree = host.render(activeRoomMod.ExperimentalActiveRoomView, {
      palette: pal,
      assistantName: "小羊",
      activeRoom: room,
      focused: true,
      padLeft: 16,
      scale: 1,
      composerBottomMargin: 12,
      maxComposerInputHeight: 160,
      onError: () => {},
    });
    assert.equal(
      findNodes(roomTree, (n: RenderedNode) => typeof n.props.testID === "string" && n.props.testID.startsWith("experimental-room-date-")).length,
      2,
      "ExperimentalActiveRoomView must render 2 cross-day date dividers",
    );
    assert.equal(findNodes(roomTree, (n: RenderedNode) => n.props.testID === "experimental-room-failed-rm-f1-retry-btn").length, 1);
    assert.equal(findNodes(roomTree, (n: RenderedNode) => n.props.testID === "experimental-room-failed-rm-f1-switch-model-btn").length, 1);
    assert.equal(findNodes(roomTree, (n: RenderedNode) => n.props.testID === "experimental-room-failed-rm-s2-retry-btn").length, 1);

    // 2. AssistantScreen
    host.reset();
    storeMod.useSettings.setState({ server: "mock://demo", mobileUiV3: false, textScale: 1 });
    asstConfigMod.useAssistantConfig.setState({
      config: {
        rev: 1,
        providers: [{ id: "p1", label: "主网关", protocol: "openai", baseUrl: "https://api.example.com", key: { set: true } }],
        models: [
          { provider: "p1", model: "gpt-5.4" },
          { provider: "p1", model: "claude-sonnet-4-6" },
        ],
        edited: false,
      } as never,
    });
    asstMod.useAssistant.setState({
      loaded: true,
      ready: true,
      busy: false,
      busyLabel: null,
      items: [
        { id: "ma-u1", ts: yesterdayTs, role: "user", text: "昨天发版进度" },
        { id: "ma-a1", ts: yesterdayTs + 1_000, role: "assistant", text: "昨天已完成 80%" },
        { id: "ma-u2", ts: todayTs - 3_000, role: "user", text: "今天继续汇总" },
        { id: "ma-e2", ts: todayTs, role: "assistant", error: true, text: "HTTP 429 请求过于频繁，请稍后重试" },
      ],
    });
    const asstTree = host.render(indexMod.default, {});
    assert.equal(
      findNodes(asstTree, (n: RenderedNode) => typeof n.props.testID === "string" && n.props.testID.startsWith("mobile-assistant-date-")).length,
      2,
      "AssistantScreen must render 2 cross-day date dividers",
    );
    assert.equal(findNodes(asstTree, (n: RenderedNode) => n.props.testID === "mobile-assistant-failed-ma-e2-retry-btn").length, 1);
    assert.equal(findNodes(asstTree, (n: RenderedNode) => n.props.testID === "mobile-assistant-failed-ma-e2-switch-model-btn").length, 1);

    // 3. ChatView
    host.reset();
    const chatAgent = makeAgent({ key: "host-1/hc:crossday", status: "idle", sessionKey: "sess-crossday" });
    rtState.queryData = {
      sessionKey: "sess-crossday",
      more: false,
      events: [
        { id: "c-u1", kind: "user_message", text: "昨晚任务", session: "sess-crossday", ts: yesterdayTs },
        { id: "c-a1", kind: "assistant_message", text: "昨晚任务完成", session: "sess-crossday", ts: yesterdayTs + 1_000 },
        { id: "c-u2", kind: "user_message", text: "今天继续", session: "sess-crossday", ts: todayTs - 3_000 },
        { id: "c-a2", kind: "assistant_message", text: "未收到有效回复，请检查模型后重试。", session: "sess-crossday", ts: todayTs },
      ],
    };
    host.render(chatMod.ChatView, { agent: chatAgent, active: true, bottomInset: 0 });
    host.flushEffects();
    const chatTree = host.render(chatMod.ChatView, { agent: chatAgent, active: true, bottomInset: 0 });
    assert.equal(
      findNodes(chatTree, (n: RenderedNode) => typeof n.props.testID === "string" && n.props.testID.startsWith("mobile-chat-date-")).length,
      2,
      "ChatView must render 2 cross-day date dividers",
    );
    assert.equal(
      findNodes(chatTree, (n: RenderedNode) => typeof n.props.testID === "string" && n.props.testID.includes("mobile-chat-failed-") && n.props.testID.endsWith("-retry-btn")).length,
      1,
      "ChatView failed assistant reply must render in-place retry button",
    );
    assert.equal(
      findNodes(chatTree, (n: RenderedNode) => typeof n.props.testID === "string" && n.props.testID.includes("mobile-chat-failed-") && n.props.testID.endsWith("-switch-model-btn")).length,
      1,
      "ChatView failed assistant reply must render in-place switch-model-retry button",
    );
  });
});

describe("P0-7: Fluid Motion Invariants (Interruptible Spring, Trigger Origin, Shared Axis, Reduced Motion, Zero Video Progress)", () => {
  test("rapid mid-flight reverse click interrupts smoothly with zero position jump, asymmetric forward/back shared axis, and reduced-motion equivalence", () => {
    const dt = 1 / 60;
    let state: import("../src/theme/pocketMotion.ts").InterruptibleSpringState = {
      value: 0,
      velocity: 0,
      target: 1,
      settled: false,
    };
    for (let f = 0; f < 5; f += 1) {
      state = motionMod.stepInterruptibleSpring(state, motionMod.POCKET_SPRING.snappy, dt, false);
    }
    const midPos = state.value;
    const midVel = state.velocity;
    assert.ok(midPos > 0.05 && midPos < 0.95, "must be genuinely mid-flight after 83ms");
    assert.ok(midVel > 0, "must have positive opening velocity mid-flight");

    state = motionMod.retargetInterruptibleSpring(state, 0, false);
    assert.equal(state.value, midPos, "interruption must preserve exact position without snapping");
    assert.equal(state.velocity, midVel, "interruption must preserve momentum for smooth turn-around");
    let maxStep = 0;
    let prev = state.value;
    for (let f = 0; f < 90 && !state.settled; f += 1) {
      state = motionMod.stepInterruptibleSpring(state, motionMod.POCKET_SPRING.snappy, dt, false);
      maxStep = Math.max(maxStep, Math.abs(state.value - prev));
      prev = state.value;
    }
    assert.equal(state.settled, true, "interrupted reverse transition must settle cleanly");
    assert.equal(state.value, 0, "must settle exactly back to closed target 0");
    assert.ok(maxStep < 0.12, `per-frame delta must remain smooth without snap jumps (got ${maxStep})`);

    const originRect = { x: 280, y: 740, width: 88, height: 36 };
    const targetRect = { x: 0, y: 420, width: 390, height: 424 };
    const t0 = motionMod.resolveTriggerOriginTransform({ progress: 0, originRect, targetRect, reducedMotion: false });
    const t1 = motionMod.resolveTriggerOriginTransform({ progress: 1, originRect, targetRect, reducedMotion: false });
    assert.ok(t0.translateX > 0 && t0.translateY > 0, "must originate from bottom-right trigger toward sheet center");
    assert.equal(t1.translateX, 0);
    assert.equal(t1.translateY, 0);
    const tReduced = motionMod.resolveTriggerOriginTransform({ progress: 0.25, originRect, targetRect, reducedMotion: true });
    assert.equal(tReduced.translateX, 0);
    assert.equal(tReduced.translateY, 0);
    assert.equal(tReduced.scale, 1);

    const fwdEnter = motionMod.resolveSharedAxisTransform({ progress: 0, direction: 1, phase: "enter", reducedMotion: false });
    const backEnter = motionMod.resolveSharedAxisTransform({ progress: 0, direction: -1, phase: "enter", reducedMotion: false });
    assert.ok(fwdEnter.translateX > 0 && backEnter.translateX < 0, "forward and back navigation must have opposite shared-axis directions");
    assert.equal(
      motionMod.resolveSharedAxisTransform({ progress: 0, direction: 1, phase: "enter", reducedMotion: true }).translateX,
      0,
    );

    host.reset();
    const waitingTree = host.render(indexMod.default, {});
    const progressVideos = findNodes(
      waitingTree,
      (n: RenderedNode) =>
        n.tag === "Video" ||
        (n.tag === "Image" &&
          typeof (n.props.source as { uri?: string })?.uri === "string" &&
          /\.(?:mp4|mov|gif|webm)(?:\?|$)/i.test(String((n.props.source as { uri?: string }).uri))),
    );
    assert.equal(progressVideos.length, 0, "thinking/progress feedback must NEVER use video or GIF media (#4458)");
    host.reset();
    relayMod.stopLink();
  });
});
