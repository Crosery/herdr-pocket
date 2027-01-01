/**
 * Permanent Regression Suite (T-081B):
 * Realistic 76-session / 23-project / 15-completed (unread `done` + viewed `idle && lastTurnDone`)
 * verification across Classic + V3 Mobile UI:
 *  1. First-class "已完成" status in Classic filter/groups/rows & V3 triage/section/rows.
 *  2. 2-tap searchable Project Directory (`MobileProjectPickerSheet`) in both Classic & V3.
 *  3. Smart 23-project auto-fold of quiet spaces + 1-tap collapse-all (while keeping <6 spaces expanded).
 *  4. Within-project disambiguation (`agentTab` + distinct `basename(cwd)` + `preview`) in `AgentRow` & `MobileSessionRow`.
 *  5. Opening a single `done` session in `agent/[key].tsx` sends `agent.seen` ONLY for itself (never clears siblings).
 *
 * Strictly pure runtime + real compiled TSX rendering via `_tsxRenderHelper.mjs` (zero `.tsx` source grep).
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
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const HOST_KEY = "__HP_T081_LOCATOR_HOST__";
const ENV_KEY = "__HP_T081_LOCATOR_ENV__";
const reactHost = createInteractiveReactHost();

type ExtendedAgent = Agent & { lastTurnDone?: boolean };

const env = {
  width: 390,
  height: 844,
  dark: false,
  palette: null as unknown,
  agentsByHost: {} as Record<string, ExtendedAgent[]>,
  devices: {} as Record<string, Device>,
  extraNeedsYou: [] as Array<{ id: string; source: string; title: string; summary?: string; subtitle?: string; agentKey?: string; urgency?: string; actionLabel?: string }>,
  hasSnapshot: true,
  grouping: "status" as "status" | "space",
  foldedGroups: [] as string[],
  hostFilter: null as string | null,
  activeSpaceScope: null as { space: string; deviceId?: string | null } | null,
  agentQuickFilter: null as string | null,
  routeParams: {} as Record<string, string>,
  relayCalls: [] as Array<{ to: string; method: string; params: Record<string, unknown> }>,
  openedAgents: [] as Array<{ key: string; tab?: string }>,
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = reactHost;
g[ENV_KEY] = env;
const NS = "hp-t081-locator";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier.endsWith("/theme/theme") || specifier === "../theme/theme" || specifier === "../../theme/theme") {
      return { url: `virtual-${NS}:theme`, shortCircuit: true };
    }
    if (specifier === "../../components/pocket" || specifier === "../components/pocket" || specifier === "../pocket") {
      return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    }
    if (specifier === "../../components/ui" || specifier === "../components/ui" || specifier === "../ui" || specifier === "./ui") {
      return { url: `virtual-${NS}:ui`, shortCircuit: true };
    }
    if (specifier === "../rows" || specifier === "../../components/rows") {
      return { url: `virtual-${NS}:rows`, shortCircuit: true };
    }
    if (specifier === "../../components/icons" || specifier === "../icons") {
      return { url: `virtual-${NS}:icons`, shortCircuit: true };
    }
    if (specifier === "../../components/Sidebar") return { url: `virtual-${NS}:sidebar`, shortCircuit: true };
    if (specifier === "../../components/CreateAgentSheet" || specifier === "../CreateAgentSheet") {
      return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    }
    if (specifier === "../HostMetricsSheet" || specifier === "../HostToolsSheet" || specifier === "../MobilePortalModal" || specifier === "../../components/MobilePortalModal") {
      return { url: `virtual-${NS}:noop-comp`, shortCircuit: true };
    }
    if (specifier === "../../components/MobileSmartSearchResults" || specifier === "../MobileSmartSearchResults") {
      return { url: `virtual-${NS}:smart-search`, shortCircuit: true };
    }
    if (specifier === "./StatusIndicatorGlyph" || specifier === "../StatusIndicatorGlyph") {
      return { url: `virtual-${NS}:glyph`, shortCircuit: true };
    }
    if (
      specifier === "../../components/AgentDetailTopChrome" ||
      specifier === "../../components/detail" ||
      specifier === "../../components/chat" ||
      specifier === "../../components/MobileFileViewer" ||
      specifier === "../../components/PocketKeyboardAvoidingView" ||
      specifier === "../../components/subagents" ||
      specifier === "../../components/experimental/ExperimentalSessionChrome" ||
      specifier === "../../components/experimental/ExperimentalWorkspaceSheet"
    ) {
      return { url: `virtual-${NS}:detail-stubs`, shortCircuit: true };
    }
    if (specifier === "expo-router/react-navigation") return { url: `virtual-${NS}:nav-elements`, shortCircuit: true };
    if (specifier === "../../components/experimental/useSessionInbox" || specifier === "./useSessionInbox") {
      return { url: `virtual-${NS}:inbox`, shortCircuit: true };
    }
    if (specifier === "../../lib/relay" || specifier === "../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../../lib/store" || specifier === "../lib/store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "../../lib/uiStateSync" || specifier === "../lib/uiStateSync") return { url: `virtual-${NS}:ui-sync`, shortCircuit: true };
    if (specifier === "../../lib/mobileNavGuard" || specifier === "../lib/mobileNavGuard") return { url: `virtual-${NS}:nav-guard`, shortCircuit: true };
    if (specifier === "../../lib/safeWindowDimensions") return { url: `virtual-${NS}:safe-win`, shortCircuit: true };
    if (specifier === "../../lib/useKeyboardState" || specifier === "../lib/useKeyboardState") return { url: `virtual-${NS}:kb`, shortCircuit: true };
    if (specifier === "../../lib/mobileBotCollaborationClient") return { url: `virtual-${NS}:collab`, shortCircuit: true };
    if (specifier === "../../lib/mobileProjectBotClient") return { url: `virtual-${NS}:proj-bot`, shortCircuit: true };
    if (specifier === "../../lib/mobileSessionEventsCache" || specifier === "../lib/mobileSessionEventsCache") return { url: `virtual-${NS}:ev-cache`, shortCircuit: true };
    if (specifier === "../../lib/session" || specifier === "../lib/session") return { url: `virtual-${NS}:session`, shortCircuit: true };
    if (specifier === "../../lib/portals") return { url: `virtual-${NS}:portals`, shortCircuit: true };
    if (specifier === "../lib/harness" || specifier === "../../lib/harness") return { url: `virtual-${NS}:harness`, shortCircuit: true };
    if (specifier === "@shopify/flash-list") return { url: `virtual-${NS}:flash-list`, shortCircuit: true };
    if (specifier === "@tanstack/react-query") return { url: `virtual-${NS}:react-query`, shortCircuit: true };
    if (specifier === "@react-navigation/elements") return { url: `virtual-${NS}:nav-elements`, shortCircuit: true };
    if (specifier === "expo-clipboard") return { url: `virtual-${NS}:clipboard`, shortCircuit: true };
    if (specifier === "expo-haptics") return { url: `virtual-${NS}:haptics`, shortCircuit: true };
    if (specifier === "expo") return { url: `virtual-${NS}:expo`, shortCircuit: true };
    if (specifier === "expo-secure-store") return { url: `virtual-${NS}:secure-store`, shortCircuit: true };
    if (specifier === "expo-constants") return { url: `virtual-${NS}:constants`, shortCircuit: true };
    if (specifier === "expo-crypto") return { url: `virtual-${NS}:crypto`, shortCircuit: true };
    if (specifier === "expo-linking") return { url: `virtual-${NS}:linking`, shortCircuit: true };
    if (specifier === "@react-native-async-storage/async-storage") return { url: `virtual-${NS}:async-storage`, shortCircuit: true };
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      const mk = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = mk("View");
      export const Text = mk("Text");
      export const TextInput = mk("TextInput");
      export const Pressable = mk("Pressable");
      export const ScrollView = mk("ScrollView");
      export const RefreshControl = mk("RefreshControl");
      export const Keyboard = { dismiss() {}, addListener: () => ({ remove() {} }) };
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 1, create: (s) => s };
      export function useWindowDimensions() { return { width: E().width, height: E().height }; }
      export const Dimensions = { get: () => ({ width: E().width, height: E().height }) };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 24, bottom: 16, left: 0, right: 0 }; }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "expo-router": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export const Stack = { Screen: () => null };
      export const router = {
        push: () => { throw new Error("BARE_GLOBAL_ROUTER_FORBIDDEN"); },
        navigate: () => { throw new Error("BARE_GLOBAL_ROUTER_FORBIDDEN"); },
        replace: () => { throw new Error("BARE_GLOBAL_ROUTER_FORBIDDEN"); },
        back: () => { throw new Error("BARE_GLOBAL_ROUTER_FORBIDDEN"); },
        setParams: () => {},
      };
      export function useRouter() { return { push() {}, navigate() {}, replace() {}, back() {}, setParams() {} }; }
      export function useIsFocused() { return true; }
      export function useLocalSearchParams() { return E().routeParams; }
      export function useNavigation() { return { setOptions() {}, addListener: () => () => {} }; }
    `,
    "nav-elements": `export function useHeaderHeight() { return 56; }`,
    "flash-list": `
      import { createElement } from "react";
      export function FlashList(props) {
        const rows = Array.isArray(props.data) ? props.data : [];
        return createElement(
          "FlashList",
          props,
          rows.length > 0
            ? rows.map((item, index) => createElement("FlashRow", { key: props.keyExtractor ? props.keyExtractor(item, index) : String(index) }, props.renderItem?.({ item, index })))
            : props.ListEmptyComponent ?? null,
        );
      }
    `,
    "react-query": `export function useQueryClient() { return { getQueryData: () => null, invalidateQueries: () => {} }; } export function useQuery() { return { data: null, isLoading: false, refetch: async () => ({}) }; }`,
    clipboard: `export async function setStringAsync() {}`,
    haptics: `export const ImpactFeedbackStyle = { Light: "light" }; export async function impactAsync() {}`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "secure-store": `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    constants: `export default { expoConfig: { version: "0.3.47" } };`,
    crypto: `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    linking: `export async function openURL() {} export async function getInitialURL() { return null; } export function addEventListener() { return { remove() {} }; }`,
    "async-storage": `const m = new Map(); export default { async getItem(k) { return m.get(k) ?? null; }, async setItem(k, v) { m.set(k, String(v)); }, async removeItem(k) { m.delete(k); } };`,
    "pocket-native": `export const PocketNative = null; export const PocketAnimatedImageView = null;`,
    theme: `const E = () => globalThis[${JSON.stringify(ENV_KEY)}]; export function usePalette() { return E().palette; }`,
    "safe-win": `const E = () => globalThis[${JSON.stringify(ENV_KEY)}]; export function useSafeWindowDimensions() { return { width: E().width, height: E().height }; }`,
    kb: `export function useKeyboardState() { return { keyboardOpen: false, keyboardHeight: 0, keyboardScreenY: 844 }; } export function bumpKeyboardShowSeq() {}`,
    glyph: `import { createElement } from "react"; export function StatusIndicatorGlyph(props) { return createElement("StatusIndicatorGlyph", props); }`,
    icons: `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
    sidebar: `export function Sidebar() { return null; } export function useSidebar() { return { open: false, show() {}, hide() {} }; }`,
    "noop-comp": `export function CreateAgentSheet() { return null; } export function HostMetricsSheet() { return null; } export function HostToolsSheet() { return null; } export function MobilePortalModal() { return null; } export function MobilePortalBanner() { return null; } export function useAgentPortals() { return { items: [], refresh: () => {} }; }`,
    "smart-search": `export function MobileSmartSearchResults() { return null; } export function useMobileSmartSearch() { return { results: null, deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() }; }`,
    "detail-stubs": `
      export function AgentDetailTopChrome() { return null; }
      export function ChatView() { return null; }
      export function Composer() { return null; }
      export function InfoView() { return null; }
      export function TerminalView() { return null; }
      export function MobileFileBrowser() { return null; }
      export function MobileFileViewerModal() { return null; }
      export function PocketKeyboardAvoidingView(p) { return p.children ?? null; }
      export function Breadcrumb() { return null; }
      export function SubagentList() { return null; }
      export function MemoExperimentalSessionChrome() { return null; }
      export function ExperimentalSessionChrome() { return null; }
      export function ExperimentalWorkspaceSheet() { return null; }
    `,
    portals: `export function useAgentPortals() { return { items: [], refresh: () => {} }; }`,
    harness: `export function harnessLook(h, isShell) { return { label: isShell ? "Shell" : String(h || "Agent") }; }`,
    "ev-cache": `export function prefetchMobileSessionEvents() {}`,
    session: `export async function signOut() {}`,
    collab: `export const NEEDS_YOU_DEFAULT_ACTIONS = {}; export const NEEDS_YOU_SOURCE_LABELS = {}; export async function loadMobileBotRooms() {} export async function loadMobileNeedsYou() {}`,
    "proj-bot": `export async function loadMobileProjectBotOverview() {}`,
    "nav-guard": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export function openAgentGuarded(_r, opts) { E().openedAgents.push({ key: opts.key, tab: opts.tab }); }
      export function releaseAgentOpenGuard() {}
      export function goBackFromAgentDetail() {}
    `,
    inbox: `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export function useInboxSnapshot() { return { agentsByHost: E().agentsByHost, devices: E().devices }; }
      export function useSessionInbox() {
        const blocked = Object.values(E().agentsByHost).flat().filter((a) => E().devices[a.deviceId]?.online && a.status === "blocked").length;
        const extras = E().extraNeedsYou ?? [];
        return { extras, count: blocked + extras.length };
      }
      export async function reviewSchedule() {}
    `,
    ui: `
      import { createElement } from "react";
      const mk = (tag) => (p) => createElement(tag, p, p?.children);
      export const Card = mk("Card");
      export const EmptyState = mk("EmptyState");
      export const HarnessAvatar = mk("HarnessAvatar");
      export const IconTile = (p) => createElement("Pressable", { accessibilityRole: "button", accessibilityLabel: p.a11y, onPress: p.onPress }, createElement("IconTile", p));
      export const PageBackground = mk("PageBackground");
      export const PocketToast = mk("PocketToast");
      export const PocketSpinner = mk("PocketSpinner");
      export const SendPill = mk("SendPill");
      export function StatusPill(props) { return createElement("StatusPill", props, props.label ?? props.status); }
    `,
    rows: `import { createElement } from "react"; export const Row = (p) => createElement("Row", p); export const RowDivider = () => null; export const Toggle = () => null;`,
    pocket: `
      import { createElement } from "react";
      export function PocketSheet(props) {
        if (!props.visible) return null;
        return createElement("PocketSheet", props, props.title ? createElement("Text", null, props.title) : null, props.children);
      }
      export function PocketActionSheet(props) { return props.visible ? createElement("PocketActionSheet", props, props.children) : null; }
      export function PocketDialog() { return null; }
      export function PocketSearch(props) { return createElement("PocketSearch", props); }
      export function PocketSegmented() { return null; }
      export function PocketButton(props) { return createElement("PocketButton", props, props.children); }
      export function PocketChip(props) { return createElement("PocketChip", props, props.label ?? props.children); }
      export function PocketSpinner() { return null; }
    `,
    relay: `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export async function call(to, method, params) {
        E().relayCalls.push({ to, method, params });
        return { ok: true };
      }
      export function pingNow() {}
    `,
    "ui-sync": `
      export function useSyncedUiState(sel) {
        const st = { state: { agentViewModes: {}, defaultAgentViewMode: "chat" }, pendingRemoteFocus: null };
        return typeof sel === "function" ? sel(st) : st;
      }
      export function recordMobileAgentViewMode() {}
      export function recordMobileFocusPosition() {}
      export function resolveMobileAgentSurfaceMode(_k, chatAllowed) { return chatAllowed ? "chat" : "terminal"; }
    `,
    store: `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export function allAgents(byHost) {
        const out = [];
        for (const list of Object.values(byHost ?? {})) if (Array.isArray(list)) out.push(...list);
        return out;
      }
      function liveObj() {
        return { link: "online", hasSnapshot: E().hasSnapshot, agents: E().agentsByHost, devices: E().devices };
      }
      export function useLive(sel) { const st = liveObj(); return typeof sel === "function" ? sel(st) : st; }
      useLive.getState = liveObj;
      function settingsObj() {
        return {
          hydrated: true,
          server: "https://pocket.example.com",
          mobileUiV3: false,
          showShells: false,
          textScale: 1,
          defaultAgentMode: "chat",
          hostFilter: E().hostFilter,
          foldedGroups: E().foldedGroups,
          agentGrouping: E().grouping,
          activeSpaceScope: E().activeSpaceScope,
          agentQuickFilter: E().agentQuickFilter,
          recentAgentKeys: [],
          pinnedAgentKeys: [],
          set(patch) {
            if ("foldedGroups" in patch) E().foldedGroups = patch.foldedGroups;
            if ("hostFilter" in patch) E().hostFilter = patch.hostFilter;
            if ("agentGrouping" in patch) E().grouping = patch.agentGrouping;
            if ("activeSpaceScope" in patch) E().activeSpaceScope = patch.activeSpaceScope;
            if ("agentQuickFilter" in patch) E().agentQuickFilter = patch.agentQuickFilter;
          },
          recordRecentAgentKey() {},
          togglePinnedAgentKey() {},
        };
      }
      export function useSettings(sel) { const s = settingsObj(); return typeof sel === "function" ? sel(s) : s; }
      useSettings.getState = settingsObj;
    `,
  },
});

const locatorMod = (await import("../src/lib/mobileProjectLocator.ts")) as typeof import("../src/lib/mobileProjectLocator.ts");
const realStoreMod = (await import("../src/lib/store.ts")) as typeof import("../src/lib/store.ts");
const tokensMod = (await import("../src/theme/tokens.ts")) as typeof import("../src/theme/tokens.ts");
const pickerMod = (await import("../src/components/MobileProjectPickerSheet.tsx")) as typeof import("../src/components/MobileProjectPickerSheet.tsx");
const agentsCompMod = (await import("../src/components/agents.tsx")) as typeof import("../src/components/agents.tsx");
const sessionRowMod = (await import("../src/components/MobileSessionRow.tsx")) as typeof import("../src/components/MobileSessionRow.tsx");
const classicAgentsMod = (await import("../src/app/(tabs)/agents.tsx")) as typeof import("../src/app/(tabs)/agents.tsx");
const v3HubMod = (await import("../src/components/experimental/ExperimentalSessionsHub.tsx")) as typeof import("../src/components/experimental/ExperimentalSessionsHub.tsx");
const agentDetailMod = (await import("../src/app/agent/[key].tsx")) as typeof import("../src/app/agent/[key].tsx");

function makeDevice(id: string, name: string, online = true): Device {
  return { id, name, kind: "host", platform: "darwin", online, createdAt: 1000, lastSeenAt: 9000 };
}

function makeAgent(
  id: string,
  opts: Partial<ExtendedAgent> = {},
): ExtendedAgent {
  const deviceId = opts.deviceId ?? "h1";
  return {
    key: opts.key ?? `${deviceId}/hc:${id}`,
    deviceId,
    source: "hc",
    localId: id,
    harness: "claude",
    status: "idle",
    title: opts.title ?? `会话 ${id}`,
    where: opts.where ?? "测试 / 主窗口",
    updatedAt: opts.updatedAt ?? 5000,
    ...opts,
  } as ExtendedAgent;
}

/** Builds a realistic 76-session / 23-project / 15-completed fixture matching real user load. */
function buildRealistic76Fixture(): {
  devices: Record<string, Device>;
  agentsByHost: Record<string, ExtendedAgent[]>;
  all: ExtendedAgent[];
} {
  const devices = {
    h1: makeDevice("h1", "Studio Mac", true),
    h2: makeDevice("h2", "Linux Server", true),
  };
  const specs: Array<{ name: string; count: number; host?: string; cwd?: string; tabs?: string[] }> = [
    { name: "测试", count: 13, cwd: "/workspace/qa-runner" },
    { name: "VOD开发", count: 12, cwd: "/workspace/vod-backend", tabs: ["酒馆", "VOD开发", "转码"] },
    { name: "接口网关", count: 8, cwd: "/workspace/api-gateway" },
    { name: "语音播控", count: 7, cwd: "/workspace/voice-cast" },
    { name: "曲库工坊", count: 6, cwd: "/workspace/song-studio", tabs: ["1", "2", "3"] },
    { name: "手机端", count: 4, cwd: "/workspace/mobile-client" },
    ...Array.from({ length: 17 }, (_, i) => ({
      name: `项目${String(i + 7).padStart(2, "0")}`,
      count: i < 9 ? 2 : 1,
      host: i % 3 === 0 ? "h2" : "h1",
      cwd: `/workspace/repo-${i + 7}`,
    })),
  ];

  const all: ExtendedAgent[] = [];
  let seq = 0;
  let unreadDoneBudget = 6;
  let readDoneBudget = 9; // 6 + 9 = 15 completed total

  for (const sp of specs) {
    for (let j = 0; j < sp.count; j += 1) {
      seq += 1;
      const tab = sp.tabs ? sp.tabs[j % sp.tabs.length] : `窗口${j + 1}`;
      const deviceId = sp.host ?? "h1";
      let status: Agent["status"] = "idle";
      let lastTurnDone: boolean | undefined;
      let preview = `最近记录 ${seq}`;

      if (sp.name === "曲库工坊" && j === 0) {
        status = "blocked";
        preview = "等待确认发布步骤";
      } else if (sp.name === "VOD开发" && j === 0) {
        status = "working";
        preview = "正在排查转码队列";
      } else if (sp.name === "手机端" && j === 0) {
        status = "working";
        preview = "正在编译移动端";
      } else if (unreadDoneBudget > 0 && j === 1) {
        status = "done";
        unreadDoneBudget -= 1;
        preview = `刚完成 ${sp.name} 交付`;
      } else if (readDoneBudget > 0 && j >= 2) {
        status = "idle";
        lastTurnDone = true;
        readDoneBudget -= 1;
        preview = `已完成 ${sp.name} 核验`;
      }

      all.push(
        makeAgent(`s${seq}`, {
          deviceId,
          status,
          lastTurnDone,
          title: `${sp.name} 任务 ${j + 1}`,
          where: `${sp.name} / ${tab}`,
          cwd: sp.cwd,
          preview,
          updatedAt: 100_000 + seq * 10,
        }),
      );
    }
  }
  assert.equal(all.length, 76, "fixture must contain exact 76 sessions");
  assert.equal(specs.length, 23, "fixture must contain exact 23 projects");

  const agentsByHost: Record<string, ExtendedAgent[]> = { h1: [], h2: [] };
  for (const a of all) agentsByHost[a.deviceId]!.push(a);
  return { devices, agentsByHost, all };
}

describe("T-081B: First-Class Completed Status & 2-Tap Project Locator (76 sessions / 23 projects)", () => {
  test("1. Classic & V3 keep unread 「已完成」 strictly for status===done and transition viewed idle+lastTurnDone to 空闲", () => {
    const fixture = buildRealistic76Fixture();
    const isOnline = (a: Agent) => Boolean(fixture.devices[a.deviceId]?.online);
    const triaged = v3HubMod.partitionSessionsTriage(fixture.all, isOnline);

    assert.equal(triaged.needsYou.length, 1);
    assert.equal(triaged.working.length, 2);
    assert.equal(triaged.done.length, 6, "only the 6 unread status==='done' sessions enter V3 done section (viewed idle+lastTurnDone moves to rest/idle)");
    assert.ok(triaged.done.every((a) => a.status === "done"), "done section contains strictly unread status==='done' agents");
    const viewedIdle = fixture.all.filter((a) => a.status === "idle" && (a as ExtendedAgent).lastTurnDone === true);
    assert.equal(viewedIdle.length, 9);
    assert.ok(viewedIdle.every((a) => triaged.rest.some((r) => r.key === a.key)), "viewed idle+lastTurnDone must live in rest, not done");

    // Real compiled V3 Hub renders `已完成 · 6` between `运行中` and `其他会话`
    env.palette = tokensMod.makePalette(false);
    env.devices = fixture.devices;
    env.agentsByHost = fixture.agentsByHost;
    env.grouping = "status";
    env.foldedGroups = [];
    env.hostFilter = null;
    reactHost.reset();
    const v3Tree = reactHost.render(v3HubMod.ExperimentalSessionsHub, {});
    const v3Text = collectText(v3Tree);
    assert.equal(EMOJI_RE.test(v3Text), false, "V3 hub must contain zero emoji");
    assert.ok(v3Text.includes("运行中 · 2"));
    assert.ok(v3Text.includes("已完成 · 6"));
    assert.ok(v3Text.indexOf("运行中 · 2") < v3Text.indexOf("已完成 · 6"));
    assert.ok(v3Text.indexOf("已完成 · 6") < v3Text.indexOf("其他会话"));

    // Real compiled Classic AgentsHub renders `[已完成 6]` filter pill and filters strictly to 6 unread done agents
    reactHost.reset();
    let classicTree = reactHost.render(classicAgentsMod.default, {});
    const donePill = findNodes(classicTree, (n) => n.props.testID === "mobile-agents-filter-done")[0];
    assert.ok(donePill, "Classic filter strip must expose [已完成 6] pill");
    assert.ok(collectText([donePill]).includes("已完成") && collectText([donePill]).includes("6"));
    (donePill.props.onPress as () => void)();
    classicTree = reactHost.render(classicAgentsMod.default, {});
    const completedRows = findNodes(classicTree, (n) => n.props.testID === "agent-row-completed-pill");
    assert.equal(completedRows.length, 0, "viewed idle+lastTurnDone rows must not stick as completed pills");

    // Row-level check: unread done renders "已完成", while viewed idle+lastTurnDone renders "空闲" (never stuck in 已完成)
    const unreadDoneAgent = triaged.done[0]!;
    const unreadRowText = collectText(reactHost.render(agentsCompMod.AgentRow, { agent: unreadDoneAgent, offline: false }));
    assert.ok(unreadRowText.includes("已完成"));

    const readDoneAgent = viewedIdle[0]!;
    const agentRowTree = reactHost.render(agentsCompMod.AgentRow, { agent: readDoneAgent, offline: false });
    const agentRowText = collectText(agentRowTree);
    assert.equal(findNodes(agentRowTree, (n) => n.props.testID === "agent-row-completed-pill").length, 0, "viewed idle+lastTurnDone must not render completed pill");
    assert.ok(agentRowText.includes("空闲"), "viewed idle+lastTurnDone status pill must transition to 空闲");

    const v3RowTree = reactHost.render(sessionRowMod.MobileSessionRow, {
      agent: unreadDoneAgent,
      online: true,
      palette: tokensMod.makePalette(true),
      onPress: () => {},
    });
    const v3RowText = collectText(v3RowTree);
    assert.ok(v3RowText.includes("已完成"));
    assert.equal(v3RowText.includes("空闲"), false);
    const v3ReadRowTree = reactHost.render(sessionRowMod.MobileSessionRow, {
      agent: readDoneAgent,
      online: true,
      palette: tokensMod.makePalette(true),
      onPress: () => {},
    });
    assert.equal(
      findNodes(v3ReadRowTree, (n) => n.props.testID === "mobile-session-row-completed-head").length,
      0,
      "MobileSessionRow must not render completed head for viewed idle+lastTurnDone",
    );
    const v3ReadRowA11y = findNodes(v3ReadRowTree, (n) => typeof n.props.accessibilityLabel === "string").map((n) => String(n.props.accessibilityLabel)).join(" ");
    assert.ok(v3ReadRowA11y.includes("空闲"), "MobileSessionRow accessibilityLabel must report 空闲 for viewed idle+lastTurnDone");
  });

  test("2. Searchable Project Directory orders 23 projects by urgency and pinpoints project in 2 taps across Classic & V3", () => {
    const fixture = buildRealistic76Fixture();
    const isOnline = (a: Agent) => Boolean(fixture.devices[a.deviceId]?.online);
    const dir = locatorMod.buildMobileProjectDirectory(fixture.all, fixture.devices, isOnline);

    assert.equal(dir.length, 23);
    assert.equal(dir[0]!.name, "曲库工坊", "project with blocked agent must rank #1");
    assert.ok(["VOD开发", "手机端"].includes(dir[1]!.name), "projects with working agents must rank next");

    // Instant search matches project name, repo directory basename, and host name
    assert.deepEqual(locatorMod.filterMobileProjectDirectory(dir, "vod-backend").map((p) => p.name), ["VOD开发"]);
    assert.deepEqual(locatorMod.filterMobileProjectDirectory(dir, "曲库").map((p) => p.name), ["曲库工坊"]);
    assert.ok(locatorMod.filterMobileProjectDirectory(dir, "Linux Server").length >= 5);

    // Real compiled MobileProjectPickerSheet selects VOD开发 and dismisses
    env.palette = tokensMod.makePalette(false);
    let picked: { space: string; deviceId?: string | null } | null | undefined;
    let dismissed = 0;
    reactHost.reset();
    const sheetTree = reactHost.render(pickerMod.MobileProjectPickerSheet, {
      visible: true,
      onDismiss: () => { dismissed += 1; },
      palette: tokensMod.makePalette(false),
      projects: dir,
      totalSessions: 76,
      activeProject: null,
      multiHost: true,
      onSelectProject: (scope: { space: string; deviceId?: string | null } | null) => { picked = scope; },
    });
    assert.equal(EMOJI_RE.test(collectText(sheetTree)), false);
    const vodBtn = findNodes(sheetTree, (n) => n.props.testID === "mobile-project-picker-item-VOD开发")[0]!;
    (vodBtn.props.onPress as () => void)();
    assert.deepEqual(picked, { space: "VOD开发", deviceId: null });
    assert.equal(dismissed, 1);

    // Classic 2-tap flow: tap [项目 (23) ▾] -> pick VOD开发 -> shows [VOD开发 (12) ✕] -> tap ✕ clears
    env.devices = fixture.devices;
    env.agentsByHost = fixture.agentsByHost;
    env.grouping = "status";
    env.foldedGroups = [];
    env.activeSpaceScope = null;
    env.agentQuickFilter = null;
    env.hasSnapshot = true;
    reactHost.reset();
    let cTree = reactHost.render(classicAgentsMod.default, {});
    const pickerTrigger = findNodes(cTree, (n) => n.props.testID === "mobile-agents-project-picker-btn")[0]!;
    assert.ok(collectText([pickerTrigger]).includes("项目") && collectText([pickerTrigger]).includes("(23)"));
    (pickerTrigger.props.onPress as () => void)();
    cTree = reactHost.render(classicAgentsMod.default, {});
    const pickVod = findNodes(cTree, (n) => n.props.testID === "mobile-project-picker-item-VOD开发")[0]!;
    (pickVod.props.onPress as () => void)();
    cTree = reactHost.render(classicAgentsMod.default, {});
    const clearBtn = findNodes(
      cTree,
      (n) => n.props.testID === "mobile-agents-project-clear-btn" || n.props.testID === "experimental-active-project-clear",
    )[0]!;
    assert.ok(clearBtn, "selected project must show 1-tap clear ✕ button");
    (clearBtn.props.onPress as () => void)();
    cTree = reactHost.render(classicAgentsMod.default, {});
    assert.equal(
      findNodes(
        cTree,
        (n) => n.props.testID === "mobile-agents-project-clear-btn" || n.props.testID === "experimental-active-project-clear",
      ).length,
      0,
    );

    // V3 2-tap flow: ScopeSheet -> 按项目定位 -> pick 曲库工坊 -> removable chip -> clear
    reactHost.reset();
    let vTree = reactHost.render(v3HubMod.ExperimentalSessionsHub, {});
    (findNodes(vTree, (n) => n.props.testID === "experimental-scope-trigger")[0]!.props.onPress as () => void)();
    vTree = reactHost.render(v3HubMod.ExperimentalSessionsHub, {});
    (findNodes(vTree, (n) => n.props.testID === "experimental-scope-project-picker")[0]!.props.onPress as () => void)();
    vTree = reactHost.render(v3HubMod.ExperimentalSessionsHub, {});
    (findNodes(vTree, (n) => n.props.testID === "mobile-project-picker-item-曲库工坊")[0]!.props.onPress as () => void)();
    vTree = reactHost.render(v3HubMod.ExperimentalSessionsHub, {});
    const activeChip = findNodes(vTree, (n) => n.props.testID === "experimental-active-project-chip")[0]!;
    assert.ok(collectText([activeChip]).includes("曲库工坊 (6)"));
    (findNodes(vTree, (n) => n.props.testID === "experimental-active-project-clear")[0]!.props.onPress as () => void)();
    vTree = reactHost.render(v3HubMod.ExperimentalSessionsHub, {});
    assert.equal(findNodes(vTree, (n) => n.props.testID === "experimental-active-project-chip").length, 0);
  });

  test("3. 23-space grouping auto-folds quiet spaces & supports 1-tap collapse-all, while small (<6 spaces) stays expanded", () => {
    const fixture = buildRealistic76Fixture();
    env.palette = tokensMod.makePalette(false);
    env.devices = fixture.devices;
    env.agentsByHost = fixture.agentsByHost;
    env.grouping = "space";
    env.foldedGroups = [];
    env.hostFilter = null;
    env.activeSpaceScope = null;
    env.agentQuickFilter = null;
    env.hasSnapshot = true;

    reactHost.reset();
    let tree = reactHost.render(classicAgentsMod.default, {});
    // Directory bar renders for 23 spaces
    const foldAllBtn = findNodes(tree, (n) => n.props.testID === "mobile-agents-space-fold-toggle")[0]!;
    assert.ok(collectText([foldAllBtn]).includes("全部收起"));

    // Pure-idle spaces (e.g. 项目07..项目23) auto-fold while active/unread-done spaces stay expanded
    const countSessionRows = (t: ReturnType<typeof reactHost.render>) =>
      findNodes(
        t,
        (n) =>
          n.props.testID === "mobile-session-row-status-glyph" ||
          (n.tag === "Pressable" && typeof n.props.accessibilityLabel === "string" && n.props.accessibilityLabel.includes("，长按有更多操作")),
      ).length;
    const initialExpandedCount = countSessionRows(tree);
    assert.ok(initialExpandedCount < 76, "23-space view must auto-fold quiet idle projects instead of dumping all 76 rows");
    assert.ok(initialExpandedCount > 0, "active/unread-done projects stay expanded");

    // 1-tap "全部收起" collapses ALL 23 project spaces (leaving only pinned needsYou rows, never hiding urgent alerts)
    (foldAllBtn.props.onPress as () => void)();
    tree = reactHost.render(classicAgentsMod.default, {});
    const afterCollapseAllCount = countSessionRows(tree);
    assert.ok(afterCollapseAllCount <= 1, `全部收起 must collapse all 23 project spaces cleanly (got ${afterCollapseAllCount} rows, expected <= 1 pinned needsYou)`);

    // Small list (< 6 spaces) stays 100% expanded with zero collapse-all clutter bar
    env.agentsByHost = {
      h1: [
        makeAgent("sm1", { where: "小项目A / 1", status: "idle" }),
        makeAgent("sm2", { where: "小项目B / 1", status: "idle" }),
        makeAgent("sm3", { where: "小项目C / 1", status: "idle" }),
      ],
      h2: [],
    };
    env.foldedGroups = [];
    reactHost.reset();
    const smallTree = reactHost.render(classicAgentsMod.default, {});
    assert.equal(findNodes(smallTree, (n) => n.props.testID === "mobile-agents-space-fold-toggle").length, 0);
    assert.equal(countSessionRows(smallTree), 3, "small (<6 space) lists must stay 100% expanded");
  });

  test("4. Within-project rows preserve agentTab & distinct basename(cwd) in both AgentRow & MobileSessionRow", () => {
    const vodTavern = makeAgent("vod1", {
      status: "idle",
      lastTurnDone: true,
      title: "修复播放卡顿",
      where: "VOD开发 / 酒馆",
      cwd: "/workspace/vod-api",
      preview: "已完成三项接力交付",
    });
    const studioPane = makeAgent("st3", {
      status: "working",
      title: "曲库同步",
      where: "曲库工坊 / 3",
      cwd: "/workspace/曲库工坊",
      preview: "正在拉取增量索引",
    });

    const partsVod = locatorMod.buildSessionDisambiguatorParts(vodTavern, {
      includeSpace: false,
      preview: vodTavern.preview,
    });
    assert.deepEqual(partsVod, ["酒馆", "vod-api", "已完成三项接力交付"]);

    const partsStudio = locatorMod.buildSessionDisambiguatorParts(studioPane, {
      includeSpace: false,
      preview: studioPane.preview,
    });
    assert.deepEqual(partsStudio, ["3", "正在拉取增量索引"], "cwd basename identical to space name must not duplicate");

    // Verify rendered AgentRow (plainTitle=true) and MobileSessionRow (showSpaceName=false) both show "酒馆" & "vod-api"
    env.palette = tokensMod.makePalette(false);
    const cRow = collectText(reactHost.render(agentsCompMod.AgentRow, { agent: vodTavern, plainTitle: true, offline: false }));
    assert.ok(cRow.includes("酒馆") && cRow.includes("vod-api") && cRow.includes("已完成三项接力交付"));

    const vRow = collectText(
      reactHost.render(sessionRowMod.MobileSessionRow, {
        agent: vodTavern,
        online: true,
        palette: tokensMod.makePalette(false),
        showSpaceName: false,
        onPress: () => {},
      }),
    );
    assert.ok(vRow.includes("酒馆") && vRow.includes("vod-api") && vRow.includes("已完成"));
  });

  test("5. Opening a single done session in agent/[key].tsx marks ONLY itself seen without clearing same-space done siblings", () => {
    env.palette = tokensMod.makePalette(false);
    env.devices = { h1: makeDevice("h1", "Studio Mac", true) };
    const done1 = makeAgent("done-1", { status: "done", turn: 5, where: "曲库工坊 / 1", title: "完成项 1" });
    const done2 = makeAgent("done-2", { status: "done", turn: 3, where: "曲库工坊 / 2", title: "完成项 2" });
    const done3 = makeAgent("done-3", { status: "done", turn: 7, where: "曲库工坊 / 3", title: "完成项 3" });
    env.agentsByHost = { h1: [done1, done2, done3] };
    env.routeParams = { key: encodeURIComponent(done1.key) };
    env.relayCalls = [];

    reactHost.reset();
    reactHost.render(agentDetailMod.default, {});
    reactHost.flushEffects();

    const seenCalls = env.relayCalls.filter((c) => c.method === "agent.seen");
    assert.equal(seenCalls.length, 1, "must send agent.seen ONLY for the opened session, never clearing siblings");
    assert.deepEqual(seenCalls[0], {
      to: "h1",
      method: "agent.seen",
      params: { agent: done1.key, turn: 5 },
    });
  });

  test("6. Cross-device same-name project disambiguation splits per (deviceId, space), prevents cross-machine bleed, and exposes deviceName on rows", () => {
    const devices: Record<string, Device> = {
      "h-work": makeDevice("h-work", "公司Mac", true),
      "h-home": makeDevice("h-home", "家里Mac", true),
    };
    const workVod1 = makeAgent("w-vod-1", {
      deviceId: "h-work",
      status: "working",
      title: "公司转码服务",
      where: "VOD开发 / 转码",
      cwd: "/workspace/vod-work",
      preview: "公司机排查进度",
      updatedAt: 90_000,
    });
    const workVodDone = makeAgent("w-vod-2", {
      deviceId: "h-work",
      status: "idle",
      lastTurnDone: true,
      title: "公司发版回归",
      where: "VOD开发 / 发布",
      cwd: "/workspace/vod-work",
      preview: "公司机回归已通过",
      updatedAt: 85_000,
    });
    const homeVod1 = makeAgent("hm-vod-1", {
      deviceId: "h-home",
      status: "done",
      title: "家里切片脚本",
      where: "VOD开发 / 切片",
      cwd: "/workspace/vod-home",
      preview: "家里机切片已完成",
      updatedAt: 95_000,
    });
    const homeVod2 = makeAgent("hm-vod-2", {
      deviceId: "h-home",
      status: "idle",
      title: "家里本地验证",
      where: "VOD开发 / 调试",
      cwd: "/workspace/vod-home",
      preview: "家里机待命中",
      updatedAt: 80_000,
    });
    const uniqueProj = makeAgent("u-song-1", {
      deviceId: "h-work",
      status: "idle",
      title: "曲库构建",
      where: "曲库工坊 / 1",
      cwd: "/workspace/song-studio",
      preview: "单一设备项目",
      updatedAt: 70_000,
    });

    const all = [workVod1, workVodDone, homeVod1, homeVod2, uniqueProj];
    const isOnline = (a: Agent) => Boolean(devices[a.deviceId]?.online);
    const dir = locatorMod.buildMobileProjectDirectory(all, devices, isOnline);

    // VOD开发 splits into 2 independent device-scoped entries; unique 曲库工坊 remains single concise key
    assert.equal(dir.length, 3);
    const workEntry = dir.find((d) => d.key === `h-work${locatorMod.PROJECT_SCOPE_KEY_SEP}VOD开发`);
    const homeEntry = dir.find((d) => d.key === `h-home${locatorMod.PROJECT_SCOPE_KEY_SEP}VOD开发`);
    const songEntry = dir.find((d) => d.key === "曲库工坊");
    assert.ok(workEntry && workEntry.duplicateAcrossDevices && workEntry.deviceId === "h-work" && workEntry.deviceName === "公司Mac" && workEntry.count === 2);
    assert.ok(homeEntry && homeEntry.duplicateAcrossDevices && homeEntry.deviceId === "h-home" && homeEntry.deviceName === "家里Mac" && homeEntry.count === 2);
    assert.ok(songEntry && !songEntry.duplicateAcrossDevices && songEntry.deviceId === undefined && songEntry.count === 1);

    // Searching by host name isolates that host's duplicate project entry cleanly
    assert.deepEqual(locatorMod.filterMobileProjectDirectory(dir, "家里Mac").map((d) => d.key), [homeEntry.key]);

    // Classic UI: unlocked rows show both host names; selecting `公司Mac · VOD开发` shows ONLY 公司Mac sessions (0 家里Mac bleed)
    env.palette = tokensMod.makePalette(false);
    env.devices = devices;
    env.agentsByHost = { "h-work": [workVod1, workVodDone, uniqueProj], "h-home": [homeVod1, homeVod2] };
    env.grouping = "status";
    env.foldedGroups = [];
    env.hostFilter = null;
    env.activeSpaceScope = null;
    env.agentQuickFilter = null;
    env.hasSnapshot = true;

    reactHost.reset();
    let cTree = reactHost.render(classicAgentsMod.default, {});
    const unlockedClassicText = collectText(cTree);
    assert.ok(unlockedClassicText.includes("公司Mac") && unlockedClassicText.includes("家里Mac"), "unlocked multi-host rows must expose deviceName");

    (findNodes(cTree, (n) => n.props.testID === "mobile-agents-project-picker-btn")[0]!.props.onPress as () => void)();
    cTree = reactHost.render(classicAgentsMod.default, {});
    const pickWorkVod = findNodes(cTree, (n) => n.props.testID === "mobile-project-picker-item-h-work-VOD开发")[0];
    const pickHomeVod = findNodes(cTree, (n) => n.props.testID === "mobile-project-picker-item-h-home-VOD开发")[0];
    assert.ok(pickWorkVod && pickHomeVod, "picker must render distinct device-tagged rows for same-name cross-device projects");
    assert.ok(collectText([pickWorkVod]).includes("公司Mac"));
    assert.ok(collectText([pickHomeVod]).includes("家里Mac"));

    (pickWorkVod.props.onPress as () => void)();
    cTree = reactHost.render(classicAgentsMod.default, {});
    const workOnlyText = collectText(cTree);
    assert.ok(workOnlyText.includes("VOD开发 · 公司Mac"), "active project chip must show host disambiguation");
    assert.ok(workOnlyText.includes("公司转码服务") && workOnlyText.includes("公司发版回归"));
    assert.equal(workOnlyText.includes("家里切片脚本"), false, "must NEVER mix 家里Mac VOD开发 sessions into 公司Mac VOD开发");
    assert.equal(workOnlyText.includes("家里本地验证"), false);
    assert.equal(workOnlyText.includes("曲库构建"), false);

    // V3 Hub: picking `公司Mac · VOD开发` strictly filters to 公司Mac and exposes deviceName on rows
    env.activeSpaceScope = null;
    reactHost.reset();
    let vTree = reactHost.render(v3HubMod.ExperimentalSessionsHub, {});
    (findNodes(vTree, (n) => n.props.testID === "experimental-scope-trigger")[0]!.props.onPress as () => void)();
    vTree = reactHost.render(v3HubMod.ExperimentalSessionsHub, {});
    (findNodes(vTree, (n) => n.props.testID === "experimental-scope-project-picker")[0]!.props.onPress as () => void)();
    vTree = reactHost.render(v3HubMod.ExperimentalSessionsHub, {});
    (findNodes(vTree, (n) => n.props.testID === "mobile-project-picker-item-h-work-VOD开发")[0]!.props.onPress as () => void)();
    vTree = reactHost.render(v3HubMod.ExperimentalSessionsHub, {});
    const vWorkText = collectText(vTree);
    assert.ok(vWorkText.includes("VOD开发 · 公司Mac (2)"));
    assert.ok(vWorkText.includes("公司转码服务") && vWorkText.includes("公司发版回归"));
    assert.equal(vWorkText.includes("家里切片脚本"), false, "V3 hub must never mix other host's same-name project");
    assert.equal(vWorkText.includes("家里本地验证"), false);
  });

  test("7. Persisted activeSpaceScope & done filter survive remount, fall back gracefully when vanished, and reset on server switch / signOut", () => {
    const devices = {
      "h-work": makeDevice("h-work", "公司Mac", true),
      "h-home": makeDevice("h-home", "家里Mac", true),
    };
    const workWorking = makeAgent("p-w1", { deviceId: "h-work", status: "working", title: "公司运行中", where: "VOD开发 / 1", updatedAt: 90_000 });
    const workDone = makeAgent("p-w2", { deviceId: "h-work", status: "done", title: "公司已完成项", where: "VOD开发 / 2", updatedAt: 88_000 });
    const homeDone = makeAgent("p-h1", { deviceId: "h-home", status: "done", title: "家里已完成项", where: "VOD开发 / 1", updatedAt: 92_000 });

    env.palette = tokensMod.makePalette(false);
    env.devices = devices;
    env.agentsByHost = { "h-work": [workWorking, workDone], "h-home": [homeDone] };
    env.grouping = "status";
    env.foldedGroups = [];
    env.hostFilter = null;
    env.activeSpaceScope = null;
    env.agentQuickFilter = null;
    env.hasSnapshot = true;

    // Step 1: Select `公司Mac · VOD开发` + `[已完成]` in Classic -> persists into settings
    reactHost.reset();
    let tree = reactHost.render(classicAgentsMod.default, {});
    (findNodes(tree, (n) => n.props.testID === "mobile-agents-space-pill-h-work-VOD开发")[0]!.props.onPress as () => void)();
    tree = reactHost.render(classicAgentsMod.default, {});
    (findNodes(tree, (n) => n.props.testID === "mobile-agents-filter-done")[0]!.props.onPress as () => void)();
    assert.deepEqual(env.activeSpaceScope, { space: "VOD开发", deviceId: "h-work" });
    assert.equal(env.agentQuickFilter, "done");

    // Step 2: Simulate full refresh / remount -> Classic restores BOTH project scope & done filter immediately!
    reactHost.reset();
    tree = reactHost.render(classicAgentsMod.default, {});
    const restoredText = collectText(tree);
    assert.ok(restoredText.includes("VOD开发 · 公司Mac"));
    assert.ok(restoredText.includes("公司已完成项"));
    assert.equal(restoredText.includes("公司运行中"), false, "restored done filter must hide working session");
    assert.equal(restoredText.includes("家里已完成项"), false, "restored device-locked project must hide 家里Mac");

    // V3 remount also restores the persisted project scope
    reactHost.reset();
    const vRestored = collectText(reactHost.render(v3HubMod.ExperimentalSessionsHub, {}));
    assert.ok(vRestored.includes("VOD开发 · 公司Mac (2)"));
    assert.ok(vRestored.includes("公司已完成项"));
    assert.equal(vRestored.includes("家里已完成项"), false);

    // Step 3: Before live snapshot arrives (hasSnapshot=false, hosts empty), persisted project is NOT wiped prematurely
    env.activeSpaceScope = { space: "已下线项目", deviceId: null };
    env.agentQuickFilter = null;
    env.hasSnapshot = false;
    env.devices = {};
    env.agentsByHost = {};
    reactHost.reset();
    reactHost.render(classicAgentsMod.default, {});
    reactHost.flushEffects();
    assert.deepEqual(env.activeSpaceScope, { space: "已下线项目", deviceId: null }, "must not wipe persisted scope before snapshot loads");

    // Once live host snapshot loads and `已下线项目` is absent -> gracefully falls back to 全部 (never stranded empty)
    env.hasSnapshot = true;
    env.devices = devices;
    env.agentsByHost = { "h-work": [workWorking, workDone], "h-home": [homeDone] };
    reactHost.reset();
    const fallbackTree = reactHost.render(classicAgentsMod.default, {});
    reactHost.flushEffects();
    const fallbackText = collectText(fallbackTree);
    assert.ok(fallbackText.includes("公司运行中") && fallbackText.includes("家里已完成项"), "must fall back to 全部 immediately when saved project vanished");
    assert.equal(env.activeSpaceScope, null, "stale vanished scope must be cleared from settings");

    // Step 4: Real `useSettings` store isolates `activeSpaceScope` & `agentQuickFilter` per server and clears on switch / signOut
    const settings = realStoreMod.useSettings;
    settings.getState().set({
      server: "https://server-a.example.com",
      activeSpaceScope: { space: "VOD开发", deviceId: "h-work" },
      agentQuickFilter: "done",
    });
    assert.deepEqual(settings.getState().activeSpaceScope, { space: "VOD开发", deviceId: "h-work" });
    assert.equal(settings.getState().agentQuickFilter, "done");

    // Switching server automatically wipes both fields (zero cross-server leakage)
    settings.getState().set({ server: "https://server-b.example.com" });
    assert.equal(settings.getState().activeSpaceScope, null);
    assert.equal(settings.getState().agentQuickFilter, null);

    // Invalid values normalize safely; signOut clears both fields
    settings.getState().set({
      activeSpaceScope: { space: "曲库工坊", deviceId: "" },
      agentQuickFilter: "bogus" as unknown as "done",
    });
    assert.deepEqual(settings.getState().activeSpaceScope, { space: "曲库工坊", deviceId: null });
    assert.equal(settings.getState().agentQuickFilter, null);

    settings.getState().set({ agentQuickFilter: "done" });
    settings.getState().signOut();
    assert.equal(settings.getState().activeSpaceScope, null);
    assert.equal(settings.getState().agentQuickFilter, null);
  });

  test("8. V3 narrowed project view never renders an empty 「需要你」 header or leaks unrelated project blocked/extra items, while keeping global aggregation when unfiltered", () => {
    const devices: Record<string, Device> = {
      "h-work": makeDevice("h-work", "公司Mac", true),
      "h-home": makeDevice("h-home", "家里Mac", true),
    };
    const workBlockedOther = makeAgent("other-blk-1", {
      deviceId: "h-work",
      status: "blocked",
      title: "曲库待确认发布",
      where: "曲库工坊 / 1",
      preview: "等待确认发版",
      updatedAt: 99_000,
    });
    const homeVodDone = makeAgent("home-vod-done", {
      deviceId: "h-home",
      status: "done",
      title: "家里切片已完成",
      where: "VOD开发 / 切片",
      preview: "切片验证通过",
      updatedAt: 95_000,
    });
    const workVodWorking = makeAgent("work-vod-working", {
      deviceId: "h-work",
      status: "working",
      title: "公司转码中",
      where: "VOD开发 / 转码",
      preview: "转码进行中",
      updatedAt: 92_000,
    });

    env.palette = tokensMod.makePalette(false);
    env.devices = devices;
    env.agentsByHost = { "h-work": [workBlockedOther, workVodWorking], "h-home": [homeVodDone] };
    env.extraNeedsYou = [
      { id: "extra-global-1", source: "schedule", title: "全局日程提醒", summary: "不属 VOD开发", urgency: "now" },
      { id: "extra-other-proj", source: "agent_blocked", title: "曲库附加提醒", agentKey: workBlockedOther.key, urgency: "now" },
    ];
    env.grouping = "status";
    env.foldedGroups = [];
    env.hostFilter = null;
    env.activeSpaceScope = null;
    env.hasSnapshot = true;

    // 8a. Unfiltered (and single-host filtered without project scope): global cross-host `需要你 · 3` stays intact
    reactHost.reset();
    const globalText = collectText(reactHost.render(v3HubMod.ExperimentalSessionsHub, {}));
    assert.ok(globalText.includes("需要你 · 3"), "unfiltered V3 view must preserve global 需要你 aggregation");
    assert.ok(globalText.includes("曲库待确认发布") && globalText.includes("全局日程提醒"));

    env.hostFilter = "h-home";
    reactHost.reset();
    const hostOnlyText = collectText(reactHost.render(v3HubMod.ExperimentalSessionsHub, {}));
    assert.ok(hostOnlyText.includes("需要你 · 3"), "single-host filter without project scope preserves cross-host 需要你");

    // 8b. Narrowed to `VOD开发 · 家里Mac` (0 blocked items in this project): ZERO `需要你` header, ZERO leaked items!
    env.hostFilter = null;
    env.activeSpaceScope = { space: "VOD开发", deviceId: "h-home" };
    reactHost.reset();
    const narrowedText = collectText(reactHost.render(v3HubMod.ExperimentalSessionsHub, {}));
    assert.ok(narrowedText.includes("VOD开发 · 家里Mac (1)"));
    assert.ok(narrowedText.includes("家里切片已完成"));
    assert.equal(narrowedText.includes("需要你"), false, "project with 0 blocked sessions must NOT render an empty 需要你 header");
    assert.equal(narrowedText.includes("曲库待确认发布"), false, "must NOT leak other project's blocked session into VOD开发 · 家里Mac");
    assert.equal(narrowedText.includes("全局日程提醒"), false, "must NOT leak unrelated global extra into narrowed project view");
    assert.equal(narrowedText.includes("公司转码中"), false);

    // 8c. Narrowed to `曲库工坊` (which DOES have 1 blocked session + 1 linked extra): shows exact `需要你 · 2`
    env.activeSpaceScope = { space: "曲库工坊", deviceId: null };
    reactHost.reset();
    const blockedProjText = collectText(reactHost.render(v3HubMod.ExperimentalSessionsHub, {}));
    assert.ok(blockedProjText.includes("需要你 · 2"));
    assert.ok(blockedProjText.includes("曲库待确认发布") && blockedProjText.includes("曲库附加提醒"));
    assert.equal(blockedProjText.includes("全局日程提醒"), false);

    env.extraNeedsYou = [];
    env.activeSpaceScope = null;
  });
});
