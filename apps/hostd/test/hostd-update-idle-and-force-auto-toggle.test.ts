import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { linkTarget, setLink } from "@herdr-pocket/update";
import { Host } from "../src/host.ts";
import {
  armWatchdog,
  readHostdHandoff,
  readWatchdog,
  runWatchdog,
  type RuntimeHealth,
} from "../src/hostdWatchdog.ts";
import { ToolUpdateManager, type ToolUpdateDeps } from "../src/toolUpdate.ts";
import { getResidentAiBrowserEngine } from "../src/browserPlugin.ts";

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

test("idle AI browser spaces, passive portal watchers, and idle agents do not lock upgradeHealth.busy, while active work and live control RPCs do", async (t) => {
  const host = new Host({
    config: { deviceId: "fixture-idle", server: "http://127.0.0.1", token: "fixture", name: "mac-idle" },
    autoStartUniflo: false,
    directBootstrapPath: null,
    autoUpgrade: false,
    log() {},
  });
  t.after(() => host.stop());

  // Simulate 47 idle agents (matching user's real machine state).
  host.agents = Array.from({ length: 47 }, (_, i) => ({
    key: `fixture-idle/hc:idle-${i}`,
    deviceId: "fixture-idle",
    source: "hc",
    localId: `idle-${i}`,
    name: `Idle Agent ${i}`,
    harness: "claude",
    isShell: false,
    cwd: tmpdir(),
    status: "idle",
    updatedAt: 1,
  }));

  // Simulate open resident AI browser space and passive portal stream watcher.
  const aiEngine = getResidentAiBrowserEngine() as unknown as { hasOpenSpaces: () => boolean };
  const origHasOpenSpaces = aiEngine.hasOpenSpaces.bind(aiEngine);
  aiEngine.hasOpenSpaces = () => true;
  const portal = (host as unknown as { portal: { hasActiveWatchers: () => boolean } }).portal;
  const origHasWatchers = portal.hasActiveWatchers.bind(portal);
  portal.hasActiveWatchers = () => true;
  t.after(() => {
    aiEngine.hasOpenSpaces = origHasOpenSpaces;
    portal.hasActiveWatchers = origHasWatchers;
  });

  // All 47 agents idle + open browser spaces + passive portal watcher => MUST be idle (busy: false)!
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
  t.after(() => {
    handlers["portal.input"] = origPortalInput;
  });

  await host.callLocal("portal.input", { portalId: "p1", input: { type: "ack" } as any });
  assert.equal(observedBusyDuringAck, false, "passive portal ack must not mark host busy");

  // Genuine user control input (pointer click) MUST mark busy while in flight and release cleanly after.
  await host.callLocal("portal.input", {
    portalId: "p1",
    input: { type: "pointer", action: "down", x: 10, y: 20 } as any,
  });
  assert.equal(observedBusyDuringClick, true, "active portal pointer input must mark host busy while executing");
  assert.equal((await host.upgradeHealth()).busy, false, "busy must clear immediately after portal.input finishes");

  // Genuine active browser.act RPC MUST mark busy while in flight and clear even if it throws.
  let observedBusyDuringBrowserAct: boolean | undefined;
  const origBrowserAct = handlers["browser.act"]!;
  handlers["browser.act"] = async () => {
    observedBusyDuringBrowserAct = (await host.upgradeHealth()).busy;
    throw new Error("simulated browser failure");
  };
  t.after(() => {
    handlers["browser.act"] = origBrowserAct;
  });

  await assert.rejects(host.callLocal("browser.act", { op: "click" } as any), /simulated browser failure/);
  assert.equal(observedBusyDuringBrowserAct, true, "in-flight browser.act must mark host busy");
  assert.equal((await host.upgradeHealth()).busy, false, "busy counter must never leak on RPC error");

  // Genuine working agent MUST still mark busy.
  host.agents[0]!.status = "working";
  assert.equal((await host.upgradeHealth()).busy, true);
  host.agents[0]!.status = "idle";
  assert.equal((await host.upgradeHealth()).busy, false);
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

test("tools.setAutoUpdate enforces viewer/local permissions, persists config immediately, triggers pending updates without jitter delay, and cleans up automatic deferrals on disable", async (t) => {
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

  // Register a viewer device and a peer host device to verify ACL.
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

  // 3) Viewer toggles autoInstall ON -> immediately writes config.json (autoInstall + autoCheck + checkTools),
  //    reloads without mtime lag, and triggers the pending hostd upgrade immediately without waiting on fleet jitter!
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

  // 4) Queue an automatic deferral and a fleet deferral, then disable autoInstall -> clears automatic, keeps fleet.
  const deferredMap = (host.toolUpdater as unknown as { deferred: Map<string, string> }).deferred;
  deferredMap.set("hostd", "automatic");
  deferredMap.set("app", "fleet");

  const disabledRes = await handlers["tools.setAutoUpdate"]!({ autoInstall: false }, "viewer-1");
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.autoInstall, false);
  assert.equal(disabledRes.tools.guard?.autoInstall, false);
  assert.deepEqual(disabledRes.tools.guard?.deferred, ["app"]);
  assert.equal((await host.callLocal("host.info", {})).tools?.guard?.autoInstall, false);

  const diskOff = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(diskOff.update.autoInstall, false);

  // 5) Automatic mode RPC is blocked again once disabled.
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
