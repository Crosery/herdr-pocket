import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  collectSocialPhonePages, readPhoneHistoryPage, visiblePhoneMessageIds, type SocialPhoneStateResponse,
  type SocialPhoneThread,
} from "@herdr-pocket/protocol";
import { handleSocialPhoneRoutes, type SocialPhoneRouteDeps } from "../src/assistant/socialPhoneRoutes.ts";
import { SocialPhoneService, type SocialPhoneServiceDeps } from "../src/assistant/socialPhoneService.ts";
import { SocialPhoneStore } from "../src/assistant/socialPhoneStore.ts";

const root = "/v1/assistant/social-phone";
function phone(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const bot = { projectId: "project", name: "同名", generation: 1 };
  const assistant = { settings: () => ({}), projectBots: { store: {
    listBots: () => [bot], collaboration: { generation: () => "gen-1" },
  } } };
  const binding = { bindingId: "p", connectorId: "p", targetKind: "project", botId: bot.projectId, status: "active" };
  const service = new SocialPhoneService({
    db, now: () => 500, getAssistant: () => assistant as unknown as ReturnType<SocialPhoneServiceDeps["getAssistant"]>,
    getMainAssistantName: () => "同名", getBridges: () => ({}), toViewers: () => {},
    getFeishuScenario: () => ({ store: {
      listBindings: () => [binding], getBinding: (id: string) => id === "p" ? binding : undefined,
    } }) as unknown as ReturnType<NonNullable<SocialPhoneServiceDeps["getFeishuScenario"]>>,
    getEnrichedConnectors: () => ["m", "p"].map(id => ({
      id, kind: "feishu", role: "im", label: "同名", enabled: true, liveState: "connected", ownerPaired: true,
    })),
  });
  let seq = 0;
  function add(room = "one", at = 500, account = "m") {
    return service.store.recordMessage({
      channel: "feishu", roomId: room, bindingId: account, connectorId: account,
      assistantId: account === "m" ? "main" : "project", senderKind: "external", senderName: "联系人",
      text: "消息 " + ++seq, createdAt: at, externalMessageId: "m" + seq,
    });
  }
  async function request<T>(suffix: string, data?: Record<string, unknown>, expected = 200) {
    const url = root + suffix;
    let result!: T, status = 0;
    assert.ok(await handleSocialPhoneRoutes({
      req: { url, method: data ? "POST" : "GET" } as SocialPhoneRouteDeps["req"],
      res: {} as SocialPhoneRouteDeps["res"], path: url.split("?")[0]!, actorName: "fixture", service,
      readJson: async () => data,
      sendJson: (_res, code, body) => { status = code; result = body as T; },
      sendError: (_res, code) => { status = code; },
    }));
    assert.equal(status, expected);
    return result;
  }
  const state = (query = "") => request<SocialPhoneStateResponse>("/state" + query);
  const get = (url: string) => request<{ok: boolean; thread: SocialPhoneThread}>(url);
  const mark = async (id: string, ids?: string[], expected = 200) => {
    const result = await request<{thread: SocialPhoneThread}>("/threads/" + encodeURIComponent(id) + "/read",
      ids ? { visibleMessageIds: ids } : {}, expected);
    return result?.thread;
  };
  return { db, service, add, state, mark, get, request };
}

test("read ACK only debits exact external IDs in this room, even on timestamp ties, late backfill and retry", async t => {
  const { service, add, mark } = phone(t);
  const first = add();
  const other = add("other");
  const second = add();
  const late = add("one", 100);
  const id = first.thread.id;
  assert.equal((await mark(id))?.unreadCount, 3, "legacy empty POST cannot authorize clearing");
  assert.equal((await mark(id, [first.message.id, first.message.id, other.message.id]))?.unreadCount, 2);
  assert.equal((await mark(id, [first.message.id]))?.unreadCount, 2);
  assert.equal(service.store.getThread(other.thread.id)?.unreadCount, 1);
  await mark(id, Array(121).fill(second.message.id), 400);
  const recall = (externalMessageId: string) => service.store.recordRecalledMessage({
    channel: "feishu", bindingId: "m", connectorId: "m", roomId: "one", externalMessageId,
  });
  recall(first.message.externalMessageId!);
  assert.equal(service.store.getThread(id)?.unreadCount, 2, "an already read recall cannot debit another message");
  recall(late.message.externalMessageId!);
  assert.equal(service.store.getThread(id)?.unreadCount, 1);
  assert.equal((await mark(id, [second.message.id]))?.unreadCount, 0);
  assert.equal(service.store.getThread(id)?.status, "unreplied");
});

test("message 121 remains unread and reachable; earlier pages are scoped to the current binding and generation", async t => {
  const { add, state, mark, get, request } = phone(t);
  const first = add("topic", 500, "p");
  for (let i = 0; i < 120; i++) add("topic", 500, "p");
  const latest = (await state()).threads[0]!;
  assert.equal(latest.messages.length, 120);
  assert.equal(latest.beforeMessageId, latest.messages[0]?.id);
  assert.equal((await mark(latest.id, visiblePhoneMessageIds(latest.messages)))?.unreadCount, 1);
  const url = "/threads/" + encodeURIComponent(latest.id) + "/history?before=" + latest.beforeMessageId;
  await request(url + "&assistantId=main", undefined, 404);
  await request(url + "&assistantId=project&generationUid=old", undefined, 409);
  const other = add("other", 500, "p");
  await request("/threads/" + encodeURIComponent(latest.id) + "/history?before=" + other.message.id +
    "&assistantId=project&generationUid=gen-1", undefined, 409);
  const older = await readPhoneHistoryPage(latest, latest.beforeMessageId!, "gen-1", get);
  assert.deepEqual(older.messages.map(m => m.id), [first.message.id]);
  assert.equal(older.beforeMessageId, undefined);
  assert.equal((await mark(older.id, visiblePhoneMessageIds(older.messages)))?.unreadCount, 0);
});

test("201+ rooms: one busy assistant cannot starve another, or its own older unread; equal-time cursors are stable", async t => {
  const { add, state } = phone(t);
  const old = add("old", 1, "p").thread;
  const first = add("cold", 20).thread;
  add("cold", 21);
  for (let i = 0; i < 201; i++) add("group-" + i);
  const page = await state();
  assert.equal(page.threads.length, 200);
  assert.deepEqual(page.nextThreadPages?.map(p => p.assistantId).sort(), ["main", "project"]);
  const all = await collectSocialPhonePages(page, state);
  assert.equal(all.length, 203);
  assert.equal(new Set(all.map(t => t.id)).size, 203);
  assert.equal(all.find(t => t.id === old.id)?.unreadCount, 1);
  const cold = all.find(t => t.id === first.id)!;
  assert.equal(cold.unreadCount, 2);
  assert.equal(cold.messages.length, 1, "continuation fetches summaries, not every archived message");
  assert.ok(cold.beforeMessageId);
  assert.equal((await collectSocialPhonePages(await state("?limit=2"), state)).length, 203);
});

test("legacy unread suffix is migrated once by arrival order and sparse ACKs survive reinstantiation", t => {
  const { db, service, add } = phone(t);
  const read = add();
  service.store.markThreadRead(read.thread.id);
  const first = add("one", 300);
  const late = add("one", 100);
  db.exec("DROP TABLE social_phone_unread");
  const migrated = new SocialPhoneStore(db);
  assert.equal(migrated.markThreadRead(read.thread.id, [read.message.id]).unreadCount, 2);
  assert.equal(migrated.markThreadRead(read.thread.id, [late.message.id]).unreadCount, 1);
  const resumed = new SocialPhoneStore(db);
  assert.equal(resumed.markThreadRead(read.thread.id, [late.message.id]).unreadCount, 1);
  assert.equal(resumed.markThreadRead(read.thread.id, [first.message.id]).unreadCount, 0);
});
