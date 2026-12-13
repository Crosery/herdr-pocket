import assert from "node:assert/strict";
import { test } from "node:test";
import { runToolUpdate, type ToolUpdateRpc } from "../src/index.ts";

const guard = { autoInstall: true, staged: {}, deferred: [] };
const fromVersion = "1.0.0";
const toVersion = "1.1.0";
const job = {
  jobId: "job",
  handoffId: "pending",
  running: true,
  targets: ["hostd"],
  hostVersion: fromVersion,
  completed: [],
};
const reason = "watchdog did not become ready";
const failure = { ...job, running: false, completed: [{ id: "hostd", status: "failed", ok: false, message: reason }] };
const armed = { id: job.handoffId, fromVersion, toVersion, status: "armed" };
const previous = { id: "prior", fromVersion: "0.9.0", toVersion: fromVersion, status: "healthy" };
const info = (hostd?: object, version = fromVersion) => ({ version, tools: { guard: { ...guard, hostd } } });
for (const first of ["rejected", "missing", "received"]) {
  for (const handoff of ["absent", "cleared", "restored"]) {
    test(`watcher startup failed, first status ${first} and ticket ${handoff}: recover original error without another write`, async () => {
      let t = 0,
        reads = 0,
        writes = 0;
      const ids: string[] = [];
      const rpc = async (_: string, method: string, params: { jobId?: string }) => {
        if (method === "tools.update") {
          writes++;
          return job;
        }
        if (method === "tools.updateStatus") {
          ids.push(params.jobId!);
          if (ids.length === 1 && first === "rejected") throw Error("lost read");
          if (ids.length === 1 && first === "missing") return null;
          return failure;
        }
        reads++;
        if (reads === 1 || handoff === "absent") return info();
        if (reads === 2) return info(armed);
        return info(handoff === "restored" ? previous : undefined);
      };
      const result = await runToolUpdate({
        hostId: "host",
        mode: "fleet",
        targets: ["hostd"],
        tools: { guard },
        fromVersion,
        targetVersion: toVersion,
        rpc: rpc as ToolUpdateRpc,
        now: () => t,
        sleep: async (n) => {
          t += n;
        },
      });
      assert.equal(result.status, "failed");
      assert.equal(result.message, reason);
      assert.equal(result.snapshot?.jobId, job.jobId);
      assert.equal(result.receipt, undefined);
      assert.equal(writes, 1);
      assert.deepEqual(ids, first === "received" ? [job.jobId] : [job.jobId, job.jobId]);
    });
  }
}

test("never query the old job on a replacement that has not published its receipt yet", async () => {
  let t = 0,
    writes = 0,
    reads = 0,
    status = 0;
  const rpc = async (_: string, method: string) => {
    if (method === "tools.update") {
      writes++;
      return job;
    }
    if (method === "tools.updateStatus") {
      status++;
      return null;
    }
    return [
      info(),
      info(armed),
      info(undefined, toVersion),
      info(previous, toVersion),
      info({ ...armed, status: "healthy" }, toVersion),
    ][reads++];
  };
  const res = await runToolUpdate({
    hostId: "host",
    mode: "fleet",
    targets: ["hostd"],
    tools: { guard },
    fromVersion,
    targetVersion: toVersion,
    rpc: rpc as ToolUpdateRpc,
    now: () => t,
    sleep: async (n) => {
      t += n;
    },
  });
  assert.equal(res.status, "completed");
  assert.equal(status, 1);
  assert.equal(writes, 1);
});
