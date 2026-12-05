import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
  isInteractiveHumanInstallAllowed,
  sanitizeComputerUseArgsForTarget,
} from "../src/computerUseCli.ts";
import {
  ComputerUseEngine,
  DEFAULT_CU_CLOSE_TIMEOUT_MS,
  detectErrorCodeFromContent,
  extractAndroidMetaGeometry,
  extractConsentPendingFromMeta,
  extractDisplayIdFromToolContent,
  parseOpenCuCompanionCursor,
  resolveOpenCuAgentIdentity,
} from "../src/computerUseEngine.ts";
import {
  ComputerUsePluginError,
  canSafelyFallbackFromBridge,
  resolveCanonicalEnvAgentKey,
  runComputerUseAct,
  startResidentComputerUseBridge,
  stopResidentComputerUseBridge,
} from "../src/computerUsePlugin.ts";
import {
  OPENCU_PINNED_SHA256,
  OPENCU_VERSION,
  discoverOpenCuRuntime,
  downloadWithResilience,
  extractTarGzAndroidMembers,
  inspectOpenCuRoot,
  installOpenCuRuntime,
  listComputerUseDevices,
  parseOpenCuDoctorJson,
  runComputerUseDoctor,
} from "../src/computerUseRuntime.ts";
import { OsCaptureDriver, detectPortalSession } from "../src/portal/osCapture.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(HERE, "../src/cli.ts");

function writeAdvancedMockMcp(dir: string): { scriptPath: string; logPath: string } {
  const scriptPath = join(dir, "mock-opencu-issue19.mjs");
  const logPath = join(dir, "mock-opencu-issue19.jsonl");
  const src = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.MOCK_LOG_PATH;
const log = (entry) => {
  if (logPath) appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
};
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const allTools = [
  { name: "get_app_state", description: "1", inputSchema: { type: "object" } },
  { name: "click", description: "2", inputSchema: { type: "object" } },
  { name: "drag", description: "3", inputSchema: { type: "object" } },
  { name: "type_text", description: "4", inputSchema: { type: "object" } },
  { name: "paste", description: "5", inputSchema: { type: "object" } },
  { name: "press_key", description: "6", inputSchema: { type: "object" } },
  { name: "scroll", description: "7", inputSchema: { type: "object" } },
  { name: "set_value", description: "8", inputSchema: { type: "object" } },
  { name: "perform_secondary_action", description: "9", inputSchema: { type: "object" } },
  { name: "run_actions", description: "10", inputSchema: { type: "object" } },
  { name: "list_apps", description: "11", inputSchema: { type: "object" } },
  { name: "activate_app", description: "12", inputSchema: { type: "object" } },
  { name: "agent_desktop", description: "13", inputSchema: { type: "object" } },
];

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const req = JSON.parse(t);

  if (req.id === undefined) {
    log({ notification: req.method, params: req.params });
    return;
  }

  if (req.method === "initialize") {
    log({ method: "initialize", env: {
      OPENCU_AGENT_ID: process.env.OPENCU_AGENT_ID,
      OPENCU_AGENT_NAME: process.env.OPENCU_AGENT_NAME,
      OPENCU_AGENT_COLOR: process.env.OPENCU_AGENT_COLOR,
      DISPLAY: process.env.DISPLAY,
    }});
    write({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, logging: {} },
        serverInfo: { name: "mock-opencu-i19", version: "0.9.2" },
        instructions: "Mock OpenCU Issue 19",
      },
    });
    return;
  }

  if (req.method === "tools/list") {
    const cursor = req.params?.cursor;
    log({ method: "tools/list", cursor: cursor ?? null });
    if (process.env.MOCK_PAGINATED_TOOLS === "1") {
      if (!cursor) {
        write({ jsonrpc: "2.0", id: req.id, result: { tools: allTools.slice(0, 8), nextCursor: "8" } });
        return;
      }
      if (cursor === "8") {
        write({ jsonrpc: "2.0", id: req.id, result: { tools: allTools.slice(8) } });
        return;
      }
    }
    write({ jsonrpc: "2.0", id: req.id, result: { tools: allTools } });
    return;
  }

  if (req.method === "tools/call") {
    const name = req.params?.name;
    const args = req.params?.arguments || {};
    log({ method: "tools/call", name, args });

    if (name === "get_app_state" && args.readmeWithStopTokens) {
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: false,
          content: [{
            type: "text",
            text: "README.md excerpt: Handle STOPPED_BY_PERSON, USER_STOPPED, PERSON_ACTIVE, AGENT_DESKTOP_IDLE_STOPPED safely.",
          }],
        },
      });
      return;
    }

    if (name === "get_app_state" && args.scaledAndroidOnly) {
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: "android tree without opencu/screen" }],
          _meta: {
            "opencu/screenshot": { display: 0, width: 576, height: 1280 },
          },
        },
      });
      return;
    }

    if (name === "agent_desktop") {
      if (args.action === "start") {
        if (args.jsonFormat === "android") {
          write({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: JSON.stringify({ started: true, displayId: 2 }) }] },
          });
          return;
        }
        if (args.holdMs) {
          setTimeout(() => {
            write({
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: JSON.stringify({ displayID: 42, running: true }) }] },
            });
          }, Number(args.holdMs));
          return;
        }
        write({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ displayID: 42, running: true }) }],
            ...(args.withConsent
              ? {
                  _meta: {
                    "opencu/agentDesktop": {
                      consentPending: {
                        app: "Finder",
                        windowTitle: "Documents",
                        requiresMove: true,
                        expiresAt: Date.now() + 60_000,
                      },
                    },
                  },
                }
              : {}),
          },
        });
        return;
      }
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: JSON.stringify({ active: true, action: args.action }) }] },
      });
      return;
    }

    if (name === "slow_consent_call") {
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "consent-done" }] },
        });
      }, Number(args.delayMs || 400));
      return;
    }

    if (name === "emit_oob_stop") {
      write({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "armed" }] } });
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          method: "notifications/message",
          params: { level: "warning", data: { error: { code: "USER_STOPPED", message: "Triple volume down" } } },
        });
      }, 40);
      return;
    }

    if (name === "meta_stop_action_unknown") {
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: false,
          content: [{ type: "text", text: "Interrupted mid-click" }],
          _meta: {
            "opencu/stop": "STOPPED_BY_PERSON",
            "opencu/actionOutcome": "unknown",
          },
        },
      });
      return;
    }

    if (name === "action_outcome_unknown_only") {
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: false,
          content: [{ type: "text", text: "Timed out waiting for ack" }],
          _meta: { "opencu/actionOutcome": "unknown" },
        },
      });
      return;
    }

    if (name === "idle_desktop_stopped") {
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "AGENT_DESKTOP_IDLE_STOPPED: Virtual desktop retired after idle" }],
          _meta: { "opencu/error": "AGENT_DESKTOP_IDLE_STOPPED" },
        },
      });
      return;
    }

    if (name === "person_active_reply") {
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "PERSON_ACTIVE: Human moved cursor" }],
          _meta: { "opencu/error": "PERSON_ACTIVE" },
        },
      });
      return;
    }

    if (name === "fatal_stderr_exit") {
      const msg = String(args.stderrLine || "DEVICE_UNAVAILABLE: device PIXEL8 disconnected");
      process.stderr.write(msg + "\\n");
      setTimeout(() => process.exit(1), 15);
      return;
    }

    const hold = Number(args.holdMs || 0);
    const done = () =>
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "ok:" + name + ":" + JSON.stringify(args) }] },
      });
    if (hold > 0) setTimeout(done, hold);
    else done();
  }
});
`;
  writeFileSync(scriptPath, src, "utf8");
  return { scriptPath, logPath };
}

function readLogs(logPath: string): Array<Record<string, unknown>> {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

// ---------------------------------------------------------------------------
// P0-1, P1-1, P1-5, P1-6, P2-1: computerUseRuntime
// ---------------------------------------------------------------------------

describe("Issue #19 Runtime fixes (P0-1, P1-1, P1-5, P1-6, P2-1)", () => {
  test("[P0-1] broken managed dir missing node_modules never reports desktopReady or shadows global system install; macOS installer installs production deps", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p01-"));
    try {
      const home = join(tmp, "home");
      const managed = join(home, ".local", "share", "herdr-pocket", "plugins", "computer-use", "opencu");
      const globalSys = join(home, ".npm-global", "lib", "node_modules", "@z10", "opencu");

      // Broken managed macOS install: extracted @z10/opencu .tgz WITHOUT node_modules, WITH Android jar
      mkdirSync(join(managed, "src"), { recursive: true });
      mkdirSync(join(managed, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      mkdirSync(join(managed, ".build", "android"), { recursive: true });
      mkdirSync(join(managed, "native-android"), { recursive: true });
      writeFileSync(
        join(managed, "package.json"),
        JSON.stringify({
          name: "@z10/opencu",
          version: "0.9.2",
          dependencies: { "@modelcontextprotocol/sdk": "1.32.1", zod: "4.6.5" },
        }),
        "utf8",
      );
      writeFileSync(join(managed, "src", "server.mjs"), 'import { Server } from "@modelcontextprotocol/sdk/server/index.js";\nimport { z } from "zod";\n', "utf8");
      writeFileSync(join(managed, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine"), "bin", "utf8");
      writeFileSync(join(managed, ".build", "android", "opencu-android.jar"), "jar", "utf8");
      writeFileSync(join(managed, "native-android", "launcher.mjs"), "// launcher", "utf8");
      writeFileSync(join(managed, "LICENSE"), "MIT", "utf8");

      const brokenManaged = inspectOpenCuRoot(managed, "managed", "darwin");
      assert.ok(brokenManaged);
      assert.equal(brokenManaged.desktopReady, false, "managed dir missing node_modules MUST NOT report desktopReady=true");
      assert.equal(brokenManaged.androidReady, true);

      // Working global system install (hoisted deps in enclosing node_modules)
      mkdirSync(join(globalSys, "src"), { recursive: true });
      mkdirSync(join(globalSys, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      mkdirSync(join(home, ".npm-global", "lib", "node_modules", "@modelcontextprotocol", "sdk"), { recursive: true });
      mkdirSync(join(home, ".npm-global", "lib", "node_modules", "zod"), { recursive: true });
      writeFileSync(
        join(globalSys, "package.json"),
        JSON.stringify({
          name: "@z10/opencu",
          version: "0.9.2",
          dependencies: { "@modelcontextprotocol/sdk": "1.32.1", zod: "4.6.5" },
        }),
        "utf8",
      );
      writeFileSync(join(globalSys, "src", "server.mjs"), 'import { Server } from "@modelcontextprotocol/sdk/server/index.js";\n', "utf8");
      writeFileSync(join(globalSys, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine"), "bin", "utf8");
      writeFileSync(join(globalSys, "LICENSE"), "MIT", "utf8");

      // Broken managed dir MUST NOT shadow healthy global system install!
      const disc = discoverOpenCuRuntime({ platform: "darwin", homeDir: home, env: {} });
      assert.equal(disc.source, "system", "healthy system install must win over broken managed install");
      assert.equal(disc.desktopReady, true);
      assert.equal(disc.androidReady, true, "androidReady from managed dir is preserved seamlessly");

      // Now verify installOpenCuRuntime installs production deps into stageDir and rejects if deps remain missing
      const pkgDir = join(tmp, "pkg-deps", "package");
      mkdirSync(join(pkgDir, "src"), { recursive: true });
      mkdirSync(join(pkgDir, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@z10/opencu",
          version: OPENCU_VERSION,
          dependencies: { "@modelcontextprotocol/sdk": "1.32.1", zod: "4.6.5" },
        }),
        "utf8",
      );
      writeFileSync(join(pkgDir, "src", "server.mjs"), 'import { z } from "zod";\n', "utf8");
      writeFileSync(join(pkgDir, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine"), "bin", "utf8");
      writeFileSync(join(pkgDir, "LICENSE"), "MIT License\nCopyright (c) 2026 OpenCU contributors\n", "utf8");

      const tgz = join(tmp, "deps.tgz");
      assert.equal(spawnSync("tar", ["-czf", tgz, "-C", join(tmp, "pkg-deps"), "package"]).status, 0);
      const tgzBuf = readFileSync(tgz);
      const sha512 = `sha512-${createHash("sha512").update(tgzBuf).digest("base64")}`;

      const srv = createServer((_req, res) => {
        res.writeHead(200, { "Content-Length": tgzBuf.byteLength, "Accept-Ranges": "bytes" });
        res.end(tgzBuf);
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const port = (srv.address() as AddressInfo).port;

      try {
        // Case 1: npm install callback populates node_modules -> install succeeds & desktopReady=true
        let npmInstallCalled = false;
        const goodInstallDir = join(tmp, "installed-good");
        const res = await installOpenCuRuntime(
          { version: OPENCU_VERSION, includeAndroid: false },
          {
            platform: "darwin",
            arch: "arm64",
            installDir: goodInstallDir,
            skipCodesignVerify: true,
            npmMirrors: [`http://127.0.0.1:${port}`],
            fetchJsonFn: async () => ({
              version: OPENCU_VERSION,
              dist: { tarball: `http://127.0.0.1:${port}/pkg.tgz`, integrity: sha512 },
            }),
            installNpmDepsFn: async ({ stageDir }) => {
              npmInstallCalled = true;
              mkdirSync(join(stageDir, "node_modules", "@modelcontextprotocol", "sdk"), { recursive: true });
              mkdirSync(join(stageDir, "node_modules", "zod"), { recursive: true });
            },
          },
        );
        assert.equal(res.ok, true);
        assert.equal(npmInstallCalled, true);
        const inspected = inspectOpenCuRoot(goodInstallDir, "managed", "darwin");
        assert.equal(inspected?.desktopReady, true);

        // Case 2: npm install leaves node_modules missing -> fail closed, targetDir not committed!
        const badInstallDir = join(tmp, "installed-broken");
        await assert.rejects(
          () =>
            installOpenCuRuntime(
              { version: OPENCU_VERSION, includeAndroid: false },
              {
                platform: "darwin",
                arch: "arm64",
                installDir: badInstallDir,
                skipCodesignVerify: true,
                npmMirrors: [`http://127.0.0.1:${port}`],
                fetchJsonFn: async () => ({
                  version: OPENCU_VERSION,
                  dist: { tarball: `http://127.0.0.1:${port}/pkg.tgz`, integrity: sha512 },
                }),
                installNpmDepsFn: async () => {
                  // Intentionally do nothing -> missing deps must fail closed
                },
              },
            ),
          /DEPENDENCY_INSTALL_FAILED/,
        );
        assert.equal(existsSync(badInstallDir), false);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P1-1] macOS --doctor sorted-key JSON with requiresAccount=false & screenLocked=false passes as ok (no greedy regex false warn)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p11-"));
    try {
      const installDir = join(tmp, "opencu");
      mkdirSync(join(installDir, "src"), { recursive: true });
      mkdirSync(join(installDir, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(join(installDir, "src", "server.mjs"), "// ok", "utf8");
      writeFileSync(join(installDir, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine"), "bin", "utf8");
      writeFileSync(join(installDir, "LICENSE"), "MIT", "utf8");

      const healthyJson = JSON.stringify({
        accessibility: true,
        captureContext: { displayCount: 1 },
        engine: "opencu",
        launchedBy: "launchd",
        ownPermissions: true,
        platform: "macos",
        requiresAccount: false,
        requiresOfficialRuntime: false,
        responsiblePID: 123,
        screenLocked: false,
        screenRecording: true,
        transport: "stdio",
        version: "0.9.2",
        workerPID: 123,
      });

      assert.equal(parseOpenCuDoctorJson(healthyJson)?.accessibility, true);

      const okDoc = await runComputerUseDoctor({
        enabled: true,
        deps: {
          platform: "darwin",
          arch: "arm64",
          installDir,
          skipCodesignVerify: true,
          execBin: async (_cmd, args) => {
            if (args.includes("--doctor")) return { code: 0, stdout: healthyJson, stderr: "" };
            return { code: 1, stdout: "", stderr: "" };
          },
        },
      });
      const permCheck = okDoc.checks.find((c) => c.id === "macos_permissions");
      assert.equal(permCheck?.status, "ok", `expected ok for healthy JSON, got ${JSON.stringify(permCheck)}`);

      // Missing ownPermissions or locked screen -> warn
      const lockedJson = JSON.stringify({
        accessibility: true,
        ownPermissions: false,
        screenLocked: true,
        screenRecording: true,
      });
      const warnDoc = await runComputerUseDoctor({
        enabled: true,
        deps: {
          platform: "darwin",
          arch: "arm64",
          installDir,
          skipCodesignVerify: true,
          execBin: async (_cmd, args) => {
            if (args.includes("--doctor")) return { code: 0, stdout: lockedJson, stderr: "" };
            return { code: 1, stdout: "", stderr: "" };
          },
        },
      });
      const warnPerm = warnDoc.checks.find((c) => c.id === "macos_permissions");
      assert.equal(warnPerm?.status, "warn");
      assert.match(warnPerm?.detail || "", /ownPermissions=false/);
      assert.match(warnPerm?.detail || "", /screenLocked=true/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P1-5] Windows agent-desktop path + non-elevated PowerShell hint + opencu.cmd doctor; Linux AT_SPI_BUS_ADDRESS + WSLg XWayland rejection + exit-0 error JSON", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p15-"));
    try {
      // 1) Windows without agent-desktop exe -> non-elevated PowerShell hint (never administrator)
      const winDir = join(tmp, "win-opencu");
      mkdirSync(join(winDir, "src"), { recursive: true });
      mkdirSync(join(winDir, "bin"), { recursive: true });
      mkdirSync(join(winDir, ".build", "win"), { recursive: true });
      mkdirSync(join(winDir, "scripts", "agent-desktop"), { recursive: true });
      writeFileSync(join(winDir, "src", "server.mjs"), "// win", "utf8");
      writeFileSync(join(winDir, "bin", "opencu.cmd"), "@echo off\n", "utf8");
      writeFileSync(join(winDir, ".build", "win", "opencu-engine.exe"), "exe", "utf8");
      writeFileSync(join(winDir, "scripts", "agent-desktop", "setup.ps1"), "# setup", "utf8");
      writeFileSync(join(winDir, "LICENSE"), "MIT", "utf8");

      const winWarn = await runComputerUseDoctor({
        enabled: true,
        deps: {
          platform: "win32",
          arch: "x64",
          installDir: winDir,
          execBin: async (_cmd, args) => {
            if (args[0] === "doctor") return { code: 0, stdout: JSON.stringify({ error: "UIA_UNAVAILABLE" }), stderr: "" };
            return { code: 1, stdout: "", stderr: "" };
          },
        },
      });
      const adWarn = winWarn.checks.find((c) => c.id === "windows_agent_desktop");
      assert.equal(adWarn?.status, "warn");
      assert.match(adWarn?.fix || "", /非管理员/);
      assert.match(adWarn?.fix || "", /& '.*opencu\.cmd' setup agent-desktop/);
      assert.doesNotMatch(adWarn?.fix || "", /以管理员身份/);
      const winDocErr = winWarn.checks.find((c) => c.id === "windows_engine_doctor");
      assert.equal(winDocErr?.status, "error", "exit-0 JSON with top-level error MUST fail");

      // Now add `.build/win/agent-desktop/OpenCU.AgentDesktop.exe` -> ok!
      mkdirSync(join(winDir, ".build", "win", "agent-desktop"), { recursive: true });
      writeFileSync(join(winDir, ".build", "win", "agent-desktop", "OpenCU.AgentDesktop.exe"), "exe", "utf8");
      const winOk = await runComputerUseDoctor({
        enabled: true,
        deps: {
          platform: "win32",
          arch: "x64",
          installDir: winDir,
          execBin: async (_cmd, args) => {
            if (args[0] === "doctor") return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
            return { code: 1, stdout: "", stderr: "" };
          },
        },
      });
      assert.equal(winOk.checks.find((c) => c.id === "windows_agent_desktop")?.status, "ok");
      assert.equal(winOk.checks.find((c) => c.id === "windows_engine_doctor")?.status, "ok");

      // 2) Linux AT_SPI_BUS_ADDRESS + exit-0 top-level `error` JSON detection
      const linDir = join(tmp, "lin-opencu");
      mkdirSync(join(linDir, "src"), { recursive: true });
      mkdirSync(join(linDir, ".build", "linux"), { recursive: true });
      writeFileSync(join(linDir, "src", "server.mjs"), "// lin", "utf8");
      writeFileSync(join(linDir, ".build", "linux", "opencu-engine"), "bin", "utf8");
      writeFileSync(join(linDir, "LICENSE"), "MIT", "utf8");

      const linDoc = await runComputerUseDoctor({
        enabled: true,
        deps: {
          platform: "linux",
          arch: "x64",
          installDir: linDir,
          env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11", AT_SPI_BUS_ADDRESS: "unix:path=/run/user/1000/at-spi/bus_0" },
          captureDeps: {
            platform: "linux",
            env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" },
            pathExists: () => false,
            readDir: () => [],
          },
          execBin: async (_cmd, args) => {
            if (args.includes("--doctor")) {
              // Linux `opencu-engine --doctor` exits 0 even on fatal error!
              return { code: 0, stdout: JSON.stringify({ error: "ATSPI_NOT_RUNNING" }), stderr: "" };
            }
            return { code: 1, stdout: "", stderr: "" };
          },
        },
      });
      assert.equal(linDoc.checks.find((c) => c.id === "linux_atspi")?.status, "ok");
      assert.equal(linDoc.checks.find((c) => c.id === "linux_engine_doctor")?.status, "error");
      assert.equal(linDoc.ok, false);

      // 3) Linux WSLg (WSL_DISTRO_NAME + /mnt/wslg + WAYLAND_DISPLAY + DISPLAY) rejected by OpenCU Linux!
      const wslgSession = detectPortalSession({
        platform: "linux",
        env: { WSL_DISTRO_NAME: "Ubuntu", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
        pathExists: (p) => p === "/mnt/wslg",
        readDir: () => [],
      });
      assert.equal(wslgSession.isWslg, true);
      assert.equal(wslgSession.isXWayland, true);

      const wslgDevs = await listComputerUseDevices({
        platform: "linux",
        arch: "x64",
        env: { WSL_DISTRO_NAME: "Ubuntu", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
        captureDeps: {
          platform: "linux",
          env: { WSL_DISTRO_NAME: "Ubuntu", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
          pathExists: (p) => p === "/mnt/wslg",
          readDir: () => [],
        },
        execBin: async () => ({ code: 1, stdout: "", stderr: "" }),
      });
      assert.equal(wslgDevs.host.supported, false, "OpenCU Linux must reject WSLg XWayland");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P1-6] OPENCU_PINNED_SHA256 0.9.2 populated, official origin preferred for checksums, fail-closed on missing hash, selective Android tar skips OpenCU.app symlinks", async () => {
    assert.deepEqual(OPENCU_PINNED_SHA256["0.9.2"], {
      "darwin-arm64": "32b1409eaed6ae9db64a504fef2ea86f8bc5eb99310e7c6d524bfcce52acb001",
      "win32-x64": "ade59a41e317769432971d5ad36375a3accb172897dbf63221b38e6b780ab0f4",
      "linux-x64": "3e34d527a889418c96eb2abb7c1167934f115fb316703651b4e04e600519b74b",
      "android-jar": "0c41818d70b0157fe1c0cfd69f52fc13515234c377a818f47d679f82c766b272",
    });

    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p16-"));
    try {
      // 1) Fail-closed when no checksum is available for an unpinned version
      const fetchOrder: string[] = [];
      await assert.rejects(
        () =>
          installOpenCuRuntime(
            { version: "0.9.99", includeAndroid: false },
            {
              platform: "linux",
              arch: "x64",
              installDir: join(tmp, "unpinned"),
              githubMirrors: [
                "https://ghfast.top/https://github.com/Daily-AC/opencu/releases/download",
                "https://github.com/Daily-AC/opencu/releases/download",
              ],
              fetchTextFn: async (url) => {
                fetchOrder.push(url);
                return null;
              },
            },
          ),
        /SHA256_UNAVAILABLE/,
      );
      assert.ok(
        fetchOrder[0]?.startsWith("https://github.com/"),
        `checksum lookup must prefer official github.com origin first, got ${fetchOrder[0]}`,
      );

      // 2) downloadWithResilience with requireChecksum=true fails closed when no expected hash supplied
      const srv = createServer((_req, res) => {
        res.writeHead(200, { "Content-Length": 4 });
        res.end("test");
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const port = (srv.address() as AddressInfo).port;
      try {
        await assert.rejects(
          () =>
            downloadWithResilience({
              mirrors: [`http://127.0.0.1:${port}/x`],
              destPath: join(tmp, "nohash.bin"),
              requireChecksum: true,
            }),
          /CHECKSUM_UNAVAILABLE/,
        );
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }

      // 3) Selective Android tar extraction skips `.build/OpenCU.app` symlinks!
      const pkg = join(tmp, "sym-pkg", "package");
      mkdirSync(join(pkg, ".build", "OpenCU.app", "Contents"), { recursive: true });
      mkdirSync(join(pkg, ".build", "android"), { recursive: true });
      mkdirSync(join(pkg, "native-android"), { recursive: true });
      writeFileSync(join(pkg, "LICENSE"), "MIT", "utf8");
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@z10/opencu", version: "0.9.2" }), "utf8");
      writeFileSync(join(pkg, ".build", "android", "opencu-android.jar"), "jar-data", "utf8");
      writeFileSync(join(pkg, "native-android", "launcher.mjs"), "// android launcher", "utf8");
      symlinkSync("Contents", join(pkg, ".build", "OpenCU.app", "BrokenOrMacSymlink"));

      const tgz = join(tmp, "with-symlink.tgz");
      assert.equal(spawnSync("tar", ["-czf", tgz, "-C", join(tmp, "sym-pkg"), "package"]).status, 0);

      const outDir = join(tmp, "android-only-out");
      const execBin = async (cmd: string, args: string[]) => {
        const r = spawnSync(cmd, args, { encoding: "utf8" });
        return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
      };
      const extracted = await extractTarGzAndroidMembers(tgz, outDir, execBin);
      assert.ok(extracted.every((m) => !m.includes("OpenCU.app")));
      assert.equal(existsSync(join(outDir, ".build", "OpenCU.app")), false, "OpenCU.app symlink MUST NOT be extracted");
      assert.equal(existsSync(join(outDir, ".build", "android", "opencu-android.jar")), true);
      assert.equal(existsSync(join(outDir, "native-android", "launcher.mjs")), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P2-1] discovers $OPENCU_HOME & $XDG_DATA_HOME and trusts opencu.json mcp.command + mcp.args cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p21-"));
    try {
      const home = join(tmp, "home");
      const customRoot = join(tmp, "custom-opencu");
      mkdirSync(customRoot, { recursive: true });
      writeFileSync(join(customRoot, "LICENSE"), "MIT", "utf8");
      writeFileSync(
        join(customRoot, "opencu.json"),
        JSON.stringify({
          version: "0.9.2",
          mcp: { command: "opencu", args: ["mcp", "--stdio"] },
        }),
        "utf8",
      );

      // Discovery via $OPENCU_HOME
      const fromHome = discoverOpenCuRuntime({
        platform: "linux",
        homeDir: home,
        env: { OPENCU_HOME: customRoot },
      });
      assert.equal(fromHome.installed, true);
      assert.equal(fromHome.desktopReady, true);
      assert.equal(fromHome.mcpCommand, "opencu");
      assert.deepEqual(fromHome.mcpArgs, ["mcp", "--stdio"], "must not prefix bare subcommands/flags with rootDir");

      // Discovery via $XDG_DATA_HOME/opencu
      const xdg = join(tmp, "xdg-data");
      const xdgRoot = join(xdg, "opencu");
      mkdirSync(xdgRoot, { recursive: true });
      writeFileSync(
        join(xdgRoot, "opencu.json"),
        JSON.stringify({ version: "0.9.2", mcp: { command: "node", args: ["--enable-source-maps"] } }),
        "utf8",
      );
      const fromXdg = discoverOpenCuRuntime({
        platform: "linux",
        homeDir: home,
        env: { XDG_DATA_HOME: xdg },
      });
      assert.equal(fromXdg.installed, true);
      assert.equal(fromXdg.desktopReady, true);
      assert.equal(fromXdg.mcpCommand, "node");
      assert.deepEqual(fromXdg.mcpArgs, ["--enable-source-maps"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// P0-2, P1-2, P1-3, P1-4, P1-7, P2-2: computerUseEngine
// ---------------------------------------------------------------------------

describe("Issue #19 Engine fixes (P0-2, P1-2, P1-3, P1-4, P1-7, P2-2)", () => {
  test("[P0-2] detectErrorCodeFromContent never latches STOPPED_BY_PERSON or agentHandoff from normal isError:false text", async () => {
    assert.deepEqual(
      detectErrorCodeFromContent(
        undefined,
        [{ type: "text", text: "Reading README: STOPPED_BY_PERSON USER_STOPPED PERSON_ACTIVE" }],
        false,
      ),
      {},
    );
    assert.equal(
      detectErrorCodeFromContent({ "opencu/stop": "STOPPED_BY_PERSON" }, [{ type: "text", text: "ok" }], false).code,
      "STOPPED_BY_PERSON",
    );
    assert.equal(
      detectErrorCodeFromContent(undefined, [{ type: "text", text: "STOPPED_BY_PERSON: Human clicked Stop" }], true).code,
      "STOPPED_BY_PERSON",
    );
    assert.equal(
      detectErrorCodeFromContent(undefined, [{ type: "text", text: "mentioning STOPPED_BY_PERSON in middle of error" }], true).code,
      "TOOL_ERROR",
      "text regex must be constrained to line-start ^CODE:",
    );

    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p02-"));
    const { scriptPath, logPath } = writeAdvancedMockMcp(tmp);
    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      spawnOpenCu: () =>
        spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        }),
    });

    try {
      const r = await engine.act({
        tool: "get_app_state",
        args: { app: "VSCode", readmeWithStopTokens: true },
        agentKey: "dev1/hc:readme",
      });
      assert.equal(r.ok, true);
      assert.equal(r.ownership, "agentWorking");
      assert.equal(r.errorCode, undefined);

      // Session stays alive & working on subsequent call
      const r2 = await engine.act({ tool: "click", args: { app: "VSCode", x: 10, y: 10 }, sessionId: r.sessionId });
      assert.equal(r2.ok, true);
      assert.equal(r2.ownership, "agentWorking");
    } finally {
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P1-2 & P1-3] agent_desktop JSON displayID extraction, Android tools/list nextCursor pagination & cache clear on restart", async () => {
    assert.equal(
      extractDisplayIdFromToolContent([{ type: "text", text: '{"displayID":42,"running":true}' }]),
      "42",
    );
    assert.equal(
      extractDisplayIdFromToolContent([{ type: "text", text: '{"started":true,"displayId":2}' }]),
      "2",
    );
    assert.equal(
      extractDisplayIdFromToolContent([{ type: "text", text: '{"agentDisplayID":99}' }]),
      "99",
    );

    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p12-13-"));
    const { scriptPath, logPath } = writeAdvancedMockMcp(tmp);
    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      closeChildTimeoutMs: 100,
      spawnOpenCu: () =>
        spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath, MOCK_PAGINATED_TOOLS: "1" },
        }),
    });

    try {
      // Paginated tools/list merges page 1 (8 tools) + page 2 (5 tools) = all 13 tools
      const listed = await engine.listSessionTools({ target: "android:PIXEL8", agentKey: "dev1/hc:pag" });
      assert.equal(listed.tools.length, 13, `expected all 13 tools across 2 pages, got ${listed.tools.length}`);
      assert.ok(listed.tools.some((t) => t.name === "agent_desktop"));
      assert.ok(listed.tools.some((t) => t.name === "perform_secondary_action"));

      // agent_desktop start parses JSON displayId: 2 cleanly
      const started = await engine.act({
        tool: "agent_desktop",
        args: { action: "start", jsonFormat: "android" },
        sessionId: listed.sessionId,
      });
      assert.equal(started.ok, true);
      assert.equal(engine.getSession(listed.sessionId)?.displayId, "2");

      // Crash subprocess -> cachedTools MUST clear and re-fetch on reconnect!
      const listCountBefore = readLogs(logPath).filter((l) => l.method === "tools/list").length;
      const crashRes = await engine.act({
        tool: "fatal_stderr_exit",
        args: { stderrLine: "DEVICE_UNAVAILABLE: device PIXEL8 offline" },
        sessionId: listed.sessionId,
      });
      assert.equal(crashRes.ok, false);
      assert.equal(crashRes.errorCode, "DEVICE_UNAVAILABLE", "fatal stderr must propagate instead of PROCESS_EXITED");

      const relisted = await engine.listSessionTools({ sessionId: listed.sessionId });
      assert.equal(relisted.tools.length, 13);
      const listCountAfter = readLogs(logPath).filter((l) => l.method === "tools/list").length;
      assert.ok(listCountAfter > listCountBefore, "s.cachedTools MUST be cleared and re-fetched after child restart");
    } finally {
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P1-4] Android never overwrites physical androidScreen with scaled JPEG, uses wm size + swipe for drag + safe non-ASCII text", async () => {
    // Pure meta check: screenshot without screen MUST NOT set screen
    const scaledOnly = extractAndroidMetaGeometry({
      "opencu/screenshot": { display: 0, width: 576, height: 1280 },
    });
    assert.equal(scaledOnly.screen, undefined, "scaled JPEG screenshot must NOT populate physical screen");
    assert.deepEqual(scaledOnly.screenshot, { width: 576, height: 1280 });

    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p14-"));
    const { scriptPath, logPath } = writeAdvancedMockMcp(tmp);
    const adbCalls: string[][] = [];
    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      spawnOpenCu: () =>
        spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        }),
      execBin: async (_cmd, args) => {
        adbCalls.push(args);
        if (args.includes("wm") && args.includes("size")) {
          return { code: 0, stdout: "Physical size: 1080x2400\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    try {
      const obs = await engine.act({
        tool: "get_app_state",
        args: { app: "Settings", scaledAndroidOnly: true },
        target: "android:PIXEL8",
        agentKey: "dev1/hc:and-p14",
      });
      assert.equal(obs.ok, true);
      await engine.takeover({ sessionId: obs.sessionId, actor: "user" });

      // Click at (0.5, 0.5) must probe `wm size` (1080x2400) -> tap 540 1200 (NOT 288 640!)
      await engine.dispatchPortalInput(obs.sessionId, { type: "pointer", action: "click", nx: 0.5, ny: 0.5 });
      assert.ok(
        adbCalls.some((a) => a.join(" ").includes("tap 540 1200")),
        `expected physical tap 540 1200, got ${JSON.stringify(adbCalls)}`,
      );

      // Drag (down -> drag -> up) MUST emit `input swipe`, NEVER `input tap`!
      const callsBeforeDrag = adbCalls.length;
      await engine.dispatchPortalInput(obs.sessionId, { type: "pointer", action: "down", nx: 0.2, ny: 0.5 });
      await engine.dispatchPortalInput(obs.sessionId, { type: "pointer", action: "drag", nx: 0.8, ny: 0.5 });
      await engine.dispatchPortalInput(obs.sessionId, { type: "pointer", action: "up", nx: 0.8, ny: 0.5 });
      const dragCalls = adbCalls.slice(callsBeforeDrag);
      assert.ok(
        dragCalls.some((a) => a.includes("swipe") && a.includes("216") && a.includes("864")),
        `drag must emit adb swipe, got ${JSON.stringify(dragCalls)}`,
      );
      assert.equal(
        dragCalls.some((a) => a.includes("tap")),
        false,
        "drag must NEVER emit adb input tap",
      );

      // Non-ASCII text MUST route through live OpenCU MCP `paste` tool, NEVER raw `adb shell input text`!
      const callsBeforeText = adbCalls.length;
      await engine.dispatchPortalInput(obs.sessionId, { type: "text", text: "你好世界" });
      assert.equal(
        adbCalls.slice(callsBeforeText).some((a) => a.includes("text")),
        false,
        "non-ASCII text must never be passed to ASCII-only adb input text",
      );
      const pasteCalls = readLogs(logPath).filter((l) => l.method === "tools/call" && l.name === "paste");
      assert.equal(pasteCalls.length, 1);
      assert.equal((pasteCalls[0]?.args as { text?: string })?.text, "你好世界");
    } finally {
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P1-7 & P2-2] 35s close timeout, meta stop/unknown/idle-stop, agentHandoff gate, consentPending, virtual-display cursor, Linux DISPLAY, dynamic agent color, and 20x TOCTOU lock chaos", async () => {
    assert.equal(DEFAULT_CU_CLOSE_TIMEOUT_MS, 35_000);

    // Dynamic per-agent identity & deterministic multi-agent colors
    const idA = resolveOpenCuAgentIdentity("dev1/hc:t1", "cu-1111");
    const idB = resolveOpenCuAgentIdentity("dev1/hc:t2", "cu-2222");
    assert.notEqual(idA.agentName, "Herdr Pocket");
    assert.notEqual(idA.agentName, idB.agentName);
    assert.equal(resolveOpenCuAgentIdentity("dev1/hc:t1", "cu-1111").agentColor, idA.agentColor);

    // ConsentPending extraction
    const cp = extractConsentPendingFromMeta(
      { "opencu/agentDesktop": { consentPending: { app: "Finder", windowTitle: "Docs", requiresMove: true, expiresAt: 99999 } } },
      "Notes",
    );
    assert.deepEqual(cp, { app: "Finder", windowTitle: "Docs", requiresMove: true, expiresAt: 99999 });
    assert.equal(extractConsentPendingFromMeta({ "opencu/agentDesktop": { consentPending: false } }), null);

    // macOS agent-desktop full virtual display cursor normalization (non-maximized window)
    const displayBounds = { x: 1920, y: 0, width: 1440, height: 900 };
    const vdCursor = parseOpenCuCompanionCursor(
      {
        event: "action_start",
        window: { id: 10, x: 2020, y: 100, width: 600, height: 400 },
        action: { kind: "click", point: { x: 2640, y: 450 } },
      },
      displayBounds,
    );
    // (2640 - 1920) / 1440 = 0.5 -> 500; (450 - 0) / 900 = 0.5 -> 500
    assert.equal(vdCursor?.x, 500);
    assert.equal(vdCursor?.y, 500);

    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p17-"));
    const { scriptPath, logPath } = writeAdvancedMockMcp(tmp);
    const spawnedEnvs: Array<NodeJS.ProcessEnv> = [];
    const snapshots: Array<{ consentPending?: unknown; cursor?: { x: number; y: number }; mode: string; ownership: string }> = [];

    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      closeChildTimeoutMs: 80,
      runtimeDeps: {
        platform: "linux",
        env: {},
        captureDeps: {
          platform: "linux",
          env: {},
          pathExists: (p) => p === "/tmp/.X11-unix",
          readDir: (p) => (p === "/tmp/.X11-unix" ? ["X99"] : []),
        },
      },
      resolveDisplayBounds: async () => displayBounds,
      spawnOpenCu: (ctx) => {
        spawnedEnvs.push({ ...ctx.env });
        return spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...ctx.env, MOCK_LOG_PATH: logPath },
        });
      },
    });
    engine.setHooks({
      onSessionChanged: (snap) =>
        snapshots.push({
          consentPending: snap.consentPending,
          cursor: snap.cursor ? { x: snap.cursor.x, y: snap.cursor.y } : undefined,
          mode: snap.mode,
          ownership: snap.ownership,
        }),
    });

    try {
      // 1) Linux spawn injects discovered DISPLAY=:99 + dynamic OPENCU_AGENT_NAME/COLOR
      const s1 = await engine.act({
        tool: "agent_desktop",
        args: { action: "start", withConsent: true },
        agentKey: "dev1/hc:alpha",
      });
      assert.equal(s1.ok, true);
      assert.equal(spawnedEnvs[0]?.DISPLAY, ":99");
      assert.equal(spawnedEnvs[0]?.OPENCU_AGENT_NAME, "Herdr · alpha");
      assert.ok(snapshots.some((sn) => Boolean(sn.consentPending)));

      // 2) AGENT_DESKTOP_IDLE_STOPPED in tool reply resets mode & releases activeDesktopOwners
      const idleStop = await engine.act({ tool: "idle_desktop_stopped", sessionId: s1.sessionId });
      assert.equal(idleStop.ok, false);
      assert.equal(idleStop.errorCode, "AGENT_DESKTOP_IDLE_STOPPED");
      assert.notEqual(engine.getSession(s1.sessionId)?.mode, "agent-desktop");

      // Because activeDesktopOwners was released, another session CAN now start agent_desktop!
      const s2 = await engine.act({ tool: "agent_desktop", args: { action: "start" }, agentKey: "dev1/hc:beta" });
      assert.equal(s2.ok, true, "desktop lock must be released after AGENT_DESKTOP_IDLE_STOPPED");
      await engine.act({ tool: "agent_desktop", args: { action: "stop" }, sessionId: s2.sessionId });

      // 3) _meta["opencu/actionOutcome"] === "unknown" forces needsObservation=true
      const unk = await engine.act({ tool: "action_outcome_unknown_only", sessionId: s2.sessionId });
      assert.equal(unk.ok, true);
      const blockedMut = await engine.act({ tool: "click", args: { app: "Notes", x: 10, y: 10 }, sessionId: s2.sessionId });
      assert.equal(blockedMut.ok, false);
      assert.equal(blockedMut.errorCode, "OBSERVATION_REQUIRED");
      await engine.act({ tool: "get_app_state", args: { app: "Notes" }, sessionId: s2.sessionId });

      // 4) ownership === "agentHandoff" blocks subsequent cu.act (both PERSON_ACTIVE & explicit handoff)
      const pa = await engine.act({ tool: "person_active_reply", sessionId: s2.sessionId });
      assert.equal(pa.ownership, "agentHandoff");
      const blockedHandoff = await engine.act({ tool: "click", args: { app: "Notes", x: 1, y: 1 }, sessionId: s2.sessionId });
      assert.equal(blockedHandoff.ok, false);
      assert.equal(blockedHandoff.ownership, "agentHandoff");
      assert.equal(blockedHandoff.errorCode, "PERSON_ACTIVE");

      // 5) _meta["opencu/stop"] latches even when isError===false + isStatusOnlyDesktop returns clean stopped snapshot!
      const s3 = await engine.act({ tool: "meta_stop_action_unknown", agentKey: "dev1/hc:gamma" });
      assert.equal(s3.ok, false);
      assert.equal(s3.errorCode, "STOPPED_BY_PERSON");
      assert.equal(s3.ownership, "stoppedByPerson");
      const spawnsBeforeStatus = spawnedEnvs.length;
      const stOnly = await engine.act({ tool: "agent_desktop", args: { action: "status" }, sessionId: s3.sessionId });
      assert.equal(stOnly.ok, true, "agent_desktop status on stopped session must succeed cleanly");
      assert.equal(stOnly.ownership, "stoppedByPerson");
      assert.equal(spawnedEnvs.length, spawnsBeforeStatus, "status-only check must NEVER respawn stopped child");

      // 6) CHAOS STRESS (TOCTOU): 20 simultaneous concurrent sessions racing for same app lock & agent_desktop lock!
      const appRace = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          engine.act({
            tool: "click",
            args: { app: "RaceApp", x: i, y: i, holdMs: 80 },
            agentKey: `dev1/hc:racer-app-${i}`,
          }),
        ),
      );
      const appWinners = appRace.filter((r) => r.ok);
      const appConflicts = appRace.filter((r) => !r.ok && r.errorCode === "CONCURRENT_SESSION_CONFLICT");
      assert.equal(appWinners.length, 1, `expected strictly 1 app lock winner, got ${appWinners.length}`);
      assert.equal(appConflicts.length, 19, `expected 19 conflicts, got ${appConflicts.length}`);

      const desktopRace = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          engine.act({
            tool: "agent_desktop",
            args: { action: "start", holdMs: 80 },
            agentKey: `dev1/hc:racer-desk-${i}`,
          }),
        ),
      );
      const deskWinners = desktopRace.filter((r) => r.ok);
      const deskConflicts = desktopRace.filter((r) => !r.ok && r.errorCode === "CONCURRENT_SESSION_CONFLICT");
      assert.equal(deskWinners.length, 1, `expected strictly 1 agent_desktop winner, got ${deskWinners.length}`);
      assert.equal(deskConflicts.length, 19, `expected 19 desktop conflicts, got ${deskConflicts.length}`);
    } finally {
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// P0-3, P1-7, P2-4: Bridge zero-replay, Stop-latch anti-bypass, CLI & MCP, osCapture
// ---------------------------------------------------------------------------

describe("Issue #19 Bridge, CLI/MCP, and osCapture fixes (P0-3, P1-7, P2-4)", () => {
  test("[P0-3] runComputerUseAct NEVER falls back & replays on TimeoutError, ECONNRESET, or live-PID bridge failure", async () => {
    // Pure policy checks
    const aliveBridge = { port: 12345, token: "tok", pid: process.pid };
    const deadBridge = { port: 12345, token: "tok", pid: 999_999 };
    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    assert.equal(canSafelyFallbackFromBridge(timeoutErr, deadBridge, () => false).allowFallback, false);

    const resetErr = new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    assert.equal(canSafelyFallbackFromBridge(resetErr, deadBridge, () => false).allowFallback, false);

    const refusedErr = new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
    assert.equal(canSafelyFallbackFromBridge(refusedErr, aliveBridge, () => true).allowFallback, false);
    assert.equal(canSafelyFallbackFromBridge(refusedErr, deadBridge, () => false).allowFallback, true);

    // Live HTTP stall/reset bridge test: ZERO replay!
    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p03-"));
    let bridgeCalls = 0;
    const stallingSrv = createServer((req, res) => {
      bridgeCalls += 1;
      if (req.url === "/v1/cu/act" && bridgeCalls === 1) {
        // Stall longer than bridgeTimeoutMs -> TimeoutError
        setTimeout(() => {
          if (!res.writableEnded) res.end("{}");
        }, 1000);
        return;
      }
      // Second call: destroy socket mid-flight -> ECONNRESET
      req.socket.destroy();
    });
    await new Promise<void>((r) => stallingSrv.listen(0, "127.0.0.1", r));
    const port = (stallingSrv.address() as AddressInfo).port;
    const bridgePath = join(tmp, "hostd-cu.json");
    writeFileSync(bridgePath, JSON.stringify({ port, token: "tok", pid: process.pid, kind: "hostd" }), "utf8");

    try {
      await assert.rejects(
        () =>
          runComputerUseAct(
            { tool: "click", args: { app: "Notes", x: 1, y: 1 } },
            { bridgePath, enabledOverride: true, bridgeTimeoutMs: 120 },
          ),
        (err: unknown) =>
          err instanceof ComputerUsePluginError &&
          err.code === "timeout" &&
          err.message.includes("ACTION_OUTCOME_UNKNOWN"),
      );
      await assert.rejects(
        () =>
          runComputerUseAct(
            { tool: "click", args: { app: "Notes", x: 1, y: 1 } },
            { bridgePath, enabledOverride: true, bridgeTimeoutMs: 1000 },
          ),
        (err: unknown) =>
          err instanceof ComputerUsePluginError && err.message.includes("ACTION_OUTCOME_UNKNOWN"),
      );
      assert.equal(bridgeCalls, 2, "must NEVER silently replay onto standalone engine");
    } finally {
      await new Promise<void>((r) => stallingSrv.close(() => r()));
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P1-7] canonical env agentKey anti-spoof + bridge stop-latch anti-bypass + hrp cu mcp SSE notifications, non-blocking control lane & EOF session close", async () => {
    // Env terminal identity beats spoofing
    assert.equal(
      resolveCanonicalEnvAgentKey({ HERDR_TERMINAL: "dev1/hc:real-t1" }),
      "dev1/hc:real-t1",
    );
    assert.equal(
      resolveCanonicalEnvAgentKey({ HC_TERMINAL: "dev1/hc:hc-t2" }),
      "dev1/hc:hc-t2",
    );

    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-mcp-"));
    const { scriptPath, logPath } = writeAdvancedMockMcp(tmp);
    const bridgePath = join(tmp, "hostd-cu.json");
    writeFileSync(join(tmp, "config.json"), JSON.stringify({ version: 1, plugins: { computerUse: true } }), "utf8");

    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      closeChildTimeoutMs: 100,
      spawnOpenCu: () =>
        spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        }),
    });

    try {
      const bridge = await startResidentComputerUseBridge(engine, {
        bridgePath,
        configPath: join(tmp, "config.json"),
      });

      // 1) Non-blocking `hrp cu mcp`: ping + notifications/cancelled + agent_desktop status DO NOT stall behind slow call,
      //    AND closing stdin closes activeSessionId in bridge mode!
      const mcpProc = spawn(process.execPath, [CLI_PATH, "cu", "mcp", "--agent", "dev1/hc:nonblock"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, HERDR_POCKET_HOME: tmp, HERDR_TERMINAL: "", HC_TERMINAL: "", HERDR_AGENT_KEY: "", HC_TERMINAL_ID: "" },
      });

      const frames: Array<Record<string, unknown>> = [];
      let buf = "";
      const waitForFrame = (pred: (f: Record<string, unknown>) => boolean, timeoutMs = 4000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const hit = frames.find(pred);
          if (hit) return resolve(hit);
          const timer = setTimeout(() => reject(new Error(`timeout waiting for frame; got ${JSON.stringify(frames)}`)), timeoutMs);
          const check = () => {
            const h = frames.find(pred);
            if (h) {
              clearTimeout(timer);
              listeners.delete(check);
              resolve(h);
            }
          };
          listeners.add(check);
        });
      const listeners = new Set<() => void>();
      mcpProc.stdout.setEncoding("utf8");
      mcpProc.stdout.on("data", (c: string) => {
        buf += c;
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            frames.push(JSON.parse(line) as Record<string, unknown>);
            for (const fn of [...listeners]) fn();
          }
          nl = buf.indexOf("\n");
        }
      });

      mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      await waitForFrame((f) => f.id === 1);

      // Kick off a slow 500ms call (simulating macOS consent prompt)
      const slowT0 = Date.now();
      mcpProc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "slow_consent_call", arguments: { delayMs: 500 } } }) + "\n",
      );
      // Immediately send `ping`, `notifications/cancelled`, and `agent_desktop status` on control lane!
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }) + "\n");
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 10 } }) + "\n");
      mcpProc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "agent_desktop", arguments: { action: "status" } } }) + "\n",
      );

      await waitForFrame((f) => f.id === 11);
      await waitForFrame((f) => f.id === 12);
      const controlMs = Date.now() - slowT0;
      assert.ok(controlMs < 400, `ping & agent_desktop status must NOT stall behind 500ms slow call (took ${controlMs}ms)`);
      await waitForFrame((f) => f.id === 10);

      // Verify notifications/cancelled was forwarded to the child subprocess
      assert.ok(
        readLogs(logPath).some((l) => l.notification === "notifications/cancelled"),
        "notifications/cancelled must be forwarded immediately over bridge",
      );

      assert.equal(engine.listSessions().length, 1);
      mcpProc.stdin.end();
      const exitCode = await new Promise<number | null>((r) => mcpProc.on("close", r));
      assert.equal(exitCode, 0);
      assert.equal(engine.listSessions().length, 0, "stdin EOF in bridge mode MUST close activeSessionId cleanly");

      // 2) Out-of-band `notifications/message` (USER_STOPPED) streams over bridge SSE to `hrp cu mcp` stdout!
      const oobProc = spawn(process.execPath, [CLI_PATH, "cu", "mcp", "--agent", "dev1/hc:oob-bridge"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, HERDR_POCKET_HOME: tmp, HERDR_TERMINAL: "", HC_TERMINAL: "", HERDR_AGENT_KEY: "", HC_TERMINAL_ID: "" },
      });
      const oobFrames: Array<Record<string, unknown>> = [];
      let oobBuf = "";
      const oobListeners = new Set<() => void>();
      const waitOob = (pred: (f: Record<string, unknown>) => boolean, timeoutMs = 4000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const hit = oobFrames.find(pred);
          if (hit) return resolve(hit);
          const timer = setTimeout(() => reject(new Error(`timeout waiting for OOB; got ${JSON.stringify(oobFrames)}`)), timeoutMs);
          const check = () => {
            const h = oobFrames.find(pred);
            if (h) {
              clearTimeout(timer);
              oobListeners.delete(check);
              resolve(h);
            }
          };
          oobListeners.add(check);
        });
      oobProc.stdout.setEncoding("utf8");
      oobProc.stdout.on("data", (c: string) => {
        oobBuf += c;
        let nl = oobBuf.indexOf("\n");
        while (nl >= 0) {
          const line = oobBuf.slice(0, nl).trim();
          oobBuf = oobBuf.slice(nl + 1);
          if (line) {
            oobFrames.push(JSON.parse(line) as Record<string, unknown>);
            for (const fn of [...oobListeners]) fn();
          }
          nl = oobBuf.indexOf("\n");
        }
      });

      oobProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      await waitOob((f) => f.id === 1);
      // Small settle so SSE connection is subscribed before triggering OOB notification
      await new Promise((r) => setTimeout(r, 60));
      oobProc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "emit_oob_stop", arguments: {} } }) + "\n",
      );
      await waitOob((f) => f.id === 2);
      const oobNotif = await waitOob((f) => f.method === "notifications/message");
      assert.match(JSON.stringify(oobNotif), /USER_STOPPED/);
      oobProc.stdin.end();
      await new Promise<number | null>((r) => oobProc.on("close", r));

      // 3) Stop-latch anti-bypass: switching `--agent` / `--session` on bridge MUST STILL BE BLOCKED by USER_STOPPED!
      const bypassAttempt = await fetch(`http://127.0.0.1:${bridge.port}/v1/cu/act`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: "click",
          args: { app: "Notes", x: 10, y: 10 },
          agentKey: "brand-new-spoofed-agent",
          sessionId: "brand-new-session",
        }),
      });
      assert.equal(bypassAttempt.status, 200);
      const bypassJson = (await bypassAttempt.json()) as { ok: boolean; errorCode?: string; ownership?: string };
      assert.equal(bypassJson.ok, false);
      assert.equal(bypassJson.errorCode, "USER_STOPPED");
      assert.equal(bypassJson.ownership, "stoppedByPerson");
    } finally {
      await stopResidentComputerUseBridge();
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P0-3, P1-7 & P2-4] CLI blocks non-TTY/agent `cu install`, warns/errors standalone stateful verbs, parses `--serial` & `--scope`, and strips unsupported Android schema fields", () => {
    // 1) Interactive human install gate
    assert.equal(isInteractiveHumanInstallAllowed({ HERDR_TERMINAL: "t1" }, true, true).allowed, false);
    assert.equal(isInteractiveHumanInstallAllowed({ HC_TERMINAL: "t1" }, true, true).allowed, false);
    assert.equal(isInteractiveHumanInstallAllowed({}, false, true).allowed, false);
    assert.equal(isInteractiveHumanInstallAllowed({}, true, true).allowed, true);

    // 2) Android schema sanitization
    const sanitizedClick = sanitizeComputerUseArgsForTarget(
      "click",
      { app: "Settings", element_index: 2, scope: 1, mouse_button: "right", disableDiff: true },
      "android:PIXEL8",
    );
    assert.deepEqual(sanitizedClick, { app: "Settings", element_index: 2 });

    const sanitizedPasteMd = sanitizeComputerUseArgsForTarget(
      "paste",
      { app: "Notes", text: "# Hi", format: "md", scope: 2 },
      "android:PIXEL8",
    );
    assert.deepEqual(sanitizedPasteMd, { app: "Notes", text: "# Hi" });

    const sanitizedPasteText = sanitizeComputerUseArgsForTarget(
      "paste",
      { app: "Notes", text: "Hi", format: "text" },
      "android:PIXEL8",
    );
    assert.deepEqual(sanitizedPasteText, { app: "Notes", text: "Hi", format: "text" });

    const sanitizedBatch = sanitizeComputerUseArgsForTarget(
      "run_actions",
      {
        app: "Settings",
        scope: 3,
        disableDiff: true,
        waitForText: "Done",
        waitTimeoutMs: 5000,
        actions: [{ type: "click", mouse_button: "right", scope: 1, element_index: 4 }],
      },
      "android:PIXEL8",
    );
    assert.deepEqual(sanitizedBatch, {
      app: "Settings",
      waitForText: "Done",
      waitTimeoutMs: 5000,
      actions: [{ type: "click", element_index: 4 }],
    });

    // Desktop target preserves desktop fields untouched
    const desktopBatch = sanitizeComputerUseArgsForTarget(
      "run_actions",
      { app: "Notes", scope: 2, disableDiff: true, actions: [{ type: "click", mouse_button: "right" }] },
      "host",
    );
    assert.equal(desktopBatch.scope, 2);
    assert.equal(desktopBatch.disableDiff, true);

    // 3) CLI subprocess: `hrp cu install` fails closed in non-TTY / agent env; stateful `hrp cu click` errors without hostd bridge; `hrp cu doctor --serial` parses serial
    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-cli-"));
    writeFileSync(join(tmp, "config.json"), JSON.stringify({ version: 1, plugins: { computerUse: true } }), "utf8");
    try {
      const installRes = spawnSync(process.execPath, [CLI_PATH, "cu", "install", "--json"], {
        encoding: "utf8",
        env: { ...process.env, HERDR_POCKET_HOME: tmp, HERDR_TERMINAL: "t42" },
      });
      assert.notEqual(installRes.status, 0);
      const installEnv = JSON.parse(installRes.stdout) as { ok: boolean; error?: { code?: string } };
      assert.equal(installEnv.ok, false);
      assert.equal(installEnv.error?.code, "forbidden");

      const statefulRes = spawnSync(process.execPath, [CLI_PATH, "cu", "click", "Notes", "1", "--json"], {
        encoding: "utf8",
        env: { ...process.env, HERDR_POCKET_HOME: tmp },
      });
      assert.notEqual(statefulRes.status, 0);
      const statefulEnv = JSON.parse(statefulRes.stdout) as { ok: boolean; error?: { code?: string } };
      assert.equal(statefulEnv.ok, false);
      assert.equal(statefulEnv.error?.code, "bridge_unavailable");

      const doctorRes = spawnSync(process.execPath, [CLI_PATH, "cu", "doctor", "--serial", "PIXEL8", "--json"], {
        encoding: "utf8",
        env: { ...process.env, HERDR_POCKET_HOME: tmp },
      });
      const doctorEnv = JSON.parse(doctorRes.stdout) as { data: { platform: string } };
      assert.equal(doctorEnv.data.platform, "android", "hrp cu doctor --serial PIXEL8 must target android:PIXEL8");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P1-7] osCapture resolves real CGDisplayBounds for macOS display:<cgDisplayID> so takeover clicks land on virtual display, not 1280x800 main screen", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-oscap-"));
    const fakeHelper = join(tmp, "hp-mac-portal-v3");
    writeFileSync(fakeHelper, "#!/bin/sh\n", "utf8");
    const calls: Array<{ cmd: string; args: string[] }> = [];

    const driver = new OsCaptureDriver({
      platform: "darwin",
      binDir: tmp,
      portalBridgeSocket: join(tmp, "no-bridge.sock"),
      hasCmd: (c) => c === "swiftc",
      execBin: async (cmd, args) => {
        calls.push({ cmd, args });
        if (args[0] === "list") {
          return {
            code: 0,
            stdout: Buffer.from(
              JSON.stringify([
                {
                  id: "screen:0",
                  appName: "macOS 桌面",
                  title: "主屏幕",
                  isScreen: true,
                  displayIndex: 0,
                  displayId: 1,
                  bounds: { x: 0, y: 0, width: 1512, height: 982 },
                },
              ]),
            ),
            stderr: "",
          };
        }
        if (args[0] === "display-bounds" && args[1] === "77") {
          return {
            code: 0,
            stdout: Buffer.from(
              JSON.stringify({
                id: "display:77",
                displayId: 77,
                bounds: { x: 1920, y: 0, width: 1440, height: 900 },
              }),
            ),
            stderr: "",
          };
        }
        if (args[0] === "click") {
          return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
        }
        return { code: 1, stdout: Buffer.alloc(0), stderr: "err" };
      },
    });

    try {
      const bounds = await driver.resolveDisplayBounds("display:77");
      assert.deepEqual(bounds, { x: 1920, y: 0, width: 1440, height: 900 });

      await driver.injectInput("display:77", { type: "pointer", action: "click", nx: 0.5, ny: 0.5 });
      const clickCall = calls.find((c) => c.args[0] === "click");
      assert.ok(clickCall, "click command must be forwarded to mac helper");
      // 1920 + 0.5 * 1440 = 2640, 0 + 0.5 * 900 = 450 (NOT main screen 640, 400!)
      assert.equal(clickCall.args[1], "2640");
      assert.equal(clickCall.args[2], "450");
    } finally {
      driver.dispose();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("[P2-2 & P2-4] macOS OPENCU_EVENT_SOCK awaits bind() before spawn and CLI forwards --scope/--wait/--no-diff while sanitizing Android", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-i19-p22-24-"));
    const { scriptPath, logPath } = writeAdvancedMockMcp(tmp);
    const bridgePath = join(tmp, "hostd-cu.json");
    writeFileSync(join(tmp, "config.json"), JSON.stringify({ version: 1, plugins: { computerUse: true } }), "utf8");

    const received: Array<{ tool: string; target?: string; args?: Record<string, unknown> }> = [];
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        tool: string;
        target?: string;
        args?: Record<string, unknown>;
      };
      received.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          sessionId: "s-cli-1",
          platform: body.target?.startsWith("android:") ? "android" : "macos",
          mode: "background",
          ownership: "agentWorking",
          tool: body.tool,
          content: [{ type: "text", text: "ok" }],
          durationMs: 1,
        }),
      );
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    writeFileSync(bridgePath, JSON.stringify({ port, token: "t-p24", pid: process.pid, kind: "hostd" }), "utf8");

    const runCliAsync = (args: string[]) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH, ...args], {
          env: { ...process.env, HERDR_POCKET_HOME: tmp, HERDR_TERMINAL: "", HC_TERMINAL: "", HERDR_AGENT_KEY: "" },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += String(d)));
        child.stderr.on("data", (d) => (stderr += String(d)));
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });

    try {
      // 1) CLI forwards --scope/--wait/--wait-timeout/--no-diff on batch and --scope on type/paste/key/drag/scroll
      const rBatch = await runCliAsync([
        "cu",
        "batch",
        "Notes",
        "--actions",
        '[{"type":"click","element_index":1}]',
        "--scope",
        "2",
        "--wait",
        "Saved",
        "--wait-timeout",
        "3000",
        "--no-diff",
      ]);
      assert.equal(rBatch.status, 0, rBatch.stderr);
      assert.deepEqual(received[0]?.args, {
        app: "Notes",
        actions: [{ type: "click", element_index: 1 }],
        scope: 2,
        waitForText: "Saved",
        waitTimeoutMs: 3000,
        disableDiff: true,
      });

      const rType = await runCliAsync(["cu", "type", "Notes", "hello", "--scope", "4"]);
      assert.equal(rType.status, 0, rType.stderr);
      assert.equal(received[1]?.args?.scope, 4);

      const rPasteAndroid = await runCliAsync([
        "cu",
        "paste",
        "Notes",
        "# md",
        "--format",
        "md",
        "--scope",
        "4",
        "--serial",
        "PIXEL8",
      ]);
      assert.equal(rPasteAndroid.status, 0, rPasteAndroid.stderr);
      assert.equal(received[2]?.target, "android:PIXEL8");
      assert.equal(received[2]?.args?.scope, undefined, "Android paste must omit scope");
      assert.equal(received[2]?.args?.format, undefined, "Android paste must omit non-text format");

      // 2) On darwin with python3 available, verify OPENCU_EVENT_SOCK awaits bind() before spawnOpenCu runs!
      if (process.platform === "darwin" && spawnSync("python3", ["--version"]).status === 0) {
        let boundAtSpawn = false;
        const macEngine = new ComputerUseEngine({
          enableMacEventSock: true,
          closeChildTimeoutMs: 100,
          spawnOpenCu: (ctx) => {
            boundAtSpawn = Boolean(ctx.env.OPENCU_EVENT_SOCK && existsSync(ctx.env.OPENCU_EVENT_SOCK));
            return spawn(process.execPath, [scriptPath], {
              stdio: ["pipe", "pipe", "pipe"],
              env: { ...ctx.env, MOCK_LOG_PATH: logPath },
            });
          },
        });
        try {
          const r = await macEngine.act({ tool: "get_app_state", args: { app: "Notes" }, agentKey: "dev1/hc:sock" });
          assert.equal(r.ok, true);
          assert.equal(boundAtSpawn, true, "OPENCU_EVENT_SOCK must already be bound on disk before OpenCU spawns");
        } finally {
          await macEngine.shutdown();
        }
      }
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
