import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import type { PortalStreamEvent } from "@herdr-pocket/protocol";
import {
  ComputerUseEngine,
  MIN_CU_CALL_TIMEOUT_MS,
  extractAndroidMetaGeometry,
  normalizeCuCursor,
  parseOpenCuCompanionCursor,
  sanitizeCuActionLabel,
  synthesizeAndroidElementCursor,
} from "../src/computerUseEngine.ts";
import {
  startResidentComputerUseBridge,
  stopResidentComputerUseBridge,
} from "../src/computerUsePlugin.ts";
import {
  OPENCU_UPSTREAM,
  OPENCU_VERSION,
  discoverOpenCuRuntime,
  downloadWithResilience,
  installOpenCuRuntime,
  listAndroidDevices,
  parseAdbDevicesOutput,
  resolveManagedOpenCuDir,
  runComputerUseDoctor,
} from "../src/computerUseRuntime.ts";
import { renderHrpSkillBundle } from "../src/hrpSkill.ts";
import { PortalManager } from "../src/portal/index.ts";
import { OsCaptureDriver } from "../src/portal/osCapture.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(HERE, "../src/cli.ts");

// Valid 1x1 PNG (67 bytes) for hermetic screenshot tests
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=";

/**
 * Writes a self-contained mock stdio MCP server simulating OpenCU v0.9.2.
 * Zero real OS interactions! Records every received call in a log file for
 * zero-replay and concurrency assertions.
 */
function writeMockOpenCuMcpScript(dir: string): { scriptPath: string; logPath: string } {
  const scriptPath = join(dir, "mock-opencu-mcp.mjs");
  const logPath = join(dir, "mock-opencu-calls.jsonl");
  const src = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.MOCK_LOG_PATH;
const log = (entry) => {
  if (logPath) appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
};

const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const PNG = ${JSON.stringify(TINY_PNG_B64)};
let callCount = 0;

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const req = JSON.parse(t);
  if (req.id === undefined) return;

  if (req.method === "initialize") {
    log({ method: "initialize" });
    write({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, logging: {} },
        serverInfo: { name: "mock-opencu", version: "0.9.2" },
        instructions: "Mock OpenCU v0.9.2 instructions",
      },
    });
    return;
  }

  if (req.method === "tools/list") {
    log({ method: "tools/list" });
    write({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          { name: "get_app_state", description: "Read app state", inputSchema: { type: "object" } },
          { name: "click", description: "Click element", inputSchema: { type: "object" } },
          { name: "type_text", description: "Type text", inputSchema: { type: "object" } },
          { name: "agent_desktop", description: "Virtual desktop", inputSchema: { type: "object" } },
        ],
      },
    });
    return;
  }

  if (req.method === "tools/call") {
    const name = req.params?.name;
    const args = req.params?.arguments || {};
    callCount += 1;
    log({ method: "tools/call", name, args, callCount });

    if (name === "slow_hang") {
      // Intentionally hang longer than test timeout to verify timeout & zero auto-replay
      setTimeout(() => {
        write({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "too late" }] } });
      }, Number(args.delayMs || 5000));
      return;
    }

    if (name === "crash_mid_call") {
      process.exit(42);
      return;
    }

    if (name === "emit_oob_user_stopped") {
      write({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "armed" }] } });
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          method: "notifications/message",
          params: {
            level: "warning",
            data: { error: { code: "USER_STOPPED", message: "Triple volume down pressed" } },
          },
        });
      }, 30);
      return;
    }

    if (name === "trigger_stopped_reply") {
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "STOPPED_BY_PERSON: Human clicked Stop" }],
          _meta: { "opencu/error": "STOPPED_BY_PERSON" },
        },
      });
      return;
    }

    if (name === "agent_desktop") {
      if (args.action === "start") {
        write({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: "Agent desktop started on displayId: 42" }],
            _meta: { "opencu/display": { id: 42 } },
          },
        });
        return;
      }
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "Agent desktop " + args.action }] },
      });
      return;
    }

    if (name === "get_app_state") {
      const isAndroid = Boolean(args.androidMock);
      const content = [{ type: "text", text: "pid=" + process.pid + " call=" + callCount + " app=" + (args.app || "Notes") }];
      if (args.includeScreenshot) {
        content.push({ type: "image", data: PNG, mimeType: "image/png" });
      }
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content,
          _meta: isAndroid
            ? {
                "opencu/screen": { width: 1080, height: 2400 },
                "opencu/screenshot": { display: args.virtualDisplay ? 2 : 0, width: 1080, height: 2400 },
                "opencu/elements": [
                  { index: 1, bounds: [0, 0, 1080, 120] },
                  { index: 2, bounds: [108, 480, 324, 720] },
                ],
              }
            : {
                "opencu/window": { id: 7788, x: 100, y: 50, width: 1000, height: 800 },
              },
        },
      });
      return;
    }

    const delay = Number(args.holdMs || 0);
    const reply = () =>
      write({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: "ok:" + name + ":pid=" + process.pid + ":call=" + callCount }],
        },
      });
    if (delay > 0) setTimeout(reply, delay);
    else reply();
  }
});
`;
  writeFileSync(scriptPath, src, "utf8");
  return { scriptPath, logPath };
}

function readMockLogs(logPath: string): Array<{ pid: number; method: string; name?: string; args?: Record<string, unknown> }> {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { pid: number; method: string; name?: string; args?: Record<string, unknown> });
}

function runCli(args: string[], envOverrides?: Record<string, string>) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...envOverrides },
  });
}

// ---------------------------------------------------------------------------
// 1. Upstream Attribution & Dynamic `hrp skill`
// ---------------------------------------------------------------------------

describe("OpenCU upstream attribution & dynamic hrp skill index", () => {
  test("OPENCU_UPSTREAM carries exact Daily-AC/opencu MIT attribution metadata", () => {
    assert.deepEqual(OPENCU_UPSTREAM, {
      name: "Daily-AC/opencu",
      author: "OpenCU contributors (Daily-AC)",
      repoUrl: "https://github.com/Daily-AC/opencu",
      license: "MIT",
      version: "0.9.2",
    });
  });

  test("hrp skill bundle keeps SKILL.md <= 40 lines, adds plugin-computer-use.md, and updates plugin-browser.md", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-skill-"));
    const cfgPath = join(tmp, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ version: 1, plugins: { aiBrowser: true, computerUse: true } }), "utf8");

    try {
      const bundle = renderHrpSkillBundle({ configPath: cfgPath });
      assert.ok(bundle.lines <= 40, `SKILL.md must stay <= 40 lines (got ${bundle.lines})`);
      assert.match(bundle.skillMd, /reference\/plugin-browser\.md/);
      assert.match(bundle.skillMd, /reference\/plugin-computer-use\.md/);

      const cuRef = bundle.references["reference/plugin-computer-use.md"]!;
      assert.ok(cuRef, "reference/plugin-computer-use.md must be generated");
      assert.match(cuRef, /Daily-AC\/opencu/);
      assert.match(cuRef, /https:\/\/github\.com\/Daily-AC\/opencu/);
      assert.match(cuRef, /MIT/);
      assert.match(cuRef, /ai-browser/);
      assert.match(cuRef, /STOPPED_BY_PERSON/);

      const browserRef = bundle.references["reference/plugin-browser.md"]!;
      assert.match(browserRef, /atma plugin browser run/);
      assert.match(browserRef, /atma plugin browser eval/);
      assert.match(browserRef, /atma plugin browser cdp/);
      assert.match(browserRef, /atma plugin browser fetch/);
      assert.match(browserRef, /atma plugin browser screenshot/);
      assert.match(browserRef, /--save-as/);
      assert.match(browserRef, /waitForFunction\(fn, undefined, \{ timeout \}\)/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("CLI `hrp plugin computer-use --help` and `hrp cu --help` show Daily-AC/opencu attribution in --human, --ai, and --json", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-cli-help-"));
    writeFileSync(join(tmp, "config.json"), JSON.stringify({ version: 1, plugins: { computerUse: false } }), "utf8");

    try {
      for (const baseArgs of [
        ["plugin", "computer-use", "--help"],
        ["cu", "--help"],
      ]) {
        const humanRes = runCli([...baseArgs, "--human"], {
          HERDR_POCKET_HOME: tmp,
          NO_COLOR: "",
          FORCE_COLOR: "1",
        });
        assert.equal(humanRes.status, 0, humanRes.stderr);
        assert.match(humanRes.stdout, /Daily-AC\/opencu/);
        assert.match(humanRes.stdout, /https:\/\/github\.com\/Daily-AC\/opencu/);
        assert.match(humanRes.stdout, /MIT/);

        const aiRes = runCli([...baseArgs, "--ai"], { HERDR_POCKET_HOME: tmp });
        assert.equal(aiRes.status, 0, aiRes.stderr);
        assert.doesNotMatch(aiRes.stdout, /\x1b\[/);
        assert.match(aiRes.stdout, /Daily-AC\/opencu/);
        assert.match(aiRes.stdout, /https:\/\/github\.com\/Daily-AC\/opencu/);
        assert.match(aiRes.stdout, /MIT/);

        const jsonRes = runCli([...baseArgs, "--json"], { HERDR_POCKET_HOME: tmp });
        assert.equal(jsonRes.status, 0, jsonRes.stderr);
        const env = JSON.parse(jsonRes.stdout) as {
          ok: boolean;
          data: { upstream: typeof OPENCU_UPSTREAM; plugin: { id: string } };
        };
        assert.equal(env.ok, true);
        assert.equal(env.data.plugin.id, "computer-use");
        assert.deepEqual(env.data.upstream, OPENCU_UPSTREAM);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Runtime Discovery, Cross-Platform Doctor & Resilient Downloader Chaos
// ---------------------------------------------------------------------------

describe("computerUseRuntime discovery, cross-OS doctor, and multi-threaded downloader resilience", () => {
  test("discovery prioritizes Herdr Pocket managed install over system OpenCU", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-discover-"));
    try {
      const home = join(tmp, "home");
      const managed = resolveManagedOpenCuDir({ platform: "darwin", homeDir: home, env: {} });
      const sysRoot = join(home, ".local", "share", "opencu");

      // Create system install first
      mkdirSync(join(sysRoot, "src"), { recursive: true });
      mkdirSync(join(sysRoot, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(join(sysRoot, "package.json"), JSON.stringify({ version: "0.9.1" }), "utf8");
      writeFileSync(join(sysRoot, "src", "server.mjs"), "// sys", "utf8");
      writeFileSync(join(sysRoot, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine"), "bin", "utf8");
      writeFileSync(join(sysRoot, "LICENSE"), "MIT", "utf8");
      writeFileSync(join(sysRoot, "opencu.json"), JSON.stringify({ version: "0.9.1", root: sysRoot }), "utf8");

      const sysHit = discoverOpenCuRuntime({ platform: "darwin", homeDir: home, env: {} });
      assert.equal(sysHit.installed, true);
      assert.equal(sysHit.source, "system");
      assert.equal(sysHit.version, "0.9.1");

      // Now populate managed install -> MUST win priority
      mkdirSync(join(managed, "src"), { recursive: true });
      mkdirSync(join(managed, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(join(managed, ".engine-version"), "0.9.2\n", "utf8");
      writeFileSync(join(managed, "src", "server.mjs"), "// managed", "utf8");
      writeFileSync(join(managed, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine"), "bin", "utf8");
      writeFileSync(join(managed, "LICENSE"), "MIT", "utf8");

      const managedHit = discoverOpenCuRuntime({ platform: "darwin", homeDir: home, env: {} });
      assert.equal(managedHit.installed, true);
      assert.equal(managedHit.source, "managed");
      assert.equal(managedHit.version, "0.9.2");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("runComputerUseDoctor accurately diagnoses macOS x64 Android-only, Linux Wayland rejection, and Android API 34+ gate", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-doctor-"));
    try {
      // 1) Linux x64 Wayland -> rejected with linux_display error
      const waylandDoc = await runComputerUseDoctor({
        enabled: true,
        deps: {
          platform: "linux",
          arch: "x64",
          homeDir: tmp,
          env: { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "GNOME" },
          captureDeps: {
            platform: "linux",
            env: { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "GNOME" },
            pathExists: () => false,
            readDir: () => [],
          },
          execBin: async () => ({ code: 1, stdout: "", stderr: "no adb" }),
        },
      });
      assert.equal(waylandDoc.ok, false);
      assert.deepEqual(waylandDoc.upstream, OPENCU_UPSTREAM);
      assert.ok(waylandDoc.checks.some((c) => c.id === "linux_display" && c.status === "error"));

      // 2) macOS x64 (Intel) with Android API 34 & API 33 devices
      const mockAdbExec = async (_cmd: string, args: string[]) => {
        if (args[0] === "devices") {
          return {
            code: 0,
            stdout: [
              "List of devices attached",
              "PIXEL8\tdevice product:shiba model:Pixel_8 device:shiba",
              "OLD33\tdevice product:old model:Old_Phone device:old",
              "UNAUTH\tunauthorized",
            ].join("\n"),
            stderr: "",
          };
        }
        if (args.includes("PIXEL8")) return { code: 0, stdout: "35\n15\n", stderr: "" };
        if (args.includes("OLD33")) return { code: 0, stdout: "33\n13\n", stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      };

      const adbRes = await listAndroidDevices({
        platform: "darwin",
        arch: "x64",
        homeDir: tmp,
        env: {},
        execBin: mockAdbExec,
      });
      assert.equal(adbRes.devices.length, 3);
      assert.equal(adbRes.devices[0]!.supported, true);
      assert.equal(adbRes.devices[0]!.apiLevel, 35);
      assert.equal(adbRes.devices[1]!.supported, false);
      assert.equal(adbRes.devices[1]!.apiLevel, 33);
      assert.equal(adbRes.devices[2]!.online, false);

      const intelDoc = await runComputerUseDoctor({
        enabled: true,
        target: "android:PIXEL8",
        deps: {
          platform: "darwin",
          arch: "x64",
          homeDir: tmp,
          env: {},
          execBin: mockAdbExec,
        },
      });
      assert.equal(intelDoc.platform, "android");
      assert.ok(intelDoc.checks.some((c) => c.id === "android_adb" && c.status === "ok"));
      assert.ok(intelDoc.checks.some((c) => c.id === "upstream_attribution" && c.detail.includes("Daily-AC/opencu")));

      assert.equal(parseAdbDevicesOutput("List of devices attached\nSER1\tdevice model:Foo\n")[0]?.model, "Foo");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("downloadWithResilience handles concurrent chunks, 403 chunk downgrade, mirror blackhole failover, 429 retry, and SHA-256 tamper rejection", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-dl-chaos-"));
    const payload = randomBytes(320 * 1024); // 320 KiB
    const expectedSha256 = createHash("sha256").update(payload).digest("hex");

    let rangeRequests = 0;
    let saw403Downgrade = false;
    let injected429Once = false;

    // Mirror 1: blackhole / 503 broken mirror
    const badSrv = createServer((req, res) => {
      if (req.url === "/stall") {
        // Never respond -> triggers stall timeout & circuit breaker failover
        return;
      }
      res.writeHead(503);
      res.end("service unavailable");
    });

    // Mirror 2: healthy Range mirror that rejects ranges > 64 KiB with 403 (forcing chunk downgrade) and injects one 429
    const goodSrv = createServer((req, res) => {
      if (req.url === "/tampered") {
        const corrupted = Buffer.from(payload);
        corrupted[10] = corrupted[10]! ^ 0xff;
        res.writeHead(200, { "Content-Length": corrupted.byteLength });
        res.end(corrupted);
        return;
      }
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "Content-Length": payload.byteLength,
          "Accept-Ranges": "bytes",
        });
        res.end();
        return;
      }
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-(\d+)/.exec(range);
        if (m) {
          const s = Number(m[1]);
          const e = Number(m[2]);
          const len = e - s + 1;
          if (len > 64 * 1024) {
            saw403Downgrade = true;
            res.writeHead(403);
            res.end("range too large");
            return;
          }
          if (!injected429Once && s > 0) {
            injected429Once = true;
            res.writeHead(429);
            res.end("slow down");
            return;
          }
          rangeRequests += 1;
          const slice = payload.subarray(s, e + 1);
          res.writeHead(206, {
            "Content-Length": slice.byteLength,
            "Content-Range": `bytes ${s}-${e}/${payload.byteLength}`,
            "Accept-Ranges": "bytes",
          });
          res.end(slice);
          return;
        }
      }
      res.writeHead(200, { "Content-Length": payload.byteLength });
      res.end(payload);
    });

    await new Promise<void>((r) => badSrv.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => goodSrv.listen(0, "127.0.0.1", r));
    const badPort = (badSrv.address() as AddressInfo).port;
    const goodPort = (goodSrv.address() as AddressInfo).port;

    try {
      const outPath = join(tmp, "payload.bin");
      const res = await downloadWithResilience({
        mirrors: [`http://127.0.0.1:${badPort}/stall`, `http://127.0.0.1:${goodPort}/file`],
        destPath: outPath,
        expectedSha256,
        concurrency: 4,
        initialChunkBytes: 128 * 1024, // > 64 KiB -> forces 403 downgrade!
        minChunkBytes: 32 * 1024,
        stallTimeoutMs: 250,
        baseBackoffMs: 20,
      });

      assert.equal(res.usedRange, true);
      assert.ok(res.chunks >= 5, `expected multi-chunk assembly, got ${res.chunks}`);
      assert.equal(saw403Downgrade, true, "must downgrade chunk size on 403");
      assert.equal(injected429Once, true, "must recover from 429 retry");
      assert.ok(rangeRequests >= 5);
      assert.equal(res.sha256, expectedSha256);
      assert.deepEqual(readFileSync(outPath), payload);

      // Tampered payload MUST fail closed with SHA256_MISMATCH and leave no destination file
      const tamperPath = join(tmp, "tampered.bin");
      await assert.rejects(
        () =>
          downloadWithResilience({
            mirrors: [`http://127.0.0.1:${goodPort}/tampered`],
            destPath: tamperPath,
            expectedSha256,
            stallTimeoutMs: 1000,
          }),
        /SHA256_MISMATCH/,
      );
      assert.equal(existsSync(tamperPath), false);
    } finally {
      await new Promise<void>((r) => badSrv.close(() => r()));
      await new Promise<void>((r) => goodSrv.close(() => r()));
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("installOpenCuRuntime verifies integrity, preserves verbatim LICENSE, extracts Android JAR, and rejects archives missing LICENSE", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-install-"));
    try {
      // Build two real tar.gz fixtures: one valid (with LICENSE + Android jar), one missing LICENSE
      const pkgValid = join(tmp, "pkg-valid", "package");
      mkdirSync(join(pkgValid, "src"), { recursive: true });
      mkdirSync(join(pkgValid, "bin"), { recursive: true });
      mkdirSync(join(pkgValid, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      mkdirSync(join(pkgValid, ".build", "android"), { recursive: true });
      mkdirSync(join(pkgValid, "native-android"), { recursive: true });
      writeFileSync(join(pkgValid, "package.json"), JSON.stringify({ name: "@z10/opencu", version: OPENCU_VERSION }), "utf8");
      writeFileSync(join(pkgValid, "LICENSE"), "MIT License\n\nCopyright (c) 2026 OpenCU contributors\n", "utf8");
      writeFileSync(join(pkgValid, "src", "server.mjs"), "// server", "utf8");
      writeFileSync(join(pkgValid, "bin", "opencu"), "#!/bin/sh\n", "utf8");
      writeFileSync(join(pkgValid, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine"), "bin", "utf8");
      writeFileSync(join(pkgValid, ".build", "android", "opencu-android.jar"), "jar-bytes", "utf8");
      writeFileSync(join(pkgValid, "native-android", "launcher.mjs"), "// launcher", "utf8");

      const validTgz = join(tmp, "opencu-valid.tgz");
      const t1 = spawnSync("tar", ["-czf", validTgz, "-C", join(tmp, "pkg-valid"), "package"]);
      assert.equal(t1.status, 0);
      const validBuf = readFileSync(validTgz);
      const validSha512 = `sha512-${createHash("sha512").update(validBuf).digest("base64")}`;
      const validSha256 = createHash("sha256").update(validBuf).digest("hex");

      const pkgNoLic = join(tmp, "pkg-nolic", "package");
      mkdirSync(join(pkgNoLic, "src"), { recursive: true });
      writeFileSync(join(pkgNoLic, "package.json"), JSON.stringify({ name: "@z10/opencu", version: OPENCU_VERSION }), "utf8");
      writeFileSync(join(pkgNoLic, "src", "server.mjs"), "// server", "utf8");
      const noLicTgz = join(tmp, "opencu-nolic.tgz");
      assert.equal(spawnSync("tar", ["-czf", noLicTgz, "-C", join(tmp, "pkg-nolic"), "package"]).status, 0);
      const noLicBuf = readFileSync(noLicTgz);
      const noLicSha512 = `sha512-${createHash("sha512").update(noLicBuf).digest("base64")}`;

      const srv = createServer((req, res) => {
        if (req.url === "/tarball/valid.tgz") {
          res.writeHead(200, { "Content-Length": validBuf.byteLength, "Accept-Ranges": "bytes" });
          res.end(validBuf);
          return;
        }
        if (req.url === "/tarball/nolic.tgz") {
          res.writeHead(200, { "Content-Length": noLicBuf.byteLength, "Accept-Ranges": "bytes" });
          res.end(noLicBuf);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const port = (srv.address() as AddressInfo).port;

      try {
        const installDir = join(tmp, "managed-opencu");
        const res = await installOpenCuRuntime(
          { version: OPENCU_VERSION, includeAndroid: true },
          {
            platform: "darwin",
            arch: "arm64",
            installDir,
            skipCodesignVerify: true,
            npmMirrors: [`http://127.0.0.1:${port}`],
            fetchJsonFn: async () => ({
              version: OPENCU_VERSION,
              dist: {
                tarball: `http://127.0.0.1:${port}/tarball/valid.tgz`,
                integrity: validSha512,
              },
            }),
          },
        );
        assert.equal(res.ok, true);
        assert.equal(res.sha256, validSha256);
        assert.equal(res.androidReady, true);
        assert.deepEqual(res.upstream, OPENCU_UPSTREAM);
        assert.match(readFileSync(join(installDir, "LICENSE"), "utf8"), /Copyright \(c\) 2026 OpenCU contributors/);
        assert.ok(existsSync(join(installDir, ".build", "android", "opencu-android.jar")));
        assert.ok(existsSync(join(installDir, "native-android", "launcher.mjs")));

        // Archive missing LICENSE must fail closed
        const badInstallDir = join(tmp, "managed-nolic");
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
                  dist: {
                    tarball: `http://127.0.0.1:${port}/tarball/nolic.tgz`,
                    integrity: noLicSha512,
                  },
                }),
              },
            ),
          /LICENSE/,
        );
        assert.equal(existsSync(badInstallDir), false);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Stateful MCP Session Pool, 135s Floor / Zero-Replay & Human Kill-Switch
// ---------------------------------------------------------------------------

describe("ComputerUseEngine stateful session pool, zero-replay, hard human stop, takeover/resume & locks", () => {
  test("reuses one persistent MCP process across calls, enforces 135s floor, and NEVER auto-replays on timeout or crash", async () => {
    assert.ok(MIN_CU_CALL_TIMEOUT_MS >= 135_000, "production per-call deadline must be >= 135s");

    const tmp = mkdtempSync(join(tmpdir(), "cu-engine-"));
    const { scriptPath, logPath } = writeMockOpenCuMcpScript(tmp);
    let spawnCount = 0;

    const engine = new ComputerUseEngine({
      allowShortTimeoutForTest: true,
      defaultCallTimeoutMs: 250,
      enableMacEventSock: false,
      spawnOpenCu: () => {
        spawnCount += 1;
        return spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        });
      },
    });

    try {
      const r1 = await engine.act({ tool: "get_app_state", args: { app: "Notes" }, agentKey: "dev1/hc:t1" });
      assert.equal(r1.ok, true);
      const r2 = await engine.act({ tool: "click", args: { app: "Notes", x: 250, y: 200 }, agentKey: "dev1/hc:t1" });
      assert.equal(r2.ok, true);
      assert.equal(r1.sessionId, r2.sessionId, "same <agentKey>|<target> must reuse same session");
      assert.equal(spawnCount, 1, "NEVER spawn per CLI call");

      // Timeout: MUST fail with TIMEOUT and ZERO auto-replay!
      const slow = await engine.act({
        tool: "slow_hang",
        args: { delayMs: 2000 },
        sessionId: r1.sessionId,
        timeoutMs: 120,
      });
      assert.equal(slow.ok, false);
      assert.equal(slow.errorCode, "TIMEOUT");
      const slowLogs = readMockLogs(logPath).filter((l) => l.name === "slow_hang");
      assert.equal(slowLogs.length, 1, "ZERO auto-replay on timeout");

      // Crash mid-call: MUST fail with PROCESS_EXITED and ZERO auto-replay!
      const crash = await engine.act({
        tool: "crash_mid_call",
        args: {},
        agentKey: "dev1/hc:t2",
      });
      assert.equal(crash.ok, false);
      assert.equal(crash.errorCode, "PROCESS_EXITED");
      const crashLogs = readMockLogs(logPath).filter((l) => l.name === "crash_mid_call");
      assert.equal(crashLogs.length, 1, "ZERO auto-replay on EOF/crash");
    } finally {
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("out-of-band USER_STOPPED notification & STOPPED_BY_PERSON permanently latch session and refuse reconnect/resume/close by agent", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-stop-latch-"));
    const { scriptPath, logPath } = writeMockOpenCuMcpScript(tmp);
    let spawnCount = 0;

    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      spawnOpenCu: () => {
        spawnCount += 1;
        return spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        });
      },
    });

    try {
      const armed = await engine.act({
        tool: "emit_oob_user_stopped",
        args: {},
        agentKey: "dev1/hc:oob",
      });
      assert.equal(armed.ok, true);
      assert.equal(spawnCount, 1);

      // Wait for out-of-band `notifications/message` USER_STOPPED while idle
      await new Promise((r) => setTimeout(r, 120));

      const sess = engine.getSession(armed.sessionId);
      assert.equal(sess?.ownership, "stoppedByPerson");
      assert.equal(sess?.stopCode, "USER_STOPPED");

      // Further agent calls MUST be rejected without respawning child!
      const blocked = await engine.act({
        tool: "click",
        args: { app: "Notes", x: 100, y: 100 },
        agentKey: "dev1/hc:oob",
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.errorCode, "USER_STOPPED");
      assert.equal(blocked.ownership, "stoppedByPerson");
      assert.equal(spawnCount, 1, "NEVER auto-reconnect after USER_STOPPED");

      // Agent cannot bypass latch via close_session or resume
      const closeAttempt = await engine.act({
        tool: "close_session",
        sessionId: armed.sessionId,
        actor: "agent",
      });
      assert.equal(closeAttempt.ok, false);
      assert.equal(closeAttempt.errorCode, "USER_STOPPED");

      await assert.rejects(
        () => engine.resume({ sessionId: armed.sessionId, actor: "user" }),
        /STOPPED_BY_PERSON/,
      );

      // Tool reply STOPPED_BY_PERSON also permanently latches
      const repStop = await engine.act({
        tool: "trigger_stopped_reply",
        args: {},
        agentKey: "dev1/hc:replystop",
      });
      assert.equal(repStop.ok, false);
      assert.equal(repStop.errorCode, "STOPPED_BY_PERSON");
      assert.equal(repStop.ownership, "stoppedByPerson");
      const spawnsBefore = spawnCount;
      const afterRep = await engine.act({
        tool: "get_app_state",
        args: { app: "Notes" },
        agentKey: "dev1/hc:replystop",
      });
      assert.equal(afterRep.ok, false);
      assert.equal(afterRep.errorCode, "STOPPED_BY_PERSON");
      assert.equal(spawnCount, spawnsBefore);
    } finally {
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("takeover blocks agent with USER_TAKEN_OVER without closing session; resume enforces needsObservation until fresh get_app_state", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-takeover-"));
    const { scriptPath, logPath } = writeMockOpenCuMcpScript(tmp);
    let spawnCount = 0;

    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      spawnOpenCu: () => {
        spawnCount += 1;
        return spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        });
      },
    });

    try {
      const init = await engine.act({ tool: "get_app_state", args: { app: "Notes" }, agentKey: "dev1/hc:t3" });
      assert.equal(init.ok, true);
      assert.equal(spawnCount, 1);

      // Human takeover
      const tk = await engine.takeover({ sessionId: init.sessionId, actor: "user" });
      assert.equal(tk.ok, true);
      assert.equal(tk.ownership, "user");

      const callsBefore = readMockLogs(logPath).length;
      const blocked = await engine.act({
        tool: "click",
        args: { app: "Notes", x: 100, y: 100 },
        sessionId: init.sessionId,
        actor: "agent",
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.errorCode, "USER_TAKEN_OVER");
      assert.equal(readMockLogs(logPath).length, callsBefore, "zero calls forwarded to MCP while taken over");

      // Human resume -> sets needsObservation = true
      const res = await engine.resume({ sessionId: init.sessionId, actor: "user" });
      assert.equal(res.ok, true);
      assert.equal(res.ownership, "agentWorking");

      const staleClick = await engine.act({
        tool: "click",
        args: { app: "Notes", element_index: 1 },
        sessionId: init.sessionId,
        actor: "agent",
      });
      assert.equal(staleClick.ok, false);
      assert.equal(staleClick.errorCode, "OBSERVATION_REQUIRED");
      assert.equal(readMockLogs(logPath).length, callsBefore, "stale click blocked before MCP");

      // Fresh get_app_state unlocks mutations on the SAME live child (no respawn!)
      const fresh = await engine.act({
        tool: "get_app_state",
        args: { app: "Notes" },
        sessionId: init.sessionId,
        actor: "agent",
      });
      assert.equal(fresh.ok, true);
      assert.equal(spawnCount, 1, "takeover+resume kept child session alive");

      const okClick = await engine.act({
        tool: "click",
        args: { app: "Notes", element_index: 1 },
        sessionId: init.sessionId,
        actor: "agent",
      });
      assert.equal(okClick.ok, true);

      // Human stop cancels in-flight call immediately & latches stoppedByPerson
      const inflight = engine.act({
        tool: "slow_hang",
        args: { delayMs: 5000 },
        sessionId: init.sessionId,
        actor: "agent",
      });
      await new Promise((r) => setTimeout(r, 40));
      const stopped = await engine.stop({ sessionId: init.sessionId, reason: "测试急停", actor: "user" });
      assert.equal(stopped.ok, true);
      assert.deepEqual(stopped.stoppedSessions, [init.sessionId]);
      const inflightRes = await inflight;
      assert.equal(inflightRes.ok, false);
      assert.equal(inflightRes.errorCode, "STOPPED_BY_PERSON");
    } finally {
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("single-owner lock blocks concurrent mutation on same app and duplicate agent_desktop", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-lock-"));
    const { scriptPath, logPath } = writeMockOpenCuMcpScript(tmp);

    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      spawnOpenCu: () =>
        spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        }),
    });

    try {
      // Hold app lock in Session A
      const pA = engine.act({
        tool: "click",
        args: { app: "Notes", x: 10, y: 10, holdMs: 200 },
        agentKey: "dev1/hc:a",
      });
      await new Promise((r) => setTimeout(r, 30));

      const pB = await engine.act({
        tool: "click",
        args: { app: "Notes", x: 20, y: 20 },
        agentKey: "dev1/hc:b",
      });
      assert.equal(pB.ok, false);
      assert.equal(pB.errorCode, "CONCURRENT_SESSION_CONFLICT");

      const rA = await pA;
      assert.equal(rA.ok, true);

      // Desktop exclusivity
      const dA = await engine.act({ tool: "agent_desktop", args: { action: "start" }, agentKey: "dev1/hc:a" });
      assert.equal(dA.ok, true);
      assert.equal(dA.mode, "agent-desktop");

      const dB = await engine.act({ tool: "agent_desktop", args: { action: "start" }, agentKey: "dev1/hc:b" });
      assert.equal(dB.ok, false);
      assert.equal(dB.errorCode, "CONCURRENT_SESSION_CONFLICT");
    } finally {
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Cursor Normalization, Password Redaction, Android Meta & ADB Takeover
// ---------------------------------------------------------------------------

describe("Cursor telemetry normalization, password redaction, and Android _meta/ADB synthesis", () => {
  test("normalizes macOS CompanionEventPayload & MCP coords to 0..1000 and NEVER leaks typed passwords", async () => {
    // Pure math verification
    const c = normalizeCuCursor({
      x: 600,
      y: 400,
      originX: 200,
      originY: 100,
      refWidth: 800,
      refHeight: 600,
      op: "click",
    });
    assert.deepEqual(
      { x: c?.x, y: c?.y, viewportW: c?.viewportW, viewportH: c?.viewportH, label: c?.label },
      { x: 500, y: 500, viewportW: 1000, viewportH: 1000, label: "点击控件" },
    );

    const macEv = parseOpenCuCompanionCursor({
      event: "action_start",
      window: { id: 123, x: 100, y: 200, width: 1000, height: 500 },
      action: { kind: "drag", from: { x: 200, y: 300 }, to: { x: 800, y: 450 } },
    });
    assert.equal(macEv?.x, 700);
    assert.equal(macEv?.y, 500);
    assert.equal(macEv?.fromX, 100);
    assert.equal(macEv?.fromY, 200);
    assert.equal(macEv?.viewportW, 1000);
    assert.equal(macEv?.viewportH, 1000);

    // Password redaction invariant
    const secret = "SuperSecretP@ssw0rd_9988!";
    assert.doesNotMatch(sanitizeCuActionLabel("type_text", { text: secret }), /SuperSecret/);
    assert.doesNotMatch(sanitizeCuActionLabel("paste", { text: secret }), /SuperSecret/);
    assert.doesNotMatch(sanitizeCuActionLabel("set_value", { value: secret }), /SuperSecret/);

    const tmp = mkdtempSync(join(tmpdir(), "cu-redact-"));
    const { scriptPath, logPath } = writeMockOpenCuMcpScript(tmp);
    const snapshots: Array<{ statusText?: string; cursor?: { label?: string } }> = [];
    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      spawnOpenCu: () =>
        spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        }),
    });
    engine.setHooks({
      onSessionChanged: (snap) => snapshots.push({ statusText: snap.statusText, cursor: snap.cursor }),
    });

    try {
      await engine.act({
        tool: "click",
        args: { app: "Notes", x: 400, y: 200 },
        agentKey: "dev1/hc:sec",
      });
      await engine.act({
        tool: "type_text",
        args: { app: "Notes", text: secret },
        agentKey: "dev1/hc:sec",
      });
      const serialized = JSON.stringify(snapshots);
      assert.doesNotMatch(serialized, /SuperSecret/, "typed secret MUST NEVER appear in cursor labels or statusText");
    } finally {
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("synthesizes Android element-bound 0..1000 cursor from _meta['opencu/elements'] & routes ADB takeover input", async () => {
    const geo = extractAndroidMetaGeometry({
      "opencu/screen": { width: 1080, height: 2400 },
      "opencu/screenshot": { display: 2, width: 1080, height: 2400 },
      "opencu/elements": [{ index: 2, bounds: [108, 480, 324, 720] }],
    });
    assert.equal(geo.displayId, "2");
    const elemCursor = synthesizeAndroidElementCursor({
      elementIndex: 2,
      elements: geo.elements,
      screen: geo.screen,
      tool: "click",
    });
    // center = (216, 600) on 1080x2400 -> (200, 250) in 0..1000
    assert.equal(elemCursor?.x, 200);
    assert.equal(elemCursor?.y, 250);
    assert.deepEqual(elemCursor?.box, { x: 100, y: 200, width: 200, height: 100 });

    const tmp = mkdtempSync(join(tmpdir(), "cu-android-"));
    const { scriptPath, logPath } = writeMockOpenCuMcpScript(tmp);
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
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    try {
      const obs = await engine.act({
        tool: "get_app_state",
        args: { app: "Settings", androidMock: true, virtualDisplay: true, includeScreenshot: true },
        target: "android:PIXEL8",
        agentKey: "dev1/hc:and1",
      });
      assert.equal(obs.ok, true);
      assert.equal(obs.platform, "android");
      assert.ok(obs.screenshotBase64, "screenshot extracted");

      const clk = await engine.act({
        tool: "click",
        args: { app: "Settings", element_index: 2 },
        sessionId: obs.sessionId,
      });
      assert.equal(clk.ok, true);
      assert.equal(clk.cursor?.x, 200);
      assert.equal(clk.cursor?.y, 250);
      assert.equal(clk.cursor?.viewportW, 1000);
      assert.equal(clk.cursor?.viewportH, 1000);

      // Virtual display capture returns OpenCU screenshot directly without calling screencap
      const vFrame = await engine.captureAndroidFrame(obs.sessionId);
      assert.ok(vFrame && vFrame.data === TINY_PNG_B64);

      // Remote takeover input rejected before takeover, succeeds with `-d 2` after takeover
      await assert.rejects(
        () => engine.dispatchPortalInput(obs.sessionId, { type: "pointer", action: "click", nx: 0.5, ny: 0.5 }),
        /接管/,
      );
      await engine.takeover({ sessionId: obs.sessionId, actor: "user" });
      await engine.dispatchPortalInput(obs.sessionId, { type: "pointer", action: "click", nx: 0.5, ny: 0.25 });
      await engine.dispatchPortalInput(obs.sessionId, { type: "key", key: "Enter" });

      assert.ok(
        adbCalls.some((a) => a.join(" ").includes("-s PIXEL8 shell input -d 2 tap 540 600")),
        `expected ADB virtual display tap, got ${JSON.stringify(adbCalls)}`,
      );
      assert.ok(
        adbCalls.some((a) => a.join(" ").includes("-s PIXEL8 shell input -d 2 keyevent 66")),
        `expected ADB virtual display keyevent, got ${JSON.stringify(adbCalls)}`,
      );
    } finally {
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Loopback Bridge Security (`hostd-cu.json`) & Portal Integration
// ---------------------------------------------------------------------------

describe("Loopback bridge actor enforcement, Portal binding, osCapture display:<id> & CLI", () => {
  test("hostd-cu.json bridge enforces 0600 + Bearer token, forces actor='agent', and blocks human-only actions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-bridge-"));
    const { scriptPath, logPath } = writeMockOpenCuMcpScript(tmp);
    const bridgePath = join(tmp, "hostd-cu.json");

    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      spawnOpenCu: () =>
        spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        }),
    });

    try {
      const bridge = await startResidentComputerUseBridge(engine, {
        bridgePath,
        enabledOverride: true,
      });

      if (process.platform !== "win32") {
        assert.equal(statSync(bridgePath).mode & 0o777, 0o600, "hostd-cu.json must be mode 0600");
      }

      // Unauthorized rejected
      const unauth = await fetch(`http://127.0.0.1:${bridge.port}/v1/cu/status`);
      assert.equal(unauth.status, 401);

      // Status includes upstream attribution
      const stRes = await fetch(`http://127.0.0.1:${bridge.port}/v1/cu/status`, {
        headers: { Authorization: `Bearer ${bridge.token}` },
      });
      assert.equal(stRes.status, 200);
      const stJson = (await stRes.json()) as { enabled: boolean; upstream: typeof OPENCU_UPSTREAM };
      assert.equal(stJson.enabled, true);
      assert.deepEqual(stJson.upstream, OPENCU_UPSTREAM);

      // Start session and trigger human takeover on engine
      const act1 = await fetch(`http://127.0.0.1:${bridge.port}/v1/cu/act`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "get_app_state", args: { app: "Notes" }, agentKey: "dev1/hc:br" }),
      });
      assert.equal(act1.status, 200);
      const act1Json = (await act1.json()) as { ok: boolean; sessionId: string };
      assert.equal(act1Json.ok, true);

      await engine.takeover({ sessionId: act1Json.sessionId, actor: "user" });

      // Spoof attempt: caller tries to pass actor="user" over the agent loopback bridge -> MUST BE FORCED TO actor="agent"!
      const spoof = await fetch(`http://127.0.0.1:${bridge.port}/v1/cu/act`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: "click",
          args: { app: "Notes", x: 10, y: 10 },
          sessionId: act1Json.sessionId,
          actor: "user",
        }),
      });
      assert.equal(spoof.status, 200);
      const spoofJson = (await spoof.json()) as { ok: boolean; errorCode?: string };
      assert.equal(spoofJson.ok, false);
      assert.equal(spoofJson.errorCode, "USER_TAKEN_OVER");

      // Human-only tools and endpoints rejected with 403
      for (const tool of ["takeover", "resume", "stop", "install"]) {
        const r = await fetch(`http://127.0.0.1:${bridge.port}/v1/cu/act`, {
          method: "POST",
          headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ tool, sessionId: act1Json.sessionId }),
        });
        assert.equal(r.status, 403, `bridge must block human-only tool ${tool}`);
      }
      for (const ep of ["/v1/cu/takeover", "/v1/cu/resume", "/v1/cu/stop", "/v1/cu/install"]) {
        const r = await fetch(`http://127.0.0.1:${bridge.port}${ep}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: act1Json.sessionId }),
        });
        assert.equal(r.status, 403, `bridge must block human-only endpoint ${ep}`);
      }
    } finally {
      await stopResidentComputerUseBridge();
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("PortalManager.bindComputerUseEngine publishes ptl-cu-<id>, canonicalizes agentKey, pushes frames, and gates input on takeover", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-portal-"));
    const { scriptPath, logPath } = writeMockOpenCuMcpScript(tmp);
    const events: PortalStreamEvent[] = [];

    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      spawnOpenCu: () =>
        spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        }),
    });

    const portal = new PortalManager({
      hostId: () => "host-mac-1",
      getAgents: () => [
        {
          key: "host-mac-1/hc:t42",
          deviceId: "host-mac-1",
          source: "hc",
          localId: "t42",
          harness: "claude-code",
          status: "working",
          isShell: false,
          updatedAt: Date.now(),
        },
      ],
      getTerminals: () => new Map([["t42", { address: "t42", cwd: tmp }]]),
      getFilesOptions: () => ({}),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => true,
      onPortalEvent: (ev) => events.push(ev),
      stateDir: tmp,
      captureDeps: {
        platform: "linux",
        env: {},
        pathExists: () => false,
        readDir: () => [],
      },
    });
    portal.bindComputerUseEngine(engine);

    try {
      const actRes = await engine.act({
        tool: "get_app_state",
        args: { app: "Notes", includeScreenshot: true },
        agentKey: "t42", // bare localId -> must canonicalize to host-mac-1/hc:t42!
      });
      assert.equal(actRes.ok, true);

      const portalId = `ptl-cu-${actRes.sessionId}`;
      const listed = portal.listPortals();
      const item = listed.find((i) => i.id === portalId);
      assert.ok(item, "ptl-cu-<sessionId> must be published");
      assert.equal(item.kind, "window");
      assert.equal(item.agentKey, "host-mac-1/hc:t42");
      assert.equal(item.computerUse?.sessionId, actRes.sessionId);
      assert.equal(item.computerUse?.upstreamVersion, OPENCU_UPSTREAM.version);
      assert.equal(item.computerUse?.upstreamRepoUrl, OPENCU_UPSTREAM.repoUrl);

      // Action screenshot pushed as portal_frame AND serves as captureFrame fallback!
      assert.ok(events.some((e) => e.kind === "portal_frame" && e.portalId === portalId));
      const cap = await portal.captureFrame(portalId);
      assert.ok(cap.frame && cap.frame.data === TINY_PNG_B64, "action screenshot fallback served cleanly");

      // Remote input blocked while agentWorking
      await assert.rejects(
        () => portal.sendInput(portalId, { type: "pointer", action: "click", nx: 0.5, ny: 0.5 }),
        /人工接管/,
      );
    } finally {
      portal.stop();
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("osCapture routes display:<cgDisplayID> to macOS helper and never falls back to main-screen screencapture", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-oscap-"));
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
        if (args[0] === "capture" && args[1] === "display:77") {
          return {
            code: 0,
            stdout: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
            stderr: "dims:1280x800\nseq:1\n",
          };
        }
        return { code: 1, stdout: Buffer.alloc(0), stderr: "capture_empty\n" };
      },
    });

    try {
      const okCap = await driver.captureWindow("display:77");
      assert.ok(okCap, "display:77 should succeed via macOS helper");
      assert.ok(calls.some((c) => c.args[0] === "capture" && c.args[1] === "display:77"));

      // Missing display ID returns null without invoking `/usr/sbin/screencapture` on main screen
      const missCap = await driver.captureWindow("display:999");
      assert.equal(missCap, null);
      assert.equal(
        calls.some((c) => c.cmd.includes("screencapture")),
        false,
        "display:<id> miss must never leak main-screen screencapture",
      );
    } finally {
      driver.dispose();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("hrp cu mcp speaks valid stdio MCP initialize + ping JSON-RPC 2.0", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-mcp-cli-"));
    writeFileSync(join(tmp, "config.json"), JSON.stringify({ version: 1, plugins: { computerUse: false } }), "utf8");

    try {
      const proc = spawn(process.execPath, [CLI_PATH, "cu", "mcp"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, HERDR_POCKET_HOME: tmp },
      });

      const lines: Array<Record<string, unknown>> = [];
      let stdoutBuf = "";
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk: string) => {
        stdoutBuf += chunk;
        let idx = stdoutBuf.indexOf("\n");
        while (idx >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line) lines.push(JSON.parse(line) as Record<string, unknown>);
          idx = stdoutBuf.indexOf("\n");
        }
      });

      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
      proc.stdin.end();

      const code = await new Promise<number | null>((resolve) => proc.on("close", resolve));
      assert.equal(code, 0);
      assert.equal(lines.length, 2);
      const initReply = lines[0] as { id: number; result: { serverInfo: { name: string }; instructions: string } };
      assert.equal(initReply.id, 1);
      assert.equal(initReply.result.serverInfo.name, "herdr-pocket-computer-use");
      assert.match(initReply.result.instructions, /Daily-AC\/opencu/);
      assert.equal((lines[1] as { id: number }).id, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("browser CLI quick ego-parity: screenshot without path writes temp PNG, fetch & net body forward --save-as and --max-bytes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-browser-cli-parity-"));
    writeFileSync(join(tmp, "config.json"), JSON.stringify({ version: 1, plugins: { aiBrowser: true } }), "utf8");

    const received: Array<{ path: string; body: Record<string, unknown> }> = [];
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      received.push({ path: req.url || "", body });

      if (req.url === "/v1/browser/act" && body.op === "screenshot") {
        // Simulate either hostd writing params.path or older bridge returning screenshotBase64
        const p = typeof body.path === "string" ? body.path : undefined;
        if (p) writeFileSync(p, Buffer.from(TINY_PNG_B64, "base64"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            spaceId: "sp1",
            page: "p1",
            ownership: "agentWorking",
            ...(p ? { screenshotPath: p } : { screenshotBase64: TINY_PNG_B64 }),
          }),
        );
        return;
      }
      if (req.url === "/v1/browser/act" && body.op === "fetch") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            spaceId: "sp1",
            page: "p1",
            ownership: "agentWorking",
            response: { ok: true, status: 200, statusText: "OK", url: body.url, headers: {}, body: "ok", savedPath: body.saveAs },
          }),
        );
        return;
      }
      if (req.url === "/v1/browser/net") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            spaceId: "sp1",
            page: "p1",
            body: { requestId: body.requestId, url: "https://example.com", base64Encoded: false, body: "hello", savedPath: body.saveAs },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    const token = "test-browser-bridge-token";
    writeFileSync(join(tmp, "hostd-browser.json"), JSON.stringify({ port, token, kind: "hostd" }), "utf8");

    const spawnCliAsync = (args: string[]) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH, ...args], {
          env: { ...process.env, HERDR_POCKET_HOME: tmp },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += String(d)));
        child.stderr.on("data", (d) => (stderr += String(d)));
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });

    try {
      // 1) screenshot without <path> writes temp PNG and prints path
      const shotRes = await spawnCliAsync(["plugin", "browser", "screenshot"]);
      assert.equal(shotRes.status, 0, shotRes.stderr);
      const m = /saved screenshot:\s*(.+\.png)/i.exec(shotRes.stdout);
      assert.ok(m?.[1], `expected temp PNG path in stdout, got: ${shotRes.stdout}`);
      assert.ok(existsSync(m[1]), "temp screenshot PNG must exist on disk");
      rmSync(m[1], { force: true });

      // 2) fetch forwards --save-as and --max-bytes
      const saveFetch = join(tmp, "fetched.json");
      const fetchRes = await spawnCliAsync([
        "plugin",
        "browser",
        "fetch",
        "https://example.com/api",
        "--save-as",
        saveFetch,
        "--max-bytes",
        "1048576",
      ]);
      assert.equal(fetchRes.status, 0, fetchRes.stderr);
      const fetchCall = received.find((r) => r.path === "/v1/browser/act" && r.body.op === "fetch");
      assert.equal(fetchCall?.body.saveAs, saveFetch);
      assert.equal(fetchCall?.body.maxBytes, 1048576);

      // 3) net body forwards --save-as and --max-bytes
      const saveBody = join(tmp, "net-body.bin");
      const netRes = await spawnCliAsync([
        "plugin",
        "browser",
        "net",
        "body",
        "req-42",
        "--save-as",
        saveBody,
        "--max-bytes",
        "524288",
      ]);
      assert.equal(netRes.status, 0, netRes.stderr);
      const netCall = received.find((r) => r.path === "/v1/browser/net");
      assert.equal(netCall?.body.saveAs, saveBody);
      assert.equal(netCall?.body.maxBytes, 524288);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("hrp plugin list / capabilities / cu status / cu doctor / cu mcp end-to-end via live hostd-cu.json bridge", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-e2e-cli-"));
    const { scriptPath, logPath } = writeMockOpenCuMcpScript(tmp);
    const bridgePath = join(tmp, "hostd-cu.json");
    writeFileSync(join(tmp, "config.json"), JSON.stringify({ version: 1, plugins: { computerUse: true } }), "utf8");

    const engine = new ComputerUseEngine({
      enableMacEventSock: false,
      spawnOpenCu: () =>
        spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MOCK_LOG_PATH: logPath },
        }),
    });

    try {
      await startResidentComputerUseBridge(engine, {
        bridgePath,
        configPath: join(tmp, "config.json"),
      });

      const runAsync = (args: string[]) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(process.execPath, [CLI_PATH, ...args], {
            env: { ...process.env, HERDR_POCKET_HOME: tmp },
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d) => (stdout += String(d)));
          child.stderr.on("data", (d) => (stderr += String(d)));
          child.on("error", reject);
          child.on("close", (status) => resolve({ status, stdout, stderr }));
        });

      const plist = await runAsync(["plugin", "list", "--json"]);
      assert.equal(plist.status, 0, plist.stderr);
      const plistEnv = JSON.parse(plist.stdout) as { ok: boolean; data: { plugins: Array<{ id: string; upstream?: typeof OPENCU_UPSTREAM }> } };
      assert.equal(plistEnv.ok, true);
      const cuPlugin = plistEnv.data.plugins.find((p) => p.id === "computer-use");
      assert.ok(cuPlugin, "computer-use must be listed in hrp plugin list");
      assert.deepEqual(cuPlugin.upstream, OPENCU_UPSTREAM);

      const caps = await runAsync(["capabilities", "--json"]);
      assert.equal(caps.status, 0, caps.stderr);
      const capsEnv = JSON.parse(caps.stdout) as { ok: boolean; data: { plugins: Array<{ id: string; upstream?: typeof OPENCU_UPSTREAM }> } };
      assert.ok(capsEnv.data.plugins.some((p) => p.id === "computer-use" && p.upstream?.name === "Daily-AC/opencu"));

      // Live stdio MCP proxy through hostd-cu.json bridge: initialize -> tools/list -> tools/call
      const mcpProc = spawn(process.execPath, [CLI_PATH, "cu", "mcp", "--agent", "dev1/hc:mcp1"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, HERDR_POCKET_HOME: tmp },
      });
      const mcpReplies: Array<Record<string, unknown>> = [];
      let buf = "";
      mcpProc.stdout.setEncoding("utf8");
      mcpProc.stdout.on("data", (c: string) => {
        buf += c;
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) mcpReplies.push(JSON.parse(line) as Record<string, unknown>);
          nl = buf.indexOf("\n");
        }
      });

      mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
      mcpProc.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_app_state", arguments: { app: "Notes" } },
        }) + "\n",
      );
      mcpProc.stdin.end();

      const exitCode = await new Promise<number | null>((resolve) => mcpProc.on("close", resolve));
      assert.equal(exitCode, 0);
      assert.equal(mcpReplies.length, 3);
      const toolsReply = mcpReplies[1] as { id: number; result: { tools: Array<{ name: string }> } };
      assert.ok(toolsReply.result.tools.some((t) => t.name === "get_app_state"));
      const callReply = mcpReplies[2] as { id: number; result: { content: Array<{ text?: string }>; isError?: boolean } };
      assert.equal(callReply.result.isError, undefined);
      assert.match(callReply.result.content[0]?.text || "", /app=Notes/);
    } finally {
      await stopResidentComputerUseBridge();
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("chaos stress: 1 MiB multi-chunk download across 2 flaky mirrors with transient 503/429 faults assembles with zero holes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-dl-storm-"));
    const payload = randomBytes(1024 * 1024); // 1 MiB
    const sha256 = createHash("sha256").update(payload).digest("hex");
    let reqCounter = 0;

    const makeFlakyMirror = (faultModulo: number) =>
      createServer((req, res) => {
        if (req.method === "HEAD") {
          res.writeHead(200, { "Content-Length": payload.byteLength, "Accept-Ranges": "bytes" });
          res.end();
          return;
        }
        reqCounter += 1;
        if (reqCounter % faultModulo === 0) {
          res.writeHead(reqCounter % 2 === 0 ? 503 : 429);
          res.end("flaky fault");
          return;
        }
        const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || "");
        if (!m) {
          res.writeHead(200, { "Content-Length": payload.byteLength });
          res.end(payload);
          return;
        }
        const s = Number(m[1]);
        const e = Number(m[2]);
        const slice = payload.subarray(s, e + 1);
        res.writeHead(206, {
          "Content-Length": slice.byteLength,
          "Content-Range": `bytes ${s}-${e}/${payload.byteLength}`,
          "Accept-Ranges": "bytes",
        });
        res.end(slice);
      });

    const m1 = makeFlakyMirror(4);
    const m2 = makeFlakyMirror(5);
    await new Promise<void>((r) => m1.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => m2.listen(0, "127.0.0.1", r));

    try {
      const dest = join(tmp, "storm-1mib.bin");
      const res = await downloadWithResilience({
        mirrors: [
          `http://127.0.0.1:${(m1.address() as AddressInfo).port}/pkg`,
          `http://127.0.0.1:${(m2.address() as AddressInfo).port}/pkg`,
        ],
        destPath: dest,
        expectedSha256: sha256,
        concurrency: 6,
        initialChunkBytes: 64 * 1024, // 16 chunks
        minChunkBytes: 32 * 1024,
        baseBackoffMs: 10,
        maxRetriesPerChunk: 6,
      });
      assert.equal(res.usedRange, true);
      assert.equal(res.chunks, 16);
      assert.equal(res.size, payload.byteLength);
      assert.equal(res.sha256, sha256);
      assert.deepEqual(readFileSync(dest), payload);
    } finally {
      await new Promise<void>((r) => m1.close(() => r()));
      await new Promise<void>((r) => m2.close(() => r()));
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
