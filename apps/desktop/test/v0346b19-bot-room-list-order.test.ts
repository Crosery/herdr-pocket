/**
 * Permanent zero-delay behavioral regression suite for `loadBotRooms()` partitioned list
 * membership watermarks, disconnect/session fences across success & catch paths, and
 * current-request `roomsLoading` ownership.
 *
 * Zero `setTimeout` delays, zero `.tsx` source-grep, zero real devices/servers.
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  botCollaborationStore,
  botRoomLiveStore,
  createBotRoom,
  loadBotRoomMessages,
  loadBotRooms,
  openDirectBotRoom,
  resetBotCollaborationSession,
  subscribeOpenBotRoom,
} from "../src/lib/botCollaborationClient";
import { liveStore, settingsStore } from "../src/lib/store";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeRoom(id: string, seq: number, opts?: { kind?: "direct" | "group"; directBotId?: string; busy?: boolean; runRevision?: number }) {
  return {
    roomId: id,
    name: `房间 ${id}`,
    kind: opts?.kind ?? "group",
    ...(opts?.directBotId ? { directBotId: opts.directBotId } : {}),
    memberBotIds: [opts?.directBotId ?? "bot-a"],
    leadBotId: opts?.directBotId ?? "bot-a",
    replyMode: "lead",
    sequence: seq,
    stoppedThroughSequence: 0,
    runRevision: opts?.runRevision ?? Math.max(1, seq),
    busy: opts?.busy ?? false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000 + seq * 1000,
  };
}

const RELAY = "https://pocket.example.com";
const origFetch = globalThis.fetch;
const prevSettings = settingsStore.get();
const prevLink = liveStore.get().link;

afterEach(() => {
  resetBotCollaborationSession();
  globalThis.fetch = origFetch;
  settingsStore.set(prevSettings);
  liveStore.set((s) => ({ ...s, link: prevLink }));
});

function initOnlineSession(): void {
  resetBotCollaborationSession();
  settingsStore.set({ ...settingsStore.get(), server: RELAY });
  liveStore.set((s) => ({ ...s, link: "online" }));
}

describe("loadBotRooms() partitioned list membership, error fences & loading ownership (zero-delay)", () => {
  test("1. Late pre-disconnect 404 (catch branch) cannot flip roomsSupported=false or clobber new loading", async () => {
    initOnlineSession();
    const preDrop404 = deferred<Response>();
    const postReconnectOk = deferred<Response>();
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) return preDrop404.promise;
      return postReconnectOk.promise;
    }) as typeof fetch;

    const pOld = loadBotRooms();
    assert.equal(botCollaborationStore.get().roomsLoading, true);

    // WS disconnects -> reconnects -> starts fresh list load
    liveStore.set((s) => ({ ...s, link: "connecting" }));
    liveStore.set((s) => ({ ...s, link: "online" }));
    const pNew = loadBotRooms();
    assert.equal(botCollaborationStore.get().roomsLoading, true);

    // Pre-disconnect GET rejects late with 404 -> must NOT flip roomsSupported=false or clear pNew's loading!
    preDrop404.resolve(new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } }));
    await pOld;
    assert.equal(botCollaborationStore.get().roomsSupported, true, "late pre-disconnect 404 must never flip roomsSupported=false");
    assert.equal(botCollaborationStore.get().roomsLoading, true, "old pre-disconnect rejection must not steal active loading");

    postReconnectOk.resolve(new Response(JSON.stringify({ rooms: [makeRoom("r1", 1)] }), { status: 200, headers: { "content-type": "application/json" } }));
    await pNew;
    assert.equal(botCollaborationStore.get().roomsLoading, false);
    assert.equal(botCollaborationStore.get().roomsSupported, true);
    assert.deepEqual(botCollaborationStore.get().rooms.map((r) => `${r.roomId}:${r.sequence}`), ["r1:1"]);
  });

  test("2. Older empty list cannot wipe newer room from detail/open/create/newer list; older non-empty list cannot resurrect removed room", async () => {
    initOnlineSession();
    const oldEmptyGate = deferred<Response>();
    const oldNonEmptyGate = deferred<Response>();
    let listCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      const method = init?.method ?? "GET";
      if (u.includes("/bot-rooms/r1/messages") && method === "GET") {
        return new Response(JSON.stringify({ room: makeRoom("r1", 2), messages: [], hasMore: false }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.includes("/bot-rooms/direct") && method === "POST") {
        return new Response(JSON.stringify({ room: makeRoom("direct:bot-1", 1, { kind: "direct", directBotId: "bot-1" }), messages: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/bot-rooms") && method === "POST") {
        return new Response(JSON.stringify({ room: makeRoom("r-local", 0) }), { status: 201, headers: { "content-type": "application/json" } });
      }
      if (u.includes("/bot-rooms") && method === "GET") {
        listCalls += 1;
        if (listCalls === 1) return oldEmptyGate.promise;
        if (listCalls === 2) return oldNonEmptyGate.promise;
        // listCalls === 3: newer empty list proving r1 is gone on server
        return new Response(JSON.stringify({ rooms: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    // (2a) Old empty list starts while newer detail GET (r1 seq=2), openDirect, and createBotRoom land first
    const pOldEmpty = loadBotRooms();
    await loadBotRoomMessages("r1");
    await openDirectBotRoom("bot-1");
    await createBotRoom({ name: "新建房间", memberBotIds: ["bot-a"], leadBotId: "bot-a", replyMode: "lead" });

    oldEmptyGate.resolve(new Response(JSON.stringify({ rooms: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    await pOldEmpty;
    const idsAfterOldEmpty = new Map(botCollaborationStore.get().rooms.map((r) => [r.roomId, r.sequence]));
    assert.equal(idsAfterOldEmpty.get("r1"), 2, "old empty list must preserve newer detail-fetched r1 seq=2");
    assert.equal(idsAfterOldEmpty.get("direct:bot-1"), 1, "old group list must preserve opened direct room");
    assert.equal(idsAfterOldEmpty.get("r-local"), 0, "old empty list must preserve locally created room");

    // (2b) Old non-empty list starts carrying r1:seq1, while a newer empty group list lands first -> r1 removed and MUST NOT resurrect!
    const unsubR1 = subscribeOpenBotRoom("r1");
    const pOldNonEmpty = loadBotRooms();
    await loadBotRooms(); // listCalls === 3 -> newer empty group list removes r1 & r-local, keeps direct:bot-1
    assert.equal(botCollaborationStore.get().rooms.some((r) => r.roomId === "r1"), false, "newer empty group list removes stale r1");
    assert.equal(botCollaborationStore.get().rooms.some((r) => r.roomId === "direct:bot-1"), true, "group-only list preserves direct room");
    assert.equal((botRoomLiveStore.get().byRoom["r1"] ?? []).length, 0);

    oldNonEmptyGate.resolve(new Response(JSON.stringify({ rooms: [makeRoom("r1", 1)] }), { status: 200, headers: { "content-type": "application/json" } }));
    await pOldNonEmpty;
    assert.equal(botCollaborationStore.get().rooms.some((r) => r.roomId === "r1"), false, "older non-empty list must NEVER resurrect r1 removed by newer list");
    unsubR1();
  });

  test("3. Loading ownership & partition scopes (includeDirect vs group-only): old completion never clears active loading and stale group partition in includeDirect never resurrects", async () => {
    initOnlineSession();
    const gIncludeDirectOld = deferred<Response>();
    const gGroupNewer = deferred<Response>();
    const gGroupActive = deferred<Response>();
    let step = 0;

    globalThis.fetch = (async () => {
      step += 1;
      if (step === 1) return gIncludeDirectOld.promise;
      if (step === 2) return gGroupNewer.promise;
      return gGroupActive.promise;
    }) as typeof fetch;

    // 1) Old includeDirect list starts (seq 1)
    const pIncludeOld = loadBotRooms({ includeDirect: true });
    // 2) Newer group-only list starts (seq 2) and completes FIRST with [] -> group partition watermark = 2
    const pGroupNew = loadBotRooms();
    gGroupNewer.resolve(new Response(JSON.stringify({ rooms: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    await pGroupNew;
    assert.equal(botCollaborationStore.get().roomsLoading, false);

    // 3) Another active group list starts (seq 3, loadId = 3) -> owns roomsLoading=true
    const pGroupActive = loadBotRooms();
    assert.equal(botCollaborationStore.get().roomsLoading, true);

    // Release old includeDirect (seq 1) containing both stale group room g-stale AND direct room direct:bot-2:
    // - stale group room g-stale MUST NOT resurrect (group watermark is 2 > 1);
    // - direct:bot-2 IS applied (direct watermark was 0 < 1);
    // - roomsLoading MUST stay true because pGroupActive (loadId 3) still owns loading!
    gIncludeDirectOld.resolve(new Response(JSON.stringify({
      rooms: [makeRoom("g-stale", 1), makeRoom("direct:bot-2", 3, { kind: "direct", directBotId: "bot-2" })],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    await pIncludeOld;
    assert.equal(botCollaborationStore.get().roomsLoading, true, "older list resolving must not steal roomsLoading from active request");
    assert.equal(botCollaborationStore.get().rooms.some((r) => r.roomId === "g-stale"), false, "stale group partition inside includeDirect must not resurrect removed group room");
    assert.equal(botCollaborationStore.get().rooms.some((r) => r.roomId === "direct:bot-2"), true, "fresh direct partition inside includeDirect must apply cleanly");

    // Completing active request releases roomsLoading=false and applies newer group room g-fresh while keeping direct:bot-2
    gGroupActive.resolve(new Response(JSON.stringify({ rooms: [makeRoom("g-fresh", 4)] }), { status: 200, headers: { "content-type": "application/json" } }));
    await pGroupActive;
    assert.equal(botCollaborationStore.get().roomsLoading, false);
    assert.deepEqual(
      botCollaborationStore.get().rooms.map((r) => r.roomId).sort(),
      ["direct:bot-2", "g-fresh"],
    );
  });
});
