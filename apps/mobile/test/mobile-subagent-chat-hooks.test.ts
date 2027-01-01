/**
 * Regression test for #144:
 * `SessionChatView` in `apps/mobile/src/components/chat.tsx` previously called
 * `useMemo` (`connectionPillPos`) and a duplicate `useKeyboardState()` AFTER
 * conditional early returns for subagent (`sub`) loading / error / empty states,
 * violating React's Rules of Hooks when a subagent transitioned into populated rows.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import {
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_SUBAGENT_HOOKS_HOST__";
const STATE_KEY = "__HP_MOBILE_SUBAGENT_HOOKS_STATE__";

const baseHost = createInteractiveReactHost();
let currentHooks: string[] = [];
const hookTraces: string[][] = [];

const host = {
  ...baseHost,
  reset() {
    currentHooks = [];
    hookTraces.length = 0;
    return baseHost.reset();
  },
  recordHook(name: string) {
    currentHooks.push(name);
  },
  render(Component: (props: Record<string, unknown>) => unknown, props: Record<string, unknown>) {
    currentHooks = [];
    const out = baseHost.render(Component, props);
    hookTraces.push([...currentHooks]);
    return out;
  },
};

const rtState = {
  keyboardOpen: false,
  keyboardHeight: 0,
  keyboardHookCalls: 0,
  query: {
    data: undefined as { events: ConvEvent[]; more?: boolean; sessionKey?: string } | undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null as Error | null,
  },
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[STATE_KEY] = rtState;

const NS = "hp-mobile-subagent-hooks-144";

installMobileTsxHooks({
  namespace: NS,
  transpileTs: true,
  stripBinaryRequires: true,
  resolveOverride(specifier, context) {
    const parent = context?.parentURL ?? "";
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier.endsWith("modules/pocket-native")) return v("pocket-native");
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return v("theme");
    if (specifier === "../lib/useKeyboardState" || specifier === "../../lib/useKeyboardState") return v("useKeyboardState");
    if (specifier === "../lib/relay" || specifier === "../../lib/relay") return v("relay");
    if (specifier === "../lib/attach" || specifier === "../../lib/attach") return v("attach");
    if (specifier === "./md") return v("md");
    if (specifier === "./ui") return v("ui");
    if (specifier === "./pocket" || specifier === "../pocket") return v("pocket");
    if (specifier === "./outbox" && parent.includes("/src/components/")) return v("comp-outbox");
    if (specifier === "./DocumentImage") return v("doc-image");
    if (specifier === "./icons") return v("icons");
    if (specifier === "./ModelBrandIcon") return v("model-icon");
    if (specifier === "./MobileLightboxModal") return v("lightbox");
    if (specifier === "./MobileTextSelectModal") return v("text-select");
    if (specifier === "./MobileComposerAttachments") return v("composer-att");
    if (specifier === "./MobileChatAttachmentBubbles") return v("chat-att-bubbles");
    if (specifier === "./MobileCommandCard") return v("cmd-card");
    if (specifier === "./PeerMessageRow") return v("peer-row");
    if (specifier === "./MobileChatEmptyNotice") return v("empty-notice");
    if (specifier === "./MobileChatPlaceholderState") return v("placeholder-state");
    if (specifier === "./PocketMobileComposerShell") return v("composer-shell");
    if (specifier === "./MobileSystemDeliverableView") return v("deliverable");
    return null;
  },
  stubs: {
    react: `
      const H = () => globalThis[${JSON.stringify(HOST_KEY)}];
      export function useState(init) { H().recordHook("useState"); return H().useState(init); }
      export function useRef(init) { H().recordHook("useRef"); return H().useRef(init); }
      export function useCallback(fn) { H().recordHook("useCallback"); return fn; }
      export function useMemo(fn) { H().recordHook("useMemo"); return fn(); }
      export function useEffect(fn, deps) { H().recordHook("useEffect"); return H().useEffect(fn, deps); }
      export function useLayoutEffect(fn, deps) { H().recordHook("useLayoutEffect"); return H().useEffect(fn, deps); }
      export function useSyncExternalStore(_sub, getSnap) { H().recordHook("useSyncExternalStore"); return getSnap(); }
      export function createContext(defaultValue) {
        const ctx = { _currentValue: defaultValue };
        ctx.Provider = ({ value, children }) => {
          const prev = ctx._currentValue;
          function PushCtx() { ctx._currentValue = value; return null; }
          function PopCtx() { ctx._currentValue = prev; return null; }
          return [createElement(PushCtx, null), children, createElement(PopCtx, null)];
        };
        return ctx;
      }
      export function useContext(ctx) { H().recordHook("useContext"); return ctx ? ctx._currentValue : undefined; }
      export function memo(c) { return c; }
      export function forwardRef(fn) { return function Forwarded(props) { return fn(props, props?.ref ?? null); }; }
      export const Fragment = Symbol.for("react.fragment");
      export function createElement(type, props, ...children) {
        const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
        return { $$type: "el", type, props: { ...(props || {}), ...(flat !== undefined ? { children: flat } : {}) } };
      }
      export default {
        useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect,
        useSyncExternalStore, createContext, useContext, memo, forwardRef, Fragment, createElement,
      };
    `,
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null; export const PocketAnimatedImageView = null;",
    "@react-native-async-storage/async-storage": `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`,
    "expo-secure-store": `export async function getItemAsync() { return "tok"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.47" }, nativeAppVersion: "0.3.47" };`,
    "expo-router": `export const router = { push() {}, replace() {}, navigate() {}, back() {} }; export function useFocusEffect() {} export function useIsFocused() { return true; } export function useLocalSearchParams() { return {}; }`,
    "expo-linking": `export async function openURL() { return true; } export async function getInitialURL() { return null; } export function addEventListener() { return { remove() {} }; }`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-haptics": `export const ImpactFeedbackStyle = { Light: "light" }; export async function selectionAsync() {} export async function impactAsync() {}`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "react-native-worklets": `export function scheduleOnRN(fn) { fn(); }`,
    "react-native-reanimated": `
      import { createElement } from "react";
      const AnimatedView = (p) => createElement("ReanimatedView", p, p?.children);
      export default { View: AnimatedView };
      export const FadeIn = { duration: (ms) => ({ __kind: "FadeIn", duration: ms }) };
      export const Easing = { bezier: () => (t) => t };
      export function useReducedMotion() { return false; }
      export function cancelAnimation() {}
      export function useSharedValue(v) { return { value: v, get: () => v, set: () => {} }; }
      export function useAnimatedStyle(fn) { return typeof fn === "function" ? fn() : {}; }
      export function withTiming(v) { return v; }
      export function withSpring(v) { return v; }
      export function withRepeat(v) { return v; }
    `,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); } export function IconButton(props) { return createElement("IconButton", props); }`,
    "@shopify/flash-list": `
      import { createElement } from "react";
      export function FlashList(props) { return createElement("FlashList", props); }
    `,
    "@tanstack/react-query": `
      export function useQuery() {
        const q = globalThis[${JSON.stringify(STATE_KEY)}].query;
        return { ...q, refetch: async () => ({ data: q.data }) };
      }
      export function useQueryClient() {
        return { invalidateQueries() {}, setQueryData() {}, removeQueries() {}, getQueryData() { return undefined; } };
      }
    `,
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const Image = makeHost("Image");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export const Modal = (props) => (props.visible ? createElement("Modal", props, props.children) : null);
      export const Pressable = makeHost("Pressable");
      export const FlatList = makeHost("FlatList");
      class AnimValue { constructor(v) { this._v = v; } setValue(v) { this._v = v; } stopAnimation() {} interpolate({ outputRange }) { return outputRange[0]; } }
      export const Animated = { Value: AnimValue, View: makeHost("AnimatedView"), Text: makeHost("AnimatedText"), timing: () => ({ start() {}, stop() {} }), spring: () => ({ start() {}, stop() {} }), sequence: () => ({ start() {}, stop() {} }), loop: () => ({ start() {}, stop() {} }) };
      export const PanResponder = { create: (h) => ({ panHandlers: h }) };
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Platform = { OS: "android", Version: 35, select: (m) => m.android ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const StyleSheet = { hairlineWidth: 0.5, absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }, create: (s) => s, flatten: (s) => (!s ? {} : Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s) };
    `,
    theme: `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(false); }
    `,
    useKeyboardState: `
      const H = () => globalThis[${JSON.stringify(HOST_KEY)}];
      export function useKeyboardState() {
        const s = globalThis[${JSON.stringify(STATE_KEY)}];
        s.keyboardHookCalls += 1;
        H().recordHook("useKeyboardState");
        return { keyboardOpen: s.keyboardOpen, keyboardHeight: s.keyboardHeight, keyboardScreenY: 844 - s.keyboardHeight, showSeq: 0, animationDuration: 0 };
      }
      export function bumpKeyboardShowSeq() {}
    `,
    relay: `export async function call() { return { ok: true }; } export function subscribe() { return () => {}; } export function pingNow() {}`,
    attach: `export function canPickImages() { return true; } export async function pickImages() { return []; } export function splitPictures(text) { return { text, lines: [], count: 0 }; }`,
    md: `import { createElement } from "react"; export const MdImageContext = { Provider: ({ children }) => children }; export function Md(props) { return createElement("Md", props, props.children); }`,
    ui: `import { createElement } from "react"; export const Card = (p) => createElement("Card", p, p.children); export const HarnessAvatar = (p) => createElement("HarnessAvatar", p); export const EmptyState = (p) => createElement("EmptyState", p); export const PocketToast = () => null;`,
    pocket: `import { createElement } from "react"; export const PocketButton = (p) => createElement("PocketButton", p, p.children); export const PocketSpinner = (p) => createElement("PocketSpinner", p);`,
    "comp-outbox": `import { createElement } from "react"; export const SendMark = (p) => createElement("SendMark", p);`,
    "doc-image": `export function DocumentImage() { return null; }`,
    icons: `import { createElement } from "react"; export const CuteIcon = (p) => createElement("CuteIcon", p);`,
    "model-icon": `import { createElement } from "react"; export const ModelBrandIcon = (p) => createElement("ModelBrandIcon", p);`,
    lightbox: `export function MobileLightboxModal() { return null; }`,
    "text-select": `export function MobileTextSelectModal() { return null; }`,
    "composer-att": `export function MobilePendingFileChips() { return null; }`,
    "chat-att-bubbles": `export function MobileSentFileChips() { return null; } export function MobileSentImageGrid() { return null; } export function MobileSentMediaCards() { return null; } export function resolveMobilePhotoGridLayout() { return { tileWidth: 80, tileHeight: 80, maxGridWidth: 260 }; }`,
    "cmd-card": `export function MobileCommandCard() { return null; }`,
    "peer-row": `export function PeerMessageRow() { return null; }`,
    "empty-notice": `import { createElement } from "react"; export function MobileChatEmptyNotice(p) { return createElement("MobileChatEmptyNotice", p); }`,
    "placeholder-state": `import { createElement } from "react"; export function MobileChatPlaceholderState(p) { return createElement("MobileChatPlaceholderState", p); }`,
    "composer-shell": `import { createElement } from "react"; export function PocketMobileComposerShell(p) { return createElement("PocketMobileComposerShell", p, p.children); } export function PocketFeatheredText(p) { return createElement("PocketFeatheredText", p); } export function PocketQuietProgressLine() { return null; } export function solveComposerFloatingRectAvoidance() { return { top: 8, bottom: 36, collided: false, fitsViewport: true, minClearance: 16 }; }`,
    deliverable: `export function MobileSystemDeliverableView({ fallback }) { return fallback ?? null; }`,
  },
});

const { ChatView } = (await import("../src/components/chat.tsx")) as unknown as {
  ChatView: (props: Record<string, unknown>) => unknown;
};

const baseAgent: Agent = {
  key: "dev-1/hc:t1",
  deviceId: "dev-1",
  source: "hc",
  localId: "t1",
  harness: "omp",
  status: "idle",
  sessionKey: "omp:main-session",
  cwd: "/workspace",
  name: "Test Agent",
} as Agent;

test("SessionChatView invokes an identical hook sequence across subagent loading, error, empty, and populated states", () => {
  host.reset();
  const sub = { agentId: "sub-1", label: "Research", sessionKey: "omp:sub-1" };

  // 1. Subagent loading state (hits early return #1)
  rtState.keyboardHookCalls = 0;
  rtState.query = { data: undefined, isLoading: true, isFetching: true, isError: false, error: null };
  host.render(ChatView, { agent: baseAgent, sub, active: true });
  const loadingCalls = rtState.keyboardHookCalls;

  // 2. Subagent events_error state (hits early return #2)
  rtState.keyboardHookCalls = 0;
  rtState.query = { data: undefined, isLoading: false, isFetching: false, isError: true, error: new Error("rpc timeout") };
  host.render(ChatView, { agent: baseAgent, sub, active: true });
  const errorCalls = rtState.keyboardHookCalls;

  // 3. Subagent empty state (hits early return #3)
  rtState.keyboardHookCalls = 0;
  rtState.query = { data: { events: [], more: false, sessionKey: "omp:sub-1" }, isLoading: false, isFetching: false, isError: false, error: null };
  host.render(ChatView, { agent: baseAgent, sub, active: true });
  const emptyCalls = rtState.keyboardHookCalls;

  // 4. Subagent populated state (passes all early returns and renders PocketMobileComposerShell)
  rtState.keyboardHookCalls = 0;
  rtState.query = {
    data: {
      events: [{ id: "e1", ts: 1700000000000, kind: "assistant_message", text: "Done" } as ConvEvent],
      more: false,
      sessionKey: "omp:sub-1",
    },
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
  };
  host.render(ChatView, { agent: baseAgent, sub, active: true });
  const populatedCalls = rtState.keyboardHookCalls;

  assert.equal(hookTraces.length, 4);
  const baseline = hookTraces[0]!.join(",");
  for (let i = 1; i < hookTraces.length; i += 1) {
    assert.equal(
      hookTraces[i]!.join(","),
      baseline,
      `Rules of Hooks violation on render #${i + 1}: expected ${hookTraces[0]!.length} hooks, got ${hookTraces[i]!.length}`,
    );
  }
  // useKeyboardState must be called exactly once per render (duplicate call removed)
  assert.equal(loadingCalls, 1);
  assert.equal(errorCalls, 1);
  assert.equal(emptyCalls, 1);
  assert.equal(populatedCalls, 1);
});
