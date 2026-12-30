/**
 * Permanent regression suite for T-27 Mobile parity:
 *  - Monotonic navigation epoch fencing across `chooseMobileBotRoom`, `openDirectMobileBotRoom`,
 *    and group room selection (`setActiveRoomId`) so late responses never hijack activeRoomId
 *  - Reverse-click back to currently active room cancels in-flight earlier room switches
 *  - Remembering last chosen direct topic per bot (`switch.back-to-topic`) + explicit `defaultTopic: true`
 *  - Strict `requireActiveRoom` guard in `sendMobileBotRoomMessage`
 *  - Cross-topic busy/failure aggregation (`summarizeMobileBotDirectTopics`) without private text leaks
 *  - Unique topic menu labels (`buildUniqueMobileTopicLabels`) with explicit default label
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";

const MOBILE_LIB_URL = new URL("../src/lib/", import.meta.url).href;
const PROTOCOL_ENTRY_URL = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

const STUBS: Record<string, string> = {
  "./auth": "export async function loadToken(){ return 'test-token'; }",
  "./store":
    "export const useLive={getState:()=>({link:'online',agents:{},devices:{}}),subscribe:()=>()=>{}};export const allAgents=()=>[];export const useSettings={getState:()=>({server:'https://pocket.example.com'})};",
  "./format": "export const agentSpace=()=>'',agentTitle=()=>'';",
  "./assistant": "export const useAssistant={getState:()=>({items:[]})};",
  "./mock": "export const isMockServer=()=>false;",
};

type ResolveHookNext = (specifier: string, context: { parentURL?: string }) => { url: string; shortCircuit?: boolean };
const nodeModuleId: string = "node:module";
const { registerHooks } = (await import(nodeModuleId)) as {
  registerHooks: (hooks: {
    resolve: (specifier: string, context: { parentURL?: string }, nextResolve: ResolveHookNext) => { url: string; shortCircuit?: boolean };
  }) => void;
};

registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: ResolveHookNext) {
    if (specifier === "@herdr-pocket/protocol") return nextResolve(PROTOCOL_ENTRY_URL, context);
    if (context.parentURL?.startsWith(MOBILE_LIB_URL) && Object.hasOwn(STUBS, specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(STUBS[specifier]!)}`, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "ERR_MODULE_NOT_FOUND" && /^\.{1,2}\//.test(specifier) && !/\.[A-Za-z]+$/.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw err;
    }
  },
});

const mobileRooms = await import("../src/lib/mobileBotCollaborationClient.ts");
const mobileBots = await import("../src/lib/mobileProjectBotClient.ts");

const SERVER = "https://pocket.example.com";
const NOW = Date.parse("2026-12-29T12:00:00Z");

function makeRoom(roomId: string, overrides: Record<string, unknown> = {}) {
  return {
    roomId,
    name: `话题-${roomId}`,
    kind: "direct",
    directBotId: "bot-blue",
    memberBotIds: ["bot-blue"],
    leadBotId: "bot-blue",
    replyMode: "lead",
    sequence: 1,
    stoppedThroughSequence: 0,
    runRevision: 1,
    busy: false,
    messages: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function resetStores(): void {
  mobileRooms.useMobileBotCollaboration.getState().reset();
  mobileBots.resetMobileProjectBotSession();
}

describe("T-27 Mobile Team Journey Navigation & Topic Isolation", () => {
  test("navigation epoch blocks late room hijack across direct topics, reverse-click, and group switch, and requires active room on send", async () => {
    resetStores();
    try {
      const main = makeRoom("blue-main");
      const work = makeRoom("blue-work", { topicName: "待核清单" });
      const other = makeRoom("blue-other", { topicName: "另一个话题" });
      const yellow = makeRoom("yellow-main", { directBotId: "bot-yellow", memberBotIds: ["bot-yellow"], leadBotId: "bot-yellow" });
      const groupTwo = makeRoom("group-2", { kind: "group", directBotId: undefined, memberBotIds: ["bot-blue", "bot-yellow"], name: "群二" });
      const allRooms = [groupTwo, main, work, other, yellow];
      const held = new Map<string, PromiseWithResolvers<void>>();
      const sentTargets: string[] = [];

      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.pathname.endsWith("/bot-rooms")) return jsonResp({ rooms: allRooms });
        if (method === "POST" && url.pathname.endsWith("/bot-rooms/direct")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { botId: string };
          return jsonResp({ room: body.botId === "bot-yellow" ? yellow : main, messages: [] });
        }
        const msgMatch = url.pathname.match(/\/([^/]+)\/messages$/);
        if (method === "GET" && msgMatch) {
          const rid = decodeURIComponent(msgMatch[1]!);
          if (held.has(rid)) await held.get(rid)!.promise;
          return jsonResp({ room: allRooms.find((r) => r.roomId === rid), messages: [] });
        }
        if (method === "POST" && msgMatch) {
          const rid = decodeURIComponent(msgMatch[1]!);
          sentTargets.push(rid);
          return jsonResp({ room: allRooms.find((r) => r.roomId === rid), messages: [] });
        }
        throw new Error(`unexpected ${method} ${url.pathname}`);
      }) as typeof fetch;

      const opts = { fetchImpl, server: SERVER, token: "t", includeDirect: true, force: true };
      await mobileRooms.loadMobileBotRooms(opts);

      // 1. Choose named topic -> switch to yellow -> reopen blue restores blue-work
      await mobileRooms.chooseMobileBotRoom("blue-work", opts);
      assert.equal(mobileRooms.useMobileBotCollaboration.getState().activeRoomId, "blue-work");
      await mobileRooms.openDirectMobileBotRoom("bot-yellow", opts);
      assert.equal(mobileRooms.useMobileBotCollaboration.getState().activeRoomId, "yellow-main");
      const reopened = await mobileRooms.openDirectMobileBotRoom("bot-blue", opts);
      assert.equal(reopened?.roomId, "blue-work");

      // Explicit defaultTopic returns to default conversation
      const defRoom = await mobileRooms.openDirectMobileBotRoom("bot-blue", { ...opts, defaultTopic: true });
      assert.equal(defRoom?.roomId, "blue-main");

      // 2. Reverse-while-loading: on blue-work, click blue-main (delayed), click back blue-work -> stays on blue-work
      await mobileRooms.chooseMobileBotRoom("blue-work", opts);
      const revGate = Promise.withResolvers<void>();
      held.set("blue-main", revGate);
      const slowDefault = mobileRooms.chooseMobileBotRoom("blue-main", opts);
      await mobileRooms.chooseMobileBotRoom("blue-work", { fetchImpl, server: SERVER, token: "t" });
      revGate.resolve();
      const slowRes = await slowDefault;
      held.clear();
      assert.equal(slowRes, null);
      assert.equal(mobileRooms.useMobileBotCollaboration.getState().activeRoomId, "blue-work");

      // 3. Stale send to non-active room rejected when requireActiveRoom is true; active room succeeds
      await assert.rejects(
        () => mobileRooms.sendMobileBotRoomMessage("blue-main", "错发", { ...opts, requireActiveRoom: true }),
        /当前会话已切换/,
      );
      await mobileRooms.sendMobileBotRoomMessage("blue-work", "正确发送", { ...opts, requireActiveRoom: true });
      assert.deepEqual(sentTargets, ["blue-work"]);

      // 4. Group remains selected when earlier direct topic load resolves late
      const grpGate = Promise.withResolvers<void>();
      held.set("blue-other", grpGate);
      const staleTopic = mobileRooms.chooseMobileBotRoom("blue-other", opts);
      mobileRooms.useMobileBotCollaboration.getState().setActiveRoomId("group-2");
      grpGate.resolve();
      await staleTopic;
      held.clear();
      assert.equal(mobileRooms.useMobileBotCollaboration.getState().activeRoomId, "group-2");
    } finally {
      resetStores();
    }
  });

  test("summarizeMobileBotDirectTopics aggregates secondary busy & failures without private text leaks, and buildUniqueMobileTopicLabels disambiguates duplicates", () => {
    const rooms = [
      { roomId: "r-default-01", kind: "direct", directBotId: "bot-blue", busy: false, updatedAt: NOW + 100 },
      { roomId: "r-sec-aaaa", kind: "direct", directBotId: "bot-blue", topicName: "巡检任务", busy: true, updatedAt: NOW + 50 },
      { roomId: "r-sec-bbbb", kind: "direct", directBotId: "bot-blue", topicName: "巡检任务", busy: false, updatedAt: NOW + 80 },
    ];
    const messagesByRoom = {
      "r-sec-bbbb": [
        { roomId: "r-sec-bbbb", role: "user", text: "敏感私信正文", sequence: 1 },
        { roomId: "r-sec-bbbb", role: "system", text: "失败", sequence: 2, runStatus: "failed", failureCode: "timeout", replyToMessageId: "u1" },
      ],
    };

    const summary = mobileRooms.summarizeMobileBotDirectTopics("bot-blue", rooms, messagesByRoom);
    assert.equal(summary.anyBusy, true);
    assert.equal(summary.busyRoomId, "r-sec-aaaa");
    assert.equal(summary.hasFailure, true);
    assert.equal(summary.failedRoomId, "r-sec-bbbb");
    assert.equal(summary.failureCode, "timeout");
    assert.equal(summary.unresolvedFailureCount, 1);
    assert.equal(JSON.stringify(summary).includes("敏感私信正文"), false);

    const labeled = mobileRooms.buildUniqueMobileTopicLabels(rooms);
    assert.equal(labeled[0]?.displayLabel, mobileRooms.MOBILE_DEFAULT_TOPIC_LABEL);
    assert.equal(new Set(labeled.map((x) => x.displayLabel)).size, 3);
    assert.equal(labeled.filter((x) => x.displayLabel === "巡检任务").length, 0);
  });

  test("sendMobileBotRoomMessage rejects mismatched-room ACK, rolls back optimistic bubble, and never contaminates cache", async () => {
    resetStores();
    try {
      const grpOne = makeRoom("grp-1", { kind: "group", directBotId: undefined, name: "群一" });
      const grpTwo = makeRoom("grp-2", { kind: "group", directBotId: undefined, name: "群二" });
      mobileRooms.useMobileBotCollaboration.setState({
        rooms: [grpOne as never, grpTwo as never],
        activeRoomId: "grp-2",
        messagesByRoom: { "grp-1": [], "grp-2": [] },
      });
      const fetchImpl = (async () =>
        jsonResp({
          room: { ...grpOne, sequence: 2 },
          message: { messageId: "m-bad", roomId: "grp-1", role: "user", text: "错房回执", sequence: 2, createdAt: NOW + 10 },
          handoffs: [],
        })) as typeof fetch;

      await assert.rejects(
        () => mobileRooms.sendMobileBotRoomMessage("grp-2", "发往群二", { fetchImpl, server: SERVER, token: "t" }),
        /与目标房间不一致/,
      );
      const st = mobileRooms.useMobileBotCollaboration.getState();
      assert.equal(st.rooms.filter((r) => r.roomId === "grp-1").length, 1);
      assert.equal(st.rooms.filter((r) => r.roomId === "grp-2").length, 1);
      assert.equal(st.messagesByRoom["grp-2"]?.length ?? 0, 0, "optimistic bubble must roll back on mismatched ACK");
      assert.equal(st.messagesByRoom["grp-1"]?.length ?? 0, 0, "foreign room cache must stay clean");
    } finally {
      resetStores();
    }
  });
});
