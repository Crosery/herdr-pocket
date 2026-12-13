import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { Host } from "../src/host.ts";
import { ToolUpdateManager, type ToolUpdateDeps } from "../src/toolUpdate.ts";
import type { HostToolId } from "@herdr-pocket/protocol";

function mockManager(overrides: Partial<ToolUpdateDeps> = {}) {
  const commands: string[] = [];
  const manager = new ToolUpdateManager({
    getTools: () => ({
      hc: "1.0.0",
      uniflo: "1.0.0",
      herdr: "1.0.0",
      app: "1.0.0",
      latest: { hc: "1.1.0", uniflo: "1.1.0", herdr: "1.1.0", app: "1.1.0", hostd: "99.9.9" },
    }),
    getToolBin: (id) => id,
    setToolBin() {},
    setLatestVersion() {},
    setToolVersion() {},
    refreshUpstream: async () => {},
    runCmd: async (cmd, args) => {
      commands.push([cmd, ...args].join(" "));
      return { code: 0, stdout: "1.1.0", stderr: "" };
    },
    updateHostd: async () => {
      commands.push("restart");
      return { id: "hostd", ok: true, status: "restarting", message: "restarting" };
    },
    ...overrides,
  });
  return { commands, manager };
}

test("a host announces guarded capability without opting anyone in or allowing a viewer to turn on automatic work", async (t) => {
  const host = new Host({
    config: { deviceId: "fixture", server: "http://127.0.0.1", token: "fixture", name: "host" },
    autoUpgrade: false,
    autoStartUniflo: false,
    log() {},
  });
  t.after(() => host.stop());
  const { commands, manager } = mockManager();
  host.toolUpdater = manager;
  const info = await host.callLocal("host.info", {});
  assert.equal(info.tools?.guard?.autoInstall, false);
  await assert.rejects(host.callLocal("tools.update", { targets: ["hostd"], mode: "automatic" }), /关闭|未开启/);
  await assert.rejects(host.callLocal("tools.update", { targets: ["hc"], mode: "whatever" as "fleet" }), /模式/);
  assert.deepEqual(commands, []);
});

test("busy components queue once, drain automatically after idle, and never call a restarting updater", async () => {
  let busy = true;
  const { manager, commands } = mockManager({
    busy: (id) => busy && ["app", "herdr", "hostd"].includes(id),
    stage: async (id) => ({
      id,
      ok: true,
      status: "staged",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      message: "ready",
    }),
  });
  const targets: HostToolId[] = ["hostd", "app", "hc", "herdr", "uniflo"];
  const snap = await manager.startOrJoinUpdate({ targets, mode: "fleet" });
  assert.deepEqual(
    snap.completed.map((c) => c.status),
    ["deferred", "staged", "deferred", "staged", "deferred"],
  );
  assert.deepEqual(manager.guardState().staged, { hc: "1.1.0", uniflo: "1.1.0" });
  assert.equal(snap.tools.hc, "1.0.0");
  await Promise.all(Array.from({ length: 1024 }, () => manager.retryDeferred()));
  assert.deepEqual(commands, []);
  busy = false;
  const ran: HostToolId[] = [];
  manager.updateOne = async (id) => {
    ran.push(id);
    return { id, ok: true, status: "updated", message: "ok" };
  };
  await Promise.all(Array.from({ length: 1024 }, () => manager.retryDeferred()));
  assert.deepEqual(ran, ["app", "herdr", "hostd"]);
  assert.deepEqual(manager.guardState().deferred, []);
});

test("an automatic request cannot take a manual job as proof of safe staging", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((r) => {
    finish = r;
  });
  const { manager } = mockManager({
    runCmd: async () => {
      await pending;
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  await manager.startOrJoinUpdate({ targets: ["hc"], waitMs: 0 });
  const request = manager.startOrJoinUpdate({ targets: ["hc"], waitMs: 0, mode: "fleet" });
  finish();
  await assert.rejects(request, /模式/);
});

test("disabling auto-install cancels deferred automatic work while explicit fleet requests stay actionable", async () => {
  let enabled = true,
    busy = true;
  const { manager, commands } = mockManager({ busy: () => busy, automaticEnabled: () => enabled });
  const snap = await manager.startOrJoinUpdate({ targets: ["hostd"], mode: "automatic" });
  assert.equal(snap.completed[0]?.status, "deferred");
  enabled = false;
  busy = false;
  await manager.retryDeferred();
  assert.deepEqual(commands, []);
  assert.deepEqual(manager.guardState().deferred, []);
  await manager.startOrJoinUpdate({ targets: ["hostd"], mode: "fleet" });
  assert.deepEqual(commands, ["restart"]);
});

test("hostd observes the shared config and a relay flood cannot override a disabled or read-only host", async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "auto-install-"));
  const prev = process.env.HERDR_POCKET_HOME;
  process.env.HERDR_POCKET_HOME = home;
  t.after(() => {
    if (prev) process.env.HERDR_POCKET_HOME = prev;
    else delete process.env.HERDR_POCKET_HOME;
    rmSync(home, { recursive: true, force: true });
  });
  const config = join(home, "config.json");
  for (const [raw, ro, want] of [
    ["{}", false, false],
    ["{", false, false],
    [JSON.stringify({ update: { autoInstall: true, autoCheck: false } }), false, false],
    [JSON.stringify({ update: { autoInstall: true } }), true, false],
    [JSON.stringify({ update: { autoInstall: true } }), false, true],
  ] as const) {
    writeFileSync(config, raw);
    let commands = 0;
    const host = new Host({
      config: { deviceId: "fixture", server: "http://127.0.0.1", token: "fixture", name: "host" },
      readOnly: ro,
      autoStartUniflo: false,
      isManagedInstall: () => true,
      updateHostd: async () => {
        commands++;
        return { id: "hostd", ok: true, status: "restarting", message: "done" };
      },
      log() {},
    });
    t.after(() => host.stop());
    host.checkUpstream = async () => {};
    const info = await host.callLocal("host.info", {});
    assert.equal(info.tools?.guard?.autoInstall, want);
    for (let i = 0; i < 1024; i++) host.recordRelayRelease("99.0.0");
    await (host as unknown as { coUpgradeChain: Promise<void> }).coUpgradeChain;
    assert.equal(commands, want ? 1 : 0);
  }
});

test("automatic requests wait behind a manual job, revalidate permission and never inherit its mode", async () => {
  let finish!: () => void;
  const active = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let enabled = true;
  const { manager, commands } = mockManager({
    automaticEnabled: () => enabled,
    runCmd: async () => {
      await active;
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  await manager.startOrJoinUpdate({ targets: ["hc"], waitMs: 0 });
  const queued = manager.scheduleAutomatic(["hostd"]);
  assert.deepEqual(commands, []);
  finish();
  await queued;
  assert.deepEqual(commands, ["restart"]);
  enabled = false;
  await manager.scheduleAutomatic(["hostd"]);
  assert.deepEqual(commands, ["restart"]);
});

test("only the scheduled upstream check installs eligible tools and leaves interactive checks read-only", async (t) => {
  const host = new Host({
    config: { deviceId: "fixture", server: "http://127.0.0.1", token: "fixture", name: "host" },
    autoUpgrade: true,
    isManagedInstall: () => true,
    autoStartUniflo: false,
    log() {},
  });
  t.after(() => host.stop());
  const staged: HostToolId[] = [];
  const tools = {
    hc: "1.0.0",
    herdr: "1.0.0",
    app: "1.1.0",
    latest: { hc: "1.1.0", app: "1.1.0", herdr: "1.0.0", uniflo: "1.1.0" },
  };
  host.tools = () => tools;
  let checks = 0;
  host.checkUpstream = async () => {
    checks++;
  };
  const { manager } = mockManager({
    getTools: () => tools,
    refreshUpstream: async () => host.checkUpstream(),
    automaticEnabled: () => true,
    stage: async (id) => {
      staged.push(id);
      return { id, ok: true, status: "staged", message: "staged", toVersion: "1.1.0" };
    },
  });
  host.toolUpdater = manager;
  assert.equal((await host.callLocal("tools.check", {})).tools.guard?.autoInstall, true);
  assert.deepEqual(staged, []);
  await host.checkAndInstallUpstream();
  assert.deepEqual(staged, ["hc"]);
  assert.equal(checks, 3);
  await host.checkAndInstallUpstream();
  assert.deepEqual(staged, ["hc"]);
  assert.equal(checks, 4);
});

test("fleet mode reaches the host, waits for real apps and never invokes an active terminal updater", async (t) => {
  const host = new Host({
    config: { deviceId: "fixture", server: "http://127.0.0.1", token: "fixture", name: "host" },
    autoUpgrade: false,
    autoStartUniflo: false,
    log() {},
  });
  t.after(() => host.stop());
  host.checkUpstream = async () => {};
  const attempts: HostToolId[] = [];
  host.toolUpdater.updateOne = async (id) => {
    attempts.push(id);
    return { id, ok: true, status: "updated", message: "ok" };
  };
  host.app.ls = async () => ({ spaces: [] });
  host.herdr.available = async () => true;
  const res = await host.callLocal("tools.update", { targets: ["app", "herdr"], mode: "fleet" });
  assert.deepEqual(res.tools.guard?.deferred, ["app", "herdr"]);
  assert.deepEqual(attempts, []);
  host.app.ls = async () => {
    throw new Error("socket timeout");
  };
  await host.toolUpdater.retryDeferred();
  assert.deepEqual(attempts, []);
  host.herdr.available = async () => false;
  host.app.ls = async () => {
    throw new Error("no herdr window");
  };
  await host.toolUpdater.retryDeferred();
  assert.deepEqual(attempts, ["app", "herdr"]);
});

test("the local daemon health response owns the running Uniflo version, including after hostd restarts", async (t) => {
  const { createServer } = await import("node:http");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { UnifloAdapter } = await import("../src/uniflo.ts");
  const root = mkdtempSync(join(tmpdir(), "fleet-daemon-"));
  let running = "1.0.0";
  const http = createServer((req, res) => {
    assert.equal(req.url, "/v1/health");
    res.end(JSON.stringify({ ok: true, version: running }));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const { port } = http.address() as { port: number };
  const host = new Host({
    config: { deviceId: "fixture", server: "http://127.0.0.1", token: "fixture", name: "host" },
    autoUpgrade: false,
    autoStartUniflo: false,
    log() {},
  });
  t.after(() => {
    host.stop();
    http.close();
    rmSync(root, { recursive: true, force: true });
  });
  host.uniflo = new UnifloAdapter(`http://127.0.0.1:${port}`);
  host.sources.push("uniflo");
  (host as unknown as { toolVersions: { uniflo: string } }).toolVersions = { uniflo: "1.1.0" };
  const refresh = async () => {
    await host.checkUpstream({
      cachePath: join(root, "upstream.json"),
      appVersion: async () => undefined,
      runCheck: async () => ({
        code: 0,
        stdout: JSON.stringify({ current: "1.1.0", latest: "1.1.0", method: "binary" }),
      }),
    });
    return (await host.callLocal("host.info", {})).tools!;
  };
  const before = await refresh();
  assert.equal(before.uniflo, "1.0.0");
  assert.equal(before.guard?.staged.uniflo, "1.1.0");
  running = "";
  const uncertain = await refresh();
  assert.equal(uncertain.uniflo, "1.0.0");
  assert.equal(uncertain.guard?.staged.uniflo, "1.1.0");
  running = "1.1.0";
  const after = await refresh();
  assert.equal(after.uniflo, "1.1.0");
  assert.equal(after.guard?.staged.uniflo, undefined);
});

test("a release burst shares one jittered window and checks the latest policy before any activation", async (t) => {
  let unblock!: () => void;
  const gate = new Promise<void>((done) => {
    unblock = done;
  });
  let windows = 0,
    attempts = 0;
  const host = new Host({
    config: { deviceId: "fixture", server: "http://127.0.0.1", token: "fixture", name: "host" },
    autoUpgrade: true,
    isManagedInstall: () => true,
    autoStartUniflo: false,
    log() {},
    waitForAutoUpgrade: () => {
      windows++;
      return gate;
    },
    updateHostd: async () => {
      attempts++;
      return { id: "hostd", ok: true, status: "restarting", message: "ok" };
    },
  });
  t.after(() => host.stop());
  host.checkUpstream = async () => {};
  for (let i = 0; i < 1024; i++) host.recordRelayRelease("99.9.9");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(windows, 1);
  assert.equal(attempts, 0);
  host.stop();
  unblock();
  await (host as unknown as { coUpgradeChain: Promise<void> }).coUpgradeChain;
  assert.equal(attempts, 0);
});

test("guarded herdr refresh rechecks the terminal after binary lookup and requires an observed version", async () => {
  let busy = false;
  let calls = 0;
  const { manager } = mockManager({
    getToolBin: () => undefined,
    findPrograms: async () => {
      busy = true;
      return new Map([["herdr", "herdr"]]);
    },
    busy: () => busy,
    setToolBin() {},
    runCmd: async () => {
      calls++;
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const first = await manager.startOrJoinUpdate({ targets: ["herdr"], mode: "fleet" });
  assert.equal(first.completed[0]?.status, "deferred");
  assert.equal(calls, 0);
  const { manager: idle } = mockManager({ runCmd: async () => ({ code: 0, stdout: "", stderr: "" }) });
  const second = await idle.startOrJoinUpdate({ targets: ["herdr"], mode: "fleet" });
  assert.equal(second.completed[0]?.status, "failed");
});

test("hostd cannot restart away a deferred sibling and should not retry it before idle", async () => {
  let busy = true;
  const { manager, commands } = mockManager({ busy: (id) => id === "herdr" && busy });
  const snap = await manager.startOrJoinUpdate({ mode: "fleet", targets: ["hostd", "herdr"] });
  assert.deepEqual(
    snap.completed.map((item) => item.status),
    ["deferred", "deferred"],
  );
  await Promise.all(Array.from({ length: 1024 }, () => manager.retryDeferred()));
  assert.deepEqual(commands, []);
  busy = false;
  await manager.retryDeferred();
  assert.deepEqual(commands, ["herdr update", "herdr --version", "restart"]);
});

test("an exact deferred watchdog receipt retries once on idle, without promoting failed or unrelated receipts", async () => {
  for (const outcome of ["deferred", "failed", "rolled_back", "superseded", "cancelled"] as const) {
    let busy = true,
      enabled = true;
    const { manager, commands } = mockManager({ automaticEnabled: () => enabled, busy: () => busy });
    let pending = true;
    manager.trackHandoff("automatic", () => (pending ? "armed" : outcome === "cancelled" ? "deferred" : outcome));
    await manager.retryDeferred();
    assert.deepEqual(manager.guardState().deferred, []);
    pending = false;
    enabled = outcome !== "cancelled";
    await manager.retryDeferred();
    assert.deepEqual(manager.guardState().deferred, outcome === "deferred" ? ["hostd"] : []);
    busy = false;
    await Promise.all(Array.from({ length: 1024 }, () => manager.retryDeferred()));
    assert.deepEqual(commands, outcome === "deferred" ? ["restart"] : []);
  }
});
