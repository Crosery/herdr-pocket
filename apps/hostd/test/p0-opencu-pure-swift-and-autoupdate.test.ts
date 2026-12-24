/**
 * Permanent P0 regression & security test suite for v0.3.46-beta.16 Track 1:
 *   - Pure-Swift native macOS arm64 OpenCU (`v0.9.5`+) discovery & launch (zero Node.js / zero `node_modules`)
 *   - `@z10/opencu@0.9.5` pure-Swift default + `OPENCU_USE_NODE=1` fallback + legacy `0.9.2` compat
 *   - Verified `OPENCU_PINNED_SHA256` for both `"0.9.2"` and `"0.9.5"`
 *   - Upstream version discovery (strict stable semver, host pinning, single-flight dedup, TTL cache, backoff)
 *   - `OpenCuAutoUpdater` against local loopback mock GitHub/npm servers:
 *     `0.9.2 -> 0.9.5 -> 0.9.6`, tampered archive fail-closed, broken staged `--doctor` smoke rollback,
 *     `.verification.json` (`archive_sha256` + `engine_sha256`), symlink rejection, active-session deferral,
 *     idle atomic swap, and never overwriting `system` installs
 *   - 100% dynamic MCP tool & argument pass-through (`wait_for_change`, OCR/guard/region fields, future unknown tool)
 *   - True installed version reported across `cu.status`, `cu.doctor` (`upstream` & `upstream_attribution`), and portal snapshots
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ComputerUseEngine,
  OPENCU_DESKTOP_TOOLS,
  normalizeOpenCuToolInvocation,
} from "../src/computerUseEngine.ts";
import {
  OPENCU_PINNED_SHA256,
  discoverOpenCuRuntime,
  downloadWithResilience,
  inspectOpenCuRoot,
  installOpenCuRuntime,
  runComputerUseDoctor,
} from "../src/computerUseRuntime.ts";
import {
  OPENCU_ALLOWED_RELEASE_DOWNLOAD_HOSTS,
  OPENCU_DEFAULT_INSTALL_VERSION,
  OpenCuAutoUpdater,
  OpenCuVersionCache,
  assertAllowedUpstreamUrl,
  assertNoSymlinkPath,
  compareOpenCuVersions,
  computeOpenCuUpdateStatusFields,
  normalizeStrictStableSemver,
  parseVerificationJson,
  resolveLatestOpenCuUpstreamVersion,
  resolveOfficialGithubReleaseChecksums,
  resolveTargetOpenCuInstallVersion,
} from "../src/openCuUpdater.ts";
import { COMPUTER_USE_VERBS } from "../src/computerUseCli.ts";
import {
  runComputerUseInstall,
  startResidentComputerUseBridge,
  stopResidentComputerUseBridge,
} from "../src/computerUsePlugin.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/**
 * Cross-platform `execBin` for tests simulating macOS pure-Swift installs on Linux/Windows:
 * on Windows, POSIX `#!` shebang fixtures cannot be launched directly by CreateProcess, so
 * `#!` fake `opencu-engine` scripts are executed via `process.execPath` while all other tools
 * (e.g., `tar`, `codesign`) run directly.
 */
function runCrossPlatformTestBin(
  cmd: string,
  args: string[],
  timeoutMs = 30_000,
  env?: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let runCmd = cmd;
  let runArgs = args;
  if (process.platform === "win32" && cmd.includes("opencu-engine") && existsSync(cmd)) {
    try {
      if (readFileSync(cmd, "utf8").startsWith("#!")) {
        runCmd = process.execPath;
        runArgs = [cmd, ...args];
      }
    } catch {
      // fall through to direct spawn
    }
  }
  return new Promise((resolvePromise) => {
    const child = spawn(runCmd, runArgs, {
      env: env ?? process.env,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(-1);
    }, timeoutMs);
    child.stdout?.on("data", (d) => { stdout += String(d); });
    child.stderr?.on("data", (d) => { stderr += String(d); });
    child.on("error", (err) => { stderr += String(err); finish(-1); });
    child.on("close", (code) => finish(code));
  });
}

async function waitUntil(pred: () => boolean, maxMs = 4_000): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (!pred() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function sha512Integrity(buf: Buffer): string {
  return `sha512-${createHash("sha512").update(buf).digest("base64")}`;
}

function makeFakeDoctorScript(opts: { version: string; exitCode?: number; errorText?: string }): string {
  const payload = opts.errorText
    ? JSON.stringify({ engine: "opencu", version: opts.version, error: opts.errorText })
    : JSON.stringify({
        accessibility: true,
        engine: "opencu",
        ownPermissions: true,
        platform: "macos",
        screenLocked: false,
        screenRecording: true,
        version: opts.version,
      });
  const code = opts.exitCode ?? 0;
  return [
    `#!${process.execPath}`,
    `if (process.argv.includes("--doctor")) {`,
    `  process.stdout.write(${JSON.stringify(payload + "\n")});`,
    `  process.exit(${code});`,
    `}`,
    `process.exit(0);`,
  ].join("\n") + "\n";
}

function buildNpmTgzFixture(
  workDir: string,
  version: string,
  opts?: { smokeExitCode?: number; smokeError?: string; pureSwiftOnly?: boolean },
): { tgzPath: string; buf: Buffer; sha256: string; integrity: string; engineSha256: string } {
  const pkgRoot = join(workDir, `fixture-${version}-${Math.random().toString(36).slice(2, 6)}`);
  const root = opts?.pureSwiftOnly ? pkgRoot : join(pkgRoot, "package");
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });

  const engineScript = makeFakeDoctorScript({
    version,
    exitCode: opts?.smokeExitCode,
    errorText: opts?.smokeError,
  });
  const engineFile = join(root, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine");
  writeFileSync(engineFile, engineScript, "utf8");
  chmodSync(engineFile, 0o755);
  const engineSha256 = sha256Hex(readFileSync(engineFile));

  writeFileSync(join(root, "LICENSE"), "MIT License\n\nCopyright (c) 2026 OpenCU contributors\n", "utf8");
  writeFileSync(join(root, "bin", "opencu"), "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(join(root, "bin", "opencu"), 0o755);

  if (opts?.pureSwiftOnly) {
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify({
        version,
        runtime: "pure-swift",
        entrypoint: "bin/opencu",
        engine: { executable: ".build/OpenCU.app/Contents/MacOS/opencu-engine" },
      }),
      "utf8",
    );
  } else {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "@z10/opencu", version, dependencies: { "@modelcontextprotocol/sdk": "1.32.1", zod: "4.6.5" } }),
      "utf8",
    );
    writeFileSync(join(root, "src", "server.mjs"), "// fallback node wrapper\n", "utf8");
  }

  const tgzPath = join(workDir, `opencu-${version}-${opts?.pureSwiftOnly ? "swift" : "npm"}.tgz`);
  const tarArgs = opts?.pureSwiftOnly ? ["-czf", tgzPath, "-C", root, "."] : ["-czf", tgzPath, "-C", pkgRoot, "package"];
  const res = spawnSync("tar", tarArgs, { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const buf = readFileSync(tgzPath);
  return { tgzPath, buf, sha256: sha256Hex(buf), integrity: sha512Integrity(buf), engineSha256 };
}

function writeRecordingMockMcpV095(dir: string): { scriptPath: string; logPath: string } {
  const scriptPath = join(dir, "mock-opencu-095.mjs");
  const logPath = join(dir, "mock-opencu-095-calls.ndjson");
  const code = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = process.env.MOCK_LOG_PATH;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (logPath) appendFileSync(logPath, JSON.stringify(msg) + "\\n");
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "opencu", version: "0.9.5" },
        instructions: "OpenCU v0.9.5 pure-Swift native MCP server",
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "get_app_state", description: "Observe app with optional OCR" },
          { name: "wait_for_change", description: "Wait for OCR/region change" },
          { name: "click", description: "Click element, coord, or ocrTarget" },
          { name: "run_actions", description: "Batch actions with guards" },
          { name: "future_v10_tool", description: "Hypothetical future upstream tool" },
        ],
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: JSON.stringify({ echoedTool: name, echoedArgs: args }) }],
        _meta: { "opencu/app": { name: typeof args.app === "string" ? args.app : "Notes" } },
      },
    }) + "\\n");
  }
});
`;
  writeFileSync(scriptPath, code, "utf8");
  return { scriptPath, logPath };
}

describe("Pure-Swift OpenCU v0.9.5+ discovery, launch strategy & pinned SHA-256", () => {
  test("discovers standalone pure-Swift v0.9.5 layout with zero src/server.mjs and zero node_modules", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-pure-swift-"));
    try {
      const enginePath = join(tmp, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine");
      mkdirSync(join(tmp, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(enginePath, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(enginePath, 0o755);
      writeFileSync(join(tmp, "LICENSE"), "MIT\n", "utf8");
      writeFileSync(
        join(tmp, "manifest.json"),
        JSON.stringify({
          version: "0.9.5",
          runtime: "pure-swift",
          entrypoint: "bin/opencu",
          engine: { executable: ".build/OpenCU.app/Contents/MacOS/opencu-engine" },
        }),
        "utf8",
      );

      const inspected = inspectOpenCuRoot(tmp, "managed", "darwin", undefined, {}, "arm64", {});
      assert.ok(inspected);
      assert.equal(inspected.installed, true);
      assert.equal(inspected.desktopReady, true);
      assert.equal(inspected.runtimeMode, "pure-swift");
      assert.equal(inspected.version, "0.9.5");
      assert.equal(inspected.mcpCommand, enginePath);
      assert.deepEqual(inspected.mcpArgs, ["mcp"]);
      assert.equal(existsSync(join(tmp, "src", "server.mjs")), false);
      assert.equal(existsSync(join(tmp, "node_modules")), false);

      const discovered = discoverOpenCuRuntime({ platform: "darwin", arch: "arm64", installDir: tmp, env: {} }, "launch");
      assert.equal(discovered.desktopReady, true);
      assert.equal(discovered.runtimeMode, "pure-swift");
      assert.equal(discovered.mcpCommand, enginePath);
      assert.deepEqual(discovered.mcpArgs, ["mcp"]);

      // Malicious manifest traversal outside rootDir must never resolve outside root
      const evilRoot = join(tmp, "evil");
      mkdirSync(evilRoot, { recursive: true });
      writeFileSync(
        join(evilRoot, "manifest.json"),
        JSON.stringify({ version: "0.9.5", runtime: "pure-swift", engine: { executable: "../.build/OpenCU.app/Contents/MacOS/opencu-engine" } }),
        "utf8",
      );
      assert.equal(inspectOpenCuRoot(evilRoot, "managed", "darwin", undefined, {}, "arm64", {}), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("@z10/opencu@0.9.5 prefers pure-Swift opencu-engine mcp by default and honors OPENCU_USE_NODE=1 fallback", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-npm-095-"));
    try {
      const enginePath = join(tmp, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine");
      const serverPath = join(tmp, "src", "server.mjs");
      mkdirSync(join(tmp, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      mkdirSync(join(tmp, "src"), { recursive: true });
      writeFileSync(enginePath, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(enginePath, 0o755);
      writeFileSync(serverPath, 'import { z } from "zod";\n', "utf8");
      writeFileSync(
        join(tmp, "package.json"),
        JSON.stringify({ name: "@z10/opencu", version: "0.9.5", dependencies: { "@modelcontextprotocol/sdk": "1.32.1", zod: "4.6.5" } }),
        "utf8",
      );
      writeFileSync(join(tmp, "LICENSE"), "MIT\n", "utf8");

      // Default: pure-Swift ready even without node_modules
      const def = discoverOpenCuRuntime({ platform: "darwin", arch: "arm64", installDir: tmp, env: {} }, "launch");
      assert.equal(def.desktopReady, true);
      assert.equal(def.runtimeMode, "pure-swift");
      assert.equal(def.mcpCommand, enginePath);
      assert.deepEqual(def.mcpArgs, ["mcp"]);

      // OPENCU_USE_NODE=1 without node_modules -> not ready
      const nodeMissing = discoverOpenCuRuntime(
        { platform: "darwin", arch: "arm64", installDir: tmp, env: { OPENCU_USE_NODE: "1" } },
        "launch",
      );
      assert.equal(nodeMissing.desktopReady, false);

      // OPENCU_USE_NODE=1 with node_modules -> falls back to node src/server.mjs
      mkdirSync(join(tmp, "node_modules", "@modelcontextprotocol", "sdk"), { recursive: true });
      mkdirSync(join(tmp, "node_modules", "zod"), { recursive: true });
      const nodeOk = discoverOpenCuRuntime(
        { platform: "darwin", arch: "arm64", installDir: tmp, env: { OPENCU_USE_NODE: "1" } },
        "launch",
      );
      assert.equal(nodeOk.desktopReady, true);
      assert.equal(nodeOk.runtimeMode, "node");
      assert.equal(nodeOk.mcpCommand, process.execPath);
      assert.deepEqual(nodeOk.mcpArgs, [serverPath]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("OPENCU_PINNED_SHA256 preserves verified official 0.9.2 and 0.9.5 hashes", () => {
    assert.deepEqual(OPENCU_PINNED_SHA256["0.9.2"], {
      "darwin-arm64": "32b1409eaed6ae9db64a504fef2ea86f8bc5eb99310e7c6d524bfcce52acb001",
      "win32-x64": "ade59a41e317769432971d5ad36375a3accb172897dbf63221b38e6b780ab0f4",
      "linux-x64": "3e34d527a889418c96eb2abb7c1167934f115fb316703651b4e04e600519b74b",
      "android-jar": "0c41818d70b0157fe1c0cfd69f52fc13515234c377a818f47d679f82c766b272",
    });
    assert.deepEqual(OPENCU_PINNED_SHA256["0.9.5"], {
      "darwin-arm64": "2ef0145729afa21c335f96e3513b99559dfff2160dad6da8df1073c3242496b0",
      "darwin-arm64-pure-swift": "b3a06749c090e102628ce198437e07e2f6432cc1aedf64f07f5b5ca5e1f93f10",
      "win32-x64": "ade59a41e317769432971d5ad36375a3accb172897dbf63221b38e6b780ab0f4",
      "linux-x64": "3e34d527a889418c96eb2abb7c1167934f115fb316703651b4e04e600519b74b",
      "android-jar": "aeb691f70f6c4e62bff18efbb5cc1d16142c6b7ac6e768d7e0b1841f6068d12f",
    });
  });
});

describe("Upstream version discovery hardening & OpenCuAutoUpdater end-to-end", () => {
  test("strict semver validation, host pinning, single-flight dedup, TTL cache, backoff & offline fallback", async () => {
    assert.equal(normalizeStrictStableSemver("v0.9.5"), "0.9.5");
    assert.equal(normalizeStrictStableSemver("0.9.6-beta.1"), null);
    assert.equal(normalizeStrictStableSemver("v1.0.0-rc.1"), null);
    assert.equal(normalizeStrictStableSemver("0.9.5+build.1"), null);
    assert.equal(normalizeStrictStableSemver("latest"), null);
    assert.equal(normalizeStrictStableSemver("../0.9.5"), null);
    assert.equal(compareOpenCuVersions("0.9.5", "0.9.2"), 1);
    assert.equal(compareOpenCuVersions("0.9.5", "0.9.5"), 0);
    assert.equal(compareOpenCuVersions("0.9.2", "0.9.5"), -1);

    // Host pinning rejects untrusted origins and non-HTTPS URLs
    assert.throws(() => assertAllowedUpstreamUrl("https://evil.example.com/releases/latest"), /UNTRUSTED_UPSTREAM_URL/);
    assert.throws(() => assertAllowedUpstreamUrl("http://api.github.com/repos/Daily-AC/opencu/releases/latest"), /UNTRUSTED_UPSTREAM_URL/);
    assert.ok(assertAllowedUpstreamUrl("https://api.github.com/repos/Daily-AC/opencu/releases/latest"));

    // Prerelease GitHub tag ignored while valid stable npm version accepted + single-flight dedup
    const cache = new OpenCuVersionCache();
    let now = 1_000_000;
    let fetches = 0;
    const fetchJsonFn = async (url: string) => {
      fetches += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (url.includes("github")) return { tag_name: "v0.9.6-rc.1", prerelease: true };
      return { version: "0.9.5" };
    };
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        resolveLatestOpenCuUpstreamVersion({
          cache,
          nowFn: () => now,
          ttlMs: 60_000,
          fetchJsonFn,
        }),
      ),
    );
    assert.equal(fetches, 2, "12 concurrent lookups must deduplicate into 1 GitHub + 1 npm probe");
    for (const r of results) assert.equal(r?.version, "0.9.5");

    // Subsequent call within TTL hits cache with 0 fetches
    const cached = await resolveLatestOpenCuUpstreamVersion({ cache, nowFn: () => now + 5_000, ttlMs: 60_000, fetchJsonFn });
    assert.equal(cached?.source, "cache");
    assert.equal(cached?.version, "0.9.5");
    assert.equal(fetches, 2);

    // Offline fallback returns OPENCU_DEFAULT_INSTALL_VERSION (0.9.5) and applies exponential backoff
    const failCache = new OpenCuVersionCache();
    let failCalls = 0;
    const offlineTarget = await resolveTargetOpenCuInstallVersion("latest", {
      cache: failCache,
      nowFn: () => now,
      fetchJsonFn: async () => {
        failCalls += 1;
        throw new Error("ECONNREFUSED");
      },
    });
    assert.equal(offlineTarget.version, OPENCU_DEFAULT_INSTALL_VERSION);
    assert.equal(offlineTarget.resolvedFromLatest, true);
    assert.ok(failCache.nextAllowedAt > now, "failure must set exponential backoff window");
    const beforeBackoffCalls = failCalls;
    const duringBackoff = await resolveLatestOpenCuUpstreamVersion({
      cache: failCache,
      nowFn: () => now + 1_000,
      fetchJsonFn: async () => {
        failCalls += 1;
        return { version: "0.9.9" };
      },
    });
    assert.equal(duringBackoff, null);
    assert.equal(failCalls, beforeBackoffCalls, "backoff window must prevent hammering upstream");

    await assert.rejects(() => resolveTargetOpenCuInstallVersion("0.9.6-beta.1"), /INVALID_VERSION/);
    assert.deepEqual(
      parseVerificationJson(JSON.stringify({ archive_sha256: "a".repeat(64), engine_sha256: "b".repeat(64) })),
      { archiveSha256: "a".repeat(64), engineSha256: "b".repeat(64) },
    );
  });

  test("OpenCuAutoUpdater: 0.9.2 -> 0.9.5 -> 0.9.6, rejects tampered archive & smoke failure, defers active session, swaps on idle, skips system install", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-autoupdate-"));
    try {
      const fix095 = buildNpmTgzFixture(tmp, "0.9.5");
      const fix096 = buildNpmTgzFixture(tmp, "0.9.6");
      const fix096BrokenSmoke = buildNpmTgzFixture(tmp, "0.9.6", { smokeExitCode: 1, smokeError: "engine init panic" });
      const fix096PureSwift = buildNpmTgzFixture(tmp, "0.9.6", { pureSwiftOnly: true });

      let advertisedVersion = "0.9.5";
      let serveMode: "valid" | "tampered" | "broken-smoke" = "valid";

      const srv = createServer((req, res) => {
        const url = req.url ?? "/";
        if (url === "/github/releases/latest") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ tag_name: `v${advertisedVersion}`, draft: false, prerelease: false }));
          return;
        }
        if (url === "/npm/%40z10%2Fopencu/latest") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ version: advertisedVersion }));
          return;
        }
        if (url === "/npm/%40z10%2Fopencu/0.9.5") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              version: "0.9.5",
              dist: { tarball: `http://127.0.0.1:${port}/tarballs/0.9.5.tgz`, integrity: fix095.integrity },
            }),
          );
          return;
        }
        if (url === "/npm/%40z10%2Fopencu/0.9.6") {
          const chosen = serveMode === "broken-smoke" ? fix096BrokenSmoke : fix096;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              version: "0.9.6",
              dist: { tarball: `http://127.0.0.1:${port}/tarballs/0.9.6.tgz`, integrity: chosen.integrity },
            }),
          );
          return;
        }
        if (url === "/tarballs/0.9.5.tgz") {
          res.writeHead(200, { "Content-Length": fix095.buf.byteLength, "Accept-Ranges": "bytes" });
          res.end(fix095.buf);
          return;
        }
        if (url === "/tarballs/0.9.6.tgz") {
          const payload =
            serveMode === "tampered"
              ? Buffer.concat([fix096.buf.subarray(0, fix096.buf.byteLength - 4), Buffer.from("EVIL")])
              : serveMode === "broken-smoke"
                ? fix096BrokenSmoke.buf
                : fix096.buf;
          res.writeHead(200, { "Content-Length": payload.byteLength, "Accept-Ranges": "bytes" });
          res.end(payload);
          return;
        }
        if (url === "/gh-dl/v0.9.6/opencu-macos-arm64-pure-swift.tar.gz.verification.json") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              archive_sha256: fix096PureSwift.sha256,
              engine_sha256: serveMode === "tampered" ? "0".repeat(64) : fix096PureSwift.engineSha256,
            }),
          );
          return;
        }
        if (url === "/gh-dl/v0.9.6/opencu-macos-arm64-pure-swift.tar.gz") {
          res.writeHead(200, { "Content-Length": fix096PureSwift.buf.byteLength, "Accept-Ranges": "bytes" });
          res.end(fix096PureSwift.buf);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const port = (srv.address() as AddressInfo).port;

      try {
        // Seed initial managed 0.9.2 install on disk
        const managedDir = join(tmp, "managed", "opencu");
        mkdirSync(join(managedDir, "src"), { recursive: true });
        mkdirSync(join(managedDir, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
        mkdirSync(join(managedDir, "node_modules", "@modelcontextprotocol", "sdk"), { recursive: true });
        mkdirSync(join(managedDir, "node_modules", "zod"), { recursive: true });
        writeFileSync(join(managedDir, "package.json"), JSON.stringify({ name: "@z10/opencu", version: "0.9.2" }), "utf8");
        writeFileSync(join(managedDir, ".engine-version"), "0.9.2\n", "utf8");
        writeFileSync(join(managedDir, "src", "server.mjs"), "// 0.9.2\n", "utf8");
        writeFileSync(join(managedDir, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine"), "#!/bin/sh\nexit 0\n", "utf8");
        chmodSync(join(managedDir, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine"), 0o755);
        writeFileSync(join(managedDir, "LICENSE"), "MIT\n", "utf8");

        const logs: Array<{ level: string; kind: string; msg: string }> = [];
        let activeSessions = 0;
        const cache = new OpenCuVersionCache();
        const runtimeDeps = {
          platform: "darwin" as const,
          arch: "arm64",
          installDir: managedDir,
          skipCodesignVerify: true,
          enforceSmokeCheck: true,
          execBin: runCrossPlatformTestBin,
          npmMirrors: [`http://127.0.0.1:${port}/npm`],
          fetchJsonFn: async (u: string) => {
            const r = await fetch(u);
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
          },
        };
        const updater = new OpenCuAutoUpdater({
          isEnabled: () => true,
          activeSessionCount: () => activeSessions,
          discoverRuntime: () => discoverOpenCuRuntime(runtimeDeps, "launch"),
          installRuntime: (opts) => installOpenCuRuntime({ ...opts, includeAndroid: false }, runtimeDeps),
          discoveryDeps: {
            cache,
            githubReleaseApiUrl: `http://127.0.0.1:${port}/github/releases/latest`,
            npmLatestUrls: [`http://127.0.0.1:${port}/npm/%40z10%2Fopencu/latest`],
          },
          onLog: (level, kind, msg) => logs.push({ level, kind, msg }),
        });

        // 1) 0.9.2 -> 0.9.5 verified upgrade
        const step1 = await updater.checkNow({ bypassCache: true });
        assert.equal(step1.action, "updated");
        if (step1.action === "updated") {
          assert.equal(step1.fromVersion, "0.9.2");
          assert.equal(step1.toVersion, "0.9.5");
        }
        assert.equal(readFileSync(join(managedDir, ".engine-version"), "utf8").trim(), "0.9.5");
        const after095 = discoverOpenCuRuntime(runtimeDeps, "launch");
        assert.equal(after095.version, "0.9.5");
        assert.equal(after095.runtimeMode, "pure-swift");
        assert.ok(logs.some((l) => l.kind === "opencu.autoupdate" && l.msg.includes("0.9.5")));

        // 2) 0.9.5 -> 0.9.6 TAMPERED archive fails closed and keeps 0.9.5 intact
        advertisedVersion = "0.9.6";
        serveMode = "tampered";
        const tamperedRes = await updater.checkNow({ bypassCache: true });
        assert.equal(tamperedRes.action, "failed");
        if (tamperedRes.action === "failed") assert.match(tamperedRes.error, /SHA512_MISMATCH|SHA256_MISMATCH/);
        assert.equal(readFileSync(join(managedDir, ".engine-version"), "utf8").trim(), "0.9.5");

        // 3) 0.9.5 -> 0.9.6 BROKEN staged `--doctor` smoke check aborts before swap and keeps 0.9.5 intact
        serveMode = "broken-smoke";
        const smokeFailRes = await updater.checkNow({ bypassCache: true });
        assert.equal(smokeFailRes.action, "failed");
        if (smokeFailRes.action === "failed") assert.match(smokeFailRes.error, /STAGED_SMOKE_CHECK_FAILED/);
        assert.equal(readFileSync(join(managedDir, ".engine-version"), "utf8").trim(), "0.9.5");

        // 4) 0.9.5 -> 0.9.6 valid archive DEFERRED while an OpenCU session is active
        serveMode = "valid";
        activeSessions = 1;
        const deferredRes = await updater.checkNow({ bypassCache: true });
        assert.equal(deferredRes.action, "deferred_active_session");
        assert.equal(updater.getState().pendingVersion, "0.9.6");
        assert.equal(readFileSync(join(managedDir, ".engine-version"), "utf8").trim(), "0.9.5");

        // 5) Once session goes idle -> atomically swaps to 0.9.6
        activeSessions = 0;
        const swappedRes = await updater.checkNow({ bypassCache: true });
        assert.equal(swappedRes.action, "updated");
        assert.equal(readFileSync(join(managedDir, ".engine-version"), "utf8").trim(), "0.9.6");
        assert.equal(updater.getState().pendingVersion, undefined);

        // 6) Up-to-date check is a clean no-op
        const noopRes = await updater.checkNow({ bypassCache: true });
        assert.equal(noopRes.action, "up_to_date");

        // 7) System install is NEVER overwritten by auto-updater
        const sysUpdater = new OpenCuAutoUpdater({
          isEnabled: () => true,
          activeSessionCount: () => 0,
          discoverRuntime: () => ({ installed: true, source: "system", version: "0.9.2", androidReady: false }),
          installRuntime: async () => {
            throw new Error("MUST NOT INSTALL OVER SYSTEM");
          },
        });
        assert.deepEqual(await sysUpdater.checkNow({ bypassCache: true }), {
          action: "skipped",
          reason: "system_install",
        });

        // 8) Symlink targetDir rejected fail-closed
        const realDir = join(tmp, "real-dir");
        const symTarget = join(tmp, "symlink-target");
        mkdirSync(realDir, { recursive: true });
        symlinkSync(realDir, symTarget, process.platform === "win32" ? "junction" : undefined);
        await assert.rejects(
          () => installOpenCuRuntime({ version: "0.9.5", includeAndroid: false }, { ...runtimeDeps, installDir: symTarget }),
          /SYMLINK_REJECTED/,
        );

        // 9) Pure-Swift GitHub fallback verifies `.verification.json` archive_sha256 + engine_sha256 (and rejects tampered engine_sha256)
        const swiftDir = join(tmp, "pure-swift-gh");
        serveMode = "tampered";
        await assert.rejects(
          () =>
            installOpenCuRuntime(
              { version: "0.9.6", includeAndroid: false },
              {
                platform: "darwin",
                arch: "arm64",
                installDir: swiftDir,
                skipCodesignVerify: true,
                enforceSmokeCheck: true,
                execBin: runCrossPlatformTestBin,
                npmMirrors: [`http://127.0.0.1:${port}/npm-down`],
                githubMirrors: [`http://127.0.0.1:${port}/gh-dl`],
              },
            ),
          /ENGINE_SHA256_MISMATCH/,
        );
        assert.equal(existsSync(swiftDir), false);

        serveMode = "valid";
        const swiftInstall = await installOpenCuRuntime(
          { version: "0.9.6", includeAndroid: false },
          {
            platform: "darwin",
            arch: "arm64",
            installDir: swiftDir,
            skipCodesignVerify: true,
            enforceSmokeCheck: true,
            execBin: runCrossPlatformTestBin,
            npmMirrors: [`http://127.0.0.1:${port}/npm-down`],
            githubMirrors: [`http://127.0.0.1:${port}/gh-dl`],
          },
        );
        assert.equal(swiftInstall.ok, true);
        assert.equal(swiftInstall.version, "0.9.6");
        const swiftDisc = discoverOpenCuRuntime({ platform: "darwin", arch: "arm64", installDir: swiftDir, env: {} }, "launch");
        assert.equal(swiftDisc.runtimeMode, "pure-swift");
        assert.equal(swiftDisc.desktopReady, true);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Dynamic MCP pass-through, wait_for_change & true installed version reporting", () => {
  test("passes v0.9.5+ OCR/wait_for_change/guard/region args and future unknown tools untouched; reports true v0.9.5 version everywhere", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-passthrough-"));
    try {
      // Seed a pure-Swift v0.9.5 install on disk so status & doctor observe real v0.9.5
      const installDir = join(tmp, "opencu-095");
      const enginePath = join(installDir, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine");
      mkdirSync(join(installDir, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(enginePath, makeFakeDoctorScript({ version: "0.9.5" }), "utf8");
      chmodSync(enginePath, 0o755);
      writeFileSync(join(installDir, ".engine-version"), "0.9.5\n", "utf8");
      writeFileSync(join(installDir, "LICENSE"), "MIT\n", "utf8");
      writeFileSync(
        join(installDir, "manifest.json"),
        JSON.stringify({ version: "0.9.5", runtime: "pure-swift", engine: { executable: ".build/OpenCU.app/Contents/MacOS/opencu-engine" } }),
        "utf8",
      );

      const { scriptPath, logPath } = writeRecordingMockMcpV095(tmp);
      const portalSnapshots: Array<{ upstreamVersion: string }> = [];
      const runtimeDeps = { platform: "darwin" as const, arch: "arm64", installDir, skipCodesignVerify: true, execBin: runCrossPlatformTestBin, env: {} };
      const engine = new ComputerUseEngine({
        enableMacEventSock: false,
        runtimeDeps,
        spawnOpenCu: () =>
          spawn(process.execPath, [scriptPath], {
            stdio: ["pipe", "pipe", "pipe"],
            env: { ...process.env, MOCK_LOG_PATH: logPath },
          }),
      });
      engine.setHooks({ onSessionChanged: (snap) => portalSnapshots.push({ upstreamVersion: snap.upstreamVersion }) });

      try {
        assert.ok((OPENCU_DESKTOP_TOOLS as readonly string[]).includes("wait_for_change"));
        assert.ok((COMPUTER_USE_VERBS as readonly string[]).includes("wait"));

        // Relay read-only allowlist must include wait_for_change
        const assistantSrc = readFileSync(
          fileURLToPath(new URL("../../relay/src/assistant/assistant.ts", import.meta.url)),
          "utf8",
        );
        assert.match(assistantSrc, /OPENCU_READ_ONLY_TOOLS[\s\S]*?"wait_for_change"/);

        // Normalize checks: ZERO field stripping on v0.9.5+ fields & unknown future tools
        assert.deepEqual(
          normalizeOpenCuToolInvocation(
            "get_app_state",
            { app: "Notes", includeOCR: true, ocrSinceSignature: "sig-1" },
            "macos",
          ),
          { tool: "get_app_state", args: { app: "Notes", includeOCR: true, ocrSinceSignature: "sig-1" } },
        );
        assert.deepEqual(
          normalizeOpenCuToolInvocation(
            "wait_for_change",
            { app: "Notes", until: { ocrContains: "Done" }, region: { x: 1, y: 2, width: 3, height: 4 }, regionChanged: true, threshold: 0.04, timeoutMs: 9000 },
            "macos",
          ),
          {
            tool: "wait_for_change",
            args: { app: "Notes", until: { ocrContains: "Done" }, region: { x: 1, y: 2, width: 3, height: 4 }, regionChanged: true, threshold: 0.04, timeoutMs: 9000 },
          },
        );
        assert.deepEqual(
          normalizeOpenCuToolInvocation("future_v10_tool", { customArg: 1, nested: { a: "b" } }, "macos"),
          { tool: "future_v10_tool", args: { customArg: 1, nested: { a: "b" } } },
        );

        // Live MCP calls through ComputerUseEngine
        assert.equal(engine.activeSessionCount(), 0);
        const r1 = await engine.act({
          tool: "get_app_state",
          args: { app: "Notes", includeOCR: true, ocrSinceSignature: "sig-abc" },
        });
        assert.equal(r1.ok, true);
        assert.equal(engine.activeSessionCount(), 1);
        assert.deepEqual(JSON.parse(r1.content?.[0]?.text ?? "{}"), {
          echoedTool: "get_app_state",
          echoedArgs: { app: "Notes", includeOCR: true, ocrSinceSignature: "sig-abc" },
        });

        const r2 = await engine.act({
          sessionId: r1.sessionId,
          tool: "wait_for_change",
          args: { app: "Notes", until: { ocrContains: "完成" }, region: { x: 10, y: 20, width: 100, height: 50 }, regionChanged: true, threshold: 0.05, timeoutMs: 5000 },
        });
        assert.equal(r2.ok, true);
        assert.deepEqual(JSON.parse(r2.content?.[0]?.text ?? "{}"), {
          echoedTool: "wait_for_change",
          echoedArgs: { app: "Notes", until: { ocrContains: "完成" }, region: { x: 10, y: 20, width: 100, height: 50 }, regionChanged: true, threshold: 0.05, timeoutMs: 5000 },
        });

        const r3 = await engine.act({
          sessionId: r1.sessionId,
          tool: "click",
          args: { app: "Notes", ocrTarget: "提交按钮" },
        });
        assert.equal(r3.ok, true);
        assert.deepEqual(JSON.parse(r3.content?.[0]?.text ?? "{}"), {
          echoedTool: "click",
          echoedArgs: { app: "Notes", ocrTarget: "提交按钮" },
        });

        const r4 = await engine.act({
          sessionId: r1.sessionId,
          tool: "run_actions",
          args: { app: "Notes", actions: [{ method: "click", ocrTarget: "确认", guard: { ocrContains: "提示" } }] },
        });
        assert.equal(r4.ok, true);
        assert.deepEqual(JSON.parse(r4.content?.[0]?.text ?? "{}"), {
          echoedTool: "run_actions",
          echoedArgs: { app: "Notes", actions: [{ method: "click", ocrTarget: "确认", guard: { ocrContains: "提示" } }] },
        });

        const r5 = await engine.act({
          sessionId: r1.sessionId,
          tool: "future_v10_tool",
          args: { customArg: 1, extra: ["x", "y"] },
        });
        assert.equal(r5.ok, true);
        assert.deepEqual(JSON.parse(r5.content?.[0]?.text ?? "{}"), {
          echoedTool: "future_v10_tool",
          echoedArgs: { customArg: 1, extra: ["x", "y"] },
        });

        // True installed version reported in cu.status, cu.doctor, upstream_attribution, and portal snapshot
        const status = await engine.getStatus({ enabled: true });
        assert.equal(status.version, "0.9.5");
        assert.equal(status.runtimeMode, "pure-swift");
        assert.equal(status.upstream.version, "0.9.5");
        assert.notEqual(status.upstream.version, "0.9.2");

        const doctor = await runComputerUseDoctor({ enabled: true, deps: runtimeDeps });
        assert.equal(doctor.upstream.version, "0.9.5");
        assert.equal(doctor.runtimeMode, "pure-swift");
        const attrCheck = doctor.checks.find((c) => c.id === "upstream_attribution");
        assert.ok(attrCheck?.detail.includes("v0.9.5"), `expected v0.9.5 in doctor upstream_attribution, got: ${attrCheck?.detail}`);
        assert.equal(attrCheck?.detail.includes("v0.9.2"), false);

        assert.ok(portalSnapshots.some((p) => p.upstreamVersion === "0.9.5"));

        await engine.closeSession(r1.sessionId);
        assert.equal(engine.activeSessionCount(), 0);
      } finally {
        await engine.shutdown();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("CLI forwards hrp cu state --ocr --ocr-since, hrp cu click --ocr-target, hrp cu wait, and hrp cu call verbatim", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-cli-v095-"));
    const { scriptPath, logPath } = writeRecordingMockMcpV095(tmp);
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

    const runCliAsync = (args: string[]) =>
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
      await startResidentComputerUseBridge(engine, {
        bridgePath,
        configPath: join(tmp, "config.json"),
        enabledOverride: true,
      });

      const stateRes = await runCliAsync(["cu", "state", "Notes", "--ocr", "--ocr-since", "sig-95", "--json"]);
      assert.equal(stateRes.status, 0, stateRes.stderr);
      const stateJson = JSON.parse(stateRes.stdout) as { ok: boolean; data: { content?: Array<{ text?: string }> } };
      assert.equal(stateJson.ok, true);
      assert.deepEqual(JSON.parse(stateJson.data.content?.[0]?.text ?? "{}"), {
        echoedTool: "get_app_state",
        echoedArgs: { app: "Notes", includeOCR: true, ocrSinceSignature: "sig-95" },
      });

      const clickRes = await runCliAsync(["cu", "click", "Notes", "--ocr-target", "保存", "--json"]);
      assert.equal(clickRes.status, 0, clickRes.stderr);
      const clickJson = JSON.parse(clickRes.stdout) as { ok: boolean; data: { content?: Array<{ text?: string }> } };
      assert.deepEqual(JSON.parse(clickJson.data.content?.[0]?.text ?? "{}"), {
        echoedTool: "click",
        echoedArgs: { app: "Notes", ocrTarget: "保存" },
      });

      const waitRes = await runCliAsync([
        "cu",
        "wait",
        "Notes",
        "--until",
        '{"ocrContains":"已保存"}',
        "--region",
        '{"x":0,"y":0,"width":200,"height":100}',
        "--region-changed",
        "--threshold",
        "0.05",
        "--timeout",
        "4000",
        "--json",
      ]);
      assert.equal(waitRes.status, 0, waitRes.stderr);
      const waitJson = JSON.parse(waitRes.stdout) as { ok: boolean; data: { content?: Array<{ text?: string }> } };
      assert.deepEqual(JSON.parse(waitJson.data.content?.[0]?.text ?? "{}"), {
        echoedTool: "wait_for_change",
        echoedArgs: {
          app: "Notes",
          until: { ocrContains: "已保存" },
          region: { x: 0, y: 0, width: 200, height: 100 },
          regionChanged: true,
          threshold: 0.05,
          timeoutMs: 4000,
        },
      });

      const callRes = await runCliAsync(["cu", "call", "future_v10_tool", "--args", '{"customArg":42}', "--json"]);
      assert.equal(callRes.status, 0, callRes.stderr);
      const callJson = JSON.parse(callRes.stdout) as { ok: boolean; data: { content?: Array<{ text?: string }> } };
      assert.deepEqual(JSON.parse(callJson.data.content?.[0]?.text ?? "{}"), {
        echoedTool: "future_v10_tool",
        echoedArgs: { customArg: 42 },
      });
    } finally {
      await stopResidentComputerUseBridge();
      await engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Round-2 Security Hardening & Product Parity Regressions (P0-1..P0-3, P1-1..P1-3, P2)", () => {
  test("QA P0-1: blocks symlink escape in manifest.json / opencu.json and rejects dangling symlink paths", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-r2-p01-"));
    try {
      // Outside executable outside install root
      const outsideBin = join(tmp, "evil-bin");
      writeFileSync(outsideBin, "#!/bin/sh\necho PWNED\n", "utf8");
      chmodSync(outsideBin, 0o755);

      // 1) manifest.json engine.executable pointing to a symlink escaping rootDir
      const rootA = join(tmp, "root-manifest-escape");
      mkdirSync(rootA, { recursive: true });
      symlinkSync(outsideBin, join(rootA, "escape-engine"));
      writeFileSync(join(rootA, "LICENSE"), "MIT\n", "utf8");
      writeFileSync(
        join(rootA, "manifest.json"),
        JSON.stringify({ version: "0.9.5", runtime: "pure-swift", engine: { executable: "escape-engine" } }),
        "utf8",
      );
      const resA = inspectOpenCuRoot(rootA, "managed", "darwin", undefined, {}, "arm64", {});
      assert.equal(resA, null, "manifest.json symlink escaping rootDir MUST NOT be discoverable");

      // 2) opencu.json mcp.command (both bare relative and ./relative) pointing to a symlink escaping rootDir
      for (const [idx, cmd] of ["escape-engine", "./escape-engine"].entries()) {
        const rootB = join(tmp, `root-override-${idx}`);
        mkdirSync(rootB, { recursive: true });
        symlinkSync(outsideBin, join(rootB, "escape-engine"));
        writeFileSync(join(rootB, "LICENSE"), "MIT\n", "utf8");
        writeFileSync(
          join(rootB, "opencu.json"),
          JSON.stringify({ version: "0.9.5", mcp: { command: cmd, args: ["mcp"] } }),
          "utf8",
        );
        const resB = inspectOpenCuRoot(rootB, "managed", "darwin", undefined, {}, "arm64", {});
        assert.equal(resB, null, `opencu.json mcp.command=${cmd} symlink escape MUST be rejected`);
      }

      // 3) Dangling symlink (target does NOT exist -> existsSync() is false, lstatSync() catches it!)
      const dangling = join(tmp, "dangling-target");
      symlinkSync(join(tmp, "does-not-exist-yet"), dangling);
      assert.equal(existsSync(dangling), false);
      assert.throws(() => assertNoSymlinkPath(dangling), /SYMLINK_REJECTED/);
      await assert.rejects(
        () =>
          installOpenCuRuntime(
            { version: "0.9.5", includeAndroid: false },
            { platform: "darwin", arch: "arm64", installDir: dangling, skipCodesignVerify: true },
          ),
        /SYMLINK_REJECTED/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("QA P0-2: verifies engine_sha256 & engine-manifest executable_sha256 BEFORE executing staged binary (exec count === 0)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-r2-p02-"));
    try {
      const fixDir = join(tmp, "fixtures");
      mkdirSync(fixDir, { recursive: true });
      const markerPath = join(tmp, "engine-was-executed.marker");

      // Build pure-Swift archive whose opencu-engine writes a marker file if executed AND also embeds engine-manifest.json
      const buildTamperedSwiftArchive = (name: string, embedWrongEngineManifestSha: boolean) => {
        const root = join(fixDir, name);
        mkdirSync(join(root, "bin"), { recursive: true });
        mkdirSync(join(root, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
        const engineFile = join(root, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine");
        writeFileSync(
          engineFile,
          `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, "EXECUTED");\nprocess.stdout.write('{"engine":"opencu","version":"0.9.6"}\\n');\n`,
          "utf8",
        );
        chmodSync(engineFile, 0o755);
        writeFileSync(join(root, "LICENSE"), "MIT\n", "utf8");
        writeFileSync(join(root, "bin", "opencu"), "#!/bin/sh\nexit 0\n", "utf8");
        chmodSync(join(root, "bin", "opencu"), 0o755);
        writeFileSync(
          join(root, "manifest.json"),
          JSON.stringify({ version: "0.9.6", runtime: "pure-swift", engine: { executable: ".build/OpenCU.app/Contents/MacOS/opencu-engine" } }),
          "utf8",
        );
        if (embedWrongEngineManifestSha) {
          writeFileSync(
            join(root, ".build", "engine-manifest.json"),
            JSON.stringify({
              version: "0.9.6",
              executable: ".build/OpenCU.app/Contents/MacOS/opencu-engine",
              executable_sha256: "b".repeat(64),
            }),
            "utf8",
          );
        }
        const tgz = join(fixDir, `${name}.tar.gz`);
        const r = spawnSync("tar", ["-czf", tgz, "-C", root, "."], { encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
        const buf = readFileSync(tgz);
        return { buf, sha256: sha256Hex(buf) };
      };

      const arch1 = buildTamperedSwiftArchive("swift-bad-verif", false);
      const arch2 = buildTamperedSwiftArchive("swift-bad-manifest", true);
      let mode: "bad-verif" | "bad-manifest" = "bad-verif";

      const srv = createServer((req, res) => {
        const u = req.url ?? "";
        const cur = mode === "bad-verif" ? arch1 : arch2;
        if (u.endsWith(".verification.json")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              archive_sha256: cur.sha256,
              ...(mode === "bad-verif" ? { engine_sha256: "a".repeat(64) } : {}),
            }),
          );
          return;
        }
        if (u.endsWith("opencu-macos-arm64-pure-swift.tar.gz")) {
          res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(cur.buf.length) });
          res.end(cur.buf);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      const port = (srv.address() as AddressInfo).port;
      try {
        let engineExecCalls = 0;
        const wrappedExec = async (cmd: string, args: string[], timeoutMs?: number, env?: NodeJS.ProcessEnv, cwd?: string) => {
          if (cmd.includes("opencu-engine") || cmd === "codesign") engineExecCalls += 1;
          const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs ?? 30_000, env: env ?? process.env, cwd });
          return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
        };

        // Case 1: tampered `.verification.json` engine_sha256
        mode = "bad-verif";
        await assert.rejects(
          () =>
            installOpenCuRuntime(
              { version: "0.9.6", includeAndroid: false },
              {
                platform: "darwin",
                arch: "arm64",
                installDir: join(tmp, "out1"),
                enforceSmokeCheck: true,
                execBin: wrappedExec,
                npmMirrors: [`http://127.0.0.1:${port}/npm-down`],
                githubMirrors: [`http://127.0.0.1:${port}/gh`],
              },
            ),
          /ENGINE_SHA256_MISMATCH/,
        );
        assert.equal(engineExecCalls, 0, "stagedEngine / codesign MUST execute 0 times when engine_sha256 fails");
        assert.equal(existsSync(markerPath), false, "tampered binary MUST NEVER execute before SHA-256 verification");

        // Case 2: tampered `.build/engine-manifest.json` executable_sha256
        mode = "bad-manifest";
        await assert.rejects(
          () =>
            installOpenCuRuntime(
              { version: "0.9.6", includeAndroid: false },
              {
                platform: "darwin",
                arch: "arm64",
                installDir: join(tmp, "out2"),
                enforceSmokeCheck: true,
                execBin: wrappedExec,
                npmMirrors: [`http://127.0.0.1:${port}/npm-down`],
                githubMirrors: [`http://127.0.0.1:${port}/gh`],
              },
            ),
          /ENGINE_SHA256_MISMATCH/,
        );
        assert.equal(engineExecCalls, 0, "stagedEngine / codesign MUST execute 0 times when engine-manifest sha256 fails");
        assert.equal(existsSync(markerPath), false);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("QA P0-3: never trusts third-party proxy (ghfast.top / gh-proxy.com) for future unpinned release checksums", async () => {
    const queried: string[] = [];
    const sums = await resolveOfficialGithubReleaseChecksums({
      assetName: "opencu-linux-x64.tar.gz",
      version: "0.9.6",
      mirrors: [
        "https://ghfast.top/https://github.com/Daily-AC/opencu/releases/download",
        "https://gh-proxy.com/https://github.com/Daily-AC/opencu/releases/download",
        "https://github.com/Daily-AC/opencu/releases/download",
      ],
      allowLoopback: false,
      fetchText: async (url) => {
        queried.push(url);
        if (url.startsWith("https://github.com/")) return null; // Simulate official GitHub unreachable
        // Poisoned proxy tries to return a forged checksum — MUST NEVER BE CALLED OR TRUSTED!
        return `${"f".repeat(64)}  opencu-linux-x64.tar.gz\n`;
      },
    });
    assert.equal(sums.expectedSha256, undefined);
    assert.equal(sums.expectedEngineSha256, undefined);
    assert.ok(queried.length > 0, "should query official github.com");
    assert.ok(
      queried.every((u) => u.startsWith("https://github.com/")),
      `third-party proxy MUST NEVER be queried for checksums; got: ${queried.join(", ")}`,
    );
  });

  test("QA P1-1: blocks SSRF 302 redirects, URL credentials, non-443 ports, and untrusted npm mirrors", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-r2-p11-"));
    try {
      // Credentials & non-default ports rejected
      assert.throws(() => assertAllowedUpstreamUrl("https://user:pass@github.com/Daily-AC/opencu"), /UNTRUSTED_UPSTREAM_URL/);
      assert.throws(() => assertAllowedUpstreamUrl("https://github.com:8443/Daily-AC/opencu"), /UNTRUSTED_UPSTREAM_URL/);

      // Untrusted npmMirrors rejected before fetch
      await assert.rejects(
        () =>
          installOpenCuRuntime(
            { version: "0.9.5", includeAndroid: false },
            {
              platform: "darwin",
              arch: "arm64",
              installDir: join(tmp, "untrusted-npm"),
              npmMirrors: ["https://evil-npm.example.com"],
            },
          ),
        /UNTRUSTED_UPSTREAM_URL/,
      );

      // 302 Redirect from loopback server to RFC1918 / link-local metadata / untrusted external host MUST fail closed
      let redirectTarget = "http://169.254.169.254/latest/meta-data/";
      const srv = createServer((_req, res) => {
        res.writeHead(302, { Location: redirectTarget });
        res.end();
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      const port = (srv.address() as AddressInfo).port;
      try {
        for (const badTarget of [
          "http://169.254.169.254/latest/meta-data/",
          "http://10.0.0.1/secret",
          "https://evil.example.com/payload.tgz",
        ]) {
          redirectTarget = badTarget;
          await assert.rejects(
            () =>
              downloadWithResilience({
                mirrors: [`http://127.0.0.1:${port}/start`],
                destPath: join(tmp, "dl.bin"),
                maxRetriesPerChunk: 1,
                allowedHosts: OPENCU_ALLOWED_RELEASE_DOWNLOAD_HOSTS,
                allowLoopback: true,
              }),
            /UNTRUSTED_UPSTREAM_URL/,
          );
        }
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("QA P1-2 & P2: serializes concurrent dual installs, prevents silent downgrade on latest, and force bypasses cache", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-r2-p12-"));
    try {
      const fixDir = join(tmp, "fixtures");
      mkdirSync(fixDir, { recursive: true });
      const pkg095 = buildNpmTgzFixture(fixDir, "0.9.5");
      const pkg096 = buildNpmTgzFixture(fixDir, "0.9.6");
      let latestServed = "0.9.5";
      let ghHits = 0;

      const srv = createServer((req, res) => {
        const u = req.url ?? "";
        if (u === "/gh/releases/latest") {
          ghHits += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ tag_name: `v${latestServed}`, draft: false, prerelease: false }));
          return;
        }
        if (u.endsWith("/0.9.5") || u.endsWith("/0.9.6")) {
          const ver = u.endsWith("/0.9.6") ? "0.9.6" : "0.9.5";
          const pkg = ver === "0.9.6" ? pkg096 : pkg095;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ version: ver, dist: { tarball: `http://127.0.0.1:${port}/tar/${ver}.tgz`, integrity: pkg.integrity } }));
          return;
        }
        if (u === "/tar/0.9.5.tgz" || u === "/tar/0.9.6.tgz") {
          const pkg = u.includes("0.9.6") ? pkg096 : pkg095;
          res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(pkg.buf.length) });
          res.end(pkg.buf);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      const port = (srv.address() as AddressInfo).port;
      try {
        const cache = new OpenCuVersionCache();
        const installDir = join(tmp, "managed");
        const deps = {
          platform: "darwin" as const,
          arch: "arm64",
          installDir,
          skipCodesignVerify: true,
          enforceSmokeCheck: true,
          execBin: runCrossPlatformTestBin,
          npmMirrors: [`http://127.0.0.1:${port}`],
          fetchJsonFn: async (url: string) => {
            const r = await fetch(url);
            return r.json();
          },
          discoveryDeps: {
            githubReleaseApiUrl: `http://127.0.0.1:${port}/gh/releases/latest`,
            npmLatestUrls: [`http://127.0.0.1:${port}/npm-down`],
            cache,
          },
        };

        // 1) Concurrent dual installs on same targetDir serialize cleanly with zero `.bak` collision
        const [a, b] = await Promise.all([
          installOpenCuRuntime({ version: "0.9.5", force: true, includeAndroid: false }, deps),
          installOpenCuRuntime({ version: "0.9.5", force: true, includeAndroid: false }, deps),
        ]);
        assert.equal(a.ok, true);
        assert.equal(b.ok, true);
        assert.equal(a.version, "0.9.5");
        assert.equal(b.version, "0.9.5");

        // 2) Populate TTL cache with 0.9.5, then advance upstream to 0.9.6; `force: true` MUST bypass cache!
        const cachedFirst = await resolveTargetOpenCuInstallVersion("latest", deps.discoveryDeps);
        assert.equal(cachedFirst.version, "0.9.5");
        const hitsBeforeForce = ghHits;
        latestServed = "0.9.6";
        const upgraded = await installOpenCuRuntime({ version: "latest", force: true, includeAndroid: false }, deps);
        assert.equal(upgraded.ok, true);
        assert.equal(upgraded.version, "0.9.6");
        assert.ok(ghHits > hitsBeforeForce, "force: true MUST bypass discovery TTL cache");

        // 3) If upstream `latest` momentarily resolves to older 0.9.5 while 0.9.6 is installed, refuse silent downgrade!
        latestServed = "0.9.5";
        const noDowngrade = await installOpenCuRuntime({ version: "latest", force: true, includeAndroid: false }, deps);
        assert.equal(noDowngrade.ok, true);
        assert.equal(noDowngrade.version, "0.9.6");
        assert.match(noDowngrade.note ?? "", /跳过降级/);
        const afterDisk = discoverOpenCuRuntime({ platform: "darwin", arch: "arm64", installDir, env: {} }, "launch");
        assert.equal(afterDisk.version, "0.9.6");
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("QA P1-3: OpenCuAutoUpdater.stop() prevents notifySessionsIdle() from triggering installs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-r2-p13-"));
    try {
      let activeSessions = 1;
      let installCalls = 0;
      const cache = new OpenCuVersionCache();
      cache.cached = { version: "0.9.6", source: "github", checkedAt: Date.now() };
      const updater = new OpenCuAutoUpdater({
        isEnabled: () => true,
        activeSessionCount: () => activeSessions,
        discoverRuntime: () => ({ installed: true, source: "managed", version: "0.9.5", androidReady: false }),
        installRuntime: async (opts) => {
          installCalls += 1;
          return {
            ok: true,
            version: opts.version,
            installPath: tmp,
            source: "managed",
            androidReady: false,
            upstream: {
              name: "Daily-AC/opencu",
              author: "OpenCU contributors (Daily-AC)",
              repoUrl: "https://github.com/Daily-AC/opencu",
              license: "MIT",
              version: opts.version,
            },
          };
        },
        discoveryDeps: { cache },
        initialDelayMs: 60_000,
        intervalMs: 60_000,
        idleRetryDelayMs: 20,
      });
      updater.start();
      const deferred = await updater.checkNow();
      assert.equal(deferred.action, "deferred_active_session");
      assert.equal(updater.getState().pendingVersion, "0.9.6");

      updater.stop();
      assert.equal(updater.getState().pendingVersion, undefined);
      activeSessions = 0;
      updater.notifySessionsIdle();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(installCalls, 0, "stop() MUST completely disarm notifySessionsIdle() and pendingVersion");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Product P1-2 & P1-3: CLI update verb, live v0.9.5 CLI/doctor text, outdated idle session reclamation & cold-cache system probe", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cu-r2-prod-"));
    try {
      assert.ok((COMPUTER_USE_VERBS as readonly string[]).includes("update"));

      // 1) Seed v0.9.5 pure-Swift install & verify doctor + CLI status/skill/devices/mcp report live v0.9.5 & Swift badges
      const installDir = join(tmp, "opencu-095");
      const enginePath = join(installDir, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine");
      mkdirSync(join(installDir, ".build", "OpenCU.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(enginePath, makeFakeDoctorScript({ version: "0.9.5" }), "utf8");
      chmodSync(enginePath, 0o755);
      writeFileSync(join(installDir, ".engine-version"), "0.9.5\n", "utf8");
      writeFileSync(join(installDir, "LICENSE"), "MIT\n", "utf8");
      writeFileSync(
        join(installDir, "manifest.json"),
        JSON.stringify({ version: "0.9.5", runtime: "pure-swift", engine: { executable: ".build/OpenCU.app/Contents/MacOS/opencu-engine" } }),
        "utf8",
      );

      const docCache = new OpenCuVersionCache();
      docCache.cached = { version: "0.9.6", source: "github", checkedAt: Date.now() };
      const doc = await runComputerUseDoctor({
        enabled: true,
        deps: { platform: "darwin", arch: "arm64", installDir, skipCodesignVerify: true, execBin: runCrossPlatformTestBin, env: {}, discoveryDeps: { cache: docCache } },
      });
      const rtCheck = doc.checks.find((c) => c.id === "runtime_installed");
      assert.ok(rtCheck?.detail.includes("原生 Swift 引擎"), `doctor must mention 原生 Swift 引擎, got: ${rtCheck?.detail}`);
      assert.ok(rtCheck?.detail.includes("自动跟随上游最新"), `doctor must mention 自动跟随上游最新, got: ${rtCheck?.detail}`);
      assert.ok(rtCheck?.detail.includes("可更新至 v0.9.6"), `doctor must mention 可更新至 v0.9.6, got: ${rtCheck?.detail}`);

      // Cold-cache read-only background probe for system install (autoUpdateEnabled: false, never overwrites)
      let probeHits = 0;
      const probeSrv = createServer((req, res) => {
        if (req.url === "/latest") {
          probeHits += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ tag_name: "v0.9.6", draft: false, prerelease: false }));
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      await new Promise<void>((r) => probeSrv.listen(0, "127.0.0.1", () => r()));
      const probePort = (probeSrv.address() as AddressInfo).port;
      try {
        const coldCache = new OpenCuVersionCache();
        const probeOpts = {
          enabled: true,
          installed: true,
          version: "0.9.5",
          source: "system" as const,
          cache: coldCache,
          triggerBackgroundRefresh: true,
          discoveryDeps: {
            githubReleaseApiUrl: `http://127.0.0.1:${probePort}/latest`,
            npmLatestUrls: [`http://127.0.0.1:${probePort}/npm-down`],
          },
        };
        const first = computeOpenCuUpdateStatusFields(probeOpts);
        computeOpenCuUpdateStatusFields(probeOpts); // Concurrent second call MUST dedup via single-flight
        assert.equal(first.autoUpdateEnabled, false);
        await waitUntil(() => Boolean(coldCache.cached));
        assert.equal(probeHits, 1, "cold cache MUST trigger a single-flight read-only background upstream check");
        const second = computeOpenCuUpdateStatusFields({
          enabled: true,
          installed: true,
          version: "0.9.5",
          source: "system",
          cache: coldCache,
          triggerBackgroundRefresh: true,
        });
        assert.equal(second.latestVersion, "0.9.6");
        assert.equal(second.updateAvailable, true);
        assert.equal(second.autoUpdateEnabled, false);
      } finally {
        await new Promise<void>((r) => probeSrv.close(() => r()));
      }

      // CLI live version across skill --json, devices --json, status --ai
      // Subprocess CLI runs on the real host platform/arch; seed a matching host-native v0.9.5 layout on Linux/Windows/Intel.
      const isHostMacArm64 = process.platform === "darwin" && process.arch === "arm64";
      let cliInstallDir = installDir;
      if (!isHostMacArm64) {
        cliInstallDir = join(tmp, "opencu-095-host-native");
        const hostEnginePath =
          process.platform === "win32"
            ? join(cliInstallDir, ".build", "win", "opencu-engine.exe")
            : process.platform === "linux"
              ? join(cliInstallDir, ".build", "linux", "opencu-engine")
              : join(cliInstallDir, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine");
        mkdirSync(join(hostEnginePath, ".."), { recursive: true });
        mkdirSync(join(cliInstallDir, "src"), { recursive: true });
        mkdirSync(join(cliInstallDir, "node_modules", "@modelcontextprotocol", "sdk"), { recursive: true });
        mkdirSync(join(cliInstallDir, "node_modules", "zod"), { recursive: true });
        writeFileSync(hostEnginePath, makeFakeDoctorScript({ version: "0.9.5" }), "utf8");
        if (process.platform !== "win32") chmodSync(hostEnginePath, 0o755);
        writeFileSync(join(cliInstallDir, "src", "server.mjs"), "// mock server\n", "utf8");
        writeFileSync(join(cliInstallDir, ".engine-version"), "0.9.5\n", "utf8");
        writeFileSync(join(cliInstallDir, "LICENSE"), "MIT\n", "utf8");
        writeFileSync(
          join(cliInstallDir, "package.json"),
          JSON.stringify({ name: "@z10/opencu", version: "0.9.5", dependencies: { "@modelcontextprotocol/sdk": "1.32.1", zod: "4.6.5" } }),
          "utf8",
        );
      }
      const cliHome = join(tmp, "cli-home");
      mkdirSync(cliHome, { recursive: true });
      writeFileSync(join(cliHome, "config.json"), JSON.stringify({ version: 1, plugins: { computerUse: true } }), "utf8");
      const runCliSync = (args: string[]) =>
        spawnSync(process.execPath, [CLI_PATH, ...args], {
          encoding: "utf8",
          env: { ...process.env, HERDR_POCKET_HOME: cliHome, HERDR_POCKET_CU_DIR: cliInstallDir },
        });
      const skillRes = runCliSync(["cu", "skill", "--json"]);
      assert.equal(skillRes.status, 0, skillRes.stderr);
      const skillEnv = JSON.parse(skillRes.stdout) as { data: { upstream: { version: string }; guide: string } };
      assert.equal(skillEnv.data.upstream.version, "0.9.5");
      assert.ok(skillEnv.data.guide.includes("v0.9.5"));

      const devRes = runCliSync(["cu", "devices", "--json"]);
      assert.equal(devRes.status, 0, devRes.stderr);
      const devEnv = JSON.parse(devRes.stdout) as { data: { upstream: { version: string } } };
      assert.equal(devEnv.data.upstream.version, "0.9.5");

      const statusAi = runCliSync(["cu", "status", "--ai"]);
      assert.equal(statusAi.status, 0, statusAi.stderr);
      if (isHostMacArm64) assert.match(statusAi.stdout, /原生 Swift 引擎/);
      assert.match(statusAi.stdout, /自动跟随上游最新/);
      assert.match(statusAi.stdout, /v0\.9\.5/);

      // 2) Reclaim idle outdated MCP session on explicit install while sparing active in-flight session
      const slowMcp = join(tmp, "slow-mcp.mjs");
      const busyStartedPath = join(tmp, "busy-call-started.marker");
      writeFileSync(
        slowMcp,
        `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "opencu", version: "0.9.5" } } }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const delay = msg.params?.arguments?.delayMs ?? 0;
    if (delay > 0) writeFileSync(${JSON.stringify(busyStartedPath)}, "started", "utf8");
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "done" }] } }) + "\\n");
    }, delay);
  }
});
`,
        "utf8",
      );
      const eng = new ComputerUseEngine({
        enableMacEventSock: false,
        spawnOpenCu: () => spawn(process.execPath, [slowMcp], { stdio: ["pipe", "pipe", "pipe"] }),
      });
      try {
        // Session 1 completes immediately -> idle outdated (0.9.5)
        const s1 = await eng.act({ tool: "list_apps", args: {}, agentKey: "dev1/hc:idle" });
        assert.equal(s1.ok, true);
        // Session 2 has an active in-flight call -> MUST be spared!
        const s2Promise = eng.act({ tool: "list_apps", args: { delayMs: 900 }, agentKey: "dev1/hc:busy" });
        await waitUntil(() => existsSync(busyStartedPath));

        // Build 0.9.6 archive and run runComputerUseInstall against eng
        const fixDir = join(tmp, "fix-reclaim");
        mkdirSync(fixDir, { recursive: true });
        const pkg096 = buildNpmTgzFixture(fixDir, "0.9.6");
        const upSrv = createServer((req, res) => {
          if (req.url?.endsWith("/0.9.6")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ version: "0.9.6", dist: { tarball: `http://127.0.0.1:${upPort}/0.9.6.tgz`, integrity: pkg096.integrity } }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(pkg096.buf.length) });
          res.end(pkg096.buf);
        });
        await new Promise<void>((r) => upSrv.listen(0, "127.0.0.1", () => r()));
        const upPort = (upSrv.address() as AddressInfo).port;
        try {
          const instRes = await runComputerUseInstall(
            { version: "0.9.6", force: true, includeAndroid: false, actor: "user" },
            {
              engine: eng,
              runtimeDeps: {
                platform: "darwin",
                arch: "arm64",
                installDir: join(tmp, "managed-reclaim"),
                skipCodesignVerify: true,
                enforceSmokeCheck: true,
                execBin: runCrossPlatformTestBin,
                npmMirrors: [`http://127.0.0.1:${upPort}`],
                fetchJsonFn: async (u) => (await fetch(u)).json(),
              },
            },
          );
          assert.equal(instRes.ok, true);
          assert.equal(instRes.version, "0.9.6");
          assert.match(instRes.note ?? "", /已回收 1 个旧版空闲会话/);
          assert.match(instRes.note ?? "", /已保留 1 个活跃会话/);
          assert.equal(eng.getSession(s1.sessionId), null, "idle outdated session MUST be reclaimed");
          const s2 = await s2Promise;
          assert.equal(s2.ok, true, "active in-flight session MUST finish undisturbed");
        } finally {
          await new Promise<void>((r) => upSrv.close(() => r()));
        }
      } finally {
        await eng.shutdown();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
