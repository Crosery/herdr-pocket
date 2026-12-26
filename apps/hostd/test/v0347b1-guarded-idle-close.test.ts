import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { agentKey, type Agent, type GuardedIdleCloseRequest } from "@herdr-pocket/protocol";
import { seeded } from "../../../tests/_seed.ts";
import type { AtomicIdleSnapshot, GuardedTerminalBackend } from "../src/guardedIdleClose.ts";
import { deferred, ownerHost } from "./ownerOperationsHarness.ts";
import * as guards from "../src/guardedIdleClose.ts";

const method = "terminal.closeIfIdle";

function fixture(t: TestContext, status: "idle" | "done" = "idle") {
  const h = ownerHost(t);
  const { host, deviceId, owner } = h;
  const localId = "t-active";
  const key = agentKey(deviceId, "hc", localId);
  const programPid = process.pid;
  const sessionKey = "codex:" + randomUUID();
  const createdAt = Date.now();
  const agent: Agent = { key, localId, source: "hc", deviceId, status, sessionKey, isShell: false, harness: "codex",
    programPid, updatedAt: createdAt, subagentsWorking: 0, queued: 0 };
  host.agents = [agent];
  host.hc.terminals.set(localId, {
    address: localId, state: "live", status: { state: status, app: agent.harness },
    created_ms: createdAt, foreground: { pid: programPid },
  });
  const fresh: AtomicIdleSnapshot = {
    localId, revision: randomUUID(), createdAt, programPid, status, sessionKey, clearBoundaryTs: 0,
    activeChildren: 0, queuedInputs: 0, interaction: false,
  };
  const invoked: string[] = [];
  const closed: string[] = [];
  const backend: GuardedTerminalBackend = {
    kind: "atomic_idle_v1",
    async inspect(id) {
      assert.equal(id, localId);
      return { ...fresh };
    },
    async compareAndClose({ expected, operationId, authorized }) {
      invoked.push(operationId);
      if (!authorized()) return "staleTarget";
      // Models one commit point in the terminal owner, not a separate status check and a naked kill.
      if (expected.revision !== fresh.revision) return "staleTarget";
      assert.deepEqual(expected, fresh);
      closed.push(expected.localId);
      return "closed";
    },
  };
  h.opts.guardedIdleClose = backend;
  const request = (patch: Partial<GuardedIdleCloseRequest> = {}): GuardedIdleCloseRequest => ({
    agent: key, expectedSessionKey: sessionKey, expectedStatus: status, operationId: randomUUID(), ...patch,
  });
  const run = (params = request()) => h.rpc(owner.id, method, params);
  return { ...h, key, agent, localId, fresh, backend, request, run, invoked, closed };
}

test("no atomic owner means no advertised support, no silent fallback, no cached ‘closed’", async t => {
  const h = fixture(t);
  delete h.opts.guardedIdleClose;
  assert.equal(h.hello()?.guardedIdleClose, false);
  assert.deepEqual(await h.run(), { outcome: "unsupported" });
  assert.deepEqual(h.unsafe, []);
  assert.ok(h.host.hc.terminals.has(h.localId));
  h.opts.guardedIdleClose = h.backend;
  assert.equal(h.hello()?.guardedIdleClose, true);
  h.opts.readOnly = true;
  assert.equal(h.hello()?.guardedIdleClose, false);
  await assert.rejects(h.run(), { code: "forbidden" });
  h.opts.readOnly = false;
  for (const from of [h.peer.id, "relay", randomUUID()]) await assert.rejects(h.rpc(from, method, h.request()), { code: "forbidden" });
  assert.deepEqual(h.invoked, []);
});

for (const status of ["idle", "done"] as const) {
  test(`one verified ${status} gesture has one atomic close across parallel retries`, async t => {
    const h = fixture(t, status);
    const req = h.request();
    const results = await Promise.all([h.run(req), h.run({ ...req })]);
    assert.deepEqual(results, [{ outcome: "closed" }, { outcome: "closed" }]);
    assert.deepEqual(await h.run(req), { outcome: "closed" });
    assert.deepEqual(h.closed, [h.localId]);
    assert.equal(h.invoked.length, 1);
    assert.ok(!h.host.hc.terminals.has(h.localId));
    assert.equal((await h.run({ ...req, expectedSessionKey: randomUUID() })).outcome, "staleTarget");
    assert.deepEqual(h.unsafe, []);
  });
}

test("local projection, identity and terminal owner must agree on positive idle evidence", async t => {
  const h = fixture(t);
  const agent = { ...h.agent };
  const fresh = { ...h.fresh };
  const statusVetoes: Partial<Agent>[] = [
    { status: "working" }, { status: "unknown" }, { status: "blocked" }, { status: "done" },
    { statusKind: "question" }, { errored: true }, { isShell: true }, { exitedToShell: true }, { dormant: true },
    { subagentsWorking: 1 }, { subagentsWorking: undefined, subagents: 1 }, { subscreen: "pager" },
    { queued: 1 }, { queuedItems: ["queued"] }, { queuedText: "pending" }, { queuedSince: Date.now() },
    { sessionKey: randomUUID() }, { sessionClearedAt: Date.now() }, { programPid: process.pid + 1 },
    { source: "uniflo" }, { deviceId: randomUUID() }, { harness: "sh" },
  ];
  const ownerVetoes: Partial<AtomicIdleSnapshot>[] = [
    { status: "unknown" }, { status: "working" }, { status: "blocked" }, { status: "done" }, { queuedInputs: 1 },
    { interaction: true }, { activeChildren: 1 }, { queuedInputs: undefined }, { activeChildren: undefined },
    { clearBoundaryTs: Date.now() }, { programPid: process.pid + 1 }, { sessionKey: randomUUID() },
    { localId: randomUUID() }, { createdAt: fresh.createdAt + 1 }, { revision: "" },
  ];
  // Repeat in seeded order, preserving vetoes even when a second signal changes at the same time.
  const random = seeded(statusVetoes.length * ownerVetoes.length);
  for (const patch of statusVetoes) {
    h.host.agents = [{ ...agent, ...patch }];
    assert.notEqual((await h.run()).outcome, "closed", JSON.stringify(patch));
  }
  for (const patch of ownerVetoes) {
    Object.assign(h.fresh, fresh, patch);
    h.host.agents = [{ ...agent, ...statusVetoes[random(statusVetoes.length)] }];
    assert.notEqual((await h.run()).outcome, "closed");
    h.host.agents = [agent];
    assert.notEqual((await h.run()).outcome, "closed", JSON.stringify(patch));
  }
  Object.assign(h.fresh, fresh);
  for (const patch of [{ agent: h.localId }, { expectedSessionKey: undefined }, { expectedClearBoundaryTs: Date.now() }]) {
    assert.equal((await h.run(h.request(patch))).outcome, "staleTarget");
  }
  const term = h.host.hc.terminals.get(h.localId)!;
  term.status!.state = "working";
  assert.equal((await h.run()).outcome, "notEligible");
  term.status!.state = "idle";
  h.host.hc.terminals.set("child", { address: "child", parent: h.localId, state: "live" });
  assert.equal((await h.run()).outcome, "notEligible");
  h.host.hc.terminals.delete("child");
  for (const patch of [{ operationId: "" }, { operationId: "a\nb" }, { expectedStatus: "unknown" },
    { expectedClearBoundaryTs: -1 }, { agent: 1 }, { force: true }]) {
    await assert.rejects(h.run({ ...h.request(), ...patch } as GuardedIdleCloseRequest), { code: "bad_request" });
  }
  assert.deepEqual(h.invoked, []);
  assert.deepEqual(h.unsafe, []);
});

test("viewer revocation, queue/turn and incarnation races veto at the irreversible boundary", async t => {
  const h = fixture(t);
  const close = h.backend.compareAndClose;
  const runWith = async (before: () => void) => {
    h.backend.compareAndClose = async command => { before(); return close(command); };
    assert.notEqual((await h.run()).outcome, "closed");
  };
  await runWith(() => { h.owner.online = false; });
  h.owner.online = true;
  await runWith(() => { h.opts.allow = [h.second.id]; });
  delete h.opts.allow;
  await runWith(() => { h.opts.readOnly = true; });
  h.opts.readOnly = false;
  await runWith(() => { h.host["sendQueues"].set(h.key, []); });
  h.host["sendQueues"].clear();
  await runWith(() => { h.host["liveForegroundGenByAgent"].set(h.key, 1); });
  await runWith(() => { h.host["foregroundTurnActiveByAgent"].set(h.key, { sessionKey: h.agent.sessionKey!, openToolCallIds: new Set() }); });
  h.host["foregroundTurnActiveByAgent"].clear();
  await runWith(() => { h.agent.turn = (h.agent.turn ?? 0) + 1; });
  await runWith(() => { h.fresh.revision = randomUUID(); });
  await runWith(() => { h.agent.sessionClearedAt = Date.now(); });
  assert.deepEqual(h.closed, []);
  assert.deepEqual(h.unsafe, []);
});

test("the overall deadline revokes a stalled adapter's permission and keeps an honest, idempotent outcome", async t => {
  const h = fixture(t);
  type Command = Parameters<GuardedTerminalBackend["compareAndClose"]>[0];
  const entered = deferred<Command>();
  const release = deferred<"staleTarget">();
  const req = h.request();
  h.backend.compareAndClose = command => {
    entered.resolve(command);
    return release.promise;
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = h.run(req);
  const command = await entered.promise;
  t.mock.timers.tick(guards.GUARDED_IDLE_TIMEOUT_MS);
  assert.equal(command.authorized(), false);
  assert.equal(command.signal.aborted, true);
  release.resolve("staleTarget");
  assert.deepEqual(await result, { outcome: "unknownOutcome" });
  assert.deepEqual(await h.run(req), { outcome: "unknownOutcome" });
  assert.ok(h.host.hc.terminals.has(h.localId));
  assert.deepEqual(h.unsafe, []);
});

test("an adapter claiming success without a commit gate is not a close receipt", async t => {
  const h = fixture(t);
  h.backend.compareAndClose = async () => "closed";
  assert.equal((await h.run()).outcome, "unknownOutcome");
  assert.ok(h.host.hc.terminals.has(h.localId));
});

test("lost commit replies are not retried or allowed to remove a replacement terminal", async t => {
  const h = fixture(t);
  const req = h.request();
  const close = h.backend.compareAndClose;
  h.backend.compareAndClose = async command => {
    await close(command);
    throw new Error(h.agent.sessionKey);
  };
  for (const result of [await h.run(req), await h.run(req)]) {
    assert.equal(result.outcome, "unknownOutcome");
    assert.ok(!JSON.stringify(result).includes(h.agent.sessionKey!));
  }
  assert.deepEqual(h.closed, [h.localId]);
  h.backend.compareAndClose = async command => {
    const result = await close(command);
    h.host.hc.terminals.set(h.localId, { address: h.localId, created_ms: h.fresh.createdAt + 1 });
    return result;
  };
  assert.equal((await h.run()).outcome, "closed");
  assert.equal(h.host.hc.terminals.get(h.localId)?.created_ms, h.fresh.createdAt + 1);
  assert.deepEqual(h.unsafe, []);
});
