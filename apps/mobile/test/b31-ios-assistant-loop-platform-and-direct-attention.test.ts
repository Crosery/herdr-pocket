/**
 * Permanent deterministic regression suite for v0.3.46-beta.31 Mobile fixes:
 * 1. P0 iOS `Maximum update depth exceeded` in `tabs/assistant`:
 *    - Zero inline `?? []` / `?? {}` unstable-snapshot Zustand selectors across `apps/mobile/src/`.
 *    - Real `useSyncExternalStore` referential-stability check (`Object.is(sel(s), sel(s))`) on
 *      `ExperimentalAssistantHub` & `MobileHeaderQuotaButton` under `overview === null` and heartbeat churn.
 * 2. P0 iOS 66s JS freeze + render loop in `DualLayerLivingAvatar` / `PhoneAssistantHero`:
 *    - Real compiled `DualLayerLivingAvatar` (`reducedMotion={false}`) with async `Animated.timing`
 *      and fresh `children`/`onReady` on every pass converges in 1 animation with 0 `stop()` cancellations.
 *    - `PhoneAssistantHero` decouples `DualLayerLivingAvatar.layerKey` from transient `status` prose.
 * 3. Secondary hardening:
 *    - `registerLiveMobileRoot` skips duplicate listener broadcasts when fields are unchanged.
 *    - `isMobileAgentHiddenBySpaceClose` performs pure reads without synchronous render-phase notifications.
 * 4. Normalized platform contract (`macos` / `windows` + legacy `darwin` / `win32`) across mobile surfaces.
 * 5. Old-turn direct-bot failure suppression in `summarizeMobileBotDirectTopics` after newer answered reply.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, BotRoomMessage, BotRoomSummary, Device } from "@herdr-pocket/protocol";
import {
  MOBILE_ROOT,
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualZustandMiddlewareSource,
  findNodes,
  installMobileTsxHooks,
  nodeFs,
  nodePath,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_B31_MOBILE_HOST__";
const STATE_KEY = "__HP_B31_MOBILE_STATE__";

const host = createInteractiveReactHost();
const rtState = {
  timingCalls: [] as Array<{ toValue: number; duration: number }>,
  stopCalls: 0,
  pendingAnims: [] as Array<() => void>,
  unstableSelectorErrors: [] as string[],
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[STATE_KEY] = rtState;

function resetRtState(): void {
  rtState.timingCalls = [];
  rtState.stopCalls = 0;
  rtState.pendingAnims = [];
  rtState.unstableSelectorErrors = [];
}

function createStrictZustandSource(globalStateKey: string): string {
  return `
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
        if (typeof selector !== "function") return state;
        const first = selector(state);
        const second = selector(state);
        if (!Object.is(first, second)) {
          const st = globalThis[${JSON.stringify(globalStateKey)}];
          st.unstableSelectorErrors.push("Unstable Zustand selector returned non-Object.is snapshots on identical state");
        }
        return first;
      };
      Object.assign(useStore, api);
      return useStore;
    }
    export function create(initializer) {
      return typeof initializer === "function" ? createImpl(initializer) : createImpl;
    }
  `;
}

function createReactSource(globalHostKey: string): string {
  return `
    const H = () => globalThis[${JSON.stringify(globalHostKey)}];
    export function useState(init) { return H().useState(init); }
    export function useRef(init) { return H().useRef(init); }
    export function useCallback(fn) { return fn; }
    export function useMemo(fn) { return fn(); }
    export function useEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useLayoutEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useSyncExternalStore(_sub, getSnap) {
      const a = getSnap();
      const b = getSnap();
      if (!Object.is(a, b)) throw new Error("useSyncExternalStore unstable snapshot");
      return a;
    }
    export function memo(c) { return c; }
    export function forwardRef(fn) { return function Forwarded(props) { return fn(props, props?.ref ?? null); }; }
    export const Fragment = Symbol.for("react.fragment");
    export function createElement(type, props, ...children) {
      const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
      return { $$type: "el", type, props: { ...(props || {}), ...(flat !== undefined ? { children: flat } : {}) } };
    }
    export default {
      useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect,
      useSyncExternalStore, memo, forwardRef, Fragment, createElement,
    };
  `;
}

const NS = "hp-b31-ios-loop";

installMobileTsxHooks({
  namespace: NS,
  transpileTs: true,
  stripBinaryRequires: true,
  resolveOverride(specifier) {
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier === "react") return v("react");
    if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") return v("jsx-runtime");
    if (specifier === "zustand") return v("zustand");
    if (specifier === "zustand/middleware") return v("zustand-mw");
    if (specifier === "react-native") return v("react-native");
    if (specifier === "react-native-paper") return v("paper");
    if (specifier === "react-native-safe-area-context") return v("safe-area");
    if (specifier === "react-native-reanimated") return v("reanimated");
    if (specifier === "react-native-worklets") return v("worklets");
    if (specifier === "@expo/vector-icons") return v("icons");
    if (specifier === "expo-haptics") return v("haptics");
    if (specifier === "expo-secure-store") return v("secure-store");
    if (specifier === "expo-constants") return v("expo-constants");
    if (specifier === "expo-linking") return v("expo-linking");
    if (specifier === "expo-clipboard") return v("expo-clipboard");
    if (specifier === "expo-crypto") return v("expo-crypto");
    if (specifier.endsWith("modules/pocket-native")) return v("pocket-native");
    if (specifier === "expo-router") return v("expo-router");
    if (specifier === "@react-native-async-storage/async-storage") return v("async-storage");
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return v("theme");
    if (specifier === "../../theme/pocketMotion" || specifier === "../theme/pocketMotion") return v("motion");
    if (specifier === "../lib/useKeyboardState" || specifier === "../../lib/useKeyboardState") return v("keyboard");
    if (specifier === "../MobileTopicSwitchSheet") return v("topic-sheet");
    if (specifier === "../MobileAssistantPhoneSheet") return v("phone-sheet");
    if (specifier === "../MobileStandaloneMemoModal") return v("memo-modal");
    if (specifier === "../MobileOnboardingPhoneCard") return v("onboarding-card");
    if (specifier === "./ExperimentalActiveRoomView") return v("active-room");
    if (specifier === "./mobilePhoneTeamRoomCreator") return v("team-creator");
    if (specifier === "./ExperimentalAssistantSheets") return v("assistant-sheets");
    if (specifier === "./MobileHudChrome") return v("hud-chrome");
    if (specifier === "./PhoneIdentityFields") return v("identity-fields");
    if (specifier === "../PocketKeyboardAvoidingView") return v("kav");
    if (specifier === "../pocket") return v("pocket");
    if (specifier === "./MobileQuotasModal") return v("quotas-modal");
    if (specifier === "../../lib/assistant") return v("assistant-store");
    if (specifier === "../lib/relay" || specifier === "../../lib/relay") return v("relay-stub");
    if (specifier === "../lib/mobileSessionEventsCache") return v("session-events-cache");
    if (specifier === "./StatusIndicatorGlyph") return v("status-glyph");
    if (specifier === "./relay" && true) return null;
    return null;
  },
  stubs: {
    "react": createReactSource(HOST_KEY),
    "jsx-runtime": createVirtualJsxRuntimeSource(),
    "zustand": createStrictZustandSource(STATE_KEY),
    "zustand-mw": createVirtualZustandMiddlewareSource(),
    "async-storage": `
      const mem = new Map();
      export default {
        getItem: async (k) => mem.get(k) ?? null,
        setItem: async (k, v) => { mem.set(k, v); },
        removeItem: async (k) => { mem.delete(k); },
      };
    `,
    "react-native": `
      import { createElement } from "react";
      const ST = () => globalThis[${JSON.stringify(STATE_KEY)}];
      class Value {
        constructor(v) { this._v = v; }
        setValue(v) { this._v = v; }
        interpolate() { return this; }
      }
      export const Animated = {
        Value,
        View: (p) => createElement("AnimatedView", p, p.children),
        timing(_val, cfg) {
          ST().timingCalls.push({ toValue: cfg.toValue, duration: cfg.duration });
          let stopped = false;
          return {
            start(cb) {
              ST().pendingAnims.push(() => { if (!stopped) cb?.({ finished: true }); });
            },
            stop() {
              stopped = true;
              ST().stopCalls += 1;
            },
          };
        },
        spring(_val, _cfg) { return { start(cb) { cb?.({ finished: true }); }, stop() {} }; },
        loop(a) { return a; },
        sequence(list) { return list[0] || { start() {}, stop() {} }; },
        parallel(list) { return { start(cb) { for (const a of list) a.start?.(); cb?.({ finished: true }); }, stop() {} }; },
      };
      export const View = (p) => createElement("View", p, p.children);
      export const Text = (p) => createElement("Text", p, p.children);
      export const TextInput = (p) => createElement("TextInput", p);
      export const Image = (p) => createElement("Image", p);
      export const Pressable = (p) => createElement("Pressable", p, typeof p.children === "function" ? p.children({ pressed: false }) : p.children);
      export const ScrollView = (p) => createElement("ScrollView", p, p.children);
      export const FlatList = (p) => createElement("FlatList", p);
      export const Modal = (p) => p.visible ? createElement("Modal", p, p.children) : null;
      export const Platform = { OS: "ios", select: (o) => o.ios ?? o.default };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const Keyboard = { dismiss() {}, addListener: () => ({ remove() {} }) };
      export const PanResponder = { create: () => ({ panHandlers: {} }) };
      export const StyleSheet = {
        create: (s) => s,
        hairlineWidth: 1,
        absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
      };
      export const useWindowDimensions = () => ({ width: 390, height: 844, scale: 3, fontScale: 1 });
      export default { Animated, View, Text, TextInput, Image, Pressable, ScrollView, FlatList, Modal, Platform, AppState, AccessibilityInfo, Keyboard, PanResponder, StyleSheet, useWindowDimensions };
    `,
    "paper": `
      import { createElement } from "react";
      export const Text = (p) => createElement("Text", p, p.children);
      export const IconButton = (p) => createElement("IconButton", p);
    `,
    "safe-area": `export const useSafeAreaInsets = () => ({ top: 44, right: 0, bottom: 34, left: 0 });`,
    "reanimated": `
      import { createElement } from "react";
      const Animated = { View: (p) => createElement("ReanimatedView", p, p.children) };
      export default Animated;
      export const Easing = { bezier: () => (t) => t, out: (f) => f, inOut: (f) => f, cubic: (t) => t };
      export const FadeIn = { duration: (ms) => ({ duration: ms }) };
      export const useReducedMotion = () => false;
      export const useSharedValue = (v) => ({ value: v, get() { return this.value; }, set(n) { this.value = n; } });
      export const useAnimatedStyle = (fn) => fn();
      export const withTiming = (v) => v;
      export const withSpring = (v) => v;
      export const withRepeat = (v) => v;
      export const cancelAnimation = () => {};
    `,
    "worklets": `export const scheduleOnRN = (fn, ...args) => fn(...args);`,
    "icons": `import { createElement } from "react"; export const MaterialCommunityIcons = (p) => createElement("Icon", p);`,
    "haptics": `export const ImpactFeedbackStyle = { Light: "light" }; export const impactAsync = async () => {};`,
    "secure-store": `export async function getItemAsync() { return "tok"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46" }, nativeAppVersion: "0.3.46" };`,
    "expo-linking": `export async function openURL() { return true; } export async function getInitialURL() { return null; } export function addEventListener() { return { remove() {} }; }`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); }`,
    "pocket-native": `export const PocketNative = null; export const PocketAnimatedImageView = null;`,
    "expo-router": `
      export const router = { push() {}, navigate() {}, replace() {}, back() {} };
      export const useIsFocused = () => true;
      export const useFocusEffect = () => {};
      export const useLocalSearchParams = () => ({});
      export const useRouter = () => router;
      export const useRootNavigation = () => null;
      export const useRootNavigationState = () => ({ key: "root-1" });
      export const useNavigationContainerRef = () => null;
    `,
    "theme": `
      export const usePalette = () => ({
        dark: false, page: "#fff", surface: "#fff", surface2: "#f5f5f5", surface3: "#eee",
        ink: "#111", muted: "#666", divider: "#ddd", error: "#e11d48", errorContainer: "#ffe4e6",
        errorBorder: "#fda4af", warn: "#d97706", warnContainer: "#fef3c7", mint: "#10b981",
        accent: "#ec4899", accentContainer: "#fce7f3", accentBorder: "#f9a8d4", accentText: "#9d174d",
      });
    `,
    "motion": `
      export const POCKET_SPRING = { snappy: {}, morph: {}, hudSnap: {} };
      export const POCKET_MOTION_MS = { morph: 220 };
      export const resolveMotionDuration = (ms, reduced) => (reduced ? 0 : ms);
      export const useReducedMotionFlag = () => false;
      export const useAppActiveFlag = () => true;
      export const triggerCommitHaptic = () => {};
    `,
    "keyboard": `export const useKeyboardState = () => ({ keyboardOpen: false, keyboardHeight: 0, keyboardScreenY: 844 });`,
    "topic-sheet": `import { createElement } from "react"; export const MobileTopicSwitchSheet = (p) => createElement("MobileTopicSwitchSheet", p);`,
    "phone-sheet": `import { createElement } from "react"; export const MobileAssistantPhoneSheet = (p) => createElement("MobileAssistantPhoneSheet", p);`,
    "memo-modal": `import { createElement } from "react"; export const MobileStandaloneMemoModal = () => null;`,
    "onboarding-card": `
      import { createElement } from "react";
      export const MobileSinglePhoneEntryButton = (p) => createElement("MobileSinglePhoneEntryButton", p);
      export const consumePendingMobilePhoneLaunch = () => null;
      export const subscribePendingMobilePhoneLaunch = () => () => {};
    `,
    "active-room": `export const ExperimentalActiveRoomView = () => null;`,
    "team-creator": `export const MobilePhoneTeamRoomCreator = () => null; export const mobileRoomRosterKey = () => "";`,
    "assistant-sheets": `export const ExperimentalNeedsYouSheet = () => null; export const ExperimentalWorkspaceSheet = () => null;`,
    "hud-chrome": `
      import { createElement } from "react";
      export const RadioTelemetryBar = (p) => createElement("RadioTelemetryBar", p);
      export const TacticalInstrumentKey = (p) => createElement("TacticalInstrumentKey", p);
      export const PerforatedTicketHeader = (p) => createElement("PerforatedTicketHeader", p, p.children);
      export const TacticalHardFrame = (p) => createElement("TacticalHardFrame", p, p.children);
      export const TelemetryStamp = (p) => createElement("TelemetryStamp", p, p.children);
      export const resolveRadioHudPalette = () => ({ signalCyan: "#06b6d4", signalOrange: "#f97316" });
    `,
    "identity-fields": `export const PhoneIdentityFields = () => null; export const ProfileSummary = () => null; export const usePhoneProfile = () => ({});`,
    "kav": `import { createElement } from "react"; export const PocketKeyboardAvoidingView = (p) => createElement("KAV", p, p.children);`,
    "pocket": `export const PocketSheet = () => null;`,
    "quotas-modal": `export const MobileQuotasModal = () => null; export const useMobileMultiHostQuotas = () => ({});`,
    "assistant-store": `
      import { create } from "zustand";
      export const useAssistant = create(() => ({ items: [], busy: false }));
    `,
    "relay-stub": `
      export const relay = { request: async () => ({}), rpc: async () => ({}) };
      export const getRelayBaseUrl = () => "https://pocket.example.com";
      export const getRelayAuthHeaders = async () => ({});
    `,
    "session-events-cache": `export const prefetchMobileSessionEvents = async () => {};`,
    "status-glyph": `import { createElement } from "react"; export const StatusIndicatorGlyph = (p) => createElement("StatusIndicatorGlyph", p);`,
  },
});

const { DualLayerLivingAvatar } = await import("../src/components/MobileMuseElements.tsx");
const { PhoneAssistantHero } = await import("../src/components/experimental/PhoneAssistantHero.tsx");
const { ExperimentalAssistantHub } = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const { MobileHeaderQuotaButton } = await import("../src/components/MobileHeaderQuotaButton.tsx");
const { MobileSessionRow } = await import("../src/components/MobileSessionRow.tsx");
const { sessionPreview } = await import("../src/lib/sessionAttention.ts");
const { agentTitle } = await import("../src/lib/format.ts");
const { useLive } = await import("../src/lib/store.ts");
const { useMobileProjectBots } = await import("../src/lib/mobileProjectBotClient.ts");
const {
  allocateMobileRootGeneration,
  registerLiveMobileRoot,
  resetLiveMobileRootRegistryForTest,
  subscribeLiveMobileRoot,
} = await import("../src/lib/routerReadiness.ts");
const {
  isMobileAgentHiddenBySpaceClose,
  resetMobileSpaceCloseForTest,
  runNonBlockingMobileSpaceDelete,
  subscribeMobileSpaceClosing,
} = await import("../src/lib/mobileSpaceDelete.ts");
const { summarizeMobileBotDirectTopics } = await import("../src/lib/mobileDeletionTombstones.ts");
const { formatHostMetricsSheetSub } = await import("../src/lib/hostMetricsSheetModel.ts");

type DirentLike = { name: string; isDirectory(): boolean };
const readdirWithTypes = (nodeFs as unknown as {
  readdirSync(dir: string, opts: { withFileTypes: true }): DirentLike[];
}).readdirSync;

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirWithTypes(dir, { withFileTypes: true })) {
    const full = nodePath.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("1. P0 iOS Maximum update depth exceeded — Zustand selector snapshot stability", () => {
  test("zero Zustand selectors in apps/mobile/src allocate fresh inline arrays/objects", () => {
    const srcRoot = nodePath.join(MOBILE_ROOT, "src");
    const files = walkTsFiles(srcRoot);
    const unstableSelectorRe =
      /use[A-Z][A-Za-z0-9]*\(\s*\(?[a-zA-Z0-9_]+\)?\s*=>[^\n]*(?:\?\?\s*(?:\[\]|\{\})|\|\|\s*(?:\[\]|\{\}))/g;
    const violations: string[] = [];
    for (const file of files) {
      const content = nodeFs.readFileSync(file, "utf8");
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (unstableSelectorRe.test(lines[i]!)) {
          violations.push(`${file.slice(MOBILE_ROOT.length + 1)}:${i + 1}: ${lines[i]!.trim()}`);
        }
        unstableSelectorRe.lastIndex = 0;
      }
    }
    assert.deepEqual(violations, [], `Unstable Zustand selectors cause React 19 Maximum update depth exceeded:\n${violations.join("\n")}`);
  });

  test("ExperimentalAssistantHub & LazyTopicSheetHost keep overview=null selector snapshots referentially stable", async () => {
    host.reset();
    resetRtState();
    useMobileProjectBots.setState({ overview: null });

    const pal = {
      dark: false, page: "#fff", surface: "#fff", surface2: "#f5f5f5", surface3: "#eee",
      ink: "#111", muted: "#666", divider: "#ddd", error: "#e11d48", errorContainer: "#ffe4e6",
      errorBorder: "#fda4af", warn: "#d97706", warnContainer: "#fef3c7", mint: "#10b981",
      accent: "#ec4899", accentContainer: "#fce7f3", accentBorder: "#f9a8d4", accentText: "#9d174d",
    } as never;
    const hostDev: Device = {
      id: "h1", name: "Studio", kind: "host", platform: "macos", online: true, createdAt: 1, lastSeenAt: 2,
    };
    useLive.setState({ devices: { h1: hostDev }, agents: { h1: [] } });

    const hubProps = {
      palette: pal,
      assistantName: "小羊",
      statusLine: "随时待命",
      workspace: "工作空间",
      online: true,
      busy: false,
      coveredByCall: false,
      renderCompanion: (size: number) => ({ $$type: "el", type: "Mascot", props: { size } }),
      renderChatBody: () => ({ $$type: "el", type: "ChatBody", props: {} }),
      renderComposer: () => ({ $$type: "el", type: "Composer", props: {} }),
      onOpenPicker: () => {},
      onError: () => {},
      onSendFollowUp: async () => true,
    };

    // 1) Cold mount with overview === null (exact beta.30 iOS crash scenario)
    let tree = host.render(ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
    host.flushEffects();
    assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-assistant-hub").length, 1);
    assert.deepEqual(rtState.unstableSelectorErrors, []);

    // 2) Open topic sheet via header left-swipe -> mounts LazyTopicSheetHost with overview === null
    const swipeHeader = findNodes(
      tree,
      (n) => typeof n.props.onTouchStart === "function" && typeof n.props.onTouchEnd === "function",
    )[0];
    assert.ok(swipeHeader, "ExperimentalAssistantHub header swipe view must exist");
    (swipeHeader.props.onTouchStart as (e: unknown) => void)({ nativeEvent: { pageX: 240, pageY: 60 } });
    (swipeHeader.props.onTouchEnd as (e: unknown) => void)({ nativeEvent: { pageX: 160, pageY: 62 } });
    tree = host.render(ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
    host.flushEffects();
    await new Promise((r) => setTimeout(r, 10));
    tree = host.render(ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
    host.flushEffects();
    assert.equal(findNodes(tree, (n) => n.tag === "MobileTopicSwitchSheet").length, 1);
    assert.deepEqual(rtState.unstableSelectorErrors, []);

    // 3) Render MobileHeaderQuotaButton under strict Zustand snapshot checks
    host.reset();
    const quotaTree = host.render(MobileHeaderQuotaButton as unknown as (p: Record<string, unknown>) => unknown, {
      palette: pal,
      compact: true,
    });
    assert.equal(findNodes(quotaTree, (n) => n.props.testID === "mobile-topbar-quota-dot").length, 1);
    assert.deepEqual(rtState.unstableSelectorErrors, []);
  });
});

describe("2. P0 iOS 66s JS freeze — DualLayerLivingAvatar & PhoneAssistantHero bounded renders", () => {
  test("DualLayerLivingAvatar starts exactly ONE crossfade and 0 stop() cancellations across repeated renders with fresh children/onReady", () => {
    host.reset();
    resetRtState();

    let readyCalls = 0;
    const renderPass = (key: string, tick: number) => {
      const tree = host.render(DualLayerLivingAvatar as unknown as (p: Record<string, unknown>) => unknown, {
        layerKey: key,
        size: 72,
        reducedMotion: false,
        onReady: () => { readyCalls += 1; },
        children: { $$type: "el", type: "CompanionTick", props: { tick } },
      });
      host.flushEffects();
      return tree;
    };

    // Initial mount
    renderPass("小羊", 0);
    assert.equal(rtState.timingCalls.length, 0);
    assert.equal(rtState.stopCalls, 0);

    // Switch layerKey with fresh children & fresh onReady on 8 consecutive renders while animation is still in flight
    let tree = renderPass("小鹿", 1);
    for (let tick = 2; tick <= 8; tick += 1) {
      tree = renderPass("小鹿", tick);
    }

    assert.equal(rtState.timingCalls.length, 1, "must start crossfade exactly once per layerKey change (no infinite loop)");
    assert.equal(rtState.stopCalls, 0, "must never cancel and restart its own in-flight crossfade on re-renders");
    assert.equal(rtState.pendingAnims.length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "dual-layer-living-avatar-incoming").length, 1);

    // Complete the single animation -> settles cleanly and clears incoming layer
    rtState.pendingAnims.shift()!();
    tree = renderPass("小鹿", 9);
    assert.equal(readyCalls, 1);
    assert.equal(rtState.timingCalls.length, 1);
    assert.equal(rtState.stopCalls, 0);
    assert.equal(findNodes(tree, (n) => n.props.testID === "dual-layer-living-avatar-incoming").length, 0);
  });

  test("PhoneAssistantHero does not trigger DualLayerLivingAvatar crossfades when status prose changes", () => {
    host.reset();
    resetRtState();

    const renderHero = (status: string) => {
      const tree = host.render(PhoneAssistantHero as unknown as (p: Record<string, unknown>) => unknown, {
        name: "小羊",
        status,
        workspace: "工作空间",
        active: true,
        compact: false,
        renderCompanion: (size: number) => ({ $$type: "el", type: "Mascot", props: { size, status } }),
      });
      host.flushEffects();
      return tree;
    };

    renderHero("等待重连…");
    renderHero("随时待命");
    renderHero("思考中…");
    renderHero("随时待命");

    assert.equal(rtState.timingCalls.length, 0, "status text changes must NOT restart avatar layer crossfades");
    assert.equal(rtState.stopCalls, 0);
  });
});

describe("3. Secondary mobile hardening — routerReadiness & mobileSpaceDelete", () => {
  test("registerLiveMobileRoot skips redundant notifications for identical bindings", () => {
    resetLiveMobileRootRegistryForTest();
    let notifications = 0;
    const unsub = subscribeLiveMobileRoot(() => { notifications += 1; });

    const gen = allocateMobileRootGeneration();
    const fakeRouter = { push() {}, navigate() {}, replace() {}, back() {} };
    const binding = { generation: gen, router: fakeRouter, rootNav: null, rootStateKey: "root-a" };

    registerLiveMobileRoot(binding);
    registerLiveMobileRoot({ ...binding });
    registerLiveMobileRoot({ ...binding });
    assert.equal(notifications, 1, "identical binding re-registrations must not broadcast");

    registerLiveMobileRoot({ ...binding, rootStateKey: "root-b" });
    assert.equal(notifications, 2, "real state key change must still broadcast");
    unsub();
    resetLiveMobileRootRegistryForTest();
  });

  test("isMobileAgentHiddenBySpaceClose never notifies subscribers synchronously during render reads", async () => {
    resetMobileSpaceCloseForTest();
    await runNonBlockingMobileSpaceDelete({
      target: { host: "h1", spaceId: "sp-1", name: "空间A", count: 1 },
      agentKeys: ["h1/ag-1"],
      callRpc: async () => ({ ok: true }),
      dismissDialog: () => {},
      onRefresh: () => {},
      onToast: () => {},
    });

    let syncCalls = 0;
    const unsub = subscribeMobileSpaceClosing(() => { syncCalls += 1; });
    const futureNow = Date.now() + 120_000;
    const hidden = isMobileAgentHiddenBySpaceClose(
      { key: "h1/ag-1", deviceId: "h1", spaceId: "sp-1" },
      "空间A",
      "sp-1",
      undefined,
      futureNow,
    );
    assert.equal(hidden, false, "expired confirmation must stop hiding the agent");
    assert.equal(syncCalls, 0, "render-phase read must NEVER trigger synchronous subscriber notifications");
    unsub();
    resetMobileSpaceCloseForTest();
  });
});

describe("4. Normalized platform contract (macos/windows + legacy darwin/win32) across mobile UI", () => {
  test("hostMetricsSheetModel & mobile platform label/icon maps support canonical macos/windows", () => {
    const avail = {
      state: "online_relay" as const,
      isDirect: false,
      relayDisconnected: false,
      reachable: true,
      canInteractHost: true,
    };
    const macSub = formatHostMetricsSheetSub({ name: "Mac", platform: "macos" }, avail);
    const winSub = formatHostMetricsSheetSub({ name: "Win", platform: "windows" }, avail);
    assert.equal(macSub, "Mac · macOS · 在线");
    assert.equal(winSub, "Win · Windows · 在线");

    const platformFiles = [
      "src/app/(tabs)/devices.tsx",
      "src/app/join.tsx",
      "src/components/AgentsHubV3.tsx",
      "src/components/HostToolsSheet.tsx",
      "src/components/MobilePortalModal.tsx",
    ];
    for (const rel of platformFiles) {
      const content = nodeFs.readFileSync(nodePath.join(MOBILE_ROOT, rel), "utf8");
      assert.match(content, /\bmacos\b/, `${rel} must recognize canonical 'macos' platform`);
      if (!rel.endsWith("MobilePortalModal.tsx")) {
        assert.match(content, /\bwindows\b/, `${rel} must recognize canonical 'windows' platform`);
      }
    }
  });
});

describe("5. Mobile direct-bot old-turn failure suppression after newer answered reply", () => {
  test("clears historical failed turn once a newer answered bot turn exists, while surfacing latest unresolved failure", () => {
    const room: BotRoomSummary = {
      roomId: "dm-bot-1",
      kind: "direct",
      directBotId: "bot-1",
      name: "项目助理",
      topicName: "排障",
      memberBotIds: ["bot-1"],
      leadBotId: "bot-1",
      replyMode: "lead",
      busy: false,
      sequence: 16,
      stoppedThroughSequence: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_016_000,
    };
    const resolvedMsgs: BotRoomMessage[] = [
      { messageId: "m14", roomId: "dm-bot-1", role: "system", botId: "bot-1", text: "上轮执行失败", sequence: 14, createdAt: 14, runStatus: "failed", failureCode: "timeout" },
      { messageId: "m15", roomId: "dm-bot-1", role: "user", text: "重试一下", sequence: 15, createdAt: 15 },
      { messageId: "m16", roomId: "dm-bot-1", role: "bot", botId: "bot-1", text: "已完成修复", sequence: 16, createdAt: 16, runStatus: "answered" },
    ];
    const resolved = summarizeMobileBotDirectTopics("bot-1", [room], { "dm-bot-1": resolvedMsgs });
    assert.equal(resolved.hasFailure, false);
    assert.equal(resolved.unresolvedFailureCount, 0);

    const unresolvedMsgs: BotRoomMessage[] = [
      ...resolvedMsgs,
      { messageId: "m17", roomId: "dm-bot-1", role: "user", text: "再查一次", sequence: 17, createdAt: 17 },
      { messageId: "m18", roomId: "dm-bot-1", role: "system", botId: "bot-1", text: "本轮失败", sequence: 18, createdAt: 18, runStatus: "failed", failureCode: "cloud_error" },
    ];
    const unresolved = summarizeMobileBotDirectTopics("bot-1", [{ ...room, sequence: 18 }], { "dm-bot-1": unresolvedMsgs });
    assert.equal(unresolved.hasFailure, true);
    assert.equal(unresolved.unresolvedFailureCount, 1);
    assert.equal(unresolved.failureCode, "cloud_error");
  });
});

describe("6. Completed session preview & MobileSessionRow never fabricate '会话遇到问题，请打开查看详情'", () => {
  test("sessionPreview preserves normal prose/JSON previews and suppresses false alarms on completed sessions while keeping real transport error summaries", () => {
    // Normal prose containing JSON or trailing truncated `{` must NEVER be rewritten into an error!
    assert.equal(
      sessionPreview('已更新 package.json 的 {"scripts": {"build": "vite"}}'),
      '已更新 package.json 的 {"scripts": {"build": "vite"}}',
    );
    assert.equal(sessionPreview("已完成文件修复 {"), "已完成文件修复 {");
    assert.equal(sessionPreview('{"status":"ok","summary":"全部测试已通过"}'), "全部测试已通过");
    assert.equal(sessionPreview('{"ok":true,"count":3}'), "");
    assert.equal(sessionPreview('["a.ts","b.ts"]'), "");

    // Healthy completed session with truncated raw JSON must return "" (never fake error alarm).
    assert.equal(sessionPreview('{"typ', { completed: true, errored: false }), "");
    assert.equal(sessionPreview('失败：{"error":{"type":"rate_limit_error"}}', { completed: true, errored: false }), "");

    // Real errors / uncompleted raw transport dumps still summarize cleanly with zero JSON leakage.
    assert.ok(sessionPreview('{"typ').includes("打开查看"));
    assert.ok(sessionPreview('失败：{"error":{"type":"rate_limit_error"}}', { errored: true }).includes("频繁"));
    assert.ok(sessionPreview(String.raw`{\"error\":\"invalid_api_key\"}`, { errored: true }).includes("登录"));
    assert.ok(sessionPreview('[{"message":"network timeout"}]').includes("网络"));

    // agentTitle for completed agent never falls back to fake error text.
    const completedAgent = {
      key: "h1/hc:done-1",
      deviceId: "h1",
      localId: "done-1",
      source: "hc",
      harness: "codex",
      status: "idle",
      lastTurnDone: true,
      errored: false,
      cwd: "/workspace/pocket",
      preview: '{"typ',
      updatedAt: 1_700_000_000_000,
    } as Agent;
    assert.equal(agentTitle(completedAgent), "pocket");
  });

  test("compiled MobileSessionRow renders green 已完成 without fake error copy and keeps real errored translation prioritized", () => {
    host.reset();
    resetRtState();
    const pal = {
      dark: false, page: "#fff", surface: "#fff", surface2: "#f5f5f5", surface3: "#eee",
      ink: "#111", muted: "#666", divider: "#ddd", error: "#e11d48", errorContainer: "#ffe4e6",
      errorBorder: "#fda4af", warn: "#d97706", warnContainer: "#fef3c7", mint: "#10b981",
      accent: "#ec4899", accentContainer: "#fce7f3", accentBorder: "#f9a8d4", accentText: "#9d174d",
      ok: "#10b981", okContainer: "#d1fae5", cobalt: "#2563eb",
    } as never;

    for (const preview of ['{"typ', '{"ok":true,"count":2}', '已完成配置 {"port":3000}', "已修改 {"]) {
      host.reset();
      const doneAgent: Agent = {
        key: "h1/hc:done-row",
        deviceId: "h1",
        localId: "done-row",
        source: "hc",
        harness: "codex",
        status: "idle",
        lastTurnDone: true,
        errored: false,
        title: "重构发布脚本",
        where: "herdr-pocket / 1",
        cwd: "/workspace/herdr-pocket",
        preview,
        updatedAt: Date.now() - 60_000,
      } as Agent;
      const tree = host.render(MobileSessionRow as unknown as (p: Record<string, unknown>) => unknown, {
        agent: doneAgent,
        online: true,
        palette: pal,
        hostName: "我的 Mac",
        showSpaceName: true,
        onPress: () => {},
      });
      const text = collectText(tree);
      assert.ok(text.includes("已完成"), `expected 已完成 for preview=${preview}, got: ${text}`);
      assert.equal(text.includes("会话遇到问题"), false, `completed row must NEVER show fake error copy for preview=${preview}: ${text}`);
      const originNode = findNodes(tree, (n) => n.props.testID === "mobile-session-row-status-origin")[0];
      assert.ok(originNode, "completed row must render trailing origin");
      assert.ok(collectText([originNode]).startsWith("· 我的 Mac"), `completed row origin must start with hostName, got: ${collectText([originNode])}`);
    }

    // Real errored row still prioritizes translated error message right after 出错了.
    host.reset();
    const errAgent: Agent = {
      key: "h1/hc:err-row",
      deviceId: "h1",
      localId: "err-row",
      source: "hc",
      harness: "claude",
      status: "idle",
      errored: true,
      title: "拉取远程接口",
      where: "herdr-pocket / 2",
      cwd: "/workspace/herdr-pocket",
      preview: '失败：{"error":{"type":"rate_limit_error"}}',
      updatedAt: Date.now() - 60_000,
    } as Agent;
    const errTree = host.render(MobileSessionRow as unknown as (p: Record<string, unknown>) => unknown, {
      agent: errAgent,
      online: true,
      palette: pal,
      hostName: "我的 Mac",
      showSpaceName: true,
      onPress: () => {},
    });
    const errOrigin = findNodes(errTree, (n) => n.props.testID === "mobile-session-row-status-origin")[0];
    assert.ok(errOrigin);
    assert.ok(collectText([errOrigin]).includes("请求过于频繁，请稍后再试"));
  });
});
