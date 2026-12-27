/**
 * Real-render regression tests for Mobile HarnessAvatar parity across all 5 v0.3.46-beta.19 entry points:
 * 1. ExperimentalSessionChrome header (20dp real HarnessAvatar in shared clickable title zone;
 *    honors user agentIconTheme, offline dim=0.55, and ordered progressive yielding across 375–411pt × 1.0/1.25/1.6:
 *    yields `终端/对话` text first -> `新回复` recognizable message icon + accent dot second -> NEVER drops HarnessAvatar).
 * 2. Classic MainDetail header in `app/agent/[key].tsx` (28dp real HarnessAvatar + offline dim).
 * 3. SubDetail header in `app/agent/[key].tsx` (42dp real HarnessAvatar using `me?.harness ?? agent.harness` + offline dim).
 * 4. AgentsHubV3 long-press PocketActionSheet `lead` (40dp real HarnessAvatar matching selected agent & online state).
 * 5. ExperimentalSessionsHub `extraNeedsYou` conditional branch (real targetAgent -> 34dp HarnessAvatar + corner badge;
 *    non-agent source -> PocketStatusMark).
 *
 * Uses the REAL `HarnessAvatar` implementation from `src/components/ui.tsx` + `@herdr-pocket/protocol`
 * `resolveBuiltinAgentIconSpec` (never stubs out HarnessAvatar).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, Device } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

type VNode = RenderedNode;

const HOST_KEY = "__HP_B19_HARNESS_PARITY_HOST__";
const RT_KEY = "__HP_B19_HARNESS_PARITY_RT__";

const host = createInteractiveReactHost();
const rt = {
  viewportWidth: 390,
  osFontScale: 1,
  dark: false,
  params: { key: "dev-1/codex-main" } as Record<string, string | undefined>,
  subSessions: [] as Array<Record<string, unknown>>,
  extraNeedsYouItems: [] as Array<Record<string, unknown>>,
  lastActionSheetProps: null as null | Record<string, unknown>,
  routerCalls: [] as Array<{ op: string; arg: unknown }>,
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[RT_KEY] = rt;

const NS = "hp-b19-harness-parity";

const stubs: Record<string, string> = {
  react: `${createVirtualReactHostSource(HOST_KEY)}\nlet _uidSeq = 0; export function useId() { return ":hp-uid-" + (++_uidSeq) + ":"; }\nexport class Component { constructor(p) { this.props = p; } render() { return null; } }\n`,
  "react/jsx-runtime": createVirtualJsxRuntimeSource(),
  "react/jsx-dev-runtime": createVirtualJsxRuntimeSource(),
  zustand: createVirtualZustandSource(),
  "zustand/middleware": createVirtualZustandMiddlewareSource(),
  "react-native": `
    import { jsx } from "react/jsx-runtime";
    const R = globalThis.${RT_KEY};
    export const View = "View";
    export const Text = "Text";
    export const TextInput = "TextInput";
    export const Pressable = "Pressable";
    export const ScrollView = "ScrollView";
    export const FlatList = (props) =>
      jsx("FlatList", {
        ...props,
        children: [
          typeof props?.ListHeaderComponent === "function" ? props.ListHeaderComponent() : props?.ListHeaderComponent,
          ...(Array.isArray(props?.data) && typeof props?.renderItem === "function"
            ? props.data.map((item, index) => props.renderItem({ item, index }))
            : []),
          typeof props?.ListFooterComponent === "function" ? props.ListFooterComponent() : props?.ListFooterComponent,
        ],
      });
    export const RefreshControl = "RefreshControl";
    export const Image = "Image";
    export const Modal = "Modal";
    export const Animated = {
      View: "Animated.View",
      Value: class Value { constructor(v) { this.v = v; } setValue(v) { this.v = v; } stopAnimation() {} },
      timing: () => ({ start: (cb) => cb?.({ finished: true }), stop: () => {} }),
      loop: () => ({ start: () => {}, stop: () => {} }),
      sequence: () => ({ start: () => {}, stop: () => {} }),
      parallel: () => ({ start: () => {}, stop: () => {} }),
    };
    export const Easing = { linear: (x) => x, inOut: (f) => f, ease: (x) => x, out: (f) => f, quad: (x) => x, cubic: (x) => x, bezier: () => (x) => x };
    export const StyleSheet = { create: (s) => s, hairlineWidth: 1, absoluteFillObject: {}, flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : (s || {})) };
    export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
    export const Keyboard = { dismiss: () => {}, addListener: () => ({ remove() {} }) };
    export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
    export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
    export const PixelRatio = { getFontScale: () => R.osFontScale, get: () => 2 };
    export const useWindowDimensions = () => ({ width: R.viewportWidth, height: 844, scale: 2, fontScale: R.osFontScale });
    export const Dimensions = { get: () => ({ width: R.viewportWidth, height: 844 }) };
    export const Linking = { openURL: async () => {}, canOpenURL: async () => true };
    export const PanResponder = { create: () => ({ panHandlers: {} }) };
    export const Share = { share: async () => ({}) };
    export const Alert = { alert: () => {} };
    export default { View, Text, TextInput, Pressable, ScrollView, RefreshControl, Image, Modal, Animated, Easing, StyleSheet, Platform, Keyboard, AppState, AccessibilityInfo, PixelRatio, useWindowDimensions, Dimensions, Linking, PanResponder, Share, Alert };
  `,
  "react-native-paper": `export const Text = "PaperText";`,
  "expo-router": `
    const R = globalThis.${RT_KEY};
    export const Stack = { Screen: () => null };
    export const useLocalSearchParams = () => R.params;
    export const useIsFocused = () => true;
    export const useNavigation = () => ({ goBack: () => {}, canGoBack: () => true });
    export const router = {
      push: (arg) => R.routerCalls.push({ op: "push", arg }),
      replace: (arg) => R.routerCalls.push({ op: "replace", arg }),
      navigate: (arg) => R.routerCalls.push({ op: "navigate", arg }),
      back: () => R.routerCalls.push({ op: "back", arg: null }),
      canGoBack: () => true,
    };
  `,
  "expo-router/react-navigation": `export const useHeaderHeight = () => 56;`,
  "react-native-safe-area-context": `export const useSafeAreaInsets = () => ({ top: 44, bottom: 24, left: 0, right: 0 });`,
  "@expo/vector-icons": `export const MaterialCommunityIcons = "Icon";`,
  "react-native-svg": `
    export default "Svg";
    export const Circle = "SvgCircle";
    export const Defs = "SvgDefs";
    export const Ellipse = "SvgEllipse";
    export const G = "SvgG";
    export const LinearGradient = "SvgLinearGradient";
    export const Path = "SvgPath";
    export const Rect = "SvgRect";
    export const Line = "SvgLine";
    export const Polygon = "SvgPolygon";
    export const Stop = "SvgStop";
    export const SvgXml = "SvgXml";
  `,
  "expo-linear-gradient": `export const LinearGradient = "LinearGradient";`,
  "react-native-reanimated": `
    const Animated = { View: "ReanimatedView" };
    export default Animated;
    export const cancelAnimation = () => {};
    export const Easing = { linear: (x) => x, inOut: (f) => f, ease: (x) => x, bezier: () => (x) => x };
    export const FadeInDown = { duration: () => ({}) };
    export const FadeOut = { duration: () => ({}) };
    export const useSharedValue = (v) => ({ value: v });
    export const useAnimatedStyle = (fn) => fn();
    export const withRepeat = (v) => v;
    export const withSequence = (...v) => v[0];
    export const withTiming = (v) => v;
  `,
  "expo": `export const requireOptionalNativeModule = () => null; export const requireNativeModule = () => ({}); export const requireNativeView = () => () => null; export default {};`,
  "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.19" } };`,
  "expo-crypto": `export const randomUUID = () => "00000000-0000-4000-8000-000000000001";`,
  "expo-device": `export const modelName = "Simulator"; export const deviceName = "Simulator";`,
  "expo-file-system": `export const documentDirectory = "/tmp/"; export const cacheDirectory = "/tmp/"; export default {};`,
  "expo-notifications": `export const setBadgeCountAsync = async () => {}; export default {};`,
  "expo-clipboard": `export const setStringAsync = async () => {};`,
  "expo-haptics": `export const ImpactFeedbackStyle = { Light: 0 }; export const impactAsync = async () => {};`,
  "expo-secure-store": `export const getItemAsync = async () => null; export const setItemAsync = async () => {}; export const deleteItemAsync = async () => {};`,
  "react-native-markdown-display": `export class AstRenderer {} export class MarkdownIt {} export const parser = () => []; export const renderRules = {}; export default (props) => ({ type: "Markdown", props: props ?? {}, children: props?.children });`,
  "@react-native-async-storage/async-storage": `const m = new Map(); export default { getItem: async (k) => m.get(k) ?? null, setItem: async (k, v) => { m.set(k, v); }, removeItem: async (k) => { m.delete(k); } };`,
  "@react-navigation/elements": `export const useHeaderHeight = () => 56;`,
  "@react-navigation/native": `export const useNavigation = () => ({ goBack: () => {}, canGoBack: () => true });`,
  "@shopify/flash-list": `
    export const FlashList = (props) => ({
      type: "FlashList",
      props: props ?? {},
      children: [
        typeof props?.ListHeaderComponent === "function" ? props.ListHeaderComponent() : props?.ListHeaderComponent,
        ...(Array.isArray(props?.data) && typeof props?.renderItem === "function"
          ? props.data.map((item, index) => props.renderItem({ item, index }))
          : []),
        typeof props?.ListFooterComponent === "function" ? props.ListFooterComponent() : props?.ListFooterComponent,
      ],
    });
  `,
  "@tanstack/react-query": `
    const R = globalThis.${RT_KEY};
    export const useQuery = () => ({ data: { sessions: R.subSessions }, isLoading: false, refetch: async () => {} });
    export const useQueryClient = () => ({ invalidateQueries: async () => {} });
  `,
  "__virtual:theme": `
    import { makePalette } from "../src/theme/tokens.ts";
    const R = globalThis.${RT_KEY};
    const light = makePalette(false, null);
    const dark = makePalette(true, null);
    export const usePalette = () => (R.dark ? dark : light);
  `,
  "__virtual:harnessRemote": `export const useRemoteIcon = () => null;`,
  "__virtual:harness": `
    export const harnessLook = (harness, isShell) => ({
      label: isShell ? "Shell" : (harness || "Agent"),
      bg: "#eef2ff", darkBg: "#1e1b4b", generic: false, image: null, remoteId: null,
    });
  `,
  "__virtual:pocket-native": `export const PocketNative = null; export default {}; export const isAvailable = () => false;`,
  "__virtual:relay": `export const call = async () => ({ ok: true }); export const pingNow = () => {};`,
  "__virtual:assistant": `export const useAssistant = (sel) => sel({ pendingCount: 0, items: [], activeRuns: [] });`,
  "__virtual:botCollab": `
    const R = globalThis.${RT_KEY};
    export const NEEDS_YOU_DEFAULT_ACTIONS = { agent: "查看", approval: "去确认", reminder: "处理", handoff: "去处理", bot: "查看" };
    export const NEEDS_YOU_SOURCE_LABELS = { agent: "会话", approval: "审批", reminder: "提醒", handoff: "协作交接", bot: "助理" };
    export const buildLocalNeedsYouFallback = () => ({ items: [] });
    export const loadMobileBotRooms = async () => {};
    export const loadMobileNeedsYou = async () => {};
    export const useMobileBotCollaboration = (sel) => sel({ rooms: [], needsYou: { items: R.extraNeedsYouItems, fromFallback: false } });
  `,
  "__virtual:projectBots": `export const loadMobileProjectBotOverview = async () => {}; export const useMobileProjectBots = (sel) => sel({ bots: [] });`,
  "__virtual:navGuard": `
    export const openAgentGuarded = () => {};
    export const goBackFromAgentDetail = () => {};
    export const goBackFromStackHeader = () => {};
    export const releaseAgentOpenGuard = () => {};
  `,
  "__virtual:useKeyboardState": `export const useKeyboardState = () => ({ keyboardOpen: false, keyboardHeight: 0 }); export const bumpKeyboardShowSeq = () => {};`,
  "__virtual:useMobileBottomBoundary": `export const useMobileBottomBoundary = () => ({ contentBottomInset: 100, composerBottomMargin: 80, barHeight: 60 });`,
  "__virtual:uiStateSync": `
    export const useSyncedUiState = (sel) => sel({ state: { agentViewModes: {}, defaultAgentViewMode: "chat" } });
    export const recordMobileAgentViewMode = () => {};
    export const recordMobileFocusPosition = () => {};
    export const resolveMobileAgentSurfaceMode = (_k, allowed, initial) => (allowed ? (initial || "chat") : "terminal");
  `,
  "__virtual:eventsCache": `export const prefetchMobileSessionEvents = () => {};`,
  "__virtual:session": `export const signOut = async () => {};`,
  "__virtual:Mascot": `export const Mascot = () => null;`,
  "__virtual:icons": `export const CuteIcon = (props) => ({ type: "CuteIcon", props: props ?? {}, children: null });`,
  "__virtual:StatusIndicatorGlyph": `export const StatusIndicatorGlyph = (props) => ({ type: "StatusIndicatorGlyph", props: props ?? {}, children: null });`,
  "__virtual:pocket": `
    const R = globalThis.${RT_KEY};
    import { jsx } from "react/jsx-runtime";
    export const PocketActionSheet = (props) => {
      R.lastActionSheetProps = props;
      return jsx("PocketActionSheet", { ...props, children: props?.lead ?? null });
    };
    export const PocketButton = "PocketButton";
    export const PocketSearch = "PocketSearch";
    export const PocketSheet = (props) => (props?.visible ? jsx("PocketSheet", props) : null);
    export const PocketDialog = (props) => (props?.visible ? jsx("PocketDialog", props) : null);
    export const PocketSegmented = "PocketSegmented";
    export const PocketSpinner = () => null;
  `,
  "__virtual:rows": `export const Row = () => null; export const RowDivider = () => null;`,
  "__virtual:md": `export const Markdown = () => null; export const Md = () => null; export const MdImageContext = { Provider: (p) => p.children };`,
  "__virtual:chat": `export const ChatView = () => null;`,
  "__virtual:detail": `export const DeviceLine = () => null; export const InfoTab = () => null; export const TermTab = () => null; export const Composer = () => null; export const InfoView = () => null; export const TerminalView = () => null;`,
  "__virtual:KAV": `export const PocketKeyboardAvoidingView = "KAV";`,
  "__virtual:MobileFileBrowser": `export const MobileFileBrowser = () => null; export const MobileFileViewerModal = () => null;`,
  "__virtual:MobilePortalModal": `export const MobilePortalBanner = () => null; export const MobilePortalModal = () => null; export const useAgentPortals = () => ({ items: [], refresh: () => {} });`,
  "__virtual:subagents": `export const Breadcrumb = () => null; export const SubagentList = () => null;`,
  "__virtual:CreateAgentSheet": `export const CreateAgentSheet = () => null;`,
  "__virtual:HostMetricsSheet": `export const HostMetricsSheet = () => null;`,
  "__virtual:HostToolsSheet": `export const HostToolsSheet = () => null;`,
  "__virtual:MobileSmartSearchResults": `export const MobileSmartSearchResults = () => null; export const useMobileSmartSearch = () => ({ results: [], totalCount: 0 });`,
  "__virtual:ExperimentalSessionsSheets": `export const ExperimentalHostManageSheet = () => null; export const ExperimentalSessionPreviewSheet = () => null; export const ExperimentalSessionsScopeSheet = () => null;`,
  "__virtual:storage": `
    const mem = new Map();
    export const storage = {
      getItem: async (k) => mem.get(k) ?? null,
      setItem: async (k, v) => { mem.set(k, v); },
      removeItem: async (k) => { mem.delete(k); },
    };
  `,
};

const vurl = (key: string) => ({ url: `virtual-${NS}:${encodeURIComponent(key)}`, shortCircuit: true });

installMobileTsxHooks({
  namespace: NS,
  stubs,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) return vurl("__virtual:pocket-native");
    if (specifier.endsWith("/theme/theme") || specifier === "../theme/theme" || specifier === "../../theme/theme") return vurl("__virtual:theme");
    if (specifier.endsWith("/lib/harnessRemote") || specifier === "../lib/harnessRemote") return vurl("__virtual:harnessRemote");
    if (specifier.endsWith("/lib/harness") || specifier === "../lib/harness") return vurl("__virtual:harness");
    if (specifier.endsWith("/lib/storage") || specifier === "./storage" || specifier === "../lib/storage") return vurl("__virtual:storage");
    if (specifier.endsWith("/lib/relay") || specifier === "../lib/relay" || specifier === "../../lib/relay") return vurl("__virtual:relay");
    if (specifier.endsWith("/lib/assistant") || specifier === "../../lib/assistant") return vurl("__virtual:assistant");
    if (specifier.endsWith("/lib/mobileBotCollaborationClient") || specifier === "../../lib/mobileBotCollaborationClient") return vurl("__virtual:botCollab");
    if (specifier.endsWith("/lib/mobileProjectBotClient") || specifier === "../../lib/mobileProjectBotClient") return vurl("__virtual:projectBots");
    if (specifier.endsWith("/lib/mobileNavGuard") || specifier === "../lib/mobileNavGuard" || specifier === "../../lib/mobileNavGuard") return vurl("__virtual:navGuard");
    if (specifier.endsWith("/lib/useKeyboardState") || specifier === "../../lib/useKeyboardState") return vurl("__virtual:useKeyboardState");
    if (specifier.endsWith("/lib/useMobileBottomBoundary") || specifier === "../../lib/useMobileBottomBoundary") return vurl("__virtual:useMobileBottomBoundary");
    if (specifier.endsWith("/lib/uiStateSync") || specifier === "../../lib/uiStateSync") return vurl("__virtual:uiStateSync");
    if (specifier.endsWith("/lib/mobileSessionEventsCache") || specifier === "../lib/mobileSessionEventsCache") return vurl("__virtual:eventsCache");
    if (specifier.endsWith("/lib/session") || specifier === "../lib/session") return vurl("__virtual:session");
    if (specifier.endsWith("/components/Mascot") || specifier === "./Mascot") return vurl("__virtual:Mascot");
    if (specifier.endsWith("/components/icons") || specifier === "./icons" || specifier === "../../components/icons") return vurl("__virtual:icons");
    if (specifier.endsWith("/components/StatusIndicatorGlyph") || specifier === "./StatusIndicatorGlyph") return vurl("__virtual:StatusIndicatorGlyph");
    if (specifier.endsWith("/components/pocket") || specifier === "../pocket" || specifier === "./pocket" || specifier === "../../components/pocket") return vurl("__virtual:pocket");
    if (specifier.endsWith("/components/rows") || specifier === "../rows") return vurl("__virtual:rows");
    if (specifier.endsWith("/components/md") || specifier === "../../components/md" || specifier === "./md") return vurl("__virtual:md");
    if (specifier.endsWith("/components/chat") || specifier === "../../components/chat") return vurl("__virtual:chat");
    if (specifier.endsWith("/components/detail") || specifier === "../../components/detail") return vurl("__virtual:detail");
    if (specifier.endsWith("/components/PocketKeyboardAvoidingView") || specifier === "../../components/PocketKeyboardAvoidingView") return vurl("__virtual:KAV");
    if (specifier.endsWith("/components/MobileFileBrowser") || specifier === "../../components/MobileFileBrowser") return vurl("__virtual:MobileFileBrowser");
    if (specifier.endsWith("/components/MobileFileViewer") || specifier === "../../components/MobileFileViewer") return vurl("__virtual:MobileFileBrowser");
    if (specifier.endsWith("/components/MobilePortalModal") || specifier === "../../components/MobilePortalModal" || specifier === "../MobilePortalModal") return vurl("__virtual:MobilePortalModal");
    if (specifier.endsWith("/components/subagents") || specifier === "../../components/subagents") return vurl("__virtual:subagents");
    if (specifier.endsWith("/components/CreateAgentSheet") || specifier === "./CreateAgentSheet" || specifier === "../CreateAgentSheet") return vurl("__virtual:CreateAgentSheet");
    if (specifier.endsWith("/components/HostMetricsSheet") || specifier === "./HostMetricsSheet" || specifier === "../HostMetricsSheet") return vurl("__virtual:HostMetricsSheet");
    if (specifier.endsWith("/components/HostToolsSheet") || specifier === "./HostToolsSheet" || specifier === "../HostToolsSheet") return vurl("__virtual:HostToolsSheet");
    if (specifier.endsWith("/components/MobileSmartSearchResults") || specifier === "./MobileSmartSearchResults" || specifier === "../MobileSmartSearchResults") return vurl("__virtual:MobileSmartSearchResults");
    if (specifier.endsWith("/ExperimentalSessionsSheets") || specifier === "./ExperimentalSessionsSheets") return vurl("__virtual:ExperimentalSessionsSheets");
    return null;
  },
});

const { resolveBuiltinAgentIconSpec } = await import("@herdr-pocket/protocol");
const { useLive, useSettings } = await import("../src/lib/store.ts");
const {
  ExperimentalSessionChrome,
  resolveExperimentalHeaderChromeBudget,
} = await import("../src/components/experimental/ExperimentalSessionChrome.tsx");
const { default: AgentDetail } = await import("../src/app/agent/[key].tsx");
const { AgentsHubV3 } = await import("../src/components/AgentsHubV3.tsx");
const { ExperimentalSessionsHub } = await import("../src/components/experimental/ExperimentalSessionsHub.tsx");

function mkDevice(id: string, name: string, online: boolean): Device {
  return {
    id,
    name,
    online,
    platform: "darwin",
    arch: "arm64",
    version: "0.3.46-beta.19",
    lastSeen: 1_760_000_000_000,
  } as unknown as Device;
}

function mkAgent(partial: Partial<Agent> & { key: string; deviceId: string; harness: string }): Agent {
  return {
    name: partial.title ?? partial.key,
    title: partial.title ?? "会话任务",
    status: "idle",
    isShell: false,
    cwd: "/workspace/demo",
    where: "demo",
    updatedAt: 1_760_000_000_000,
    statusSince: 1_760_000_000_000,
    ...partial,
  } as unknown as Agent;
}

function findRealHarnessAvatar(nodes: readonly (string | RenderedNode)[], expectedLabel: string, expectedSize: number): VNode | undefined {
  return (findNodes(
    nodes,
    (n) => {
      const st = flattenStyle(n.props.style);
      return n.tag === "View" && n.props.accessibilityLabel === expectedLabel && st.width === expectedSize && st.height === expectedSize;
    },
  ) as VNode[])[0];
}

function seedBaseState(opts?: { online?: boolean; mobileUiV3?: boolean; agentIconTheme?: string; textScale?: number; dark?: boolean }) {
  rt.dark = opts?.dark ?? false;
  rt.viewportWidth = 390;
  rt.osFontScale = 1;
  rt.subSessions = [];
  rt.extraNeedsYouItems = [];
  rt.lastActionSheetProps = null;
  rt.routerCalls = [];

  const online = opts?.online ?? true;
  const dev1 = mkDevice("dev-1", "我的 MacBook", online);
  const codexAgent = mkAgent({ key: "dev-1/codex-main", deviceId: "dev-1", harness: "codex", title: "网关路由重构", status: "working" });
  const claudeBlocked = mkAgent({ key: "dev-1/claude-wait", deviceId: "dev-1", harness: "claude", title: "是否删除旧脚本", status: "blocked" });
  const agyAgent = mkAgent({ key: "dev-1/agy-worker", deviceId: "dev-1", harness: "antigravity", title: "界面打磨任务", status: "idle" });

  useLive.setState({
    devices: { "dev-1": dev1 },
    agents: { "dev-1": [codexAgent, claudeBlocked, agyAgent] },
    spaces: {},
    connected: true,
    link: "live",
  } as unknown as Parameters<typeof useLive.setState>[0]);

  useSettings.setState({
    mobileUiV3: opts?.mobileUiV3 ?? true,
    agentIconTheme: opts?.agentIconTheme ?? "default",
    textScale: opts?.textScale ?? 1,
    hostFilter: null,
    defaultAgentMode: "chat",
  } as unknown as Parameters<typeof useSettings.setState>[0]);

  return { codexAgent, claudeBlocked, agyAgent };
}

describe("v0.3.46-beta.19 Mobile HarnessAvatar Parity (5 Real-Render Paths + Progressive Header Yield)", () => {
  test("1. Progressive header yield matrix across 375–430pt × 1.0/1.25/1.6 yields 终端 first, 新回复 icon+dot second, and preserves readable title width", () => {
    // 375pt with nextReply + chatAllowed at 1.0x MUST yield both labels so title gets >= 100dp (never 46dp!)
    const b375 = resolveExperimentalHeaderChromeBudget({
      viewportWidth: 375,
      effectiveFontScale: 1,
      hasNextReply: true,
      chatAllowed: true,
      padLeft: 16,
      padRight: 16,
      hasSwitcherChevron: true,
    });
    assert.equal(b375.showModeLabel, false, "375pt yields 终端 label first");
    assert.equal(b375.showNextReplyLabel, false, "375pt yields 新回复 label second to protect title");
    assert.ok(b375.estimatedTitleWidthDp >= 100, `375pt title budget must be >=100dp, got ${b375.estimatedTitleWidthDp}`);

    // 411pt with nextReply at 1.0x yields 终端 label first while keeping 新回复 readable, or yields both if needed
    const b411 = resolveExperimentalHeaderChromeBudget({
      viewportWidth: 411,
      effectiveFontScale: 1,
      hasNextReply: true,
      chatAllowed: true,
      padLeft: 16,
      padRight: 16,
      hasSwitcherChevron: true,
    });
    assert.equal(b411.showModeLabel, false, "411pt yields 终端 label before 新回复");
    assert.ok(b411.estimatedTitleWidthDp >= 120, `411pt title budget must be >=120dp, got ${b411.estimatedTitleWidthDp}`);

    // 411pt without nextReply at 1.0x preserves 终端 label cleanly
    const b411NoNext = resolveExperimentalHeaderChromeBudget({
      viewportWidth: 411,
      effectiveFontScale: 1,
      hasNextReply: false,
      chatAllowed: true,
      padLeft: 16,
      padRight: 16,
      hasSwitcherChevron: true,
    });
    assert.equal(b411NoNext.showModeLabel, true, "411pt without nextReply keeps 终端 label");
    assert.ok(b411NoNext.estimatedTitleWidthDp >= 136);

    // Every width in 375..430 × 1.0/1.25/1.6 never leaves title squeezed under 100dp
    for (const width of [375, 390, 411, 430]) {
      for (const fontScale of [1, 1.25, 1.6]) {
        const b = resolveExperimentalHeaderChromeBudget({
          viewportWidth: width,
          effectiveFontScale: fontScale,
          hasNextReply: true,
          chatAllowed: true,
          padLeft: 16,
          padRight: 16,
          hasSwitcherChevron: true,
        });
        assert.ok(b.estimatedTitleWidthDp >= 100, `width=${width} scale=${fontScale} titleW=${b.estimatedTitleWidthDp}`);
      }
    }
  });

  test("2. ExperimentalSessionChrome renders real 20dp HarnessAvatar inside title zone, honors agentIconTheme + offline dim, and uses recognizable message icon+dot for compact 新回复", () => {
    const { codexAgent } = seedBaseState({ online: true, agentIconTheme: "default", textScale: 1 });
    const expectedDefault = resolveBuiltinAgentIconSpec("default", { harness: "codex", isShell: false, mode: "light" });
    const expectedMono = resolveBuiltinAgentIconSpec("uniflo-mono", { harness: "codex", isShell: false, mode: "light" });

    // Wide phone 430pt without blocked sibling keeps full 终端 text + 20dp real HarnessAvatar
    rt.viewportWidth = 430;
    host.reset();
    let tree = host.render(() =>
      ExperimentalSessionChrome({
        agent: codexAgent,
        tab: "chat",
        chatAllowed: true,
        padLeft: 16,
        padRight: 16,
        topInset: 44,
        hostName: "我的 MacBook",
        runtimeTotal: 0,
        portalCount: 0,
        switcherCount: 3,
        switcherA11y: "切换 Agent（共 3 个）",
        onSelectTab: () => {},
        onOpenPortals: () => {},
        onTriggerComposerCommand: () => {},
      }),
    );

    const titleBtn = (findNodes(tree, (n: VNode) => n.props.testID === "experimental-session-title-btn") as VNode[])[0];
    assert.ok(titleBtn, "center tappable title Pressable must exist");
    const avatarDefault = findRealHarnessAvatar([titleBtn], expectedDefault.label, 20);
    assert.ok(avatarDefault, `title zone must contain real 20dp HarnessAvatar (${expectedDefault.label})`);
    assert.equal(flattenStyle(avatarDefault.props.style).opacity, 1, "online avatar opacity=1");
    assert.equal(
      flattenStyle(avatarDefault.props.style).backgroundColor,
      expectedDefault.bg,
      "default theme must render real vibrant official squircle bg",
    );

    // At 375pt + 1.6x + offline + uniflo-mono theme: HarnessAvatar stays mounted with theme change + dim=0.55,
    // 终端 yields to icon-only, and 新回复 renders recognizable message-reply-text-outline icon + status dot (not a bare dot)
    rt.viewportWidth = 375;
    useSettings.setState({ agentIconTheme: "uniflo-mono", textScale: 1.6 } as unknown as Parameters<typeof useSettings.setState>[0]);
    useLive.setState({
      devices: { "dev-1": mkDevice("dev-1", "我的 MacBook", false) },
    } as unknown as Parameters<typeof useLive.setState>[0]);

    tree = host.render(() =>
      ExperimentalSessionChrome({
        agent: codexAgent,
        tab: "chat",
        chatAllowed: true,
        padLeft: 16,
        padRight: 16,
        topInset: 44,
        hostName: "我的 MacBook",
        runtimeTotal: 0,
        portalCount: 0,
        switcherCount: 3,
        switcherA11y: "切换 Agent（共 3 个）",
        onSelectTab: () => {},
        onOpenPortals: () => {},
        onTriggerComposerCommand: () => {},
      }),
    );

    const titleBtnCompact = (findNodes(tree, (n: VNode) => n.props.testID === "experimental-session-title-btn") as VNode[])[0];
    assert.ok(titleBtnCompact, "375pt 1.6x keeps tappable title zone");
    const avatarMonoOffline = findRealHarnessAvatar([titleBtnCompact], expectedMono.label, 20);
    assert.ok(avatarMonoOffline, "375pt 1.6x MUST preserve 20dp HarnessAvatar");
    assert.equal(flattenStyle(avatarMonoOffline.props.style).opacity, 0.55, "offline avatar dims to 0.55");
    assert.notEqual(
      flattenStyle(avatarMonoOffline.props.style).backgroundColor,
      expectedDefault.bg,
      "uniflo-mono theme changes real rendered HarnessAvatar style",
    );

    // Re-enable online device so blocked sibling qualifies as nextReply at 375pt 1.6x
    useLive.setState({
      devices: { "dev-1": mkDevice("dev-1", "我的 MacBook", true) },
    } as unknown as Parameters<typeof useLive.setState>[0]);
    tree = host.render(() =>
      ExperimentalSessionChrome({
        agent: codexAgent,
        tab: "chat",
        chatAllowed: true,
        padLeft: 16,
        padRight: 16,
        topInset: 44,
        hostName: "我的 MacBook",
        runtimeTotal: 0,
        portalCount: 0,
        switcherCount: 3,
        switcherA11y: "切换 Agent（共 3 个）",
        onSelectTab: () => {},
        onOpenPortals: () => {},
        onTriggerComposerCommand: () => {},
      }),
    );

    const modeBtn = (findNodes(tree, (n: VNode) => n.props.testID === "experimental-mode-toggle") as VNode[])[0];
    assert.ok(modeBtn, "375pt 1.6x keeps mode toggle mounted");
    assert.equal(collectText([modeBtn]).includes("终端"), false, "375pt 1.6x yields 终端 text to icon-only");
    assert.equal(modeBtn.props.accessibilityLabel, "切到终端视图");

    const nextPill = (findNodes(tree, (n: VNode) => n.props.testID === "experimental-next-reply-pill") as VNode[])[0];
    assert.ok(nextPill, "compact next-reply button stays mounted");
    assert.equal(collectText([nextPill]).includes("新回复"), false, "375pt 1.6x yields 新回复 text");
    assert.ok(String(nextPill.props.accessibilityLabel ?? "").includes("跳转到新回复"), "compact next-reply keeps readable a11y label");
    const nextMsgIcon = (findNodes([nextPill], (n: VNode) => n.tag === "Icon" && n.props.name === "message-reply-text-outline") as VNode[])[0];
    const nextDot = (findNodes([nextPill], (n: VNode) => n.props.testID === "experimental-next-reply-dot") as VNode[])[0];
    assert.ok(nextMsgIcon, "compact next-reply uses recognizable message icon (not a bare dot)");
    assert.ok(nextDot, "compact next-reply overlays accent status dot on message icon");

    // Verify ACTUAL rendered Pressable touch boxes across the full header (zero hitSlop overlap, >=44×44 solid boxes,
    // and real remaining title text width >= 100dp at 375pt including 20dp avatar + 7dp gap + 18dp switcher).
    const headerNode = (findNodes(tree, (n: VNode) => n.props.testID === "experimental-session-header") as VNode[])[0];
    assert.ok(headerNode, "header root node must exist");
    const headerStyle = flattenStyle(headerNode.props.style);
    const padL = Number(headerStyle.paddingLeft ?? 0);
    const padR = Number(headerStyle.paddingRight ?? 0);
    assert.ok(padL >= 4 && padR >= 4, `edge padding must be >= 4dp, got L=${padL} R=${padR}`);

    const orderedButtonIds = [
      "experimental-session-back-btn",
      "experimental-next-reply-pill",
      "experimental-session-title-btn",
      "experimental-mode-toggle",
      "experimental-files-toggle",
      "experimental-workspace-drawer-btn",
    ];
    const buttons = orderedButtonIds.map((id) => {
      const node = (findNodes([headerNode], (n: VNode) => n.props.testID === id) as VNode[])[0];
      assert.ok(node, `header button ${id} must render`);
      return node;
    });

    let fixedButtonsWidth = 0;
    for (const btn of buttons) {
      const st = flattenStyle(btn.props.style);
      const slop = btn.props.hitSlop as number | { left?: number; right?: number } | undefined;
      const slopL = typeof slop === "number" ? slop : Number(slop?.left ?? 0);
      const slopR = typeof slop === "number" ? slop : Number(slop?.right ?? 0);
      assert.equal(slopL, 0, `${String(btn.props.testID)} must have 0 horizontal hitSlop left`);
      assert.equal(slopR, 0, `${String(btn.props.testID)} must have 0 horizontal hitSlop right`);
      const h = Number(st.height ?? st.minHeight ?? 0);
      assert.ok(h >= 44, `${String(btn.props.testID)} touch height must be >= 44dp, got ${h}`);
      if (btn.props.testID !== "experimental-session-title-btn") {
        const w = Number(st.width ?? st.minWidth ?? 0);
        assert.ok(w >= 44, `${String(btn.props.testID)} solid touch width must be >= 44dp, got ${w}`);
        fixedButtonsWidth += w;
      }
    }
    const titleBtnNode = buttons[2];
    assert.ok(titleBtnNode, "title button must exist");
    const titleSt = flattenStyle(titleBtnNode.props.style);
    const titleInnerPad = Number(titleSt.paddingHorizontal ?? 0) * 2;
    const realTitleTextWidth = 375 - padL - padR - fixedButtonsWidth - titleInnerPad - 27 - 18;
    assert.ok(realTitleTextWidth >= 100, `real 375pt title text width must be >= 100dp, got ${realTitleTextWidth}`);
  });

  test("3 & 4. AgentDetail restores real 28dp HarnessAvatar on Classic header and 42dp HarnessAvatar (me?.harness ?? agent.harness) on SubDetail", () => {
    seedBaseState({ online: true, mobileUiV3: false, agentIconTheme: "default" });
    rt.params = { key: encodeURIComponent("dev-1/codex-main") };
    const expectedCodex = resolveBuiltinAgentIconSpec("default", { harness: "codex", isShell: false, mode: "light" });

    host.reset();
    let tree = host.render(() => AgentDetail());
    const classicAvatar = findRealHarnessAvatar(tree, expectedCodex.label, 28);
    assert.ok(classicAvatar, `Classic MainDetail header must render real 28dp HarnessAvatar (${expectedCodex.label})`);
    assert.equal(flattenStyle(classicAvatar.props.style).opacity, 1);

    // Offline host dims Classic MainDetail HarnessAvatar
    useLive.setState({
      devices: { "dev-1": mkDevice("dev-1", "我的 MacBook", false) },
    } as unknown as Parameters<typeof useLive.setState>[0]);
    tree = host.render(() => AgentDetail());
    const classicAvatarDim = findRealHarnessAvatar(tree, expectedCodex.label, 28);
    assert.ok(classicAvatarDim, "Offline Classic MainDetail header keeps 28dp HarnessAvatar");
    assert.equal(flattenStyle(classicAvatarDim.props.style).opacity, 0.55);

    // SubDetail with explicit subagent harness (`gemini`) overrides parent (`codex`) at 42dp
    const expectedGemini = resolveBuiltinAgentIconSpec("default", { harness: "gemini", isShell: false, mode: "light" });
    useLive.setState({
      devices: { "dev-1": mkDevice("dev-1", "我的 MacBook", true) },
    } as unknown as Parameters<typeof useLive.setState>[0]);
    rt.params = { key: encodeURIComponent("dev-1/codex-main"), sub: "sub-worker-1" };
    rt.subSessions = [{ key: "sub-worker-1", harness: "gemini", title: "子代理核查", status: "working", children: 0 }];

    host.reset();
    tree = host.render(() => AgentDetail());
    const subAvatar = findRealHarnessAvatar(tree, expectedGemini.label, 42);
    assert.ok(subAvatar, `SubDetail header must render 42dp HarnessAvatar for me.harness (${expectedGemini.label})`);
    assert.equal(flattenStyle(subAvatar.props.style).opacity, 1);

    // SubDetail fallback to parent agent.harness when me.harness is absent
    rt.subSessions = [];
    tree = host.render(() => AgentDetail());
    const subFallbackAvatar = findRealHarnessAvatar(tree, expectedCodex.label, 42);
    assert.ok(subFallbackAvatar, `SubDetail must fallback to parent 42dp HarnessAvatar (${expectedCodex.label})`);
  });

  test("5. AgentsHubV3 long-press PocketActionSheet restores 40dp real HarnessAvatar lead matching selected agent and theme", () => {
    seedBaseState({ online: true, mobileUiV3: false, agentIconTheme: "default" });
    const expectedAgy = resolveBuiltinAgentIconSpec("default", { harness: "antigravity", isShell: false, mode: "light" });

    host.reset();
    let tree = host.render(() => AgentsHubV3());
    const agyRow = (findNodes(
      tree,
      (n: VNode) => n.tag === "Pressable" && typeof n.props.onLongPress === "function" && collectText([n]).includes("界面打磨任务"),
    ) as VNode[])[0];
    assert.ok(agyRow, "AgentsHubV3 must render antigravity row with onLongPress");

    (agyRow.props.onLongPress as () => void)();
    tree = host.render(() => AgentsHubV3());

    const sheet = (findNodes(tree, (n: VNode) => n.tag === "PocketActionSheet") as VNode[])[0];
    assert.ok(sheet, "long-press must mount PocketActionSheet");
    const leadAvatar = findRealHarnessAvatar([sheet], expectedAgy.label, 40);
    assert.ok(leadAvatar, `PocketActionSheet lead must render 40dp real HarnessAvatar (${expectedAgy.label})`);
    assert.equal(flattenStyle(leadAvatar.props.style).backgroundColor, expectedAgy.bg);
  });

  test("6. ExperimentalSessionsHub extraNeedsYou renders real 34dp HarnessAvatar+corner badge for agent-linked items and keeps PocketStatusMark for non-agent sources", () => {
    seedBaseState({ online: true, mobileUiV3: true, agentIconTheme: "default" });
    const expectedAgy = resolveBuiltinAgentIconSpec("default", { harness: "antigravity", isShell: false, mode: "light" });

    rt.extraNeedsYouItems = [
      {
        id: "ny-agent-1",
        source: "handoff",
        title: "界面打磨交接确认",
        summary: "请核对图标恢复结果",
        urgency: "now",
        agentKey: "dev-1/agy-worker",
      },
      {
        id: "ny-nonagent-1",
        source: "reminder",
        title: "团队周会提醒",
        summary: "16:00 同步进度",
        urgency: "soon",
      },
    ];

    host.reset();
    const tree = host.render(() => ExperimentalSessionsHub());

    const agentLinkedRow = (findNodes(tree, (n: VNode) => n.props.testID === "experimental-extra-needs-you-ny-agent-1") as VNode[])[0];
    assert.ok(agentLinkedRow, "agent-linked extraNeedsYou row must render");
    const agyAvatar = findRealHarnessAvatar([agentLinkedRow], expectedAgy.label, 34);
    assert.ok(agyAvatar, `agent-linked extraNeedsYou must render 34dp real HarnessAvatar (${expectedAgy.label})`);

    const nonAgentRow = (findNodes(tree, (n: VNode) => n.props.testID === "experimental-extra-needs-you-ny-nonagent-1") as VNode[])[0];
    assert.ok(nonAgentRow, "non-agent extraNeedsYou row must render");
    assert.equal(
      findNodes([nonAgentRow], (n: VNode) => n.props.accessibilityLabel === expectedAgy.label).length,
      0,
      "non-agent extraNeedsYou must not fabricate a tool HarnessAvatar",
    );
    const statusDotViews = findNodes(
      [nonAgentRow],
      (n: VNode) => {
        const st = flattenStyle(n.props.style);
        return n.tag === "View" && st.width === 18 && st.height === 18;
      },
    );
    assert.ok(statusDotViews.length >= 1, "non-agent extraNeedsYou preserves 18dp PocketStatusMark semantic indicator");
  });
});
