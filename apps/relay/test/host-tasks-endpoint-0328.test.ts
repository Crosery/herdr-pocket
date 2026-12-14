/**
 * Regression suite for the narrow host-callable task API (`GET/POST /v1/host/tasks`).
 *
 * Security & correctness invariants:
 * - Paired host tokens can list, create, and batch-create up to 60 `WorkspaceTask` rows (source forced to `"hrp"`).
 * - `/v1/assistant/*` (`/v1/assistant/workspace`, `/v1/assistant/state`, `/v1/assistant/config`) stays 100% viewer-only (`401` for host tokens).
 * - `/v1/host/tasks` NEVER leaks `source` rows (webhooks/feeds) or assistant chat/memory/keys/prompts.
 * - Host tokens cannot overwrite viewer-owned (`manual`/`assistant`) tasks (`409 conflict`), and all batch items are validated all-or-nothing before writing.
 * - Connected viewers receive `{ type: "assistant_workspace", version }` immediately, and tasks survive relay restarts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { HOST_TASKS_MAX_BATCH, HOST_TASKS_PATH, WORKSPACE_PATH } from "@herdr-pocket/protocol";
import { buildHostTasksFromBody } from "../src/hostTasks.ts";
import { Relay } from "../src/server.ts";

async function setupRelay(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-host-tasks-0328-"));
  const dbPath = join(dir, "relay.db");
  const open = () => new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  let relay = open();
  let port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const viewer = relay.store.createDevice({ kind: "viewer", name: "Phone" });
  const host = relay.store.createDevice({ kind: "host", name: "MacBook" });

  const req = async (path: string, opts: { token?: string; method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers: {
        "content-type": "application/json",
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  };

  return {
    get relay() {
      return relay;
    },
    get port() {
      return port;
    },
    viewer,
    host,
    req,
    restart: async () => {
      await relay.close();
      relay = open();
      port = await relay.listen(0, "127.0.0.1");
    },
  };
}

function connectViewerWs(port: number, token: string): Promise<{ ws: WebSocket; frames: any[] }> {
  return new Promise((resolve, reject) => {
    const frames: any[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.on("message", (raw) => {
      try {
        frames.push(JSON.parse(raw.toString("utf8")));
      } catch {
        /* ignore */
      }
    });
    ws.once("open", () => resolve({ ws, frames }));
    ws.once("error", reject);
  });
}

test("host token lists, creates, and batch-creates 42 tasks (source forced to hrp), broadcasts assistant_workspace to viewers, and persists across restart", async (t) => {
  const f = await setupRelay(t);
  const { ws, frames } = await connectViewerWs(f.port, f.viewer.token);
  t.after(() => ws.close());

  // Single create: caller tries to forge source="manual", server must force source="hrp".
  const single = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: {
      id: "sched-T00",
      title: "首店开业与包体对齐",
      dateKey: "2026-12-15",
      scheduledTime: "09:30-10:30",
      priority: "P0",
      goal: "核对正式包版本",
      notes: "12/15 晨间对齐",
      source: "manual",
    },
  });
  assert.equal(single.status, 200);
  assert.equal(single.body.ok, true);
  assert.equal(single.body.count, 1);
  assert.equal(single.body.task.id, "sched-T00");
  assert.equal(single.body.task.source, "hrp", "server must always force source='hrp'");
  assert.equal(single.body.task.priority, "p0");
  assert.equal(single.body.task.triggerAssistant, true);
  assert.ok(Number.isSafeInteger(single.body.task.triggerAt) && single.body.task.triggerAt > 0);

  // Batch create 42 tasks (34 scheduled + 8 backlog — exact t4k9 测试 space workload).
  const batch42 = [
    ...Array.from({ length: 34 }, (_, i) => ({
      id: `t4k9-S${String(i + 1).padStart(2, "0")}`,
      title: `排期任务 S${i + 1}`,
      date_key: `2026-12-${String(15 + Math.floor(i / 6)).padStart(2, "0")}`,
      scheduled_time: `${String(9 + (i % 6)).padStart(2, "0")}:00-${String(10 + (i % 6)).padStart(2, "0")}:00`,
      priority: i < 10 ? "p0" : "p1",
      wake: true,
    })),
    ...Array.from({ length: 8 }, (_, i) => ({
      id: `t4k9-B${String(i + 1).padStart(2, "0")}`,
      title: `待排期事项 B${i + 1}`,
      dateKey: "backlog",
      priority: "p2",
      notes: "待排期清单",
    })),
  ];
  const batchRes = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: { tasks: batch42 },
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.body.ok, true);
  assert.equal(batchRes.body.count, 42);
  assert.equal(batchRes.body.tasks.length, 42);
  assert.ok(batchRes.body.tasks.every((x: any) => x.source === "hrp"));

  // Wait briefly for WebSocket assistant_workspace notification.
  await new Promise((r) => setTimeout(r, 40));
  const wsNotices = frames.filter((fr) => fr.type === "assistant_workspace");
  assert.ok(wsNotices.length >= 2, "viewer must receive assistant_workspace broadcasts on single + batch writes");
  assert.ok(wsNotices.some((fr) => fr.version === batchRes.body.version));

  // Query filters on GET /v1/host/tasks.
  const backlogRes = await f.req(`${HOST_TASKS_PATH}?date=backlog`, { token: f.host.token });
  assert.equal(backlogRes.status, 200);
  assert.equal(backlogRes.body.total, 8);
  assert.equal(backlogRes.body.returned, 8);

  const searchRes = await f.req(`${HOST_TASKS_PATH}?priority=p0&q=${encodeURIComponent("包体")}`, { token: f.host.token });
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.body.total, 1);
  assert.equal(searchRes.body.tasks[0].id, "sched-T00");

  // Restart relay and verify full durability (43 tasks visible via both host endpoint and viewer workspace sync).
  await f.restart();
  const afterRestart = await f.req(HOST_TASKS_PATH, { token: f.host.token });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.body.total, 43);

  const viewerPage = await f.req(`${WORKSPACE_PATH}?after=0`, { token: f.viewer.token });
  assert.equal(viewerPage.status, 200);
  assert.equal(viewerPage.body.rows.length, 43);
});

test("security boundary: /v1/assistant/* remains 100% viewer-only, /v1/host/tasks never exposes source rows, and hosts cannot overwrite manual tasks", async (t) => {
  const f = await setupRelay(t);

  // Viewer seeds a private webhook source and a manual task.
  const secretSource = {
    kind: "source",
    id: "src-secret",
    base: 0,
    mutation: "m-src-1",
    value: {
      id: "src-secret",
      kind: "webhook",
      name: "Private Webhook",
      target: "https://internal.example.com/hook?secret=top-secret-token",
      enabled: true,
      createdAt: 100,
    },
  };
  const manualTask = {
    kind: "task",
    id: "manual-task-1",
    base: 0,
    mutation: "m-task-1",
    value: {
      id: "manual-task-1",
      title: "用户手动创建的任务",
      dateKey: "2026-12-15",
      status: "todo",
      priority: "p0",
      source: "manual",
      createdAt: 100,
      updatedAt: 100,
    },
  };
  assert.equal((await f.req(WORKSPACE_PATH, { token: f.viewer.token, body: secretSource })).status, 200);
  assert.equal((await f.req(WORKSPACE_PATH, { token: f.viewer.token, body: manualTask })).status, 200);

  // Host token MUST still be rejected on EVERY /v1/assistant/* path.
  for (const forbidden of [WORKSPACE_PATH, "/v1/assistant/state", "/v1/assistant/config"]) {
    const res = await f.req(forbidden, { token: f.host.token });
    assert.equal(res.status, 401, `host token must be rejected on ${forbidden}`);
  }
  assert.equal((await f.req(WORKSPACE_PATH, { token: f.host.token, body: manualTask })).status, 401);

  // Missing / invalid / revoked tokens rejected on /v1/host/tasks.
  for (const badToken of [undefined, "bogus-token"]) {
    assert.equal((await f.req(HOST_TASKS_PATH, { token: badToken })).status, 401);
    assert.equal((await f.req(HOST_TASKS_PATH, { token: badToken, body: { title: "nope" } })).status, 401);
  }

  // GET /v1/host/tasks returns ONLY WorkspaceTask rows — never source rows or their URLs.
  const hostList = await f.req(HOST_TASKS_PATH, { token: f.host.token });
  assert.equal(hostList.status, 200);
  assert.equal(hostList.body.total, 1);
  assert.equal(hostList.body.tasks[0].id, "manual-task-1");
  assert.doesNotMatch(JSON.stringify(hostList.body), /top-secret-token|src-secret/);

  // Host CANNOT overwrite a manual/assistant task by id (409 conflict).
  const tamper = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: { id: "manual-task-1", title: "tampered", dateKey: "2026-12-16" },
  });
  assert.equal(tamper.status, 409);

  // Host CAN idempotently update its own source="hrp" task while preserving createdAt.
  const first = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: { id: "hrp-own-1", title: "初版标题", dateKey: "2026-12-15", scheduledTime: "10:00", priority: "p1" },
  });
  assert.equal(first.status, 200);
  const second = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: { id: "hrp-own-1", title: "更新后标题", dateKey: "2026-12-15", scheduledTime: "11:00", priority: "p0", status: "doing" },
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.task.title, "更新后标题");
  assert.equal(second.body.task.status, "doing");
  assert.equal(second.body.task.createdAt, first.body.task.createdAt);
});

test("strict validation rejects invalid dates, times, wake without schedule, >60 batch, and validates batches all-or-nothing", async (t) => {
  const f = await setupRelay(t);

  const badPayloads = [
    { title: "   " },
    { title: "bad date", dateKey: "2026-02-30" },
    { title: "bad leap", dateKey: "2025-02-29" },
    { title: "bad time", dateKey: "2026-12-15", scheduledTime: "25:99" },
    { title: "backlog with time", dateKey: "backlog", scheduledTime: "09:30" },
    { title: "wake without schedule", dateKey: "backlog", triggerAssistant: true },
    { title: "bad priority", priority: "p9" },
    { title: "bad status", status: "cancelled" },
    { id: "__proto__", title: "proto id" },
    { title: "bad url", sourceUrl: "javascript:alert(1)" },
    { tasks: [] },
    { tasks: Array.from({ length: HOST_TASKS_MAX_BATCH + 1 }, (_, i) => ({ title: `task ${i}` })) },
    { tasks: [{ id: "dup-1", title: "a" }, { id: "dup-1", title: "b" }] },
    // All-or-nothing: item 1 is valid, item 2 has an invalid calendar date -> 0 written!
    { tasks: [{ id: "should-not-persist", title: "valid first" }, { title: "bad second", dateKey: "2026-02-31" }] },
  ];

  for (const body of badPayloads) {
    const res = await f.req(HOST_TASKS_PATH, { token: f.host.token, body });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body).slice(0, 120)}`);
  }

  // Invalid query parameters rejected with 400.
  assert.equal((await f.req(`${HOST_TASKS_PATH}?date=2026-02-30`, { token: f.host.token })).status, 400);
  assert.equal((await f.req(`${HOST_TASKS_PATH}?limit=999`, { token: f.host.token })).status, 400);
  assert.equal((await f.req(`${HOST_TASKS_PATH}?status=unknown`, { token: f.host.token })).status, 400);

  // Confirm 0 rows persisted from the all-or-nothing failed batch.
  const list = await f.req(HOST_TASKS_PATH, { token: f.host.token });
  assert.equal(list.status, 200);
  assert.equal(list.body.total, 0);
});

test("t4ks QA repro: raw POST [valid, pre-1970 1969-12-31 09:30] returns 400 with ZERO rows saved, midnight today stays single day, and upsertTasks rolls back atomically", async (t) => {
  const f = await setupRelay(t);

  // 1. Exact raw POST repro: item 1 is valid, item 2 resolves to negative epoch ms (< 0).
  const pre1970 = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: {
      tasks: [
        { id: "valid-first", title: "Valid First Task", dateKey: "2026-12-15" },
        { id: "old-second", title: "old", dateKey: "1969-12-31", scheduledTime: "09:30" },
      ],
    },
  });
  assert.equal(pre1970.status, 400);
  assert.equal((await f.req(HOST_TASKS_PATH, { token: f.host.token })).body.total, 0, "valid first item must NOT leak on 400");

  // 2. Midnight boundary: 60 `"today"` tasks at 23:59:59.990 Asia/Shanghai all land on the same calendar day.
  const midnightNow = Date.parse("2026-12-14T23:59:59.990+08:00");
  const built = buildHostTasksFromBody(
    { tasks: Array.from({ length: 60 }, (_, i) => ({ title: `Midnight ${i + 1}`, dateKey: "today" })) },
    { now: midnightNow, deviceId: "dev1", existingTask: () => null, tz: "Asia/Shanghai" },
  );
  assert.equal(built.tasks.length, 60);
  assert.deepEqual(new Set(built.tasks.map((x) => x.dateKey)), new Set(["2026-12-14"]));

  // 3. Truthful createdCount vs updatedCount on upsert.
  const r1 = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: { tasks: [{ id: "id-a", title: "A1" }, { id: "id-b", title: "B1" }] },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.createdCount, 2);
  assert.equal(r1.body.updatedCount, 0);

  const r2 = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: { tasks: [{ id: "id-a", title: "A2" }, { id: "id-c", title: "C1" }] },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.count, 2);
  assert.equal(r2.body.createdCount, 1);
  assert.equal(r2.body.updatedCount, 1);

  // 4. SQLite transaction rollback inside workspace.upsertTasks if item 2 fails validation/size.
  const ws = (f.relay as any).workspace;
  assert.throws(() => {
    ws.upsertTasks([
      {
        id: "tx-rollback-1",
        title: "should roll back",
        dateKey: "2026-12-15",
        status: "todo",
        priority: "p1",
        source: "hrp",
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: "tx-rollback-2",
        title: "invalid negative triggerAt",
        dateKey: "2026-12-15",
        triggerAt: -500,
        status: "todo",
        priority: "p1",
        source: "hrp",
        createdAt: 100,
        updatedAt: 100,
      },
    ]);
  });
  assert.equal(ws.getTask("tx-rollback-1"), null, "single-transaction upsertTasks must roll back item 1 when item 2 fails");

  // 5. Top-level pinned todayKey across chunks (honored for `"today"` / omitted date, rejects invalid todayKey with 400).
  const pinnedRes = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: { todayKey: "2026-12-14", tasks: [{ id: "pin-1", title: "Chunk 2 today task", dateKey: "today" }, { id: "pin-2", title: "Omitted date" }] },
  });
  assert.equal(pinnedRes.status, 200);
  assert.equal(pinnedRes.body.todayKey, "2026-12-14");
  assert.deepEqual(pinnedRes.body.tasks.map((x: any) => x.dateKey), ["2026-12-14", "2026-12-14"]);

  const badPinned = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: { todayKey: "2026-02-31", tasks: [{ title: "Bad pinned todayKey" }] },
  });
  assert.equal(badPinned.status, 400);

  // 6. Emoji-only title with variation selector (U+2764 U+FE0F) rejected with 400.
  const emojiOnly = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: { title: "\u2764\uFE0F" },
  });
  assert.equal(emojiOnly.status, 400);

  // 7. dryRun: true validates without persisting rows and returns authoritative todayKey & timeZone.
  const beforeCount = (await f.req(HOST_TASKS_PATH, { token: f.host.token })).body.total;
  const dryOk = await f.req(HOST_TASKS_PATH, {
    token: f.host.token,
    body: { dryRun: true, tasks: [{ id: "dry-only-1", title: "Preview Only", dateKey: "today" }] },
  });
  assert.equal(dryOk.status, 200);
  assert.equal(dryOk.body.dryRun, true);
  assert.equal(dryOk.body.version, 0);
  assert.match(dryOk.body.todayKey, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(typeof dryOk.body.timeZone === "string" && dryOk.body.timeZone.length > 0);
  assert.equal((await f.req(HOST_TASKS_PATH, { token: f.host.token })).body.total, beforeCount, "dryRun must persist 0 rows");
});
