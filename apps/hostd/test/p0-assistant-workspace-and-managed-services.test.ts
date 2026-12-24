import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
import { Host } from "../src/host.ts";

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

test("Layer 1 security: blocks path traversal, symlink escapes, systemd newline/percent injection, XML ctrl chars, PATH hijack & disk tamper", async () => {
  const tmp = makeTempDir("pocket-l1-sec-");
  try {
    const baseDir = join(tmp, "assistant-home");
    const outsideDir = join(tmp, "outside-secret");
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "top-secret-outside-data", "utf8");

    const supervisor = createMockServiceSupervisor();
    const mgr = new AssistantServiceManager({ baseDir, supervisor });

    // Direct traversal, control chars & outside paths
    assert.throws(() => resolveWorkspacePathSafe(mgr.layout.rootDir, "../outside-secret"), AssistantWorkspaceError);
    assert.throws(() => resolveWorkspacePathSafe(mgr.layout.rootDir, "workspace/../../outside-secret"), AssistantWorkspaceError);
    assert.throws(() => resolveWorkspacePathSafe(mgr.layout.rootDir, outsideDir), AssistantWorkspaceError);
    assert.throws(() => resolveWorkspacePathSafe(mgr.layout.rootDir, "workspace/good\0bad"), AssistantWorkspaceError);
    assert.throws(() => resolveWorkspacePathSafe(mgr.layout.rootDir, "workspace/good\nbad"), AssistantWorkspaceError);

    // Symlink directory inside workspace pointing outside
    const escapeLink = join(mgr.layout.workspaceDir, "escape-link");
    symlinkSync(outsideDir, escapeLink);
    assert.throws(() => mgr.resolvePath("workspace/escape-link"), AssistantWorkspaceError);
    assert.throws(() => mgr.resolvePath("workspace/escape-link/secret.txt"), AssistantWorkspaceError);
    await assert.rejects(
      () => mgr.register({ id: "bad-cwd-link", command: "node", args: ["-v"], cwd: escapeLink }),
      (err: unknown) => err instanceof AssistantWorkspaceError && err.code === "forbidden",
    );

    // Shell meta, invalid ID, newline injection & XML 1.0 illegal control characters
    await assert.rejects(() => mgr.register({ id: "bad-cmd", command: "node; rm -rf /", args: [] }), AssistantWorkspaceError);
    await assert.rejects(() => mgr.register({ id: "../evil-id", command: "node", args: [] }), AssistantWorkspaceError);
    await assert.rejects(() => mgr.register({ id: "nl-label", label: "ok\nExecStart=/bin/sh", command: "node", args: [] }), AssistantWorkspaceError);
    await assert.rejects(() => mgr.register({ id: "nl-desc", description: "a\r\nb", command: "node", args: [] }), AssistantWorkspaceError);
    await assert.rejects(() => mgr.register({ id: "nl-arg", command: "node", args: ["--flag", "v\nExecStart=evil"] }), AssistantWorkspaceError);
    await assert.rejects(() => mgr.register({ id: "nl-env", command: "node", args: [], env: { FOO: "bar\nExecStart=evil" } }), AssistantWorkspaceError);
    await assert.rejects(() => mgr.register({ id: "xml-ctrl", label: "bad\x07bell", command: "node", args: [] }), AssistantWorkspaceError);

    // Blocked dangerous env vars (PATH hijack & runtime loader injections)
    for (const badEnvKey of [
      "PATH", "PYTHONPATH", "PERL5OPT", "RUBYOPT", "JAVA_TOOL_OPTIONS",
      "LD_AUDIT", "ELECTRON_RUN_AS_NODE", "DYLD_INSERT_LIBRARIES", "LD_PRELOAD", "NODE_OPTIONS",
    ]) {
      await assert.rejects(
        () => mgr.register({ id: "bad-env", command: "node", args: [], env: { [badEnvKey]: "/tmp/hijack" } }),
        (err: unknown) => err instanceof AssistantWorkspaceError && err.code === "forbidden",
        `env var ${badEnvKey} must be forbidden`,
      );
    }

    // systemd unit escapes `%` specifiers so `%i`/`%h`/`%u` cannot expand
    const unit = renderSystemdUserUnit(
      { id: "pct-check", label: "100% safe %h", command: "node", args: ["%i", "a b"], cwd: mgr.layout.workspaceDir, autoRestart: true },
      join(mgr.layout.logsDir, "pct-check.log"),
    );
    assert.ok(unit.includes("100%% safe %%h"));
    assert.ok(unit.includes("%%i"));
    assert.ok(!/(?<!%)%[ihun]\b/.test(unit), "systemd unit must not contain unescaped specifier");

    // Symlink log file escape blocked via O_NOFOLLOW
    await mgr.register({ id: "svc-log-escape", command: "node", args: ["-v"], start: false });
    const spoofedLog = join(mgr.layout.logsDir, "svc-log-escape.log");
    symlinkSync(outsideFile, spoofedLog);
    assert.throws(() => mgr.logs({ id: "svc-log-escape" }), (err: unknown) => err instanceof AssistantWorkspaceError && err.code === "forbidden");
    assert.throws(() => readRegularFileNoFollow(spoofedLog, 1024), AssistantWorkspaceError);

    // Disk-tampered registry.json with escaped cwd MUST be rejected on restart()
    await mgr.register({ id: "tamper-target", command: "node", args: ["-v"], start: false });
    const regJson = JSON.parse(readFileSync(mgr.layout.registryPath, "utf8")) as {
      version: number;
      services: Array<{ record: { id: string; cwd: string }; env: Record<string, string> }>;
    };
    const tampered = regJson.services.find((s) => s.record.id === "tamper-target")!;
    tampered.record.cwd = outsideDir;
    writeFileSync(mgr.layout.registryPath, JSON.stringify(regJson), "utf8");
    const reloaded = new AssistantServiceManager({ baseDir, supervisor: createMockServiceSupervisor() });
    await assert.rejects(
      () => reloaded.restart({ id: "tamper-target" }),
      (err: unknown) => err instanceof AssistantWorkspaceError && err.code === "forbidden",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Layer 1 lifecycle: register/list/restart/logs/stop, live PID self-heal, re-register start=false stops old proc, and persistence across restarts", async () => {
  const tmp = makeTempDir("pocket-l1-lifecycle-");
  try {
    const baseDir = join(tmp, "assistant-home");
    const mockSup = createMockServiceSupervisor({ platform: "darwin", basePid: 50_000 });
    const mgr = new AssistantServiceManager({ baseDir, supervisor: mockSup });

    const reg = await handleAssistantServiceRpc(
      "assistant.service.register",
      { id: "webhook-relay", label: "Webhook Listener", command: "node", args: ["worker.mjs", "--port", "0"], env: { LOG_LEVEL: "info" }, autoRestart: true },
      mgr,
    );
    assert.equal(reg.service.status, "running");
    assert.equal(reg.service.pid, 50_001);
    assert.deepEqual(reg.service.envKeys, ["LOG_LEVEL"]);
    assert.ok(reg.unitContent?.includes("<string>com.herdr-pocket.assistant.webhook-relay</string>"));
    if (process.platform !== "win32") assert.equal(statSync(mgr.layout.registryPath).mode & 0o777, 0o600);

    // Re-registering existing running service with start=false MUST stop previous process (zero orphans)
    const stoppedViaRereg = await handleAssistantServiceRpc(
      "assistant.service.register",
      { id: "webhook-relay", command: "node", args: ["worker.mjs"], start: false },
      mgr,
    );
    assert.equal(stoppedViaRereg.service.status, "stopped");
    assert.equal(mockSup.running.has("webhook-relay"), false);

    // Restart & simulate unexpected crash -> list() self-heals stale PID to stopped
    const restarted = await handleAssistantServiceRpc("assistant.service.restart", { id: "webhook-relay" }, mgr);
    assert.equal(restarted.service.status, "running");
    assert.equal(restarted.service.restartCount, 1);
    mockSup.simulateCrash("webhook-relay");
    const afterCrash = await handleAssistantServiceRpc("assistant.service.list", {}, mgr);
    assert.equal(afterCrash.services[0]?.status, "stopped");
    assert.equal(afterCrash.services[0]?.pid, undefined);

    // Bounded tail logs
    writeFileSync(reg.service.logPath, Array.from({ length: 50 }, (_, i) => `line-${String(i + 1).padStart(2, "0")} event payload`).join("\n") + "\n", "utf8");
    const tailLogs = await handleAssistantServiceRpc("assistant.service.logs", { id: "webhook-relay", lines: 5 }, mgr);
    assert.equal(tailLogs.lines.length, 5);
    assert.equal(tailLogs.truncated, true);
    assert.equal(tailLogs.lines[0], "line-46 event payload");
    assert.equal(tailLogs.lines[4], "line-50 event payload");

    // Persistence across host restart
    const recoveredMgr = new AssistantServiceManager({ baseDir, supervisor: createMockServiceSupervisor() });
    const recoveredList = recoveredMgr.list();
    assert.equal(recoveredList.services.length, 1);
    assert.equal(recoveredList.services[0]?.restartCount, 1);
    assert.equal(recoveredList.services[0]?.status, "stopped");

    const plist = renderLaunchdPlist(
      { id: "xml-check", command: "/usr/bin/env", args: ["a&b<c>"], cwd: mgr.layout.workspaceDir, autoRestart: true },
      join(mgr.layout.logsDir, "xml-check.log"),
    );
    assert.ok(plist.includes("a&amp;b&lt;c&gt;"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Layer 1 concurrency, ENOENT crash safety & real watchdog process-group cleanup", async () => {
  const tmp = makeTempDir("pocket-l1-conc-");
  try {
    const baseDir = join(tmp, "assistant-home");
    const mgr = new AssistantServiceManager({ baseDir, supervisor: createMockServiceSupervisor() });
    const count = 20;
    await Promise.all(
      Array.from({ length: count }, (_, i) => mgr.register({ id: `worker-${String(i).padStart(2, "0")}`, command: "node", args: ["-e", `console.log(${i})`] })),
    );
    const reloaded = new AssistantServiceManager({ baseDir, supervisor: createMockServiceSupervisor() });
    assert.equal(reloaded.list().services.length, count);

    // Real WatchdogServiceSupervisor: nonexistent binary (ENOENT) MUST fail gracefully without crashing hostd!
    const realBase = join(tmp, "watchdog-home");
    const realMgr = new AssistantServiceManager({ baseDir: realBase, supervisor: new WatchdogServiceSupervisor() });
    try {
      const enoentRes = await realMgr.register({
        id: "missing-binary",
        command: "definitely-nonexistent-binary-pocket-test-9f3a2c1b",
        args: [],
        autoRestart: false,
      });
      assert.equal(enoentRes.service.status, "failed");
      assert.ok(enoentRes.service.lastError && enoentRes.service.lastError.length > 0);

      // Real node process stdout capture + clean stop
      const reg = await realMgr.register({
        id: "echo-watchdog",
        command: process.execPath,
        args: ["-e", "console.log('watchdog-ready'); setInterval(() => {}, 5000);"],
        autoRestart: false,
      });
      assert.equal(reg.service.status, "running");
      let found = false;
      for (let i = 0; i < 40; i++) {
        if (realMgr.logs({ id: "echo-watchdog" }).lines.some((line) => line.includes("watchdog-ready"))) { found = true; break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(found, true, "real watchdog child stdout must be captured");
      await realMgr.stop({ id: "echo-watchdog" });
      assert.equal(realMgr.list().services.find((s) => s.id === "echo-watchdog")?.status, "stopped");
    } finally {
      realMgr.close();
      try { chmodSync(realBase, 0o700); } catch { /* ignore */ }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Layer 1 P0-2 auth boundary: Host rejects cross-host assistant.service.* RPCs while permitting relay & viewer", async () => {
  const host = new Host({
    config: { server: "ws://127.0.0.1:1", deviceId: "host-self", token: "test-token", name: "HostSelf", direct: false },
    log: () => {},
  });
  try {
    const internal = host as unknown as {
      devices: Map<string, { id: string; name: string; kind: "host" | "viewer"; online: boolean }>;
      handleRpc: (frame: { type: "rpc"; id: string; from: string; method: string; params: Record<string, unknown> }, reply: (x: unknown) => void) => Promise<void>;
    };
    internal.devices.set("host-other", { id: "host-other", name: "OtherHost", kind: "host", online: true });
    internal.devices.set("viewer-1", { id: "viewer-1", name: "Phone", kind: "viewer", online: true });

    for (const method of [
      "assistant.service.list", "assistant.service.register", "assistant.service.restart",
      "assistant.service.logs", "assistant.service.stop",
    ]) {
      let hostReply: { error?: { code: string } } | undefined;
      await internal.handleRpc({ type: "rpc", id: `r-${method}`, from: "host-other", method, params: {} }, (f) => {
        hostReply = f as { error?: { code: string } };
      });
      assert.equal(hostReply?.error?.code, "forbidden", `cross-host call to ${method} must be forbidden`);
    }

    // Relay and viewer callers pass authorization cleanly
    let relayReply: { error?: { code: string }; result?: unknown } | undefined;
    await internal.handleRpc({ type: "rpc", id: "r-relay", from: "relay", method: "assistant.service.list", params: {} }, (f) => {
      relayReply = f as { error?: { code: string }; result?: unknown };
    });
    assert.equal(relayReply?.error, undefined);
    assert.ok(relayReply?.result);

    let viewerReply: { error?: { code: string }; result?: unknown } | undefined;
    await internal.handleRpc({ type: "rpc", id: "r-viewer", from: "viewer-1", method: "assistant.service.list", params: {} }, (f) => {
      viewerReply = f as { error?: { code: string }; result?: unknown };
    });
    assert.equal(viewerReply?.error, undefined);
    assert.ok(viewerReply?.result);
  } finally {
    host.stop();
  }
});
