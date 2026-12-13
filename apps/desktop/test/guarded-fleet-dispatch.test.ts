import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import * as viewer from "../src/lib/hostUpgrade.ts";
import { liveStore } from "../src/lib/store.ts";

const guard = { autoInstall: false, staged: {}, deferred: [] };
const tools = { guard, latest: { hostd: "1.1.0", hc: "1.1.0" } };
const entry = (n: number) => ({
  hostId: `h${n}`,
  hostName: `n${n}`,
  tools,
  targets: ["hostd"],
  fromVersion: "1.0.0",
  targetVersion: "1.1.0",
});
const fleet = (count: number) => Array.from({ length: count }, (_, i) => entry(i));
const proof = (id: string, status = "healthy") => ({
  version: "1.1.0",
  tools: { guard: { ...guard, hostd: { id, fromVersion: "1.0.0", toVersion: "1.1.0", status } } },
});
const result = (id: string, status = "restarting") => ({
  jobId: `job-${id}`,
  handoffId: id,
  running: false,
  targets: ["hostd"],
  hostVersion: "1.0.0",
  tools,
  completed: [
    {
      id: "hostd",
      status,
      ok: status === "restarting",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      handoffId: id,
      message: status,
    },
  ],
});
const before = { version: "1.0.0", tools };
afterEach(() => {
  viewer.resetLocalHostCoUpgradeDedup();
  for (const id of Object.keys(viewer.hostUpgradeStore.get().byHost)) viewer.dismissHostUpgrade(id);
  liveStore.set({ devices: {} });
});

test("a newer relay version cannot settle a guarded restart", () => {
  const row = {
    ...entry(0),
    phase: "restarting",
    guarded: true,
    handoffId: "h0",
    sawOffline: true,
    startedAt: 1,
    updatedAt: 1,
    message: "armed",
  };
  assert.equal(viewer.evaluateHostUpgradeDevice(row, { online: true, version: "1.1.0" }, 2), null);
});

test("one verified canary, then at most three outstanding hosts, single flight under 1024 clicks", async () => {
  const jobs = fleet(24);
  const waiting = new Map();
  const writes = [];
  const settled = [];
  const rpc = async (id, method, params) => {
    if (method === "host.info") return writes.includes(id) ? proof(id) : before;
    assert.equal(method, "tools.update");
    assert.equal(params.mode, "fleet");
    assert.deepEqual(params.targets, ["hostd"]);
    writes.push(id);
    const reply = Promise.withResolvers();
    waiting.set(id, reply);
    return reply.promise;
  };
  const runs = Array.from({ length: 1024 }, () =>
    viewer.dispatchFleetUpdates(jobs, { rpc, onResult: (r) => settled.push(r.hostId) }),
  );
  await turn();
  assert.deepEqual(writes, ["h0"]);
  assert.equal(viewer.fleetUpdateStore.get().running, true);
  while (waiting.size) {
    const group = [...waiting];
    assert.equal(group.length, Math.min(settled.length === 0 ? 1 : 3, jobs.length - settled.length));
    for (const [id, reply] of group.reverse()) {
      waiting.delete(id);
      reply.resolve(result(id));
      await turn();
      if (waiting.size && group.some(([k]) => waiting.has(k)))
        assert.equal(writes.length, settled.length + waiting.size);
    }
  }
  const outputs = await Promise.all(runs);
  assert.equal(viewer.fleetUpdateStore.get().running, false);
  assert.equal(settled.length, 24);
  assert.deepEqual(
    writes,
    jobs.map((j) => j.hostId),
  );
  for (const results of outputs) {
    assert.equal(results.length, 24);
    assert.ok(results.every((r) => r.status === "completed"));
  }
});

test("legacy skipped, duplicate hosts merged, armed or unrelated receipt keeps the batch locked, rollback pauses the rest", async () => {
  const writes = [];
  const reads = [proof("h0", "armed"), proof("other"), proof("h0", "rolled_back")];
  const ticks = [];
  const rpc = async (id, method, params) => {
    if (method === "host.info") return writes.includes(id) ? reads.shift() : before;
    writes.push(id);
    assert.deepEqual(params.targets, ["hc", "hostd"]);
    const reply = result(id);
    reply.targets = params.targets;
    reply.completed.unshift({ id: "hc", status: "staged", ok: true, message: "next launch", toVersion: "1.1.0" });
    return reply;
  };
  const request = viewer.dispatchFleetUpdates(
    [{ ...entry(99), tools: {} }, entry(0), { ...entry(0), targets: ["hc"] }, entry(1)],
    { rpc, sleep: () => new Promise((r) => ticks.push(r)) },
  );
  for (let i = 0; i < 2; i++) {
    await turn();
    liveStore.set({ devices: { h0: { id: "h0", kind: "host", version: "1.1.0", online: true } } });
    const current = viewer.hostUpgradeStore.get().byHost.h0;
    assert.equal(current.phase, "restarting");
    assert.equal(current.handoffId, "h0");
    assert.equal(viewer.fleetUpdateStore.get().running, true);
    assert.deepEqual(writes, ["h0"]);
    ticks.shift()();
  }
  const results = await request;
  assert.deepEqual(
    results.map((r) => r.status),
    ["unsupported", "failed", "paused"],
  );
  assert.equal(viewer.hostUpgradeStore.get().byHost.h0.phase, "failed");
  assert.match(results[1].message, /回滚/);
  assert.deepEqual(writes, ["h0"]);
});

test("finish all in-flight peers, pause only the untouched cohorts on failure", async () => {
  const written = new Set();
  const rpc = async (id, method) => {
    if (method === "host.info") return written.has(id) ? proof(id) : before;
    written.add(id);
    if (id === "h2") throw Error("lost write reply");
    return result(id, id === "h1" ? "deferred" : "restarting");
  };
  const output = await viewer.dispatchFleetUpdates(fleet(6), { rpc });
  assert.deepEqual([...written], ["h0", "h1", "h2", "h3"]);
  assert.deepEqual(
    output.map((r) => r.status),
    ["completed", "deferred", "failed", "completed", "paused", "paused"],
  );
  assert.equal(viewer.hostUpgradeStore.get().byHost.h1.phase, "deferred");
});

test("disconnect fences even a late read that arrives during a new batch on the same host", async () => {
  const stalled = Promise.withResolvers();
  const oldWrites = [];
  const first = viewer.dispatchFleetUpdates(fleet(4), {
    rpc: async (id, method) => {
      if (method === "host.info") return stalled.promise;
      oldWrites.push(id);
      return result(id);
    },
  });
  await turn();
  viewer.resetLocalHostCoUpgradeDedup();
  let written = false;
  const next = viewer.dispatchFleetUpdates(fleet(1), {
    rpc: async (id, method) => {
      if (method === "host.info") return written ? proof(id) : before;
      written = true;
      return result(id);
    },
  });
  stalled.resolve(before);
  assert.equal((await next)[0].status, "completed");
  assert.ok((await first).every((r) => r.status === "paused" || r.status === "failed"));
  assert.deepEqual(oldWrites, []);
  assert.equal(viewer.hostUpgradeStore.get().byHost.h0.phase, "done");
});

test("dismissing a pending guarded host cannot let it overwrite the replacement operation", async () => {
  const gate = Promise.withResolvers();
  const sender = async (_, method) => (method === "host.info" ? gate.promise : result("h0", "failed"));
  const first = viewer.dispatchFleetUpdates(fleet(1), { rpc: sender });
  await turn();
  viewer.dismissHostUpgrade("h0");
  const replacement = {
    ...entry(0),
    phase: "running",
    guarded: true,
    startedAt: 1,
    updatedAt: 1,
    message: "replacement",
    sawOffline: false,
  };
  viewer.hostUpgradeStore.set({ byHost: { h0: replacement } });
  gate.resolve(before);
  await first;
  assert.equal(viewer.hostUpgradeStore.get().byHost.h0, replacement);
});
