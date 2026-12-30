/**
 * Permanent regression suite for T-27 (Collab Navigation Epoch, Topic Resume, Late-Response Fencing,
 * Unique Topic Labels, Cross-Topic Aggregation, and Wave12 Reverse-Switch + Send Target Integrity).
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { BOT_ROOMS_API_PREFIX, PROJECT_BOT_LIMITS, UNBOUND_BOT_REPO } from "@herdr-pocket/protocol";
import {
  botCollaborationStore,
  loadBotRooms,
  resetBotCollaborationSession,
  sendBotRoomMessage,
  setActiveBotRoomId,
  type BotRoomRecord,
} from "../src/lib/botCollaborationClient.ts";
import {
  advanceCollabNavigation,
  botSideSurfaceStore,
  currentCollabNavigationEpoch,
  getBotLastDirectRoom,
  openBotDirectTopicSideSurface,
  resetBotSideSurface,
  setBotSideDraft,
  summarizeBotDirectTopics,
} from "../src/lib/botLifecycle.ts";
import { projectBotStore, resetProjectBotSession } from "../src/lib/projectBotClient.ts";
import { settingsStore } from "../src/lib/store.ts";
import {
  buildUniqueTopicMenuLabels,
  collabClient,
  collabDraftKey,
  DEFAULT_COLLAB_TOPIC_LABEL,
  retireBotTopics,
} from "../src/components/collabBotClient.ts";

const SERVER = "https://pocket.example.com";
const NOW = Date.parse("2026-12-29T12:00:00Z");

function makeRoom(roomId: string, overrides: Partial<BotRoomRecord> = {}): BotRoomRecord {
  return {
    roomId,
    name: overrides.topicName || "默认对话",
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

function makeBotEntry(projectId: string, name: string, specialty = "") {
  return {
    bot: {
      projectId,
      name,
      specialty,
      repoPath: UNBOUND_BOT_REPO,
      color: "#ec4899",
      soulSummary: "",
      memorySummary: "",
      secretGrants: [],
      advisorEnabled: false,
      createdAt: NOW,
      updatedAt: NOW,
    },
    counts: { needs_you: 0, working: 0, done: 0, canceled: 0 },
    totalItems: 0,
    latestUpdatedAt: NOW,
  };
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

describe("T-27 Desktop Collab Navigation Epoch, Topic Resume & Aggregation", () => {
  const origFetch = globalThis.fetch;
  const origSettings = settingsStore.get();

  afterEach(() => {
    globalThis.fetch = origFetch;
    settingsStore.set(origSettings);
    resetBotCollaborationSession();
    resetProjectBotSession();
    resetBotSideSurface();
  });

  test("Wave12 exact repro: reverse-click back to current named topic cancels delayed default GET and sends strictly to named topic", async () => {
    settingsStore.set({ ...origSettings, server: SERVER });
    projectBotStore.set({
      overview: {
        generatedAt: NOW,
        llmCalls: 0,
        activeProjectId: "bot-blue",
        totalProjects: 1,
        totals: { needs_you: 0, working: 0, done: 0, canceled: 0 },
        projects: [makeBotEntry("bot-blue", "合成蓝", "核对")],
      },
      itemsByProject: {},
      loading: false,
      drawerOpen: false,
      drawerProjectId: null,
      error: null,
    });

    const defaultRoom = makeRoom("room-default");
    const namedRoom = makeRoom("room-named", { topicName: "上线检查", name: "上线检查" });
    const roomById = new Map<string, BotRoomRecord>([
      [defaultRoom.roomId, defaultRoom],
      [namedRoom.roomId, namedRoom],
    ]);
    const defaultGetArrived = Promise.withResolvers<void>();
    const defaultGetRelease = Promise.withResolvers<void>();
    const sentTargets: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === BOT_ROOMS_API_PREFIX) {
        return jsonResp({ rooms: [...roomById.values()] });
      }
      if (method === "GET" && url.pathname.endsWith("/room-default/messages")) {
        defaultGetArrived.resolve();
        await defaultGetRelease.promise;
        return jsonResp({ room: defaultRoom, messages: [] });
      }
      if (method === "GET" && url.pathname.endsWith("/room-named/messages")) {
        return jsonResp({ room: namedRoom, messages: [] });
      }
      if (method === "POST" && url.pathname.endsWith("/messages")) {
        const match = url.pathname.match(/\/([^/]+)\/messages$/);
        const rid = decodeURIComponent(match?.[1] ?? "");
        sentTargets.push(rid);
        const targetRoom = roomById.get(rid)!;
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string; requestId?: string };
        return jsonResp({
          room: { ...targetRoom, sequence: targetRoom.sequence + 1, updatedAt: NOW + 10 },
          message: {
            messageId: "m-user-1",
            roomId: rid,
            role: "user",
            text: body.text ?? "",
            sequence: targetRoom.sequence + 1,
            createdAt: NOW + 10,
            requestId: body.requestId,
          },
          messages: [],
        });
      }
      throw new Error(`unexpected ${method} ${url.pathname}`);
    }) as typeof fetch;

    await loadBotRooms({ kind: "direct" });
    const client = collabClient("bot-blue");
    // Step 1: User is on named topic `room-named`
    await client.choose("room-named");
    assert.equal(botCollaborationStore.get().activeRoomId, "room-named");

    // Step 2: User clicks Default (`room-default`), whose GET is delayed
    const pendingDefault = client.choose("room-default");
    await defaultGetArrived.promise;

    // Step 3: Before Default GET resolves, user re-clicks current `room-named` (stage reverse-while-loading cancel)
    advanceCollabNavigation({ kind: "direct", roomId: "room-named", botId: "bot-blue" });
    setActiveBotRoomId("room-named");

    // Step 4: Delayed Default GET now finishes — must NOT hijack activeRoomId or lastDirectRoom
    defaultGetRelease.resolve();
    await pendingDefault;
    assert.equal(botCollaborationStore.get().activeRoomId, "room-named");
    assert.equal(getBotLastDirectRoom("bot-blue"), "room-named");

    // Step 5: Sending from stale defaultRoom rejects; sending from namedRoom hits ONLY room-named
    await assert.rejects(() => client.send("room-default", "错发测试", [], "req-bad-1"), /当前话题已切换/);
    await client.send("room-named", "发给命名话题", [], "req-ok-1");
    assert.deepEqual(sentTargets, ["room-named"]);
  });

  test("switch.latest-global-selection, switch.group-remains-selected, and switch.back-to-topic with explicit defaultTopic", async () => {
    settingsStore.set({ ...origSettings, server: SERVER });
    projectBotStore.set({
      overview: {
        generatedAt: NOW,
        llmCalls: 0,
        activeProjectId: "bot-blue",
        totalProjects: 2,
        totals: { needs_you: 0, working: 0, done: 0, canceled: 0 },
        projects: [makeBotEntry("bot-blue", "合成蓝"), makeBotEntry("bot-yellow", "合成黄")],
      },
      itemsByProject: {},
      loading: false,
      drawerOpen: false,
      drawerProjectId: null,
      error: null,
    });

    const blueMain = makeRoom("blue-main", { directBotId: "bot-blue" });
    const blueWork = makeRoom("blue-work", { directBotId: "bot-blue", topicName: "待核清单" });
    const blueOther = makeRoom("blue-other", { directBotId: "bot-blue", topicName: "另一个话题" });
    const yellowMain = makeRoom("yellow-main", { directBotId: "bot-yellow", memberBotIds: ["bot-yellow"], leadBotId: "bot-yellow" });
    const groupOne = makeRoom("group-1", { kind: "group", directBotId: undefined, name: "群一", memberBotIds: ["bot-blue", "bot-yellow"] });
    const groupTwo = makeRoom("group-2", { kind: "group", directBotId: undefined, name: "群二", memberBotIds: ["bot-blue", "bot-yellow"] });

    const held = new Map<string, PromiseWithResolvers<void>>();
    const allRooms = [groupOne, groupTwo, blueMain, blueWork, blueOther, yellowMain];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.pathname.endsWith("/bot-rooms/direct")) {
        const { botId } = JSON.parse(String(init?.body ?? "{}")) as { botId: string };
        return jsonResp({ room: botId === "bot-yellow" ? yellowMain : blueMain, messages: [] });
      }
      if (method === "GET" && url.pathname === BOT_ROOMS_API_PREFIX) {
        return jsonResp({ rooms: allRooms });
      }
      const match = url.pathname.match(/\/([^/]+)\/messages$/);
      if (method === "GET" && match) {
        const rid = decodeURIComponent(match[1]!);
        if (held.has(rid)) await held.get(rid)!.promise;
        const r = allRooms.find((x) => x.roomId === rid)!;
        return jsonResp({ room: r, messages: [] });
      }
      throw new Error(`unexpected ${method} ${url.pathname}`);
    }) as typeof fetch;

    await loadBotRooms({ includeDirect: true });
    const blue = collabClient("bot-blue");
    const yellow = collabClient("bot-yellow");

    // 1. switch.back-to-topic: choose blue-work + draft -> switch to yellow -> reopen blue restores blue-work & draft
    await blue.choose("blue-work");
    const draftKey = collabDraftKey("bot-blue", "blue-work");
    setBotSideDraft(draftKey, "话题专用草稿");
    await yellow.open();
    const reopened = await collabClient("bot-blue").open();
    assert.equal(reopened.roomId, "blue-work");
    assert.equal(botSideSurfaceStore.get().draftByKey[draftKey], "话题专用草稿");

    // Explicit defaultTopic opens blue-main cleanly
    const explicitDefault = await collabClient("bot-blue").open({ defaultTopic: true });
    assert.equal(explicitDefault.roomId, "blue-main");

    // 2. switch.latest-global-selection: slow blue-work superseded by blue-other
    const wGate = Promise.withResolvers<void>();
    held.set("blue-work", wGate);
    const slow = blue.choose("blue-work");
    await blue.choose("blue-other");
    assert.equal(botCollaborationStore.get().activeRoomId, "blue-other");
    wGate.resolve();
    await slow;
    held.clear();
    assert.equal(botCollaborationStore.get().activeRoomId, "blue-other");

    // 3. switch.group-remains-selected: slow blue-work superseded by clicking group-2 chip
    const gGate = Promise.withResolvers<void>();
    held.set("blue-work", gGate);
    const staleDirect = blue.choose("blue-work");
    setActiveBotRoomId("group-2");
    assert.equal(botCollaborationStore.get().activeRoomId, "group-2");
    gGate.resolve();
    await staleDirect;
    held.clear();
    assert.equal(botCollaborationStore.get().activeRoomId, "group-2");

    // Retiring bot clears remembered topic cleanly
    retireBotTopics("bot-blue");
    assert.equal(getBotLastDirectRoom("bot-blue"), null);
    assert.ok(currentCollabNavigationEpoch() > 0);
  });

  test("topics() surfaces busy & failure attention without leaking private text; duplicate topic labels are strictly unique; cross-topic summary & jump work", async () => {
    settingsStore.set({ ...origSettings, server: SERVER });
    projectBotStore.set({
      overview: {
        generatedAt: NOW,
        llmCalls: 0,
        activeProjectId: "bot-blue",
        totalProjects: 1,
        totals: { needs_you: 0, working: 0, done: 0, canceled: 0 },
        projects: [makeBotEntry("bot-blue", "合成蓝", "架构排查")],
      },
      itemsByProject: {},
      loading: false,
      drawerOpen: false,
      drawerProjectId: null,
      error: null,
    });

    const main = makeRoom("r-main-0001", { busy: false, updatedAt: NOW + 100 });
    const secondaryBusy = makeRoom("r-work-aaaa", { topicName: "待核清单", busy: true, updatedAt: NOW + 50 });
    const secondaryTwinFailed = makeRoom("r-work-bbbb", {
      topicName: "待核清单",
      busy: false,
      updatedAt: NOW + 80,
      messages: [
        { id: "q1", messageId: "q1", roomId: "r-work-bbbb", role: "user", text: "机密私聊文本-不可泄露", sequence: 1, createdAt: NOW + 70 },
        {
          id: "f1",
          messageId: "f1",
          roomId: "r-work-bbbb",
          role: "system",
          text: "模型返回失败",
          sequence: 2,
          createdAt: NOW + 80,
          runStatus: "failed",
          failureCode: "provider_error",
          replyToMessageId: "q1",
        },
      ],
    });
    botCollaborationStore.set({ rooms: [main, secondaryBusy, secondaryTwinFailed] });

    // Cross-topic summary detects BOTH secondary busy AND secondary failure, exposing ZERO private message text
    const summary = summarizeBotDirectTopics("bot-blue", botCollaborationStore.get().rooms);
    assert.equal(summary.anyBusy, true);
    assert.equal(summary.busyRoomId, "r-work-aaaa");
    assert.equal(summary.hasFailure, true);
    assert.equal(summary.failedRoomId, "r-work-bbbb");
    assert.equal(summary.failureCode, "provider_error");
    assert.equal(summary.unresolvedFailureCount, 1);
    assert.equal(JSON.stringify(summary).includes("机密私聊文本"), false);

    // Jumping directly to failed secondary topic remembers failedRoomId and opens direct side surface
    openBotDirectTopicSideSurface("bot-blue", summary.failedRoomId!);
    assert.equal(getBotLastDirectRoom("bot-blue"), "r-work-bbbb");
    assert.equal(botSideSurfaceStore.get().botId, "bot-blue");

    // topics() exposes busy + failureCode + needsAttention
    globalThis.fetch = (async () =>
      jsonResp({
        header: { bot: makeBotEntry("bot-blue", "合成蓝").bot, profile: { revision: "rev-1" } },
        rooms: [
          { ...main, messages: [] },
          { ...secondaryBusy, messages: [] },
          { ...secondaryTwinFailed, messages: [] },
        ],
      })) as typeof fetch;

    const { topics } = await collabClient("bot-blue").topics();
    const busyTopic = topics.find((t) => t.roomId === "r-work-aaaa");
    const failedTopic = topics.find((t) => t.roomId === "r-work-bbbb");
    assert.equal(busyTopic?.busy, true);
    assert.equal(failedTopic?.needsAttention, true);
    assert.equal(failedTopic?.failureCode, "provider_error");

    // buildUniqueTopicMenuLabels guarantees explicit default label & zero duplicate labels
    const labeled = buildUniqueTopicMenuLabels(topics);
    assert.equal(labeled.find((x) => x.roomId === "r-main-0001")?.displayLabel, DEFAULT_COLLAB_TOPIC_LABEL);
    const labels = labeled.map((x) => x.displayLabel);
    assert.equal(new Set(labels).size, labels.length, "all distinct roomIds must produce unique labels");
    assert.equal(labels.filter((l) => l === "待核清单").length, 0, "duplicate topic names must both be disambiguated");
    assert.ok(PROJECT_BOT_LIMITS.maxBots >= 64);
  });

  test("sendBotRoomMessage rejects mismatched-room ACK and never contaminates cross-room cache", async () => {
    settingsStore.set({ ...origSettings, server: SERVER });
    const roomOne = makeRoom("grp-1", { kind: "group", directBotId: undefined, name: "群一", memberBotIds: ["bot-blue"] });
    const roomTwo = makeRoom("grp-2", { kind: "group", directBotId: undefined, name: "群二", memberBotIds: ["bot-blue"] });
    botCollaborationStore.set({ rooms: [roomOne, roomTwo], activeRoomId: "grp-2" });

    globalThis.fetch = (async () =>
      jsonResp({
        room: { ...roomOne, sequence: 2 },
        message: { id: "m-bad", messageId: "m-bad", roomId: "grp-1", role: "user", text: "错房回执", sequence: 2, createdAt: NOW + 10 },
        handoffs: [],
      })) as typeof fetch;

    await assert.rejects(() => sendBotRoomMessage("grp-2", "发往群二"), /与目标房间不一致/);
    const rooms = botCollaborationStore.get().rooms;
    assert.equal(rooms.filter((r) => r.roomId === "grp-1").length, 1);
    assert.equal(rooms.filter((r) => r.roomId === "grp-2").length, 1);
    assert.equal(rooms.some((r) => r.messages.some((m) => m.roomId !== r.roomId)), false);
  });
});
