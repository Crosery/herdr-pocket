import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { describe, type TestContext } from "node:test";
import { agentKey, type Agent, type ConvEvent, type GuardedIdleCloseRequest } from "@herdr-pocket/protocol";
import { checkIdleTarget, type AtomicIdleSnapshot, type GuardedTerminalBackend, type LiveTarget } from "../src/guardedIdleClose.ts";
import {
  inspectOngoingGoalFromEvents,
  OngoingGoalGuardRegistry,
  parseGoalLoopCommand,
} from "../src/ongoingGoalGuard.ts";
import { ownerHost } from "./ownerOperationsHarness.ts";

function buildIdleFixture(t: TestContext) {
  const h = ownerHost(t);
  const { host, deviceId, owner } = h;
  const localId = "t-goal";
  const key = agentKey(deviceId, "hc", localId);
  const programPid = process.pid;
  const sessionKey = `codex:${randomUUID()}`;
  const createdAt = 1_700_000_000_000;
  const agent: Agent = {
    key,
    localId,
    source: "hc",
    deviceId,
    status: "idle",
    sessionKey,
    isShell: false,
    harness: "codex",
    programPid,
    updatedAt: createdAt,
    subagentsWorking: 0,
    queued: 0,
  };
  host.agents = [agent];
  host.hc.terminals.set(localId, {
    address: localId,
    state: "live",
    status: { state: "idle", app: "codex" },
    created_ms: createdAt,
    foreground: { pid: programPid },
  });
  const fresh: AtomicIdleSnapshot = {
    localId,
    revision: randomUUID(),
    createdAt,
    programPid,
    status: "idle",
    sessionKey,
    clearBoundaryTs: 0,
    activeChildren: 0,
    queuedInputs: 0,
    interaction: false,
  };
  let closeCalls = 0;
  const backend: GuardedTerminalBackend = {
    kind: "atomic_idle_v1",
    async inspect() {
      return { ...fresh };
    },
    async compareAndClose({ authorized }) {
      closeCalls += 1;
      if (!authorized()) return "staleTarget";
      return "closed";
    },
  };
  h.opts.guardedIdleClose = backend;

  const closeReq = (patch: Partial<GuardedIdleCloseRequest> = {}): GuardedIdleCloseRequest => ({
    agent: key,
    expectedSessionKey: sessionKey,
    expectedStatus: "idle",
    operationId: randomUUID(),
    ...patch,
  });

  return {
    ...h,
    key,
    localId,
    agent,
    sessionKey,
    createdAt,
    programPid,
    closeReq,
    close: (patch?: Partial<GuardedIdleCloseRequest>) => h.rpc(owner.id, "terminal.closeIfIdle", closeReq(patch)),
    getCloseCalls: () => closeCalls,
  };
}

describe("hostd ongoingGoalGuard (/goal, /loop & keep-alive idle-close protection)", () => {
  test("parses /goal, /loop, explicit keep-alive markers and termination commands", () => {
    assert.deepEqual(parseGoalLoopCommand("/goal watch CI until green"), {
      action: "start",
      mode: "goal",
      summary: "watch CI until green",
    });
    assert.deepEqual(parseGoalLoopCommand("/loop 5m check build status"), {
      action: "start",
      mode: "loop",
      summary: "5m check build status",
    });
    assert.deepEqual(parseGoalLoopCommand("run nightly check [keep-alive]"), {
      action: "start",
      mode: "keepalive",
      summary: "显式长任务保活标记",
    });
    assert.equal(parseGoalLoopCommand("/goal cancel")?.action, "finish");
    assert.equal(parseGoalLoopCommand("/loop stop")?.action, "finish");
    assert.equal(parseGoalLoopCommand("/clear")?.action, "finish");
    assert.equal(parseGoalLoopCommand("normal message"), null);
  });

  test("inspectOngoingGoalFromEvents tracks active /goal and /loop and clears on cancel, completion, or reset", () => {
    const base: ConvEvent[] = [
      { id: "e1", session: "s1", ts: 100, kind: "user_message", text: "/loop 5m poll release status" },
      { id: "e2", session: "s1", ts: 200, kind: "assistant_message", text: "Started polling release status every 5m." },
    ];
    const active = inspectOngoingGoalFromEvents(base);
    assert.ok(active);
    assert.equal(active.active, true);
    assert.equal(active.mode, "loop");

    const afterCancel = inspectOngoingGoalFromEvents([
      ...base,
      { id: "e3", session: "s1", ts: 300, kind: "user_message", text: "/loop stop" },
    ]);
    assert.equal(afterCancel, null);

    const afterAssistantDone = inspectOngoingGoalFromEvents([
      ...base,
      { id: "e3", session: "s1", ts: 300, kind: "assistant_message", text: "发布已通过，循环已停止。" },
    ]);
    assert.equal(afterAssistantDone, null);

    const afterSessionReset = inspectOngoingGoalFromEvents([
      ...base,
      { id: "e3", session: "s1", ts: 300, kind: "system", subtype: "session_cleared", summary: "cleared", text: "" },
    ]);
    assert.equal(afterSessionReset, null);
  });

  test("registry invalidates stale goal entries on session clear or incarnation swap and bounds memory", () => {
    const reg = new OngoingGoalGuardRegistry(8);
    const id = {
      agentKey: "host/hc:t1",
      sessionKey: "codex:s1",
      sessionClearedAt: 0,
      createdAt: 1000,
      programPid: 42,
    };
    reg.observeUserCommand(id, "/goal finish release verification", 1000);
    assert.equal(reg.getActive(id)?.mode, "goal");

    // Advancing sessionClearedAt immediately invalidates the old goal.
    assert.equal(reg.getActive({ ...id, sessionClearedAt: 2000 }), null);

    // Re-register and verify incarnation swap (new PID) also invalidates.
    reg.observeUserCommand(id, "/loop check deploy", 3000);
    assert.equal(reg.getActive(id)?.mode, "loop");
    assert.equal(reg.getActive({ ...id, programPid: 99 }), null);

    // Verify bounded Map eviction under churn.
    for (let i = 0; i < 40; i += 1) {
      reg.observeUserCommand({ agentKey: `host/hc:a${i}` }, `/goal task ${i}`, 4000 + i);
    }
    assert.ok(reg.size <= 8, `expected bounded registry <= 8, got ${reg.size}`);
  });

  test("checkIdleTarget blocks idle close when ongoingGoal, keep-alive label, or loop status message is active", (t) => {
    const h = buildIdleFixture(t);
    const req = { agent: h.key, expectedSessionKey: h.sessionKey, expectedStatus: "idle" as const };
    const term = h.host.hc.terminals.get(h.localId)!;

    const makeTarget = (patch: Partial<LiveTarget> = {}): LiveTarget => ({
      agent: h.agent,
      terminal: term,
      activityRevision: 0,
      busy: false,
      ...patch,
    });

    // Baseline idle target is eligible.
    const baseline = checkIdleTarget(makeTarget(), req);
    assert.equal("outcome" in baseline, false);

    // 1. Explicit ongoingGoal blocks close.
    const blockedByGoal = checkIdleTarget(
      makeTarget({ ongoingGoal: { active: true, mode: "goal", reason: "/goal: release", startedAt: 100 } }),
      req,
    );
    assert.deepEqual(blockedByGoal, { outcome: "notEligible", currentStatus: "idle" });

    // 2. Terminal keep-alive label blocks close.
    const blockedByLabel = checkIdleTarget(
      makeTarget({ terminal: { ...term, labels: { "herdr.loop_active": "true" } } }),
      req,
    );
    assert.deepEqual(blockedByLabel, { outcome: "notEligible", currentStatus: "idle" });

    // 3. Status message hinting active /loop blocks close.
    const blockedByStatusMsg = checkIdleTarget(
      makeTarget({ terminal: { ...term, status: { state: "idle", app: "codex", msg: "running /loop every 5m" } } }),
      req,
    );
    assert.deepEqual(blockedByStatusMsg, { outcome: "notEligible", currentStatus: "idle" });
  });

  test("end-to-end GuardedIdleClose via Host blocks during /goal or /loop and allows close once cancelled", async (t) => {
    const h = buildIdleFixture(t);
    const registry = (h.host as unknown as { ongoingGoals: OngoingGoalGuardRegistry }).ongoingGoals;
    const identity = {
      agentKey: h.key,
      sessionKey: h.sessionKey,
      sessionClearedAt: 0,
      createdAt: h.createdAt,
      programPid: h.programPid,
    };

    // Simulate user starting `/goal` on this agent.
    registry.observeUserCommand(identity, "/goal monitor CI until every check passes", 1_700_000_001_000);
    const blocked = await h.close();
    assert.deepEqual(blocked, { outcome: "notEligible", currentStatus: "idle" });
    assert.equal(h.getCloseCalls(), 0, "atomic backend must never be invoked while /goal is active");
    assert.ok(h.host.hc.terminals.has(h.localId));

    // User cancels `/goal` -> normal idle reclamation immediately resumes.
    registry.observeUserCommand(identity, "/goal cancel", 1_700_000_002_000);
    const closed = await h.close();
    assert.deepEqual(closed, { outcome: "closed" });
    assert.equal(h.getCloseCalls(), 1);
    assert.equal(h.host.hc.terminals.has(h.localId), false);
  });

  test("Host.observeLiveSessionEvent tracks local Uniflo /goal & /loop and releases idle-close lock upon final assistant completion or session_cleared", async (t) => {
    const h = buildIdleFixture(t);
    const observe = (
      h.host as unknown as { observeLiveSessionEvent(sessionKey: string, ev: ConvEvent): void }
    ).observeLiveSessionEvent.bind(h.host);
    const registry = (h.host as unknown as { ongoingGoals: OngoingGoalGuardRegistry }).ongoingGoals;
    const identity = {
      agentKey: h.key,
      sessionKey: h.sessionKey,
      sessionClearedAt: 0,
      createdAt: h.createdAt,
      programPid: h.programPid,
    };

    // 1. Locally entered `/goal` observed only through Uniflo live event stream; even after turn_end
    // clears foregroundTurnActiveByAgent (`busy === false`), ongoingGoalGuard keeps blocking idle close.
    observe(h.sessionKey, {
      id: "ev-u1",
      session: h.sessionKey,
      ts: 1_700_000_010_000,
      kind: "user_message",
      text: "/goal watch nightly release until green",
    });
    observe(h.sessionKey, {
      id: "ev-te1",
      session: h.sessionKey,
      ts: 1_700_000_010_500,
      kind: "turn_end",
    });
    assert.equal(registry.getActive(identity)?.mode, "goal");
    assert.deepEqual(await h.close(), { outcome: "notEligible", currentStatus: "idle" });
    assert.equal(h.getCloseCalls(), 0);

    // 2. Streaming partial assistant message must NOT release the ongoing-goal guard prematurely.
    observe(h.sessionKey, {
      id: "ev-a1-partial",
      session: h.sessionKey,
      ts: 1_700_000_011_000,
      kind: "assistant_message",
      partial: true,
      text: "目标已完成",
    });
    assert.equal(registry.getActive(identity)?.mode, "goal");
    assert.deepEqual(await h.close(), { outcome: "notEligible", currentStatus: "idle" });

    // 3. Finalized assistant completion message clears the guard and restores normal idle close once the turn ends.
    observe(h.sessionKey, {
      id: "ev-a1-final",
      session: h.sessionKey,
      ts: 1_700_000_012_000,
      kind: "assistant_message",
      partial: false,
      text: "全部流水线检查通过，目标已完成。",
    });
    assert.equal(registry.getActive(identity), null);
    observe(h.sessionKey, {
      id: "ev-te-final",
      session: h.sessionKey,
      ts: 1_700_000_012_500,
      kind: "turn_end",
    });
    assert.deepEqual(await h.close(), { outcome: "closed" });
    assert.equal(h.getCloseCalls(), 1);

    // 4. Separate fixture: `system` `session_cleared` event clears an active `/loop` even after turn_end.
    const h2 = buildIdleFixture(t);
    const observe2 = (
      h2.host as unknown as { observeLiveSessionEvent(sessionKey: string, ev: ConvEvent): void }
    ).observeLiveSessionEvent.bind(h2.host);
    observe2(h2.sessionKey, {
      id: "ev-u2",
      session: h2.sessionKey,
      ts: 1_700_000_020_000,
      kind: "user_message",
      text: "/loop 5m check status",
    });
    observe2(h2.sessionKey, {
      id: "ev-te2",
      session: h2.sessionKey,
      ts: 1_700_000_020_500,
      kind: "turn_end",
    });
    assert.deepEqual(await h2.close(), { outcome: "notEligible", currentStatus: "idle" });

    observe2(h2.sessionKey, {
      id: "ev-sys-clear",
      session: h2.sessionKey,
      ts: 1_700_000_021_000,
      kind: "system",
      subtype: "session_cleared",
      summary: "cleared",
      text: "",
    });
    assert.deepEqual(await h2.close(), { outcome: "closed" });
    assert.equal(h2.getCloseCalls(), 1);
  });
});
