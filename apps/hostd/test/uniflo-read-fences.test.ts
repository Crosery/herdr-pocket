import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { EVENTS_FAILURE_COOLDOWN_MAX_MS, EVENTS_FAILURE_COOLDOWN_THRESHOLD, UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";
import { SupersededSessionRead } from "../src/sessionReadPolicy.ts";

const root = "codex:root";
const sibling = "codex:sibling";
const child = root + ":branch";
const cwd = "/workspace/demo";

function adapter(t: TestContext, get: (path: string) => Promise<unknown> = async () => { throw new Error("no HTTP expected"); }) {
  const u = new UnifloAdapter("https://pocket.example.com", "");
  u["get"] = get;
  t.after(() => u.stop());
  return u;
}

function session(key: string, started_at = Date.now()): UnifloSession {
  return { key, harness: "codex", cwd, started_at, updated_at: started_at, status: "idle" };
}

function agent(localId: string, sessionKey?: string): Agent {
  return { key: "host/hc:" + localId, localId, deviceId: "host", harness: "codex", source: "hc",
    cwd, sessionKey, isShell: false, status: "idle", updatedAt: Date.now() };
}

function line(id: number, key = root): ConvEvent {
  return { kind: "assistant_message", id: "reply-" + id, pos: String(id), ts: id, text: "answer " + id, session: key };
}
function frame(u: UnifloAdapter, data: unknown) {
  u["onLiveFrame"]("data: " + JSON.stringify(data));
}
function gate() {
  let open!: () => void;
  const waiting = new Promise<void>(r => { open = r; });
  return { waiting, open };
}

test("a narrow stream read and wider viewer coalesce before dispatch, slicing at each caller's own cursor", async t => {
  const all = [line(1), line(2), line(3)];
  const reads: number[] = [];
  const u = adapter(t, async path => {
    const limit = Number(new URL(path, u.baseUrl).searchParams.get("limit"));
    reads.push(limit);
    return { events: all.slice(-limit), next_before: limit < all.length ? String(all.length - limit) : null };
  });
  const [narrow, wide, same] = await Promise.all([u.events(root, 1), u.events(root, all.length), u.events(root, 1)]);
  assert.deepEqual(reads, [all.length]);
  assert.deepEqual(narrow, same);
  assert.deepEqual(narrow.events.map(e => e.id), [all.at(-1)!.id]);
  assert.equal(narrow.more, true);
  assert.ok(narrow.nextBefore);
  assert.deepEqual(wide.events.map(e => e.id), all.map(e => e.id));
  assert.equal(wide.more, false);
});

test("a failed historical cursor and a failing tail cannot impose cooldown on each other or the next cursor", async t => {
  const reads: string[] = [];
  const u = adapter(t, async path => {
    const cursor = new URL(path, u.baseUrl).searchParams.get("before") || "head";
    reads.push(cursor);
    if (cursor !== "valid") throw Object.assign(new Error("upstream unavailable"), { status: 503 });
    return { events: [line(1)], next_before: null };
  });
  for (const before of ["broken", undefined]) {
    for (let i = 0; i < EVENTS_FAILURE_COOLDOWN_THRESHOLD; i++) {
      await assert.rejects(u.events(root, 1, before), /upstream unavailable/);
    }
    await assert.rejects(u.events(root, 1, before), /cooldown/);
  }
  assert.equal((await u.events(root, 1, "valid")).events.length, 1);
  assert.equal(reads.length, EVENTS_FAILURE_COOLDOWN_THRESHOLD * 2 + 1);
});

test("an obsolete HTTP miss cannot clear an advanced live revision or its fresh watermark", async t => {
  const release = gate();
  let reads = 0;
  const u = adapter(t, async () => {
    if (++reads === 1) { await release.waiting; throw new Error("HTTP 404"); }
    return { events: [line(2)] };
  });
  u.sessions = [session(root)];
  const late = u.events(root);
  frame(u, { type: "event", event: line(2) });
  const fresh = await u.events(root);
  release.open();
  await assert.rejects(late, SupersededSessionRead);
  assert.equal(u.sessions[0]?.key, root);
  assert.equal(u.getSessionCausalWatermark(root)?.baselineEventId, line(2).id);
  assert.deepEqual(await u.events(root), fresh);
  assert.equal(reads, 2);
});

test("a terminal miss removes cached/late historical pages, negative-guards that revision, then accepts a changed index", async t => {
  const prior = session(root);
  let revision = prior;
  const release = gate();
  let reads = 0;
  const u = adapter(t, async path => {
    if (path.endsWith("is:root")) return [revision];
    if (path.endsWith("is:sub")) return [];
    const cursor = new URL(path, u.baseUrl).searchParams.get("before");
    if (!cursor) throw new Error("HTTP 410");
    const order = ++reads;
    if (cursor === "slow" && order === 2) await release.waiting;
    return { events: [line(order)] };
  });
  u.sessions = [prior];
  u["named"].set("alias", prior);
  await u.events(root, 1, "cached");
  const late = u.events(root, 1, "slow");
  await assert.rejects(u.events(root), /410/);
  await u.refresh();
  assert.deepEqual(u.sessions, []);
  assert.equal(u["named"].size, 0);
  assert.equal(u.enrich([agent("pane")], new Map(), new Map([["host/hc:pane", root]]))[0]?.sessionKey, undefined);
  revision = { ...prior, updated_at: prior.updated_at + 1 };
  await u.refresh();
  assert.deepEqual(u.sessions, [revision]);
  release.open();
  await late;
  await u.events(root, 1, "cached");
  await u.events(root, 1, "slow");
  assert.equal(reads, 4);
});

test("a stale explicit process hint cannot suppress a new, positively identified PID owner", t => {
  const u = adapter(t);
  const a = agent("viewer");
  const pid = 1;
  u.sessions = [session(root), { ...session(sibling), pid }];
  u.discardMissingSession(root);
  const [fresh] = u.enrich([a], new Map([[a.key, pid]]), new Map([[a.key, root]]));
  assert.equal(fresh?.sessionKey, sibling);
});

test("same cwd matching reserves sibling claims and exact starts, never guesses from timestamp ties or a child", t => {
  const u = adapter(t);
  const a = agent("first");
  const b = agent("second");
  const at = Date.now();
  const one = session(root, at);
  const two = session(sibling, at);
  const sub = { ...session(child, at), parent: root };
  for (const order of [[a, b], [b, a]]) {
    u.sessions = [two, sub, one];
    const claimed = order.map(x => x === a ? { ...a, sessionKey: root } : x);
    const get = (rows: Agent[], x: Agent) => rows.find(r => r.key === x.key)?.sessionKey;
    const pinned = u.enrich(claimed, new Map());
    assert.equal(get(pinned, a), root);
    assert.equal(get(pinned, b), sibling);
    const sameStart = new Map(order.map(x => [x.key, at]));
    assert.ok(u.enrich(order, new Map(), undefined, sameStart).every(x => !x.sessionKey));
    // More candidates than live peers. The exact unique start cannot be resolved by sorted 1:1 matching.
    u.sessions = [{ ...two, started_at: at + 1 }, sub, one, { ...two, key: "codex:other", started_at: at + 2 }];
    const result = u.enrich(order, new Map(), undefined, new Map([[a.key, at], [b.key, at + 1]]));
    assert.equal(get(result, a), root);
    assert.equal(get(result, b), sibling);
  }
});

test("a background named-session sweep cannot hold an on-demand root bind open", async t => {
  const started = gate();
  const release = gate();
  const named = session(sibling);
  const u = adapter(t, async path => {
    if (path.endsWith("is:root")) return [session(root)];
    if (path.endsWith("is:sub")) return [];
    started.open(); await release.waiting; return named;
  });
  u["named"].set("alias", named);
  const all = u.refresh();
  let bound = false;
  const ready = u.refreshForBinding().then(() => { bound = true; });
  await started.waiting;
  await setImmediate();
  release.open();
  assert.equal(bound, true);
  assert.equal(u.sessions[0]?.key, root);
  await Promise.all([all, ready]);
});

test("simultaneous ancestry checks coalesce by child AND parent, reject an alias substitution and cycles", async t => {
  const requests: string[] = [];
  const u = adapter(t, async path => {
    const key = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
    requests.push(key);
    if (key === child) return { ...session(child), parent: root };
    if (key === sibling) return { ...session(key), parent: key };
    return { ...session(sibling), parent: root };
  });
  assert.deepEqual(await Promise.all([u.descends(child, root), u.descends(child, root), u.descends(child, sibling)]), [true, true, false]);
  assert.equal(requests.filter(x => x === child).length, 2);
  assert.equal(await u.descends(sibling, root), false);
  assert.equal(requests.filter(x => x === sibling).length, 1);
  assert.equal(await u.descends("codex:other", root), false);
});

test("a single SSE cursor miss never puts the whole host on a five minute backoff", async t => {
  const u = adapter(t);
  const controller = new AbortController();
  const initial = u["liveBackoff"];
  const first = gate();
  u["lastStreamSeq"] = 1;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.match(url, /since=1$/);
    return new Response("", { status: 404 });
  });
  u.onStreamDisconnected = first.open;
  const watching = u["watch"](controller.signal);
  await first.waiting;
  try {
    assert.equal(u["lastStreamSeq"], 0);
    assert.equal(u["liveBackoff"], initial);
  } finally {
    controller.abort();
    await watching;
  }
  assert.ok(u["liveBackoff"] <= EVENTS_FAILURE_COOLDOWN_MAX_MS);
});

test("hello advertises a future head before replay: deliver backlog in order, fence duplicates and reset on restart", t => {
  const u = adapter(t);
  const seen: string[] = [];
  u.onEvents(root, e => { if (e) seen.push(e.id); });
  frame(u, { type: "hello", seq: 1 });
  frame(u, { type: "hello", seq: 3 });
  for (const seq of [2, 3, 2, 3]) frame(u, { type: "event", seq, event: line(seq) });
  assert.deepEqual(seen, [line(2).id, line(3).id]);
  frame(u, { type: "hello", seq: 0 });
  frame(u, { type: "event", seq: 1, event: line(1) });
  assert.equal(seen.at(-1), line(1).id);
});

test("mixed parent and child content cannot enter the wrong cache, watermark, or stream alias", async t => {
  const u = adapter(t, async () => ({ events: [line(1), line(2, child)] }));
  const page = await u.events(root);
  assert.deepEqual(page.events.map(e => e.id), [line(1).id]);
  assert.equal(u.getSessionCausalWatermark(root)?.baselineEventId, line(1).id);
  assert.equal(u.belongsToSession(root, child), false);
  u["named"].set("alias", session(root));
  assert.equal(u.belongsToSession("alias", root), true);
  assert.equal(u.belongsToSession("alias", child), false);
});

test("only adjacent local command replies share identity; unrelated intervening content forms a barrier", t => {
  const u = adapter(t);
  const events: ConvEvent[] = [];
  u.onEvents(root, e => { if (e) events.push(e); });
  const echo = (id: string, text: string) => frame(u, {
    type: "event", event: { session: root, id, ts: 1, kind: "user_message", text },
  });
  echo("old", "<command-name>/cost</command-name>");
  frame(u, { type: "event", event: line(1) });
  echo("result", "<local-command-stdout>done</local-command-stdout>");
  assert.equal(events.at(-1)?.id, "result");
  echo("new", "<command-name>/cost</command-name>");
  echo("out", "<local-command-stdout>done</local-command-stdout>");
  assert.equal(events.at(-1)?.id, "new");
});

test("a weak previous cwd claim cannot outrank exact live title and process start", t => {
  const u = adapter(t);
  const agentNow = { ...agent("restart"), programPid: 1 };
  const previous = new Map([[agentNow.key, { ...agentNow, sessionKey: root }]]);
  const born = Date.now();
  const fresh = { ...session(sibling, born), title: "new owner session title" };
  const stale = { ...session(root, born - 1), title: "previous owner's session" };
  for (const rows of [[fresh, stale], [stale, fresh]]) {
    u.sessions = rows;
    const bind = (title?: string) => u.enrich([agentNow], new Map([[agentNow.key, agentNow.programPid]]),
      new Map(), new Map([[agentNow.key, born]]), title ? new Map([[agentNow.key, title]]) : new Map(),
      undefined, undefined, previous)[0]?.sessionKey;
    assert.equal(bind(fresh.title), sibling);
    assert.equal(bind(), sibling);
  }
});
