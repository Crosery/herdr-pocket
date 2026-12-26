import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { SupersededSessionRead } from "../src/sessionReadPolicy.ts";
import { UNIFLO_EVENTS_CACHE_TTL_POLL_MS } from "../src/unifloEventsResilience.ts";
import { UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";

const root = "codex:session-root", successor = "codex:other", alias = "codex:session";
const cwd = "/workspace/demo";
const started = Date.now();
const prior: UnifloSession = { key: root, cwd, harness: "codex", status: "idle",
  updated_at: started + 1, started_at: started, pid: process.pid };
const next = { ...prior, key: successor, updated_at: prior.updated_at + 1 };
function line(session = root, ts = prior.updated_at): ConvEvent {
  return { session, kind: "assistant_message", text: "ready", id: String(ts), ts, pos: "1" };
}
const gone = (status: 404 | 410 = 404) => Object.assign(new Error("HTTP " + status), { status });

function fixture(t: TestContext, indexed = true) {
  const h = new Host({
    config: { name: "host", deviceId: "host", token: "fixture", server: "https://pocket.example.com" },
    autoStartUniflo: false, log() {},
  });
  t.after(() => h.stop());
  const a: Agent = { deviceId: "host", key: "host/hc:pane", localId: "pane", source: "hc", status: "idle",
    programPid: prior.pid, cwd, harness: prior.harness, sessionKey: root, isShell: false, updatedAt: started };
  const state = { roots: indexed ? [prior] : [] as UnifloSession[], hits: 0, scans: 0, hint: undefined as string | undefined };
  h.sources = ["uniflo"];
  h["agents"] = [a];
  h["publish"] = () => {};
  h.sessionHints.refreshDarwinFds = h.sessionHints.refreshLocalHint = async () => false;
  h.sessionHints.key = () => state.hint;
  h["refreshCodexScreenHint"] = () => undefined;
  const u = h.uniflo;
  u.sessions = state.roots;
  u["get"] = async path => {
    if (path.endsWith("is:root")) { state.scans++; return state.roots; }
    if (path.endsWith("is:sub")) return [];
    if (path.includes("/events?")) {
      state.hits++;
      if (decodeURIComponent(path).includes(successor)) return { events: [line(successor)] };
      throw gone();
    }
    throw new Error("unexpected lookup");
  };
  const read = () => h["handlers"]["session.events"]({ agent: a.key }, "viewer");
  return { h, u, a, state, read };
}

for (const replay of ["snapshot", "frame", "hint", "unindexed-owner"]) {
  test(replay + ": same missing revision cannot re-enter via discovery or page reads; a new PID root wins", async t => {
    const { h, u, a, state, read } = fixture(t, replay !== "unindexed-owner");
    if (replay === "hint") state.hint = root;
    const results = await Promise.all([read(), read()]);
    assert.ok(results.every(r => r.sessionKey === null));
    for (const [i, ts] of [started, prior.updated_at].entries()) {
      if (replay === "snapshot" || replay === "unindexed-owner") h["agents"] = [{ ...a }];
      if (replay === "frame") u["onLiveFrame"]({ data: { type: "event", seq: i + 1, event: line(root, ts) } });
      assert.equal((await read()).sessionKey, null);
    }
    assert.equal(state.hits, 1, "only one terminal HTTP miss");
    assert.equal(state.scans, 1, "one repair scan, not a force refresh per viewer");
    state.roots = [prior, next];
    await u.refresh();
    assert.equal((await read()).sessionKey, successor);
    assert.equal(state.hits, 2);
  });
}

test("discovery retry uses the existing polling cadence, never a permanent negative or a TTL for events", async t => {
  let now = started;
  t.mock.method(Date, "now", () => now);
  const { read, state } = fixture(t);
  await read();
  now += UNIFLO_EVENTS_CACHE_TTL_POLL_MS - 1;
  assert.equal((await read()).sessionKey, null);
  assert.equal(state.scans, 1);
  now++;
  state.roots = [next];
  assert.equal((await read()).sessionKey, successor);
  assert.equal(state.scans, 2);
});

test("a missing owner's cwd-only sibling is not a replacement; discovery gates belong to the old PID", async t => {
  const { h, a, state, read } = fixture(t);
  state.roots = [{ ...next, pid: undefined }];
  assert.equal((await read()).sessionKey, null);
  const fresh = { ...next, pid: process.pid + 1 };
  h["agents"] = [{ ...a, sessionKey: undefined, programPid: fresh.pid }];
  state.roots = [fresh];
  assert.equal((await read()).sessionKey, successor);
  assert.equal(state.scans, 2);
});

test("a clear during the 404 repair cannot redirect the pending viewer to the subsequent root", async t => {
  const { h, a, state, read } = fixture(t);
  h.uniflo.refreshForBinding = async () => {
    h["agents"] = [{ ...a, sessionClearedAt: next.updated_at, sessionKey: successor }];
  };
  await assert.rejects(read(), { code: "conflict" });
  assert.equal(state.hits, 1);
  assert.equal((await read()).sessionKey, successor);
});

function adapter(t: TestContext) {
  const u = new UnifloAdapter("https://pocket.example.com", "");
  t.after(() => u.stop());
  u.sessions = [prior];
  return u;
}

for (const status of [404, 410] as const) {
  test("indexed " + status + " fences aliases, bypass, history and background reads until a new index version", async t => {
    const u = adapter(t);
    u["named"].set(alias, prior);
    let requests = 0;
    u["get"] = async () => { requests++; throw gone(status); };
    await assert.rejects(u.events(root), { status });
    for (const key of [root, alias]) {
      await assert.rejects(u.events(key), { status });
      await assert.rejects(u.events(key, 1, "before", { bypassCache: true }), { status });
      await assert.rejects(u.events(key, 1, undefined, { priority: "background" }), { status });
    }
    u["onLiveFrame"]({ data: { type: "session", session: prior } });
    assert.equal(requests, 1);
    assert.equal(u.sessions.length, 0);
    u["onLiveFrame"]({ data: { type: "session", session: { ...prior, updated_at: next.updated_at } } });
    u["get"] = async () => ({ events: [line()] });
    assert.equal((await u.events(root)).events.length, 1);
    assert.equal(u["namedSession"](alias)?.key, root);
  });
}

test("only a newer exact content watermark releases a miss; usage, old replay and time-less frames are inert", async t => {
  const u = adapter(t);
  const received: (ConvEvent | null)[] = [];
  u["refreshSoon"] = () => {};
  const post = (event: unknown) => u["onLiveFrame"]({ data: { type: "event", event } });
  const recent = next.updated_at;
  post(line(root, recent));
  u.onEvents(root, e => received.push(e));
  u["get"] = async () => { throw gone(); };
  await assert.rejects(u.events(root), { status: 404 });
  post({ ...line(), ts: undefined });
  post(line(root, recent));
  post({ ...line(root, recent + 1), kind: "usage" });
  assert.deepEqual(received, []);
  u["get"] = async () => ({ events: [line(root, recent + 1)] });
  await assert.rejects(u.events(root), { status: 404 });
  post(line(root, recent + 1));
  assert.equal(received.length, 1);
  assert.equal((await u.events(root)).events.length, 1);
});

for (const evidence of ["indexed revision", "successful head"]) {
  test("late history 404 cannot discard a newer " + evidence, async t => {
    const u = adapter(t);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    u["get"] = async path => {
      if (path.includes("before=")) { await gate; throw gone(); }
      return { events: [line(root, next.updated_at)] };
    };
    const page = u.events(root, 1, "pending");
    if (evidence === "indexed revision") {
      u["onLiveFrame"]({ data: { type: "session", session: { ...prior, updated_at: next.updated_at } } });
    } else {
      await u.events(root);
    }
    release();
    await assert.rejects(page, SupersededSessionRead);
    assert.equal(u.sessions[0]?.key, root);
    assert.equal((await u.events(root)).events.length, 1);
  });
}

test("a missing root revokes grants to live children, including across a same-key recreation", async t => {
  const u = adapter(t);
  const sub = { ...prior, key: "codex:child", parent: root };
  let valid: (() => boolean) | undefined;
  u["get"] = async path => path.includes("events?") ? Promise.reject(gone()) : sub;
  assert.ok(await u.descends(sub.key, root, proof => { valid = proof; }));
  assert.equal(valid?.(), true);
  await assert.rejects(u.events(root), { status: 404 });
  assert.equal(valid?.(), false);
  assert.equal(await u.descends(sub.key, root), false);
  assert.equal(u.allowsListedChild(root, sub), false);
  u["onLiveFrame"]({ data: { type: "session", session: { ...prior, started_at: next.updated_at, updated_at: next.updated_at } } });
  assert.equal(valid?.(), false);
  assert.equal(await u.descends(sub.key, root), true);
});

test("a child miss cannot clear its parent or a sibling with the same key prefix", async t => {
  const u = adapter(t);
  const sub = { ...prior, key: root + ":child", parent: root };
  const sibling = { ...sub, key: sub.key + "-next" };
  for (const session of [sub, sibling]) u["onLiveFrame"]({ data: { type: "session", session } });
  let hits = 0;
  u["get"] = async path => {
    hits++;
    const key = decodeURIComponent(path.split("/")[3]!);
    if (key === sub.key) throw gone(410);
    return { events: [line(key)] };
  };
  await assert.rejects(u.events(sub.key), { status: 410 });
  await assert.rejects(u.events(sub.key), { status: 410 });
  assert.equal(hits, 1);
  assert.ok(u.allowsListedChild(root, sibling));
  assert.ok(!u.allowsListedChild(root, sub));
  for (const key of [root, sibling.key]) assert.equal((await u.events(key)).events[0]?.session, key);
});

test("a stale metadata lookup cannot repopulate a tombstone; an exact updated record can recover", async t => {
  const u = adapter(t);
  u.discardMissingSession(root);
  let entry = prior;
  u["get"] = async path => path.includes("events?") ? { events: [line(root, entry.updated_at)] } : entry;
  assert.equal(await u.getSessionMeta(root), null);
  assert.equal(u["named"].has(root), false);
  entry = { ...prior, updated_at: next.updated_at };
  assert.equal((await u.info(root)).key, root);
  assert.equal((await u.events(root)).events[0]?.ts, next.updated_at);
});

test("a revision A → B → A cannot make a delayed HTTP miss current again", async t => {
  const u = adapter(t);
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  u["get"] = async () => { await gate; throw gone(); };
  const pending = u.events(root, 1, "before");
  for (const entry of [{ ...prior, updated_at: next.updated_at }, prior]) {
    u["onLiveFrame"]({ data: { type: "session", session: entry } });
  }
  release();
  await assert.rejects(pending, SupersededSessionRead);
  assert.equal(u.sessions[0]?.key, root);
});

test("recovery while a negative reply is in transit revokes that reply before host unbind", async t => {
  const { a, u, h, read } = fixture(t);
  u.discardMissingSession(root);
  const failed = u.events.bind(u);
  u.events = async (...args) => {
    try { return await failed(...args); }
    catch (err) {
      u["onLiveFrame"]({ data: { type: "session", session: { ...prior, updated_at: next.updated_at } } });
      throw err;
    }
  };
  await assert.rejects(read(), { code: "conflict" });
  assert.equal(h["agents"][0], a);
  assert.equal(u.sessions[0]?.updated_at, next.updated_at);
});

test("a short-id miss is not evidence against its long-id owner and can recover on a newer resolution", async t => {
  const u = adapter(t);
  u["named"].set(alias, prior);
  u["get"] = async path => {
    if (decodeURIComponent(path).includes(alias + "/events?")) throw gone(410);
    return { events: [line()] };
  };
  await assert.rejects(u.events(alias), { status: 410 });
  assert.equal((await u.events(root)).events.length, 1);
  assert.equal(await u.getSessionMeta(alias), null, "a stale cached prefix is not a fresh resolution");
  u["onLiveFrame"]({ data: { type: "session", session: { ...prior, updated_at: next.updated_at } } });
  assert.equal(u["namedSession"](alias)?.key, root);
});

test("the most recent raw diagnostic status wins for a key that has no index or owner", async t => {
  const u = adapter(t);
  u.sessions = [];
  for (const status of [404, 410, 503]) {
    u["get"] = async () => { throw Object.assign(new Error("HTTP " + status), { status }); };
    await assert.rejects(u.events(root), { status });
  }
});

test("missing-status classification honors typed transport facts before incidental message text", async t => {
  const u = adapter(t);
  u["get"] = async () => { throw Object.assign(new Error("proxy HTTP 404"), { status: 503 }); };
  await assert.rejects(u.events(root), { status: 503 });
  assert.equal(u.sessions[0]?.key, root);
  u["get"] = async () => { throw new Error("HTTP 410: Gone"); };
  await assert.rejects(u.events(root), { status: 410 });
  assert.equal(u.sessions.length, 0);
});
