import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import { test } from "node:test";
import { PROJECT_HANDOFF_LEASE_MS, privateRpcPayload } from "@herdr-pocket/protocol";
import { HcAdapter } from "../src/hc.ts";
import { handoffHost } from "./projectHandoffHarness.ts";
import { deferred } from "./ownerOperationsHarness.ts";

test("a workspace can borrow one idle peer, but a pinned session may not spill over", async t => {
  const f = handoffHost(t);
  assert.equal((await f.prepare({ ...f.target, agent: f.main.agent.key })).state, "unavailable");
  const plan = await f.prepare();
  assert.ok(plan.state === "prepared");
  assert.equal(plan.agent, f.idle.agent.key);
  assert.equal(f.writes.length, 0);
  assert.equal((await f.submit(plan)).state, "submitted");
  assert.equal((await f.submit(plan)).state, "changed");
  assert.equal((await f.prepare()).state, "unavailable", "do not dispatch twice before HC observes the next turn");
  assert.deepEqual(f.submits, [f.idle.agent.localId]);
  assert.equal(f.writes.length, 1);
  assert.ok(f.writes[0]!.task.includes(f.task) && !f.writes[0]!.task.includes(f.root));
  assert.deepEqual(f.unsafe, []);
  assert.ok(!JSON.stringify(f.logs).includes(f.task));
  f.idle.agent.turn!++;
  f.idle.term.turn!++;
  assert.equal((await f.prepare()).state, "prepared");
});

test("viewer, peer and read-only controls cannot mint leases, and no request is logged", async t => {
  assert.equal(privateRpcPayload("workspace.projectHandoff"), true);
  const f = handoffHost(t);
  const req = { stage: "prepare" as const, target: f.target };
  for (const sender of [f.owner.id, f.peer.id, f.deviceId]) {
    await assert.rejects(f.rpc(sender, "workspace.projectHandoff", req), { code: "forbidden" });
  }
  const ro = handoffHost(t, { readOnly: true });
  await assert.rejects(ro.prepare(), { code: "forbidden" });
  assert.deepEqual(f.writes.concat(ro.writes), []);
});

test("selection rejects ambiguous membership, aliases, queued input, active descendants and uncertain status", async t => {
  const f = handoffHost(t);
  const { agent, term } = f.idle;
  for (const change of [
    { queued: 1 }, { queuedText: "pending" }, { queuedItems: ["pending"] }, { errored: true },
    { status: "unknown" }, { status: "working" }, { status: "blocked" }, { subagentsWorking: 1 },
    { subagents: 1 }, { dormant: true }, { sessionKey: undefined }, { isShell: true }, { exitedToShell: true },
  ]) {
    const original = { ...agent };
    try {
      Object.assign(agent, change);
      assert.equal((await f.prepare()).state, "unavailable", JSON.stringify(change));
    } finally {
      for (const k of Object.keys(change)) delete (agent as unknown as Record<string, unknown>)[k];
      Object.assign(agent, original);
    }
  }
  term.status!.state = "unknown";
  assert.equal((await f.prepare()).state, "unavailable");
  term.status!.state = "idle";
  const child = f.member("working");
  child.term.parent = term.address;
  assert.equal((await f.prepare()).state, "unavailable");
  child.term.state = "finished";
  f.sameFolder.tabs.push(f.selected.tabs[1]!);
  assert.equal((await f.prepare()).state, "unavailable");
  assert.equal((await f.prepare({ ...f.target, agent: f.outside.agent.key })).state, "unavailable");
  assert.deepEqual(f.writes, []);
});

test("confirmed scope is one host, worktree, agent generation and lease, never just a display name", async t => {
  const cases: Record<string, (f: ReturnType<typeof handoffHost>) => void> = {
    changed: f => { f.idle.agent.sessionKey = randomUUID(); },
    cleared: f => { f.idle.agent.sessionClearedAt = Date.now(); },
    "PID reused": f => { f.idle.term.created_ms!++; },
    "new pid": f => { f.idle.term.foreground!.pid!++; },
    "moved tab": f => { f.selected.tabs.splice(1, 1); },
    "new root": f => { renameSync(f.root, f.root + "-moved"); mkdirSync(f.root); },
    "agent cwd": f => { f.idle.agent.cwd = f.other; },
    "shell cwd": f => { f.idle.term.foreground!.cwd = f.other; },
    "new document": f => { f.doc.version++; },
    "busy now": f => { f.idle.agent.status = "working"; },
    "disconnect": f => { Object.defineProperty(f.host, "connected", { get: () => false }); },
    "program gone": f => { f.host.hc.terminals.delete(f.idle.agent.localId); },
  };
  for (const [label, mutate] of Object.entries(cases)) {
    await t.test(label, async child => {
      const f = handoffHost(child);
      const plan = await f.prepare();
      assert.ok(plan.state === "prepared");
      mutate(f);
      const result = await f.submit(plan);
      assert.equal(result.state, "changed");
      assert.deepEqual(f.writes, []);
    });
  }
});

test("serial reservation: parallel confirms, stale Enter, no retry or alternative recipient", async t => {
  const f = handoffHost(t);
  const first = await f.prepare();
  const second = await f.prepare();
  assert.ok(first.state === "prepared" && second.state === "prepared");
  const started = deferred<void>(), finish = deferred<void>();
  f.hooks.beforePaste = async () => { started.resolve(); await finish.promise; };
  f.hooks.beforeEnter = () => { f.idle.term.foreground!.cwd = f.other; };
  const initial = f.submit(first);
  await started.promise;
  try {
    assert.equal((await f.submit(first)).state, "changed");
    assert.equal((await f.submit(second)).state, "changed");
  } finally { finish.resolve(); }
  assert.equal((await initial).state, "unknown");
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.submits, []);
  assert.equal((await f.submit(first)).state, "changed");
  assert.deepEqual(f.unsafe, []);
});

test("a transient inventory gap must not rearm a spent turn or an already reviewed sibling lease", async t => {
  const f = handoffHost(t);
  const first = await f.prepare();
  const sibling = await f.prepare();
  assert.ok(first.state === "prepared" && sibling.state === "prepared");
  assert.equal((await f.submit(first)).state, "submitted");
  const prior = f.host.agents;
  f.host.agents = prior.filter(a => a.key !== first.agent);
  assert.equal((await f.prepare()).state, "unavailable");
  f.host.agents = prior;
  assert.equal((await f.submit(sibling)).state, "changed");
  assert.equal((await f.prepare()).state, "unavailable");
  assert.deepEqual(f.submits, [f.idle.agent.localId]);
});

test("an invalid recipient or task consumes its grant; an expired grant never enters the queue", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = handoffHost(t);
  for (const task of ["/exit", "注入\n指令", "\u001b", "  ", "\u202e清空"]) {
    const lease = await f.prepare();
    assert.ok(lease.state === "prepared");
    assert.equal((await f.submit(lease, task)).state, "changed");
    assert.equal((await f.submit(lease)).state, "changed");
  }
  const altered = await f.prepare(), expiring = await f.prepare();
  assert.ok(altered.state === "prepared" && expiring.state === "prepared");
  assert.equal((await f.submit({ ...altered, agent: f.outside.agent.key })).state, "changed");
  assert.equal((await f.submit(altered)).state, "changed");
  t.mock.timers.tick(PROJECT_HANDOFF_LEASE_MS);
  assert.equal((await f.submit(expiring)).state, "changed");
  assert.deepEqual(f.writes, []);
});

test("the final native terminal.get can veto a stale idle list at both paste and Enter", async t => {
  const f = handoffHost(t);
  const { hc } = f.host;
  const { agent, term } = f.idle;
  // Only test-process existence is checked. Both socket operations are in memory.
  term.foreground!.pid = agent.programPid = process.pid;
  hc.send = HcAdapter.prototype.send.bind(hc);
  const writes: string[] = [];
  let reads = 0;
  let racedAt = 0;
  hc["oneShot"] = async (method, p) => {
    assert.equal(method, "terminal.get");
    assert.deepEqual(p, { terminal: term.address });
    const result = structuredClone(term);
    if (++reads === racedAt) result.status = { state: "blocked", kind: "permission" };
    return { result };
  };
  hc["screens"].paste = async (_address, _text, _cols, _rows, _enter, opts) => {
    for (const boundary of ["paste", "enter"]) {
      await opts!.verifyForeground!();
      opts!.checkTarget!();
      writes.push(boundary);
    }
  };
  for (const step of [0, 1, 2]) {
    writes.length = reads = 0;
    racedAt = step;
    term.turn = ++agent.turn!;
    const l = await f.prepare();
    assert.ok(l.state === "prepared");
    const result = await f.submit(l);
    assert.equal(reads, step || 2);
    assert.deepEqual(writes, [["paste", "enter"], [], ["paste"]][step]);
    assert.equal(result.state, step ? "unknown" : "submitted");
    assert.equal((await f.submit(l)).state, "changed");
  }
});
