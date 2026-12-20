import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { linkTarget, setLink } from "@herdr-pocket/update";
import { Host } from "../src/host.ts";
import {
  armWatchdog,
  blocksAutomaticUpgrade,
  readHostdHandoff,
  readWatchdog,
  runWatchdog,
  supersedeTerminalWatchdogBlock,
  type RuntimeHealth,
} from "../src/hostdWatchdog.ts";
import { ToolUpdateManager, type ToolUpdateDeps } from "../src/toolUpdate.ts";
import { getResidentAiBrowserEngine } from "../src/browserPlugin.ts";
import { getResidentComputerUseEngine } from "../src/computerUsePlugin.ts";

const FROM = "1.0.0";
const TO = "1.1.0";
const CURRENT = `releases/${FROM}`;
const NEXT = `releases/${TO}`;
const PLAN = { from: FROM, to: TO, current: CURRENT, next: NEXT };

function makeWatchdogFixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "hp-force-watchdog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const version of [FROM, TO]) {
    const dir = join(root, "releases", version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
  }
  setLink(root, "current", CURRENT);
  return root;
}

function makeIsolatedHome(t: TestContext): { home: string; configPath: string } {
  const home = mkdtempSync(join(tmpdir(), "hp-auto-toggle-"));
  const prev = process.env.HERDR_POCKET_HOME;
  process.env.HERDR_POCKET_HOME = home;
  t.after(() => {
    if (prev !== undefined) process.env.HERDR_POCKET_HOME = prev;
    else delete process.env.HERDR_POCKET_HOME;
    rmSync(home, { recursive: true, force: true });
  });
  return { home, configPath: join(home, "config.json") };
}

test("all 4 false-busy poison sources (open AI browser spaces, stoppedPermanent CU sessions, blocked agents, passive portal watchers) stay idle while real active work sets busy", async (t) => {
  const host = new Host({
    config: { deviceId: "fixture-idle", server: "http://127.0.0.1", token: "fixture", name: "mac-idle" },
    autoStartUniflo: false,
    directBootstrapPath: null,
    autoUpgrade: false,
    log() {},
  });
  t.after(() => host.stop());

  // Poison source (3): 46 idle agents + 1 blocked (waiting-for-input) agent must NOT lock host as busy.
  host.agents = [
    ...Array.from({ length: 46 }, (_, i) => ({
      key: `fixture-idle/hc:idle-${i}`,
      deviceId: "fixture-idle",
      source: "hc" as const,
      localId: `idle-${i}`,
      name: `Idle Agent ${i}`,
      harness: "claude",
      isShell: false,
      cwd: tmpdir(),
      status: "idle" as const,
      updatedAt: 1,
    })),
    {
      key: "fixture-idle/hc:blocked-0",
      deviceId: "fixture-idle",
      source: "hc",
      localId: "blocked-0",
      name: "Waiting For Approval",
      harness: "claude",
      isShell: false,
      cwd: tmpdir(),
      status: "blocked",
      updatedAt: 1,
    },
  ];

  // Poison source (1): Real resident AiBrowserEngine has an open space (spaces.size > 0 -> hasOpenSpaces() === true).
  const aiEngine = getResidentAiBrowserEngine() as unknown as {
    spaces: Map<string, unknown>;
    hasOpenSpaces: () => boolean;
  };
  aiEngine.spaces.set("space-idle-test", { id: "space-idle-test", pages: new Map() });
  assert.equal(aiEngine.hasOpenSpaces(), true, "precondition: AiBrowserEngine really reports open space");

  // Poison source (2): Real resident ComputerUseEngine has a stoppedPermanent session retained in sessionsById.
  const cuEngine = getResidentComputerUseEngine() as unknown as {
    sessionsById: Map<string, unknown>;
    listSessions: () => unknown[];
  };
  cuEngine.sessionsById.set("cu-stopped-test", {
    sessionId: "cu-stopped-test",
    sessionKey: "host:stopped",
    portalId: "cu-portal-1",
    target: "host",
    platform: "macos",
    mode: "host",
    ownership: "stoppedByPerson",
    stoppedPermanent: true,
    stopCode: "STOPPED_BY_PERSON",
    pendingCalls: new Map(),
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
  });
  assert.ok(cuEngine.listSessions().length > 0, "precondition: ComputerUseEngine really retains stoppedPermanent session");

  // Poison source (4): Real PortalManager has an active passive stream watcher.
  const portal = (host as unknown as { portal: { streamWatchers: Map<string, unknown>; hasActiveWatchers: () => boolean } }).portal;
  portal.streamWatchers.set("passive-watcher-1", { portalId: "p-preview" });
  assert.equal(portal.hasActiveWatchers(), true, "precondition: PortalManager really has a passive watcher");

  try {
    // With ALL 4 poison sources active simultaneously, upgradeHealth().busy MUST be false!
    assert.equal((await host.upgradeHealth()).busy, false);

    // Passive portal.input ack must NOT mark busy.
    const handlers = (host as unknown as { handlers: Record<string, (p: any, from: string) => Promise<any>> }).handlers;
    let observedBusyDuringAck: boolean | undefined;
    let observedBusyDuringClick: boolean | undefined;
    const origPortalInput = handlers["portal.input"]!;
    handlers["portal.input"] = async (p) => {
      const h = await host.upgradeHealth();
      if (p?.input?.type === "ack") observedBusyDuringAck = h.busy;
      else observedBusyDuringClick = h.busy;
      return { ok: true };
    };
    try {
      await host.callLocal("portal.input", { portalId: "p1", input: { type: "ack" } as any });
      assert.equal(observedBusyDuringAck, false, "passive portal ack must not mark host busy");

      // Active portal pointer click MUST mark busy while in flight and clear immediately after.
      await host.callLocal("portal.input", {
        portalId: "p1",
        input: { type: "pointer", action: "down", x: 10, y: 20 } as any,
      });
      assert.equal(observedBusyDuringClick, true, "active portal pointer input must mark host busy while executing");
      assert.equal((await host.upgradeHealth()).busy, false, "busy must clear immediately after portal.input finishes");
    } finally {
      handlers["portal.input"] = origPortalInput;
    }

    // Active browser.act & cu.act RPCs MUST mark busy while in flight and never leak on error.
    for (const method of ["browser.act", "cu.act"] as const) {
      let observedBusy: boolean | undefined;
      const orig = handlers[method]!;
      handlers[method] = async () => {
        observedBusy = (await host.upgradeHealth()).busy;
        throw new Error(`simulated ${method} failure`);
      };
      try {
        await assert.rejects(host.callLocal(method, {} as any), /simulated/);
        assert.equal(observedBusy, true, `in-flight ${method} must mark host busy`);
        assert.equal((await host.upgradeHealth()).busy, false, `${method} must never leak busy counter`);
      } finally {
        handlers[method] = orig;
      }
    }

    // Genuine working agent MUST still mark busy.
    host.agents[0]!.status = "working";
    assert.equal((await host.upgradeHealth()).busy, true);
    host.agents[0]!.status = "idle";
    assert.equal((await host.upgradeHealth()).busy, false);
  } finally {
    aiEngine.spaces.delete("space-idle-test");
    cuEngine.sessionsById.delete("cu-stopped-test");
    portal.streamWatchers.delete("passive-watcher-1");
  }
});

test("watchdog allowBusy skips busy deferral for explicit force updates while preserving health & automatic rollback gates", async (t) => {
  const busyOld: RuntimeHealth = {
    ok: true,
    version: FROM,
    release: CURRENT,
    deviceId: "d-force",
    pid: 101,
    relayReady: true,
    busy: true,
  };
  const replacement: RuntimeHealth = { ...busyOld, pid: 202, version: TO, release: NEXT, busy: false };

  // 1) Default (allowBusy omitted): armWatchdog refuses busy state.
  const rootDefault = makeWatchdogFixture(t);
  await assert.rejects(
    armWatchdog(rootDefault, PLAN, busyOld, { launch: async (_id, ready) => ready() }),
    /状态已变化/,
  );

  // 2) allowBusy: true succeeds arming, hides internal allowBusy from readHostdHandoff, restarts while busy, and settles healthy.
  const rootHealthy = makeWatchdogFixture(t);
  const ticket = await armWatchdog(rootHealthy, PLAN, busyOld, {
    allowBusy: true,
    launch: async (_id, ready) => ready(),
  });
  assert.equal(readWatchdog(rootHealthy)?.allowBusy, true);
  assert.deepEqual(readHostdHandoff(rootHealthy, "d-force", CURRENT), {
    id: ticket.id,
    fromVersion: FROM,
    toVersion: TO,
    status: "armed",
  });
  setLink(rootHealthy, "previous", CURRENT);
  setLink(rootHealthy, "current", NEXT);

  let clock = 0;
  let restarts = 0;
  const healthyStatus = await runWatchdog(rootHealthy, ticket, {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    restart: async () => {
      restarts += 1;
    },
    owned: async () => true,
    probe: async () => (restarts === 0 ? busyOld : replacement),
  });
  assert.equal(healthyStatus, "healthy");
  assert.equal(restarts, 1);
  assert.equal(linkTarget(rootHealthy, "current"), NEXT);

  // 3) allowBusy: true STILL rolls back automatically when the new release fails health checks!
  const rootRollback = makeWatchdogFixture(t);
  const rollbackTicket = await armWatchdog(rootRollback, PLAN, busyOld, {
    allowBusy: true,
    launch: async (_id, ready) => ready(),
  });
  setLink(rootRollback, "previous", CURRENT);
  setLink(rootRollback, "current", NEXT);

  let rbClock = 0;
  let rbRestarts = 0;
  const rbStatus = await runWatchdog(rootRollback, rollbackTicket, {
    now: () => rbClock,
    sleep: async (ms) => {
      rbClock += ms;
    },
    restart: async () => {
      rbRestarts += 1;
    },
    owned: async () => true,
    probe: async () => {
      if (rbRestarts === 0) return busyOld;
      if (rbRestarts === 1) return { ...replacement, relayReady: false };
      return { ...busyOld, pid: 303, busy: false };
    },
  });
  assert.equal(rbStatus, "rolled_back");
  assert.equal(rbRestarts, 2);
  assert.equal(linkTarget(rootRollback, "current"), CURRENT);
});

test("supersedeTerminalWatchdogBlock unblocks failed/rolled_back versions on explicit re-enable while protecting armed and rollbackPending tickets", async (t) => {
  const root = makeWatchdogFixture(t);
  const idleOld: RuntimeHealth = {
    ok: true,
    version: FROM,
    release: CURRENT,
    deviceId: "d-block",
    pid: process.pid,
    relayReady: true,
    busy: false,
  };
  const ticket = await armWatchdog(root, PLAN, idleOld, { launch: async (_id, ready) => ready() });

  // Active armed ticket MUST NEVER be superseded.
  assert.equal(blocksAutomaticUpgrade(root, TO), true);
  assert.equal(supersedeTerminalWatchdogBlock(root), false);
  assert.equal(blocksAutomaticUpgrade(root, TO), true);

  // Pending rollback ticket (rollbackPid present) MUST NEVER be superseded.
  writeFileSync(
    join(root, ".hostd-watch.json"),
    JSON.stringify({ ...ticket, status: "deferred", rollbackPid: process.pid + 1 }),
  );
  assert.equal(blocksAutomaticUpgrade(root, TO), true);
  assert.equal(supersedeTerminalWatchdogBlock(root), false);
  assert.equal(blocksAutomaticUpgrade(root, TO), true);

  // Stale terminal failed / rolled_back ticket blocks automatic loops until explicitly superseded.
  for (const terminal of ["failed", "rolled_back"] as const) {
    writeFileSync(join(root, ".hostd-watch.json"), JSON.stringify({ ...ticket, status: terminal }));
    assert.equal(blocksAutomaticUpgrade(root, TO), true, `${terminal} blocks blind retry loops`);
    assert.equal(supersedeTerminalWatchdogBlock(root), true, `explicit re-enable supersedes ${terminal}`);
    assert.equal(readWatchdog(root)?.status, "superseded");
    assert.equal(blocksAutomaticUpgrade(root, TO), false, `${terminal} no longer bricks version after supersede`);
  }
});

test("ToolUpdateManager forwards force:true only for explicit manual updates and keeps fleet/automatic busy deferral intact", async () => {
  const seen: Array<{ mode?: string; force?: boolean }> = [];
  let busy = true;
  const deps: ToolUpdateDeps = {
    getTools: () => ({ latest: { hostd: "1.1.0" } }),
    getToolBin: () => undefined,
    setToolBin() {},
    setToolVersion() {},
    setLatestVersion() {},
    refreshUpstream: async () => {},
    automaticEnabled: () => true,
    busy: () => busy,
    updateHostd: async (_onProgress, opts) => {
      seen.push({ mode: opts?.mode, force: opts?.force });
      return { id: "hostd", ok: true, status: "restarting", message: "restarting" };
    },
  };
  const mgr = new ToolUpdateManager(deps);

  // Fleet & automatic with force:true MUST still defer while busy (force is ignored in guarded modes).
  const fleetSnap = await mgr.startOrJoinUpdate({ targets: ["hostd"], mode: "fleet", force: true });
  assert.equal(fleetSnap.completed[0]?.status, "deferred");
  assert.equal(seen.length, 0);

  const autoSnap = await mgr.startOrJoinUpdate({ targets: ["hostd"], mode: "automatic", force: true });
  assert.equal(autoSnap.completed[0]?.status, "deferred");
  assert.equal(seen.length, 0);

  // Explicit manual with force:true runs immediately and passes force:true to updateHostd.
  const manualForceSnap = await mgr.startOrJoinUpdate({ targets: ["hostd"], force: true });
  assert.equal(manualForceSnap.completed[0]?.status, "restarting");
  assert.deepEqual(seen, [{ mode: undefined, force: true }]);

  // Explicit manual without force passes force:false.
  busy = false;
  const manualSnap = await mgr.startOrJoinUpdate({ targets: ["hostd"] });
  assert.equal(manualSnap.completed[0]?.status, "restarting");
  assert.deepEqual(seen, [
    { mode: undefined, force: true },
    { mode: undefined, force: false },
  ]);
});

test("tools.setAutoUpdate enforces viewer/local permissions, persists config immediately, triggers pending updates without jitter, and allows re-trigger after toggle cycle", async (t) => {
  const { configPath } = makeIsolatedHome(t);
  writeFileSync(configPath, JSON.stringify({ update: { autoCheck: false, autoInstall: false, checkTools: false } }));

  let hostdUpgrades = 0;
  let jitterWaits = 0;
  const host = new Host({
    config: { deviceId: "mac-home", server: "http://127.0.0.1", token: "fixture", name: "家里的 Mac" },
    autoStartUniflo: false,
    directBootstrapPath: null,
    isManagedInstall: () => true,
    waitForAutoUpgrade: async () => {
      jitterWaits += 1;
    },
    updateHostd: async () => {
      hostdUpgrades += 1;
      return { id: "hostd", ok: true, status: "restarting", message: "restarting" };
    },
    log() {},
  });
  t.after(() => host.stop());
  host.checkUpstream = async () => {};

  const devices = (host as unknown as { devices: Map<string, any> }).devices;
  devices.set("viewer-1", { id: "viewer-1", kind: "viewer", name: "Desktop", online: true });
  devices.set("other-host", { id: "other-host", kind: "host", name: "Peer Mac", online: true });
  const handlers = (host as unknown as { handlers: Record<string, (p: any, from: string) => Promise<any>> }).handlers;

  // 1) Non-viewer remote peer is rejected; malformed param is rejected.
  await assert.rejects(handlers["tools.setAutoUpdate"]!({ autoInstall: true }, "other-host"), /仅人类操控端|forbidden/);
  await assert.rejects(handlers["tools.setAutoUpdate"]!({ autoInstall: "yes" }, "viewer-1"), /布尔值/);

  // 2) Relay announced newer release earlier while autoInstall was false -> did not upgrade yet.
  host.recordRelayRelease("99.9.9");
  assert.equal(hostdUpgrades, 0);
  assert.equal((await host.callLocal("host.info", {})).tools?.guard?.autoInstall, false);

  // 3) Viewer toggles autoInstall ON -> writes config.json, reloads immediately, triggers pending upgrade without jitter.
  const enabledRes = await handlers["tools.setAutoUpdate"]!({ autoInstall: true }, "viewer-1");
  assert.equal(enabledRes.ok, true);
  assert.equal(enabledRes.autoInstall, true);
  assert.equal(enabledRes.autoCheck, true);
  assert.equal(enabledRes.triggered, true);
  assert.equal(enabledRes.tools.guard?.autoInstall, true);

  await (host as unknown as { coUpgradeChain: Promise<void> }).coUpgradeChain;
  assert.equal(hostdUpgrades, 1, "enabling auto-update must immediately trigger known newer hostd release");
  assert.equal(jitterWaits, 0, "explicit user toggle must bypass multi-minute fleet jitter wait");

  const diskOn = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(diskOn.update.autoInstall, true);
  assert.equal(diskOn.update.autoCheck, true);
  assert.equal(diskOn.update.checkTools, true);

  // 4) Queue an automatic deferral and a fleet deferral, then disable -> clears automatic, keeps fleet.
  const deferredMap = (host.toolUpdater as unknown as { deferred: Map<string, string> }).deferred;
  deferredMap.set("hostd", "automatic");
  deferredMap.set("app", "fleet");

  const disabledRes = await handlers["tools.setAutoUpdate"]!({ autoInstall: false }, "viewer-1");
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.autoInstall, false);
  assert.equal(disabledRes.tools.guard?.autoInstall, false);
  assert.deepEqual(disabledRes.tools.guard?.deferred, ["app"]);
  assert.equal((await host.callLocal("host.info", {})).tools?.guard?.autoInstall, false);

  // 5) Once sibling fleet deferral drains, re-enabling clears stale coUpgradedVersions and triggers cleanly.
  deferredMap.delete("app");
  const reEnabledRes = await handlers["tools.setAutoUpdate"]!({ autoInstall: true }, "viewer-1");
  assert.equal(reEnabledRes.triggered, true);
  await (host as unknown as { coUpgradeChain: Promise<void> }).coUpgradeChain;
  assert.equal(hostdUpgrades, 2, "re-enabling auto-update must clear stale coUpgradedVersions latch");

  await handlers["tools.setAutoUpdate"]!({ autoInstall: false }, "viewer-1");
  await assert.rejects(host.callLocal("tools.update", { targets: ["hostd"], mode: "automatic" }), /未开启/);
});

test("high-concurrency stress: 64 interleaved tools.setAutoUpdate toggles and upgradeHealth probes stay consistent", async (t) => {
  const { configPath } = makeIsolatedHome(t);
  writeFileSync(configPath, JSON.stringify({ update: { autoCheck: true, autoInstall: false } }));

  const host = new Host({
    config: { deviceId: "mac-stress", server: "http://127.0.0.1", token: "fixture", name: "Stress Mac" },
    autoStartUniflo: false,
    directBootstrapPath: null,
    log() {},
  });
  t.after(() => host.stop());
  host.checkUpstream = async () => {};

  const devices = (host as unknown as { devices: Map<string, any> }).devices;
  devices.set("viewer-stress", { id: "viewer-stress", kind: "viewer", name: "Desktop", online: true });
  const handlers = (host as unknown as { handlers: Record<string, (p: any, from: string) => Promise<any>> }).handlers;

  const ops = Array.from({ length: 64 }, (_, i) =>
    i % 2 === 0
      ? handlers["tools.setAutoUpdate"]!({ autoInstall: i % 4 === 0 }, "viewer-stress")
      : host.upgradeHealth(),
  );
  await Promise.all(ops);

  const finalRes = await handlers["tools.setAutoUpdate"]!({ autoInstall: true }, "viewer-stress");
  assert.equal(finalRes.autoInstall, true);
  assert.equal((await host.callLocal("host.info", {})).tools?.guard?.autoInstall, true);
  assert.equal((await host.upgradeHealth()).busy, false);
});
