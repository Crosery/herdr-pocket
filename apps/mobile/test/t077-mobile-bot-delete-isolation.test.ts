/**
 * Focused regression tests for Mobile collaboration deletion isolation:
 *  - mobile self-delete & cross-device desktop room deletion clear `rooms`, `activeRoomId`, and `messagesByRoom`
 *  - late `loadMobileBotRoomMessages` cannot resurrect a room removed on another device
 *  - rejected DELETE (503) preserves room and cached messages
 *  - `openDirectMobileBotRoom` returning late after self-delete or cross-device bot removal
 *    (both cached and uncached overview) cannot resurrect `direct:<botId>`
 *  - `deleteMobileProjectBot` treats real HTTP 404 on `/project-bots/:id` as idempotent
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
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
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
const mobileTomb = await import("../src/lib/mobileDeletionTombstones.ts");

const SERVER = "https://pocket.example.com";
const NOW = Date.parse("2026-12-29T21:30:00+08:00");

function makeRoom(roomId: string, extra: Record<string, unknown> = {}) {
  return {
    roomId,
    name: `房间-${roomId}`,
    kind: "group",
    memberBotIds: ["east", "west"],
    leadBotId: "east",
    replyMode: "lead",
    sequence: 1,
    stoppedThroughSequence: 0,
    runRevision: 1,
    busy: false,
    messages: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

function makeOverview(botIds: string[]) {
  return {
    generatedAt: NOW,
    llmCalls: 0,
    activeProjectId: botIds[0] ?? null,
    totalProjects: botIds.length,
    totals: { needs_you: 0, working: 0, done: 0, canceled: 0 },
    projects: botIds.map((id) => ({
      bot: {
        projectId: id,
        name: `助理-${id}`,
        repoPath: "/workspace/demo",
        color: "#e11d48",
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
    })),
  };
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function resetMobileStores(): void {
  mobileRooms.useMobileBotCollaboration.getState().reset();
  mobileBots.resetMobileProjectBotSession();
}

describe("Mobile bot & room deletion isolation", () => {
  test("cross-device room deletion clears activeRoomId + messagesByRoom and fences late detail response", async () => {
    resetMobileStores();
    try {
      let serverRooms = [makeRoom("team"), makeRoom("spare")];
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();

      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.pathname.endsWith("/bot-rooms")) return jsonResp({ rooms: serverRooms });
        if (method === "GET" && url.pathname.endsWith("/team/messages")) {
          const snapshotBefore = structuredClone(serverRooms[0]);
          arrived.resolve();
          await release.promise;
          return jsonResp({ room: snapshotBefore, messages: [{ messageId: "m1", roomId: "team", role: "user", text: "旧消息", sequence: 1, createdAt: NOW }], hasMore: false });
        }
        throw new Error(`unexpected ${method} ${url.pathname}`);
      }) as typeof fetch;

      const opts = { fetchImpl, server: SERVER, token: "t", includeDirect: true, force: true };
      await mobileRooms.loadMobileBotRooms(opts);
      mobileRooms.useMobileBotCollaboration.getState().setActiveRoomId("team");
      mobileRooms.useMobileBotCollaboration.setState({
        messagesByRoom: { team: [{ id: "draft-1", messageId: "draft-1", roomId: "team", role: "user", text: "草稿", ts: NOW, createdAt: NOW }] },
      });

      const lateDetail = mobileRooms.loadMobileBotRoomMessages("team", opts);
      await arrived.promise;

      // Desktop deletes room `team` on server; mobile reloads room list
      serverRooms = serverRooms.filter((r) => r.roomId !== "team");
      await mobileRooms.loadMobileBotRooms(opts);

      const afterList = mobileRooms.useMobileBotCollaboration.getState();
      assert.deepEqual(afterList.rooms.map((r) => r.roomId), ["spare"]);
      assert.equal(afterList.activeRoomId, null);
      assert.equal(afterList.messagesByRoom.team, undefined);

      // Late detail response arrives after room removal — must NOT resurrect room or messages
      release.resolve();
      await lateDetail;
      const afterLate = mobileRooms.useMobileBotCollaboration.getState();
      assert.deepEqual(afterLate.rooms.map((r) => r.roomId), ["spare"]);
      assert.equal(afterLate.activeRoomId, null);
      assert.equal(afterLate.messagesByRoom.team, undefined);
    } finally {
      resetMobileStores();
    }
  });

  test("rejected DELETE (503) keeps room, activeRoomId, and cached messages intact", async () => {
    resetMobileStores();
    try {
      const serverRooms = [makeRoom("team"), makeRoom("spare")];
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "DELETE" && url.pathname.endsWith("/bot-rooms/team")) {
          return jsonResp({ error: { code: "unavailable", message: "offline" } }, 503);
        }
        if (method === "GET" && url.pathname.endsWith("/bot-rooms")) return jsonResp({ rooms: serverRooms });
        throw new Error(`unexpected ${method} ${url.pathname}`);
      }) as typeof fetch;

      const opts = { fetchImpl, server: SERVER, token: "t", includeDirect: true, force: true };
      await mobileRooms.loadMobileBotRooms(opts);
      mobileRooms.useMobileBotCollaboration.getState().setActiveRoomId("team");
      mobileRooms.useMobileBotCollaboration.setState({
        messagesByRoom: { team: [{ id: "m1", messageId: "m1", roomId: "team", role: "user", text: "保留", ts: NOW, createdAt: NOW }] },
      });

      await assert.rejects(() => mobileRooms.deleteMobileBotRoom("team", opts));
      await mobileRooms.loadMobileBotRooms(opts);
      const st = mobileRooms.useMobileBotCollaboration.getState();
      assert.deepEqual(st.rooms.map((r) => r.roomId), ["team", "spare"]);
      assert.equal(st.activeRoomId, "team");
      assert.equal(st.messagesByRoom.team?.length, 1);
    } finally {
      resetMobileStores();
    }
  });

  test("late openDirectMobileBotRoom cannot resurrect deleted bot (self-delete HTTP 404 & cross-device overview removal, cached or uncached)", async () => {
    try {
      for (const mode of ["self-404-no-cache", "other-cached", "other-cold-overview"] as const) {
        resetMobileStores();

        let serverBots = ["east", "west"];
        let serverRooms = [
          makeRoom("team"),
          ...(mode === "other-cached" ? [makeRoom("direct:east", { kind: "direct", directBotId: "east", memberBotIds: ["east"], leadBotId: "east" })] : []),
        ];
        let delete404Hits = 0;
        const directArrived = Promise.withResolvers<void>();
        const directRelease = Promise.withResolvers<void>();

        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "GET" && url.pathname.endsWith("/overview")) {
            return jsonResp(makeOverview(serverBots));
          }
          if (method === "DELETE" && url.pathname.endsWith("/project-bots/east")) {
            serverBots = serverBots.filter((b) => b !== "east");
            serverRooms = serverRooms.filter((r) => r.roomId !== "direct:east");
            delete404Hits += 1;
            return jsonResp({ error: { code: "not_found", message: "already removed" } }, 404);
          }
          if (method === "GET" && url.pathname.endsWith("/bot-rooms")) {
            return jsonResp({ rooms: serverRooms });
          }
          if (method === "POST" && url.pathname.endsWith("/bot-rooms/direct")) {
            directArrived.resolve();
            await directRelease.promise;
            return jsonResp({
              room: makeRoom("direct:east", { kind: "direct", directBotId: "east", memberBotIds: ["east"], leadBotId: "east" }),
              messages: [],
            });
          }
          throw new Error(`unexpected ${method} ${url.pathname}`);
        }) as typeof fetch;

        const opts = { fetchImpl, server: SERVER, token: "t", includeDirect: true, force: true };
        if (mode !== "other-cold-overview") {
          await mobileBots.loadMobileProjectBotOverview(opts);
        }
        await mobileRooms.loadMobileBotRooms(opts);
        mobileRooms.useMobileBotCollaboration.getState().setActiveRoomId("team");

        const opening = mobileRooms.openDirectMobileBotRoom("east", opts);
        await directArrived.promise;

        if (mode === "self-404-no-cache") {
          await mobileBots.deleteMobileProjectBot("east", opts);
          assert.equal(delete404Hits, 1, "DELETE must actually hit /project-bots/east and treat HTTP 404 as idempotent");
          assert.equal(mobileTomb.isMobileProjectBotDeleted("east"), true);
        } else {
          // Another device deleted `east`
          serverBots = ["west"];
          serverRooms = serverRooms.filter((r) => r.roomId !== "direct:east");
          await mobileBots.loadMobileProjectBotOverview(opts);
          await mobileRooms.loadMobileBotRooms(opts);
        }

        directRelease.resolve();
        const res = await opening;
        const st = mobileRooms.useMobileBotCollaboration.getState();
        assert.equal(res, null, `${mode}: late openDirectMobileBotRoom must return null`);
        assert.equal(st.rooms.some((r) => r.roomId === "direct:east"), false, `${mode}: direct:east must not resurrect`);
        assert.equal(st.activeRoomId, "team", `${mode}: activeRoomId must remain on team`);
      }
    } finally {
      resetMobileStores();
    }
  });
});
