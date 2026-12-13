import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HostdUpdateReceipt } from "@herdr-pocket/protocol";
import { setLink } from "@herdr-pocket/update";
import { Host } from "../src/host.ts";
import * as watchdog from "../src/hostdWatchdog.ts";
import { ToolUpdateManager, type ToolUpdateDeps } from "../src/toolUpdate.ts";

const modes = [undefined, "fleet", "automatic"] as const;
const plan = { from: "1.0.0", to: "1.1.0", current: "releases/1.0.0", next: "releases/1.1.0" };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pocket-ticket-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const version of [plan.from, plan.to]) {
    const dir = join(root, "releases", version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
  }
  setLink(root, "current", plan.current);
  return root;
}

function manager(hostdHandoff?: () => HostdUpdateReceipt | undefined) {
  const started: string[] = [];
  const deps: ToolUpdateDeps = {
    getTools: () => ({ app: "1.0.0" }),
    automaticEnabled: () => true,
    getToolBin: (id) => id,
    setToolBin() {},
    setLatestVersion() {},
    setToolVersion() {},
    refreshUpstream: async () => {},
    hostdHandoff,
  };
  const updates = new ToolUpdateManager(deps);
  updates.updateOne = async (id) => {
    started.push(id);
    return { id, ok: true, status: id === "hostd" ? "restarting" : "updated", message: "ok" };
  };
  return { updates, started };
}

for (const initial of modes) {
  test(`an armed ${
    initial ?? "manual"
  } hostd handoff retains exclusive admission through all update modes`, async () => {
    let status: HostdUpdateReceipt["status"] = "armed";
    const { updates, started } = manager();
    const first = await updates.startOrJoinUpdate({ targets: ["hostd"], mode: initial });
    updates.trackHandoff(initial, () => status);
    const late = await Promise.allSettled(
      Array.from({ length: 1024 }, (_, i) =>
        updates.startOrJoinUpdate({ mode: modes[i % modes.length], targets: ["app"], waitMs: 0 }),
      ),
    );
    assert.equal(late.filter((x) => x.status === "fulfilled").length, 0);
    assert.deepEqual(started, ["hostd"]);
    assert.equal(updates.getStatus(first.jobId)?.completed[0]?.status, "restarting");
    status = "failed";
    await updates.startOrJoinUpdate({ targets: ["app"] });
    assert.deepEqual(started, ["hostd", "app"]);
  });
}

for (const outcome of ["deferred", "failed", "healthy", "rolled_back", "superseded"] as const) {
  test(`a new process rejects updates before the watcher finishes and releases the fence on ${outcome}`, async (t) => {
    const root = fixture(t);
    const deviceId = "fixture";
    const ticket = await watchdog.armWatchdog(
      root,
      plan,
      {
        ok: true,
        deviceId,
        version: plan.from,
        release: plan.current,
        relayReady: true,
        busy: false,
        pid: process.pid,
      },
      { launch: async (_id, ready) => ready() },
    );
    setLink(root, "previous", plan.current);
    setLink(root, "current", plan.next);
    const read = (release: string) => watchdog.readHostdHandoff(root, deviceId, release);
    const receipt = { id: ticket.id, status: "armed", fromVersion: plan.from, toVersion: plan.to };
    for (const release of [plan.current, plan.next]) {
      assert.deepEqual(read(release), receipt, "only opaque id, public versions and status leave the host");
    }
    assert.equal(read("releases/2.0.0"), undefined);
    assert.equal(watchdog.readHostdHandoff(root, "other", plan.next), undefined);
    const { updates, started } = manager(() => read(plan.next));
    assert.deepEqual(updates.guardState().hostd, receipt);
    for (const mode of modes) {
      await assert.rejects(updates.startOrJoinUpdate({ mode, targets: ["app"] }), /hostd/);
      await assert.rejects(updates.startOrJoinUpdate({ mode, targets: ["hostd"] }), /hostd/);
    }
    await assert.rejects(updates.scheduleAutomatic(["app"]), /hostd/);
    assert.deepEqual(started, []);
    writeFileSync(join(root, ".hostd-watch.json"), JSON.stringify({ ...ticket, status: outcome }));
    assert.deepEqual(updates.guardState().hostd, { ...receipt, status: outcome });
    await updates.startOrJoinUpdate({ mode: "fleet", targets: ["app"] });
    assert.deepEqual(started, ["app"]);
  });
}

test("a deferred handoff is consumed before admission and cannot rewrite a later job", async () => {
  const { updates, started } = manager();
  await updates.startOrJoinUpdate({ targets: ["hostd"], mode: "fleet" });
  updates.trackHandoff("fleet", () => "deferred");
  const late = await updates.startOrJoinUpdate({ targets: ["app"], mode: "fleet" });
  assert.deepEqual(late.tools.guard?.deferred, ["hostd"]);
  assert.equal(late.completed[0]?.status, "updated");
  await updates.retryDeferred();
  assert.deepEqual(started, ["hostd", "app", "hostd"]);
});

test("upgrade-health observes an in-flight component write but never counts its own restart", async (t) => {
  const host = new Host({
    config: { server: "http://127.0.0.1", name: "host", token: "fixture", deviceId: "fixture" },
    autoStartUniflo: false,
    autoUpgrade: false,
    log() {},
  });
  t.after(() => host.stop());
  host.checkUpstream = async () => {};
  const samples: boolean[] = [];
  host.toolUpdater.updateOne = async (id) => {
    samples.push((await host.upgradeHealth()).busy);
    return { id, ok: true, status: "updated", message: "ok" };
  };
  await host.callLocal("tools.update", { targets: ["app", "hostd"] });
  assert.deepEqual(samples, [true, false]);
  assert.equal((await host.upgradeHealth()).busy, false);
});

test("the first running response binds the handoff even if the final status reply is lost during restart", async (t) => {
  const root = fixture(t);
  const { updates } = manager();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  updates.updateOne = async (id) => {
    if (id === "app") await pending;
    return { id, ok: true, status: id === "hostd" ? "restarting" : "updated", message: "ok" };
  };
  const early = await updates.startOrJoinUpdate({ mode: "fleet", targets: ["app"], waitMs: 0 });
  assert.equal(early.handoffId, undefined);
  const first = await updates.startOrJoinUpdate({ mode: "fleet", targets: ["hostd"], waitMs: 0 });
  const joined = updates.startOrJoinUpdate({ mode: "fleet", targets: ["hostd"] });
  finish();
  const last = await joined;
  assert.match(first.handoffId ?? "", /^[a-f0-9-]{36}$/);
  assert.equal(first.handoffId, last.handoffId);
  const ticket = await watchdog.armWatchdog(
    root,
    plan,
    {
      ok: true,
      deviceId: "fixture",
      version: plan.from,
      release: plan.current,
      relayReady: true,
      busy: false,
      pid: process.pid,
    },
    { id: first.handoffId, launch: async (_id, ready) => ready() },
  );
  assert.equal(ticket.id, first.handoffId);
  const another = await updates.startOrJoinUpdate({ targets: ["hostd"], waitMs: 0 });
  assert.notEqual(another.handoffId, first.handoffId);
});

test("a component failure prevents a guarded restart from hiding a failed tool result", async () => {
  const { updates, started } = manager();
  updates.updateOne = async (id) => {
    started.push(id);
    if (id === "app") throw new Error("readback failed");
    return { id, ok: true, status: "restarting", message: "ok" };
  };
  const snap = await updates.startOrJoinUpdate({ targets: ["app", "hostd"], mode: "fleet" });
  assert.deepEqual(started, ["app"]);
  assert.deepEqual(
    snap.completed.map((item) => item.status),
    ["failed", "failed"],
  );
});
