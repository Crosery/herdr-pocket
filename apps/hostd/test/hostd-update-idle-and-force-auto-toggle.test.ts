import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { linkTarget, setLink } from "@herdr-pocket/update";
import {
  formatHostBusyReason,
  formatHostBusyReasons,
  runToolUpdate,
  type ToolUpdateRpc,
} from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import {
  armWatchdog,
  blocksAutomaticUpgrade,
  FAILED_WATCHDOG_COOLDOWN_MS,
  readHostdHandoff,
  readWatchdog,
  runWatchdog,
  supersedeTransientFailedWatchdogBlock,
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

test("all 4 false-busy poison sources stay idle with empty busyReasons, while real active work populates specific busyReasons", async (t) => {
  const host = new Host({
    config: { deviceId: "fixture-idle", server: "http://127.0.0.1", token: "fixture", name: "mac-idle" },
    autoStartUniflo: false,
    directBootstrapPath: null,
    autoUpgrade: false,
    log() {},
  });
  t.after(() => host.stop());

  // Poison source (3): 46 idle agents + 1 blocked agent must NOT lock host as busy.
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

  // Poison source (1): Real resident AiBrowserEngine has an open space.
  const aiEngine = getResidentAiBrowserEngine() as unknown as {
    spaces: Map<string, unknown>;
    hasOpenSpaces: () => boolean;
  };
  aiEngine.spaces.set("space-idle-test", { id: "space-idle-test", pages: new Map() });
  assert.equal(aiEngine.hasOpenSpaces(), true);

  // Poison source (2): Real resident ComputerUseEngine has a stoppedPermanent session.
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
  assert.ok(cuEngine.listSessions().length > 0);

  // Poison source (4): Real PortalManager has an active passive stream watcher.
  const portal = (host as unknown as { portal: { streamWatchers: Map<string, unknown>; hasActiveWatchers: () => boolean } }).portal;
  portal.streamWatchers.set("passive-watcher-1", { portalId: "p-preview" });
  assert.equal(portal.hasActiveWatchers(), true);

  try {
    const idleHealth = await host.upgradeHealth();
    assert.equal(idleHealth.busy, false);
    assert.deepEqual(idleHealth.busyReasons, []);

    const handlers = (host as unknown as { handlers: Record<string, (p: any, from: string) => Promise<any>> }).handlers;
    let ackHealth: Awaited<ReturnType<Host["upgradeHealth"]>> | undefined;
    let clickHealth: Awaited<ReturnType<Host["upgradeHealth"]>> | undefined;
    const origPortalInput = handlers["portal.input"]!;
    handlers["portal.input"] = async (p) => {
      const h = await host.upgradeHealth();
      if (p?.input?.type === "ack") ackHealth = h;
      else clickHealth = h;
      return { ok: true };
    };
    try {
      await host.callLocal("portal.input", { portalId: "p1", input: { type: "ack" } as any });
      assert.equal(ackHealth?.busy, false);
      assert.deepEqual(ackHealth?.busyReasons, []);

      await host.callLocal("portal.input", {
        portalId: "p1",
        input: { type: "pointer", action: "down", x: 10, y: 20 } as any,
      });
      assert.equal(clickHealth?.busy, true);
      assert.ok(clickHealth?.busyReasons.includes("control_rpc:portal.input"));
      assert.equal((await host.upgradeHealth()).busy, false);
    } finally {
      handlers["portal.input"] = origPortalInput;
    }

    for (const method of ["browser.act", "cu.act"] as const) {
      let midHealth: Awaited<ReturnType<Host["upgradeHealth"]>> | undefined;
      const orig = handlers[method]!;
      handlers[method] = async () => {
        midHealth = await host.upgradeHealth();
        throw new Error(`simulated ${method} failure`);
      };
      try {
        await assert.rejects(host.callLocal(method, {} as any), /simulated/);
        assert.equal(midHealth?.busy, true);
        assert.ok(midHealth?.busyReasons.includes(`control_rpc:${method}`));
        const after = await host.upgradeHealth();
        assert.equal(after.busy, false);
        assert.deepEqual(after.busyReasons, []);
      } finally {
        handlers[method] = orig;
      }
    }

    host.agents[0]!.status = "working";
    const workingHealth = await host.upgradeHealth();
    assert.equal(workingHealth.busy, true);
    assert.deepEqual(workingHealth.busyReasons, ["agent:working(1)"]);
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

  const rootDefault = makeWatchdogFixture(t);
  await assert.rejects(
    armWatchdog(rootDefault, PLAN, busyOld, { launch: async (_id, ready) => ready() }),
    /状态已变化/,
  );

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

test("rolled_back bad release stays permanently blocked in automatic mode while transient failed unblocks after cooldown or explicit re-enable", async (t) => {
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
  const t0 = 1_700_000_000_000;

  // 1) Active armed ticket MUST NEVER be superseded.
  assert.equal(blocksAutomaticUpgrade(root, TO, t0), true);
  assert.equal(supersedeTransientFailedWatchdogBlock(root), false);
  assert.equal(blocksAutomaticUpgrade(root, TO, t0), true);

  // 2) Pending rollback ticket MUST NEVER be superseded.
  writeFileSync(
    join(root, ".hostd-watch.json"),
    JSON.stringify({ ...ticket, status: "deferred", rollbackPid: process.pid + 1 }),
  );
  assert.equal(blocksAutomaticUpgrade(root, TO, t0), true);
  assert.equal(supersedeTransientFailedWatchdogBlock(root), false);
  assert.equal(blocksAutomaticUpgrade(root, TO, t0), true);

  // 3) rolled_back MUST NEVER be cleared by supersedeTransientFailedWatchdogBlock OR cooldown!
  writeFileSync(join(root, ".hostd-watch.json"), JSON.stringify({ ...ticket, status: "rolled_back", settledAt: t0 }));
  assert.equal(supersedeTransientFailedWatchdogBlock(root), false, "rolled_back bad release must NOT be superseded on auto-update toggle");
  assert.equal(readWatchdog(root)?.status, "rolled_back");
  assert.equal(
    blocksAutomaticUpgrade(root, TO, t0 + FAILED_WATCHDOG_COOLDOWN_MS * 10),
    true,
    "rolled_back bad release must stay blocked in automatic mode even after long time",
  );

  // 4) Transient failed blocks within cooldown, auto-unblocks after FAILED_WATCHDOG_COOLDOWN_MS, and unblocks immediately on explicit re-enable.
  writeFileSync(join(root, ".hostd-watch.json"), JSON.stringify({ ...ticket, status: "failed", settledAt: t0 }));
  assert.equal(blocksAutomaticUpgrade(root, TO, t0 + 1_000), true, "recent failed blocks blind tight loop");
  assert.equal(
    blocksAutomaticUpgrade(root, TO, t0 + FAILED_WATCHDOG_COOLDOWN_MS),
    false,
    "transient failed unblocks automatically after bounded cooldown",
  );
  assert.equal(supersedeTransientFailedWatchdogBlock(root), true, "explicit re-enable clears transient failed immediately");
  assert.equal(readWatchdog(root)?.status, "superseded");
  assert.equal(blocksAutomaticUpgrade(root, TO, t0 + 1_000), false);
});

test("unmanaged/source-checkout host rejects tools.setAutoUpdate(true) without polluting config.json and never reports autoInstall:true", async (t) => {
  const { configPath } = makeIsolatedHome(t);
  writeFileSync(configPath, JSON.stringify({ update: { autoCheck: false, autoInstall: false, checkTools: false } }));

  const host = new Host({
    config: { deviceId: "dev-git", server: "http://127.0.0.1", token: "fixture", name: "Source Checkout Mac" },
    autoStartUniflo: false,
    directBootstrapPath: null,
    isManagedInstall: () => false,
    log() {},
  });
  t.after(() => host.stop());
  host.checkUpstream = async () => {};

  const devices = (host as unknown as { devices: Map<string, any> }).devices;
  devices.set("viewer-1", { id: "viewer-1", kind: "viewer", name: "Desktop", online: true });
  const handlers = (host as unknown as { handlers: Record<string, (p: any, from: string) => Promise<any>> }).handlers;

  const toggleRes = await handlers["tools.setAutoUpdate"]!({ autoInstall: true }, "viewer-1");
  assert.equal(toggleRes.ok, false, "unmanaged source checkout must reject enabling autoInstall");
  assert.equal(toggleRes.managedInstall, false);
  assert.equal(toggleRes.autoInstall, false);
  assert.equal(toggleRes.triggered, false);
  assert.match(toggleRes.message ?? "", /源码\/非托管目录/);
  assert.equal(toggleRes.tools.guard?.autoInstall, false);
  assert.equal(toggleRes.tools.guard?.managedInstall, false);

  // Disk config.json MUST NOT have been mutated to autoInstall: true!
  const diskAfter = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(diskAfter.update.autoInstall, false, "unmanaged reject must not pollute config.json on disk");
  assert.equal(diskAfter.update.autoCheck, false, "unmanaged reject must not mutate autoCheck on disk");

  // Even if config.json already had autoInstall: true on disk, host.info must still truthfully report false.
  writeFileSync(configPath, JSON.stringify({ update: { autoCheck: true, autoInstall: true, checkTools: true } }));
  const info = await host.callLocal("host.info", {});
  assert.equal(info.tools?.guard?.autoInstall, false, "unmanaged source checkout must NEVER lie autoInstall:true");
  assert.equal(info.tools?.guard?.managedInstall, false, "unmanaged source checkout must report managedInstall:false");
});

test("real Host + AiBrowserEngine browser.act(op:'finish', actor:'user') closes an idle space end-to-end and rejects nonexistent close_space", async (t) => {
  const { configPath } = makeIsolatedHome(t);
  writeFileSync(configPath, JSON.stringify({ version: 1, plugins: { aiBrowser: true } }), "utf8");
  const host = new Host({
    config: { deviceId: "mac-browser-finish", server: "http://127.0.0.1", token: "fixture", name: "Browser Mac" },
    autoStartUniflo: false,
    directBootstrapPath: null,
    autoUpgrade: false,
    log() {},
  });
  t.after(() => host.stop());

  const devices = (host as unknown as { devices: Map<string, any> }).devices;
  devices.set("viewer-1", { id: "viewer-1", kind: "viewer", name: "Desktop", online: true });
  const handlers = (host as unknown as { handlers: Record<string, (p: any, from: string) => Promise<any>> }).handlers;

  const aiEngine = getResidentAiBrowserEngine() as unknown as {
    spaces: Map<string, any>;
    hasOpenSpaces: () => boolean;
  };
  const closedPortals: string[] = [];
  const spaceId = `sp-finish-e2e-${Date.now()}`;
  const fakePool = {
    get: () => undefined,
    close: (portalId: string) => {
      closedPortals.push(portalId);
    },
    disposeBrowserContext: async () => {},
  };
  aiEngine.spaces.set(spaceId, {
    id: spaceId,
    portalId: "portal-e2e-1",
    activePage: "p1",
    ownership: "user",
    revision: 1,
    pages: [{ label: "p1", portalKey: "portal-e2e-1", openedBy: "user", url: "https://example.com", title: "Demo" }],
    pool: fakePool,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  try {
    assert.equal(aiEngine.hasOpenSpaces(), true);
    // Regression guard: legacy nonexistent op "close_space" must reject and leave space untouched.
    await assert.rejects(
      handlers["browser.act"]!({ op: "close_space", spaceId, actor: "user" }, "viewer-1"),
    );
    assert.equal(aiEngine.spaces.has(spaceId), true);

    // Real protocol op "finish" with actor "user" closes pages and tears down the space cleanly.
    const finishRes = await handlers["browser.act"]!({ op: "finish", spaceId, actor: "user" }, "viewer-1");
    assert.equal(finishRes.ok, true);
    assert.equal(finishRes.spaceId, spaceId);
    assert.equal(aiEngine.spaces.has(spaceId), false, "space must be removed from resident AiBrowserEngine");
    assert.deepEqual(closedPortals, ["portal-e2e-1"]);
  } finally {
    aiEngine.spaces.delete(spaceId);
  }
});

test("formatHostBusyReason & formatHostBusyReasons translate all internal busy codes into plain Chinese with zero raw code leakage", () => {
  assert.equal(formatHostBusyReason("agent:working(3)"), "3 个智能体正在运行");
  assert.equal(formatHostBusyReason("control_rpc:browser.act"), "浏览器自动化操作中");
  assert.equal(formatHostBusyReason("control_rpc:cu.act"), "桌面操控执行中");
  assert.equal(formatHostBusyReason("control_rpc:actionChain.run"), "行动链执行中");
  assert.equal(formatHostBusyReason("control_rpc:acp.prompt"), "本地智能体对话中");
  assert.equal(formatHostBusyReason("control_rpc:portal.input"), "远程界面交互中");
  assert.equal(formatHostBusyReason("upload:active"), "文件上传中");
  assert.equal(formatHostBusyReason("pty:creating"), "终端启动中");
  assert.equal(formatHostBusyReason("terminal:sending"), "终端指令发送中");
  assert.equal(formatHostBusyReason("session:waking"), "会话唤醒中");
  assert.equal(formatHostBusyReason("tool_update:component"), "组件升级中");
  assert.equal(formatHostBusyReason("unknown_future_code"), "正在处理活跃任务");

  const combined = formatHostBusyReasons([
    "agent:working(2)",
    "control_rpc:browser.act",
    "agent:working(2)",
  ]);
  assert.equal(combined, "2 个智能体正在运行、浏览器自动化操作中");
  assert.doesNotMatch(combined, /agent:working|control_rpc:/);
});

test("runToolUpdate switches to watchReceipt on status disconnect (avoiding double timed-out RPCs per tick) and forwards force:true in manual mode", async () => {
  const methods: Array<{ method: string; params: any }> = [];
  let clock = 0;
  let statusCalls = 0;
  const responses: unknown[] = [
    {
      jobId: "j-disc",
      handoffId: "h-disc",
      hostVersion: "1.0.0",
      targets: ["hostd"],
      running: true,
      completed: [],
      tools: {},
      startedAt: 1,
    },
    new Error("offline during restart"),
    { version: "1.0.0", tools: { guard: { autoInstall: false, staged: {}, deferred: [], hostd: { id: "h-disc", fromVersion: "1.0.0", toVersion: "1.1.0", status: "armed" } } } },
    { version: "1.1.0", tools: { guard: { autoInstall: false, staged: {}, deferred: [], hostd: { id: "h-disc", fromVersion: "1.0.0", toVersion: "1.1.0", status: "healthy" } } } },
  ];
  const rpc: ToolUpdateRpc = async (_hostId, method, params) => {
    methods.push({ method, params });
    if (method === "tools.updateStatus") statusCalls += 1;
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next as any;
  };
  const outcome = await runToolUpdate({
    hostId: "mac-home",
    targets: ["hostd"],
    force: true,
    fromVersion: "1.0.0",
    targetVersion: "1.1.0",
    rpc,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  assert.equal(outcome.status, "completed");
  assert.equal(methods[0]?.method, "tools.update");
  assert.equal(methods[0]?.params.force, true, "manual force:true must be sent in tools.update");
  assert.equal(statusCalls, 1, "after status disconnect during hostd restart, must switch directly to watchReceipt without re-polling tools.updateStatus");
  assert.deepEqual(
    methods.map((m) => m.method),
    ["tools.update", "tools.updateStatus", "host.info", "host.info"],
  );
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
    busyReasons: () => (busy ? ["agent:working(1)"] : []),
    updateHostd: async (_onProgress, opts) => {
      seen.push({ mode: opts?.mode, force: opts?.force });
      return { id: "hostd", ok: true, status: "restarting", message: "restarting" };
    },
  };
  const mgr = new ToolUpdateManager(deps);

  const fleetSnap = await mgr.startOrJoinUpdate({ targets: ["hostd"], mode: "fleet", force: true });
  assert.equal(fleetSnap.completed[0]?.status, "deferred");
  assert.match(fleetSnap.completed[0]?.message ?? "", /1 个智能体正在运行/);
  assert.doesNotMatch(fleetSnap.completed[0]?.message ?? "", /agent:working/);
  assert.deepEqual(mgr.guardState().busyReasons, ["agent:working(1)"]);
  assert.equal(seen.length, 0);

  const autoSnap = await mgr.startOrJoinUpdate({ targets: ["hostd"], mode: "automatic", force: true });
  assert.equal(autoSnap.completed[0]?.status, "deferred");
  assert.equal(seen.length, 0);

  const manualForceSnap = await mgr.startOrJoinUpdate({ targets: ["hostd"], force: true });
  assert.equal(manualForceSnap.completed[0]?.status, "restarting");
  assert.deepEqual(seen, [{ mode: undefined, force: true }]);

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

  await assert.rejects(handlers["tools.setAutoUpdate"]!({ autoInstall: true }, "other-host"), /仅人类操控端|forbidden/);
  await assert.rejects(handlers["tools.setAutoUpdate"]!({ autoInstall: "yes" }, "viewer-1"), /布尔值/);

  host.recordRelayRelease("99.9.9");
  assert.equal(hostdUpgrades, 0);
  assert.equal((await host.callLocal("host.info", {})).tools?.guard?.autoInstall, false);

  const enabledRes = await handlers["tools.setAutoUpdate"]!({ autoInstall: true }, "viewer-1");
  assert.equal(enabledRes.ok, true);
  assert.equal(enabledRes.autoInstall, true);
  assert.equal(enabledRes.autoCheck, true);
  assert.equal(enabledRes.managedInstall, true);
  assert.equal(enabledRes.triggered, true);
  assert.equal(enabledRes.tools.guard?.autoInstall, true);

  await (host as unknown as { coUpgradeChain: Promise<void> }).coUpgradeChain;
  assert.equal(hostdUpgrades, 1);
  assert.equal(jitterWaits, 0);

  const diskOn = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(diskOn.update.autoInstall, true);
  assert.equal(diskOn.update.autoCheck, true);
  assert.equal(diskOn.update.checkTools, true);

  const deferredMap = (host.toolUpdater as unknown as { deferred: Map<string, string> }).deferred;
  deferredMap.set("hostd", "automatic");
  deferredMap.set("app", "fleet");

  const disabledRes = await handlers["tools.setAutoUpdate"]!({ autoInstall: false }, "viewer-1");
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.autoInstall, false);
  assert.equal(disabledRes.tools.guard?.autoInstall, false);
  assert.deepEqual(disabledRes.tools.guard?.deferred, ["app"]);

  deferredMap.delete("app");
  const reEnabledRes = await handlers["tools.setAutoUpdate"]!({ autoInstall: true }, "viewer-1");
  assert.equal(reEnabledRes.triggered, true);
  await (host as unknown as { coUpgradeChain: Promise<void> }).coUpgradeChain;
  assert.equal(hostdUpgrades, 2);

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
    isManagedInstall: () => true,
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
