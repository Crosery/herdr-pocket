import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkTarget, setLink } from "@herdr-pocket/update";
import * as watchdog from "../src/hostdWatchdog.ts";
import { Host, HOSTD_VERSION } from "../src/host.ts";

const old = {
  ok: true,
  deviceId: "fixture",
  release: "releases/1.0.0",
  version: "1.0.0",
  pid: 101,
  busy: false,
  relayReady: true,
};
const next = { ...old, release: "releases/1.1.0", version: "1.1.0", pid: 102 };
const plan = { from: old.version, to: next.version, current: old.release, next: next.release };
function install(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const { release, version } of [old, next]) {
    mkdirSync(join(root, release), { recursive: true });
    writeFileSync(join(root, release, "package.json"), JSON.stringify({ version }));
  }
  setLink(root, "current", old.release);
  return root;
}
const handoff = { launch: async (_id: string, ready: () => void) => ready() };

test("the managed bin wrapper and installer CLI are both exact trusted service paths", () => {
  const cli = "/install/current/apps/hostd/src/cli.ts";
  for (const arg of ["/install/current/apps/hostd/bin/herdr-pocket", "/install/current/apps/hostd/bin/hrp", cli]) {
    const text = `state = running\narguments = {\n${arg}\nrun\n}\npid = 111\nproperties = keepalive | runatload`;
    assert.equal(watchdog.serviceIsOwner("darwin", text, cli, 111), true);
    assert.equal(watchdog.serviceIsOwner("darwin", text.replace(arg, `/other${arg}`), cli, 111), false);
    assert.equal(watchdog.serviceIsOwner("darwin", text.replace("\nrun\n", "\nstatus\n"), cli, 111), false);
  }
  for (const pid of [0, -5, 101])
    assert.equal(watchdog.serviceIsOwner("win32", { ok: true, pid, child: 101 }, cli, 101), false);
  assert.equal(
    watchdog.serviceIsOwner("win32", { ok: true, pid: 88, child: 101, cli: `/other${cli}` }, cli, 101),
    false,
  );
});

test("health remains local on allow-listed hosts without expanding access to RPC callers", async (t) => {
  const host = new Host({
    config: { server: "http://127.0.0.1", token: "fixture", deviceId: "fixture", name: "host" },
    allow: ["viewer"],
    autoStartUniflo: false,
    directBootstrapPath: null,
    log() {},
  });
  t.after(() => host.stop());
  await assert.rejects(host.callLocal("host.info", {}), /forbidden/);
  const health = await host.upgradeHealth();
  assert.equal(health.ok, true);
  assert.equal(health.version, HOSTD_VERSION);
  await assert.rejects(host.callLocal("host.info", {}), /forbidden/);
});

for (const scenario of [
  "starting",
  "transient-rpc",
  "new-busy",
  "busy-race",
  "wrong-owner",
  "dead",
  "unreachable",
] as const) {
  test(`interrupted handoff: ${scenario}`, async (t) => {
    const root = install(t);
    const ticket = await watchdog.armWatchdog(root, plan, old, handoff);
    setLink(root, "previous", old.release);
    setLink(root, "current", next.release);
    let clock = 0,
      probes = 0,
      restarts = 0;
    const status = await watchdog.runWatchdog(root, ticket, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      restart: async () => {
        restarts++;
      },
      owned: async () => scenario !== "wrong-owner",
      probe: async () => {
        probes++;
        if (
          scenario === "unreachable" ||
          (scenario === "dead" && !restarts) ||
          (scenario === "transient-rpc" && probes < 4)
        )
          throw new Error("not ready");
        if (scenario === "dead") return { ...old, pid: 103 };
        if (scenario === "new-busy") return { ...next, busy: true, relayReady: false };
        if (scenario === "wrong-owner") return { ...old, deviceId: "elsewhere" };
        if (scenario === "busy-race") return { ...old, busy: probes > 1 };
        return { ...next, relayReady: probes >= 4 };
      },
    });
    if (scenario === "starting" || scenario === "transient-rpc") {
      assert.equal(status, "healthy");
      assert.equal(restarts, 0);
      assert.equal(linkTarget(root, "current"), next.release);
    } else if (scenario === "wrong-owner") {
      assert.equal(status, "failed");
      assert.equal(restarts, 0);
      assert.equal(linkTarget(root, "current"), old.release);
    } else if (scenario === "dead" || scenario === "unreachable") {
      assert.equal(status, scenario === "dead" ? "rolled_back" : "failed");
      assert.equal(restarts, 1);
      assert.equal(linkTarget(root, "current"), old.release);
    } else {
      assert.equal(status, "deferred");
      assert.equal(restarts, 0);
      assert.equal(linkTarget(root, "current"), old.release);
    }
    assert.ok(probes < 256);
  });
}

test("rollback survives a process restart and prevents an automatic loop only on this install and target", async (t) => {
  const root = install(t);
  const ticket = await watchdog.armWatchdog(root, plan, old, handoff);
  for (const status of ["armed", "rolled_back", "failed", "deferred", "healthy"]) {
    writeFileSync(join(root, ".hostd-watch.json"), JSON.stringify({ ...ticket, status }));
    assert.equal(watchdog.blocksAutomaticUpgrade(root, next.version), status !== "deferred");
    assert.equal(watchdog.blocksAutomaticUpgrade(root, "1.2.0"), status === "armed");
  }
  setLink(root, "current", "releases/1.0.0+another");
  assert.equal(watchdog.blocksAutomaticUpgrade(root, next.version), false);
});

test("one active ticket is exclusive and its live process proof is checked at link commit", async (t) => {
  const root = install(t);
  const ticket = await watchdog.armWatchdog(root, plan, old, handoff);
  const waiting = await Promise.allSettled(
    Array.from({ length: 256 }, () => watchdog.armWatchdog(root, plan, old, handoff)),
  );
  assert.ok(waiting.every((x) => x.status === "rejected"));
  assert.equal(ticket.watcherPid, process.pid);
  watchdog.confirmWatchdog(root, ticket);
  writeFileSync(join(root, ".hostd-watch.json"), JSON.stringify({ ...ticket, watcherPid: 2147483647 }));
  assert.throws(() => watchdog.confirmWatchdog(root, ticket));
  const fresh = await watchdog.armWatchdog(root, plan, old, handoff);
  assert.notEqual(fresh.id, ticket.id);
  assert.throws(() => watchdog.confirmWatchdog(root, ticket));
  assert.equal(watchdog.readWatchdog(root)?.id, fresh.id);
});
