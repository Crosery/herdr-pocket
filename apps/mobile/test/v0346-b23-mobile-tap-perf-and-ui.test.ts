/**
 * Permanent deterministic regression suite for T-046 / T-050 / T-055 / T-056:
 * - T-046: Zero unrelated re-renders on heartbeats (ref-guarded selectors, memoized Chrome/TabBar/Settings),
 *   permanently stable `CellRendererComponent` + `keyboardShouldPersistTaps="handled"`, V3 Composer Send
 *   zero-swallow during `working -> idle`, cached `expo-haptics` (zero repeated dynamic imports),
 *   cached Keychain `loadToken()`, single-flight + TTL coalescing on welcome/focus REST bursts,
 *   and `mobileNavGuard` rapid switching with zero swallowed taps.
 * - T-050: Single authoritative live execution status line in Mobile `AssistantExecChain`
 *   (`resolveMobileExecHeaderSummary`).
 * - T-056: Redesigned Inset Grouped `ExperimentalTeamSheet` (real companion avatar, specialist monogram,
 *   zero harsh primary black border, zero "0 项待处理", light inline room creation) across Light & Dark.
 * - T-055: `MobileOpenCuRuntimePanel` cached Toggle & pill-surface craft across Light & Dark.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  Agent,
  AssistantItem,
  Device,
  ProjectBotOverviewSnapshot,
} from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_B23_TAP_PERF_HOST__";
const HAPTIC_IMPORT_COUNT_KEY = "__HP_B23_HAPTIC_IMPORTS__";
const HAPTIC_SELECT_COUNT_KEY = "__HP_B23_HAPTIC_SELECTS__";
const SECURE_STORE_GETS_KEY = "__HP_B23_SECURE_GETS__";
const SECURE_STORE_MAP_KEY = "__HP_B23_SECURE_MAP__";
const PREFETCH_LOG_KEY = "__HP_B23_PREFETCH_LOG__";
const PAN_CREATE_COUNT_KEY = "__HP_B23_PAN_CREATES__";
const REDUCED_LISTENERS_KEY = "__HP_B23_REDUCED_LISTENERS__";

const host = createInteractiveReactHost();
const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[HAPTIC_IMPORT_COUNT_KEY] = 0;
g[HAPTIC_SELECT_COUNT_KEY] = 0;
g[SECURE_STORE_GETS_KEY] = 0;
g[SECURE_STORE_MAP_KEY] = new Map<string, string>();
g[PREFETCH_LOG_KEY] = [] as Array<{ hostId: string; key: string; sessionKey?: string }>;
g[PAN_CREATE_COUNT_KEY] = 0;
g[REDUCED_LISTENERS_KEY] = new Set<(enabled: boolean) => void>();

const NS = "hp-b23-mobile-tap-perf";

function createMemoAwareReactSource(): string {
  return `
    const H = () => globalThis[${JSON.stringify(HOST_KEY)}];
    function sameDeps(a, b) {
      if (!a || !b || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (!Object.is(a[i], b[i])) return false;
      }
      return true;
    }
    export function useState(init) { return H().useState(init); }
    export function useRef(init) { return H().useRef(init); }
    export function useCallback(fn, deps) {
      const ref = H().useRef(null);
      if (!ref.current || !sameDeps(ref.current.deps, deps)) {
        ref.current = { deps, fn };
      }
      return ref.current.fn;
    }
    export function useMemo(factory, deps) {
      const ref = H().useRef(null);
      if (!ref.current || !sameDeps(ref.current.deps, deps)) {
        ref.current = { deps, value: factory() };
      }
      return ref.current.value;
    }
    export function useEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useLayoutEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useSyncExternalStore(_sub, getSnapshot) { return getSnapshot(); }
    export function createContext(defaultValue) {
      const ctx = { _currentValue: defaultValue };
      ctx.Provider = ({ value, children }) => {
        const prev = ctx._currentValue;
        ctx._currentValue = value;
        const out = createElement(Fragment, null, children);
        ctx._currentValue = prev;
        return out;
      };
      return ctx;
    }
    export function useContext(ctx) { return ctx ? ctx._currentValue : undefined; }
    export function memo(c, compare) {
      if (compare) {
        const wrapped = function Memoized(props) { return c(props); };
        wrapped._compare = compare;
        wrapped._inner = c;
        return wrapped;
      }
      return c;
    }
    export function forwardRef(fn) { return function Forwarded(props) { return fn(props, props?.ref ?? null); }; }
    export const Fragment = Symbol.for("react.fragment");
    export function createElement(type, props, ...children) {
      const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
      return { $$type: "el", type, props: { ...(props || {}), ...(flat !== undefined ? { children: flat } : {}) } };
    }
    export default {
      useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect, useSyncExternalStore,
      createContext, useContext, memo, forwardRef, Fragment, createElement,
    };
  `;
}

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier === "../../theme/theme" || specifier === "../theme/theme") return v("theme");
    if (specifier === "../pocket" || specifier === "./pocket") return v("pocket");
    if (specifier === "../lib/mobileSessionEventsCache" || specifier === "../../lib/mobileSessionEventsCache") {
      return v("events-cache");
    }
    if (specifier === "./assistantAttachments") return v("asst-attachments");
    if (specifier === "./mobileBotRoomLiveSync") return v("room-live");
    if (specifier === "./rows" || specifier === "../rows") return v("rows");
    if (specifier === "./ui" || specifier === "../ui") return v("ui");
    if (specifier === "./icons" || specifier === "../icons") return v("cute-icons");
    if (specifier === "./ModelBrandIcon") return v("model-brand");
    if (specifier === "./CreateAgentSheet" || specifier === "../CreateAgentSheet") return v("null-sheet");
    if (specifier === "./HostMetricsSheet" || specifier === "../HostMetricsSheet") return v("null-sheet");
    if (specifier === "./HostToolsSheet" || specifier === "../HostToolsSheet") return v("null-sheet");
    if (specifier === "./MobilePortalModal" || specifier === "../MobilePortalModal") return v("null-sheet");
    if (specifier === "./MobileSmartSearchResults" || specifier === "../MobileSmartSearchResults") return v("smart-search");
    if (specifier === "./ExperimentalSessionsSheets") return v("sessions-sheets");
    if (specifier === "./ExperimentalActiveRoomView") return v("active-room");
    if (specifier === "./PhoneAssistantHero") return v("phone-hero");
    if (specifier === "./agents" || specifier === "../agents") return v("agents-stub");
    if (specifier === "../lib/relay" || specifier === "../../lib/relay") return v("relay-stub");
    if (specifier === "../lib/useKeyboardState" || specifier === "../../lib/useKeyboardState") return v("kb-stub");
    return null;
  },
  stubs: {
    react: createMemoAwareReactSource(),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const makeTag = (name) => (props) => createElement(name, props, props?.children);
      export const View = makeTag("View");
      export const Text = makeTag("Text");
      export const Pressable = (props) => {
        const style = typeof props?.style === "function" ? props.style({ pressed: false }) : props?.style;
        const children = typeof props?.children === "function" ? props.children({ pressed: false }) : props?.children;
        return createElement("Pressable", { ...props, style }, children);
      };
      export const ScrollView = makeTag("ScrollView");
      export const FlatList = (props) => {
        const items = Array.isArray(props?.data) ? props.data : [];
        const rendered = items.map((item, index) => {
          const el = props.renderItem?.({ item, index }) ?? null;
          if (props.CellRendererComponent) {
            return createElement(props.CellRendererComponent, { key: props.keyExtractor?.(item, index) ?? index, index, item }, el);
          }
          return el;
        });
        return createElement("FlatList", props, rendered);
      };
      export const RefreshControl = makeTag("RefreshControl");
      export const TextInput = makeTag("TextInput");
      export const ActivityIndicator = makeTag("ActivityIndicator");
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const Keyboard = { dismiss: () => {} };
      export const Linking = { openURL: async () => true };
      export const PixelRatio = { getFontScale: () => 1 };
      export const StyleSheet = {
        hairlineWidth: 0.5,
        create: (s) => s,
        flatten: (s) => Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : (s || {}),
      };
      export const useWindowDimensions = () => ({ width: 390, height: 844 });
      export const AccessibilityInfo = {
        isReduceMotionEnabled: () => Promise.resolve(false),
        addEventListener: (_name, fn) => {
          globalThis[${JSON.stringify(REDUCED_LISTENERS_KEY)}].add(fn);
          return { remove: () => globalThis[${JSON.stringify(REDUCED_LISTENERS_KEY)}].delete(fn) };
        },
      };
      export const AppState = {
        currentState: "active",
        addEventListener: () => ({ remove: () => {} }),
      };
      class AnimVal {
        constructor(v) { this._v = v; }
        setValue(v) { this._v = v; }
      }
      export const Animated = {
        Value: AnimVal,
        View: makeTag("AnimatedView"),
        timing: (val, cfg) => ({ start: () => val?.setValue?.(cfg?.toValue ?? 0), stop: () => {} }),
        sequence: () => ({ start: () => {}, stop: () => {} }),
        parallel: () => ({ start: () => {}, stop: () => {} }),
        loop: () => ({ start: () => {}, stop: () => {} }),
      };
      export const PanResponder = {
        create: (cfg) => {
          globalThis[${JSON.stringify(PAN_CREATE_COUNT_KEY)}] += 1;
          return { panHandlers: { _panId: globalThis[${JSON.stringify(PAN_CREATE_COUNT_KEY)}], _cfg: cfg } };
        },
      };
    `,
    "react-native-paper": `import { createElement } from "react"; export const Text = (props) => createElement("Text", props, props?.children);`,
    "react-native-safe-area-context": `export const useSafeAreaInsets = () => ({ top: 44, bottom: 34, left: 0, right: 0 });`,
    "@expo/vector-icons": `import { createElement } from "react"; export const MaterialCommunityIcons = (props) => createElement("Icon", props);`,
    "@tanstack/react-query": `export const useQueryClient = () => ({ getQueryData: () => undefined, invalidateQueries: () => {} });`,
    "@react-native-async-storage/async-storage": `const m = new Map(); export default { getItem: async (k) => m.get(k) ?? null, setItem: async (k, v) => { m.set(k, v); }, removeItem: async (k) => { m.delete(k); } };`,
    "expo-router": `export const router = { push: () => {}, replace: () => {}, navigate: () => {}, back: () => {}, canGoBack: () => true, setParams: () => {} }; export const useIsFocused = () => true; export const useLocalSearchParams = () => ({}); export const useFocusEffect = (fn) => {}; export const useNavigation = () => ({ addListener: () => () => {}, setOptions: () => {}, canGoBack: () => true, goBack: () => {} });`,
    "expo-haptics": `
      globalThis[${JSON.stringify(HAPTIC_IMPORT_COUNT_KEY)}] += 1;
      export async function selectionAsync() {
        globalThis[${JSON.stringify(HAPTIC_SELECT_COUNT_KEY)}] += 1;
      }
    `,
    "expo-secure-store": `
      export async function getItemAsync(k) {
        globalThis[${JSON.stringify(SECURE_STORE_GETS_KEY)}] += 1;
        return globalThis[${JSON.stringify(SECURE_STORE_MAP_KEY)}].get(k) ?? null;
      }
      export async function setItemAsync(k, v) {
        globalThis[${JSON.stringify(SECURE_STORE_MAP_KEY)}].set(k, v);
      }
      export async function deleteItemAsync(k) {
        globalThis[${JSON.stringify(SECURE_STORE_MAP_KEY)}].delete(k);
      }
    `,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.23" } };`,
    "expo-file-system": `export const cacheDirectory = "/tmp/"; export const documentDirectory = "/tmp/";`,
    "expo-file-system/legacy": `export const cacheDirectory = "/tmp/"; export const documentDirectory = "/tmp/";`,
    "expo-updates": `export const isEnabled = false;`,
    "expo-linking": `export const addEventListener = () => ({ remove: () => {} }); export const getInitialURL = async () => null;`,
    "react-native-reanimated": `
      import { createElement } from "react";
      const View = (props) => createElement("AnimatedView", props, props?.children);
      export default { View };
      export const FadeIn = { duration: () => ({}) };
      export const Easing = { bezier: () => (t) => t, linear: (t) => t, ease: (t) => t, out: (f) => f, inOut: (f) => f, cubic: (t) => t };
      export const useSharedValue = (v) => ({ value: v });
      export const useAnimatedStyle = (fn) => fn();
      export const withTiming = (v) => v;
      export const withSpring = (v) => v;
    `,
    theme: `
      import { makePalette } from "../src/theme/tokens.ts";
      const H = () => globalThis[${JSON.stringify(HOST_KEY)}];
      export function usePalette() { return makePalette(H().isDark()); }
    `,
    pocket: `
      import { createElement } from "react";
      export const PocketSheet = (props) => props.visible ? createElement("PocketSheet", props, props.children) : null;
      export const PocketActionSheet = (props) => props.visible ? createElement("PocketActionSheet", props) : null;
      export const PocketDialog = (props) => props.visible ? createElement("PocketDialog", props, props.children) : null;
      export const PocketButton = (props) => createElement("PocketButton", props, props.children);
      export const PocketSegmented = (props) => createElement("PocketSegmented", props);
      export const PocketSearch = (props) => createElement("PocketSearch", props);
      export const PocketSpinner = (props) => createElement("PocketSpinner", props);
    `,
    "events-cache": `
      export function prefetchMobileSessionEvents(hostId, key, sessionKey) {
        globalThis[${JSON.stringify(PREFETCH_LOG_KEY)}].push({ hostId, key, sessionKey });
      }
    `,
    "asst-attachments": `export function clearMobileAssistantAttachmentCache() {} export function stripWarmAttachmentPreviewUrls(x) { return x; } export function syncMobileAssistantAttachmentScope() {}`,
    "room-live": `
      export const EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES = [];
      export const applyMobileBotRoomLiveReplies = () => {};
      export const beginMobileBotRoomHistoryFetch = () => 0;
      export const beginMobileBotRoomLiveFetch = () => 0;
      export const clearMobileBotRoomLiveReplies = () => {};
      export const getMobileBotRoomLinkDisconnectGen = () => 0;
      export const getMobileBotRoomLiveSubGen = () => 0;
      export const getMobileBotRoomLiveSyncEpoch = () => 0;
      export const notifyMobileBotRoomChanged = () => {};
      export const registerMobileBotRoomLiveRefresher = () => () => {};
      export const resetMobileBotRoomLiveSync = () => {};
      export const subscribeOpenMobileBotRoom = () => () => {};
      export const useMobileBotRoomLive = () => [];
    `,
    rows: `
      import { createElement } from "react";
      export const Row = (props) => createElement("Row", props);
      export const RowDivider = () => createElement("RowDivider");
      export const Toggle = (props) => createElement("Toggle", props);
    `,
    ui: `
      import { createElement } from "react";
      export const HarnessAvatar = (props) => createElement("HarnessAvatar", props);
      export const PageBackground = (props) => createElement("PageBackground", props, props.children);
      export const PocketToast = () => null;
    `,
    "cute-icons": `import { createElement } from "react"; export const CuteIcon = (props) => createElement("CuteIcon", props);`,
    "model-brand": `import { createElement } from "react"; export const ModelBrandIcon = (props) => createElement("ModelBrandIcon", props);`,
    "null-sheet": `export const CreateAgentSheet = () => null; export const HostMetricsSheet = () => null; export const HostToolsSheet = () => null; export const MobilePortalModal = () => null;`,
    "smart-search": `export const MobileSmartSearchResults = () => null; export const useMobileSmartSearch = () => ({ results: [], deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() });`,
    "sessions-sheets": `export const ExperimentalHostManageSheet = () => null; export const ExperimentalSessionPreviewSheet = () => null; export const ExperimentalSessionsScopeSheet = () => null;`,
    "active-room": `export const ExperimentalActiveRoomView = () => null;`,
    "phone-hero": `import { createElement } from "react"; export const PhoneAssistantHero = (props) => createElement("PhoneAssistantHero", props, props.renderCompanion?.(72));`,
    "agents-stub": `export const ConnectionBanner = () => null; export const SpaceBadge = () => null;`,
    "relay-stub": `export const call = async () => ({}); export const pingNow = () => {};`,
    "kb-stub": `export const useKeyboardState = () => ({ keyboardOpen: false, keyboardHeight: 0, keyboardScreenY: 844 }); export const bumpKeyboardShowSeq = () => {};`,
  },
});

const tapPerf = await import("../src/lib/mobileTapPerf.ts");
const motionMod = await import("../src/theme/pocketMotion.ts");
const authMod = await import("../src/lib/auth.ts");
const navGuard = await import("../src/lib/mobileNavGuard.ts");
const storeMod = await import("../src/lib/store.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const collabMod = await import("../src/lib/mobileBotCollaborationClient.ts");
const projBotMod = await import("../src/lib/mobileProjectBotClient.ts");
const listPosMod = await import("../src/components/experimental/useSessionListPosition.tsx");
const sessionRowMod = await import("../src/components/MobileSessionRow.tsx");
const sessionsHubMod = await import("../src/components/experimental/ExperimentalSessionsHub.tsx");
const composerMod = await import("../src/components/MobileV3ComposerBar.tsx");
const chromeMod = await import("../src/components/experimental/ExperimentalSessionChrome.tsx");
const assistantHubMod = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const openCuMod = await import("../src/components/MobileOpenCuRuntimePanel.tsx");
const { makePalette } = await import("../src/theme/tokens.ts");

function makeDevice(id: string, online: boolean, name = `Host-${id}`, lastSeenAt = 1_700_000_000_000): Device {
  return { id, name, kind: "host", online, platform: "darwin", version: "0.3.46", createdAt: 1, lastSeenAt };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "h1/a1",
    deviceId: "h1",
    name: "worker-1",
    title: "核心任务",
    harness: "claude",
    source: "hc",
    status: "working",
    cwd: "/workspace/demo",
    where: "demo",
    preview: "正在执行分析…",
    turn: 2,
    updatedAt: 1_700_000_000_000,
    statusSince: 1_700_000_000_000,
    sessionKey: "sess-1",
    ...overrides,
  } as Agent;
}

describe("T-046: Mobile tap-perf selectors, zero-swallow composer, cached haptics/token & coalesced loaders", () => {
  test("1. Ref-guarded selectors O(1) short-circuit on unrelated ticks & ignore volatile device/agent heartbeat churn", () => {
    let sigCalls = 0;
    const sel = tapPerf.createRefGuardedSelector(
      (prev: { agents: Record<string, Agent[]>; devices: Record<string, Device>; rttMs: number | null }, next) =>
        prev.agents === next.agents && prev.devices === next.devices,
      (s) => {
        sigCalls += 1;
        return tapPerf.selectLiveInboxCountSig(s.agents, s.devices);
      },
      (s) => ({ agents: s.agents, devices: s.devices }),
    );
    const agents = { h1: [makeAgent()] };
    const devices = { h1: makeDevice("h1", true) };
    const first = sel({ agents, devices, rttMs: 25 });
    assert.equal(sigCalls, 1);

    // 100 rttMs pings -> 0 extra signature scans & identical output object reference
    for (let i = 0; i < 100; i += 1) {
      const next = sel({ agents, devices, rttMs: 20 + i });
      assert.equal(next, first, "unrelated rttMs ticks must preserve exact reference");
    }
    assert.equal(sigCalls, 1, "O(1) ref short-circuit must skip signature computation completely");

    // 100 volatile lastSeenAt heartbeats on online host -> identical Devices/Settings/Restart signatures
    const baseDevicesSig = tapPerf.selectDevicesListSig(devices);
    const baseSummary = tapPerf.selectSettingsHostSummarySig(devices);
    const baseRestart = tapPerf.selectRestartHostsSig(devices);
    assert.equal(baseSummary, "1/1");
    assert.equal(tapPerf.selectOnlineHostsCount(devices), 1);
    for (let i = 1; i <= 100; i += 1) {
      const heartbeatDevices = { h1: makeDevice("h1", true, "Host-h1", 1_700_000_000_000 + i * 10_000) };
      assert.equal(tapPerf.selectDevicesListSig(heartbeatDevices), baseDevicesSig);
      assert.equal(tapPerf.selectSettingsHostSummarySig(heartbeatDevices), baseSummary);
      assert.equal(tapPerf.selectRestartHostsSig(heartbeatDevices), baseRestart);
    }

    // Session chrome comparator ignores volatile preview/updatedAt/costUsd heartbeats, detects status/title change
    const a0 = makeAgent({ preview: "tick 0", updatedAt: 1000, costUsd: 0.1 });
    const a1 = makeAgent({ preview: "tick 1", updatedAt: 9999, costUsd: 0.9 });
    const a2 = makeAgent({ status: "blocked" });
    assert.equal(tapPerf.sameSessionChromeAgentFields(a0, a1), true);
    assert.equal(tapPerf.sameSessionChromeAgentFields(a0, a2), false);
    const memoCompare = (chromeMod.MemoExperimentalSessionChrome as unknown as { _compare?: (x: unknown, y: unknown) => boolean })._compare;
    assert.equal(typeof memoCompare, "function", "MemoExperimentalSessionChrome must attach custom comparator");
    const noop = () => {};
    assert.equal(
      memoCompare!(
        { agent: a0, tab: "chat", chatAllowed: true, padLeft: 16, padRight: 16, topInset: 44, hostName: "Mac", runtimeTotal: 0, portalCount: 0, switcherCount: 2, switcherA11y: "s", onSelectTab: noop, onOpenPortals: noop, onBack: noop, onTriggerComposerCommand: noop },
        { agent: a1, tab: "chat", chatAllowed: true, padLeft: 16, padRight: 16, topInset: 44, hostName: "Mac", runtimeTotal: 0, portalCount: 0, switcherCount: 2, switcherA11y: "s", onSelectTab: noop, onOpenPortals: noop, onBack: noop, onTriggerComposerCommand: noop },
      ),
      true,
    );
  });

  test("2. V3 Composer Send never swallows taps on working->idle with draft while still blocking Stop->Send morph & cross-session switch", () => {
    const RenderComposer = composerMod.MobileV3ComposerBar as unknown as (p: Record<string, unknown>) => unknown;
    let sendCount = 0;
    let stopCount = 0;
    const baseProps = {
      agentKey: "h1/a1",
      sessionKey: "s-1",
      turnKey: "t1:working:1",
      harness: "claude",
      isShell: false,
      online: true,
      workingEffective: true,
      stopping: false,
      text: "帮我继续分析",
      picturesCount: 0,
      isBtwDraft: false,
      textScale: 1.0,
      windowWidth: 390,
      padLeft: 16,
      padRight: 16,
      maxViewportInputHeight: 150,
      hasModelControl: true,
      hasThinkingControl: true,
      effectiveCurrentModel: "claude-sonnet-5",
      effectiveCurrentThinking: "high",
      effectiveEffortText: "高",
      modelOpen: false,
      plusActions: [],
      onChangeText: () => {},
      onOpenModelPicker: () => {},
      onSend: () => { sendCount += 1; },
      onStop: () => { stopCount += 1; },
    };

    // Case A: User presses Send with draft while working -> turn finishes mid-press -> release MUST SEND!
    host.reset();
    const workingTree = host.render(RenderComposer, baseProps);
    host.flushEffects();
    const sendBtn1 = findNodes(workingTree, (n) => n.props.testID === "mobile-v3-composer-send")[0];
    assert.ok(sendBtn1, "Send button must render when draft text exists while working");
    (sendBtn1.props.onPressIn as () => void)();
    const idleTree = host.render(RenderComposer, { ...baseProps, workingEffective: false, turnKey: "t1:idle:0" });
    host.flushEffects();
    const sendBtn2 = findNodes(idleTree, (n) => n.props.testID === "mobile-v3-composer-send")[0];
    assert.ok(sendBtn2);
    (sendBtn2.props.onPress as () => void)();
    assert.equal(sendCount, 1, "Send with draft MUST NOT be swallowed when turn finishes mid-press");

    // Case B: Turn finishes BEFORE tap while user already has draft -> NO false 350ms natural_end lockout!
    host.reset();
    sendCount = 0;
    host.render(RenderComposer, baseProps);
    host.flushEffects();
    const settledTree = host.render(RenderComposer, { ...baseProps, workingEffective: false, turnKey: "t1:idle:0" });
    host.flushEffects();
    const sendBtn3 = findNodes(settledTree, (n) => n.props.testID === "mobile-v3-composer-send")[0];
    (sendBtn3!.props.onPressIn as () => void)();
    (sendBtn3!.props.onPress as () => void)();
    assert.equal(sendCount, 1, "Send with draft MUST NOT suffer false 350ms lockout when turn finishes before tap");

    // Case C: Empty draft showing Stop -> press Stop -> turn finishes & morphs to Send -> STILL BLOCKED!
    host.reset();
    sendCount = 0;
    stopCount = 0;
    const stopTree = host.render(RenderComposer, { ...baseProps, text: "" });
    host.flushEffects();
    const stopBtn = findNodes(stopTree, (n) => n.props.testID === "mobile-v3-composer-stop")[0];
    assert.ok(stopBtn);
    (stopBtn.props.onPressIn as () => void)();
    const morphedTree = host.render(RenderComposer, { ...baseProps, workingEffective: false, turnKey: "t1:idle:0", text: "意外发送" });
    host.flushEffects();
    const morphedSend = findNodes(morphedTree, (n) => n.props.testID === "mobile-v3-composer-send")[0];
    (morphedSend!.props.onPress as () => void)();
    assert.equal(sendCount, 0, "Stop->Send mid-press morph MUST remain blocked");
    assert.equal(stopCount, 0);

    // Case D: Cross-session switch mid-press with draft -> STILL BLOCKED!
    host.reset();
    sendCount = 0;
    const s1Tree = host.render(RenderComposer, baseProps);
    host.flushEffects();
    (findNodes(s1Tree, (n) => n.props.testID === "mobile-v3-composer-send")[0]!.props.onPressIn as () => void)();
    const s2Tree = host.render(RenderComposer, { ...baseProps, sessionKey: "s-2" });
    host.flushEffects();
    (findNodes(s2Tree, (n) => n.props.testID === "mobile-v3-composer-send")[0]!.props.onPress as () => void)();
    assert.equal(sendCount, 0, "Cross-session change mid-press MUST remain blocked");
  });

  test("3. useSessionListPosition keeps CellRenderer permanently stable across totalNeedsYou changes & SessionsHub persists taps", () => {
    host.reset();
    let captured: ReturnType<typeof listPosMod.useSessionListPosition> | null = null;
    function Harness({ totalNeedsYou }: { totalNeedsYou: number }) {
      captured = listPosMod.useSessionListPosition(false, totalNeedsYou);
      return null;
    }
    host.render(Harness as unknown as (p: Record<string, unknown>) => unknown, { totalNeedsYou: 0 });
    const cellRef0 = captured!.CellRenderer;
    host.render(Harness as unknown as (p: Record<string, unknown>) => unknown, { totalNeedsYou: 1 });
    assert.equal(captured!.CellRenderer, cellRef0, "CellRenderer identity MUST NOT churn when totalNeedsYou changes 0 -> 1");
    host.render(Harness as unknown as (p: Record<string, unknown>) => unknown, { totalNeedsYou: 4 });
    assert.equal(captured!.CellRenderer, cellRef0, "CellRenderer identity MUST NOT churn when totalNeedsYou changes 1 -> 4");

    // Verify ExperimentalSessionsHub FlatList sets keyboardShouldPersistTaps="handled" and keeps CellRenderer stable
    host.reset();
    storeMod.useLive.setState({
      link: "online",
      devices: { h1: makeDevice("h1", true) },
      agents: { h1: [makeAgent({ key: "h1/a1", status: "blocked" })] },
    });
    const hubTree1 = host.render(sessionsHubMod.ExperimentalSessionsHub as unknown as () => unknown);
    const fl1 = findNodes(hubTree1, (n) => n.tag === "FlatList")[0];
    assert.ok(fl1, "ExperimentalSessionsHub must render FlatList");
    assert.equal(fl1.props.keyboardShouldPersistTaps, "handled", "Sessions FlatList MUST set keyboardShouldPersistTaps='handled'");
    const hubCell1 = fl1.props.CellRendererComponent;

    storeMod.useLive.setState({
      agents: {
        h1: [
          makeAgent({ key: "h1/a1", status: "blocked" }),
          makeAgent({ key: "h1/a2", status: "blocked", title: "第二条需要你" }),
        ],
      },
    });
    const hubTree2 = host.render(sessionsHubMod.ExperimentalSessionsHub as unknown as () => unknown);
    const fl2 = findNodes(hubTree2, (n) => n.tag === "FlatList")[0];
    assert.equal(fl2!.props.CellRendererComponent, hubCell1, "Sessions FlatList CellRendererComponent must remain === when queue grows");
  });

  test("4. MobileSessionRow triggers onPressIn prefetch, uses 1 reducedMotion subscription per row, and keeps PanResponder stable", () => {
    host.reset();
    (g[PREFETCH_LOG_KEY] as unknown[]).length = 0;
    g[PAN_CREATE_COUNT_KEY] = 0;
    const listeners = g[REDUCED_LISTENERS_KEY] as Set<(v: boolean) => void>;
    listeners.clear();

    const agent = makeAgent({ key: "h1/a9", sessionKey: "sess-9", status: "working" });
    const RenderRow = sessionRowMod.MobileSessionRow as unknown as (p: Record<string, unknown>) => unknown;
    const props = {
      agent,
      online: true,
      palette: makePalette(false),
      avatar: { $$type: "el", type: "HarnessAvatar", props: {} },
      onPress: () => {},
      onOpenTerminal: () => {},
    };
    const tree1 = host.render(RenderRow, props);
    host.flushEffects();
    const createsAfterMount = g[PAN_CREATE_COUNT_KEY] as number;
    assert.equal(createsAfterMount, 1, "MobileSessionRow should create PanResponder once on mount");

    // Trigger async reduced-motion resolution -> PanResponder must NOT be recreated!
    for (const fn of listeners) fn(false);
    const tree2 = host.render(RenderRow, props);
    host.flushEffects();
    assert.equal(g[PAN_CREATE_COUNT_KEY], createsAfterMount, "PanResponder must NOT rebuild when reducedMotion settles");

    // Verify onPressIn triggers prefetchMobileSessionEvents immediately on finger-down
    const pressable = findNodes(tree2, (n) => n.tag === "Pressable" && typeof n.props.onPressIn === "function")[0];
    assert.ok(pressable, "MobileSessionRow Pressable must wire onPressIn prefetch");
    (pressable.props.onPressIn as () => void)();
    const prefetches = g[PREFETCH_LOG_KEY] as Array<{ hostId: string; key: string; sessionKey?: string }>;
    assert.equal(prefetches.length, 1);
    assert.deepEqual(prefetches[0], { hostId: "h1", key: "h1/a9", sessionKey: "sess-9" });
    assert.ok(tree1);
  });

  test("5. Cached haptics (1 import across 50 taps), cached loadToken (1 Keychain read across 20 calls), and single-flight REST coalescing", async () => {
    // 5a. Haptics caching
    g[HAPTIC_IMPORT_COUNT_KEY] = 0;
    g[HAPTIC_SELECT_COUNT_KEY] = 0;
    motionMod.warmCommitHaptics();
    await new Promise((r) => setTimeout(r, 15));
    for (let i = 0; i < 50; i += 1) {
      motionMod.triggerCommitHaptic(false);
    }
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(g[HAPTIC_IMPORT_COUNT_KEY], 1, "expo-haptics must be imported AT MOST ONCE across 50 taps");
    assert.equal(g[HAPTIC_SELECT_COUNT_KEY], 50, "all 50 taps must dispatch selectionAsync cleanly");

    // 5b. Keychain token caching + invalidation
    const secMap = g[SECURE_STORE_MAP_KEY] as Map<string, string>;
    secMap.clear();
    secMap.set("herdr-pocket.device-token", "tok-cached-1");
    g[SECURE_STORE_GETS_KEY] = 0;
    authMod.resetTokenCacheForTests();
    const batch = await Promise.all(Array.from({ length: 20 }, () => authMod.loadToken()));
    assert.ok(batch.every((t) => t === "tok-cached-1"));
    assert.equal(g[SECURE_STORE_GETS_KEY], 1, "20 concurrent/sequential loadToken calls must hit SecureStore ONLY ONCE");
    await authMod.saveToken("tok-cached-2");
    assert.equal(await authMod.loadToken(), "tok-cached-2");
    assert.equal(g[SECURE_STORE_GETS_KEY], 1, "saveToken must refresh in-memory cache without re-reading SecureStore");
    await authMod.clearToken();
    assert.equal(await authMod.loadToken(), null);
    assert.equal(g[SECURE_STORE_GETS_KEY], 1, "clearToken must invalidate in-memory cache cleanly");

    // 5c. Single-flight + TTL coalescing across loadAssistant, loadMobileNeedsYou, loadMobileBotRooms, loadMobileProjectBotOverview
    const origFetch = globalThis.fetch;
    const hitCounts: Record<string, number> = {};
    let aborted = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const path = new URL(url).pathname;
      hitCounts[path] = (hitCounts[path] ?? 0) + 1;
      init?.signal?.addEventListener("abort", () => { aborted += 1; });
      await new Promise((r) => setTimeout(r, 12));
      if (path === "/v1/assistant") {
        return new Response(JSON.stringify({ items: [], busy: false, ready: true, voice: false, model: "m", reminders: [] }), { status: 200 });
      }
      if (path.includes("needs-you")) {
        return new Response(JSON.stringify({ generatedAt: Date.now(), nowCount: 0, todayCount: 0, items: [], total: 0 }), { status: 200 });
      }
      if (path.includes("rooms")) {
        return new Response(JSON.stringify({ rooms: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ generatedAt: Date.now(), totalProjects: 0, totals: {}, projects: [] }), { status: 200 });
    }) as typeof fetch;

    try {
      await authMod.saveToken("tok-coalesce");
      storeMod.useSettings.setState({ server: "https://pocket.example.com", deviceId: "phone-1" });
      collabMod.resetBotCollaborationSession();
      assistantMod.resetAssistantThreadFences("server-switch");

      // 3 simultaneous overlapping calls for each endpoint -> strictly 1 HTTP call each & 0 aborts!
      await Promise.all([
        assistantMod.loadAssistant(),
        assistantMod.loadAssistant(),
        assistantMod.loadAssistant(),
        collabMod.loadMobileNeedsYou(),
        collabMod.loadMobileNeedsYou(),
        collabMod.loadMobileNeedsYou(),
        collabMod.loadMobileBotRooms(),
        collabMod.loadMobileBotRooms(),
        projBotMod.loadMobileProjectBotOverview(),
        projBotMod.loadMobileProjectBotOverview(),
      ]);
      assert.equal(aborted, 0, "overlapping welcome/focus calls must coalesce with 0 aborted requests");
      assert.equal(hitCounts["/v1/assistant"], 1, "3 overlapping loadAssistant calls must issue 1 HTTP request");
      assert.equal(hitCounts[collabMod.NEEDS_YOU_API_PATH], 1, "3 overlapping loadMobileNeedsYou calls must issue 1 HTTP request");
      assert.equal(hitCounts[collabMod.BOT_ROOMS_API_PATH], 1, "2 overlapping loadMobileBotRooms calls must issue 1 HTTP request");

      // Back-to-back tab-focus within 4s TTL issues 0 additional HTTP requests, while { force: true } refreshes immediately!
      await collabMod.loadMobileNeedsYou();
      await collabMod.loadMobileBotRooms();
      await projBotMod.loadMobileProjectBotOverview();
      assert.equal(hitCounts[collabMod.NEEDS_YOU_API_PATH], 1, "TTL coalescing must skip redundant tab-focus needs-you fetch");
      assert.equal(hitCounts[collabMod.BOT_ROOMS_API_PATH], 1, "TTL coalescing must skip redundant tab-focus rooms fetch");

      await collabMod.loadMobileNeedsYou({ force: true });
      assert.equal(hitCounts[collabMod.NEEDS_YOU_API_PATH], 2, "{ force: true } pull-to-refresh must bypass TTL");
    } finally {
      globalThis.fetch = origFetch;
      await authMod.clearToken();
    }

    // 5d. Rapid open -> release -> open cycles never swallow taps
    const navCalls: string[] = [];
    const fakeRouter = { push: (arg: { params: { key: string } }) => navCalls.push(arg.params.key) };
    navGuard.releaseAgentOpenGuard();
    for (let i = 0; i < 20; i += 1) {
      const ok = navGuard.openAgentGuarded(fakeRouter as never, { key: `h1/a${i}`, tab: "chat" });
      assert.equal(ok, true, `rapid switch #${i} after releaseAgentOpenGuard must never be swallowed`);
      navGuard.releaseAgentOpenGuard();
    }
    assert.equal(navCalls.length, 20);
  });
});

describe("T-050, T-055 & T-056: Single live trace header, OpenCU polish & Inset Grouped ExperimentalTeamSheet", () => {
  test("6. T-050 resolveMobileExecHeaderSummary eliminates duplicate live planning header when expanded live trace owns status", () => {
    assert.equal(
      tapPerf.resolveMobileExecHeaderSummary({
        isLive: true,
        open: true,
        hasLiveBodyIndicator: true,
        toolCount: 4,
        summary: "已调用工具，正在思考下一步 · 正在分析结果并规划下一步…",
      }),
      "执行过程 · 4 步",
    );
    assert.equal(
      tapPerf.resolveMobileExecHeaderSummary({
        isLive: true,
        open: true,
        hasLiveBodyIndicator: true,
        toolCount: 0,
        summary: "思考中… · 整理步骤",
      }),
      "思考过程",
    );
    // Collapsed while live OR settled -> keeps full summary verbatim
    assert.equal(
      tapPerf.resolveMobileExecHeaderSummary({
        isLive: true,
        open: false,
        hasLiveBodyIndicator: true,
        toolCount: 4,
        summary: "已调用工具，正在思考下一步 · 正在分析结果并规划下一步…",
      }),
      "已调用工具，正在思考下一步 · 正在分析结果并规划下一步…",
    );
    assert.equal(
      tapPerf.resolveMobileExecHeaderSummary({
        isLive: false,
        open: true,
        hasLiveBodyIndicator: false,
        toolCount: 4,
        summary: "已执行 4 步 · 读取文件",
      }),
      "已执行 4 步 · 读取文件",
    );
  });

  test("7. T-056 ExperimentalTeamSheet renders real companion avatar, inset grouped cards, zero '0 项待处理' & zero harsh black primary border (Light & Dark)", () => {
    const RenderHub = assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown;
    const overview: ProjectBotOverviewSnapshot = {
      generatedAt: 1,
      llmCalls: 0,
      activeProjectId: null,
      totalProjects: 2,
      totals: { needs_you: 2, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 },
      projects: [
        {
          bot: {
            projectId: "bot-clean",
            name: "测试",
            repoPath: "/workspace/demo",
            color: "#3B82F6",
            soulSummary: "",
            memorySummary: "",
            secretGrants: [],
            advisorEnabled: true,
            createdAt: 1,
            updatedAt: 1,
          },
          counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          totalItems: 0,
          latestUpdatedAt: 1,
        },
        {
          bot: {
            projectId: "bot-busy",
            name: "发版管家",
            repoPath: "/workspace/demo",
            color: "#8B5CF6",
            soulSummary: "负责版本构建与回归把关",
            memorySummary: "",
            secretGrants: [],
            advisorEnabled: true,
            createdAt: 1,
            updatedAt: 1,
          },
          counts: { needs_you: 2, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 },
          totalItems: 3,
          latestUpdatedAt: 2,
        },
      ],
    };

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const p = makePalette(dark);
      projBotMod.useMobileProjectBots.setState({ overview });
      collabMod.useMobileBotCollaboration.setState({
        activeRoomId: null,
        rooms: [
          {
            roomId: "room-1",
            name: "架构评审室",
            memberBotIds: ["bot-clean", "bot-busy"],
            leadBotId: "bot-busy",
            replyMode: "lead",
          },
        ],
      });
      storeMod.useLive.setState({ link: "online", devices: { h1: makeDevice("h1", true) }, agents: {} });
      assistantMod.useAssistant.setState({ items: [] as AssistantItem[], busy: false, busyLabel: null });

      const companionCalls: number[] = [];
      const hubProps = {
        palette: p,
        assistantName: "小羊",
        online: true,
        busy: false,
        busyLabel: null,
        renderCompanion: (size: number) => {
          companionCalls.push(size);
          return { $$type: "el", type: "CompanionAvatar", props: { size } };
        },
        renderChatBody: () => null,
        renderComposer: () => null,
        onOpenPicker: () => {},
        onError: () => {},
        onSendFollowUp: async () => true,
      };

      const closedTree = host.render(RenderHub, hubProps);
      const teamBtn = findNodes(closedTree, (n) => n.props.testID === "experimental-team-btn")[0];
      assert.ok(teamBtn);
      (teamBtn.props.onPress as () => void)();
      const openTree = host.render(RenderHub, hubProps);

      const sheetBody = findNodes(openTree, (n) => n.props.testID === "experimental-team-sheet-body")[0];
      assert.ok(sheetBody, `dark=${dark}: ExperimentalTeamSheet body must render`);
      const text = collectText([sheetBody]);
      assert.equal(text.includes("0 项待处理"), false, `dark=${dark}: MUST NEVER show meaningless '0 项待处理'`);
      assert.ok(text.includes("小羊"), `dark=${dark}: main assistant name must render`);
      assert.ok(text.includes("主助理"), `dark=${dark}: main assistant role pill must render`);
      assert.ok(text.includes("2 待处理"), `dark=${dark}: non-zero specialist bot badge must render`);
      assert.ok(text.includes("架构评审室"), `dark=${dark}: multi-bot room row must render`);
      assert.ok(companionCalls.includes(40), `dark=${dark}: main assistant row MUST render real 40dp companion avatar`);

      const mainRow = findNodes([sheetBody], (n) => n.props.testID === "experimental-team-main-row")[0];
      assert.ok(mainRow);
      const flatStyle = Array.isArray(mainRow.props.style)
        ? Object.assign({}, ...mainRow.props.style.filter(Boolean))
        : (mainRow.props.style ?? {});
      assert.notEqual(
        (flatStyle as Record<string, unknown>).borderColor,
        p.primary,
        `dark=${dark}: selected main row must use soft tint instead of harsh primary border`,
      );
      assert.equal(findNodes([sheetBody], (n) => n.props.testID === "experimental-team-bot-badge-bot-clean").length, 0);
      assert.equal(findNodes([sheetBody], (n) => n.props.testID === "experimental-team-bot-badge-bot-busy").length, 1);

      // Tapping "+ 新建多助理协作房间" reveals inline creator smoothly
      const addRoomBtn = findNodes([sheetBody], (n) => n.props.testID === "experimental-team-add-room")[0];
      assert.ok(addRoomBtn);
      (addRoomBtn.props.onPress as () => void)();
      const creatingTree = host.render(RenderHub, hubProps);
      assert.ok(collectText(creatingTree).includes("创建房间"), `dark=${dark}: inline room form must appear on tap`);
    }
  });

  test("8. T-055 MobileOpenCuRuntimePanel renders refined rounded pill badges & cached Toggle across Light & Dark", async () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const p = makePalette(dark);
      const tree = host.render(openCuMod.MobileOpenCuRuntimePanel as unknown as (props: Record<string, unknown>) => unknown, {
        palette: p,
        hostIdOverride: "h1",
        cuStatusOverride: {
          installed: true,
          enabled: true,
          ready: true,
          version: "0.9.5",
          runtimeMode: "pure-swift",
          visionOcrReady: true,
          virtualDesktopReady: true,
          windowMoveConsentAlways: true,
        },
      });
      host.flushEffects();
      await new Promise((r) => setTimeout(r, 15));
      const hydrated = host.render(openCuMod.MobileOpenCuRuntimePanel as unknown as (props: Record<string, unknown>) => unknown, {
        palette: p,
        hostIdOverride: "h1",
        cuStatusOverride: {
          installed: true,
          enabled: true,
          ready: true,
          version: "0.9.5",
          runtimeMode: "pure-swift",
          visionOcrReady: true,
          virtualDesktopReady: true,
          windowMoveConsentAlways: true,
        },
      });
      assert.ok(findNodes(hydrated, (n) => n.props.testID === "mobile-opencu-ready-badge").length === 1);
      const swNodes = findNodes(hydrated, (n) => n.props.testID === "mobile-opencu-window-move-consent-switch");
      assert.equal(swNodes.length, 1);
      assert.equal(findNodes(hydrated, (n) => n.tag === "Toggle").length, 1, `expected Toggle inside switch wrapper, got: ${JSON.stringify(swNodes[0])}`);
      const enginePill = findNodes(hydrated, (n) => n.props.testID === "mobile-opencu-engine-pill")[0];
      assert.equal((enginePill?.props.style as { borderRadius?: number })?.borderRadius, 999);
      assert.ok(tree);
    }
  });
});
