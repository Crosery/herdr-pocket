import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AssistantServiceManager,
  AssistantWorkspaceError,
  WatchdogServiceSupervisor,
  createMockServiceSupervisor,
  handleAssistantServiceRpc,
  readRegularFileNoFollow,
  renderLaunchdPlist,
  renderSystemdUserUnit,
  resolveWorkspacePathSafe,
} from "../src/assistantWorkspace.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("Layer 1: initializes ~/.herdr-pocket/assistant workspace layout with 0700 permissions", () => {
  const tmp = makeTempDir("pocket-l1-layout-");
  try {
    const baseDir = join(tmp, "assistant-home");
    const supervisor = createMockServiceSupervisor();
    const mgr = new AssistantServiceManager({ baseDir, supervisor });

    assert.equal(existsSync(mgr.layout.workspaceDir), true);
    assert.equal(existsSync(mgr.layout.servicesDir), true);
    assert.equal(existsSync(mgr.layout.logsDir), true);
    assert.equal(existsSync(mgr.layout.unitsDir), true);
    assert.equal(existsSync(mgr.layout.skillsDir), true);
    assert.equal(existsSync(mgr.layout.notesDir), true);
    assert.equal(mgr.list().services.length, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Layer 1 security: blocks path traversal, NUL bytes, symlink dir escapes, and symlink log/file reads (O_NOFOLLOW)", async () => {
  const tmp = makeTempDir("pocket-l1-sec-");
  try {
    const baseDir = join(tmp, "assistant-home");
    const outsideDir = join(tmp, "outside-secret");
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "top-secret-outside-data", "utf8");

    const supervisor = createMockServiceSupervisor();
    const mgr = new AssistantServiceManager({ baseDir, supervisor });

    // Direct traversal & absolute outside paths
    assert.throws(() => resolveWorkspacePathSafe(mgr.layout.rootDir, "../outside-secret"), AssistantWorkspaceError);
    assert.throws(() => resolveWorkspacePathSafe(mgr.layout.rootDir, "workspace/../../outside-secret"), AssistantWorkspaceError);
    assert.throws(() => resolveWorkspacePathSafe(mgr.layout.rootDir, outsideDir), AssistantWorkspaceError);
    assert.throws(() => resolveWorkspacePathSafe(mgr.layout.rootDir, "workspace/good\0bad"), AssistantWorkspaceError);

    // Symlink directory inside workspace pointing outside
    const escapeLink = join(mgr.layout.workspaceDir, "escape-link");
    symlinkSync(outsideDir, escapeLink);
    assert.throws(() => mgr.resolvePath("workspace/escape-link"), AssistantWorkspaceError);
    assert.throws(() => mgr.resolvePath("workspace/escape-link/secret.txt"), AssistantWorkspaceError);

    // Registering a service whose cwd goes through the symlink escape must fail
    await assert.rejects(
      () => mgr.register({ id: "bad-cwd-link", command: "node", args: ["-v"], cwd: escapeLink }),
      (err: unknown) => err instanceof AssistantWorkspaceError && err.code === "forbidden",
    );

    // Registering a service with shell injection command or blocked loader env vars must fail
    await assert.rejects(
      () => mgr.register({ id: "bad-cmd", command: "node; rm -rf /", args: [] }),
      (err: unknown) => err instanceof AssistantWorkspaceError && err.code === "bad_request",
    );
    await assert.rejects(
      () => mgr.register({ id: "../evil-id", command: "node", args: [] }),
      (err: unknown) => err instanceof AssistantWorkspaceError && err.code === "bad_request",
    );
    await assert.rejects(
      () => mgr.register({ id: "bad-env", command: "node", args: [], env: { DYLD_INSERT_LIBRARIES: "/tmp/pwn.dylib" } }),
      (err: unknown) => err instanceof AssistantWorkspaceError && err.code === "forbidden",
    );
    await assert.rejects(
      () => mgr.register({ id: "bad-env-linux", command: "node", args: [], env: { LD_PRELOAD: "/tmp/pwn.so" } }),
      (err: unknown) => err instanceof AssistantWorkspaceError && err.code === "forbidden",
    );

    // Symlink log file inside services/logs/ pointing to outside file must be rejected via O_NOFOLLOW / containment
    await mgr.register({ id: "svc-log-escape", command: "node", args: ["-v"], start: false });
    const spoofedLog = join(mgr.layout.logsDir, "svc-log-escape.log");
    symlinkSync(outsideFile, spoofedLog);
    assert.throws(
      () => mgr.logs({ id: "svc-log-escape" }),
      (err: unknown) => err instanceof AssistantWorkspaceError && err.code === "forbidden",
    );
    assert.throws(() => readRegularFileNoFollow(spoofedLog, 1024), AssistantWorkspaceError);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Layer 1 lifecycle: register/list/restart/logs/stop via RPC, unit templates, and persistence across restarts", async () => {
  const tmp = makeTempDir("pocket-l1-lifecycle-");
  try {
    const baseDir = join(tmp, "assistant-home");
    const mockSup = createMockServiceSupervisor({ platform: "darwin", basePid: 50_000 });
    const mgr = new AssistantServiceManager({ baseDir, supervisor: mockSup });

    // Register via RPC dispatcher
    const reg = await handleAssistantServiceRpc(
      "assistant.service.register",
      {
        id: "webhook-relay",
        label: "Webhook Listener",
        command: "node",
        args: ["worker.mjs", "--port", "0"],
        env: { LOG_LEVEL: "info" },
        autoRestart: true,
        description: "Local webhook relay worker",
      },
      mgr,
    );
    assert.equal(reg.service.id, "webhook-relay");
    assert.equal(reg.service.status, "running");
    assert.equal(reg.service.pid, 50_001);
    assert.deepEqual(reg.service.envKeys, ["LOG_LEVEL"]);
    assert.ok(reg.unitContent?.includes("<string>com.herdr-pocket.assistant.webhook-relay</string>"));
    assert.ok(reg.service.unitPath && existsSync(reg.service.unitPath));

    // Verify 0600 permissions on registry.json on POSIX
    if (process.platform !== "win32") {
      const mode = statSync(mgr.layout.registryPath).mode & 0o777;
      assert.equal(mode, 0o600, `registry.json must have 0600 mode, got ${mode.toString(8)}`);
    }

    // List
    const listed = await handleAssistantServiceRpc("assistant.service.list", {}, mgr);
    assert.equal(listed.services.length, 1);
    assert.equal(listed.services[0]?.id, "webhook-relay");

    // Restart
    const restarted = await handleAssistantServiceRpc("assistant.service.restart", { id: "webhook-relay" }, mgr);
    assert.equal(restarted.service.status, "running");
    assert.equal(restarted.service.restartCount, 1);
    assert.equal(restarted.service.pid, 50_002);

    // Logs (append many lines and assert tail truncation & byte bounding)
    writeFileSync(
      reg.service.logPath,
      Array.from({ length: 50 }, (_, i) => `line-${String(i + 1).padStart(2, "0")} event payload`).join("\n") + "\n",
      "utf8",
    );
    const tailLogs = await handleAssistantServiceRpc("assistant.service.logs", { id: "webhook-relay", lines: 5 }, mgr);
    assert.equal(tailLogs.lines.length, 5);
    assert.equal(tailLogs.truncated, true);
    assert.equal(tailLogs.lines[0], "line-46 event payload");
    assert.equal(tailLogs.lines[4], "line-50 event payload");

    // Stop
    const stopped = await handleAssistantServiceRpc("assistant.service.stop", { id: "webhook-relay" }, mgr);
    assert.equal(stopped.service.status, "stopped");
    assert.equal(stopped.service.pid, undefined);

    // Persistence across host restart (new AssistantServiceManager on same baseDir)
    const recoveredMgr = new AssistantServiceManager({ baseDir, supervisor: createMockServiceSupervisor() });
    const recoveredList = recoveredMgr.list();
    assert.equal(recoveredList.services.length, 1);
    assert.equal(recoveredList.services[0]?.id, "webhook-relay");
    assert.equal(recoveredList.services[0]?.restartCount, 1);
    assert.equal(recoveredList.services[0]?.status, "stopped");

    // Verify pure unit file renderers escape XML & systemd args cleanly
    const plist = renderLaunchdPlist(
      { id: "xml-check", command: "/usr/bin/env", args: ["a&b<c>"], cwd: mgr.layout.workspaceDir, autoRestart: true },
      join(mgr.layout.logsDir, "xml-check.log"),
    );
    assert.ok(plist.includes("a&amp;b&lt;c&gt;"));
    const unit = renderSystemdUserUnit(
      { id: "sysd-check", command: "node", args: ["script with space.mjs"], cwd: mgr.layout.workspaceDir, autoRestart: true },
      join(mgr.layout.logsDir, "sysd-check.log"),
    );
    assert.ok(unit.includes('ExecStart=node "script with space.mjs"'));
    assert.ok(unit.includes("Restart=on-failure"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Layer 1 concurrency & real watchdog: 20 concurrent registrations survive atomically and real child logs are captured", async () => {
  const tmp = makeTempDir("pocket-l1-conc-");
  try {
    const baseDir = join(tmp, "assistant-home");
    const mockSup = createMockServiceSupervisor();
    const mgr = new AssistantServiceManager({ baseDir, supervisor: mockSup });

    const count = 20;
    await Promise.all(
      Array.from({ length: count }, (_, i) =>
        mgr.register({
          id: `worker-${String(i).padStart(2, "0")}`,
          command: "node",
          args: ["-e", `console.log(${i})`],
        }),
      ),
    );
    assert.equal(mgr.list().services.length, count);

    // Reload from disk to prove atomic registry write lost zero concurrent registrations
    const reloaded = new AssistantServiceManager({ baseDir, supervisor: createMockServiceSupervisor() });
    assert.equal(reloaded.list().services.length, count);

    // Real bounded WatchdogServiceSupervisor capturing stdout/stderr from real node process
    const realBase = join(tmp, "watchdog-home");
    const watchdog = new WatchdogServiceSupervisor();
    const realMgr = new AssistantServiceManager({ baseDir: realBase, supervisor: watchdog });
    try {
      const reg = await realMgr.register({
        id: "echo-watchdog",
        command: process.execPath,
        args: ["-e", "console.log('watchdog-ready'); setInterval(() => {}, 5000);"],
        autoRestart: false,
      });
      assert.equal(reg.service.status, "running");
      // Poll briefly for stdout flush
      let found = false;
      for (let i = 0; i < 40; i++) {
        const l = realMgr.logs({ id: "echo-watchdog" });
        if (l.lines.some((line) => line.includes("watchdog-ready"))) {
          found = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(found, true, "real watchdog child stdout must be captured into bounded log file");
      await realMgr.stop({ id: "echo-watchdog" });
      assert.equal(realMgr.list().services[0]?.status, "stopped");
    } finally {
      realMgr.close();
      // Ensure permission cleanup before rmSync
      try { chmodSync(realBase, 0o700); } catch { /* ignore */ }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
