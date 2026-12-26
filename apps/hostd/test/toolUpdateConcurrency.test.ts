import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { runToolUpdate, type GuardedUpdateMode, type HostToolId, type ToolUpdateJobSnapshot } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { ToolUpdateManager } from "../src/toolUpdate.ts";

function fixture(t: TestContext) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const writes: Array<{ id: HostToolId; mode?: GuardedUpdateMode; force?: boolean }> = [];
  let automatic = true;
  const manager = new ToolUpdateManager({
    getTools: () => ({ app: "1.0.0", herdr: "1.0.0" }),
    setToolVersion() {}, setLatestVersion() {}, setToolBin() {},
    getToolBin: (id) => id,
    automaticEnabled: () => automatic,
    refreshUpstream: async () => {},
  });
  manager.updateOne = async (id, _progress, mode, force) => {
    writes.push({ id, mode, force });
    await gate;
    return { id, status: "updated", ok: true, message: "ok" };
  };
  t.after(release);
  return { manager, writes, release, disable: () => { automatic = false; } };
}

function assertDeferred(reply: ToolUpdateJobSnapshot, expected: HostToolId[], active?: ToolUpdateJobSnapshot) {
  assert.equal(reply.running, false);
  assert.notEqual(reply.finishedAt, undefined);
  assert.equal(reply.current, undefined);
  assert.equal(reply.handoffId, undefined);
  assert.notEqual(reply.jobId, active?.jobId);
  assert.deepEqual(reply.targets, expected);
  assert.deepEqual(reply.completed.map((item) => item.id), expected);
  for (const item of reply.completed) {
    assert.equal(item.status, "deferred");
    assert.equal(item.ok, false);
    assert.equal(item.handoffId, undefined);
    assert.match(item.message, /重试/);
    assert.doesNotMatch(item.message, /自动重试/);
  }
}

test("tools.update contention completes the viewer request as deferred, without polling, retries or unrelated proof", async (t) => {
  const { manager, writes, release } = fixture(t);
  const host = new Host({
    config: { deviceId: "fixture", server: "https://pocket.example.com", token: "fixture", name: "host" },
    autoStartUniflo: false, autoUpgrade: false, log() {},
  });
  host.toolUpdater = manager;
  t.after(() => host.stop());
  const active = await host.callLocal("tools.update", { targets: ["app"], mode: "fleet", waitMs: 0 });
  const calls: string[] = [];
  const targets: HostToolId[] = ["hostd", "herdr"];
  const result = await runToolUpdate({
    hostId: "fixture", targets, force: true,
    rpc: (_hostId, method, params) => {
      calls.push(method);
      return host.callLocal(method, params);
    },
    sleep: async () => assert.fail("a rejected admission is not a running job"),
  });
  assert.equal(result.status, "deferred", result.message);
  assert.deepEqual(calls, ["tools.update"]);
  assertDeferred(result.snapshot!, ["herdr", "hostd"], active); // The viewer moves hostd last.
  assert.equal(manager.getStatus(result.snapshot!.jobId), null);
  assert.deepEqual(manager.getStatus(active.jobId)?.targets, ["app"]);
  assert.deepEqual(manager.guardState().deferred, []);
  await assert.rejects(host.callLocal("tools.update", { targets, mode: "automatic" }), /关闭|未开启/);
  release();
  const end = await manager.startOrJoinUpdate({ targets: ["app"], mode: "fleet" });
  assert.equal(end.jobId, active.jobId);
  await manager.retryDeferred();
  assert.deepEqual(writes.map(({ id }) => id), ["app"]);
});

const modes = [undefined, "fleet", "automatic"] as const;
for (const mode of modes) {
  test(`${mode ?? "manual"}: admit same-mode additions once and never merge other modes during a burst`, async (t) => {
    const { manager, writes, release, disable } = fixture(t);
    const active = await manager.startOrJoinUpdate({ targets: ["app"], mode, waitMs: 0 });
    const same = { mode, targets: ["hostd", "herdr", "herdr"] as HostToolId[], waitMs: 0 };
    const sameReplies = await Promise.all(same.targets.map(() => manager.startOrJoinUpdate(same, "defer")));
    for (const snap of sameReplies) {
      assert.equal(snap.jobId, active.jobId);
      assert.equal(snap.running, true);
      assert.deepEqual(snap.targets, ["app", "herdr", "hostd"]);
      assert.ok(snap.handoffId);
      assert.equal(snap.handoffId, sameReplies[0]!.handoffId);
    }
    const others = modes.filter((other) => other !== mode);
    const replies = await Promise.all(others.flatMap((other) => same.targets.map(() =>
      manager.startOrJoinUpdate({ ...same, mode: other, force: true }, "defer"))));
    for (const snap of replies) assertDeferred(snap, ["hostd", "herdr"], active);
    if (mode !== "automatic") {
      disable();
      await assert.rejects(manager.startOrJoinUpdate({ ...same, mode: "automatic" }, "defer"), /未开启/);
    }
    release();
    const done = await manager.startOrJoinUpdate({ ...same, waitMs: undefined }, "defer");
    assert.equal(done.running, false);
    assert.deepEqual(writes.map((item) => item.id), ["app", "herdr", "hostd"]);
    assert.ok(writes.every((item) => item.mode === mode && !item.force));
    assert.deepEqual(manager.guardState().deferred, []);
  });
}

test("a caller cannot inherit or escalate manual force by extending another request", async (t) => {
  for (const force of [true, false]) {
    const { manager, release, writes } = fixture(t);
    const active = await manager.startOrJoinUpdate({ targets: ["app"], force, waitMs: 0 });
    const other = await manager.startOrJoinUpdate({ targets: ["hostd"], force: !force, waitMs: 0 }, "defer");
    assertDeferred(other, ["hostd"], active);
    release();
    await manager.startOrJoinUpdate({ targets: ["app"], force });
    assert.deepEqual(writes.map((item) => [item.id, item.force]), [["app", force]]);
  }
});

test("late additions during host restart and armed watcher fences defer without taking the handoff", async (t) => {
  const { manager, writes, release } = fixture(t);
  const active = await manager.startOrJoinUpdate({ targets: ["hostd"], waitMs: 0 });
  assert.ok(active.handoffId);
  const late = { targets: ["app"] as HostToolId[], waitMs: 0 };
  assertDeferred(await manager.startOrJoinUpdate(late, "defer"), late.targets, active);
  release();
  await manager.startOrJoinUpdate({ targets: ["hostd"] });
  manager.trackHandoff(undefined, () => "armed");
  assertDeferred(await manager.startOrJoinUpdate(late, "defer"), late.targets, active);
  assert.deepEqual(writes.map((item) => item.id), ["hostd"]);
  assert.deepEqual(manager.guardState().deferred, []);
  await assert.rejects(manager.startOrJoinUpdate(late), /重启/);
});
