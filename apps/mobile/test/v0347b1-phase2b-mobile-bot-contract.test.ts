/**
 * Phase 2B contract & regression suite for Mobile Multi-Bot Alignment & Authoritative Space Delete:
 * 1. Canonical 5-source `NeedsYouSource` + full field preservation (`id`, `createdAt`, `botId`, `actionLabel`, etc.) & legacy alias mapping.
 * 2. Mobile `roleKind` & `templateId` exact parity with `@herdr-pocket/protocol`.
 * 3. `BotRoomRecord` (`sequence`, `stoppedThroughSequence`) & `BotRoomMessage` (`messageId`, `role`, `botId`, `sequence`, `runId`, `mentions`) + sender resolution.
 * 4. Strict POST `/v1/assistant/bot-rooms/:roomId/messages` body guard, `GET /:roomId/messages` hydration, metadata-never-wipes-messages, tombstone anti-resurrection, and busy/sequence targeted refresh.
 * 5. Authoritative `space.delete` payload in `ExperimentalSessionsHub`: real `spaceId` -> `{ spaceId, spaceName }`, missing/ambiguous `spaceId` -> ONLY `{ spaceName }`.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  BotRoomMessage as ProtocolBotRoomMessage,
  BotRoomRecord as ProtocolBotRoomRecord,
  NeedsYouOverview,
  NeedsYouSource,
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

const HOST_KEY = "__HP_PHASE2B_MOB_BOT_HOST__";
const RELAY_CALLS_KEY = "__HP_PHASE2B_MOB_BOT_RELAY_CALLS__";
const QUERY_DATA_KEY = "__HP_PHASE2B_MOB_BOT_QUERY_DATA__";
const host = createInteractiveReactHost();
const relayCalls: Array<{ to: string; method: string; params: Record<string, unknown> }> = [];
const queryDataMap = new Map<string, unknown>();
const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[RELAY_CALLS_KEY] = relayCalls;
g[QUERY_DATA_KEY] = queryDataMap;
g.__HP_PHASE2B_ASYNC__ = new Map<string, string>();

installMobileTsxHooks({
  namespace: "hp-phase2b-mob-bot",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) return { url: "virtual-hp-phase2b-mob-bot:pocket-native", shortCircuit: true };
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
      export const View = makeHost("View"); export const ScrollView = makeHost("ScrollView"); export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl"); export const TextInput = makeHost("TextInput"); export const Text = makeHost("Text");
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
    "@tanstack/react-query": `export function useQueryClient() { return { invalidateQueries() {}, getQueryData(key) { return globalThis.${QUERY_DATA_KEY}.get(JSON.stringify(key)); } }; }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "@react-native-async-storage/async-storage": `export default { async getItem(k) { return globalThis.__HP_PHASE2B_ASYNC__.get(k) ?? null; }, async setItem(k, v) { globalThis.__HP_PHASE2B_ASYNC__.set(k, v); }, async removeItem(k) { globalThis.__HP_PHASE2B_ASYNC__.delete(k); } };`,
    "expo-secure-store": `export async function getItemAsync() { return "tok_test"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.47-beta.1" }, nativeAppVersion: "0.3.47-beta.1" };`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "../pocket": `
      import { createElement } from "react";
      export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.children) : null; }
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
      export function PocketSearch(props) { return createElement("PocketSearch", props); }
    `,
    "../rows": `import { createElement } from "react"; export function Row(props) { return createElement("Row", props, props.children); } export function RowDivider() { return null; } export function Toggle(props) { return createElement("Toggle", props); }`,
    "../ui": `import { createElement } from "react"; export function EmptyState(props) { return createElement("EmptyState", props); } export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); } export function IconTile(props) { return createElement("IconTile", props); } export function PageBackground(props) { return createElement("PageBackground", props, props.children); } export function PocketToast(props) { return props.visible ? createElement("PocketToast", props, props.message) : null; }`,
    "../agents": `import { createElement } from "react"; export function ConnectionBanner() { return null; } export function SpaceBadge(props) { return createElement("SpaceBadge", props); }`,
    "../CreateAgentSheet": `export function CreateAgentSheet() { return null; }`,
    "../HostMetricsSheet": `export function HostMetricsSheet() { return null; }`,
    "../HostToolsSheet": `export function HostToolsSheet() { return null; }`,
    "../MobilePortalModal": `export function MobilePortalModal() { return null; }`,
    "../MobileSmartSearchResults": `export function MobileSmartSearchResults() { return null; } export function useMobileSmartSearch() { return { results: { spaces: [], titles: [], messages: [] }, deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() }; }`,
    "../../theme/theme": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(false); }`,
    "../../lib/relay": `export async function call(to, method, params) { globalThis.${RELAY_CALLS_KEY}.push({ to, method, params }); return { ok: true }; } export function pingNow() {}`,
  },
});

const {
  ASSISTANT_NEEDS_YOU_PATH,
  BOT_HANDOFFS_API_PREFIX,
  BOT_PRESET_TEMPLATES,
  BOT_ROLE_KINDS,
  BOT_ROOMS_API_PREFIX,
} = await import("@herdr-pocket/protocol");
const storeMod = await import("../src/lib/store.ts");
const botStoreMod = await import("../src/lib/mobileProjectBotClient.ts");
const collab = await import("../src/lib/mobileBotCollaborationClient.ts");
const spaceDeleteMod = await import("../src/lib/mobileSpaceDelete.ts");
const sessionsHubMod = await import("../src/components/experimental/ExperimentalSessionsHub.tsx");
const assistantHubMod = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const { makePalette } = await import("../src/theme/tokens.ts");

const FORBIDDEN_POST_KEYS = ["role", "botId", "fromBotId", "runId", "incidentKey", "sequence"] as const;

describe("Phase 2B Mobile Multi-Bot Protocol Contract Alignment", () => {
  test("1. Needs-You 5-source normalization preserves id/createdAt/botId/actionLabel and roleKind/templateId match protocol", () => {
    assert.equal(collab.NEEDS_YOU_API_PATH, ASSISTANT_NEEDS_YOU_PATH);
    assert.equal(collab.BOT_ROOMS_API_PATH, BOT_ROOMS_API_PREFIX);
    assert.equal(collab.BOT_HANDOFFS_API_PATH, BOT_HANDOFFS_API_PREFIX);
    assert.deepEqual([...collab.BOT_ROLE_KINDS], [...BOT_ROLE_KINDS]);
    assert.deepEqual(collab.BOT_PRESET_TEMPLATES.map((t) => t.id), BOT_PRESET_TEMPLATES.map((t) => t.id));

    for (const rk of BOT_ROLE_KINDS) assert.equal(collab.normalizeMobileBotRoleKind(rk), rk);
    assert.equal(collab.normalizeMobileBotRoleKind("pm"), "project");
    assert.equal(collab.normalizeMobileBotRoleKind("researcher"), "specialist");
    assert.equal(collab.normalizeMobileBotRoleKind("invalid_role"), undefined);

    for (const tpl of BOT_PRESET_TEMPLATES) assert.equal(collab.normalizeMobileBotTemplateId(tpl.id), tpl.id);
    assert.equal(collab.normalizeMobileBotTemplateId("unknown_tpl"), undefined);

    const overview: NeedsYouOverview = {
      generatedAt: 1_700_000_200_000,
      nowCount: 3,
      todayCount: 2,
      items: [
        { id: "agent:h1/1", urgency: "now", source: "agent_blocked", title: "阻塞终端", summary: "等待输入", createdAt: 1_700_000_010_000, deviceId: "h1", spaceId: "sp-1", spaceName: "主仓库", agentKey: "h1/1", actionLabel: "打开会话" },
        { id: "approval:act-7", urgency: "now", source: "approval", title: "待批准", summary: "执行操作", createdAt: 1_700_000_020_000, itemId: "msg-7", actionLabel: "查看审批" },
        { id: "decision:it-3", urgency: "now", source: "bot_decision", title: "确认发布边界", summary: "请决定", createdAt: 1_700_000_030_000, botId: "bot-pm", itemId: "it-3", spaceId: "sp-1", spaceName: "主仓库", actionLabel: "去决定" },
        { id: "handoff:run-8", urgency: "today", source: "handoff", title: "转交遇阻", summary: "超时未答复", createdAt: 1_700_000_040_000, botId: "bot-rev", itemId: "it-3", actionLabel: "查看转交" },
        { id: "schedule:job-4", urgency: "today", source: "schedule", title: "定时巡检", summary: "一切正常", createdAt: 1_700_000_050_000, itemId: "msg-9", actionLabel: "查看结果" },
      ],
    };
    const snap = collab.normalizeNeedsYouSnapshot(overview);
    assert.ok(snap);
    assert.deepEqual(snap.items.map((x) => x.source), ["agent_blocked", "approval", "bot_decision", "handoff", "schedule"] satisfies NeedsYouSource[]);
    assert.equal(snap.items[0]!.createdAt, 1_700_000_010_000);
    assert.equal(snap.items[1]!.actionId, "act-7");
    assert.equal(snap.items[2]!.botId, "bot-pm");
    assert.equal(snap.items[2]!.projectId, "bot-pm");
    assert.equal(snap.items[2]!.actionLabel, "去决定");

    // Legacy aliases map cleanly to canonical 5-source union
    const leg1 = collab.normalizeNeedsYouItem({ id: "l1", kind: "blocked_agent", title: "旧阻塞", agentKey: "h1/2", ts: 500 });
    const leg2 = collab.normalizeNeedsYouItem({ id: "l2", source: "project_bot", title: "旧请示", projectId: "bot-pm", updatedAt: 600 });
    const leg3 = collab.normalizeNeedsYouItem({ id: "l3", source: "assistant", title: "旧审批", ts: 700 });
    assert.equal(leg1?.source, "agent_blocked");
    assert.equal(leg1?.createdAt, 500);
    assert.equal(leg2?.source, "bot_decision");
    assert.equal(leg2?.botId, "bot-pm");
    assert.equal(leg3?.source, "approval");
    assert.deepEqual(collab.NEEDS_YOU_SOURCE_LABELS, {
      agent_blocked: "等待输入",
      approval: "待审批",
      bot_decision: "助理请示",
      handoff: "协作交接",
      schedule: "定时提醒",
    });
  });

  test("2. Strict POST body, GET /:roomId/messages hydration, metadata-never-wipes-messages, tombstone anti-resurrection, busy sync & stop", async () => {
    storeMod.useSettings.setState({ server: "https://pocket.example.com" });
    collab.useMobileBotCollaboration.getState().reset();
    botStoreMod.useMobileProjectBots.setState({
      overview: {
        generatedAt: 1, llmCalls: 0, activeProjectId: "bot-pm", totalProjects: 2,
        totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
        projects: [
          { bot: { projectId: "bot-pm", name: "项目推进", repoPath: "/workspace/demo", color: "#E11D48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 }, counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 0, latestUpdatedAt: 1 },
          { bot: { projectId: "bot-rev", name: "代码审查", repoPath: "/workspace/demo", color: "#2563EB", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 }, counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 0, latestUpdatedAt: 1 },
        ],
      },
    });

    const rooms = new Map<string, ProtocolBotRoomRecord>();
    const msgsMap = new Map<string, ProtocolBotRoomMessage[]>();
    const postedBodies: Array<Record<string, unknown>> = [];
    const getMessagesHits: string[] = [];
    const raceGates = {
      releaseGet: () => {},
      releasePost: () => {},
      markGet: () => {},
      markPost: () => {},
    };

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const p = url.pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (p === BOT_ROOMS_API_PREFIX && method === "GET") {
        return new Response(JSON.stringify({ rooms: [...rooms.values()] }), { status: 200 });
      }
      if (p === BOT_ROOMS_API_PREFIX && method === "POST") {
        const id = body.name === "竞态室" ? "r-race" : "r-live";
        const room: ProtocolBotRoomRecord = {
          roomId: id, name: String(body.name), memberBotIds: body.memberBotIds as string[],
          leadBotId: String(body.leadBotId), replyMode: body.replyMode as ProtocolBotRoomRecord["replyMode"],
          sequence: 0, stoppedThroughSequence: 0, createdAt: 100, updatedAt: 100,
        };
        rooms.set(id, room);
        msgsMap.set(id, []);
        return new Response(JSON.stringify({ room }), { status: 201 });
      }
      const msgMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/messages$/);
      if (msgMatch && method === "GET") {
        const id = decodeURIComponent(msgMatch[1]!);
        getMessagesHits.push(`${id}${url.search}`);
        if (id === "r-race") {
          raceGates.markGet();
          await new Promise<void>((r) => { raceGates.releaseGet = r; });
          return new Response(JSON.stringify({
            room: { roomId: id, name: "竞态室", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead", sequence: 1, stoppedThroughSequence: 0, createdAt: 100, updatedAt: 120 },
            messages: [{ messageId: "late-1", roomId: id, sequence: 1, role: "bot", botId: "bot-pm", text: "迟到消息", createdAt: 120 }],
          }), { status: 200 });
        }
        const allMsgs = msgsMap.get(id) ?? [];
        const afterSeq = url.searchParams.has("afterSequence") ? Number(url.searchParams.get("afterSequence")) : null;
        const beforeSeq = url.searchParams.has("beforeSequence") ? Number(url.searchParams.get("beforeSequence")) : null;
        const filtered = afterSeq !== null ? allMsgs.filter((m) => m.sequence > afterSeq) : beforeSeq !== null ? allMsgs.filter((m) => m.sequence < beforeSeq) : allMsgs;
        return new Response(JSON.stringify({
          rooms: [...rooms.values()], room: rooms.get(id), messages: filtered,
          hasMore: beforeSeq !== null ? false : Boolean(allMsgs.length && allMsgs[0]!.sequence > 1),
          ...(beforeSeq === null && allMsgs.length && allMsgs[0]!.sequence > 1 ? { nextBeforeSequence: allMsgs[0]!.sequence } : {}),
          ...(allMsgs.length ? { nextAfterSequence: allMsgs[allMsgs.length - 1]!.sequence } : {}),
        }), { status: 200 });
      }
      if (msgMatch && method === "POST") {
        const id = decodeURIComponent(msgMatch[1]!);
        postedBodies.push(body);
        if (FORBIDDEN_POST_KEYS.some((k) => k in body)) {
          return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
        }
        if (id === "r-race") {
          raceGates.markPost();
          await new Promise<void>((r) => { raceGates.releasePost = r; });
          return new Response(JSON.stringify({
            room: { roomId: id, name: "竞态室", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead", sequence: 2, stoppedThroughSequence: 0, createdAt: 100, updatedAt: 130 },
            message: { messageId: "late-u2", roomId: id, sequence: 2, role: "user", text: String(body.text), createdAt: 130 },
            handoffs: [],
            deduplicated: false,
          }), { status: 201 });
        }
        const room = rooms.get(id)!;
        const seq = room.sequence + 1;
        room.sequence = seq;
        room.updatedAt = 200 + seq;
        const userMessage: ProtocolBotRoomMessage = { messageId: `mu-${seq}`, roomId: id, sequence: seq, role: "user", text: String(body.text), createdAt: 200 + seq };
        msgsMap.get(id)!.push(userMessage);
        setTimeout(() => {
          const r = rooms.get(id);
          if (!r || r.stoppedThroughSequence >= seq) return;
          const bSeq = r.sequence + 1;
          r.sequence = bSeq;
          r.updatedAt = 300 + bSeq;
          msgsMap.get(id)!.push({ messageId: `mb-${bSeq}`, roomId: id, sequence: bSeq, role: "bot", botId: "bot-rev", runId: `run-${bSeq}`, text: "移动端异步审查完成", createdAt: 300 + bSeq });
        }, 35);
        return new Response(JSON.stringify({
          message: userMessage,
          handoffs: [{ runId: `run-${seq}`, status: "running", fromBotId: "@viewer", toBotId: "bot-rev", kind: "question", text: userMessage.text, roomId: id, sequence: seq, depth: 1, createdAt: 200, updatedAt: 200 }],
          room,
          deduplicated: false,
        }), { status: 201 });
      }
      const stopMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/stop$/);
      if (stopMatch && method === "POST") {
        const id = decodeURIComponent(stopMatch[1]!);
        const room = rooms.get(id)!;
        room.stoppedThroughSequence = room.sequence;
        room.updatedAt = 900;
        return new Response(JSON.stringify({ room }), { status: 200 });
      }
      const delMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)$/);
      if (delMatch && method === "DELETE") {
        const id = decodeURIComponent(delMatch[1]!);
        rooms.delete(id);
        msgsMap.delete(id);
        return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    }) as typeof fetch;

    const opts = { server: "https://pocket.example.com", token: "tok", fetchImpl: mockFetch };
    await collab.createMobileBotRoom({ name: "联调室", memberBotIds: ["bot-pm", "bot-rev"], leadBotId: "bot-pm", replyMode: "lead" }, opts);

    // (a) Opening room calls GET /:roomId/messages
    msgsMap.get("r-live")!.push({ messageId: "hist-1", roomId: "r-live", sequence: 1, role: "bot", botId: "bot-pm", text: "历史消息", createdAt: 110 });
    rooms.get("r-live")!.sequence = 1;
    const hist = await collab.loadMobileBotRoomMessages("r-live", opts);
    assert.ok(getMessagesHits.includes("r-live"));
    assert.equal(hist.length, 1);
    assert.equal(collab.resolveMobileBotRoomSenderName(hist[0]!), "项目推进");
    assert.equal(collab.resolveMobileBotRoomSenderName({ role: "user" }), "你");
    assert.equal(collab.resolveMobileBotRoomSenderName({ role: "system" }), "系统");
    assert.equal(collab.resolveMobileBotRoomSenderName({ role: "bot", botId: "unknown" }), "协作助理");

    // (b) Metadata-only GET /bot-rooms preserves messagesByRoom
    await collab.loadMobileBotRooms(opts);
    assert.equal(collab.useMobileBotCollaboration.getState().messagesByRoom["r-live"]?.length, 1);

    // (e) Strict POST body & optimistic replacement + history preserved
    const afterPost = await collab.sendMobileBotRoomMessage("r-live", "请评审变更", { ...opts, requestId: "req-m-1" });
    assert.deepEqual(postedBodies[0], { text: "请评审变更", requestId: "req-m-1" });
    for (const k of FORBIDDEN_POST_KEYS) assert.equal(k in postedBodies[0]!, false);
    assert.deepEqual(afterPost.map((m) => m.messageId), ["hist-1", "mu-2"]);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms[0]?.busy, true);

    // (d) Sequence/busy-driven targeted refresh uses ?afterSequence=<maxSeq>, pulls async bot reply, and stops cleanly
    const stopSync = collab.startMobileBotRoomMessageSync("r-live", { ...opts, intervalMs: 25, maxCycles: 12 });
    await new Promise((r) => setTimeout(r, 140));
    stopSync();
    assert.ok(getMessagesHits.some((h) => h.startsWith("r-live?afterSequence=")), "busy poll must pass ?afterSequence=");
    const afterSyncMsgs = collab.useMobileBotCollaboration.getState().messagesByRoom["r-live"] ?? [];
    assert.deepEqual(afterSyncMsgs.map((m) => m.messageId), ["hist-1", "mu-2", "mb-3"]);
    assert.equal(collab.resolveMobileBotRoomSenderName(afterSyncMsgs[2]!), "代码审查");
    assert.equal(collab.useMobileBotCollaboration.getState().rooms[0]?.busy, false);

    // Optional ?beforeSequence pagination merges older history without losing newer messages
    msgsMap.get("r-live")!.unshift({ messageId: "hist-0", roomId: "r-live", sequence: 0, role: "system", text: "历史开场", createdAt: 90 });
    await collab.loadMobileBotRoomMessages("r-live", { ...opts, beforeSequence: 1 });
    assert.ok(getMessagesHits.includes("r-live?beforeSequence=1"));
    assert.equal(collab.useMobileBotCollaboration.getState().messagesByRoom["r-live"]?.some((m) => m.messageId === "hist-0"), true);

    // stopMobileBotRoom updates stoppedThroughSequence without wiping messages
    const stoppedRoom = await collab.stopMobileBotRoom("r-live", opts);
    assert.equal(stoppedRoom?.stoppedThroughSequence, 3);
    assert.equal(collab.isMobileBotRoomStopped(stoppedRoom), true);
    assert.equal(collab.useMobileBotCollaboration.getState().messagesByRoom["r-live"]?.length, 4);

    // (c) Deleted-room tombstone & generation guard prevents late GET/POST resurrection
    await collab.createMobileBotRoom({ name: "竞态室", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead" }, opts);
    const getStarted = new Promise<void>((r) => { raceGates.markGet = r; });
    const postStarted = new Promise<void>((r) => { raceGates.markPost = r; });
    const lateGet = collab.loadMobileBotRoomMessages("r-race", opts);
    const latePost = collab.sendMobileBotRoomMessage("r-race", "迟到消息", opts);
    await Promise.all([getStarted, postStarted]);
    await collab.deleteMobileBotRoom("r-race", opts);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.some((r) => r.roomId === "r-race"), false);
    assert.equal(collab.useMobileBotCollaboration.getState().messagesByRoom["r-race"], undefined);
    raceGates.releaseGet();
    raceGates.releasePost();
    await Promise.all([lateGet, latePost]);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.some((r) => r.roomId === "r-race"), false, "late GET/POST must NEVER resurrect deleted room");
    assert.equal(collab.useMobileBotCollaboration.getState().messagesByRoom["r-race"], undefined, "late GET/POST must NEVER resurrect deleted messages");
  });

  test("3. Authoritative space.delete payload: ExperimentalSessionsHub sends spaceId ONLY when backed by real SpaceInfo.id, never synthesized from display name", async () => {
    const spaces = [
      { id: "a1", name: "notes" },
      { id: "notes", name: "other" },
    ];
    const resolvedId = spaceDeleteMod.resolveAuthoritativeSpaceId(spaces, "notes");
    assert.equal(resolvedId, "a1", "must match real space id by name, never confuse with another space whose id equals name");
    assert.deepEqual(sessionsHubMod.buildSpaceDeleteParams("notes", resolvedId), { spaceId: "a1", spaceName: "notes" });
    assert.deepEqual(sessionsHubMod.buildExperimentalSpaceDeletePayload("notes", resolvedId), { spaceId: "a1", spaceName: "notes" });

    // Missing authoritative spaceId -> MUST send ONLY { spaceName }, NEVER synthesize spaceId from display name!
    assert.equal(spaceDeleteMod.resolveAuthoritativeSpaceId(spaces, "unlisted-space"), undefined);
    assert.deepEqual(sessionsHubMod.buildSpaceDeleteParams("notes"), { spaceName: "notes" });
    assert.deepEqual(sessionsHubMod.buildSpaceDeleteParams("notes", ""), { spaceName: "notes" });
    assert.deepEqual(sessionsHubMod.buildSpaceDeleteParams("notes", null), { spaceName: "notes" });
    assert.equal("spaceId" in sessionsHubMod.buildSpaceDeleteParams("notes"), false);

    // Ambiguous duplicate display names -> omit spaceId cleanly
    const dupSpaces = [{ id: "id-1", name: "dup" }, { id: "id-2", name: "dup" }];
    assert.equal(spaceDeleteMod.resolveAuthoritativeSpaceId(dupSpaces, "dup"), undefined);

    // Real compiled render + interactive delete flow in ExperimentalSessionsHub
    storeMod.useSettings.setState({
      server: "demo://herdr-pocket",
      agentGrouping: "space",
      foldedGroups: [],
      hostFilter: null,
      showShells: false,
    });
    storeMod.useLive.setState({
      link: "online",
      devices: { h1: { id: "h1", name: "Dev Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
      agents: {
        h1: [
          {
            key: "h1/ag-notes",
            deviceId: "h1",
            source: "herdr",
            localId: "ag-notes",
            harness: "claude",
            status: "idle",
            isShell: false,
            where: "notes / 1",
            title: "笔记助手",
            updatedAt: 1_000,
          },
        ],
      },
    });

    // Case A: cached spaces.list has NO matching SpaceInfo.name === "notes" (only an unrelated space whose id === "notes")
    host.reset();
    relayCalls.length = 0;
    queryDataMap.clear();
    queryDataMap.set(JSON.stringify(["spaces.list", "h1"]), { spaces: [{ id: "notes", name: "other" }] });

    const treeA = host.render(sessionsHubMod.ExperimentalSessionsHub as unknown as (p: Record<string, unknown>) => unknown, {});
    const textA = collectText(treeA);
    assert.equal(textA.includes("/v1/assistant/"), false, "rendered ExperimentalSessionsHub must never expose raw /v1/assistant/ paths");
    const delBtnA = findNodes(treeA, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "关闭空间 notes")[0];
    assert.ok(delBtnA, "expected space delete button for space 'notes'");
    (delBtnA.props.onPress as () => void)();

    const dialogTreeA = host.render(sessionsHubMod.ExperimentalSessionsHub as unknown as (p: Record<string, unknown>) => unknown, {});
    const confirmBtnA = findNodes(dialogTreeA, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "关闭空间")[0];
    assert.ok(confirmBtnA, "expected PocketDialog confirm button '关闭空间'");
    (confirmBtnA.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(relayCalls.length, 1);
    assert.deepEqual(relayCalls[0], { to: "h1", method: "space.delete", params: { spaceName: "notes", expectedTerminals: ["h1/ag-notes"] } });
    assert.equal("spaceId" in relayCalls[0]!.params, false, "must NEVER synthesize spaceId from display name when missing from spaces.list");

    // Case B: cached spaces.list has authoritative SpaceInfo { id: "a1", name: "notes" }
    host.reset();
    relayCalls.length = 0;
    queryDataMap.set(JSON.stringify(["spaces.list", "h1"]), { spaces });

    const treeB = host.render(sessionsHubMod.ExperimentalSessionsHub as unknown as (p: Record<string, unknown>) => unknown, {});
    const delBtnB = findNodes(treeB, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "关闭空间 notes")[0];
    assert.ok(delBtnB);
    (delBtnB.props.onPress as () => void)();

    const dialogTreeB = host.render(sessionsHubMod.ExperimentalSessionsHub as unknown as (p: Record<string, unknown>) => unknown, {});
    const confirmBtnB = findNodes(dialogTreeB, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "关闭空间")[0];
    assert.ok(confirmBtnB);
    (confirmBtnB.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(relayCalls.length, 1);
    assert.deepEqual(relayCalls[0], { to: "h1", method: "space.delete", params: { spaceId: "a1", spaceName: "notes", expectedTerminals: ["h1/ag-notes"] } });
  });

  test("4. Mobile room 503 resilience (DELETE/POST/stop), monotonic out-of-order guards, and ExperimentalAssistantHub versioned draft restoration", async () => {
    collab.useMobileBotCollaboration.getState().reset();
    const rooms = new Map<string, ProtocolBotRoomRecord & { busy?: boolean }>();
    const msgsMap = new Map<string, ProtocolBotRoomMessage[]>();
    let failMethod: "DELETE" | "POST_MSG" | "POST_STOP" | null = null;
    let failStatus = 503;
    const gates = {
      holdGet: null as (() => void) | null,
      onGetHeld: null as (() => void) | null,
      holdList: null as (() => void) | null,
      onListHeld: null as (() => void) | null,
      holdStop: null as (() => void) | null,
      onStopHeld: null as (() => void) | null,
      holdPost: null as (() => void) | null,
      onPostHeld: null as (() => void) | null,
      releaseFailPost: null as (() => void) | null,
      onFailPostEntered: null as (() => void) | null,
    };
    let getPollCount = 0;
    let postMsgCount = 0;

    const mockFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const p = url.pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : {};

      if (p === BOT_ROOMS_API_PREFIX && method === "GET") {
        const snap = [...rooms.values()].map((r) => ({ ...r }));
        if (gates.onListHeld) {
          const mark = gates.onListHeld;
          gates.onListHeld = null;
          mark();
          await new Promise<void>((r) => { gates.holdList = r; });
        }
        return new Response(JSON.stringify({ rooms: snap }), { status: 200 });
      }
      if (p === BOT_ROOMS_API_PREFIX && method === "POST") {
        const roomId = `mr-${rooms.size + 1}`;
        const rec: ProtocolBotRoomRecord & { busy?: boolean } = {
          roomId, name: String(body.name || "移动室"), memberBotIds: body.memberBotIds ?? ["bot-pm"],
          leadBotId: body.leadBotId ?? "bot-pm", replyMode: body.replyMode ?? "lead",
          sequence: 0, stoppedThroughSequence: 0, busy: false, createdAt: 100, updatedAt: 100,
        };
        rooms.set(roomId, rec);
        msgsMap.set(roomId, []);
        return new Response(JSON.stringify({ room: { ...rec } }), { status: 201 });
      }
      const msgMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/messages$/);
      if (msgMatch && method === "GET") {
        const id = decodeURIComponent(msgMatch[1]!);
        getPollCount += 1;
        const roomSnap = rooms.get(id) ? { ...rooms.get(id)! } : undefined;
        const msgSnap = [...(msgsMap.get(id) ?? [])];
        if (gates.onGetHeld) {
          const mark = gates.onGetHeld;
          gates.onGetHeld = null;
          mark();
          await new Promise<void>((r) => { gates.holdGet = r; });
        }
        if (!roomSnap) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        return new Response(JSON.stringify({ room: roomSnap, messages: msgSnap, hasMore: false }), { status: 200 });
      }
      if (msgMatch && method === "POST") {
        postMsgCount += 1;
        const id = decodeURIComponent(msgMatch[1]!);
        if (failMethod === "POST_MSG") return new Response(JSON.stringify({ error: { message: "网关临时不可用" } }), { status: failStatus });
        const room = rooms.get(id)!;
        const seq = room.sequence + 1;
        room.sequence = seq;
        room.busy = true;
        room.updatedAt = 200 + seq;
        const userMessage: ProtocolBotRoomMessage = { messageId: `mu-${seq}`, roomId: id, sequence: seq, role: "user", text: String(body.text), createdAt: 200 + seq };
        msgsMap.get(id)!.push(userMessage);
        const roomSnap = { ...room };
        if (gates.onPostHeld) {
          const mark = gates.onPostHeld;
          gates.onPostHeld = null;
          mark();
          await new Promise<void>((r) => { gates.holdPost = r; });
        }
        return new Response(JSON.stringify({
          room: roomSnap,
          message: userMessage,
          handoffs: [{ runId: `run-${seq}`, status: "running", fromBotId: "@viewer", toBotId: "bot-pm", kind: "question", text: userMessage.text, roomId: id, sequence: seq, depth: 1, createdAt: 200, updatedAt: 200 }],
          deduplicated: false,
        }), { status: 201 });
      }
      const stopMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/stop$/);
      if (stopMatch && method === "POST") {
        const id = decodeURIComponent(stopMatch[1]!);
        if (failMethod === "POST_STOP") return new Response(JSON.stringify({ error: { message: "停止失败 503" } }), { status: failStatus });
        const room = rooms.get(id)!;
        room.stoppedThroughSequence = room.sequence;
        room.busy = false;
        room.updatedAt += 10;
        const snap = { ...room };
        if (gates.onStopHeld) {
          const mark = gates.onStopHeld;
          gates.onStopHeld = null;
          mark();
          await new Promise<void>((r) => { gates.holdStop = r; });
        }
        return new Response(JSON.stringify({ room: snap }), { status: 200 });
      }
      const delMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)$/);
      if (delMatch && method === "DELETE") {
        const id = decodeURIComponent(delMatch[1]!);
        if (failMethod === "DELETE") return new Response(JSON.stringify({ error: { message: "删除网关失败" } }), { status: failStatus });
        if (!rooms.has(id)) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        rooms.delete(id);
        msgsMap.delete(id);
        return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    }) as typeof fetch;

    const opts = { server: "https://pocket.example.com", token: "tok", fetchImpl: mockFetch };
    const created = await collab.createMobileBotRoom({ name: "移动守护室", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead" }, opts);
    const id = created.roomId;
    rooms.get(id)!.sequence = 1;
    msgsMap.get(id)!.push({ messageId: "orig-1", roomId: id, sequence: 1, role: "user", text: "原有内容", createdAt: 101 });
    await collab.loadMobileBotRoomMessages(id, opts);

    // (1) POST 503 rolls back ONLY the failed optimistic bubble, leaving relay/mobile 1/1 & sendingRoomId=null
    failMethod = "POST_MSG";
    await assert.rejects(() => collab.sendMobileBotRoomMessage(id, "发送应失败", opts));
    failMethod = null;
    await collab.loadMobileBotRoomMessages(id, opts);
    assert.equal(collab.useMobileBotCollaboration.getState().messagesByRoom[id]?.length, 1, "failed POST 503 must roll back optimistic bubble");
    assert.equal(collab.useMobileBotCollaboration.getState().sendingRoomId, null);

    // (2) DELETE 503/403 keeps room & messages intact without writing tombstone
    failMethod = "DELETE";
    failStatus = 503;
    await assert.rejects(() => collab.deleteMobileBotRoom(id, opts));
    failStatus = 403;
    await assert.rejects(() => collab.deleteMobileBotRoom(id, opts));
    failMethod = null;
    failStatus = 503;
    await collab.loadMobileBotRooms(opts);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.some((r) => r.roomId === id), true, "failed DELETE 503/403 must keep room intact");
    assert.equal(collab.useMobileBotCollaboration.getState().messagesByRoom[id]?.length, 1);

    // (3) Out-of-order GETs: stale seq=1/busy=false cannot regress seq=2/busy=true
    const staleIdleHeld = new Promise<void>((r) => { gates.onGetHeld = r; });
    const staleIdlePromise = collab.loadMobileBotRoomMessages(id, opts);
    await staleIdleHeld;
    rooms.get(id)!.sequence = 2;
    rooms.get(id)!.busy = true;
    msgsMap.get(id)!.push({ messageId: "m-2", roomId: id, sequence: 2, role: "user", text: "移动端新轮", createdAt: 102 });
    await collab.loadMobileBotRoomMessages(id, opts);
    gates.holdGet?.();
    await staleIdlePromise;
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === id)?.sequence, 2);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === id)?.busy, true);

    // (4) POST /stop 503 rejects, preserves busy=true, and keeps polling alive
    const stopPoll = collab.startMobileBotRoomMessageSync(id, { ...opts, intervalMs: 25, maxCycles: 10 });
    failMethod = "POST_STOP";
    await assert.rejects(() => collab.stopMobileBotRoom(id, opts));
    failMethod = null;
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === id)?.busy, true);
    const pollsBefore = getPollCount;
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(getPollCount > pollsBefore, "mobile POST /stop 503 must NOT cancel active room sync");
    stopPoll();

    // (5) Out-of-order same-seq busy GET after stop, late stop ACK after busy send, and late send ACK after stop
    const staleBusyHeld = new Promise<void>((r) => { gates.onGetHeld = r; });
    const staleBusyPromise = collab.loadMobileBotRoomMessages(id, opts);
    await staleBusyHeld;
    await collab.stopMobileBotRoom(id, opts);
    gates.holdGet?.();
    await staleBusyPromise;
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === id)?.busy, false);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === id)?.stoppedThroughSequence, 2);

    const lateStopHeld = new Promise<void>((r) => { gates.onStopHeld = r; });
    const lateStopPromise = collab.stopMobileBotRoom(id, opts);
    await lateStopHeld;
    await collab.sendMobileBotRoomMessage(id, "启动新轮", opts);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === id)?.busy, true);
    gates.holdStop?.();
    await lateStopPromise;
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === id)?.busy, true, "late stop ACK must not clobber newer busy send");

    const latePostHeld = new Promise<void>((r) => { gates.onPostHeld = r; });
    const latePostPromise = collab.sendMobileBotRoomMessage(id, "迟到发言", opts);
    await latePostHeld;
    await collab.stopMobileBotRoom(id, opts);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === id)?.busy, false);
    gates.holdPost?.();
    await latePostPromise;
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === id)?.busy, false, "late send ACK must not clobber newer stop");

    // (6) Stale GET /bot-rooms preserves room created after list request started
    const staleListHeld = new Promise<void>((r) => { gates.onListHeld = r; });
    const staleListPromise = collab.loadMobileBotRooms(opts);
    await staleListHeld;
    const secondRoom = await collab.createMobileBotRoom({ name: "并发新房", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead" }, opts);
    gates.holdList?.();
    await staleListPromise;
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.some((r) => r.roomId === secondRoom.roomId), true);

    // (7) Real compiled ExperimentalAssistantHub interactive draft restoration (room identity + post-send edit version, never auto-resend) & composer stop error catch
    const prevGlobalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      storeMod.useSettings.setState({ server: "https://pocket.example.com" });
      collab.useMobileBotCollaboration.getState().setActiveRoomId(id);
      const errors: string[] = [];
      const hubProps = {
        palette: makePalette(false),
        assistantName: "小羊",
        online: true,
        busy: false,
        busyLabel: null,
        renderCompanion: () => null,
        renderChatBody: () => null,
        renderComposer: () => null,
        onOpenPicker: () => {},
        onError: (msg: string) => { errors.push(msg); },
        onSendFollowUp: async () => true,
      };

      // Case 7a: POST 503 with no post-send input in same room -> restores draft & does NOT auto-resend
      host.reset();
      failMethod = "POST_MSG";
      const postBefore7a = postMsgCount;
      let tree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
      let input = findNodes(tree, (n) => n.tag === "TextInput" && n.props.testID === "experimental-room-input")[0]!;
      assert.ok(input, "expected room TextInput");
      (input.props.onChangeText as (t: string) => void)("应保留的草稿");
      tree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
      const sendBtn = findNodes(tree, (n) => n.tag === "Pressable" && n.props.testID === "experimental-room-send-btn")[0]!;
      assert.ok(sendBtn, "expected room send Pressable");
      (sendBtn.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 25));
      tree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
      input = findNodes(tree, (n) => n.tag === "TextInput" && n.props.testID === "experimental-room-input")[0]!;
      assert.equal(input.props.value, "应保留的草稿", "failed POST 503 must restore draft when user has not edited in the same room");
      assert.equal(postMsgCount - postBefore7a, 1, "must NEVER auto-resend failed room message");
      assert.equal(errors.length, 1);

      // Case 7b: user types new text while POST is failing -> must NOT overwrite user's new draft
      const blockedFailFetch = (async (u: string | URL, init?: RequestInit) => {
        if (String(u).endsWith("/messages") && (init?.method ?? "GET").toUpperCase() === "POST") {
          const mark = gates.onFailPostEntered;
          gates.onFailPostEntered = null;
          mark?.();
          await new Promise<void>((r) => { gates.releaseFailPost = r; });
          return new Response(JSON.stringify({ error: { message: "503" } }), { status: 503 });
        }
        return mockFetch(u, init);
      }) as typeof fetch;
      globalThis.fetch = blockedFailFetch;
      (input.props.onChangeText as (t: string) => void)("旧草稿");
      tree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
      let entered7b = new Promise<void>((r) => { gates.onFailPostEntered = r; });
      (findNodes(tree, (n) => n.tag === "Pressable" && n.props.testID === "experimental-room-send-btn")[0]!.props.onPress as () => void)();
      await entered7b;
      tree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
      (findNodes(tree, (n) => n.tag === "TextInput" && n.props.testID === "experimental-room-input")[0]!.props.onChangeText as (t: string) => void)("新输入内容");
      gates.releaseFailPost?.();
      await new Promise((r) => setTimeout(r, 25));
      tree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
      assert.equal(
        findNodes(tree, (n) => n.tag === "TextInput" && n.props.testID === "experimental-room-input")[0]!.props.value,
        "新输入内容",
        "must NOT overwrite new user input after failed send",
      );

      // Case 7c: user switches room while POST is failing -> must NOT leak old room draft into new room
      tree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
      entered7b = new Promise<void>((r) => { gates.onFailPostEntered = r; });
      (findNodes(tree, (n) => n.tag === "Pressable" && n.props.testID === "experimental-room-send-btn")[0]!.props.onPress as () => void)();
      await entered7b;
      collab.useMobileBotCollaboration.getState().setActiveRoomId(secondRoom.roomId);
      tree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
      gates.releaseFailPost?.();
      await new Promise((r) => setTimeout(r, 25));
      tree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
      assert.equal(
        findNodes(tree, (n) => n.tag === "TextInput" && n.props.testID === "experimental-room-input")[0]!.props.value,
        "",
        "must NOT restore failed draft after switching to another room",
      );

      // Case 7d: composer stop button catches POST /stop 503 into onError without unhandled rejection
      globalThis.fetch = mockFetch;
      failMethod = "POST_STOP";
      collab.useMobileBotCollaboration.setState({ sendingRoomId: secondRoom.roomId });
      tree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, hubProps);
      const compStopBtn = findNodes(tree, (n) => n.tag === "Pressable" && n.props.testID === "experimental-room-composer-stop-btn")[0]!;
      assert.ok(compStopBtn, "expected composer stop button when sendingRoomId matches activeRoom");
      const errBeforeStop = errors.length;
      (compStopBtn.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(errors.length, errBeforeStop + 1, "composer stop button must catch 503 rejection into onError");
      failMethod = null;
    } finally {
      globalThis.fetch = prevGlobalFetch;
    }
  });

  test("5. Mobile direct chat concurrency & error guards: monotonic sessionEpoch, activeOpenSeq, runRevision watermark, tombstone time-order, real 404 rejection, 409 conflict != busy & high-entropy requestId", async () => {
    storeMod.useSettings.setState({ server: "https://pocket.example.com" });
    collab.resetBotCollaborationSession();

    const roomState = new Map<string, { sequence: number; runRevision: number; busy: boolean; messages: Array<Record<string, unknown>> }>([
      ["mdirect-a", {
        sequence: 2, runRevision: 3, busy: false,
        messages: [
          { messageId: "ma-1", roomId: "mdirect-a", sequence: 1, role: "user", text: "你好 A", createdAt: 1000, runStatus: "sent" },
          { messageId: "ma-2", roomId: "mdirect-a", sequence: 2, role: "bot", botId: "bot-a", text: "A 初始回复", createdAt: 1100, runStatus: "sent" },
        ],
      }],
      ["mdirect-b", {
        sequence: 1, runRevision: 1, busy: false,
        messages: [{ messageId: "mb-1", roomId: "mdirect-b", sequence: 1, role: "user", text: "你好 B", createdAt: 1200, runStatus: "sent" }],
      }],
    ]);
    const gates = {
      holdDirectBotId: null as string | null,
      onDirectHeld: null as (() => void) | null,
      releaseDirect: null as (() => void) | null,
      holdList: false,
      onListHeld: null as (() => void) | null,
      releaseList: null as (() => void) | null,
    };
    let post409Mode: "none" | "conflict" | "busy_str" | "busy_code" = "none";

    const mockFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const p = url.pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};

      if (p === `${BOT_ROOMS_API_PREFIX}/direct` && method === "POST") {
        const botId = String(body.botId ?? "");
        const roomId = botId === "bot-a" ? "mdirect-a" : botId === "bot-b" ? "mdirect-b" : "";
        if (!roomId) return new Response(JSON.stringify({ error: { code: "not_found", message: "项目成员不存在" } }), { status: 404 });
        const snap = structuredClone(roomState.get(roomId)!);
        if (gates.holdDirectBotId === botId) {
          gates.holdDirectBotId = null;
          gates.onDirectHeld?.();
          await new Promise<void>((r) => { gates.releaseDirect = r; });
        }
        return new Response(JSON.stringify({
          room: {
            roomId, name: botId === "bot-a" ? "助理 A" : "助理 B", kind: "direct", directBotId: botId,
            memberBotIds: [botId], leadBotId: botId, replyMode: "lead",
            sequence: snap.sequence, stoppedThroughSequence: 0, runRevision: snap.runRevision, busy: snap.busy,
            messages: snap.messages, createdAt: 900, updatedAt: 1500,
          },
        }), { status: 200 });
      }
      if (p === BOT_ROOMS_API_PREFIX && method === "GET") {
        const snap = [...roomState.entries()].map(([roomId, s]) => ({
          roomId, name: roomId, kind: "direct", directBotId: roomId === "mdirect-a" ? "bot-a" : "bot-b",
          memberBotIds: [roomId === "mdirect-a" ? "bot-a" : "bot-b"], leadBotId: roomId === "mdirect-a" ? "bot-a" : "bot-b",
          replyMode: "lead", sequence: s.sequence, stoppedThroughSequence: 0, runRevision: s.runRevision, busy: s.busy, createdAt: 900, updatedAt: 1500,
        }));
        if (gates.holdList) {
          gates.holdList = false;
          gates.onListHeld?.();
          await new Promise<void>((r) => { gates.releaseList = r; });
        }
        return new Response(JSON.stringify({ rooms: snap }), { status: 200 });
      }
      const msgMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/messages$/);
      if (msgMatch && method === "GET") {
        const roomId = decodeURIComponent(msgMatch[1]!);
        const st = roomState.get(roomId);
        if (!st) return new Response(JSON.stringify({ error: { code: "not_found", message: "房间不存在" } }), { status: 404 });
        return new Response(JSON.stringify({
          room: {
            roomId, name: roomId, kind: "direct", directBotId: roomId === "mdirect-a" ? "bot-a" : "bot-b",
            memberBotIds: [roomId === "mdirect-a" ? "bot-a" : "bot-b"], leadBotId: roomId === "mdirect-a" ? "bot-a" : "bot-b",
            replyMode: "lead", sequence: st.sequence, stoppedThroughSequence: 0, runRevision: st.runRevision, busy: st.busy, createdAt: 900, updatedAt: 1600,
          },
          messages: st.messages,
        }), { status: 200 });
      }
      if (msgMatch && method === "POST") {
        if (post409Mode === "conflict") return new Response(JSON.stringify({ error: { code: "conflict", message: "请求标识已被其他消息使用" } }), { status: 409 });
        if (post409Mode === "busy_str") return new Response(JSON.stringify({ error: "busy", activeRunId: "mrun-88" }), { status: 409 });
        if (post409Mode === "busy_code") return new Response(JSON.stringify({ error: { code: "busy", message: "处理中" } }), { status: 409 });
        return new Response(JSON.stringify({ room: { roomId: decodeURIComponent(msgMatch[1]!), sequence: 3, stoppedThroughSequence: 0, runRevision: 4, busy: false } }), { status: 201 });
      }
      if (/^\/v1\/assistant\/bot-rooms\/[^/]+$/.test(p) && method === "DELETE") {
        return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: "not_found", message: "not found" } }), { status: 404 });
    }) as typeof fetch;

    const opts = { server: "https://pocket.example.com", token: "tok", fetchImpl: mockFetch };

    // (1) Real 404 not_found MUST throw and NEVER fabricate `direct:missing-bot`
    await assert.rejects(
      () => collab.openDirectMobileBotRoom("missing-bot", opts),
      (err: unknown) => {
        assert.equal((err as { httpStatus?: number }).httpStatus, 404);
        assert.equal((err as { code?: string }).code, "not_found");
        assert.equal((err as Error).message, "项目成员不存在");
        return true;
      },
    );
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.some((r) => r.roomId === "direct:missing-bot"), false);

    // (2) sessionEpoch afterReset: late openDirectMobileBotRoom & loadMobileBotRooms abort with zero store writes
    const heldReset = new Promise<void>((r) => { gates.onDirectHeld = r; });
    gates.holdDirectBotId = "bot-a";
    const lateResetOpen = collab.openDirectMobileBotRoom("bot-a", opts);
    await heldReset;
    const heldListReset = new Promise<void>((r) => { gates.onListHeld = r; });
    gates.holdList = true;
    const lateResetList = collab.loadMobileBotRooms({ ...opts, includeDirect: true });
    await heldListReset;
    collab.resetBotCollaborationSession();
    collab.resetBotCollaborationSession();
    gates.releaseDirect?.();
    gates.releaseList?.();
    assert.equal(await lateResetOpen, null);
    assert.deepEqual(await lateResetList, []);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.length, 0);
    assert.deepEqual(collab.useMobileBotCollaboration.getState().messagesByRoom, {});
    assert.equal(collab.useMobileBotCollaboration.getState().activeRoomId, null);

    // (3) activeOpenSeq afterAB & setActiveRoomId: superseded A returns null & cannot steal activeRoomId from B
    const heldAB = new Promise<void>((r) => { gates.onDirectHeld = r; });
    gates.holdDirectBotId = "bot-a";
    const lateA = collab.openDirectMobileBotRoom("bot-a", opts);
    await heldAB;
    const openedB = await collab.openDirectMobileBotRoom("bot-b", opts);
    assert.equal(openedB?.roomId, "mdirect-b");
    assert.equal(collab.useMobileBotCollaboration.getState().activeRoomId, "mdirect-b");
    gates.releaseDirect?.();
    assert.equal(await lateA, null);
    assert.equal(collab.useMobileBotCollaboration.getState().activeRoomId, "mdirect-b");

    const heldSetActive = new Promise<void>((r) => { gates.onDirectHeld = r; });
    gates.holdDirectBotId = "bot-a";
    const lateASet = collab.openDirectMobileBotRoom("bot-a", opts);
    await heldSetActive;
    collab.useMobileBotCollaboration.getState().setActiveRoomId("mdirect-b");
    gates.releaseDirect?.();
    assert.equal(await lateASet, null);
    assert.equal(collab.useMobileBotCollaboration.getState().activeRoomId, "mdirect-b");

    // (4) Metadata / runRevision watermark afterNewer
    await collab.openDirectMobileBotRoom("bot-a", opts);
    const heldNewer = new Promise<void>((r) => { gates.onDirectHeld = r; });
    gates.holdDirectBotId = "bot-a";
    roomState.get("mdirect-a")!.busy = true;
    const staleOpen = collab.openDirectMobileBotRoom("bot-a", opts);
    await heldNewer;
    roomState.set("mdirect-a", {
      sequence: 4, runRevision: 6, busy: false,
      messages: [
        { messageId: "ma-1", roomId: "mdirect-a", sequence: 1, role: "user", text: "你好 A", createdAt: 1000, runStatus: "sent" },
        { messageId: "ma-2", roomId: "mdirect-a", sequence: 2, role: "bot", botId: "bot-a", text: "A 完整回复", createdAt: 1100, runStatus: "answered" },
        { messageId: "ma-3", roomId: "mdirect-a", sequence: 3, role: "user", text: "再问一次", createdAt: 1300, runStatus: "sent" },
        { messageId: "ma-4", roomId: "mdirect-a", sequence: 4, role: "bot", botId: "bot-a", text: "已收到", createdAt: 1400, runStatus: "answered" },
      ],
    });
    await collab.loadMobileBotRoomMessages("mdirect-a", opts);
    gates.releaseDirect?.();
    const afterStale = await staleOpen;
    const storedA = collab.useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === "mdirect-a");
    assert.equal(storedA?.sequence, 4);
    assert.equal(storedA?.runRevision, 6);
    assert.equal(storedA?.busy, false);
    assert.equal(collab.useMobileBotCollaboration.getState().messagesByRoom["mdirect-a"]?.find((m) => m.messageId === "ma-2")?.runStatus, "answered");
    assert.equal(afterStale?.runRevision, 6);

    // (5) Tombstone time-order afterDelete + later legitimate re-open
    const heldDel = new Promise<void>((r) => { gates.onDirectHeld = r; });
    gates.holdDirectBotId = "bot-a";
    const lateDeleteOpen = collab.openDirectMobileBotRoom("bot-a", opts);
    await heldDel;
    await collab.deleteMobileBotRoom("mdirect-a", opts);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.some((r) => r.roomId === "mdirect-a"), false);
    gates.releaseDirect?.();
    assert.equal(await lateDeleteOpen, null);
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.some((r) => r.roomId === "mdirect-a"), false);
    assert.equal(collab.useMobileBotCollaboration.getState().messagesByRoom["mdirect-a"], undefined);
    assert.deepEqual(await collab.loadMobileBotRoomMessages("mdirect-a", opts), []);
    const reopenedA = await collab.openDirectMobileBotRoom("bot-a", opts);
    assert.equal(reopenedA?.roomId, "mdirect-a");
    assert.equal(collab.useMobileBotCollaboration.getState().rooms.some((r) => r.roomId === "mdirect-a"), true);

    // (6) HTTP 409 conflict != busy, busy still detected, and high-entropy cross-client requestId
    post409Mode = "conflict";
    let conflictErr: unknown;
    try {
      await collab.sendMobileBotRoomMessage("mdirect-a", "不同正文", { ...opts, requestId: "same-mreq-id" });
    } catch (e) { conflictErr = e; }
    assert.ok(conflictErr instanceof Error);
    assert.equal((conflictErr as { code?: string }).code, "conflict");
    assert.equal((conflictErr as { httpStatus?: number }).httpStatus, 409);
    assert.equal(conflictErr.message, "请求标识已被其他消息使用");
    assert.equal(collab.isMobileBotRoomBusyError(conflictErr), false, "409 conflict MUST NEVER be treated as busy");
    assert.equal(collab.isMobileBotRoomBusyError({ httpStatus: 409, status: 409, code: "conflict" }), false);

    post409Mode = "busy_str";
    await assert.rejects(
      () => collab.sendMobileBotRoomMessage("mdirect-a", "并发中", { ...opts, requestId: "mreq-busy-1" }),
      (err: unknown) => collab.isMobileBotRoomBusyError(err) && err.activeRunId === "mrun-88",
    );
    post409Mode = "busy_code";
    await assert.rejects(
      () => collab.sendMobileBotRoomMessage("mdirect-a", "并发中2", { ...opts, requestId: "mreq-busy-2" }),
      (err: unknown) => collab.isMobileBotRoomBusyError(err),
    );

    const origNow = Date.now;
    Date.now = () => 1_760_000_000_000;
    try {
      const ids = new Set<string>();
      for (let i = 0; i < 32; i += 1) {
        const id = collab.createMobileBotRoomMessageRequestId("direct:bot-a");
        assert.match(id, /^[A-Za-z0-9][A-Za-z0-9:._-]*$/);
        assert.ok(id.length <= 128);
        ids.add(id);
      }
      assert.equal(ids.size, 32, "mobile requestIds generated in the same millisecond must carry high random entropy");
    } finally {
      Date.now = origNow;
    }

    // Demo server (`mock://local`) still builds local direct room cleanly
    collab.resetBotCollaborationSession();
    const demoRoom = await collab.openDirectMobileBotRoom("missing-bot", { server: "mock://local" });
    assert.equal(demoRoom?.roomId, "direct:missing-bot");
  });
});
