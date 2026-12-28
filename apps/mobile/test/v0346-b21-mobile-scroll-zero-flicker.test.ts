/**
 * Permanent deterministic regression, compiled-render & 1,000-trial seeded PBT suite
 * for Expo Mobile vertical scroll zero-flicker fixes (RC-M1, RC-M2, RC-M3).
 *
 * Covers:
 * - RC-M1: `PhoneAssistantHero` & `ExperimentalAssistantHub` keep fixed Yoga layout height
 *   (`72dp`) and animate ONLY GPU `transform: [{ scale }]`, plus sub-pixel `onLayout` guard.
 * - RC-M2: `ExperimentalSessionsHub` renders `condensedAttentionBar` (`showQueuePill`) as an
 *   absolute overlay (`position: "absolute"`, `left: 0`, `right: 0`, `pointerEvents="box-none"`)
 *   with `>= 16dp` asymmetric hysteresis (`24dp` band) in `useSessionListPosition`.
 * - RC-M3: `chat.tsx` `FlashList` lowers `scrollEventThrottle` to `16`, blocks `keepReading`
 *   during the drag-to-momentum handoff & active momentum windows, and tightens `stick` /
 *   `settle()` to `< 8dp` exact bottom (zero `48dp -> 0` teleport on `onContentSizeChange`).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { seeded } from "../../../tests/_seed.ts";
import { CONDENSED, PORTRAIT, createHeroScroll } from "../src/lib/phoneHeroScroll.ts";
import {
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const PROPERTY_TRIALS = 1_000;
const HOST_KEY = "__HP_B21_SCROLL_HOST__";
const ENV_KEY = "__HP_B21_SCROLL_ENV__";
const NS = "hp-b21-mobile-scroll-zero-flicker";

const host = createInteractiveReactHost();
const env = {
  reduced: false,
  animatedStyles: [] as Array<Record<string, unknown>>,
  springs: [] as number[],
  flashListScrollToOffsets: [] as Array<{ offset: number; animated?: boolean }>,
  flashListLayouts: new Map<number, { y: number; height: number }>(),
  flashListVisibleEndIndex: 0,
  flashListFirstItemOffset: 0,
  queryData: {
    events: [
      { id: "e-1", session: "s-1", ts: 1_000, pos: "1", kind: "user_message", text: "第一条" },
      { id: "e-2", session: "s-1", ts: 2_000, pos: "2", kind: "assistant_message", text: "第二条回复" },
    ],
    more: false,
    nextBefore: null,
  },
  asyncStorage: new Map<string, string>(),
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = env;

const envRef = `const env = globalThis.${ENV_KEY};`;

installMobileTsxHooks({
  namespace: NS,
  transpileTs: true,
  resolveOverride(specifier, context) {
    const parent = context?.parentURL ?? "";
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return { url: `virtual-${NS}:theme-hook`, shortCircuit: true };
    if (specifier === "../icons" || specifier === "./icons" || specifier.endsWith("/components/icons")) return { url: `virtual-${NS}:icons`, shortCircuit: true };
    if (specifier === "../pocket" || specifier === "./pocket" || specifier.endsWith("/components/pocket")) return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "../rows" || specifier.endsWith("/components/rows")) return { url: `virtual-${NS}:rows`, shortCircuit: true };
    if (specifier === "../ui" || specifier === "./ui" || specifier.endsWith("/components/ui")) return { url: `virtual-${NS}:ui`, shortCircuit: true };
    if (specifier === "../agents" || specifier.endsWith("/components/agents")) return { url: `virtual-${NS}:agents`, shortCircuit: true };
    if (specifier === "../CreateAgentSheet" || specifier.endsWith("/components/CreateAgentSheet")) return { url: `virtual-${NS}:CreateAgentSheet`, shortCircuit: true };
    if (specifier === "../HostMetricsSheet" || specifier.endsWith("/components/HostMetricsSheet")) return { url: `virtual-${NS}:HostMetricsSheet`, shortCircuit: true };
    if (specifier === "../HostToolsSheet" || specifier.endsWith("/components/HostToolsSheet")) return { url: `virtual-${NS}:HostToolsSheet`, shortCircuit: true };
    if (specifier === "../MobilePortalModal" || specifier.endsWith("/components/MobilePortalModal")) return { url: `virtual-${NS}:MobilePortalModal`, shortCircuit: true };
    if (specifier === "../MobileSmartSearchResults" || specifier.endsWith("/components/MobileSmartSearchResults")) return { url: `virtual-${NS}:MobileSmartSearchResults`, shortCircuit: true };
    if (specifier === "../MobileLivingCompanion" || specifier.endsWith("/components/MobileLivingCompanion")) return { url: `virtual-${NS}:MobileLivingCompanion`, shortCircuit: true };
    if (specifier === "../PocketKeyboardAvoidingView" || specifier.endsWith("/components/PocketKeyboardAvoidingView")) return { url: `virtual-${NS}:PocketKeyboardAvoidingView`, shortCircuit: true };
    if (specifier === "./md" || specifier.endsWith("/components/md")) return { url: `virtual-${NS}:md`, shortCircuit: true };
    if (specifier === "./DocumentImage" || specifier.endsWith("/components/DocumentImage")) return { url: `virtual-${NS}:DocumentImage`, shortCircuit: true };
    if (specifier === "./MobileLightboxModal" || specifier.endsWith("/components/MobileLightboxModal")) return { url: `virtual-${NS}:MobileLightboxModal`, shortCircuit: true };
    if (specifier === "./MobileTextSelectModal" || specifier.endsWith("/components/MobileTextSelectModal")) return { url: `virtual-${NS}:MobileTextSelectModal`, shortCircuit: true };
    if (specifier === "./MobileCommandCard" || specifier.endsWith("/components/MobileCommandCard")) return { url: `virtual-${NS}:MobileCommandCard`, shortCircuit: true };
    if (specifier === "./MobileComposerAttachments" || specifier.endsWith("/components/MobileComposerAttachments")) return { url: `virtual-${NS}:MobileComposerAttachments`, shortCircuit: true };
    if (specifier === "./ModelBrandIcon" || specifier.endsWith("/components/ModelBrandIcon")) return { url: `virtual-${NS}:ModelBrandIcon`, shortCircuit: true };
    if (specifier === "./PeerMessageRow" || specifier.endsWith("/components/PeerMessageRow")) return { url: `virtual-${NS}:PeerMessageRow`, shortCircuit: true };
    if ((specifier === "./outbox" && parent.includes("/components/")) || specifier.endsWith("/components/outbox")) return { url: `virtual-${NS}:outbox-comp`, shortCircuit: true };
    if (specifier === "../lib/relay" || specifier === "../../lib/relay" || (specifier === "./relay" && parent.includes("/lib/"))) return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../lib/attach" || specifier === "../../lib/attach" || (specifier === "./attach" && parent.includes("/lib/"))) return { url: `virtual-${NS}:attach`, shortCircuit: true };
    if (specifier === "../lib/useKeyboardState" || specifier === "../../lib/useKeyboardState") return { url: `virtual-${NS}:useKeyboardState`, shortCircuit: true };
    if (specifier === "../../lib/assistantConfig") return { url: `virtual-${NS}:assistantConfig`, shortCircuit: true };
    if (specifier === "../../lib/useMobileAcpCatalog") return { url: `virtual-${NS}:useMobileAcpCatalog`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null; export const PocketAnimatedImageView = null;",
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Modal = makeHost("Modal");
      export const ScrollView = makeHost("ScrollView");
      export const FlatList = makeHost("FlatList");
      export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const Image = makeHost("Image");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export const Animated = {
        Value: class Value { constructor(v) { this.v = v; } setValue(v) { this.v = v; } },
        View: makeHost("AnimatedView"),
        timing: () => ({ start() {} }),
        parallel: () => ({ start() {} }),
      };
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, absoluteFill: {}, create: (s) => s, flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s || {}) };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const PanResponder = { create: (panHandlers) => ({ panHandlers }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
    `,
    "react-native-paper": `import { createElement } from "react"; export const Text = (p) => createElement("Text", p, p?.children); export const IconButton = (p) => createElement("IconButton", p);`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "@shopify/flash-list": envRef + `
      import { createElement } from "react";
      export function FlashList(props) {
        if (props.ref && typeof props.ref === "object") {
          props.ref.current = {
            props: { data: props.data },
            computeVisibleIndices: () => ({ startIndex: 0, endIndex: env.flashListVisibleEndIndex }),
            getLayout: (idx) => env.flashListLayouts.get(idx),
            getFirstItemOffset: () => env.flashListFirstItemOffset,
            scrollToOffset: (arg) => env.flashListScrollToOffsets.push(arg),
            scrollToEnd: () => {},
          };
        }
        return createElement("FlashList", props);
      }
    `,
    "react-native-reanimated": envRef + `
      import { createElement, useRef } from "react";
      export default { View: (p) => createElement("AnimatedView", p, p?.children) };
      export const Easing = { bezier: () => (t) => t };
      export const useReducedMotion = () => env.reduced;
      export const cancelAnimation = () => {};
      export const useAnimatedStyle = (fn) => {
        const res = fn();
        env.animatedStyles.push(res);
        return res;
      };
      export const useSharedValue = (value) => {
        const ref = useRef(value);
        return { get: () => ref.current, set: (v) => { ref.current = v; } };
      };
      export const withTiming = (x) => x;
      export const withRepeat = (x) => x;
      export const withSpring = (x, _opts, cb) => {
        env.springs.push(x);
        cb?.(true);
        return x;
      };
    `,
    "react-native-worklets": "export const scheduleOnRN = (f) => f();",
    "expo-haptics": `export const ImpactFeedbackStyle = { Light: "light" }; export const NotificationFeedbackType = { Success: "success" }; export const impactAsync = async () => {}; export const selectionAsync = async () => {}; export const notificationAsync = async () => {};`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-router": `
      export const router = { push() {}, replace() {}, back() {}, navigate() {}, canGoBack: () => true, setParams() {} };
      export function useFocusEffect() {}
      export function useIsFocused() { return true; }
      export function useLocalSearchParams() { return {}; }
    `,
    "@tanstack/react-query": envRef + `
      export function useQueryClient() { return { invalidateQueries() {}, getQueryData() { return undefined; } }; }
      export function useQuery() { return { data: env.queryData, isLoading: false, isFetching: false, isError: false, error: null, refetch: async () => ({}) }; }
    `,
    "@react-native-async-storage/async-storage": envRef + `
      export default {
        async getItem(k) { return env.asyncStorage.get(k) ?? null; },
        async setItem(k, v) { env.asyncStorage.set(k, v); },
        async removeItem(k) { env.asyncStorage.delete(k); },
      };
    `,
    "expo-secure-store": `export async function getItemAsync() { return "tok_test"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.47" }, nativeAppVersion: "0.3.47" };`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "theme-hook": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }`,
    icons: `import { createElement } from "react"; export const CuteIcon = (p) => createElement("CuteIcon", p);`,
    pocket: `import { createElement } from "react"; export const PocketSheet = (p) => p.visible ? createElement("PocketSheet", p, p.children) : null; export const PocketDialog = () => null; export const PocketButton = (p) => createElement("PocketButton", p, p.children); export const PocketSearch = (p) => createElement("PocketSearch", p); export const PocketSpinner = (p) => createElement("PocketSpinner", p); export const PocketInput = (p) => createElement("PocketInput", p); export const PocketSegmented = (p) => createElement("PocketSegmented", p);`,
    rows: `import { createElement } from "react"; export const Row = (p) => createElement("Row", p, p?.children); export const RowDivider = () => null; export const Toggle = (p) => createElement("Toggle", p);`,
    ui: `import { createElement } from "react"; export const HarnessAvatar = (p) => createElement("HarnessAvatar", p); export const PageBackground = (p) => createElement("PageBackground", p, p.children); export const PocketToast = () => null; export const EmptyState = (p) => createElement("EmptyState", p);`,
    agents: `export const ConnectionBanner = () => null; export const SpaceBadge = () => null;`,
    CreateAgentSheet: `export const CreateAgentSheet = () => null;`,
    HostMetricsSheet: `export const HostMetricsSheet = () => null;`,
    HostToolsSheet: `export const HostToolsSheet = () => null;`,
    MobilePortalModal: `export const MobilePortalModal = () => null;`,
    MobileSmartSearchResults: `export const MobileSmartSearchResults = () => null; export const useMobileSmartSearch = () => ({ results: { spaces: [], titles: [], messages: [] }, deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() });`,
    MobileLivingCompanion: `import { createElement } from "react"; export const MobileLivingCompanion = (p) => createElement("MobileLivingCompanion", p);`,
    PocketKeyboardAvoidingView: `import { createElement } from "react"; export const PocketKeyboardAvoidingView = (p) => createElement("PocketKeyboardAvoidingView", p, p.children);`,
    md: `import { createElement, createContext } from "react"; export const MdImageContext = createContext(null); export const Md = (p) => createElement("Md", p, p.children);`,
    DocumentImage: `export const DocumentImage = () => null;`,
    MobileLightboxModal: `export const MobileLightboxModal = () => null;`,
    MobileTextSelectModal: `export const MobileTextSelectModal = () => null;`,
    MobileCommandCard: `export const MobileCommandCard = () => null;`,
    MobileComposerAttachments: `export const MobilePendingFileChips = () => null;`,
    ModelBrandIcon: `export const ModelBrandIcon = () => null;`,
    PeerMessageRow: `export const PeerMessageRow = () => null;`,
    "outbox-comp": `export const ReplyDots = () => null; export const SendMark = () => null;`,
    relay: `export class RelayError extends Error {} export async function call() { return { ok: true }; } export function subscribe() { return () => {}; } export function pingNow() {} export async function pairDevice() {} export function normalizeServer(s) { return s; } export async function revokeDevice() {} export function startLink() {} export function stopLink() {} export async function api() { return {}; } export function apiUrl(s, p) { return (s || "") + p; }`,
    attach: `export class SendCancelledError extends Error {} export function sameMessage(a, b) { return a === b; } export function releaseStagedAttachments() {} export function canReadStagedFiles() { return true; } export function splitPictures(text) { return { text, lines: [] }; } export function addAttachments(cur) { return cur; } export function canPickFiles() { return true; } export function canPickImages() { return true; } export function isImageAttachment() { return false; } export async function pickFiles() { return []; } export async function pickImages() { return []; } export async function sendWithPictures() { return { accepted: { ok: true }, sent: "", paths: [] }; }`,
    useKeyboardState: `export function useKeyboardState() { return { keyboardOpen: false, keyboardHeight: 0, keyboardScreenY: 844, showSeq: 0 }; }`,
    assistantConfig: `export const useConfigWatch = () => {}; export const useAssistantConfig = Object.assign((f) => f({ config: null, prompts: [], memories: [] }), { getState: () => ({ config: null, prompts: [], memories: [] }) }); export const changeConfig = async () => {}; export const loadConfig = async () => {}; export const loadPrompts = async () => {}; export const loadMemories = async () => {}; export const loadVoices = async () => ({ voices: [] }); export const savePrompt = async () => {}; export const resetPrompt = async () => {};`,
    useMobileAcpCatalog: `export const useMobileAcpCatalog = () => ({ acpHarnesses: [], acpLiveModels: [] });`,
  },
});

const {
  CHAT_SCROLL_CORRECTION_ECHO_MS,
  CHAT_SCROLL_DRAG_HANDOFF_COOLDOWN_MS,
  CHAT_SCROLL_EVENT_THROTTLE_MS,
  CHAT_SCROLL_MOMENTUM_VELOCITY_EPSILON,
  CHAT_SCROLL_STICK_BOTTOM_EPSILON_DP,
  HERO_CONDENSED_SCALE,
  HERO_LAYOUT_HEIGHT_DP,
  QUEUE_PILL_HIDE_HYSTERESIS_DP,
  QUEUE_PILL_HYSTERESIS_BAND_DP,
  QUEUE_PILL_SHOW_HYSTERESIS_DP,
  beginChatJumpToStart,
  beginChatScrollDrag,
  beginChatScrollMomentum,
  beginChatScrollToBottom,
  canRunChatKeepReading,
  clearChatScrollToBottom,
  createChatScrollGuardState,
  endChatScrollDrag,
  endChatScrollMomentum,
  hasMeaningfulLayoutHeightChange,
  isChatScrollGestureActive,
  pinChatScrollAtBottom,
  recordChatScrollCorrection,
  resolveHeroOriginVisualSize,
  resolveHeroPortraitScale,
  resolveNeedsYouQueuePillThresholds,
  resolveNeedsYouQueuePillVisible,
  shouldCaptureChatHoldOnScroll,
  shouldSettleChatToBottom,
} = await import("../src/lib/mobileScrollStability.ts");
const { makePalette } = await import("../src/theme/tokens.ts");
const { useLive, useSettings } = await import("../src/lib/store.ts");
const { useAssistant } = await import("../src/lib/assistant.ts");
const { PhoneAssistantHero } = await import("../src/components/experimental/PhoneAssistantHero.tsx");
const { ExperimentalAssistantHub } = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const { ExperimentalSessionsHub } = await import("../src/components/experimental/ExperimentalSessionsHub.tsx");
const { useSessionListPosition } = await import("../src/components/experimental/useSessionListPosition.tsx");
const { ChatView } = await import("../src/components/chat.tsx");

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map((item) => flattenStyle(item)));
  }
  return typeof style === "object" ? (style as Record<string, unknown>) : {};
}

function makeDevice(id: string, online = true, name = id): Device {
  return { id, name, kind: "host", online, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    source: "hc",
    localId: overrides.key,
    harness: "claude",
    status: "idle",
    isShell: false,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("RC-M1: PhoneAssistantHero & ExperimentalAssistantHub fixed header height + GPU-only scale", () => {
  test("PhoneAssistantHero never animates Yoga height/width; keeps fixed 72dp frame and GPU transform scale across scroll & compact", () => {
    host.reset();
    env.reduced = false;
    env.animatedStyles = [];
    env.springs = [];
    const scroll = createHeroScroll();
    const baseProps = {
      name: "小羊",
      status: "随时待命",
      workspace: "工作空间",
      active: true,
      compact: false,
      scroll,
      renderCompanion: (size: number) => String(size),
    };

    const render = (overrides: Partial<typeof baseProps> = {}) => {
      env.animatedStyles = [];
      const tree = host.render(PhoneAssistantHero as unknown as (p: Record<string, unknown>) => unknown, {
        ...baseProps,
        ...overrides,
      });
      host.flushEffects();
      return tree;
    };

    // 1) Initial expanded state
    let tree = render();
    const heroBtn = findNodes(tree, (n) => n.props.testID === "assistant-hero")[0];
    assert.ok(heroBtn);
    const fixedFrame = findNodes([heroBtn], (n) => n.tag === "View")[0];
    assert.ok(fixedFrame, "outer portrait frame must be a static View, not a height-springing Animated.View");
    assert.equal(flattenStyle(fixedFrame.props.style).height, PORTRAIT);
    assert.equal(flattenStyle(fixedFrame.props.style).width, PORTRAIT);
    assert.equal(env.animatedStyles.length, 1, "only portrait transform AnimatedStyle should be registered");
    assert.equal("height" in env.animatedStyles[0]!, false, "must NEVER animate Yoga height");
    assert.equal("width" in env.animatedStyles[0]!, false, "must NEVER animate Yoga width");
    assert.deepEqual(env.animatedStyles[0]!.transform, [{ scale: 1 }]);

    // 2) Scroll down past PORTRAIT threshold -> GPU scale condenses to 52/72 while frame stays fixed 72dp
    scroll.update(PORTRAIT + 20);
    tree = render();
    const frameWhileCondensed = findNodes(tree, (n) => n.props.testID === "assistant-hero")[0]!
      .children.find((c): c is RenderedNode => typeof c !== "string" && c.tag === "View");
    assert.ok(frameWhileCondensed);
    assert.equal(flattenStyle(frameWhileCondensed.props.style).height, PORTRAIT, "condensed state must keep fixed 72dp Yoga height");
    assert.equal(flattenStyle(frameWhileCondensed.props.style).width, PORTRAIT);
    assert.equal("height" in env.animatedStyles[0]!, false);
    const condensedTransform = env.animatedStyles[0]!.transform as Array<{ scale: number }>;
    assert.ok(Math.abs(condensedTransform[0]!.scale - HERO_CONDENSED_SCALE) < 1e-6);

    // 3) Keyboard compact mode -> also keeps fixed 72dp frame and GPU scale (useEffect updates shared value after render)
    scroll.update(0);
    render({ compact: true });
    tree = render({ compact: true });
    assert.equal("height" in env.animatedStyles[0]!, false);
    const compactTransform = env.animatedStyles[0]!.transform as Array<{ scale: number }>;
    assert.ok(Math.abs(compactTransform[0]!.scale - HERO_CONDENSED_SCALE) < 1e-6);

    // 4) Scroll back & keyboard dismissed -> scales smoothly back to 1
    render({ compact: false });
    tree = render({ compact: false });
    const restoredTransform = env.animatedStyles[0]!.transform as Array<{ scale: number }>;
    assert.ok(Math.abs(restoredTransform[0]!.scale - 1) < 1e-6);
  });

  test("ExperimentalAssistantHub locks headerRow to fixed HERO_LAYOUT_HEIGHT_DP (72dp) in Light & Dark and index layout guard filters sub-pixel noise", () => {
    useLive.setState({ devices: { h1: makeDevice("h1", true, "Mac") }, agents: { h1: [] } });
    useAssistant.setState({ items: [] });

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const tree = host.render(ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, {
        palette: makePalette(dark),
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
      });
      const headerRows = findNodes(
        tree,
        (n) => n.tag === "View" && flattenStyle(n.props.style).height === HERO_LAYOUT_HEIGHT_DP && flattenStyle(n.props.style).flexDirection === "row",
      );
      assert.equal(headerRows.length, 1, `dark=${dark}: ExperimentalAssistantHub headerRow must have fixed height ${HERO_LAYOUT_HEIGHT_DP}dp`);
    }

    // Sub-pixel layout height guard for AssistantChatBody.handleListLayout
    assert.equal(hasMeaningfulLayoutHeightChange(0, 620), true);
    assert.equal(hasMeaningfulLayoutHeightChange(620, 620), false);
    assert.equal(hasMeaningfulLayoutHeightChange(620, 620.4), false);
    assert.equal(hasMeaningfulLayoutHeightChange(620, 620.5), true);
    assert.equal(hasMeaningfulLayoutHeightChange(620, 0), false);
    assert.equal(hasMeaningfulLayoutHeightChange(620, Number.NaN), false);
  });

  test("1,000-trial seeded PBT: hero GPU scale & modal zoom visual size remain strictly bounded", () => {
    const nextInt = seeded(0xb21_01);
    for (let i = 0; i < PROPERTY_TRIALS; i += 1) {
      const condensed = nextInt(2) === 1;
      const scale = resolveHeroPortraitScale(condensed);
      assert.ok(scale >= HERO_CONDENSED_SCALE && scale <= 1);
      const frameHeight = PORTRAIT + nextInt(40);
      const visualSize = resolveHeroOriginVisualSize(frameHeight, scale);
      assert.ok(visualSize >= CONDENSED && visualSize <= frameHeight);
    }
  });
});

describe("RC-M2: ExperimentalSessionsHub overlay QueuePill (0dp layout shift) + >=16dp asymmetric hysteresis", () => {
  test("ExperimentalSessionsHub renders QueuePill as absolute box-none overlay AFTER FlatList with 16ms throttle and zero boundary strobing", () => {
    const agents: Agent[] = [
      makeAgent({ key: "h1/blk-1", deviceId: "h1", status: "blocked", title: "等待确认 1", updatedAt: 9_000 }),
      makeAgent({ key: "h1/blk-2", deviceId: "h1", status: "blocked", title: "等待确认 2", updatedAt: 8_500 }),
      makeAgent({ key: "h1/work-1", deviceId: "h1", status: "working", title: "构建中", updatedAt: 8_000 }),
    ];
    useSettings.setState({ mobileUiV3: true, showShells: false, agentGrouping: "status", foldedGroups: [], hostFilter: null });
    useLive.setState({ link: "online", devices: { h1: makeDevice("h1", true, "Mac Studio") }, agents: { h1: agents } });
    useAssistant.setState({ items: [] });

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const renderHub = () => {
        const tree = host.render(ExperimentalSessionsHub as unknown as (p: Record<string, unknown>) => unknown, {});
        host.flushEffects();
        return tree;
      };

      let tree = renderHub();
      const flatList = findNodes(tree, (n) => n.tag === "FlatList")[0];
      assert.ok(flatList, "ExperimentalSessionsHub must render FlatList");
      assert.equal(flatList.props.scrollEventThrottle, CHAT_SCROLL_EVENT_THROTTLE_MS);
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-queue-pill").length, 0);

      // Measure last needsYou cell (index 2) at y=200, height=64 => bottomY=264 => base=252, show=260, hide=236
      const CellRenderer = flatList.props.CellRendererComponent as (p: Record<string, unknown>) => unknown;
      const cell = host.expandElement(CellRenderer({ index: 2, onLayout: () => {} }))[0] as RenderedNode;
      (cell.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { y: 200, height: 64 } } });
      const onScroll = flatList.props.onScroll as (e: unknown) => void;

      // Cross past showThreshold (260) -> overlay pill mounts
      onScroll({ nativeEvent: { contentOffset: { y: 266 } } });
      tree = renderHub();
      const overlay = findNodes(tree, (n) => n.props.testID === "experimental-queue-pill-overlay")[0];
      assert.ok(overlay, `dark=${dark}: queue pill must render inside absolute overlay wrapper`);
      assert.equal(overlay.props.pointerEvents, "box-none");
      const overlayStyle = flattenStyle(overlay.props.style);
      assert.equal(overlayStyle.position, "absolute", "queue pill wrapper must be position: absolute (0dp layout shift)");
      assert.equal(overlayStyle.left, 0);
      assert.equal(overlayStyle.right, 0);
      assert.ok(typeof overlayStyle.top === "number" && overlayStyle.top >= 0);

      // Verify sibling order inside list wrapper: FlatList precedes overlay (overlay paints on top, never shifts FlatList)
      const listWrappers = findNodes(
        tree,
        (n) =>
          n.tag === "View" &&
          n.children.some((c) => typeof c !== "string" && c.tag === "FlatList") &&
          n.children.some((c) => typeof c !== "string" && c.props.testID === "experimental-queue-pill-overlay"),
      );
      assert.equal(listWrappers.length, 1);
      const wrapperStyle = flattenStyle(listWrappers[0]!.props.style);
      assert.equal(wrapperStyle.position, "relative");
      const childNodes = listWrappers[0]!.children.filter((c): c is RenderedNode => typeof c !== "string");
      const listIdx = childNodes.findIndex((c) => c.tag === "FlatList");
      const overlayIdx = childNodes.findIndex((c) => c.props.testID === "experimental-queue-pill-overlay");
      assert.ok(listIdx >= 0 && overlayIdx > listIdx, "overlay must follow FlatList in the same relative wrapper");

      // Oscillate +-12dp around the 252dp base threshold (240..264): MUST stay visible with ZERO strobing
      for (const y of [258, 244, 260, 240, 255, 237, 252]) {
        onScroll({ nativeEvent: { contentOffset: { y } } });
        tree = renderHub();
        assert.equal(
          findNodes(tree, (n) => n.props.testID === "experimental-queue-pill").length,
          1,
          `dark=${dark}: y=${y} (> hideThreshold=236) must NOT flicker off`,
        );
      }

      // Scroll back <= hideThreshold (236) -> cleanly hides
      onScroll({ nativeEvent: { contentOffset: { y: 236 } } });
      tree = renderHub();
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-queue-pill").length, 0);

      // Oscillate +-12dp above hideThreshold (236..260): MUST stay hidden with ZERO strobing
      for (const y of [240, 254, 248, 260, 242]) {
        onScroll({ nativeEvent: { contentOffset: { y } } });
        tree = renderHub();
        assert.equal(
          findNodes(tree, (n) => n.props.testID === "experimental-queue-pill").length,
          0,
          `dark=${dark}: y=${y} (<= showThreshold=260) must NOT flicker on`,
        );
      }
    }
  });

  test("useSessionListPosition & 1,000-trial seeded PBT enforce >=16dp asymmetric hysteresis band with zero strobing", () => {
    assert.ok(QUEUE_PILL_HYSTERESIS_BAND_DP >= 16, "total hysteresis band must be >= 16dp");
    assert.equal(QUEUE_PILL_HYSTERESIS_BAND_DP, QUEUE_PILL_SHOW_HYSTERESIS_DP + QUEUE_PILL_HIDE_HYSTERESIS_DP);

    host.reset();
    let list!: ReturnType<typeof useSessionListPosition>;
    const draw = () => {
      host.render(() => {
        list = useSessionListPosition(false, 2);
        return null;
      });
      host.flushEffects();
    };
    const scroll = (y: number) =>
      list.handleScroll({ nativeEvent: { contentOffset: { y } } } as Parameters<typeof list.handleScroll>[0]);

    draw();
    const cell = host.expandElement(
      (list.CellRenderer as unknown as (p: Record<string, unknown>) => unknown)({ index: 2, onLayout: () => {} }),
    )[0] as RenderedNode;
    // bottomY = 480 => base = 468, show = 476, hide = 452
    (cell.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { y: 240, height: 240 } } });

    scroll(470);
    draw();
    assert.equal(list.showQueuePill, false, "470 <= showThreshold(476) stays hidden");
    scroll(480);
    draw();
    assert.equal(list.showQueuePill, true, "480 > showThreshold(476) reveals overlay pill");
    for (const y of [474, 460, 476, 453, 468]) {
      scroll(y);
      draw();
      assert.equal(list.showQueuePill, true, `y=${y} inside hysteresis deadband stays visible`);
    }
    scroll(452);
    draw();
    assert.equal(list.showQueuePill, false, "452 <= hideThreshold(452) hides overlay pill");

    // 1,000-trial seeded PBT: any oscillation inside (hideThreshold, showThreshold] never flips state
    const nextInt = seeded(0xb21_02);
    for (let i = 0; i < PROPERTY_TRIALS; i += 1) {
      const measuredBottom = nextInt(5) === 0 ? null : 60 + nextInt(800);
      const { showThreshold, hideThreshold } = resolveNeedsYouQueuePillThresholds(measuredBottom);
      assert.ok(showThreshold - hideThreshold >= 16, `trial ${i}: hysteresis deadband must be >= 16dp`);

      // Starting hidden, jitter inside [hideThreshold, showThreshold] keeps hidden
      const midY = hideThreshold + nextInt(Math.max(1, Math.floor(showThreshold - hideThreshold) + 1));
      assert.equal(
        resolveNeedsYouQueuePillVisible({
          currentlyVisible: false,
          totalNeedsYou: 1 + nextInt(5),
          scrollOffsetY: Math.min(midY, showThreshold),
          needsYouSectionBottomY: measuredBottom,
        }),
        false,
      );
      // Starting visible, jitter inside (hideThreshold, showThreshold] keeps visible
      assert.equal(
        resolveNeedsYouQueuePillVisible({
          currentlyVisible: true,
          totalNeedsYou: 1 + nextInt(5),
          scrollOffsetY: Math.max(hideThreshold + 1, Math.min(midY, showThreshold)),
          needsYouSectionBottomY: measuredBottom,
        }),
        true,
      );
      // Zero attention items ALWAYS hides regardless of scroll offset
      assert.equal(
        resolveNeedsYouQueuePillVisible({
          currentlyVisible: true,
          totalNeedsYou: 0,
          scrollOffsetY: showThreshold + 500,
          needsYouSectionBottomY: measuredBottom,
        }),
        false,
      );
    }
  });
});

describe("RC-M3: chat.tsx FlashList 16ms throttle, drag-to-momentum handoff guard & exact-bottom settle", () => {
  test("state machine blocks keepReading across drag->momentum handoff & active fling, and never teleports from 48dp to 0", () => {
    assert.equal(CHAT_SCROLL_EVENT_THROTTLE_MS, 16);
    assert.ok(CHAT_SCROLL_STICK_BOTTOM_EPSILON_DP <= 8);

    let state = createChatScrollGuardState();
    assert.equal(state.stick, true);

    // 1) User drags up and flings with release velocity -> gap BEFORE onMomentumScrollBegin arrives
    state = beginChatScrollDrag(state);
    assert.equal(canRunChatKeepReading(state, 1_000), false);
    assert.equal(shouldCaptureChatHoldOnScroll(state, 1_000), true);

    state = endChatScrollDrag(state, { offsetY: 260, velocityY: 1.8, nowMs: 1_000 });
    assert.equal(state.dragging, false);
    assert.equal(state.stick, false);
    // Inside handoff cooldown [1000, 1160): keepReading MUST stay blocked while captureHold stays active!
    for (const t of [1_000, 1_016, 1_064, 1_000 + CHAT_SCROLL_DRAG_HANDOFF_COOLDOWN_MS - 1]) {
      assert.equal(canRunChatKeepReading(state, t), false, `t=${t}: keepReading must yield during drag->momentum handoff`);
      assert.equal(shouldCaptureChatHoldOnScroll(state, t), true, `t=${t}: hold must stay fresh during handoff`);
    }

    // Even Android release with velocityY=0 / undefined MUST still guard the handoff gap
    const androidRelease = endChatScrollDrag(beginChatScrollDrag(createChatScrollGuardState()), {
      offsetY: 300,
      velocityY: undefined,
      nowMs: 2_000,
    });
    assert.equal(canRunChatKeepReading(androidRelease, 2_040), false);
    assert.equal(canRunChatKeepReading(androidRelease, 2_000 + CHAT_SCROLL_DRAG_HANDOFF_COOLDOWN_MS), true);

    // 2) Momentum begins -> keepReading blocked for entire fling duration (even > 500ms)
    state = beginChatScrollMomentum(state);
    assert.equal(canRunChatKeepReading(state, 1_050), false);
    assert.equal(canRunChatKeepReading(state, 1_900), false);
    assert.equal(shouldCaptureChatHoldOnScroll(state, 1_900), true);

    // 3) Momentum stops away from bottom -> keepReading cleanly re-enabled
    state = endChatScrollMomentum(state, { offsetY: 620 });
    assert.equal(state.stick, false);
    assert.equal(canRunChatKeepReading(state, 2_000), true);

    // Programmatic correction echo suppresses captureHold for 150ms
    state = recordChatScrollCorrection(state, 2_000);
    assert.equal(shouldCaptureChatHoldOnScroll(state, 2_000 + CHAT_SCROLL_CORRECTION_ECHO_MS - 1), false);
    assert.equal(shouldCaptureChatHoldOnScroll(state, 2_000 + CHAT_SCROLL_CORRECTION_ECHO_MS + 1), true);

    // 4) Scrolling near bottom (8dp..48dp) MUST NOT arm stick or teleport to 0 on onContentSizeChange
    for (const nearY of [8, 12, 24, 36, 47, 48]) {
      const slowStop = endChatScrollDrag(beginChatScrollDrag(createChatScrollGuardState()), {
        offsetY: nearY,
        velocityY: 0,
        nowMs: 3_000,
      });
      assert.equal(slowStop.stick, false, `slow drag ending at ${nearY}dp must NOT arm stick`);
      assert.equal(shouldSettleChatToBottom(slowStop, nearY, 3_500), false, `settle() must NOT teleport ${nearY}dp -> 0`);

      const flingStop = endChatScrollMomentum(beginChatScrollMomentum(createChatScrollGuardState()), { offsetY: nearY });
      assert.equal(flingStop.stick, false, `momentum ending at ${nearY}dp must NOT arm stick`);
      assert.equal(shouldSettleChatToBottom(flingStop, nearY, 3_500), false);

      // Belt-and-suspenders: even if stick were true, offsetY >= 8 NEVER teleports
      const forcedStick = pinChatScrollAtBottom(createChatScrollGuardState());
      assert.equal(shouldSettleChatToBottom(forcedStick, nearY, 3_500), false);
    }

    // 5) Releasing near bottom WITH downward velocity MUST NOT arm stick prematurely
    const fastNearBottom = endChatScrollDrag(beginChatScrollDrag(createChatScrollGuardState()), {
      offsetY: 3,
      velocityY: -(CHAT_SCROLL_MOMENTUM_VELOCITY_EPSILON + 0.5),
      nowMs: 4_000,
    });
    assert.equal(fastNearBottom.stick, false);
    assert.equal(shouldSettleChatToBottom(fastNearBottom, 3, 4_500), false);

    // 6) Exact bottom stop (0 < y < 8, velocity 0) settles sub-8dp residue ONLY after handoff cooldown
    const exactStop = endChatScrollDrag(beginChatScrollDrag(createChatScrollGuardState()), {
      offsetY: 4,
      velocityY: 0,
      nowMs: 5_000,
    });
    assert.equal(exactStop.stick, true);
    assert.equal(shouldSettleChatToBottom(exactStop, 4, 5_050), false, "still inside handoff cooldown");
    assert.equal(shouldSettleChatToBottom(exactStop, 4, 5_000 + CHAT_SCROLL_DRAG_HANDOFF_COOLDOWN_MS), true);
    assert.equal(shouldSettleChatToBottom(exactStop, 0, 5_500), false, "already at 0 requires no scrollToOffset");
    assert.equal(shouldSettleChatToBottom(exactStop, -2, 5_500), false, "negative overscroll bounce requires no snap");
  });

  test("compiled ChatView FlashList uses scrollEventThrottle=16, blocks keepReading in handoff, and never teleports from 40dp to 0", () => {
    host.reset();
    env.flashListScrollToOffsets = [];
    env.flashListLayouts = new Map([
      [0, { y: 0, height: 120 }],
      [1, { y: 120, height: 240 }],
    ]);
    env.flashListVisibleEndIndex = 1;
    env.flashListFirstItemOffset = 0;

    useLive.setState({ link: "online", devices: { h1: makeDevice("h1", true, "Mac") }, agents: {} });
    useSettings.setState({ textScale: 1 });

    const agent = makeAgent({
      key: "h1/a1",
      deviceId: "h1",
      sessionKey: "s-1",
      status: "working",
      title: "滚动测试会话",
    });

    const tree = host.render(ChatView as unknown as (p: Record<string, unknown>) => unknown, {
      agent,
      active: true,
      bottomInset: 0,
    });
    host.flushEffects();

    const flashList = findNodes(tree, (n) => n.tag === "FlashList")[0];
    assert.ok(flashList, "ChatView must render FlashList");
    assert.equal(flashList.props.scrollEventThrottle, 16, "ChatView FlashList must use 16ms scrollEventThrottle");
    assert.notEqual(
      flashList.props.onScrollEndDrag,
      flashList.props.onMomentumScrollEnd,
      "onScrollEndDrag and onMomentumScrollEnd must be distinct handlers so drag->momentum handoff is guarded",
    );

    const onBeginDrag = flashList.props.onScrollBeginDrag as () => void;
    const onScroll = flashList.props.onScroll as (e: unknown) => void;
    const onEndDrag = flashList.props.onScrollEndDrag as (e: unknown) => void;
    const onCommitLayoutEffect = flashList.props.onCommitLayoutEffect as () => void;
    const onContentSizeChange = flashList.props.onContentSizeChange as (w: number, h: number) => void;

    // Scenario A: drag + release with velocity -> FlashList commits layout BEFORE onMomentumScrollBegin
    onBeginDrag();
    onScroll({ nativeEvent: { contentOffset: { y: 200 }, layoutMeasurement: { height: 600 }, contentSize: { height: 1800 } } });
    onEndDrag({
      nativeEvent: {
        contentOffset: { y: 240 },
        velocity: { x: 0, y: 1.6 },
        layoutMeasurement: { height: 600 },
        contentSize: { height: 1800 },
      },
    });
    // Simulate a row growing underneath right inside the drag->momentum handoff gap
    env.flashListLayouts.set(1, { y: 220, height: 240 });
    onCommitLayoutEffect();
    assert.equal(
      env.flashListScrollToOffsets.length,
      0,
      "keepReading MUST NOT snap scrollToOffset backward during the drag-to-momentum handoff window",
    );

    // Scenario B: release slow drag near bottom at y=40dp -> onContentSizeChange MUST NOT teleport to 0
    onBeginDrag();
    onScroll({ nativeEvent: { contentOffset: { y: 40 }, layoutMeasurement: { height: 600 }, contentSize: { height: 1800 } } });
    onEndDrag({
      nativeEvent: {
        contentOffset: { y: 40 },
        velocity: { x: 0, y: 0 },
        layoutMeasurement: { height: 600 },
        contentSize: { height: 1800 },
      },
    });
    onContentSizeChange(390, 1920);
    assert.equal(
      env.flashListScrollToOffsets.length,
      0,
      "settle() MUST NOT teleport from 40dp to 0 on onContentSizeChange",
    );
  });

  test("1,000-trial seeded PBT: gesture state machine preserves mutual exclusion, handoff lock, and no-teleport invariant", () => {
    const nextInt = seeded(0xb21_03);
    let state = createChatScrollGuardState();
    let nowMs = 10_000;
    let offsetY = 0;

    for (let i = 0; i < PROPERTY_TRIALS; i += 1) {
      nowMs += nextInt(90);
      const op = nextInt(9);
      if (op === 0) {
        state = beginChatScrollDrag(state);
      } else if (op === 1) {
        offsetY = nextInt(600);
        const velocityY = nextInt(3) === 0 ? 0 : (nextInt(40) - 20) / 10;
        state = endChatScrollDrag(state, { offsetY, velocityY, nowMs });
      } else if (op === 2) {
        state = beginChatScrollMomentum(state);
      } else if (op === 3) {
        offsetY = nextInt(600);
        state = endChatScrollMomentum(state, { offsetY });
      } else if (op === 4) {
        state = beginChatScrollToBottom(state);
      } else if (op === 5) {
        state = clearChatScrollToBottom(state);
      } else if (op === 6) {
        state = beginChatJumpToStart(state, nowMs + 400);
      } else if (op === 7) {
        state = recordChatScrollCorrection(state, nowMs);
      } else {
        offsetY = nextInt(60);
      }

      const keep = canRunChatKeepReading(state, nowMs);
      const settle = shouldSettleChatToBottom(state, offsetY, nowMs);
      const gestureActive = isChatScrollGestureActive(state, nowMs);

      assert.equal(keep && settle, false, `trial ${i}: keepReading and settleToBottom must be mutually exclusive`);
      if (gestureActive || state.scrollingToBottom || nowMs < state.toTopUntilMs) {
        assert.equal(keep, false, `trial ${i}: keepReading must never fire during active gesture/glide/jump`);
        assert.equal(settle, false, `trial ${i}: settleToBottom must never fire during active gesture/glide/jump`);
      }
      if (offsetY >= CHAT_SCROLL_STICK_BOTTOM_EPSILON_DP || offsetY <= 0) {
        assert.equal(settle, false, `trial ${i}: settleToBottom must never teleport from offsetY=${offsetY}`);
      }
    }
  });
});
