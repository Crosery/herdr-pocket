import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { TodoProjection, type Agent, type ConvEvent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

function runtime(t: TestContext, key = "codex:history") {
  const host = new Host({
    config: { deviceId: "d", name: "test", server: "http://127.0.0.1:9", token: "t" },
    autoStartUniflo: false, autoUpgrade: false, directBootstrapPath: null, log() {},
  });
  t.after(() => host.stop());
  host.uniflo = new UnifloAdapter("http://127.0.0.1:9");
  host.sources = ["uniflo"];
  const agent: Agent = {
    key: "d/hc:t1", deviceId: "d", source: "hc", localId: "t1", harness: key.split(":")[0]!,
    status: "working", isShell: false, sessionKey: key, updatedAt: 1,
  };
  host.agents = [agent];
  const h = host as unknown as {
    readTodos(a: Agent): Promise<void>;
    observeLiveSessionEvent(key: string, event: ConvEvent): void;
    runtimeReads: { clear(): void };
    todos: Map<string, TodoProjection>;
    publish(): void;
  };
  h.publish = () => {};
  const adapter = host.uniflo as unknown as {
    get(path: string): Promise<unknown>;
    eventsCache: Map<string, { at: number }>;
    onLiveFrame(frame: string): void;
  };
  const reads: Array<string | null> = [];
  const row = (i: number): ConvEvent => ({
    kind: "assistant_message", session: key, id: `e${i}`, pos: String(i), ts: i, text: "filler",
  });
  const plan = (i: number, step: string): ConvEvent => ({
    ...row(i), kind: "tool_call", call_id: `c${i}`, name: "functions.update_plan", input: { plan: [{ step }] },
  });
  const fixture = {
    host, agent, key, adapter, reads, row, plan,
    live(event: ConvEvent) {
      host.uniflo.invalidateSessionEventsCache(key);
      h.observeLiveSessionEvent(key, event);
    },
    page(end: number) {
      return Array.from({ length: 300 }, (_, i) => row(end - 300 + i));
    },
    async refresh(expire = false, fanout = 1) {
      reads.length = 0;
      h.runtimeReads.clear();
      if (expire) for (const entry of adapter.eventsCache.values()) entry.at = -Infinity;
      await Promise.all(Array.from({ length: fanout }, () => h.readTodos(agent)));
      return h.todos.get(key)!;
    },
  };
  adapter.get = async path => {
    const url = new URL(path, "http://127.0.0.1");
    assert.equal(url.searchParams.get("limit"), "300");
    const before = url.searchParams.get("before");
    reads.push(before);
    const end = before == null ? 3001 : Number(before);
    return { events: fixture.page(end), next_before: end > 301 ? end - 300 : null };
  };
  return fixture;
}

test("a quiet runtime scan bounds replay and shares a completed empty search across 1024 readers", async t => {
  const f = runtime(t);
  const observe = t.mock.method(TodoProjection.prototype, "observe");
  await f.refresh(false, 1024);
  assert.deepEqual(f.reads, [null, "2701", "2401", "2101", "1801", "1501", "1201", "901", "601"]);
  const observed = observe.mock.callCount();
  await f.refresh(false, 1024);
  assert.deepEqual(f.reads, [], "a still-cached head must not trigger another eight history reads");
  assert.ok(observed <= 2700, `replayed ${observed} events for only 2700 rows`);
  await f.refresh(true);
  assert.equal(f.reads.length, 9, "without a local file revision, a fresh page requires a new search");
});

test("after both caches expire, only an unchanged local transcript can skip older pages", async t => {
  const f = runtime(t);
  const dir = await mkdtemp(join(tmpdir(), "history-revision-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "rollout-history.jsonl");
  await writeFile(source, "first\n");
  f.host.uniflo.sessions = [{ key: f.key, harness: "codex", updated_at: 1, status: "idle", source }];
  await f.refresh();
  await f.refresh(true, 1024);
  assert.deepEqual(f.reads, [null], "always poll the head, skip its already checked prefix");
  f.host.uniflo.invalidateSessionEventsCache(f.key);
  await f.refresh();
  assert.equal(f.reads.length, 9, "explicit stream invalidation wins over matching file metadata");
  f.adapter.onLiveFrame('data: {"type":"lagged"}');
  await f.refresh();
  assert.equal(f.reads.length, 9);
  const replacement = join(dir, "replacement.jsonl");
  await writeFile(replacement, "other\n");
  await rename(replacement, source);
  const page = f.page;
  f.page = end => end === 601 ? [f.plan(350, "recovered")] : page(end);
  const projection = await f.refresh(true);
  assert.equal(f.reads.length, 9);
  assert.equal(projection.list?.items[0]?.content, "recovered");
});

test("failed, filtered and stalled backfills are retried even for the same head", async t => {
  for (const mode of ["error", "empty", "stalled", "partial"]) {
    const f = runtime(t);
    let fail = true;
    const get = f.adapter.get;
    f.adapter.get = async path => {
      const response = await get(path);
      if (!path.includes("before=2401")) return response;
      if (!fail) return { events: [f.plan(2200, mode)], next_before: null };
      if (mode === "error") throw new Error("temporary failure");
      if (mode === "partial") return { events: [{ ...f.plan(2200, mode), partial: true }], next_before: null };
      return { events: mode === "empty" ? [] : [f.row(2200)], next_before: "2401" };
    };
    await f.refresh();
    fail = false;
    const retried = await f.refresh(false, 256);
    assert.deepEqual(f.reads, ["2701", "2401"]);
    assert.equal(retried.list?.items[0]?.content, mode);
  }
});

test("ordered replay pairs task creation with a later result and update across page boundaries", async t => {
  const f = runtime(t);
  f.page = end => {
    if (end === 3001) return [{ ...f.row(2800), kind: "tool_call", call_id: "update", name: "TaskUpdate",
      input: { taskId: "42", status: "completed" } }];
    if (end === 2701) return [{ ...f.row(2600), kind: "tool_result", call_id: "create",
      output: "Task #42 created successfully", is_error: false }];
    if (end === 601) return [{ ...f.row(450), kind: "tool_call", call_id: "create", name: "TaskCreate",
      input: { subject: "original" } }];
    return [f.row(end - 1)];
  };
  const todo = await f.refresh();
  assert.equal(todo.list?.items[0]?.content, "original");
  assert.equal(todo.list?.items[0]?.status, "completed");
  assert.equal(todo.list?.items[0]?.id, "42");
});

test("a live plan or turn boundary arriving during history lookup wins over a late snapshot", async t => {
  for (const boundary of [false, true]) {
    const f = runtime(t, boundary ? "antigravity:history" : "codex:history");
    f.page = end => {
      if (end === 3001) return [f.row(2900)];
      f.live(boundary ? { ...f.row(3100), kind: "user_message", text: "new turn" } : f.plan(3100, "live"));
      return [f.plan(2600, "obsolete")];
    };
    const projection = await f.refresh(false, 256);
    assert.equal(projection.list?.items[0]?.content, boundary ? undefined : "live");
    assert.equal(projection.hasTurnBoundary(), boundary);
    assert.deepEqual(f.reads, [null, "2701"]);
  }
});
