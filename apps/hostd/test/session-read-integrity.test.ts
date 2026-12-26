import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Agent, ClientFrame, ConvEvent } from "@herdr-pocket/protocol";
import { Host, classifyRpcHandlerError } from "../src/host.ts";
import { SessionReadFailure } from "../src/sessionRpc.ts";
import { type UnifloSession } from "../src/uniflo.ts";

const root = "codex:primary";
const child = root + ":worker";
const replacement = "codex:replacement";

function gate() {
  let open!: () => void;
  const waiting = new Promise<void>(r => { open = r; });
  return { open, waiting };
}

function agent(localId = "primary", pid = 1, sessionKey: string | undefined = root): Agent {
  return { deviceId: "host", key: "host/hc:" + localId, source: "hc", harness: "codex",
    status: "idle", localId, programPid: pid, sessionKey, updatedAt: Date.now(), isShell: false };
}

function event(session: string, text: string, id = "reply"): ConvEvent {
  return { kind: "assistant_message", ts: 1, pos: "1", session, id, text };
}

const page = (...events: ConvEvent[]) => ({ events, more: false, nextBefore: null });

function fixture(t: TestContext) {
  const h = new Host({ config: { server: "https://pocket.example.com", token: "fixture", deviceId: "host", name: "host" }, log() {} });
  const a = agent();
  h["agents"] = [a];
  h["publish"] = () => {};
  const frames: ClientFrame[] = [];
  const listeners = new Map<string, (e: ConvEvent | null) => void>();
  const queries: string[] = [];
  h.uniflo.onEvents = (key, fn) => {
    listeners.set(key, fn);
    return () => listeners.delete(key);
  };
  h.uniflo.descends = async (key, parent) => key === child && parent === root;
  h.uniflo.events = async key => { queries.push(key); return page(event(key, "initial")); };
  h.sessionHints.refreshLocalHint = async () => false;
  h.sessionHints.refreshDarwinFds = async () => false;
  h.sessionHints.key = () => undefined;
  h.uniflo.refresh = async () => {};
  const subscribe = (id: string, sub?: string) => h["handleStreamSubscribe"]({
    type: "stream_subscribe", stream: "session", id, from: "viewer", params: { agent: a.key, sub },
  }, f => { frames.push(f); });
  const read = (sub?: string, before?: string) => h["handlers"]["session.events"]({ agent: a.key, sub, before }, "viewer");
  const rotate = (next: Agent) => {
    const old = h["agents"];
    h["agents"] = [next];
    h["reconcileStreams"](old, [next]);
  };
  t.after(() => { h.stop(); });
  return { h, a, frames, listeners, read, rotate, queries, subscribe };
}

for (const status of [404, 410]) {
  test("terminal miss " + status + " clears only the stale owner, refreshes and retries a new root once", async t => {
    const { h, a, read, queries } = fixture(t);
    h.sources = ["uniflo"];
    let refreshes = 0;
    h.uniflo.refresh = async () => {
      refreshes++;
      assert.equal(h["agents"][0]?.sessionKey, undefined);
      h.uniflo.sessions = [{ key: replacement, harness: a.harness, pid: a.programPid, updated_at: Date.now(), status: "idle" }];
    };
    h.uniflo.events = async key => {
      queries.push(key);
      if (key === root) throw Object.assign(new Error("gone"), { status });
      return page(event(key, "fresh"));
    };
    const results = await Promise.all([read(), read()]);
    assert.deepEqual(queries, [root, replacement]);
    assert.equal(refreshes, 1);
    assert.equal(results[0]?.sessionKey, replacement);
    assert.deepEqual(results[0], results[1]);
    assert.equal(h["agents"][0]?.sessionKey, replacement);
  });

  test("missing child " + status + " never detaches parent; a missing root never reuses a history cursor", async t => {
    const { h, read, queries } = fixture(t);
    h.uniflo.events = async key => { queries.push(key); throw new Error("HTTP " + status); };
    await assert.rejects(read(child), { code: "not_found" });
    assert.equal(h["agents"][0]?.sessionKey, root);
    await assert.rejects(read(undefined, "before"), { code: "not_found" });
    assert.equal(h["agents"][0]?.sessionKey, undefined);
    assert.equal((await read()).sessionKey, null);
    assert.deepEqual(queries, [child, root]);
  });
}

test("a pending child ownership check cannot authorize reads after parent rotation", async t => {
  const { h, read, queries, a, rotate } = fixture(t);
  const check = gate();
  h.uniflo.descends = async () => { await check.waiting; return true; };
  const operation = read(child);
  rotate({ ...a, sessionKey: replacement });
  check.open();
  await assert.rejects(operation, { code: "conflict" });
  assert.deepEqual(queries, []);
});

for (const late of ["success", "gone"] as const) {
  test("late " + late + " from a former process cannot change or leak into its successor", async t => {
    const { h, a, read, rotate } = fixture(t);
    const started = gate();
    const done = gate();
    h.uniflo.events = async key => {
      started.open(); await done.waiting;
      if (late === "gone") throw new Error("HTTP 410");
      return page(event(key, "outdated"));
    };
    const operation = read();
    await started.waiting;
    rotate({ ...a, programPid: a.programPid! + 1, sessionKey: replacement });
    done.open();
    await assert.rejects(operation, { code: "conflict" });
    assert.equal(h["agents"][0]?.sessionKey, replacement);
  });
}

test("child stream is pinned and closed on parent rotation, while the root rebinds in place", async t => {
  const { a, listeners, queries, rotate, subscribe, frames } = fixture(t);
  await subscribe("child", child);
  await subscribe("root");
  await setImmediate();
  const late = listeners.get(child)!;
  assert.ok(late);
  late(event(root, "wrong owner"));
  rotate({ ...a, sessionKey: replacement });
  late(event(child, "late child"));
  await setImmediate();
  assert.deepEqual(queries, [child, root, replacement]);
  assert.equal(listeners.has(child), false);
  const forChild = frames.filter(f => "id" in f && f.id === "child");
  assert.ok(forChild.some(f => f.type === "stream_open" && f.error?.code === "conflict"));
  assert.deepEqual(forChild.filter(f => f.type === "stream_event").map(f => f.event), [
    { kind: "session", at: (forChild.find(f => f.type === "stream_event")?.event as { at: number }).at,
      event: event(child, "initial") },
  ]);
  assert.ok(frames.some(f => f.type === "stream_event" && f.id === "root" &&
    (f.event as { kind: string }).kind === "session_replace"));
});

test("pushed reply with same id, length, prefix, middle and suffix but changed body is not lost", async t => {
  const { listeners, frames, subscribe } = fixture(t);
  await subscribe("stream");
  await setImmediate();
  const live = listeners.get(root)!;
  const prefix = "first paragraph ".repeat(8);
  const tail = "last paragraph ".repeat(24);
  for (const token of ["A", "A", "B"]) live(event(root, prefix + token + tail));
  assert.equal(frames.filter(f => f.type === "stream_event").length, 3);
});

test("mixed upstream pages never project child rows into a parent or interpret foreign data as a wipe", async t => {
  const { h, read } = fixture(t);
  h.uniflo.events = async () => page(event(child, "child"), event(root, "root"));
  assert.deepEqual((await read()).events.map(e => e.session), [root]);
  assert.deepEqual((await read(child)).events.map(e => e.session), [child]);
  h.uniflo.events = async () => page(event(child, "only a child"));
  await assert.rejects(read(), { code: "conflict" });
});

test("transient failures never become a fake empty thread or evict ownership; report once per failed head", async t => {
  const { h, read } = fixture(t);
  h.uniflo.events = async () => { throw new Error("uniflo request timed out"); };
  const results = await Promise.allSettled([read(), read(), read()]);
  const failures = results.map(r => {
    assert.equal(r.status, "rejected");
    assert.ok(r.reason instanceof SessionReadFailure);
    assert.equal(classifyRpcHandlerError(r.reason).code, "timeout");
    return r.reason;
  });
  assert.equal(failures.filter(f => !f.duplicate).length, 1);
  assert.equal(h["agents"][0]?.sessionKey, root);
});

test("concurrent bind forces every requested PID, joins only like owners, and includes late arrivals", async t => {
  const { h } = fixture(t);
  const [first, second, last] = ["first", "second", "last"].map((label, index) => ({ ...agent(label, index + 1), sessionKey: undefined })) as [Agent, Agent, Agent];
  h["agents"] = [first, second, last];
  h.sources = ["uniflo"];
  const forced: number[][] = [];
  const started = gate();
  const done = gate();
  const sessions = new Map<number, UnifloSession>();
  h.sessionHints.refreshDarwinFds = async (targets, options) => {
    if (!options?.force) return false;
    forced.push(targets.map(x => x.pid));
    started.open(); await done.waiting;
    for (const target of targets) sessions.set(target.pid, {
      key: "codex:owner-" + target.pid, pid: target.pid, harness: "codex", updated_at: Date.now(), status: "idle",
    });
    h.uniflo.sessions = [...sessions.values()];
    return true;
  };
  const bind = (a: Agent) => h["sessionOf"](a.key, undefined);
  const wave = [bind(first), bind(second), bind(first)];
  await started.waiting;
  wave.push(bind(last));
  done.open();
  assert.deepEqual(await Promise.all(wave), [first, second, first, last].map(a => "codex:owner-" + a.programPid));
  assert.deepEqual(forced, [[first.programPid, second.programPid], [last.programPid]]);
});

for (const result of ["ok", "gone"] as const) {
  test("reset fences new and in-flight reads before the next publish: " + result, async t => {
    const { h, a, read, queries, subscribe, listeners, frames } = fixture(t);
    h.uniflo.triggerRefreshSoon = () => {};
    h["scheduleResetRefresh"] = () => {};
    h["selfByKey"].set(a.key, a);
    await subscribe("parent");
    await subscribe("worker", child);
    await setImmediate();
    const started = gate(), release = gate();
    h.uniflo.events = async key => {
      queries.push(key);
      started.open();
      await release.waiting;
      if (result === "gone") throw new Error("HTTP 410");
      return page(event(key, "before reset"));
    };
    const pending = read();
    await started.waiting;
    const at = Date.now();
    h["handleSessionReset"](a, "/clear", at);
    const next = read();
    release.open();
    await assert.rejects(pending, { code: "conflict" });
    assert.equal((await next).sessionKey, null);
    assert.equal(h["agents"][0]?.sessionClearedAt, at);
    assert.equal(h["selfByKey"].get(a.key)?.sessionKey, undefined);
    assert.equal(a.sessionKey, root, "old owner's identity cannot be mutated");
    assert.deepEqual(queries, [root, child, root]);
    assert.equal(listeners.size, 0);
    assert.ok(frames.some(f => f.type === "stream_event" && f.id === "parent" && (f.event as { kind: string }).kind === "session_cleared"));
    assert.ok(frames.some(f => f.type === "stream_open" && f.id === "worker" && f.error?.code === "conflict"));
  });
}

test("an invalidated RPC head cannot absorb the next viewer's re-read", async t => {
  const { h, read, queries } = fixture(t);
  const started = gate(), release = gate();
  h.uniflo.events = async key => {
    queries.push(key);
    if (queries.length === 1) {
      started.open(); await release.waiting;
      return page(event(key, "old"));
    }
    return page(event(key, "current"));
  };
  const old = read();
  await started.waiting;
  h.uniflo.invalidateSessionEventsCache(root);
  const current = read();
  await setImmediate();
  release.open();
  const [first, second] = await Promise.allSettled([old, current]);
  assert.deepEqual(queries, [root, root]);
  assert.equal(second.status, "fulfilled");
  assert.deepEqual(second.value.events, [event(root, "current")]);
  if (first.status === "fulfilled") assert.deepEqual(first.value.events, second.value.events);
  else assert.equal(first.reason.code, "conflict");
});

for (const phase of ["empty", "rewind"] as const) {
  test("a delayed " + phase + " cannot replace a newer live frame", async t => {
    const { h, subscribe, listeners, frames } = fixture(t);
    await subscribe("root");
    await setImmediate();
    const started = gate(), release = gate();
    const live = listeners.get(root)!;
    const fresh = event(root, "live", "second");
    let polls = 0;
    h.uniflo.events = async () => {
      if (++polls === 1 && phase === "rewind") {
        return { events: [{ ...event(root, "before", "past"), pos: "0" }], more: true, nextBefore: "start" };
      }
      if (polls === (phase === "empty" ? 1 : 2)) {
        started.open(); await release.waiting;
        return page();
      }
      return page(event(root, "initial"), fresh);
    };
    live(null);
    await started.waiting;
    live(fresh);
    release.open();
    await setImmediate();
    const data = frames.filter(f => f.type === "stream_event").map(f => (f.event as { kind: string }).kind);
    assert.deepEqual(data, ["session", "session"]);
  });
}

test("reparenting an intermediate link revokes past stream and RPC grants even after a return to the old root", async t => {
  const { h, subscribe, listeners, frames, read } = fixture(t);
  const middle = root + ":lead";
  let parent = root;
  const row = (key: string, parent: string): UnifloSession => ({ key, parent, harness: "codex", status: "idle", updated_at: Date.now() });
  h.uniflo.descends = Object.getPrototypeOf(h.uniflo).descends;
  h.uniflo["get"] = async path => {
    const key = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
    return row(key, key === child ? middle : parent);
  };
  h.uniflo["recordChildSession"](row(child, middle));
  h.uniflo["recordChildSession"](row(middle, root));
  await subscribe("worker", child);
  await setImmediate();
  const live = listeners.get(child)!;
  const started = gate(), release = gate();
  h.uniflo.events = async key => {
    started.open(); await release.waiting;
    return page(event(key, "stale"));
  };
  const pending = read(child);
  await started.waiting;
  for (parent of [replacement, root]) {
    h.uniflo["recordChildSession"](row(middle, parent));
    live(event(child, "wrong branch", parent));
  }
  release.open();
  await assert.rejects(pending, { code: "conflict" });
  assert.equal(listeners.has(child), false);
  assert.equal(frames.filter(f => f.type === "stream_event").length, 1);
  assert.ok(frames.some(f => f.type === "stream_open" && f.error?.code === "conflict"));
  assert.equal((await read(child)).sessionKey, child, "fresh proof can authorize a new call");
});

test("a resumed child with its own terminal owns foreground progress, not the parent's terminal", t => {
  const { h, a } = fixture(t);
  const worker = agent("worker", a.programPid! + 1, child);
  h["agents"].push(worker);
  h.uniflo["recordChildSession"]({ key: child, parent: root, harness: "codex", status: "idle", updated_at: Date.now() });
  h["observeLiveSessionEvent"](child, { ...event(child, "new turn"), kind: "user_message", text: "new turn" });
  assert.deepEqual([...h["foregroundTurnActiveByAgent"].keys()], [worker.key]);
});

test("local thread inspection cannot return a previous owner's page after rotation", async t => {
  const { h, a, rotate } = fixture(t);
  const started = gate(), release = gate();
  h.uniflo.events = async key => {
    started.open(); await release.waiting;
    return page(event(key, "outdated"));
  };
  const read = h["handleReadThreadControl"]({ target: a.key });
  await started.waiting;
  rotate({ ...a, sessionKey: replacement });
  release.open();
  await assert.rejects(read, /THREAD_SESSION_ROTATED/);
});

test("even a previously cached child listing cannot keep a reparented worker", async t => {
  const { h, a } = fixture(t);
  const record = { key: child, parent: root, harness: "codex", status: "idle" as const, updated_at: Date.now() };
  h.uniflo["recordChildSession"](record);
  const session = h.uniflo["toSubSession"](record, root);
  h.uniflo.children = async () => [session];
  const list = () => h["handlers"]["session.children"]({ agent: a.key }, "viewer");
  assert.deepEqual((await list()).sessions.map(s => s.key), [child]);
  h.uniflo["recordChildSession"]({ ...record, parent: replacement });
  assert.deepEqual((await list()).sessions, []);
});
