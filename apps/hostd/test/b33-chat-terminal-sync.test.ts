import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Agent, ClientFrame, ConvEvent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { argvSessionId } from "../src/sessionhint.ts";
import { UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";

const S1 = "codex:session-11111111-1111-4111-8111-111111111111";
const S2 = "codex:session-22222222-2222-4222-8222-222222222222";
const PI_OLD = "pi:aaaa1111-1111-4111-8111-111111111111";
const PI_NEW = "pi:bbbb2222-2222-4222-8222-222222222222";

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
  await new Promise((r) => setTimeout(r, 20));
  frames.length = 0;

  // Same live PID rotates from S1 -> S2 without any /clear (`sessionClearedAt` is undefined).
  const a2 = makeAgent({ sessionKey: S2, programPid: 4200, updatedAt: Date.now() + 100 });
  const prev = h["agents"];
  h["agents"] = [a2];
  h["reconcileStreams"](prev, [a2]);
  await new Promise((r) => setTimeout(r, 20));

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
  await new Promise((r) => setTimeout(r, 20));
  frames.length = 0;

  const boundaryTs = Date.now() + 10;
  const a2 = makeAgent({ sessionKey: S2, programPid: 4200, sessionClearedAt: boundaryTs, updatedAt: boundaryTs + 10 });
  const prev = h["agents"];
  h["agents"] = [a2];
  h["reconcileStreams"](prev, [a2]);
  await new Promise((r) => setTimeout(r, 20));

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
