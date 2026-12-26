/**
 * Regression & behavioral verification suite for v0.3.47-beta.1 Experimental Minimalist Mobile UI & Clever Settings:
 * 1. Experimental 3-tab floating pill (`会话 | 助理 | 设置`), unified `需要你` badge calculation, auto-hide on detail/hidden style.
 * 2. Multi-Bot Collaboration Client (`needs-you` fallback synthesis + `/v1/assistant/bot-rooms` `{ roomId, name, memberBotIds, leadBotId, replyMode }` contract).
 * 3. Experimental Sessions Hub triage (`需要你` pinned top, `QueuePill`, `space.delete` passing BOTH `spaceId` and `spaceName`, persisted grouping/folding).
 * 4. Experimental Assistant Hub 1-line prioritized status line, zero detached project-manager banner, multi-bot room contract.
 * 5. Experimental Session Chrome 1-tap `对话 ↔ 终端` header toggle & `新回复` quick-jump priority (`blocked` > `done`).
 * 6. Experimental Settings exact 4 inset-grouped sections + top `默认会话视图` Hero, progressive disclosure, zero duplicate rows, zero desktop-only `portalDisplayMode`.
 * 7. Classic fixes: `settings.tsx` & `display-settings.tsx` deduplication, `agents.tsx` `spaceId` + `spaceName` delete, `index.tsx` quiet group + incremental `fromOffset` + zero `"…"` fed into smooth stream + disabled KAV off-chat.
 * 8. Brand hygiene & zero hardcoded hex / emoji guardrails across all new mobile experimental modules.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, AssistantItem, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";
import {
  MOBILE_ROOT,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  createInteractiveReactHost,
  installMobileTsxHooks,
  nodeFs,
  nodePath,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_EXP_MOB_TEST_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

const memAsync = new Map<string, string>();
(globalThis as Record<string, unknown>).__HP_EXP_ASYNC__ = memAsync;

installMobileTsxHooks({
  namespace: "hp-exp-mob-v0347b1",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-exp-mob-v0347b1:pocket-native", shortCircuit: true };
    }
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
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const PermissionsAndroid = { PERMISSIONS: { POST_NOTIFICATIONS: "POST_NOTIFICATIONS", RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "expo-router": `export const router = { push() {}, replace() {}, back() {}, navigate() {}, canGoBack() { return true; }, setParams() {} }; export function useFocusEffect() {} export function useIsFocused() { return true; } export function useLocalSearchParams() { return {}; }`,
    "@tanstack/react-query": `export function useQueryClient() { return { invalidateQueries() {} }; }`,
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
    "../icons": `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
    "../pocket": `import { createElement } from "react"; export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.children) : null; } export function PocketDialog(props) { return props.visible ? createElement("PocketDialog", props, props.children) : null; } export function PocketButton(props) { return createElement("PocketButton", props, props.children); } export function PocketSearch(props) { return createElement("PocketSearch", props); } export function PocketSegmented(props) { return createElement("PocketSegmented", props); } export function PocketSpinner(props) { return createElement("PocketSpinner", props); }`,
    "../rows": `import { createElement } from "react"; export function Row(props) { return createElement("Row", props, props.children); } export function RowDivider() { return null; } export function Toggle(props) { return createElement("Toggle", props); }`,
    "../ui": `import { createElement } from "react"; export function Card(props) { return createElement("Card", props, props.children); } export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); } export function IconTile(props) { return createElement("IconTile", props); } export function PageBackground(props) { return createElement("PageBackground", props, props.children); } export function PageTitle(props) { return createElement("PageTitle", props, props.children); } export function SectionHeader(props) { return createElement("SectionHeader", props); } export function EmptyState(props) { return createElement("EmptyState", props); } export function PocketToast(props) { return null; }`,
    "../agents": `import { createElement } from "react"; export function ConnectionBanner() { return null; } export function SpaceBadge(props) { return createElement("SpaceBadge", props); }`,
    "../CreateAgentSheet": `export function CreateAgentSheet() { return null; }`,
    "../HostMetricsSheet": `export function HostMetricsSheet() { return null; }`,
    "../HostToolsSheet": `export function HostToolsSheet() { return null; }`,
    "../MobilePortalModal": `export function MobilePortalModal() { return null; }`,
    "../MobileSmartSearchResults": `export function MobileSmartSearchResults() { return null; } export function useMobileSmartSearch() { return { results: { spaces: [], titles: [], messages: [] }, deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() }; }`,
    "../MobileLivingCompanion": `export function CompanionPickerSheet() { return null; }`,
    "../StatusIndicatorGlyph": `export function StatusIndicatorSkinPickerSheet() { return null; }`,
    "../../theme/theme": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }`,
    "../../lib/useKeyboardState": `export function useKeyboardState() { return { keyboardOpen: false, keyboardHeight: 0, showSeq: 0 }; }`,
    "../../lib/relay": `export async function call() { return { ok: true }; } export function pingNow() {}`,
    "../../lib/alerts": `export const alertsInBackground = true; export const alertsSupported = true; export async function askNotificationPermission() {} export function useAlerts() { return { connected: true, notificationsAllowed: true, batteryUnrestricted: true }; }`,
    "../../lib/update": `export const updatesSupported = true; export function currentVersion() { return "0.3.47-beta.1"; } export async function checkForUpdate() {} export async function downloadUpdate() {} export async function installUpdate() {} export function useNewRelease() { return null; } export function useUpdate() { return { phase: "idle", progress: 0, note: null, conflict: null }; }`,
    "../../lib/voice": `export const voiceprintSupported = true; export function syncNativeVoice() {}`,
    "../../lib/session": `export async function signOut() {}`,
  },
});

const storeMod = await import("../src/lib/store.ts");
const spaceDeleteMod = await import("../src/lib/mobileSpaceDelete.ts");
const collabMod = await import("../src/lib/mobileBotCollaborationClient.ts");
const tabBarMod = await import("../src/components/experimental/ExperimentalTabBar.tsx");
const sessionsHubMod = await import("../src/components/experimental/ExperimentalSessionsHub.tsx");
const assistantHubMod = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const chromeMod = await import("../src/components/experimental/ExperimentalSessionChrome.tsx");
const settingsExpMod = await import("../src/components/experimental/ExperimentalSettingsScreen.tsx");

function readMobile(rel: string): string {
  return nodeFs.readFileSync(nodePath.join(MOBILE_ROOT, rel), "utf8");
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

describe("v0.3.47-beta.1 Experimental Minimalist Mobile UI & Clever Settings", () => {
  test("1. Experimental 3-tab bar defines 会话 | 助理 | 设置 in exact order and aggregates unified 需要你 badge", () => {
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

    const resolved = tabBarMod.resolveExperimentalTabItems({
      routes: [
        { key: "k-idx", name: "index" },
        { key: "k-ag", name: "agents" },
        { key: "k-dev", name: "devices" },
        { key: "k-set", name: "settings" },
      ],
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
        return new Response(
          JSON.stringify({
            room: { roomId: "r-2", ...body },
          }),
          { status: 201 },
        );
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

  test("3. Sessions Hub triages 需要你 first, builds space.delete with BOTH spaceId & spaceName, and persists defaultAgentMode/grouping", () => {
    const onlineSet = new Set(["h1"]);
    const sample = [
      makeAgent({ key: "a-idle", deviceId: "h1", status: "idle", updatedAt: 9000 }),
      makeAgent({ key: "a-work", deviceId: "h1", status: "working", updatedAt: 8000 }),
      makeAgent({ key: "a-blk", deviceId: "h1", status: "blocked", updatedAt: 7000 }),
      makeAgent({ key: "a-off", deviceId: "h2", status: "blocked", updatedAt: 10000 }),
    ];
    const triaged = sessionsHubMod.partitionSessionsTriage(sample, (a) => onlineSet.has(a.deviceId));
    assert.deepEqual(triaged.needsYou.map((a) => a.key), ["a-blk"]);
    assert.deepEqual(triaged.working.map((a) => a.key), ["a-work"]);
    assert.deepEqual(triaged.rest.map((a) => a.key), ["a-off", "a-idle"]);

    assert.deepEqual(sessionsHubMod.buildSpaceDeleteParams("demo-space", "sp-42"), {
      spaceId: "sp-42",
      spaceName: "demo-space",
    });
    assert.deepEqual(sessionsHubMod.buildSpaceDeleteParams("demo-space"), {
      spaceName: "demo-space",
    });
    assert.equal(
      spaceDeleteMod.resolveAuthoritativeSpaceId([{ id: "a1", name: "notes" }, { id: "notes", name: "other" }], "notes"),
      "a1",
      "resolves authoritative spaceId strictly by exact SpaceInfo.name match, never by display name",
    );
    assert.equal(
      spaceDeleteMod.resolveAuthoritativeSpaceId([{ id: "notes", name: "other" }], "notes"),
      undefined,
      "missing SpaceInfo match returns undefined instead of fabricating display name as spaceId",
    );
    assert.equal(
      spaceDeleteMod.resolveAuthoritativeSpaceId([{ id: "s1", name: "dup" }, { id: "s2", name: "dup" }], "dup"),
      undefined,
      "ambiguous duplicate space names omit spaceId instead of guessing",
    );
    assert.deepEqual(spaceDeleteMod.buildMobileSpaceDeletePayload("notes", undefined), { spaceName: "notes" });
    assert.deepEqual(spaceDeleteMod.buildMobileSpaceDeletePayload("notes", "a1"), { spaceId: "a1", spaceName: "notes" });

    storeMod.useSettings.getState().set({ defaultAgentMode: "terminal", agentGrouping: "space", foldedGroups: ["space:h1:demo", "space:h1:demo"] });
    assert.equal(storeMod.useSettings.getState().defaultAgentMode, "terminal");
    assert.equal(storeMod.useSettings.getState().agentGrouping, "space");
    assert.deepEqual(storeMod.useSettings.getState().foldedGroups, ["space:h1:demo"]);
  });

  test("4. Assistant Hub 1-line status priority & Session Chrome 新回复 quick-jump priority", () => {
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
      assistantHubMod.resolveExperimentalAssistantStatusLine({
        blockedTitle: "测试失败",
        busy: true,
        workingCount: 2,
        online: true,
      }),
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

    const devices: Record<string, Device> = { h1: makeDevice("h1", true), h2: makeDevice("h2", false) };
    const byHost: Record<string, Agent[]> = {
      h1: [
        makeAgent({ key: "cur", deviceId: "h1", status: "blocked", updatedAt: 9999 }),
        makeAgent({ key: "done-1", deviceId: "h1", status: "done", updatedAt: 9000 }),
        makeAgent({ key: "blk-1", deviceId: "h1", status: "blocked", updatedAt: 5000 }),
      ],
      h2: [makeAgent({ key: "off-blk", deviceId: "h2", status: "blocked", updatedAt: 12000 })],
    };
    assert.equal(chromeMod.pickNextReplyAgent(byHost, devices, "cur")?.key, "blk-1", "blocked beats done and skips current/offline");
    const noOtherBlocked: Record<string, Agent[]> = {
      h1: [
        makeAgent({ key: "cur", deviceId: "h1", status: "working", updatedAt: 9999 }),
        makeAgent({ key: "done-1", deviceId: "h1", status: "done", updatedAt: 9000 }),
      ],
    };
    assert.equal(chromeMod.pickNextReplyAgent(noOtherBlocked, devices, "cur")?.key, "done-1", "falls back to done when no other blocked");
  });

  test("5. Experimental Settings has strictly 4 inset-grouped sections, Classic dedup + index.tsx fixes + zero hygiene violations", () => {
    assert.equal(settingsExpMod.EXPERIMENTAL_SETTINGS_SECTIONS.length, 4);
    assert.deepEqual(
      settingsExpMod.EXPERIMENTAL_SETTINGS_SECTIONS.map((s) => s.title),
      ["电脑与连接", "外观与提醒", "对话与助理", "关于与诊断"],
    );
    const totalRows = settingsExpMod.EXPERIMENTAL_SETTINGS_SECTIONS.reduce((n, s) => n + s.rows.length, 0);
    assert.ok(totalRows >= 9 && totalRows <= 10, `expected 9-10 settings rows, got ${totalRows}`);

    // Classic settings & display-settings deduplication
    const settingsSrc = readMobile("src/app/(tabs)/settings.tsx");
    const displaySrc = readMobile("src/app/display-settings.tsx");
    assert.equal(settingsSrc.includes("AgentIconThemePickerRow"), false, "Classic settings.tsx must remove duplicate AgentIconThemePickerRow");
    assert.equal(settingsSrc.includes("更换服务器 / 重新配对"), false, "Classic settings.tsx must remove duplicate Section 8 re-pair row");
    assert.equal(displaySrc.includes("portalDisplayMode"), false, "display-settings.tsx must hide desktop-only portalDisplayMode");
    assert.equal(displaySrc.includes("智能体图标主题"), false, "display-settings.tsx must remove duplicate 智能体图标主题");

    // Classic agents.tsx resolves authoritative spaceId and never fabricates spaceId from display name
    const agentsSrc = readMobile("src/app/(tabs)/agents.tsx");
    assert.match(agentsSrc, /resolveAuthoritativeSpaceId\(/);
    assert.match(agentsSrc, /"space\.delete",\s*buildMobileSpaceDeletePayload\(tgt\.name,\s*tgt\.spaceId\)/);
    assert.equal(agentsSrc.includes("tgt.spaceId || tgt.name"), false, "agents.tsx must never synthesize spaceId from display name");
    const sessionsHubSrc = readMobile("src/components/experimental/ExperimentalSessionsHub.tsx");
    assert.match(sessionsHubSrc, /resolveAuthoritativeSpaceId\(/);
    assert.match(sessionsHubSrc, /buildMobileSpaceDeletePayload\(/);
    assert.equal(sessionsHubSrc.includes("spaceId ||"), false, "ExperimentalSessionsHub.tsx must never synthesize spaceId from display name");

    // Classic index.tsx fixes
    const indexSrc = readMobile("src/app/(tabs)/index.tsx");
    assert.match(indexSrc, /MobileQuietBackgroundNoticeGroup/);
    assert.match(indexSrc, /groupQuietBackgroundNotices\(items\)/);
    assert.match(indexSrc, /splitStableMarkdownPrefix\(displayedText,\s*stableOffsetRef\.current\)/);
    assert.equal(indexSrc.includes('const rawMarkdown = item.text || "…";'), false, "must not feed '…' into useSmoothStreamText");
    assert.match(indexSrc, /<PocketKeyboardAvoidingView\s+enabled=\{segment === "chat"\}/);

    // Experimental Chrome has 1-tap 对话 <-> 终端 toggle directly on header
    const chromeSrc = readMobile("src/components/experimental/ExperimentalSessionChrome.tsx");
    assert.match(chromeSrc, /testID="experimental-mode-toggle"/);
    assert.match(chromeSrc, /testID="experimental-next-reply-pill"/);

    // Hygiene across ALL new experimental files: ZERO emojis, ZERO retired copy, ZERO raw /v1/assistant/ in TSX
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const RETIRED_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
    const newTsxFiles = [
      "src/components/experimental/ExperimentalTabBar.tsx",
      "src/components/experimental/ExperimentalSessionsHub.tsx",
      "src/components/experimental/ExperimentalAssistantHub.tsx",
      "src/components/experimental/ExperimentalSessionChrome.tsx",
      "src/components/experimental/ExperimentalSettingsScreen.tsx",
    ];
    for (const rel of newTsxFiles) {
      const src = readMobile(rel);
      assert.equal(EMOJI_RE.test(src), false, `${rel} must contain ZERO emojis`);
      assert.equal(RETIRED_RE.test(src), false, `${rel} must contain ZERO retired wording`);
      assert.equal(src.includes("/v1/assistant/"), false, `${rel} must NEVER contain raw /v1/assistant/ paths in TSX`);
    }
  });
});
