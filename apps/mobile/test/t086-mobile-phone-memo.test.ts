import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";
import type { MobilePhoneTabId } from "../src/lib/mobilePhoneSkins.ts";

installMobileTsxHooks({
  namespace: "t086-mobile-phone-memo",
  stubs: {
    "@react-native-async-storage/async-storage": `
      const mem = new Map();
      export default {
        getItem: async (k) => mem.get(k) ?? null,
        setItem: async (k, v) => { mem.set(k, v); },
        removeItem: async (k) => { mem.delete(k); },
      };
    `,
    "expo-secure-store": `
      export async function getItemAsync() { return null; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
  },
});

const {
  allocateUniqueMobileMemoDraftKey,
  createMobilePhoneMemo,
  loadMobilePhoneMemos,
  resetMobilePhoneMemos,
  updateMobilePhoneMemo,
  useMobilePhoneMemos,
} = await import("../src/lib/mobilePhoneMemoStore.ts");
const { resolveMobilePhoneUnifiedBottomTabs } = await import("../src/lib/mobilePhoneSources.ts");
const { useSettings } = await import("../src/lib/store.ts");

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("t086: Mobile native companion phone memo store", () => {
  it("supports memo tab id, offline draft preservation, idempotent requestId, and scope isolation", async () => {
    const tabId: MobilePhoneTabId = "memo";
    assert.equal(tabId, "memo");

    // Offline create preserves unsynced draft honestly
    useSettings.setState({ server: null, deviceId: "dev-a" });
    resetMobilePhoneMemos("main");
    const offRes = await createMobilePhoneMemo("main", { content: "随手记一条\n- [ ] 带伞 ☔" });
    assert.equal(offRes.ok, false);
    assert.equal(useMobilePhoneMemos.getState().unsyncedDrafts.new?.content, "随手记一条\n- [ ] 带伞 ☔");

    // Online create sends stable requestId and updates store
    useSettings.setState({ server: "https://pocket.example.com", deviceId: "dev-a" });
    resetMobilePhoneMemos("main");
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && url.endsWith("/v1/assistant/memos")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        bodies.push(parsed);
        return jsonResp({
          memo: {
            id: "m1",
            assistantId: "main",
            content: parsed.content,
            title: "第一行标题",
            pinned: false,
            aiReferenceEnabled: false,
            aiScope: "assistant",
            version: 1,
            previousVersions: [],
            createdAt: 1,
            updatedAt: 1,
            deletedAt: null,
          },
          revision: 1,
        });
      }
      if (method === "PATCH" && url.includes("/v1/assistant/memos/m1")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonResp({
          memo: {
            id: "m1",
            assistantId: "main",
            content: parsed.content ?? "第一行标题",
            title: "第一行标题",
            pinned: Boolean(parsed.pinned),
            aiReferenceEnabled: false,
            aiScope: "assistant",
            version: 2,
            previousVersions: [{ version: 1, content: "第一行标题", savedAt: 1 }],
            createdAt: 1,
            updatedAt: 2,
            deletedAt: null,
          },
          revision: 2,
        });
      }
      return jsonResp({ memos: [], revision: 2 });
    };

    const created = await createMobilePhoneMemo("main", { content: "第一行标题\n详细正文", fetchImpl: fetchMock });
    assert.equal(created.ok, true);
    assert.equal(typeof bodies[0]?.requestId, "string");
    assert.equal(useMobilePhoneMemos.getState().memos.length, 1);

    const updated = await updateMobilePhoneMemo("main", "m1", { content: "第一行标题\n更新正文", expectedVersion: 1, fetchImpl: fetchMock });
    assert.equal(updated.ok, true);
    assert.equal(useMobilePhoneMemos.getState().memos[0]?.version, 2);

    // Switching deviceId MUST clear previous device's memos immediately
    useSettings.setState({ server: "https://pocket.example.com", deviceId: "dev-b" });
    assert.equal(useMobilePhoneMemos.getState().memos.length, 0);

    await loadMobilePhoneMemos("main", { fetchImpl: fetchMock });
    assert.equal(useMobilePhoneMemos.getState().loaded, true);

    // Cold-restart collision-free draft keys & always-3-tab unified bottom bar
    const existing: Record<string, boolean> = { new: true, "new#1": true };
    const k1 = allocateUniqueMobileMemoDraftKey(existing);
    assert.notEqual(k1, "new");
    assert.notEqual(k1, "new#1");
    existing[k1] = true;
    assert.notEqual(allocateUniqueMobileMemoDraftKey(existing), k1);

    assert.deepEqual(resolveMobilePhoneUnifiedBottomTabs(true), ["messages", "partners", "sources"]);
    assert.deepEqual(resolveMobilePhoneUnifiedBottomTabs(false), ["messages", "contacts", "sources"]);

    // Scope banner for `/assistant-config/memories` clearly identifies ownership when opened from Memo
    const { formatMemoryLandingScopeBanner } = await import("../src/lib/memoryMeshHelpers.ts");
    assert.equal(formatMemoryLandingScopeBanner({}).banner, null);
    assert.match(formatMemoryLandingScopeBanner({ fromMemo: "1", assistantId: "main", assistantName: "小羊" }).banner ?? "", /主助理「小羊」/);
    assert.match(formatMemoryLandingScopeBanner({ fromMemo: "1", assistantId: "proj-1", assistantName: "专项甲" }).banner ?? "", /专项甲/);

    // Owner takeover delivery events deduplicate against their recorded message without attributing extra assistant "已发送" rows
    const { communicationActivity } = await import("../src/lib/mobilePhoneCommunication.ts");
    const feedRows: Array<{ title: string; status: string; detail: string }> = [];
    communicationActivity(
      {
        context: { server: "https://pocket.example.com", deviceId: "me", self: { id: "me", kind: "viewer" }, hasSnapshot: true, link: "online", devices: {}, agents: {} },
        assistantId: "main",
        assistantName: "资料员",
        authorized: true,
        remoteAccounts: [{ id: "qq1", assistantId: "main", bindingId: "qq1", connectorId: "qq1", channel: "qq", channelLabel: "QQ", botName: "QQ", enabled: true, liveState: "connected", updatedAt: 10 }],
        remoteSocialThreads: [{
          id: "t1", roomId: "r1", bindingId: "qq1", connectorId: "qq1", assistantId: "main", channel: "qq", channelLabel: "QQ", chatType: "dm", title: "测试", avatarInitial: "测",
          senderSummary: "你代发", snippet: "明早见", unreadCount: 0, status: "replied", takenOver: false, lastMessageAt: 20, updatedAt: 20,
          messages: [{ id: "m1", threadId: "t1", roomId: "r1", bindingId: "qq1", assistantId: "main", channel: "qq", senderKind: "owner_takeover", senderName: "你", text: "明早见", externalMessageId: "manual-1", deliveryState: "sent", createdAt: 20 }],
        }],
        recentActivity: [{ opId: "op1", turnId: JSON.stringify(["t1", "manual-1"]), assistantId: "main", threadId: "t1", seq: 2, phase: "sent", channel: "qq", targetLabel: "测试", ts: 21 }],
      },
      (row) => feedRows.push({ title: row.title, status: row.status, detail: row.detail }),
    );
    assert.deepEqual(feedRows, [{ title: "我 · 机主代发", status: "已发送", detail: "明早见" }]);

    // Deleting a brand-new draft while its POST is still in-flight MUST await the POST and issue a single version-fenced DELETE by server ID.
    const { cancelOrDeleteNewMobilePhoneMemo } = await import("../src/lib/mobilePhoneMemoStore.ts");
    let releasePost!: () => void;
    const postHeld = new Promise<void>((r) => { releasePost = r; });
    const seqOps: string[] = [];
    const inflightFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      seqOps.push(`${method}:${url}`);
      if (method === "POST") {
        await postHeld;
        return jsonResp({ memo: { id: "m-inflight", assistantId: "main", content: "在途初稿", title: "在途初稿", pinned: false, aiReferenceEnabled: false, aiScope: "assistant", version: 1, previousVersions: [], createdAt: 1, updatedAt: 1, deletedAt: null }, revision: 1 });
      }
      if (method === "DELETE" && url.includes("/v1/assistant/memos/m-inflight?expectedVersion=1")) {
        return jsonResp({ memo: { id: "m-inflight", assistantId: "main", content: "在途初稿", title: "在途初稿", pinned: false, aiReferenceEnabled: false, aiScope: "assistant", version: 2, previousVersions: [], createdAt: 1, updatedAt: 2, deletedAt: 2 }, revision: 2 });
      }
      return jsonResp({ memos: [], revision: 2 });
    };
    const createP = createMobilePhoneMemo("main", { content: "在途初稿", draftKey: "draft-inflight", fetchImpl: inflightFetch });
    const deleteP = cancelOrDeleteNewMobilePhoneMemo("main", "draft-inflight", inflightFetch);
    releasePost();
    const [createRes, deleteRes] = await Promise.all([createP, deleteP]);
    assert.equal(createRes.ok, true);
    assert.equal(deleteRes.ok, true);
    assert.equal(deleteRes.deleted, true);
    assert.ok(seqOps.some((op) => op.startsWith("DELETE:") && op.includes("m-inflight?expectedVersion=1")));
    assert.notEqual(useMobilePhoneMemos.getState().memos.find((m) => m.id === "m-inflight")?.deletedAt, null);

    // Lost-ACK in-flight POST + Delete MUST preserve draft and issue ZERO DELETE; replay conflict (remote edited to v2) + Delete MUST NOT delete remote v2.
    let releaseLost!: () => void;
    const lostHeld = new Promise<void>((r) => { releaseLost = r; });
    const lostOps: string[] = [];
    const lostFetch: typeof fetch = async (input, init) => {
      lostOps.push(`${init?.method ?? "GET"}:${String(input)}`);
      await lostHeld;
      throw new Error("模拟丢回执");
    };
    const lostCreateP = createMobilePhoneMemo("main", { content: "丢回执初稿", draftKey: "draft-lost", fetchImpl: lostFetch });
    const lostDeleteP = cancelOrDeleteNewMobilePhoneMemo("main", "draft-lost", lostFetch);
    releaseLost();
    const [, lostDelRes] = await Promise.all([lostCreateP, lostDeleteP]);
    assert.equal(lostDelRes.ok, false);
    assert.equal(lostOps.some((o) => o.startsWith("DELETE:")), false);
    assert.ok(useMobilePhoneMemos.getState().unsyncedDrafts["draft-lost"], "uncertain draft must be preserved");

    let releaseReplay!: () => void;
    const replayHeld = new Promise<void>((r) => { releaseReplay = r; });
    const replayOps: string[] = [];
    const replayFetch: typeof fetch = async (input, init) => {
      replayOps.push(`${init?.method ?? "GET"}:${String(input)}`);
      await replayHeld;
      return jsonResp({ memo: { id: "m-remote", assistantId: "main", content: "另一端已改成丙", title: "另一端已改成丙", pinned: false, aiReferenceEnabled: false, aiScope: "assistant", version: 2, previousVersions: [], createdAt: 1, updatedAt: 2, deletedAt: null }, revision: 2 });
    };
    const replayCreateP = createMobilePhoneMemo("main", { content: "丢回执初稿", draftKey: "draft-lost", fetchImpl: replayFetch });
    const replayDeleteP = cancelOrDeleteNewMobilePhoneMemo("main", "draft-lost", replayFetch);
    releaseReplay();
    const [, replayDelRes] = await Promise.all([replayCreateP, replayDeleteP]);
    assert.equal(replayDelRes.ok, false);
    assert.equal(replayOps.some((o) => o.startsWith("DELETE:")), false, "must NEVER delete remote v2 on replay conflict");
    assert.ok(useMobilePhoneMemos.getState().unsyncedDrafts["m-remote"], "conflict draft must stay preserved");

    // memo-initial49: cold 404/offline/invalid-200 never fakes loaded/empty or leaks [object Object]/Network request failed;
    // warm 503/invalid-200 (missing memos or ok:false even at same revision) preserves trusted cache and shows sanitized Chinese error.
    const { deleteMobilePhoneMemo } = await import("../src/lib/mobilePhoneMemoStore.ts");
    resetMobilePhoneMemos("main");
    await loadMobilePhoneMemos("main", {
      fetchImpl: async () => new Response(JSON.stringify({ error: { code: "not_found", message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } }),
    });
    let st = useMobilePhoneMemos.getState();
    assert.equal(st.loaded, false);
    assert.equal(st.errorKind, "legacy_server");
    assert.ok(st.error && st.error.includes("升级服务端") && !st.error.includes("[object Object]") && !st.error.includes("not found"));

    resetMobilePhoneMemos("main");
    await loadMobilePhoneMemos("main", {
      fetchImpl: async () => { throw new Error("Network request failed"); },
    });
    st = useMobilePhoneMemos.getState();
    assert.equal(st.loaded, false);
    assert.equal(st.errorKind, "offline");
    assert.ok(st.error && !st.error.includes("Network request failed"));

    resetMobilePhoneMemos("main");
    await loadMobilePhoneMemos("main", { fetchImpl: async () => jsonResp({ ok: false, revision: 0 }) });
    st = useMobilePhoneMemos.getState();
    assert.equal(st.loaded, false);
    assert.equal(st.errorKind, "invalid_response");

    // Warm cache preservation across 503 and malformed 200 (same revision, missing memos or ok:false), plus cross-assistant isolation.
    const cachedMemo = { id: "m-warm", assistantId: "main", content: "随身清单甲", title: "随身清单甲", pinned: false, aiReferenceEnabled: false, aiScope: "assistant" as const, version: 2, previousVersions: [], createdAt: 1, updatedAt: 2, deletedAt: null };
    await loadMobilePhoneMemos("main", { fetchImpl: async () => jsonResp({ memos: [cachedMemo], revision: 2 }) });
    assert.equal(useMobilePhoneMemos.getState().memos.length, 1);

    await loadMobilePhoneMemos("main", { fetchImpl: async () => jsonResp({ revision: 2 }) });
    st = useMobilePhoneMemos.getState();
    assert.equal(st.memos.length, 1, "missing memos array must NEVER wipe warm cache");
    assert.equal(st.errorKind, "invalid_response");

    await loadMobilePhoneMemos("main", { fetchImpl: async () => jsonResp({ ok: false, revision: 2 }) });
    st = useMobilePhoneMemos.getState();
    assert.equal(st.memos.length, 1, "ok:false must NEVER wipe warm cache");
    assert.equal(st.errorKind, "invalid_response");

    await loadMobilePhoneMemos("other", { fetchImpl: async () => new Response(JSON.stringify({ error: { code: "unavailable" } }), { status: 503 }) });
    st = useMobilePhoneMemos.getState();
    assert.equal(st.memos.length, 0, "other assistant must NEVER inherit main's warm cache");
    assert.equal(st.loaded, false);
    assert.ok(st.error && !st.error.includes("[object Object]"));

    // memo-delete-ack482: raw Error.message must never leak on delete failure.
    const delFail = await deleteMobilePhoneMemo("main", "m-warm", false, 2, async () => { throw new Error("raw_internal_socket_503_secret"); });
    assert.equal(delFail.ok, false);
    assert.ok(delFail.error && !delFail.error.includes("raw_internal_socket_503_secret"));

    // memo-demo-late493: Demo Mode enforces expectedVersion + live/trash state identically to Relay SQLite.
    const { restoreDeletedMobilePhoneMemo } = await import("../src/lib/mobilePhoneMemoStore.ts");
    useSettings.setState({ server: "mock://demo", deviceId: "demo-dev-1" });
    resetMobilePhoneMemos("main");
    const dm1 = await createMobilePhoneMemo("main", { content: "演示初稿v1" });
    assert.equal(dm1.ok, true);
    if (!dm1.ok) throw new Error("demo create failed");
    const dm2 = await updateMobilePhoneMemo("main", dm1.memo.id, { content: "窗口B改到v2", expectedVersion: 1 });
    assert.equal(dm2.ok, true);
    // Simulate separate Window A (fresh in-memory flight tracker, same persistent demo disk where Window B wrote v2).
    resetMobilePhoneMemos("main");
    // Stale expectedVersion:1 update & soft-delete MUST be rejected while preserving local draft + v2.
    const stalePatch = await updateMobilePhoneMemo("main", dm1.memo.id, { content: "窗口A旧覆写", expectedVersion: 1 });
    assert.equal(stalePatch.ok, false);
    assert.ok(useMobilePhoneMemos.getState().unsyncedDrafts[dm1.memo.id], "stale demo edit must preserve local draft");
    const staleDel = await deleteMobilePhoneMemo("main", dm1.memo.id, false, 1);
    assert.equal(staleDel.ok, false);
    // Move v2 -> trash v3, restore -> v4, edit -> v5; stale purge(expectedVersion=3) MUST be rejected because memo is live v5!
    assert.equal((await deleteMobilePhoneMemo("main", dm1.memo.id, false, 2)).ok, true);
    assert.equal((await restoreDeletedMobilePhoneMemo("main", dm1.memo.id, 3)).ok, true);
    assert.equal((await updateMobilePhoneMemo("main", dm1.memo.id, { content: "窗口B恢复后改v5", expectedVersion: 4 })).ok, true);
    resetMobilePhoneMemos("main");
    const stalePurge = await deleteMobilePhoneMemo("main", dm1.memo.id, true, 3);
    assert.equal(stalePurge.ok, false, "stale trash purge must NEVER wipe live v5 memo");
    assert.equal(useMobilePhoneMemos.getState().memos.find((m) => m.id === dm1.memo.id)?.content, "窗口B恢复后改v5");
    // Reverse: stale restore on already-live memo or older trash version MUST be rejected.
    const staleRestore = await restoreDeletedMobilePhoneMemo("main", dm1.memo.id, 3);
    assert.equal(staleRestore.ok, false);

    // memo-scope511: ABA stale GET 503 on A arriving AFTER switch B -> back A GET 200 MUST NOT clobber A's 200 memos or inject error banner; fresh 503 -> retry 200 positive control still works.
    useSettings.setState({ server: "https://pocket.example.com", deviceId: "aba-dev-1" });
    resetMobilePhoneMemos("main");
    let releaseStaleA503!: () => void;
    const staleAHeld = new Promise<void>((r) => { releaseStaleA503 = r; });
    const abaMemo = { id: "m-aba", assistantId: "main", content: "甲的真实正文", title: "甲的真实正文", pinned: false, aiReferenceEnabled: false, aiScope: "assistant" as const, version: 1, previousVersions: [], createdAt: 1, updatedAt: 1, deletedAt: null };
    const staleAP = loadMobilePhoneMemos("main", {
      fetchImpl: async () => { await staleAHeld; return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }); },
    });
    await loadMobilePhoneMemos("other", { fetchImpl: async () => jsonResp({ memos: [], revision: 1 }) });
    await loadMobilePhoneMemos("main", { fetchImpl: async () => jsonResp({ memos: [abaMemo], revision: 1 }) });
    releaseStaleA503();
    await staleAP;
    st = useMobilePhoneMemos.getState();
    assert.equal(st.memos.length, 1);
    assert.equal(st.memos[0]?.content, "甲的真实正文");
    assert.equal(st.error, null, "stale ABA 503 must NEVER inject error banner over newer 200");
    assert.equal(st.errorKind, null);

    // Positive control: fresh 503 -> retry 200 shows error then clears cleanly on retry.
    await loadMobilePhoneMemos("main", { fetchImpl: async () => new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }) });
    assert.equal(useMobilePhoneMemos.getState().errorKind, "server_unavailable");
    assert.equal(useMobilePhoneMemos.getState().memos.length, 1);
    await loadMobilePhoneMemos("main", { fetchImpl: async () => jsonResp({ memos: [abaMemo], revision: 1 }) });
    assert.equal(useMobilePhoneMemos.getState().error, null);
  });
});
