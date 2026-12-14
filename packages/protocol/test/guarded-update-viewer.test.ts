import assert from "node:assert/strict";
import { test } from "node:test";
import * as api from "../src/index.ts";
import type { HostdUpdateReceipt, ToolUpdateJobSnapshot } from "../src/index.ts";

const fromVersion = "1.0.0";
const toVersion = "1.1.0";
const guard = { autoInstall: true, staged: {}, deferred: [] };
const tools = { guard, hc: fromVersion, latest: { hc: toVersion, hostd: toVersion, checkedAt: 1 } };
const receipt: HostdUpdateReceipt = { id: "handoff", fromVersion, toVersion, status: "healthy" };
const online = (r: Partial<HostdUpdateReceipt> = {}, version = toVersion) => ({
  version,
  tools: { ...tools, guard: { ...guard, hostd: { ...receipt, ...r } } },
});
const start: ToolUpdateJobSnapshot = {
  jobId: "job",
  handoffId: receipt.id,
  hostVersion: fromVersion,
  targets: ["hostd"],
  startedAt: 1,
  tools,
  running: true,
  completed: [],
  current: "hostd",
};
const installed: ToolUpdateJobSnapshot = {
  ...start,
  running: false,
  completed: [
    { id: "hostd", ok: true, status: "restarting", fromVersion, toVersion, handoffId: receipt.id, message: "pending" },
  ],
};

function fixture(responses: unknown[]) {
  let clock = 0;
  const calls: { host: string; method: string; params: any }[] = [];
  const args = {
    hostId: "host",
    targets: ["hostd"],
    tools,
    fromVersion,
    targetVersion: toVersion,
    mode: "fleet",
    now: () => clock,
    sleep: async (n: number) => {
      clock += n;
    },
    rpc: async (host: string, method: string, params: any) => {
      calls.push({ host, method, params });
      if (calls.length > 400) throw Error("unexpected loop");
      const answer = responses.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return {
    run: (extra: object = {}) => api.runToolUpdate({ ...args, ...extra }),
    calls,
    writes: () => calls.filter((c) => c.method === "tools.update"),
  };
}
const before = { version: fromVersion, tools };

test("no speculative fleet or automatic RPC to hosts without positive capability", async () => {
  for (const bad of [undefined, {}, { guard: {} }, { guard: { autoInstall: "true" } }]) {
    const f = fixture([]);
    assert.equal((await f.run({ tools: bad })).status, "unsupported");
    assert.deepEqual(f.calls, []);
  }
  const stale = fixture([{ version: fromVersion, tools: {} }]);
  assert.equal((await stale.run()).status, "unsupported");
  assert.equal(stale.writes().length, 0);
  const denied = fixture([]);
  assert.equal(
    (await denied.run({ mode: "automatic", tools: { guard: { ...guard, autoInstall: false } } })).status,
    "unsupported",
  );
  assert.equal(denied.writes().length, 0);
});

test("a disconnected job can converge by its original ticket only, with no write retry", async () => {
  const f = fixture([
    before,
    start,
    null,
    new Error("offline"),
    online({ id: "other" }),
    online({ status: "armed" }),
    online(),
  ]);
  const result = await f.run();
  assert.equal(result.status, "completed");
  assert.deepEqual(result.receipt, receipt);
  assert.equal(f.writes().length, 1);
  assert.equal(f.writes()[0].params.mode, "fleet");
  assert.equal(f.writes()[0].params.waitMs, 0);
  assert.deepEqual(
    f.calls.filter((c) => c.method === "tools.updateStatus").map((c) => c.params.jobId),
    [start.jobId],
  );
  assert.equal(f.calls.filter((c) => c.method === "host.info").length, 5);
});

test("lost write acknowledgement and malformed snapshots cannot become a successful install", async () => {
  for (const bad of [
    new Error("lost"),
    null,
    { ...installed, jobId: "" },
    { ...installed, completed: [] },
    { ...installed, targets: ["app"] },
    { ...installed, handoffId: "swapped" },
    { ...installed, completed: [{ ...installed.completed[0], handoffId: undefined }], handoffId: undefined },
    { ...installed, completed: [{ ...installed.completed[0], status: "up_to_date", toVersion: fromVersion }] },
  ]) {
    const f = fixture([before, bad, online()]);
    assert.equal((await f.run()).status, "failed");
    assert.equal(f.writes().length, 1);
  }
  for (const wrong of [{ jobId: "other" }, { handoffId: "swapped" }, { hostVersion: "9.0.0" }]) {
    const f = fixture([before, start, { ...installed, ...wrong }, online()]);
    assert.equal((await f.run()).status, "failed");
    assert.equal(f.writes().length, 1);
  }
});

test("an armed ticket and a matching daemon version are insufficient until the watcher settles", async () => {
  for (const status of ["rolled_back", "failed", "superseded"] as const) {
    const f = fixture([before, installed, online({ status: "armed" }), online({ status })]);
    const result = await f.run();
    assert.equal(result.status, "failed");
    assert.equal(result.receipt?.status, status);
  }
  const busy = fixture([before, installed, online({ status: "deferred" }, fromVersion)]);
  assert.equal((await busy.run()).status, "deferred");
  const rollingBack = fixture([before, installed, online({ status: "deferred", rollbackPending: true })]);
  const res = await rollingBack.run();
  assert.equal(res.status, "failed");
  assert.match(res.message, /回滚/);
});

test("mismatched identity, release, daemon readback and silent hosts never succeed", async () => {
  for (const bad of [
    online({ fromVersion: "0.9.0" }),
    online({ toVersion: "2.0.0" }),
    online({}, fromVersion),
    online({ id: "old" }),
    online({ status: "armed" }),
    { version: toVersion },
    new Error("timeout"),
  ]) {
    const f = fixture([before, installed, bad]);
    assert.equal((await f.run()).status, "failed");
    assert.ok(f.calls.length < 400);
    assert.equal(f.writes().length, 1);
  }
});

test("fleet stages helper bytes, preserves deferred and refuses to infer unreported targets", async () => {
  const staged = { id: "hc", status: "staged", ok: true, message: "next launch", toVersion };
  const busy = { id: "app", status: "deferred", ok: false, message: "busy" };
  const targets = ["app", "hc"];
  for (const [completed, expected] of [
    [[staged, busy], "deferred"],
    [[staged], "failed"],
    [[staged, { ...busy, status: "failed" }], "failed"],
    [[staged, { ...busy, status: "updated", ok: true }], "completed"],
  ] as const) {
    const f = fixture([before, { ...start, running: false, targets, completed }]);
    const result = await f.run({ targets });
    assert.equal(result.status, expected);
    if (expected !== "failed") assert.match(result.message, /next launch/);
  }
  const initial = { ...start, targets: ["hc", "hostd"] };
  const unproven = fixture([before, initial, null, online()]);
  assert.equal((await unproven.run({ targets: initial.targets })).status, "failed");
  const seen = online();
  seen.tools.guard.staged = { hc: toVersion };
  const complete = fixture([before, initial, null, seen]);
  const result = await complete.run({ targets: ["hostd", "hc", "hc"] });
  assert.equal(result.status, "completed");
  assert.deepEqual(complete.writes()[0].params.targets, ["hc", "hostd"]);
  assert.match(result.message, /下次/);
});

test("cancellation fences a delayed guard, and a hanging status cannot retain an abandoned view", async () => {
  for (const point of ["host.info", "tools.updateStatus"]) {
    const ctl = new AbortController();
    const pending = Promise.withResolvers();
    const calls = [];
    const f = fixture([]);
    const result = await f.run({
      signal: ctl.signal,
      rpc: async (_, method) => {
        calls.push(method);
        if (method === point) {
          queueMicrotask(() => ctl.abort());
          return pending.promise;
        }
        return method === "tools.update" ? start : before;
      },
    });
    assert.equal(result.status, "failed");
    pending.resolve(before);
    await Promise.resolve();
    assert.equal(calls.filter((c) => c === "tools.update").length, point === "host.info" ? 0 : 1);
  }
});

test("a malformed component result cannot turn an unverified batch green", async () => {
  for (const item of [
    { id: "hc", status: "staged", ok: true },
    { id: "app", status: "staged", ok: true, toVersion },
    { id: "app", status: "unknown", ok: true },
    { id: "hostd", status: "up_to_date", ok: true, toVersion },
  ]) {
    const f = fixture([before, { ...start, targets: [item.id], running: false, completed: [item] }]);
    assert.equal((await f.run({ targets: [item.id] })).status, "failed");
  }
});

test("manual attach consumes the original reply and never sends a second update", async () => {
  const f = fixture([online()]);
  assert.equal((await f.run({ initial: installed, mode: undefined })).status, "completed");
  assert.equal(f.writes().length, 0);
});
