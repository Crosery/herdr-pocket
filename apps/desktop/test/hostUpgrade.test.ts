import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HOST_UPGRADE_TIMEOUT_MS,
  evaluateHostUpgradeDevice,
  isHostUpgradeActive,
  type HostUpgradeEntry,
} from "../src/lib/hostUpgrade.ts";

function makeEntry(overrides: Partial<HostUpgradeEntry> = {}): HostUpgradeEntry {
  return {
    hostId: "host-home",
    hostName: "测试主机",
    phase: "restarting",
    fromVersion: "0.2.67",
    targetVersion: "0.2.69",
    message: "已触发后台自更新，等待重新上线…",
    startedAt: 1_000_000,
    updatedAt: 1_000_000,
    sawOffline: false,
    ...overrides,
  };
}

test("evaluateHostUpgradeDevice tracks restart offline -> online with newer version as done", () => {
  const start = makeEntry();
  assert.equal(isHostUpgradeActive(start), true);

  // While host is still online on the old version (legacy fire-and-forget downloading in background),
  // stay in active restarting state instead of falsely clearing or failing.
  assert.equal(evaluateHostUpgradeDevice(start, { online: true, version: "0.2.67" }, 1_015_000), null);

  // Host disconnects during launchd/systemd restart: record sawOffline=true.
  const offline = evaluateHostUpgradeDevice(start, { online: false, version: "0.2.67" }, 1_025_000);
  assert.ok(offline);
  assert.equal(offline.next.phase, "restarting");
  assert.equal(offline.next.sawOffline, true);

  // Host reconnects on the newer version: immediately completes with success toast.
  const done = evaluateHostUpgradeDevice(offline.next, { online: true, version: "0.2.69" }, 1_032_000);
  assert.ok(done);
  assert.equal(done.next.phase, "done");
  assert.equal(done.next.targetVersion, "0.2.69");
  assert.equal(isHostUpgradeActive(done.next), false);
  assert.match(done.toast?.text ?? "", /v0\.2\.69/);
  assert.equal(done.toast?.isError, undefined);
});

test("evaluateHostUpgradeDevice detects failed restart returning on stale version after grace window", () => {
  const offline = makeEntry({ sawOffline: true });
  const grace = evaluateHostUpgradeDevice(offline, { online: true, version: "0.2.67" }, 1_040_000);
  assert.ok(grace);
  assert.equal(grace.next.phase, "restarting");
  assert.equal(grace.next.reconnectedOldAt, 1_040_000);

  // Still inside 12s grace window: keep waiting.
  assert.equal(evaluateHostUpgradeDevice(grace.next, { online: true, version: "0.2.67" }, 1_048_000), null);

  // Past grace window and still stuck on old version: fail loudly with actionable Chinese message.
  const failed = evaluateHostUpgradeDevice(grace.next, { online: true, version: "0.2.67" }, 1_055_000);
  assert.ok(failed);
  assert.equal(failed.next.phase, "failed");
  assert.equal(failed.toast?.isError, true);
  assert.match(failed.next.message, /0\.2\.67/);
  assert.match(failed.next.message, /herdr-pocket update/);
});

test("evaluateHostUpgradeDevice times out cleanly after HOST_UPGRADE_TIMEOUT_MS", () => {
  const start = makeEntry();
  const timedOut = evaluateHostUpgradeDevice(start, { online: true, version: "0.2.67" }, start.startedAt + HOST_UPGRADE_TIMEOUT_MS);
  assert.ok(timedOut);
  assert.equal(timedOut.next.phase, "failed");
  assert.equal(timedOut.toast?.isError, true);
  assert.match(timedOut.next.message, /超时/);
});
