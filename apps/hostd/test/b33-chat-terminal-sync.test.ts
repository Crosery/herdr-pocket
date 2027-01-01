import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Agent, ClientFrame, ConvEvent } from "@herdr-pocket/protocol";
import { Host, classifyRpcHandlerError } from "../src/host.ts";
import { SessionRpcReader } from "../src/sessionRpc.ts";
import { sessionOwner } from "../src/sessionReadPolicy.ts";
import { SessionDropGraceTracker } from "../src/sessionStreamGrace.ts";
import { argvSessionId } from "../src/sessionhint.ts";
import { UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";

const S1 = "codex:session-11111111-1111-4111-8111-111111111111";
const S2 = "codex:session-22222222-2222-4222-8222-222222222222";
const PI_OLD = "pi:aaaa1111-1111-4111-8111-111111111111";
const PI_NEW = "pi:bbbb2222-2222-4222-8222-222222222222";
/** Guard timeout (ms) for deterministic in-process async state waits. */
const CONDITION_TIMEOUT_MS = 2_000;

async function waitCondition(check: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + CONDITION_TIMEOUT_MS;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    deviceId: "host",
    key: "host/hc:t1",
    source: "hc",
    harness: "codex",
    status: "idle",
    localId: "t1",
    programPid: 4200,
    sessionKey: S1,
    updatedAt: Date.now(),
    isShell: false,
    ...overrides,
  };
}

function makeEvent(session: string, id: string, text: string): ConvEvent {
  return { kind: "assistant_message", ts: 1000, pos: "1", session, id, text };
}

function createHostFixture(t: TestContext, initial: Agent) {
  const h = new Host({
    config: { server: "https://pocket.example.com", token: "fixture", deviceId: "host", name: "host" },
    log() {},
  });
  h["agents"] = [initial];
  h["publish"] = () => {};
  h.sources = ["uniflo"];
  const frames: ClientFrame[] = [];
  h.uniflo.onEvents = () => () => {};
  h.uniflo.events = async (key) => ({ events: [makeEvent(key, `ev-${key}`, `hello ${key}`)], more: false, nextBefore: null });
  h.sessionHints.refreshLocalHint = async () => false;
  h.sessionHints.refreshDarwinFds = async () => false;
  h.sessionHints.key = () => undefined;
  h.uniflo.refresh = async () => {};
  t.after(() => h.stop());
  return { h, frames };
}

test("b33: non-clear same-PID session rotation emits session_replace(rotate) without false session_cleared", async (t) => {
  const a1 = makeAgent({ sessionKey: S1, programPid: 4200 });
  const { h, frames } = createHostFixture(t, a1);

  h["handleStreamSubscribe"](
    { type: "stream_subscribe", stream: "session", id: "sub-rot", from: "viewer", params: { agent: a1.key } },
    (f) => frames.push(f),
  );
  await waitCondition(() => frames.some((f) => f.type === "stream_open"), "initial stream_open");
  frames.length = 0;

  // Same live PID rotates from S1 -> S2 without any /clear (`sessionClearedAt` is undefined).
  const a2 = makeAgent({ sessionKey: S2, programPid: 4200, updatedAt: Date.now() + 100 });
  const prev = h["agents"];
  h["agents"] = [a2];
  h["reconcileStreams"](prev, [a2]);
  await waitCondition(
    () => frames.some((f) => f.type === "stream_event" && (f.event as { kind?: string })?.kind === "session_replace"),
    "session_replace(rotate)",
  );

  const clearedFrames = frames.filter(
    (f) => f.type === "stream_event" && (f.event as { kind?: string })?.kind === "session_cleared",
  );
  const replaceFrames = frames.filter(
    (f) => f.type === "stream_event" && (f.event as { kind?: string; sessionKey?: string; reason?: string })?.kind === "session_replace",
  );
  assert.equal(clearedFrames.length, 0, "non-clear rotation must not emit false session_cleared");
  assert.ok(
    replaceFrames.some((f) => {
      if (f.type !== "stream_event") return false;
      const ev = f.event as { sessionKey?: string; reason?: string };
      return ev.sessionKey === S2 && ev.reason === "rotate";
    }),
    "non-clear rotation must emit session_replace with reason=rotate",
  );
});

test("b33: post-/clear session rotation still emits session_cleared with nextSessionKey", async (t) => {
  const a1 = makeAgent({ sessionKey: S1, programPid: 4200 });
  const { h, frames } = createHostFixture(t, a1);

  h["handleStreamSubscribe"](
    { type: "stream_subscribe", stream: "session", id: "sub-clr", from: "viewer", params: { agent: a1.key } },
    (f) => frames.push(f),
  );
  await waitCondition(() => frames.some((f) => f.type === "stream_open"), "initial stream_open for clear");
  frames.length = 0;

  const boundaryTs = Date.now() + 10;
  const a2 = makeAgent({ sessionKey: S2, programPid: 4200, sessionClearedAt: boundaryTs, updatedAt: boundaryTs + 10 });
  const prev = h["agents"];
  h["agents"] = [a2];
  h["reconcileStreams"](prev, [a2]);
  await waitCondition(
    () => frames.some((f) => f.type === "stream_event" && (f.event as { kind?: string })?.kind === "session_cleared"),
    "session_cleared after /clear",
  );

  assert.ok(
    frames.some((f) => {
      if (f.type !== "stream_event") return false;
      const ev = f.event as { kind?: string; nextSessionKey?: string; boundaryTs?: number };
      return ev.kind === "session_cleared" && ev.nextSessionKey === S2 && ev.boundaryTs === boundaryTs;
    }),
    "post-/clear rotation must still emit session_cleared with nextSessionKey and boundaryTs",
  );
});

test("b33: sessionTarget succeeds on initial bind discovering programPid alongside sessionKey, fails closed on real PID swap", async (t) => {
  const unbound = makeAgent({ sessionKey: undefined, programPid: undefined });
  const { h } = createHostFixture(t, unbound);

  // Initial bind discovers both programPid and sessionKey simultaneously.
  h.hc.terminals.set("t1", { address: "t1", state: "running", cwd: "/workspace/demo" } as never);
  h["collect"] = () => [makeAgent({ sessionKey: S1, programPid: 5500 })];
  const target = await h["sessionTarget"](unbound.key);
  assert.ok(target, "initial bind discovering programPid + sessionKey must succeed");
  assert.equal(target.key, S1);
  assert.equal(target.agent.programPid, 5500);

  // Once prior.programPid is known, a concurrent PID swap during sessionOf must still fail closed with conflict.
  const priorKnownPid = makeAgent({ sessionKey: undefined, programPid: 5500 });
  h["agents"] = [priorKnownPid];
  h["collect"] = () => [makeAgent({ sessionKey: S2, programPid: 6600 })];
  await assert.rejects(
    () => h["sessionTarget"](priorKnownPid.key),
    (err: { code?: string }) => err.code === "conflict",
    "real PID swap after prior.programPid was known must fail closed with conflict",
  );
});

test("b33: UnifloAdapter.enrich grants pi explicit-hint-miss PID fallback parity with omp", () => {
  const adapter = new UnifloAdapter("http://127.0.0.1:0");
  const now = Date.now();
  const livePiSession: UnifloSession = {
    key: PI_NEW,
    harness: "pi",
    cwd: "/workspace/demo",
    pid: 7777,
    status: "work",
    started_at: now - 600_000,
    updated_at: now - 1_000,
  };
  adapter.sessions = [livePiSession];
  // Prevent async lookup during pure synchronous enrich test.
  adapter["namedWait"].markAttempt(PI_OLD);

  const agent = makeAgent({
    harness: "pi",
    cwd: "/workspace/demo",
    programPid: 7777,
    sessionKey: undefined,
  });
  const enriched = adapter.enrich(
    [agent],
    new Map([[agent.key, 7777]]),
    new Map([[agent.key, PI_OLD]]),
    new Map([[agent.key, now - 5_000]]),
  );
  assert.equal(enriched[0]?.sessionKey, PI_NEW, "pi must fall back to its own verified live PID session when an explicit hint is unindexed");
});

test("b33: argvSessionId normalizes pi and claude-code binary aliases", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  assert.equal(argvSessionId(["pi-mono", "--session", id]), id);
  assert.equal(argvSessionId(["pi-coding-agent", "--resume", id]), id);
  assert.equal(argvSessionId(["pi-cli", `-r`, id]), id);
  assert.equal(argvSessionId(["claude-code", "attach", id]), id);
});

test("b33-r2: reconcileStreams grants bounded grace window on transient sessionKey drop without clearedAt", async (t) => {
  const a1 = makeAgent({ sessionKey: S1, programPid: 4200 });
  const { h, frames } = createHostFixture(t, a1);
  h["sessionDropGrace"] = new SessionDropGraceTracker(5_000);

  h["handleStreamSubscribe"](
    { type: "stream_subscribe", stream: "session", id: "sub-grace", from: "viewer", params: { agent: a1.key } },
    (f) => frames.push(f),
  );
  await waitCondition(() => frames.some((f) => f.type === "stream_open"), "initial stream_open for grace");
  frames.length = 0;

  // Transient Uniflo hiccup drops sessionKey while PID is alive and not exited to shell.
  const dropped = makeAgent({ sessionKey: undefined, programPid: 4200 });
  h["agents"] = [dropped];
  h["reconcileStreams"]([a1], [dropped]);
  assert.equal(frames.filter((f) => f.type === "stream_open" && Boolean(f.error)).length, 0, "transient drop must not kill stream with not_found");
  assert.equal(frames.filter((f) => f.type === "stream_event" && (f.event as { kind?: string })?.kind === "stale").length, 1, "first grace tick must emit single stale notice");

  // Second tick inside grace emits no duplicate stale.
  h["reconcileStreams"]([dropped], [dropped]);
  assert.equal(frames.filter((f) => f.type === "stream_event" && (f.event as { kind?: string })?.kind === "stale").length, 1, "grace must not spam stale notices");

  // Recovery within grace emits alive and rebinds in place without false session_cleared.
  h["agents"] = [a1];
  h["reconcileStreams"]([dropped], [a1]);
  await waitCondition(
    () => frames.some((f) => f.type === "stream_event" && (f.event as { kind?: string })?.kind === "session_replace"),
    "grace recovery session_replace",
  );
  assert.ok(frames.some((f) => f.type === "stream_event" && (f.event as { kind?: string })?.kind === "alive"), "grace recovery must emit alive");
  assert.equal(frames.filter((f) => f.type === "stream_event" && (f.event as { kind?: string })?.kind === "session_cleared").length, 0, "grace recovery must not emit false session_cleared");
  assert.ok(frames.some((f) => f.type === "stream_event" && (f.event as { kind?: string })?.kind === "session_replace"), "grace recovery must rebind via session_replace");
});

test("b33-r2: SessionDropGraceTracker expires cleanly past grace deadline", () => {
  const tracker = new SessionDropGraceTracker(1_000);
  assert.deepEqual(tracker.check("s1", 100), { action: "grace", first: true, elapsedMs: 0 });
  assert.deepEqual(tracker.check("s1", 600), { action: "grace", first: false, elapsedMs: 500 });
  assert.deepEqual(tracker.check("s1", 1_100), { action: "expire", elapsedMs: 1_000 });
  assert.equal(tracker.has("s1"), false);
});

test("b33-r2: SessionRpcReader lets same-revision slow-evicted head succeed cleanly instead of conflict storm", async () => {
  let nowMs = 1_000;
  let calls = 0;
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });
  const secondGate = new Promise<void>((r) => { releaseSecond = r; });
  const owner = makeAgent({ sessionKey: S1, programPid: 4200 });

  const reader = new SessionRpcReader({
    target: async () => ({ agent: owner, owner: sessionOwner(owner), key: S1 }),
    current: () => owner,
    revision: () => 1,
    isLive: () => true,
    read: async (key) => {
      const idx = ++calls;
      if (idx === 1) await firstGate;
      else await secondGate;
      return { events: [makeEvent(key, `ev-${idx}`, `msg-${idx}`)], more: false, nextBefore: null };
    },
    observe: () => {},
    project: (ev) => [ev],
    missing: () => {},
  }, { maxJoinAgeMs: 100, now: () => nowMs });

  const p1 = reader.events({ agent: owner.key, limit: 80 });
  await waitCondition(() => calls >= 1, "p1 read in-flight");
  // Advance past maxJoinAgeMs so p2 evicts p1 at the exact same revision.
  nowMs += 500;
  const p2 = reader.events({ agent: owner.key, limit: 80 });
  await waitCondition(() => calls >= 2, "p2 read in-flight");
  assert.equal(calls, 2);

  releaseFirst();
  releaseSecond();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.events[0]?.id, "ev-1", "same-revision evicted slow read must not throw spurious conflict");
  assert.equal(r2.events[0]?.id, "ev-2", "replacement read must return its fresh page");
});

test("b33-r3: sameRevEvicted flight fails closed on post-eviction SSE revision/projectionRev bump, succeeds when unchanged", async () => {
  let nowMs = 1_000;
  let calls = 0;
  let liveRev = 5;
  let liveProjRev = 2;
  let observeCalls = 0;
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });
  const secondGate = new Promise<void>((r) => { releaseSecond = r; });
  const owner = makeAgent({ sessionKey: S1, programPid: 4200 });

  const reader = new SessionRpcReader({
    target: async () => ({ agent: owner, owner: sessionOwner(owner), key: S1 }),
    current: () => owner,
    revision: () => liveRev,
    projectionRevision: () => liveProjRev,
    isLive: () => true,
    read: async (key) => {
      const idx = ++calls;
      if (idx === 1) await firstGate;
      else await secondGate;
      return { events: [makeEvent(key, `ev-${idx}-r${liveRev}`, `msg-${idx}`)], more: false, nextBefore: null };
    },
    observe: () => { observeCalls += 1; },
    project: (ev) => [ev],
    missing: () => {},
  }, { maxJoinAgeMs: 100, now: () => nowMs });

  // Case A: evict(rev=5) -> SSE bumps rev=6 -> slow flight(rev=5) finishes => MUST fail closed with conflict!
  const p1 = reader.events({ agent: owner.key, limit: 80 });
  await waitCondition(() => calls >= 1, "case A p1 in-flight");
  nowMs += 500;
  const p2 = reader.events({ agent: owner.key, limit: 80 });
  await waitCondition(() => calls >= 2, "case A p2 in-flight");
  assert.equal(calls, 2);
  liveRev = 6;
  releaseFirst();
  releaseSecond();
  await assert.rejects(p1, (err: { code?: string }) => err.code === "conflict", "evicted rev=5 flight must fail closed after SSE bumped rev=6");
  const r2 = await p2;
  assert.equal(r2.events[0]?.id, "ev-2-r6");
  assert.equal(observeCalls, 0, "stale rev=5 evicted flight must never call observe()");

  // Case B: evict(rev=7, projRev=2) -> projectionRev bumps to 3 -> slow flight finishes => MUST fail closed with conflict!
  liveRev = 7;
  liveProjRev = 2;
  let r3!: () => void;
  let r4!: () => void;
  const g3 = new Promise<void>((r) => { r3 = r; });
  const g4 = new Promise<void>((r) => { r4 = r; });
  calls = 0;
  const observedIds: string[] = [];
  const readerProj = new SessionRpcReader({
    target: async () => ({ agent: owner, owner: sessionOwner(owner), key: S1 }),
    current: () => owner,
    revision: () => liveRev,
    projectionRevision: () => liveProjRev,
    isLive: () => true,
    read: async (key) => {
      const idx = ++calls;
      if (idx === 1) await g3;
      else await g4;
      return { events: [makeEvent(key, `proj-${idx}`, `msg-${idx}`)], more: false, nextBefore: null };
    },
    observe: (_owner, evs) => { observedIds.push(...evs.map((e) => e.id)); },
    project: (ev) => [ev],
    missing: () => {},
  }, { maxJoinAgeMs: 100, now: () => nowMs });

  const q1 = readerProj.events({ agent: owner.key, limit: 80 });
  await waitCondition(() => calls >= 1, "case B q1 in-flight");
  nowMs += 500;
  const q2 = readerProj.events({ agent: owner.key, limit: 80 });
  await waitCondition(() => calls >= 2, "case B q2 in-flight");
  liveProjRev = 3;
  r3();
  r4();
  await assert.rejects(q1, (err: { code?: string }) => err.code === "conflict", "evicted flight must fail closed after projectionRev bump");
  assert.equal((await q2).events[0]?.id, "proj-2");
  assert.equal(observedIds.includes("proj-1"), false, "evicted flight proj-1 must never call observe()");
});

test("b33-r2: classifyRpcHandlerError maps plain timeout and AbortError messages to code='timeout'", () => {
  assert.equal(classifyRpcHandlerError(new Error("Request timed out after 15000ms")).code, "timeout");
  const abortErr = new Error("aborted");
  abortErr.name = "AbortError";
  assert.equal(classifyRpcHandlerError(abortErr).code, "timeout");
  assert.equal(classifyRpcHandlerError(new Error("unexpected crash")).code, "internal");
});
