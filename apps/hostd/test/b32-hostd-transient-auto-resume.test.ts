import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { AUTO_RESUME_PROMPT, type Agent, type ConvEvent, type EventBody } from "@herdr-pocket/protocol";
import {
  TransientAutoResumeEngine,
  isAgentEligibleForTransientResume,
} from "../src/transientAutoResume.ts";

interface ScheduledTask {
  id: number;
  runAt: number;
  fn: () => void;
  cleared: boolean;
}

function createFakeClock(startMs = 100_000) {
  let nowMs = startMs;
  let nextId = 1;
  const tasks = new Map<number, ScheduledTask>();

  const setTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextId++;
    tasks.set(id, { id, runAt: nowMs + Math.max(0, ms), fn, cleared: false });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimer = (handle: ReturnType<typeof setTimeout>): void => {
    const task = tasks.get(handle as unknown as number);
    if (task) {
      task.cleared = true;
      tasks.delete(task.id);
    }
  };

  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  const advance = async (deltaMs: number): Promise<void> => {
    const target = nowMs + deltaMs;
    for (;;) {
      await flushMicrotasks();
      let next: ScheduledTask | null = null;
      for (const t of tasks.values()) {
        if (!t.cleared && t.runAt <= target && (!next || t.runAt < next.runAt)) {
          next = t;
        }
      }
      if (!next) break;
      tasks.delete(next.id);
      nowMs = next.runAt;
      next.fn();
      await flushMicrotasks();
    }
    nowMs = target;
    await flushMicrotasks();
  };

  return {
    now: () => nowMs,
    setTimer,
    clearTimer,
    advance,
    flushMicrotasks,
    pendingCount: () => tasks.size,
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-1/hc:t1",
    deviceId: "host-1",
    source: "hc",
    localId: "t1",
    harness: "antigravity",
    status: "idle",
    isShell: false,
    sessionKey: "sess-a",
    updatedAt: 100_000,
    ...overrides,
  };
}

const makeEvent = (partial: EventBody & { id: string; session?: string; ts?: number }): ConvEvent => ({
  session: "sess-a",
  ts: 100_000,
  ...partial,
});

describe("b32 hostd background TransientAutoResumeEngine", () => {
  test("auto-resumes unwatched background agent with 4s -> 8s -> 16s backoff, capped at 3 retries, then resets after healthy turn", async () => {
    const clock = createFakeClock();
    let currentAgent = makeAgent({ status: "working" });
    let events: ConvEvent[] = [makeEvent({ id: "u1", kind: "user_message", text: "implement fix" })];
    const sent: Array<{ agentKey: string; prompt: string; errorId: string; at: number }> = [];

    const engine = new TransientAutoResumeEngine({
      enabled: () => true,
      getAgent: (k) => (k === currentAgent.key ? currentAgent : undefined),
      readSessionEvents: async () => events,
      sendResumePrompt: (a, prompt, cand) => {
        sent.push({ agentKey: a.key, prompt, errorId: cand.errorId, at: clock.now() });
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // Initial working observation
    engine.observeAgents([currentAgent]);

    // Attempt 1: working -> idle with HTTP 503 (expects 4s backoff)
    events = [
      ...events,
      makeEvent({ id: "e1", kind: "system", subtype: "error", text: "HTTP 503 Service Unavailable" }),
    ];
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    await clock.flushMicrotasks();
    assert.equal(engine.getPending(currentAgent.key)?.attempt, 1);

    await clock.advance(3_999);
    assert.equal(sent.length, 0);
    await clock.advance(1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.prompt, AUTO_RESUME_PROMPT);
    assert.equal(sent[0]?.errorId, "e1");

    // Attempt 2: agent resumes working, then hits 429 Too Many Requests (expects 8s backoff)
    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    events = [
      ...events,
      makeEvent({ id: "u-auto-1", kind: "user_message", text: AUTO_RESUME_PROMPT }),
      makeEvent({ id: "e2", kind: "system", subtype: "error", text: "429 Too Many Requests" }),
    ];
    currentAgent = makeAgent({ status: "blocked", errored: true, errorKind: "rate_limit", statusNote: "429 Too Many Requests" });
    engine.observeAgents([currentAgent]);
    await clock.flushMicrotasks();
    assert.equal(engine.getPending(currentAgent.key)?.attempt, 2);

    await clock.advance(7_999);
    assert.equal(sent.length, 1);
    await clock.advance(1);
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.errorId, "e2");

    // Attempt 3: agent hits ECONNRESET (expects 16s backoff)
    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    events = [
      ...events,
      makeEvent({ id: "u-auto-2", kind: "user_message", text: AUTO_RESUME_PROMPT }),
      makeEvent({ id: "e3", kind: "tool_result", call_id: "c1", output: "fetch failed: ECONNRESET", is_error: true }),
    ];
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    await clock.flushMicrotasks();
    assert.equal(engine.getPending(currentAgent.key)?.attempt, 3);

    await clock.advance(15_999);
    assert.equal(sent.length, 2);
    await clock.advance(1);
    assert.equal(sent.length, 3);
    assert.equal(sent[2]?.errorId, "e3");

    // Attempt 4: exceeds AUTO_RESUME_MAX_RETRIES (3) -> MUST NOT fire!
    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    events = [
      ...events,
      makeEvent({ id: "u-auto-3", kind: "user_message", text: AUTO_RESUME_PROMPT }),
      makeEvent({ id: "e4", kind: "system", subtype: "error", text: "stream disconnected" }),
    ];
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    await clock.advance(60_000);
    assert.equal(sent.length, 3, "4th consecutive error must yield to the user");

    // Healthy recovery resets streak back to 0 -> future error e5 resumes at 4s again
    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    events = [
      ...events,
      makeEvent({ id: "a-ok", kind: "assistant_message", text: "已完成所有改动并通过测试验证。" }),
    ];
    currentAgent = makeAgent({ status: "done" });
    engine.observeAgents([currentAgent]);
    await clock.flushMicrotasks();

    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    events = [
      ...events,
      makeEvent({ id: "u2", kind: "user_message", text: "continue next phase" }),
      makeEvent({ id: "e5", kind: "system", subtype: "error", text: "statusCode: 504" }),
    ];
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    await clock.advance(4_000);
    assert.equal(sent.length, 4);
    assert.equal(sent[3]?.errorId, "e5");

    engine.stop();
  });

  test("never triggers on swarm_wait, #500/#504 board notices, permanent errors, interactive blocked, shells, or autoResume=false", async () => {
    const clock = createFakeClock();
    let enabled = true;
    let currentAgent = makeAgent({ status: "working" });
    let events: ConvEvent[] = [];
    let readCalls = 0;
    const sent: string[] = [];

    const engine = new TransientAutoResumeEngine({
      enabled: () => enabled,
      getAgent: (k) => (k === currentAgent.key ? currentAgent : undefined),
      readSessionEvents: async () => {
        readCalls += 1;
        return events;
      },
      sendResumePrompt: (_a, prompt) => {
        sent.push(prompt);
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // 1. Live [swarm] #504 notification must not even trigger a session tail read
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    const readsBefore = readCalls;
    engine.observeLiveEvent(
      currentAgent,
      "sess-a",
      makeEvent({ id: "sw1", kind: "system", text: "[swarm] new board message #504" }),
    );
    await clock.advance(10_000);
    assert.equal(readCalls, readsBefore, "non-error swarm system notice should be ignored in O(1)");
    assert.equal(sent.length, 0);

    // 2. Working -> idle parked in swarm_wait + #500/#502/#503/#504
    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    events = [
      makeEvent({ id: "u1", kind: "user_message", text: "coordinate" }),
      makeEvent({ id: "tc1", kind: "tool_call", call_id: "c1", name: "swarm_wait", input: {} }),
      makeEvent({ id: "s1", kind: "system", text: "[swarm] new board message #500 #502 #503 #504 (500ms)" }),
    ];
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    await clock.advance(20_000);
    assert.equal(sent.length, 0);

    // 3. Permanent quota_exhausted / 401 / auth / credits errors
    for (const bad of [
      makeAgent({ status: "blocked", errored: true, errorKind: "quota", statusNote: "quota_exhausted" }),
      makeAgent({ status: "blocked", errored: true, errorKind: "credits", statusNote: "余额不足" }),
      makeAgent({ status: "blocked", errored: true, errorKind: "auth", statusNote: "401 Unauthorized" }),
      makeAgent({ status: "blocked", interaction: { kind: "permission", source: "terminal", prompt: "Allow?" } }),
      makeAgent({ status: "blocked", statusKind: "question" }),
      makeAgent({ status: "idle", isShell: true }),
      makeAgent({ status: "idle", exitedToShell: true }),
      makeAgent({ status: "idle", dormant: true }),
      makeAgent({ status: "idle", source: "uniflo" }),
    ]) {
      assert.equal(isAgentEligibleForTransientResume(bad), false);
    }

    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    events = [
      makeEvent({ id: "u2", kind: "user_message", text: "work" }),
      makeEvent({ id: "ep1", kind: "system", subtype: "error", text: "quota_exhausted: 额度耗尽" }),
    ];
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    await clock.advance(20_000);
    assert.equal(sent.length, 0);

    // 4. Global autoResume=false blocks scheduling AND cancels already-pending timers
    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    events = [
      makeEvent({ id: "u3", kind: "user_message", text: "work" }),
      makeEvent({ id: "et1", kind: "system", subtype: "error", text: "HTTP 503 Service Unavailable" }),
    ];
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    await clock.flushMicrotasks();
    assert.ok(engine.getPending(currentAgent.key), "timer should be pending while enabled");

    enabled = false;
    engine.syncEnabled(false);
    await clock.advance(20_000);
    assert.equal(sent.length, 0, "disabling autoResume must cancel pending retry");

    // Still disabled -> new transient error must never schedule
    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    events = [
      makeEvent({ id: "u4", kind: "user_message", text: "work" }),
      makeEvent({ id: "et2", kind: "system", subtype: "error", text: "HTTP 503 Service Unavailable" }),
    ];
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    await clock.advance(20_000);
    assert.equal(sent.length, 0);

    engine.stop();
  });

  test("enforces strict (agentKey, sessionKey, errorId) idempotency and yields to user sends or resumed working state", async () => {
    const clock = createFakeClock();
    let currentAgent = makeAgent({ status: "working" });
    let queued = false;
    let events: ConvEvent[] = [
      makeEvent({ id: "u1", kind: "user_message", text: "build" }),
      makeEvent({ id: "e-dup", kind: "system", subtype: "error", text: "HTTP 503 Service Unavailable" }),
    ];
    const sent: string[] = [];

    const engine = new TransientAutoResumeEngine({
      enabled: () => true,
      getAgent: (k) => (k === currentAgent.key ? currentAgent : undefined),
      readSessionEvents: async () => events,
      hasQueuedSend: () => queued,
      sendResumePrompt: (_a, _prompt, cand) => {
        sent.push(cand.errorId);
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // Fire once for e-dup
    engine.observeAgents([currentAgent]);
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    engine.observeLiveEvent(currentAgent, "sess-a", events[1]!);
    await clock.advance(4_000);
    assert.deepEqual(sent, ["e-dup"]);

    // Repeated snapshots / live events / status flaps with the SAME e-dup MUST NOT resend
    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    engine.observeLiveEvent(currentAgent, "sess-a", events[1]!);
    await clock.advance(20_000);
    assert.deepEqual(sent, ["e-dup"], "same errorId must never send twice");

    // Manual "立即续跑" via noteUserSend cancels pending timer and records watermark (zero double-send)
    events = [
      ...events,
      makeEvent({ id: "e-manual", kind: "system", subtype: "error", text: "502 Bad Gateway" }),
    ];
    engine.observeLiveEvent(currentAgent, "sess-a", events[2]!);
    await clock.flushMicrotasks();
    assert.equal(engine.getPending(currentAgent.key)?.errorId, "e-manual");

    engine.noteUserSend(currentAgent.key, AUTO_RESUME_PROMPT, clock.now());
    assert.equal(engine.getPending(currentAgent.key), null);
    engine.observeLiveEvent(currentAgent, "sess-a", events[2]!);
    await clock.advance(20_000);
    assert.deepEqual(sent, ["e-dup"], "manual resume prompt must cancel and mark errorId handled");

    // Returning to working before timer fires cancels pending send
    events = [
      ...events,
      makeEvent({ id: "e-race", kind: "system", subtype: "error", text: "ECONNRESET" }),
    ];
    engine.observeLiveEvent(currentAgent, "sess-a", events[3]!);
    await clock.advance(2_000);
    currentAgent = makeAgent({ status: "working" });
    engine.observeAgents([currentAgent]);
    await clock.advance(10_000);
    assert.deepEqual(sent, ["e-dup"], "resuming working state must cancel pending auto-resume");

    // Active queued send yields cleanly
    queued = true;
    events = [
      ...events,
      makeEvent({ id: "e-queued", kind: "system", subtype: "error", text: "HTTP 503 Service Unavailable" }),
    ];
    currentAgent = makeAgent({ status: "idle" });
    engine.observeAgents([currentAgent]);
    await clock.advance(10_000);
    assert.deepEqual(sent, ["e-dup"], "queued send must suppress auto-resume");

    engine.stop();
  });

  test("supports screen-detected transient error fallback, vetoes swarm_wait, and resets cleanly on session switch", async () => {
    const clock = createFakeClock();
    let currentAgent = makeAgent({ status: "working", sessionKey: "sess-a" });
    let events: ConvEvent[] = [makeEvent({ id: "u1", kind: "user_message", text: "run" })];
    const sent: string[] = [];

    const engine = new TransientAutoResumeEngine({
      enabled: () => true,
      getAgent: (k) => (k === currentAgent.key ? currentAgent : undefined),
      readSessionEvents: async () => events,
      sendResumePrompt: (_a, _prompt, cand) => { sent.push(cand.errorId); },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    engine.observeAgents([currentAgent]);
    // Screen-detected inline transient error with no Uniflo error event yet -> recovers in 4s
    currentAgent = makeAgent({
      status: "blocked",
      errored: true,
      errorKind: "network",
      statusNote: "网络异常 · ECONNRESET socket hang up",
      statusSince: 100_100,
      turn: 3,
      sessionKey: "sess-a",
    });
    engine.observeAgents([currentAgent]);
    await clock.advance(4_000);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^screen:3:100100:network:/);

    // Same screen error while tail is parked in swarm_wait -> strictly vetoed
    events = [
      makeEvent({ id: "u2", kind: "user_message", text: "wait" }),
      makeEvent({ id: "tc1", kind: "tool_call", call_id: "c9", name: "swarm_wait", input: {} }),
    ];
    currentAgent = makeAgent({
      status: "blocked",
      errored: true,
      errorKind: "provider",
      statusNote: "服务异常 · HTTP 503 Service Unavailable",
      statusSince: 105_000,
      turn: 4,
      sessionKey: "sess-a",
    });
    engine.observeAgents([currentAgent]);
    await clock.advance(10_000);
    assert.equal(sent.length, 1, "swarm_wait tail must veto screen fallback");

    // Session switch cancels pending timer cleanly
    events = [
      makeEvent({ id: "u3", kind: "user_message", text: "retry", session: "sess-a" }),
      makeEvent({ id: "e-switch", kind: "system", subtype: "error", text: "HTTP 503", session: "sess-a" }),
    ];
    currentAgent = makeAgent({ status: "working", sessionKey: "sess-a" });
    engine.observeAgents([currentAgent]);
    currentAgent = makeAgent({ status: "idle", sessionKey: "sess-a" });
    engine.observeAgents([currentAgent]);
    await clock.advance(2_000);
    assert.equal(engine.getPending(currentAgent.key)?.errorId, "e-switch");

    currentAgent = makeAgent({ status: "idle", sessionKey: "sess-b" });
    engine.observeAgents([currentAgent]);
    assert.equal(engine.getPending(currentAgent.key), null);
    await clock.advance(10_000);
    assert.equal(sent.length, 1, "session switch must cancel old pending retry");

    engine.stop();
  });
});
