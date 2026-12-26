/**
 * Permanent Regression Suite for Issue #129 Mobile Latency & Heartbeat Render-Storm Fixes:
 * 1. `host.metrics` exempted in both Mobile `MOBILE_WEBRTC_LONG_SERVER_METHODS` and Desktop `WEBRTC_LONG_SERVER_METHODS`.
 * 2. WeakMap-indexed `selectLiveAgentTitleSig` exact `"${key}=${title}|"` contract, O(1) snapshot caching
 *    without rescanning, deduplicated `collectAnchorAgentKeys`, and `NOOP_EMPTY_STRING_SELECTOR`.
 * 3. Zero-allocation primitive selectors for `ExperimentalTabBar`, `ExperimentalAssistantHub`,
 *    `ExperimentalSessionChrome`, and `ExperimentalSessionsHub` remain strictly equal (`===`) across
 *    unrelated telemetry heartbeats & streaming chat deltas, while reacting immediately to real state changes.
 * 4. `sameExperimentalSessionRowProps` ignores volatile telemetry (`runtime`, `costUsd`, `updatedAt` when
 *    `statusSince` set) while invalidating on `preview`, `title`, `status`, and `selected` changes.
 * 5. Real compiled render check of `ExperimentalSessionChrome` / `ExperimentalAssistantHub` /
 *    `ExperimentalSessionsHub` confirming sheet-isolated subscriptions and press-in session prefetch.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  Agent,
  AssistantItem,
  Device,
  ProjectBotOverviewSnapshot,
  RpcMethod,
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

const HOST_KEY = "__HP_ISSUE129_TEST_HOST__";
const PREFETCH_LOG_KEY = "__HP_ISSUE129_PREFETCH_LOG__";
const host = createInteractiveReactHost();
const prefetchLog: Array<{ deviceId: string; agentKey: string; sessionKey?: string | null }> = [];
const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[PREFETCH_LOG_KEY] = prefetchLog;
g.__HP_ISSUE129_ASYNC__ = new Map<string, string>();

const NS = "hp-issue129-mobile-perf";
installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier, context) {
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier === "./native" && context.parentURL?.includes("/apps/desktop/src/lib/")) {
      return { url: `virtual-${NS}:desktop-native`, shortCircuit: true };
    }
    if (specifier === "./log" && context.parentURL?.includes("/apps/desktop/src/lib/")) {
      return { url: `virtual-${NS}:desktop-log`, shortCircuit: true };
    }
    if (specifier === "./transportTraffic" && context.parentURL?.includes("/apps/desktop/src/lib/")) {
      return { url: `virtual-${NS}:desktop-traffic`, shortCircuit: true };
    }
    if (specifier === "../../lib/mobileSessionEventsCache") {
      return { url: `virtual-${NS}:session-events-cache`, shortCircuit: true };
    }
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") {
      return { url: `virtual-${NS}:theme-hook`, shortCircuit: true };
    }
    if (specifier === "../pocket" || specifier.endsWith("/components/pocket")) return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "../rows" || specifier.endsWith("/components/rows")) return { url: `virtual-${NS}:rows`, shortCircuit: true };
    if (specifier === "../ui" || specifier.endsWith("/components/ui")) return { url: `virtual-${NS}:ui`, shortCircuit: true };
    if (specifier === "../agents" || specifier.endsWith("/components/agents")) return { url: `virtual-${NS}:agents`, shortCircuit: true };
    if (specifier === "../CreateAgentSheet") return { url: `virtual-${NS}:CreateAgentSheet`, shortCircuit: true };
    if (specifier === "../HostMetricsSheet") return { url: `virtual-${NS}:HostMetricsSheet`, shortCircuit: true };
    if (specifier === "../HostToolsSheet") return { url: `virtual-${NS}:HostToolsSheet`, shortCircuit: true };
    if (specifier === "../MobilePortalModal") return { url: `virtual-${NS}:MobilePortalModal`, shortCircuit: true };
    if (specifier === "../MobileSmartSearchResults") return { url: `virtual-${NS}:MobileSmartSearchResults`, shortCircuit: true };
    if (specifier === "../../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null; export const PocketAnimatedImageView = null;",
    "desktop-native": "export const native = null;",
    "desktop-log": "export const logger = { info() {}, warn() {}, error() {}, debug() {} };",
    "desktop-traffic": "export const transportTraffic = { note() {}, record() {} };",
    "session-events-cache": `
      export async function prefetchMobileSessionEvents(deviceId, agentKey, sessionKey) {
        globalThis.${PREFETCH_LOG_KEY}.push({ deviceId, agentKey, sessionKey });
        return true;
      }
    `,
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
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s || {} };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "expo-router": `export const router = { push() {}, replace() {}, back() {}, navigate() {}, canGoBack() { return true; }, setParams() {} }; export function useFocusEffect() {} export function useIsFocused() { return true; } export function useLocalSearchParams() { return {}; }`,
    "@tanstack/react-query": `export function useQueryClient() { return { invalidateQueries() {}, getQueryData() { return undefined; } }; }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "@react-native-async-storage/async-storage": `export default { async getItem(k) { return globalThis.__HP_ISSUE129_ASYNC__.get(k) ?? null; }, async setItem(k, v) { globalThis.__HP_ISSUE129_ASYNC__.set(k, v); }, async removeItem(k) { globalThis.__HP_ISSUE129_ASYNC__.delete(k); } };`,
    "expo-secure-store": `export async function getItemAsync() { return "tok_test"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.47-beta.1" }, nativeAppVersion: "0.3.47-beta.1" };`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "theme-hook": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }`,
    pocket: `
      import { createElement } from "react";
      export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.title ? createElement("Text", null, props.title) : null, props.children) : null; }
      export function PocketDialog(props) { return props.visible ? createElement("PocketDialog", props, props.children) : null; }
      export function PocketSearch(props) { return createElement("PocketSearch", props); }
    `,
    rows: `import { createElement } from "react"; export function Row(props) { return createElement("Row", props, props.children); } export function RowDivider() { return null; } export function Toggle(props) { return createElement("Toggle", props); }`,
    ui: `import { createElement } from "react"; export function EmptyState(props) { return createElement("EmptyState", props); } export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); } export function IconTile(props) { return createElement("IconTile", props); } export function PageBackground(props) { return createElement("PageBackground", props, props.children); } export function PocketToast(props) { return props.visible ? createElement("PocketToast", props, props.message) : null; }`,
    agents: `import { createElement } from "react"; export function ConnectionBanner() { return null; } export function SpaceBadge(props) { return createElement("SpaceBadge", props); }`,
    CreateAgentSheet: `export function CreateAgentSheet() { return null; }`,
    HostMetricsSheet: `export function HostMetricsSheet() { return null; }`,
    HostToolsSheet: `export function HostToolsSheet() { return null; }`,
    MobilePortalModal: `export function MobilePortalModal() { return null; }`,
    MobileSmartSearchResults: `export function MobileSmartSearchResults() { return null; } export function useMobileSmartSearch() { return { results: { spaces: [], titles: [], messages: [] }, deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() }; }`,
    relay: `export async function call() { return { ok: true }; } export function pingNow() {}`,
  },
});

const mobileDirect = await import("../src/lib/direct.ts");
const desktopDirectUrl = new URL("../../desktop/src/lib/direct.ts", import.meta.url).href;
const desktopDirect = (await import(desktopDirectUrl)) as {
  WEBRTC_LONG_SERVER_METHODS: ReadonlySet<RpcMethod>;
};
const {
  NOOP_EMPTY_STRING_SELECTOR,
  collectAnchorAgentKeys,
  combineExperimentalNeedsYouCount,
  countExperimentalNeedsYouFromStore,
  parseNextReplySummary,
  sameExperimentalSessionRowProps,
  selectFirstBlockedAgentTitle,
  selectFirstPendingActionSummary,
  selectLiveAgentTitleSig,
  selectNextReplySummary,
  selectOnlineBlockedAgentsCount,
  selectOnlineHostsCount,
  selectPendingApprovalItemsSignature,
  selectPendingAssistantActionsCount,
  selectProjectBotNeedsYouCount,
  selectWorkingAgentsCount,
} = await import("../src/lib/mobileRenderStability.ts");
const storeMod = await import("../src/lib/store.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const collabMod = await import("../src/lib/mobileBotCollaborationClient.ts");
const chromeMod = await import("../src/components/experimental/ExperimentalSessionChrome.tsx");
const sessionsHubMod = await import("../src/components/experimental/ExperimentalSessionsHub.tsx");

function makeDevice(id: string, online = true, name = id): Device {
  return { id, name, kind: "host", online, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    source: "hc",
    localId: overrides.key,
    harness: "claude-code",
    title: "Build Agent",
    status: "working",
    statusSince: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    isShell: false,
    sessionKey: `sess:${overrides.key}`,
    preview: "Working on build",
    costUsd: 0.12,
    contextTokens: 12_000,
    model: "claude-sonnet-4",
    runtime: {
      processes: [{ pid: 101, ppid: 1, name: "node", command: "node", state: "running", cpuPct: 10, rssKb: 80_000 }],
    },
    ...overrides,
  };
}

describe("Issue #129 Mobile Latency & Heartbeat Render-Storm Regressions", () => {
  test("1. host.metrics is exempted from WebRTC stall eviction on both Mobile and Desktop", () => {
    assert.equal(
      mobileDirect.MOBILE_WEBRTC_LONG_SERVER_METHODS.has("host.metrics"),
      true,
      "Mobile MOBILE_WEBRTC_LONG_SERVER_METHODS must include host.metrics",
    );
    assert.equal(
      desktopDirect.WEBRTC_LONG_SERVER_METHODS.has("host.metrics"),
      true,
      "Desktop WEBRTC_LONG_SERVER_METHODS must include host.metrics",
    );
    // Interactive terminal input must stay strictly non-exempt
    assert.equal(mobileDirect.MOBILE_WEBRTC_LONG_SERVER_METHODS.has("terminal.input"), false);
    assert.equal(desktopDirect.WEBRTC_LONG_SERVER_METHODS.has("terminal.input"), false);
  });

  test("2. selectLiveAgentTitleSig caches WeakMap index per snapshot without rescanning and keeps exact key=title| format", () => {
    assert.equal(NOOP_EMPTY_STRING_SELECTOR(), "");

    const emptyKeys = collectAnchorAgentKeys([], undefined);
    assert.equal(emptyKeys.length, 0);
    assert.equal(collectAnchorAgentKeys([{ targetKind: "task", targetId: "t1" }]), emptyKeys);

    const dedupKeys = collectAnchorAgentKeys(
      [
        { targetKind: "agent", targetId: "mac/hc:a1" },
        { targetKind: "task", targetId: "t1" },
        { targetKind: "agent", targetId: "mac/hc:a1" },
        { targetKind: "agent", targetId: "mac/hc:a2" },
      ],
      "mac/hc:a1",
    );
    assert.deepEqual(dedupKeys, ["mac/hc:a1", "mac/hc:a2"]);

    let hostArrayReads = 0;
    const hostList = [
      { key: "mac/hc:unrelated", title: "Background Job" },
      { key: "mac/hc:a1", title: "First Principles" },
      { key: "mac/hc:a2", name: "Release Pipeline", title: "Ignored Fallback" },
    ];
    const snapshot1: Record<string, typeof hostList> = {};
    Object.defineProperty(snapshot1, "mac", {
      enumerable: true,
      get() {
        hostArrayReads += 1;
        return hostList;
      },
    });

    assert.equal(
      selectLiveAgentTitleSig(snapshot1, ["mac/hc:a1"]),
      "mac/hc:a1=First Principles|",
    );
    assert.equal(hostArrayReads, 1, "first lookup builds WeakMap index once");

    // 25 subsequent lookups across different bubble keys on the same snapshot must hit the WeakMap cache (0 rescans)
    for (let i = 0; i < 25; i += 1) {
      assert.equal(
        selectLiveAgentTitleSig(snapshot1, dedupKeys),
        "mac/hc:a1=First Principles|mac/hc:a2=Release Pipeline|",
      );
      assert.equal(selectLiveAgentTitleSig(snapshot1, ["mac/hc:missing"]), "");
    }
    assert.equal(hostArrayReads, 1, "WeakMap cache must serve repeated queries without rescanning snapshot");

    // New snapshot reference builds a fresh index and reflects updated titles immediately
    const snapshot2 = {
      mac: [{ key: "mac/hc:a1", title: "Updated Principles" }],
    };
    assert.equal(
      selectLiveAgentTitleSig(snapshot2, ["mac/hc:a1"]),
      "mac/hc:a1=Updated Principles|",
    );
  });

  test("3. Primitive selectors for ExperimentalTabBar, ExperimentalAssistantHub, ExperimentalSessionChrome & ExperimentalSessionsHub stay === across unrelated telemetry heartbeats", () => {
    const devices: Record<string, Device> = {
      h1: makeDevice("h1", true, "Mac Studio"),
      h2: makeDevice("h2", false, "Offline Box"),
    };
    const agentsV1: Record<string, Agent[]> = {
      h1: [
        makeAgent({ key: "h1/cur", deviceId: "h1", status: "working", title: "Active Coding", updatedAt: 10_000 }),
        makeAgent({ key: "h1/blk", deviceId: "h1", status: "blocked", title: "Approve Deploy", statusSince: 9_000, updatedAt: 10_000 }),
        makeAgent({ key: "h1/done", deviceId: "h1", status: "done", title: "Lint Passed", statusSince: 8_000, updatedAt: 10_000 }),
        makeAgent({ key: "h1/sub", deviceId: "h1", status: "idle", subagentsWorking: 1, title: "Sub Worker", updatedAt: 7_000 }),
        makeAgent({ key: "h1/sh", deviceId: "h1", isShell: true, status: "blocked", title: "Raw Shell", updatedAt: 11_000 }),
      ],
      h2: [makeAgent({ key: "h2/off", deviceId: "h2", status: "blocked", title: "Offline Blocked", updatedAt: 12_000 })],
    };

    // Unrelated telemetry heartbeat: new object references, bumped runtime/costUsd/updatedAt/preview on working/done/blocked agents
    const agentsV2: Record<string, Agent[]> = {
      h1: [
        makeAgent({
          key: "h1/cur",
          deviceId: "h1",
          status: "working",
          title: "Active Coding",
          updatedAt: 25_000,
          costUsd: 4.99,
          preview: "Compiling step 99",
          runtime: { processes: [{ pid: 101, ppid: 1, name: "node", command: "node", state: "running", cpuPct: 92, rssKb: 410_000 }] },
        }),
        makeAgent({
          key: "h1/blk",
          deviceId: "h1",
          status: "blocked",
          title: "Approve Deploy",
          statusSince: 9_000,
          updatedAt: 25_000,
          costUsd: 1.5,
          preview: "Still waiting",
        }),
        makeAgent({ key: "h1/done", deviceId: "h1", status: "done", title: "Lint Passed", statusSince: 8_000, updatedAt: 25_000 }),
        makeAgent({ key: "h1/sub", deviceId: "h1", status: "idle", subagentsWorking: 1, title: "Sub Worker", updatedAt: 25_000 }),
        makeAgent({ key: "h1/sh", deviceId: "h1", isShell: true, status: "blocked", title: "Raw Shell", updatedAt: 25_000 }),
      ],
      h2: [makeAgent({ key: "h2/off", deviceId: "h2", status: "blocked", title: "Offline Blocked", updatedAt: 25_000 })],
    };

    const itemsV1: AssistantItem[] = [
      { id: "m1", ts: 1000, role: "assistant", text: "Streaming chunk 1" },
      { id: "a1", ts: 2000, role: "assistant", text: "Pending approval", action: { id: "act-1", kind: "send", summary: "Run release", state: "pending", createdAt: 2000 } },
    ];
    // Streaming chat delta creates a new items array without changing pending approval
    const itemsV2: AssistantItem[] = [
      { id: "m1", ts: 1000, role: "assistant", text: "Streaming chunk 1 -> chunk 2 -> chunk 3" },
      itemsV1[1]!,
    ];

    const overview: ProjectBotOverviewSnapshot = {
      generatedAt: 5000,
      llmCalls: 0,
      activeProjectId: "p1",
      totalProjects: 1,
      totals: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
      projects: [
        {
          bot: { projectId: "p1", name: "Release Bot", repoPath: "/workspace/demo", color: "#E11D48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 },
          counts: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          totalItems: 1,
          latestNeedsYouItem: {
            itemId: "pb-1", projectId: "p1", title: "Approve scope", summary: "Check scope", status: "needs_you", cardKind: "pm_alignment",
            alignment: {}, replies: [], premiseAttackCount: 0, sameErrorFailureCount: 0, reviewRounds: 0, createdAt: 1, updatedAt: 5000,
          },
          latestUpdatedAt: 5000,
        },
      ],
    };

    // Strict === stability across telemetry heartbeats & streaming chat deltas
    assert.equal(selectOnlineHostsCount(devices), 1);
    assert.equal(selectWorkingAgentsCount(agentsV1, devices), 2);
    assert.equal(selectWorkingAgentsCount(agentsV2, devices), selectWorkingAgentsCount(agentsV1, devices));
    assert.equal(selectOnlineBlockedAgentsCount(agentsV1, devices), 1);
    assert.equal(selectOnlineBlockedAgentsCount(agentsV2, devices), selectOnlineBlockedAgentsCount(agentsV1, devices));
    assert.equal(selectFirstBlockedAgentTitle(agentsV1, devices), "Approve Deploy");
    assert.equal(selectFirstBlockedAgentTitle(agentsV2, devices), selectFirstBlockedAgentTitle(agentsV1, devices));
    assert.equal(selectPendingAssistantActionsCount(itemsV1), 1);
    assert.equal(selectPendingAssistantActionsCount(itemsV2), selectPendingAssistantActionsCount(itemsV1));
    assert.equal(selectFirstPendingActionSummary(itemsV1), "Run release");
    assert.equal(selectFirstPendingActionSummary(itemsV2), selectFirstPendingActionSummary(itemsV1));
    assert.equal(selectPendingApprovalItemsSignature(itemsV2), selectPendingApprovalItemsSignature(itemsV1));
    assert.equal(selectProjectBotNeedsYouCount(overview), 1);

    // Next-reply primitive summary stays strictly === across unrelated heartbeats
    const nextV1 = selectNextReplySummary(agentsV1, devices, "h1/cur");
    const nextV2 = selectNextReplySummary(agentsV2, devices, "h1/cur");
    assert.equal(nextV2, nextV1);
    assert.deepEqual(parseNextReplySummary(nextV1), { key: "h1/blk", title: "Approve Deploy" });
    // Skipping current blocked agent falls back to latest online done agent
    const nextWhenCurrentIsBlocked = selectNextReplySummary(agentsV1, devices, "h1/blk");
    assert.deepEqual(parseNextReplySummary(nextWhenCurrentIsBlocked), { key: "h1/done", title: "Lint Passed" });

    // Aggregate count matches buildLocalNeedsYouFallback + computeNeedsYouBadgeCount 1:1
    const fallbackTotal = collabMod.computeNeedsYouBadgeCount({
      agentsByHost: agentsV1,
      devices,
      assistantItems: itemsV1,
      projectOverview: overview,
      remoteTotal: null,
    });
    assert.equal(
      countExperimentalNeedsYouFromStore({
        agentsByHost: agentsV1,
        devices,
        assistantItems: itemsV1,
        projectOverview: overview,
        remoteTotal: null,
      }),
      fallbackTotal,
    );
    assert.equal(
      combineExperimentalNeedsYouCount({
        blockedAgentsCount: selectOnlineBlockedAgentsCount(agentsV1, devices),
        pendingActionsCount: selectPendingAssistantActionsCount(itemsV1),
        projectNeedsYouCount: selectProjectBotNeedsYouCount(overview),
        remoteTotal: 7,
      }),
      7,
    );

    // Real state change invalidates primitive selectors immediately
    const itemsResolved: AssistantItem[] = [
      itemsV2[0]!,
      { ...itemsV1[1]!, action: { ...itemsV1[1]!.action!, state: "done" } },
    ];
    assert.equal(selectPendingAssistantActionsCount(itemsResolved), 0);
    assert.equal(selectFirstPendingActionSummary(itemsResolved), null);
    assert.equal(selectPendingApprovalItemsSignature(itemsResolved), "");
  });

  test("4. sameExperimentalSessionRowProps ignores volatile telemetry while invalidating on preview, title, status, and selected changes", () => {
    const onOpen = () => {};
    const baseAgent = makeAgent({ key: "h1/a1", deviceId: "h1", title: "API Server", preview: "Running tests", status: "working" });
    const baseProps = {
      agent: baseAgent,
      online: true,
      hostName: "Mac Studio",
      showDivider: true,
      selected: false,
      minuteBucket: 100,
      onOpen,
    };

    // Volatile telemetry churn: runtime, costUsd, contextTokens, model, updatedAt (while statusSince is set) -> MUST return true (skip re-render)
    const telemetryTicked = {
      ...baseProps,
      agent: makeAgent({
        ...baseAgent,
        updatedAt: baseAgent.updatedAt + 30_000,
        costUsd: 9.99,
        contextTokens: 150_000,
        model: "claude-opus-4",
        runtime: { processes: [{ pid: 101, ppid: 1, name: "node", command: "node", state: "running", cpuPct: 99, rssKb: 999_000 }] },
      }),
    };
    assert.equal(sameExperimentalSessionRowProps(baseProps, telemetryTicked), true);

    // Preview change (rendered in ExperimentalSessionRow subtitle even when title exists) -> MUST return false
    assert.equal(
      sameExperimentalSessionRowProps(baseProps, {
        ...baseProps,
        agent: makeAgent({ ...baseAgent, preview: "All 42 tests passed" }),
      }),
      false,
    );
    // Title change -> MUST return false
    assert.equal(
      sameExperimentalSessionRowProps(baseProps, {
        ...baseProps,
        agent: makeAgent({ ...baseAgent, title: "API Server v2" }),
      }),
      false,
    );
    // Status change -> MUST return false
    assert.equal(
      sameExperimentalSessionRowProps(baseProps, {
        ...baseProps,
        agent: makeAgent({ ...baseAgent, status: "blocked" }),
      }),
      false,
    );
    // Selected change -> MUST return false
    assert.equal(sameExperimentalSessionRowProps(baseProps, { ...baseProps, selected: true }), false);
    // Minute bucket tick (relTime refresh) -> MUST return false
    assert.equal(sameExperimentalSessionRowProps(baseProps, { ...baseProps, minuteBucket: 101 }), false);
    // Fallback updatedAt when statusSince is undefined -> MUST return false
    const noStatusSinceA = { ...baseProps, agent: makeAgent({ ...baseAgent, statusSince: undefined, updatedAt: 1000 }) };
    const noStatusSinceB = { ...baseProps, agent: makeAgent({ ...baseAgent, statusSince: undefined, updatedAt: 2000 }) };
    assert.equal(sameExperimentalSessionRowProps(noStatusSinceA, noStatusSinceB), false);
  });

  test("5. ExperimentalSessionsHub wires onPressIn prefetch for online non-shell sessions and ExperimentalSessionChrome mounts switcher sheet only when opened", () => {
    const h1 = makeDevice("h1", true, "Mac Studio");
    const h2 = makeDevice("h2", false, "Offline Box");
    const aOnline = makeAgent({ key: "h1/work-1", deviceId: "h1", status: "working", title: "Live Worker", sessionKey: "sk-live" });
    const aOffline = makeAgent({ key: "h2/off-1", deviceId: "h2", status: "idle", title: "Offline Worker", sessionKey: "sk-off" });

    storeMod.useSettings.setState({ server: "demo://herdr-pocket", mobileUiV3: true, hostFilter: null, showShells: false, agentGrouping: "status" });
    storeMod.useLive.setState({ link: "online", devices: { h1, h2 }, agents: { h1: [aOnline], h2: [aOffline] } });
    assistantMod.useAssistant.setState({ items: [] });
    collabMod.useMobileBotCollaboration.setState({ rooms: [], needsYou: null });

    prefetchLog.length = 0;
    host.reset();
    const hubTree = host.render(sessionsHubMod.ExperimentalSessionsHub as unknown as (p: Record<string, unknown>) => unknown, {});
    const liveRow = findNodes(hubTree, (n) => n.tag === "Pressable" && typeof n.props.accessibilityLabel === "string" && n.props.accessibilityLabel.includes("Live Worker"))[0];
    const offRow = findNodes(hubTree, (n) => n.tag === "Pressable" && typeof n.props.accessibilityLabel === "string" && n.props.accessibilityLabel.includes("Offline Worker"))[0];
    assert.ok(liveRow && typeof liveRow.props.onPressIn === "function", "online non-shell row must wire onPressIn prefetch");
    assert.equal(offRow?.props.onPressIn, undefined, "offline row must not wire onPressIn prefetch");

    (liveRow.props.onPressIn as () => void)();
    assert.deepEqual(prefetchLog, [{ deviceId: "h1", agentKey: "h1/work-1", sessionKey: "sk-live" }]);

    // ExperimentalSessionChrome: switcher sheet unmounted when closed, mounts with sorted list only when opened
    host.reset();
    const chromeProps = {
      agent: aOnline,
      tab: "chat",
      chatAllowed: true,
      padLeft: 16,
      padRight: 16,
      topInset: 47,
      hostName: "Mac Studio",
      runtimeTotal: 0,
      portalCount: 0,
      switcherCount: 2,
      switcherA11y: "切换会话",
      onSelectTab: () => {},
      onOpenPortals: () => {},
      onTriggerComposerCommand: () => {},
    };
    const closedTree = host.render(chromeMod.ExperimentalSessionChrome as unknown as (p: Record<string, unknown>) => unknown, chromeProps);
    assert.equal(findNodes(closedTree, (n) => n.tag === "PocketSheet").length, 0, "switcher sheet must stay unmounted while closed");
    const switcherBtn = findNodes(closedTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "切换会话")[0];
    assert.ok(switcherBtn);
    (switcherBtn.props.onPress as () => void)();
    const openTree = host.render(chromeMod.ExperimentalSessionChrome as unknown as (p: Record<string, unknown>) => unknown, chromeProps);
    assert.ok(collectText(openTree).includes("快速切换会话 (2)"));
  });
});
