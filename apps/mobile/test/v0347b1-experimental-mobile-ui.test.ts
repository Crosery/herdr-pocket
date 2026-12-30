/**
 * Regression & behavioral verification suite for v0.3.47-beta.1 Experimental Minimalist Mobile UI & Clever Settings:
 * 1. Experimental 3-tab floating pill (`会话 | 助理 | 设置`), unified `需要你` badge calculation, real render + auto-hide on hidden style.
 * 2. Multi-Bot Collaboration Client (`needs-you` fallback synthesis + `/v1/assistant/bot-rooms` `{ roomId, name, memberBotIds, leadBotId, replyMode }` contract).
 * 3. Experimental Sessions Hub & Classic `agents.tsx` real rendered triage (`需要你` pinned top, `QueuePill`, `space.delete` sending `spaceId` ONLY when backed by authoritative `SpaceInfo.id`, persisted grouping/folding).
 * 4. Experimental Assistant Hub real render (1-line prioritized status line, zero detached project-manager banner, workspace & team sheets) & Experimental Session Chrome real render (`experimental-mode-toggle` 1-tap `对话 ↔ 终端`, `experimental-next-reply-pill` priority `blocked` > `done`, workspace drawer).
 * 5. Experimental Settings exact 4 inset-grouped sections + top `默认会话视图` Hero across Light & Dark; Classic `settings.tsx` & `display-settings.tsx` real rendered deduplication; `groupQuietBackgroundNotices` + `MobileQuietBackgroundNoticeGroup` + `splitStableMarkdownPrefix` runtime behavior; zero emojis/retired copy/raw `/v1/assistant/` in all rendered trees.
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
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_EXP_MOB_TEST_HOST__";
const RELAY_LOG_KEY = "__HP_EXP_MOB_RELAY_LOG__";
const QUERY_MAP_KEY = "__HP_EXP_MOB_QUERY_MAP__";
const ROUTER_LOG_KEY = "__HP_EXP_MOB_ROUTER_LOG__";
const VIEWPORT_W_KEY = "__HP_EXP_MOB_VIEWPORT_W__";
const host = createInteractiveReactHost();
const relayLog: Array<{ to: string; method: string; params: Record<string, unknown> }> = [];
const queryMap = new Map<string, unknown>();
const routerLog: Array<{ method: string; target: unknown }> = [];
const memAsync = new Map<string, string>();

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[RELAY_LOG_KEY] = relayLog;
g[QUERY_MAP_KEY] = queryMap;
g[ROUTER_LOG_KEY] = routerLog;
g[VIEWPORT_W_KEY] = 390;
g.__HP_EXP_ASYNC__ = memAsync;

const NS = "hp-exp-mob-v0347b1";
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const RETIRED_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return { url: `virtual-${NS}:theme-hook`, shortCircuit: true };
    if (specifier === "../icons" || specifier.endsWith("/components/icons")) return { url: `virtual-${NS}:icons`, shortCircuit: true };
    if (specifier === "../pocket" || specifier.endsWith("/components/pocket")) return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "../rows" || specifier.endsWith("/components/rows")) return { url: `virtual-${NS}:rows`, shortCircuit: true };
    if (specifier === "../ui" || specifier.endsWith("/components/ui")) return { url: `virtual-${NS}:ui`, shortCircuit: true };
    if (specifier === "../agents" || specifier.endsWith("/components/agents")) return { url: `virtual-${NS}:agents`, shortCircuit: true };
    if (specifier === "../CreateAgentSheet" || specifier.endsWith("/components/CreateAgentSheet")) return { url: `virtual-${NS}:CreateAgentSheet`, shortCircuit: true };
    if (specifier === "../HostMetricsSheet" || specifier.endsWith("/components/HostMetricsSheet")) return { url: `virtual-${NS}:HostMetricsSheet`, shortCircuit: true };
    if (specifier === "../HostToolsSheet" || specifier.endsWith("/components/HostToolsSheet")) return { url: `virtual-${NS}:HostToolsSheet`, shortCircuit: true };
    if (specifier === "../MobilePortalModal" || specifier.endsWith("/components/MobilePortalModal")) return { url: `virtual-${NS}:MobilePortalModal`, shortCircuit: true };
    if (specifier === "../MobileSmartSearchResults" || specifier.endsWith("/components/MobileSmartSearchResults")) return { url: `virtual-${NS}:MobileSmartSearchResults`, shortCircuit: true };
    if (specifier === "../MobileLivingCompanion" || specifier.endsWith("/components/MobileLivingCompanion")) return { url: `virtual-${NS}:MobileLivingCompanion`, shortCircuit: true };
    if (specifier === "../StatusIndicatorGlyph" || specifier.endsWith("/components/StatusIndicatorGlyph")) return { url: `virtual-${NS}:StatusIndicatorGlyph`, shortCircuit: true };
    if (specifier.endsWith("/components/Mascot")) return { url: `virtual-${NS}:Mascot`, shortCircuit: true };
    if (specifier.endsWith("/components/Sidebar")) return { url: `virtual-${NS}:Sidebar`, shortCircuit: true };
    if (specifier.endsWith("/components/configParts")) return { url: `virtual-${NS}:configParts`, shortCircuit: true };
    if (specifier.endsWith("/components/MobileQuotasModal")) return { url: `virtual-${NS}:MobileQuotasModal`, shortCircuit: true };
    if (specifier === "../../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../../lib/alerts") return { url: `virtual-${NS}:alerts`, shortCircuit: true };
    if (specifier === "../../lib/update") return { url: `virtual-${NS}:update`, shortCircuit: true };
    if (specifier === "../../lib/voice") return { url: `virtual-${NS}:voice`, shortCircuit: true };
    if (specifier === "../../lib/session") return { url: `virtual-${NS}:session`, shortCircuit: true };
    if (specifier === "../../lib/useKeyboardState") return { url: `virtual-${NS}:useKeyboardState`, shortCircuit: true };
    if (specifier === "../../lib/assistantConfig") return { url: `virtual-${NS}:assistantConfig`, shortCircuit: true };
    if (specifier === "../../lib/voiceModelDownload") return { url: `virtual-${NS}:voiceModelDownload`, shortCircuit: true };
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
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s || {}) };
      export const Dimensions = { get: () => ({ width: Number(globalThis.${VIEWPORT_W_KEY} ?? 390), height: 844 }) };
      export function useWindowDimensions() { return { width: Number(globalThis.${VIEWPORT_W_KEY} ?? 390), height: 844 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const PermissionsAndroid = { PERMISSIONS: { POST_NOTIFICATIONS: "POST_NOTIFICATIONS", RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "@shopify/flash-list": `
      import { createElement } from "react";
      export function FlashList(props) {
        const items = Array.isArray(props.data) ? props.data : [];
        return createElement("FlashList", props, items.length ? items.map((item, index) => props.renderItem?.({ item, index })) : props.ListEmptyComponent);
      }
    `,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-router": `
      export const Stack = { Screen() { return null; } };
      export const router = {
        push(t) { globalThis.${ROUTER_LOG_KEY}.push({ method: "push", target: t }); },
        replace(t) { globalThis.${ROUTER_LOG_KEY}.push({ method: "replace", target: t }); },
        back() { globalThis.${ROUTER_LOG_KEY}.push({ method: "back", target: null }); },
        navigate(t) { globalThis.${ROUTER_LOG_KEY}.push({ method: "navigate", target: t }); },
        canGoBack() { return true; },
        setParams() {},
      };
      export function useFocusEffect() {}
      export function useIsFocused() { return true; }
      export function useLocalSearchParams() { return {}; }
      export function useNavigation() { return { setOptions() {} }; }
    `,
    "@tanstack/react-query": `
      export function useQueryClient() {
        return {
          invalidateQueries() {},
          getQueryData(key) { return globalThis.${QUERY_MAP_KEY}.get(JSON.stringify(key)); },
        };
      }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.__HP_EXP_ASYNC__.get(k) ?? null; },
        async setItem(k, v) { globalThis.__HP_EXP_ASYNC__.set(k, v); },
        async removeItem(k) { globalThis.__HP_EXP_ASYNC__.delete(k); },
      };
    `,
    "expo-secure-store": `export async function getItemAsync() { return "tok_test"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.47-beta.1" }, nativeAppVersion: "0.3.47-beta.1" };`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    icons: `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
    pocket: `
      import { createElement } from "react";
      export function PocketSheet(props) {
        if (!props.visible) return null;
        return createElement("PocketSheet", props, props.title ? createElement("Text", null, props.title) : null, props.sub ? createElement("Text", null, props.sub) : null, props.children);
      }
      export function PocketDialog(props) {
        if (!props.visible) return null;
        return createElement(
          "PocketDialog",
          props,
          props.title ? createElement("Text", null, props.title) : null,
          props.body ? createElement("Text", null, props.body) : null,
          Array.isArray(props.actions)
            ? props.actions.map((a, idx) =>
                createElement("Pressable", { key: String(idx), accessibilityRole: "button", accessibilityLabel: a.label, disabled: a.disabled, onPress: a.onPress }, createElement("Text", null, a.label)),
              )
            : null,
          props.children,
        );
      }
      export function PocketActionSheet(props) { return props.visible ? createElement("PocketActionSheet", props, props.children) : null; }
      export function PocketButton(props) { return createElement("PocketButton", props, props.children); }
      export function PocketSearch(props) { return createElement("PocketSearch", props); }
      export function PocketSegmented(props) {
        return createElement(
          "PocketSegmented",
          props,
          (props.segments || []).map((s) =>
            createElement("Pressable", { key: s.value, accessibilityRole: "tab", accessibilityLabel: s.label, onPress: () => props.onChange?.(s.value) }, createElement("Text", null, s.label)),
          ),
        );
      }
      export function PocketProgress(props) { return createElement("PocketProgress", props); }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
    `,
    rows: `
      import { createElement } from "react";
      export function Row(props) {
        return createElement(
          "Row",
          props,
          createElement("Pressable", { accessibilityRole: "button", accessibilityLabel: props.title, onPress: props.onPress, disabled: props.dim },
            props.title ? createElement("Text", null, props.title) : null,
            props.sub ? createElement("Text", null, props.sub) : null,
          ),
          props.right,
          props.children,
        );
      }
      export function RowDivider() { return null; }
      export function Toggle(props) {
        return createElement("Toggle", {
          accessibilityRole: "switch",
          accessibilityLabel: props.label,
          value: Boolean(props.value),
          disabled: Boolean(props.disabled),
          onChange: props.onChange,
          onPress: () => { if (!props.disabled) props.onChange?.(!props.value); },
        });
      }
    `,
    ui: `
      import { createElement } from "react";
      export function Card(props) { return createElement("Card", props, props.children); }
      export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); }
      export function IconTile(props) { return createElement("IconTile", props); }
      export function PageBackground(props) { return createElement("PageBackground", props, props.children); }
      export function PageTitle(props) { return createElement("PageTitle", props, props.children, props.sub ? createElement("Text", null, props.sub) : null); }
      export function SectionHeader(props) { return createElement("SectionHeader", props, createElement("Text", null, props.title)); }
      export function EmptyState(props) { return createElement("EmptyState", props, props.title ? createElement("Text", null, props.title) : null, props.body ? createElement("Text", null, props.body) : null); }
      export function PocketToast(props) { return props.visible ? createElement("PocketToast", props, props.message) : null; }
    `,
    agents: `
      import { createElement } from "react";
      export function ConnectionBanner() { return null; }
      export function SpaceBadge(props) { return createElement("SpaceBadge", props); }
      export function AgentRow(props) { return createElement("AgentRow", props); }
      export function openAgent() {}
    `,
    Mascot: `import { createElement } from "react"; export function Mascot(props) { return createElement("Mascot", props); }`,
    Sidebar: `
      import { createElement } from "react";
      export function useSidebar() { return { open: false, show() {}, hide() {}, toggle() {} }; }
      export function Sidebar(props) { return createElement("Sidebar", props); }
    `,
    configParts: `export function ConfigSnackbar() { return null; }`,
    MobileQuotasModal: `
      export function MobileQuotasModal() { return null; }
      export function useMobileMultiHostQuotas() { return { onlineHosts: [], aggregated: { groups: [], accounts: [], alerts: [] } }; }
    `,
    CreateAgentSheet: `export function CreateAgentSheet() { return null; }`,
    HostMetricsSheet: `export function HostMetricsSheet() { return null; }`,
    HostToolsSheet: `export function HostToolsSheet() { return null; }`,
    MobilePortalModal: `export function MobilePortalModal() { return null; }`,
    MobileSmartSearchResults: `export function MobileSmartSearchResults() { return null; } export function useMobileSmartSearch() { return { results: { spaces: [], titles: [], messages: [] }, deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() }; }`,
    MobileLivingCompanion: `import { createElement } from "react"; export function MobileLivingCompanion(props) { return createElement("MobileLivingCompanion", props); } export function CompanionPickerSheet() { return null; }`,
    StatusIndicatorGlyph: `import { createElement } from "react"; export function StatusIndicatorSkinPickerSheet() { return null; } export function StatusIndicatorSkinPreviewStrip(props) { return createElement("StatusIndicatorSkinPreviewStrip", props); }`,
    "theme-hook": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }`,
    useKeyboardState: `export function useKeyboardState() { return { keyboardOpen: false, keyboardHeight: 0, showSeq: 0 }; }`,
    relay: `export async function call(to, method, params) { globalThis.${RELAY_LOG_KEY}.push({ to, method, params }); return { ok: true }; } export function pingNow() {}`,
    alerts: `export const alertsInBackground = true; export const alertsSupported = true; export async function askNotificationPermission() {} export function refreshAlertState() {} export function useAlerts() { return { connected: true, notificationsAllowed: true, batteryUnrestricted: true }; }`,
    update: `export const updatesSupported = true; export function currentVersion() { return "0.3.47-beta.1"; } export async function checkForUpdate() {} export async function downloadUpdate() {} export async function installUpdate() {} export function openReleaseDownloadPage() {} export function resumeInstallIfAllowed() {} export function useNewRelease() { return null; } export function useUpdate() { return { phase: "idle", progress: 0, note: null, conflict: null }; }`,
    voice: `export const voiceprintSupported = true; export function syncNativeVoice() {} export function isVoiceprintLegacy() { return false; }`,
    session: `export async function signOut() {}`,
    assistantConfig: `export const VOICE_LABEL = {}; export function useConfigWatch() {} export function useAssistantConfig(sel) { const st = { config: null, configError: null, prompts: null, promptsError: null, memoryStats: null, memoriesError: null }; return typeof sel === "function" ? sel(st) : st; }`,
    voiceModelDownload: `export function useMobileVoiceModelDownload(sel) { const st = { downloading: false, progress: 0 }; return typeof sel === "function" ? sel(st) : st; }`,
  },
});

const { groupQuietBackgroundNotices } = await import("@herdr-pocket/protocol");
const { makePalette } = await import("../src/theme/tokens.ts");
const storeMod = await import("../src/lib/store.ts");
const assistantStoreMod = await import("../src/lib/assistant.ts");
const spaceDeleteMod = await import("../src/lib/mobileSpaceDelete.ts");
const collabMod = await import("../src/lib/mobileBotCollaborationClient.ts");
const { splitStableMarkdownPrefix } = await import("../src/lib/smoothStream.ts");
const { MobileQuietBackgroundNoticeGroup } = await import("../src/components/MobileQuietBackgroundNoticeGroup.tsx");
const tabBarMod = await import("../src/components/experimental/ExperimentalTabBar.tsx");
const sessionsHubMod = await import("../src/components/experimental/ExperimentalSessionsHub.tsx");
const assistantHubMod = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const chromeMod = await import("../src/components/experimental/ExperimentalSessionChrome.tsx");
const settingsExpMod = await import("../src/components/experimental/ExperimentalSettingsScreen.tsx");
const settingsScreenMod = await import("../src/app/(tabs)/settings.tsx");
const displaySettingsMod = await import("../src/app/display-settings.tsx");
const agentsTabMod = await import("../src/app/(tabs)/agents.tsx");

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

function assertCleanRenderedText(label: string, text: string): void {
  assert.equal(EMOJI_RE.test(text), false, `${label} must render ZERO emojis`);
  assert.equal(RETIRED_RE.test(text), false, `${label} must render ZERO retired wording`);
  assert.equal(text.includes("/v1/assistant/"), false, `${label} must NEVER leak raw /v1/assistant/ paths`);
}

describe("v0.3.47-beta.1 Experimental Minimalist Mobile UI & Clever Settings", () => {
  test("1. Experimental 3-tab bar renders 会话 | 助理 | 设置 in exact order, aggregates unified 需要你 badge, handles tap navigation & auto-hide", () => {
    assert.deepEqual(
      tabBarMod.EXPERIMENTAL_TAB_SPEC.map((t) => [t.routeName, t.label]),
      [
        ["agents", "会话"],
        ["index", "助理"],
        ["settings", "设置"],
      ],
    );

    const devices: Record<string, Device> = {
      h1: makeDevice("h1", true, "Mac Studio"),
      h2: makeDevice("h2", false, "Offline Box"),
    };
    const agentsByHost: Record<string, Agent[]> = {
      h1: [
        makeAgent({ key: "h1/a1", deviceId: "h1", status: "blocked", updatedAt: 5000 }),
        makeAgent({ key: "h1/a2", deviceId: "h1", status: "working", updatedAt: 4000 }),
      ],
      h2: [makeAgent({ key: "h2/a3", deviceId: "h2", status: "blocked", updatedAt: 6000 })],
    };
    const assistantItems: AssistantItem[] = [
      {
        id: "act-1",
        ts: 7000,
        role: "assistant",
        text: "待审批",
        action: { id: "a1", kind: "send", summary: "确认发送", state: "pending", createdAt: 7000 },
      },
    ];
    const overview: ProjectBotOverviewSnapshot = {
      generatedAt: 8000,
      llmCalls: 0,
      activeProjectId: "p1",
      totalProjects: 1,
      totals: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
      projects: [
        {
          bot: { projectId: "p1", name: "前端经理", repoPath: "/workspace/demo", color: "#E11D48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 },
          counts: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          totalItems: 1,
          latestNeedsYouItem: {
            itemId: "i1", projectId: "p1", title: "确认发布范围", summary: "检查边界", status: "needs_you", cardKind: "pm_alignment",
            alignment: {}, replies: [], premiseAttackCount: 0, sameErrorFailureCount: 0, reviewRounds: 0, createdAt: 1, updatedAt: 8000,
          },
          latestUpdatedAt: 8000,
        },
      ],
    };

    const badge = tabBarMod.computeExperimentalNeedsYouBadge({
      agentsByHost,
      devices,
      assistantItems,
      projectOverview: overview,
    });
    assert.equal(badge, 3, "1 online blocked agent + 1 pending action + 1 project bot item = 3");

    const routes = [
      { key: "k-idx", name: "index" },
      { key: "k-ag", name: "agents" },
      { key: "k-dev", name: "devices" },
      { key: "k-set", name: "settings" },
    ];
    const resolved = tabBarMod.resolveExperimentalTabItems({
      routes,
      activeIndex: 1,
      needsYouCount: badge,
      assistantUnread: 2,
    });
    assert.equal(resolved.length, 3, "devices tab must be excluded from 3-tab Experimental pill");
    assert.deepEqual(resolved.map((r) => [r.label, r.focused, r.badge]), [
      ["会话", true, 3],
      ["助理", false, 2],
      ["设置", false, 0],
    ]);

    // Real compiled ExperimentalTabBar render across Light & Dark
    storeMod.useLive.setState({ devices, agents: agentsByHost });
    assistantStoreMod.useAssistant.setState({ items: assistantItems, unread: 2 });
    collabMod.useMobileBotCollaboration.setState({ needsYou: null });

    const RenderTabBar = tabBarMod.ExperimentalTabBar as unknown as (props: Record<string, unknown>) => unknown;
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const navigated: string[] = [];
      const tabProps = {
        state: { index: 1, routes },
        descriptors: { "k-ag": { options: {} }, "k-idx": { options: {} }, "k-set": { options: {} } },
        emitter: { emit: () => ({ defaultPrevented: false }) },
        navigateToTab: (k: string) => { navigated.push(k); },
      };
      const tree = host.render(RenderTabBar, tabProps);
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-tab-bar").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-tab-devices").length, 0);
      assert.equal(collectText(findNodes(tree, (n) => n.props.testID === "experimental-tab-badge-agents")), "2");
      assert.equal(collectText(findNodes(tree, (n) => n.props.testID === "experimental-tab-badge-index")), "2");
      assertCleanRenderedText("ExperimentalTabBar", collectText(tree));

      const assistantTab = findNodes(tree, (n) => n.props.testID === "experimental-tab-index")[0];
      assert.ok(assistantTab);
      (assistantTab.props.onPress as () => void)();
      assert.deepEqual(navigated, ["k-idx"]);

      // Auto-hide when descriptor sets tabBarStyle.display === "none"
      const hiddenTree = host.render(RenderTabBar, {
        ...tabProps,
        descriptors: { "k-ag": { options: { tabBarStyle: { display: "none" } } } },
      });
      assert.equal(hiddenTree.length, 0, "ExperimentalTabBar must auto-hide when tabBarStyle.display is none");
    }
  });

  test("2. Multi-Bot Collaboration Client honors PM contract ({ roomId, name, memberBotIds, leadBotId, replyMode }) and falls back gracefully on 404", async () => {
    storeMod.useSettings.setState({ server: "https://pocket.example.com" });
    storeMod.useLive.setState({
      devices: { h1: makeDevice("h1", true, "Dev Mac") },
      agents: { h1: [makeAgent({ key: "h1/blk", deviceId: "h1", status: "blocked", title: "构建卡住", updatedAt: 9000 })] },
    });
    collabMod.useMobileBotCollaboration.getState().reset();

    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url.endsWith("/v1/assistant/needs-you")) {
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      }
      if (url.endsWith("/v1/assistant/bot-rooms") && method === "GET") {
        return new Response(
          JSON.stringify({
            rooms: [{ roomId: "r-1", name: "发版室", memberBotIds: ["b1", "b2"], leadBotId: "b1", replyMode: "mentions" }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/assistant/bot-rooms") && method === "POST") {
        return new Response(JSON.stringify({ room: { roomId: "r-2", ...body } }), { status: 201 });
      }
      if (url.endsWith("/v1/assistant/bot-rooms/r-2/messages") && method === "POST") {
        return new Response(
          JSON.stringify({ message: { id: "m-1", roomId: "r-2", role: "bot", botName: "架构师", text: "收到", ts: 10_000 } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const needs = await collabMod.loadMobileNeedsYou({ server: "https://pocket.example.com", token: "t", fetchImpl: mockFetch });
    assert.equal(needs.fromFallback, true);
    assert.equal(needs.total, 1);
    assert.equal(needs.items[0]!.agentKey, "h1/blk");

    const rooms = await collabMod.loadMobileBotRooms({ server: "https://pocket.example.com", token: "t", fetchImpl: mockFetch });
    assert.equal(rooms.length, 1);
    assert.deepEqual(rooms[0], { roomId: "r-1", name: "发版室", memberBotIds: ["b1", "b2"], leadBotId: "b1", replyMode: "mentions" });

    const created = await collabMod.createMobileBotRoom(
      { name: "评审室", memberBotIds: ["b1", "b3"], leadBotId: "b1", replyMode: "all" },
      { server: "https://pocket.example.com", token: "t", fetchImpl: mockFetch },
    );
    assert.deepEqual(created, { roomId: "r-2", name: "评审室", memberBotIds: ["b1", "b3"], leadBotId: "b1", replyMode: "all" });

    const msgs = await collabMod.sendMobileBotRoomMessage("r-2", "请评审", { server: "https://pocket.example.com", token: "t", fetchImpl: mockFetch });
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1]!.botName, "架构师");

    await collabMod.stopMobileBotRoom("r-2", { server: "https://pocket.example.com", token: "t", fetchImpl: mockFetch });
    await collabMod.deleteMobileBotRoom("r-2", { server: "https://pocket.example.com", token: "t", fetchImpl: mockFetch });
    assert.equal(collabMod.useMobileBotCollaboration.getState().rooms.some((r) => r.roomId === "r-2"), false);
  });

  test("3. ExperimentalSessionsHub & Classic agents.tsx triage 需要你, render QueuePill, and invoke authoritative space.delete payloads", async () => {
    const onlineSet = new Set(["h1"]);
    const sample = [
      makeAgent({ key: "a-idle", deviceId: "h1", status: "idle", where: "notes / 1", title: "笔记空闲", updatedAt: 9000 }),
      makeAgent({ key: "a-work", deviceId: "h1", status: "working", title: "编译任务", updatedAt: 8000 }),
      makeAgent({ key: "a-blk", deviceId: "h1", status: "blocked", title: "待确认脚本", updatedAt: 7000 }),
      makeAgent({ key: "a-off", deviceId: "h2", status: "blocked", title: "离线任务", updatedAt: 10000 }),
    ];
    const triaged = sessionsHubMod.partitionSessionsTriage(sample, (a) => onlineSet.has(a.deviceId));
    assert.deepEqual(triaged.needsYou.map((a) => a.key), ["a-blk"]);
    assert.deepEqual(triaged.working.map((a) => a.key), ["a-work"]);
    assert.deepEqual(triaged.rest.map((a) => a.key), ["a-off", "a-idle"]);

    assert.deepEqual(sessionsHubMod.buildSpaceDeleteParams("demo-space", "sp-42"), { spaceId: "sp-42", spaceName: "demo-space" });
    assert.deepEqual(sessionsHubMod.buildSpaceDeleteParams("demo-space"), { spaceName: "demo-space" });
    assert.equal(spaceDeleteMod.resolveAuthoritativeSpaceId([{ id: "a1", name: "notes" }, { id: "notes", name: "other" }], "notes"), "a1");
    assert.equal(spaceDeleteMod.resolveAuthoritativeSpaceId([{ id: "notes", name: "other" }], "notes"), undefined);
    assert.equal(spaceDeleteMod.resolveAuthoritativeSpaceId([{ id: "s1", name: "dup" }, { id: "s2", name: "dup" }], "dup"), undefined);
    assert.deepEqual(spaceDeleteMod.buildMobileSpaceDeletePayload("notes", undefined), { spaceName: "notes" });
    assert.deepEqual(spaceDeleteMod.buildMobileSpaceDeletePayload("notes", "a1"), { spaceId: "a1", spaceName: "notes" });

    storeMod.useSettings.getState().set({
      server: "demo://herdr-pocket",
      defaultAgentMode: "terminal",
      agentGrouping: "space",
      foldedGroups: ["space:h1:demo", "space:h1:demo"],
      hostFilter: null,
      showShells: false,
      mobileUiV3: true,
    });
    assert.equal(storeMod.useSettings.getState().defaultAgentMode, "terminal");
    assert.equal(storeMod.useSettings.getState().agentGrouping, "space");
    assert.deepEqual(storeMod.useSettings.getState().foldedGroups, ["space:h1:demo"]);

    storeMod.useLive.setState({
      link: "online",
      devices: { h1: makeDevice("h1", true, "Mac Studio"), h2: makeDevice("h2", false, "Offline Box") },
      agents: { h1: sample.slice(0, 3), h2: [sample[3]!] },
    });
    assistantStoreMod.useAssistant.setState({ items: [] });

    const RenderSessionsHub = sessionsHubMod.ExperimentalSessionsHub as unknown as (props: Record<string, unknown>) => unknown;
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      relayLog.length = 0;
      queryMap.clear();
      // Uncached / mismatched spaces.list -> must omit spaceId
      queryMap.set(JSON.stringify(["spaces.list", "h1"]), { spaces: [{ id: "notes", name: "other" }] });

      const tree = host.render(RenderSessionsHub, {});
      const renderedText = collectText(tree);
      assert.ok(renderedText.includes("需要你 · 1"));
      assert.ok(renderedText.includes("运行中 · 1"));
      assert.ok(renderedText.includes("全部会话 · 按空间"));
      assertCleanRenderedText("ExperimentalSessionsHub", renderedText);

      // Scroll past QUEUE_PILL_SCROLL_THRESHOLD_PX -> floating QueuePill appears
      const mainScroll = findNodes(tree, (n) => n.tag === "ScrollView" && typeof n.props.onScroll === "function")[0];
      assert.ok(mainScroll);
      (mainScroll.props.onScroll as (e: unknown) => void)({ nativeEvent: { contentOffset: { y: 220 } } });
      const scrolledTree = host.render(RenderSessionsHub, {});
      assert.equal(findNodes(scrolledTree, (n) => n.props.testID === "experimental-queue-pill").length, 1);

      // Trigger space delete without authoritative spaceId -> { spaceName: "notes" } ONLY
      const delBtn = findNodes(scrolledTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "关闭空间 notes")[0];
      assert.ok(delBtn);
      (delBtn.props.onPress as () => void)();
      const dlg1 = host.render(RenderSessionsHub, {});
      const confirm1 = findNodes(dlg1, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "关闭空间")[0];
      assert.ok(confirm1);
      (confirm1.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(relayLog[0], { to: "h1", method: "space.delete", params: { spaceName: "notes", expectedTerminals: ["a-idle"] } });
      assert.equal("spaceId" in relayLog[0]!.params, false);

      // Now with authoritative spaceId -> { spaceId: "sp-42", spaceName: "notes" }
      relayLog.length = 0;
      queryMap.set(JSON.stringify(["spaces.list", "h1"]), { spaces: [{ id: "sp-42", name: "notes" }, { id: "notes", name: "other" }] });
      const tree2 = host.render(RenderSessionsHub, {});
      const delBtn2 = findNodes(tree2, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "关闭空间 notes")[0];
      (delBtn2!.props.onPress as () => void)();
      const dlg2 = host.render(RenderSessionsHub, {});
      const confirm2 = findNodes(dlg2, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "关闭空间")[0];
      (confirm2!.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(relayLog[0], { to: "h1", method: "space.delete", params: { spaceId: "sp-42", spaceName: "notes", expectedTerminals: ["a-idle"] } });
    }

    // Idle parent with active subagents in 运行中 shows "后台运行中" rather than "空闲"
    storeMod.useSettings.setState({ mobileUiV3: true });
    storeMod.useLive.setState({
      devices: { h1: makeDevice("h1", true, "Dev Mac") },
      agents: {
        h1: [
          makeAgent({ key: "h1/sub-work", deviceId: "h1", status: "idle", subagentsWorking: 2, title: "子代理协作会话", preview: "", updatedAt: 9_500 }),
        ],
      },
    });
    host.reset();
    const subWorkTree = host.render(RenderSessionsHub, {});
    const subWorkText = collectText(subWorkTree);
    assert.ok(subWorkText.includes("运行中 · 1"), "idle agent with subagentsWorking>0 belongs in 运行中");
    assert.ok(subWorkText.includes("后台运行中"), "idle agent with subagentsWorking>0 must display 后台运行中 subtitle");
    assert.equal(subWorkText.includes("空闲"), false, "must not display 空闲 when subagents are actively working");

    // Classic agents.tsx also resolves authoritative spaceId and never fabricates spaceId from display name
    storeMod.useSettings.setState({ mobileUiV3: false });
    const RenderClassicAgents = agentsTabMod.default as unknown as (props: Record<string, unknown>) => unknown;
    host.reset();
    relayLog.length = 0;
    queryMap.set(JSON.stringify(["spaces.list", "h1"]), { spaces: [{ id: "notes", name: "other" }] });
    const classicTreeA = host.render(RenderClassicAgents, {});
    const sidebarA = findNodes(classicTreeA, (n) => n.tag === "Sidebar")[0];
    assert.ok(sidebarA);
    ((sidebarA.props.d as { onDeleteSpace: (name: string) => void }).onDeleteSpace)("notes");
    const classicDlgA = host.render(RenderClassicAgents, {});
    const classicConfirmA = findNodes(classicDlgA, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "关闭空间")[0];
    assert.ok(classicConfirmA);
    (classicConfirmA.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(relayLog[0], { to: "h1", method: "space.delete", params: { spaceName: "notes", expectedTerminals: [] } });
    assert.equal("spaceId" in relayLog[0]!.params, false);

    relayLog.length = 0;
    queryMap.set(JSON.stringify(["spaces.list", "h1"]), { spaces: [{ id: "sp-99", name: "notes" }] });
    const classicTreeB = host.render(RenderClassicAgents, {});
    const sidebarB = findNodes(classicTreeB, (n) => n.tag === "Sidebar")[0];
    ((sidebarB!.props.d as { onDeleteSpace: (name: string) => void }).onDeleteSpace)("notes");
    const classicDlgB = host.render(RenderClassicAgents, {});
    const classicConfirmB = findNodes(classicDlgB, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "关闭空间")[0];
    (classicConfirmB!.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(relayLog[0], { to: "h1", method: "space.delete", params: { spaceId: "sp-99", spaceName: "notes", expectedTerminals: [] } });
  });

  test("4. ExperimentalAssistantHub & ExperimentalSessionChrome render real interactive controls, status line, mode toggle & 新回复 quick-jump", () => {
    assert.equal(
      assistantHubMod.resolveExperimentalAssistantStatusLine({
        pendingActionSummary: "发消息给构建机",
        blockedTitle: "测试失败",
        busy: true,
        busyLabel: "思考中",
        workingCount: 2,
        online: true,
      }),
      "等待确认 · 发消息给构建机",
    );
    assert.equal(
      assistantHubMod.resolveExperimentalAssistantStatusLine({ blockedTitle: "测试失败", busy: true, workingCount: 2, online: true }),
      "需要输入 · 测试失败",
    );
    assert.equal(
      assistantHubMod.resolveExperimentalAssistantStatusLine({ busy: true, busyLabel: "检查日志", workingCount: 1, online: true }),
      "正在执行 · 检查日志",
    );
    assert.equal(
      assistantHubMod.resolveExperimentalAssistantStatusLine({ busy: false, workingCount: 3, online: true }),
      "3 个会话运行中",
    );
    assert.equal(
      assistantHubMod.resolveExperimentalAssistantStatusLine({ busy: false, workingCount: 0, online: true }),
      "随时待命",
    );

    const devices: Record<string, Device> = { h1: makeDevice("h1", true, "Mac Studio"), h2: makeDevice("h2", false) };
    const byHost: Record<string, Agent[]> = {
      h1: [
        makeAgent({ key: "cur", deviceId: "h1", status: "blocked", title: "当前会话", updatedAt: 9999 }),
        makeAgent({ key: "done-1", deviceId: "h1", status: "done", title: "已完成会话", updatedAt: 9000 }),
        makeAgent({ key: "blk-1", deviceId: "h1", status: "blocked", title: "新阻塞会话", updatedAt: 5000 }),
      ],
      h2: [makeAgent({ key: "off-blk", deviceId: "h2", status: "blocked", updatedAt: 12000 })],
    };
    assert.equal(chromeMod.pickNextReplyAgent(byHost, devices, "cur")?.key, "blk-1", "blocked beats done and skips current/offline");
    assert.equal(
      chromeMod.pickNextReplyAgent(
        { h1: [makeAgent({ key: "cur", deviceId: "h1", status: "working", updatedAt: 9999 }), makeAgent({ key: "done-1", deviceId: "h1", status: "done", updatedAt: 9000 })] },
        devices,
        "cur",
      )?.key,
      "done-1",
    );

    // Real compiled ExperimentalAssistantHub render across Light & Dark
    storeMod.useLive.setState({ devices, agents: byHost });
    assistantStoreMod.useAssistant.setState({ items: [] });
    collabMod.useMobileBotCollaboration.setState({ activeRoomId: null, rooms: [], needsYou: null });
    const RenderAssistantHub = assistantHubMod.ExperimentalAssistantHub as unknown as (props: Record<string, unknown>) => unknown;

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const hubProps = {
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
      };
      const tree = host.render(RenderAssistantHub, hubProps);
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-assistant-hub").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-team-btn").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-needs-bell-btn").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-needs-bell-dot").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-project-overview-strip").length, 0, "must have zero detached project-manager banner");
      const hubText = collectText(tree);
      assert.ok(hubText.includes("需要输入 · 当前会话"));
      assertCleanRenderedText("ExperimentalAssistantHub", hubText);

      // Tap workspace pill -> opens tabbed Workspace sheet
      const wsPill = findNodes(tree, (n) => n.props.testID === "experimental-workspace-pill")[0];
      assert.ok(wsPill);
      (wsPill.props.onPress as () => void)();
      const wsTree = host.render(RenderAssistantHub, hubProps);
      const wsText = collectText(wsTree);
      assert.ok(wsText.includes("实时工作空间"));
      assert.ok(wsText.includes("活跃会话") && wsText.includes("浏览器") && wsText.includes("桌面") && wsText.includes("文件"));
      assertCleanRenderedText("ExperimentalAssistantHub workspace sheet", wsText);
    }

    // Real compiled ExperimentalSessionChrome render across 390dp phone compact & 768dp wide × Light & Dark
    const RenderChrome = chromeMod.ExperimentalSessionChrome as unknown as (props: Record<string, unknown>) => unknown;
    try {
      for (const viewportWidth of [390, 768]) {
        g[VIEWPORT_W_KEY] = viewportWidth;
        for (const dark of [false, true]) {
          host.reset();
          host.setDark(dark);
          routerLog.length = 0;
          const tabSelections: string[] = [];
          const baseChromeProps = {
            agent: byHost.h1![0]!,
            tab: "chat",
            chatAllowed: true,
            padLeft: 16,
            padRight: 16,
            topInset: 47,
            hostName: "Mac Studio",
            runtimeTotal: 2,
            portalCount: 1,
            switcherCount: 3,
            switcherA11y: "切换会话",
            onSelectTab: (next: string) => { tabSelections.push(next); },
            onOpenPortals: () => {},
            onTriggerComposerCommand: () => {},
          };
          const tree = host.render(RenderChrome, baseChromeProps);
          const titleBtn = findNodes(tree, (n) => n.props.testID === "experimental-session-title-btn")[0];
          const modeToggle = findNodes(tree, (n) => n.props.testID === "experimental-mode-toggle")[0];
          const nextReplyPill = findNodes(tree, (n) => n.props.testID === "experimental-next-reply-pill")[0];
          assert.ok(titleBtn, "ExperimentalSessionChrome must render testID='experimental-session-title-btn'");
          assert.ok(modeToggle, "ExperimentalSessionChrome must render testID='experimental-mode-toggle'");
          assert.ok(nextReplyPill, "ExperimentalSessionChrome must render testID='experimental-next-reply-pill'");
          const avatarNode = findNodes([titleBtn], (n) => n.tag === "HarnessAvatar")[0];
          assert.ok(avatarNode, "ExperimentalSessionChrome must keep 20dp HarnessAvatar in title zone");
          assert.equal(avatarNode.props.size, 20);
          assert.equal(avatarNode.props.harness, byHost.h1![0]!.harness);
          assert.equal(avatarNode.props.isShell, byHost.h1![0]!.isShell);

          if (viewportWidth >= 768) {
            assert.ok(collectText([modeToggle]).includes("终端"));
            assert.ok(collectText([nextReplyPill]).includes("新回复"));
          } else {
            assert.equal(collectText([modeToggle]).includes("终端"), false, "390dp yields 终端 label without hidden text shell");
            assert.equal(modeToggle.props.accessibilityLabel, "切到终端视图");
            assert.ok(findNodes([modeToggle], (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "console").length >= 1);
            assert.equal(collectText([nextReplyPill]).includes("新回复"), false, "390dp yields 新回复 label without hidden text shell");
            assert.ok(String(nextReplyPill.props.accessibilityLabel ?? "").includes("跳转到新回复"));
            assert.ok(findNodes([nextReplyPill], (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "message-reply-text-outline").length >= 1);
            assert.ok(findNodes([nextReplyPill], (n) => n.props.testID === "experimental-next-reply-dot").length === 1);
          }
          assertCleanRenderedText("ExperimentalSessionChrome", collectText(tree));

          // Click 1-tap 对话 <-> 终端 toggle
          (modeToggle.props.onPress as () => void)();
          assert.deepEqual(tabSelections, ["terminal"]);
          const termTree = host.render(RenderChrome, { ...baseChromeProps, tab: "terminal" });
          const termToggle = findNodes(termTree, (n) => n.props.testID === "experimental-mode-toggle")[0];
          assert.ok(termToggle);
          if (viewportWidth >= 768) {
            assert.ok(collectText([termToggle]).includes("对话"));
          } else {
            assert.equal(collectText([termToggle]).includes("对话"), false, "390dp yields 对话 label without hidden text shell");
            assert.equal(termToggle.props.accessibilityLabel, "切回对话视图");
            assert.ok(findNodes([termToggle], (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "message-text-outline").length >= 1);
          }
          (termToggle.props.onPress as () => void)();
          assert.deepEqual(tabSelections, ["terminal", "chat"]);

          // Click 新回复 quick-jump pill -> router.replace to blk-1
          (nextReplyPill.props.onPress as () => void)();
          assert.ok(
            routerLog.some((e) => e.method === "replace" && (e.target as { params?: { key?: string } })?.params?.key === encodeURIComponent("blk-1")),
            "clicking 新回复 pill must jump to highest-priority blocked sibling session",
          );

          // Click Workspace Drawer button -> opens PocketSheet with clean actions
          const drawerBtn = findNodes(tree, (n) => n.props.testID === "experimental-workspace-drawer-btn")[0];
          assert.ok(drawerBtn);
          (drawerBtn.props.onPress as () => void)();
          const drawerTree = host.render(RenderChrome, baseChromeProps);
          const drawerText = collectText(drawerTree);
          assert.ok(drawerText.includes("工作区与会话") && drawerText.includes("文件与代码") && drawerText.includes("Git 与变更") && drawerText.includes("结束会话"));
          assertCleanRenderedText("ExperimentalSessionChrome drawer", drawerText);
        }
      }
    } finally {
      g[VIEWPORT_W_KEY] = 390;
    }
  });

  test("5. Experimental Settings 4 sections, Classic settings/display-settings rendered dedup, and quiet-group + incremental markdown runtime behavior", () => {
    assert.equal(settingsExpMod.EXPERIMENTAL_SETTINGS_SECTIONS.length, 4);
    assert.deepEqual(
      settingsExpMod.EXPERIMENTAL_SETTINGS_SECTIONS.map((s) => s.title),
      ["电脑与连接", "外观与提醒", "对话与助理", "关于与诊断"],
    );
    const totalRows = settingsExpMod.EXPERIMENTAL_SETTINGS_SECTIONS.reduce((n, s) => n + s.rows.length, 0);
    assert.ok(totalRows >= 9 && totalRows <= 10, `expected 9-10 settings rows, got ${totalRows}`);

    // (a) Real compiled ExperimentalSettingsScreen across Light & Dark
    const RenderExpSettings = settingsExpMod.ExperimentalSettingsScreen as unknown as (props: Record<string, unknown>) => unknown;
    storeMod.useSettings.setState({ server: "demo://herdr-pocket", defaultAgentMode: "chat", mobileUiV3: true });
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const expTree = host.render(RenderExpSettings, {});
      assert.deepEqual(
        findNodes(expTree, (n) => n.tag === "SectionHeader").map((n) => n.props.title),
        ["电脑与连接", "外观与提醒", "对话与助理", "关于与诊断"],
      );
      assertCleanRenderedText("ExperimentalSettingsScreen", collectText(expTree));
      const termSeg = findNodes(expTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "终端视图")[0];
      assert.ok(termSeg);
      (termSeg.props.onPress as () => void)();
      assert.equal(storeMod.useSettings.getState().defaultAgentMode, "terminal");
    }

    // (b) Real compiled Classic settings.tsx & display-settings.tsx deduplication checks
    const RenderSettingsRoute = settingsScreenMod.default as unknown as (props: Record<string, unknown>) => unknown;
    const RenderDisplaySettings = displaySettingsMod.default as unknown as (props: Record<string, unknown>) => unknown;

    storeMod.useSettings.setState({ mobileUiV3: false, textScale: 1, chatDisplayMode: "standard", defaultAgentMode: "chat" });
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const classicSettingsTree = host.render(RenderSettingsRoute, {});
      const classicSettingsText = collectText(classicSettingsTree);
      assert.ok(classicSettingsText.includes("服务器与配对") && classicSettingsText.includes("外观") && classicSettingsText.includes("实验室"));
      assert.equal(classicSettingsText.includes("智能体图标主题"), false, "Classic settings.tsx must remove duplicate AgentIconThemePickerRow");
      assert.equal(classicSettingsText.includes("更换服务器 / 重新配对"), false, "Classic settings.tsx must remove duplicate re-pair row");

      host.reset();
      host.setDark(dark);
      const displayTree = host.render(RenderDisplaySettings, {});
      const displayText = collectText(displayTree);
      assert.ok(displayText.includes("字体与对话") && displayText.includes("对话字号") && displayText.includes("默认会话视图") && displayText.includes("显示普通终端"));
      assert.equal(displayText.includes("portalDisplayMode"), false, "display-settings.tsx must hide desktop-only portalDisplayMode");
      assert.equal(displayText.includes("小窗显示模式"), false, "display-settings.tsx must hide desktop-only portal display mode");
      assert.equal(displayText.includes("智能体图标主题"), false, "display-settings.tsx must remove duplicate 智能体图标主题");

      const largeScaleBtn = findNodes(displayTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "字号大")[0];
      assert.ok(largeScaleBtn);
      (largeScaleBtn.props.onPress as () => void)();
      assert.equal(storeMod.useSettings.getState().textScale, 1.15);
    }

    // Switching mobileUiV3 to true routes SettingsScreen to ExperimentalSettingsScreen
    storeMod.useSettings.setState({ mobileUiV3: true });
    host.reset();
    const routedExpTree = host.render(RenderSettingsRoute, {});
    assert.equal(findNodes(routedExpTree, (n) => n.props.testID === "experimental-settings-screen").length, 1);

    // (c) groupQuietBackgroundNotices + real compiled MobileQuietBackgroundNoticeGroup interaction
    const routineNotices: AssistantItem[] = [1, 2, 3, 4].map((i) => ({
      id: `q-${i}`,
      ts: 10_000 + i * 1_000,
      role: "notice",
      text: `后台巡检正常 #${i}`,
      triageTier: 0,
      notice: {
        id: `n-${i}`,
        ts: 10_000 + i * 1_000,
        kind: "done",
        agent: "h1/a1",
        title: "巡检",
        body: `后台巡检正常 #${i}`,
        triageTier: 0,
      },
    }));
    const grouped = groupQuietBackgroundNotices(routineNotices);
    assert.equal(grouped.length, 1);
    assert.equal(grouped[0]!.kind, "quiet_group");
    assert.equal(grouped[0]!.kind === "quiet_group" ? grouped[0]!.items.length : 0, 4);

    const RenderQuietGroup = MobileQuietBackgroundNoticeGroup as unknown as (props: Record<string, unknown>) => unknown;
    host.reset();
    const qProps = {
      items: routineNotices,
      palette: makePalette(false),
      renderItem: (it: AssistantItem) => it.text,
    };
    const collapsedQuiet = host.render(RenderQuietGroup, qProps);
    assert.ok(collectText(collapsedQuiet).includes("已收起 4 条后台巡检记录"));
    assert.equal(findNodes(collapsedQuiet, (n) => n.props.testID === "mobile-quiet-group-list").length, 0);
    const quietToggle = findNodes(collapsedQuiet, (n) => n.props.testID === "mobile-quiet-group-toggle")[0];
    (quietToggle!.props.onPress as () => void)();
    const expandedQuiet = host.render(RenderQuietGroup, qProps);
    assert.equal(findNodes(expandedQuiet, (n) => n.props.testID === "mobile-quiet-group-list").length, 1);
    assert.equal(findNodes(expandedQuiet, (n) => n.props.testID === "mobile-quiet-group-collapse-footer").length, 1);
    const quietFooter = findNodes(expandedQuiet, (n) => n.props.testID === "mobile-quiet-group-collapse-footer")[0];
    (quietFooter!.props.onPress as () => void)();
    const recollapsedQuiet = host.render(RenderQuietGroup, qProps);
    assert.equal(findNodes(recollapsedQuiet, (n) => n.props.testID === "mobile-quiet-group-list").length, 0);

    // (d) splitStableMarkdownPrefix incremental fromOffset streaming contract
    const streamChunk1 = "第一段已完成。\n\n第二段正在流式";
    const split1 = splitStableMarkdownPrefix(streamChunk1, 0);
    assert.equal(split1.stable, "第一段已完成。");
    assert.equal(split1.tail, "\n第二段正在流式");
    assert.equal(`${split1.stable}\n${split1.tail}`, streamChunk1);
    assert.ok(split1.splitIndex > 0);
    const streamChunk2 = "第一段已完成。\n\n第二段也完成了。\n\n第三段流式";
    const split2 = splitStableMarkdownPrefix(streamChunk2, split1.splitIndex);
    assert.equal(split2.stable, "第一段已完成。\n\n第二段也完成了。");
    assert.equal(split2.tail, "\n第三段流式");
    assert.equal(`${split2.stable}\n${split2.tail}`, streamChunk2);
    assert.ok(split2.splitIndex > split1.splitIndex);
  });
});
