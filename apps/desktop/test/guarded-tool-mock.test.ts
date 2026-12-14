import assert from "node:assert/strict";
import test from "node:test";
import { runToolUpdate } from "@herdr-pocket/protocol";
import { mockApi } from "../src/lib/mock.ts";

const rpc = mockApi.call.bind(mockApi);
test("desktop demo guards batches, reports the live version and only answers for its own job", async () => {
  const hostId = "dev-mac";
  const info = await rpc(hostId, "host.info", {});
  const check = await rpc(hostId, "tools.check", {});
  assert.equal(check.hostVersion, info.version);
  assert.deepEqual(check.tools.guard, { autoInstall: false, staged: {}, deferred: [] });
  await assert.rejects(rpc(hostId, "tools.update", { mode: "automatic", targets: ["hc"] }), /自动安装/);
  const request = { hostId, mode: "fleet" as const, tools: info.tools, fromVersion: info.version, rpc };
  const res = await runToolUpdate({ ...request, targets: ["hostd", "app", "hc", "hc"] });
  assert.equal(res.status, "deferred");
  assert.deepEqual(
    res.snapshot?.completed.map((x) => x.status),
    ["deferred", "staged", "deferred"],
  );
  assert.equal(res.snapshot?.tools.hc, info.tools.hc);
  assert.equal(res.snapshot?.tools.guard?.staged.hc, info.tools.latest.hc);
  assert.deepEqual(res.snapshot?.tools.guard?.deferred, ["app", "hostd"]);
  assert.equal(await rpc(hostId, "tools.updateStatus", { jobId: "other" }), null);
  assert.deepEqual(await rpc(hostId, "tools.updateStatus", { jobId: res.snapshot?.jobId }), res.snapshot);
  const after = await rpc(hostId, "host.info", {});
  after.tools.guard.deferred.length = 0;
  delete after.tools.guard.staged.hc;
  assert.deepEqual((await rpc(hostId, "host.info", {})).tools.guard, res.snapshot?.tools.guard);
  const manual = await runToolUpdate({ hostId, targets: ["app"], rpc });
  assert.equal(manual.status, "completed");
  assert.equal(manual.snapshot?.tools.app, info.tools.latest.app);
  assert.notEqual(manual.snapshot?.jobId, res.snapshot?.jobId);
  assert.equal(await rpc(hostId, "tools.updateStatus", { jobId: res.snapshot?.jobId }), null);
});

test("desktop demo verifies an exact healthy hostd receipt independently of staged uniflo", async () => {
  const hostId = "dev-linux";
  const info = await rpc(hostId, "host.info", {});
  const result = await runToolUpdate({
    hostId,
    targets: ["hostd", "uniflo"],
    mode: "fleet",
    tools: info.tools,
    fromVersion: info.version,
    rpc,
  });
  assert.equal(result.status, "completed", result.message);
  const after = await rpc(hostId, "host.info", {});
  assert.equal(result.receipt?.status, "healthy");
  assert.equal(result.receipt?.id, result.snapshot?.handoffId);
  assert.equal(after.version, info.tools.latest.hostd);
  assert.equal(after.tools.uniflo, info.tools.uniflo);
  assert.deepEqual(after.tools.guard.staged, { uniflo: info.tools.latest.uniflo });
  assert.equal((await rpc(hostId, "tools.check", {})).hostVersion, after.version);
});
