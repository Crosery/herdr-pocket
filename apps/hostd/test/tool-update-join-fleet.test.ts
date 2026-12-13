import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolUpdateManager } from "../src/toolUpdate.ts";
import type { HostToolId } from "@herdr-pocket/protocol";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

function makeManager(gate: Promise<void>, refresh?: () => Promise<void>) {
  const order: HostToolId[] = [];
  const manager = new ToolUpdateManager({
    getTools: () => ({}),
    getToolBin: () => undefined,
    setToolBin() {},
    setToolVersion() {},
    setLatestVersion() {},
    refreshUpstream: refresh ?? (async () => {}),
  });
  manager.updateOne = async (id) => {
    order.push(id);
    await gate;
    return { id, ok: true, status: id === "hostd" ? "restarting" : "updated", message: "ok" };
  };
  return { manager, order };
}

test("a late hostd request joins a slow tools job exactly once and remains last under a flood of viewers", async () => {
  const gate = latch();
  const { manager, order } = makeManager(gate.promise);
  const first = await manager.startOrJoinUpdate({ targets: ["uniflo"], waitMs: 0 });
  const joined = await Promise.all(Array.from({ length: 1024 }, (_, n) =>
    manager.startOrJoinUpdate({ targets: n % 2 ? ["hostd"] : ["hc", "hostd", "uniflo"], waitMs: 0 }),
  ));
  gate.resolve();
  const final = await manager.startOrJoinUpdate({ targets: ["hostd"] });
  assert.ok(joined.every((j) => j.jobId === first.jobId && j.targets.includes("hostd")));
  assert.deepEqual(order, ["uniflo", "hc", "hostd"]);
  assert.deepEqual(final.completed.map((item) => item.id), order);
  assert.deepEqual(first.targets, ["uniflo"]);
  assert.equal(manager.getStatus("unrelated"), null);
});

test("a request accepted while refreshing upstream still executes in the joined job", async () => {
  const refreshing = latch();
  const gate = latch();
  const { manager, order } = makeManager(Promise.resolve(), async () => {
    refreshing.resolve();
    await gate.promise;
  });
  const first = manager.startOrJoinUpdate({ targets: ["hc"] });
  await refreshing.promise;
  const late = manager.startOrJoinUpdate({ targets: ["hostd"] });
  gate.resolve();
  const [a, b] = await Promise.all([first, late]);
  assert.equal(a.jobId, b.jobId);
  assert.deepEqual(order, ["hc", "hostd"]);
  assert.deepEqual(b.completed.map((item) => item.id), order);
});

test("a fresh component cannot be admitted behind a restarting daemon or mutate an unrelated snapshot", async () => {
  const gate = latch();
  const { manager, order } = makeManager(gate.promise);
  const original = await manager.startOrJoinUpdate({ targets: ["hostd"], waitMs: 0 });
  const late = manager.startOrJoinUpdate({ targets: ["app"], waitMs: 0 });
  gate.resolve();
  await assert.rejects(late, /hostd/);
  assert.equal(manager.getStatus("wrong-job"), null);
  assert.deepEqual(manager.getStatus(original.jobId)?.targets, ["hostd"]);
  assert.deepEqual(order, ["hostd"]);
});
