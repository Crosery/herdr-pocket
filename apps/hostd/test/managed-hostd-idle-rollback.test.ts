import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { linkTarget, setLink } from "@herdr-pocket/update";
import * as watchdog from "../src/hostdWatchdog.ts";
import { ToolUpdateManager } from "../src/toolUpdate.ts";

const old = {
  ok: true,
  version: "1.0.0",
  release: "releases/1.0.0",
  deviceId: "fixture",
  pid: 101,
  relayReady: true,
  busy: false,
};
const next = { ...old, version: "1.1.0", release: "releases/1.1.0", pid: 102, busy: true };
const plan = { from: old.version, current: old.release, to: next.version, next: next.release };
async function busySuccessor(t: TestContext, offline = false) {
  const root = mkdtempSync(join(tmpdir(), "pocket-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const state of [old, next]) {
    mkdirSync(join(root, state.release), { recursive: true });
    writeFileSync(join(root, state.release, "package.json"), JSON.stringify({ version: state.version }));
  }
  setLink(root, "current", plan.current);
  const ticket = await watchdog.armWatchdog(root, plan, old, { launch: async (_, ready) => ready() });
  setLink(root, "previous", plan.current);
  setLink(root, "current", plan.next);
  let clock = 0,
    live = { ...old },
    restarts = 0;
  const time = {
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
  const status = await watchdog.runWatchdog(root, ticket, {
    ...time,
    probe: async () => ({ ...live }),
    owned: async () => true,
    restart: async () => {
      restarts++;
      live = { ...next, relayReady: !offline };
      if (!offline) throw Error("manager returned nonzero after spawning the candidate");
    },
  });
  assert.equal(status, "deferred");
  assert.equal(restarts, 1);
  assert.equal(linkTarget(root, "current"), plan.current);
  assert.equal(linkTarget(root, "previous"), plan.next);
  const read = () => watchdog.readHostdHandoff(root, old.deviceId, plan.next);
  assert.equal(read()?.rollbackPending, true);
  assert.equal(watchdog.readWatchdog(root)?.rollbackPid, next.pid);
  assert.equal(watchdog.blocksAutomaticUpgrade(root, plan.to), true);
  assert.equal("rollbackPid" in read()!, false);
  return { time, read, root, ticket };
}

for (const offline of [false, true]) {
  test(`a busy replacement resumes only the pending rollback on idle, even when offline=${offline}`, async (t) => {
    const { root, time, read, ticket } = await busySuccessor(t, offline);
    let live = { ...next, relayReady: !offline },
      resumes = 0,
      restarts = 0,
      attempts = 0;
    const manager = new ToolUpdateManager({
      automaticEnabled: () => false,
      getTools: () => ({}),
      getToolBin: (id) => id,
      setToolBin() {},
      setLatestVersion() {},
      setToolVersion() {},
      refreshUpstream: async () => {},
      busy: () => live.busy,
      updateHostd: async () => {
        attempts++;
        throw Error("must never reinstall the failed version");
      },
      hostdHandoff: read,
      resumeRollback: async () => {
        resumes++;
        const claimed = watchdog.claimRollback(root, ticket.id);
        assert.ok(claimed);
        assert.equal(watchdog.claimRollback(root, ticket.id), undefined);
        await watchdog.runWatchdog(root, claimed, {
          ...time,
          probe: async () => ({ ...live }),
          owned: async () => true,
          restart: async () => {
            restarts++;
            assert.equal(live.busy, false);
            live = { ...old, pid: 103 };
          },
        });
      },
    });
    const flood = () => Promise.all(Array.from({ length: 1024 }, () => manager.retryDeferred(!offline)));
    await flood();
    assert.deepEqual(manager.guardState().deferred, ["hostd"]);
    await assert.rejects(manager.startOrJoinUpdate({ targets: ["app"], mode: "fleet" }), /hostd/);
    assert.equal(resumes, 0);
    live.busy = false;
    await flood();
    await flood();
    assert.deepEqual([resumes, restarts, attempts], [1, 1, 0]);
    assert.equal(read()?.status, "rolled_back");
    assert.equal(read()?.rollbackPending, undefined);
    assert.deepEqual(manager.guardState().deferred, []);
    assert.equal(live.release, linkTarget(root, "current"));
  });
}

for (const change of ["busy", "pid", "device", "release", "unowned", "missing", "superseded", "recovered"] as const) {
  test(`a deferred rollback rechecks the specific process, ownership and release links before restart: ${change}`, async (t) => {
    const { root, time, ticket } = await busySuccessor(t);
    const claimed = watchdog.claimRollback(root, ticket.id);
    assert.ok(claimed);
    let live = { ...next, busy: false },
      restarts = 0,
      lookedUp = false;
    const result = await watchdog.runWatchdog(root, claimed, {
      ...time,
      probe: async () => {
        if (lookedUp && change === "missing") throw Error("offline");
        return { ...live };
      },
      owned: async () => {
        lookedUp = true;
        if (change === "busy") live.busy = true;
        if (change === "pid") live.pid++;
        if (change === "device") live.deviceId = "different";
        if (change === "release") live.release += "+other";
        if (change === "superseded") setLink(root, "previous", old.release);
        if (change === "recovered") live = { ...old, pid: 103 };
        return change !== "unowned";
      },
      restart: async () => {
        restarts++;
      },
    });
    assert.equal(restarts, 0);
    assert.equal(
      result,
      change === "busy"
        ? "deferred"
        : change === "superseded"
        ? "superseded"
        : change === "recovered"
        ? "rolled_back"
        : "failed",
    );
  });
}

test("an unrelated or changed installation cannot claim a pending rollback", async (t) => {
  const { root, ticket } = await busySuccessor(t);
  assert.equal(watchdog.claimRollback(root, "wrong"), undefined);
  setLink(root, "previous", plan.current);
  assert.equal(watchdog.claimRollback(root, ticket.id), undefined);
  setLink(root, "previous", plan.next);
  writeFileSync(join(root, plan.current, "package.json"), JSON.stringify({ version: "9.9.9" }));
  assert.equal(watchdog.claimRollback(root, ticket.id), undefined);
});

for (const change of ["none", "pid", "device", "version", "link", "receipt", "relay", "unowned", "missing"] as const) {
  test(`settle a manager-restored original only after two matching health reads: ${change}`, async (t) => {
    const { root, ticket, read } = await busySuccessor(t);
    const state = { ...old, pid: 103 };
    let reads = 0;
    await watchdog.settleRecoveredRollback(root, ticket.id, state.pid, {
      probe: async () => {
        reads++;
        if (change === "missing" && reads === 2) throw Error("probe failed");
        return { ...state };
      },
      owned: async () => {
        if (change === "pid") state.pid++;
        if (change === "device") state.deviceId = "different";
        if (change === "version") state.version = next.version;
        if (change === "relay") state.relayReady = false;
        if (change === "link") setLink(root, "current", next.release);
        if (change === "receipt")
          writeFileSync(join(root, ".hostd-watch.json"), JSON.stringify({ ...ticket, status: "failed" }));
        return change !== "unowned";
      },
    });
    assert.equal(read()?.status, change === "none" ? "rolled_back" : change === "receipt" ? "failed" : "deferred");
    if (change === "none") {
      assert.equal(read()?.rollbackPending, undefined);
      assert.equal(reads, 2);
    }
  });
}
