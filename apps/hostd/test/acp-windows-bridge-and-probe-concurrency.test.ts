import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, test } from "node:test";
import { Worker } from "node:worker_threads";
import {
  ACP_DEFAULT_LIMITS,
  ACP_HARNESSES,
  AcpAssistantRunner,
  BUILTIN_ACP_BRIDGE_CACHE_DIR_NAME,
  BUILTIN_ACP_BRIDGE_HASH_HEX_LEN,
  WINDOWS_CREATE_PROCESS_MAX_CMDLINE_CHARS,
  materializeBuiltinAcpBridgeScript,
  resolveDefaultProbeConcurrency,
  resolveHarnessExecutable,
  type AcpCommandSpec,
  type AcpHarnessConfig,
} from "../src/acpAssistantRunner.ts";
import { BUILTIN_CLI_ACP_BRIDGE_JS } from "../src/acpBuiltinBridges.ts";

/** Upper bound on total `[bin, ...args]` command-line length for materialized bridges (>8x under Windows 32,767 limit). */
const MAX_MATERIALIZED_SPAWN_CMDLINE_CHARS = 4_096;
/** Concurrent worker count verifying atomic race-free bridge script materialization. */
const CONCURRENT_MATERIALIZE_COUNT = 16;
/** Expected minimum default probe concurrency on low-core Windows hosts. */
const EXPECTED_WIN_LOW_CORE_CONCURRENCY = 2;
/** Mid-core Windows logical CPU sample used to verify linear scaling up to the default cap. */
const WIN_MID_CORE_VCPU = 4;
/** High-core Windows logical CPU sample exceeding `ACP_DEFAULT_LIMITS.maxProbeConcurrency`. */
const WIN_HIGH_CORE_VCPU = 8;
/** Low-core logical CPU sample representing 2-vCPU CI runners. */
const LOW_CORE_VCPU = 2;
/** Single-core logical CPU floor boundary sample. */
const SINGLE_CORE_VCPU = 1;
/** Explicit caller override verifying platform defaults never clobber explicit limits. */
const EXPLICIT_PROBE_CONCURRENCY_OVERRIDE = 3;
/** Number of probe harnesses launched to prove explicit `maxProbeConcurrency` enforcement. */
const OVERRIDE_HARNESS_COUNT = 4;
/** Per-probe initialize delay long enough for all concurrent slots to overlap deterministically. */
const CONCURRENCY_PROBE_DELAY_MS = 300;
/** Generous timeout for real child-process probes in CI environments. */
const E2E_PROBE_TIMEOUT_MS = 5_000;
/** Probe timeout shorter than simulated slow child teardown after an explicit RPC error. */
const AUTH_TEARDOWN_PROBE_TIMEOUT_MS = 400;
/** Simulated child teardown linger after returning AUTH_REQUIRED to trigger timeout during close(). */
const AUTH_TEARDOWN_LINGER_MS = 550;
/** Grace period exceeding `AUTH_TEARDOWN_LINGER_MS` so close() completes cleanly after the linger. */
const AUTH_TEARDOWN_SHUTDOWN_GRACE_MS = 800;
/** Expected POSIX owner-only file permission bits for materialized bridge scripts. */
const POSIX_OWNER_RW_MODE = 0o600;
const POSIX_PERMISSION_MASK = 0o777;

function writeFakeExecutable(dir: string, name: string, jsBody: string): string {
  const jsPath = join(dir, `${name}.mjs`);
  writeFileSync(jsPath, jsBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/usr/bin/env node\nimport ${JSON.stringify(jsPath)};\n`, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

function writeFakeNpmAcpShim(dir: string, name: string, jsBody: string): string {
  const jsPath = join(dir, `${name}.mjs`);
  writeFileSync(jsPath, jsBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(
      cmdPath,
      `@ECHO off\r\nSET "dp0=%~dp0"\r\n"${process.execPath}" "%dp0%\\${name}.mjs" %*\r\n`,
      "utf8",
    );
    return cmdPath;
  }
  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/usr/bin/env node\nimport ${JSON.stringify(jsPath)};\n`, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

function runWorkerMaterialize(runnerModuleUrl: string, baseDir: string): Promise<string> {
  const workerCode = `
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.runnerModuleUrl)
      .then((mod) => {
        const scriptPath = mod.materializeBuiltinAcpBridgeScript(workerData.baseDir);
        parentPort.postMessage({ ok: true, scriptPath });
      })
      .catch((err) => {
        parentPort.postMessage({ ok: false, message: err && err.stack ? err.stack : String(err) });
      });
  `;
  return new Promise((resolvePath, reject) => {
    let settled = false;
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { runnerModuleUrl, baseDir },
    });
    worker.once("message", (msg: { ok: boolean; scriptPath?: string; message?: string }) => {
      settled = true;
      if (msg.ok && msg.scriptPath) resolvePath(msg.scriptPath);
      else reject(new Error(msg.message ?? "worker materialization failed"));
    });
    worker.once("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    worker.once("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`worker exited unexpectedly with code ${code}`));
      }
    });
  });
}

describe("ACP Windows CreateProcessW bridge materialization & low-core probe concurrency", () => {
  test("materialized built-in bridge spawn command line stays far below Windows 32,767-char CreateProcessW limit", () => {
    assert.ok(
      BUILTIN_CLI_ACP_BRIDGE_JS.length > WINDOWS_CREATE_PROCESS_MAX_CMDLINE_CHARS,
      `expected BUILTIN_CLI_ACP_BRIDGE_JS (${BUILTIN_CLI_ACP_BRIDGE_JS.length} chars) to exceed Windows CreateProcessW limit (${WINDOWS_CREATE_PROCESS_MAX_CMDLINE_CHARS})`,
    );

    const dir = mkdtempSync(join(tmpdir(), "hp-win-bridge-cmdline-"));
    try {
      const fakeBins = {
        claude: writeFakeExecutable(dir, "claude", "process.exit(0);\n"),
        codex: writeFakeExecutable(dir, "codex", "process.exit(0);\n"),
        pi: writeFakeExecutable(dir, "pi", "process.exit(0);\n"),
      };
      const env: NodeJS.ProcessEnv = { PATH: dir, HOME: dir };
      const filenameRe = new RegExp(`^builtin-acp-bridge-[0-9a-f]{${BUILTIN_ACP_BRIDGE_HASH_HEX_LEN}}\\.cjs$`);

      for (const harnessId of ["claude", "codex", "pi"] as const) {
        const config = ACP_HARNESSES.find((h) => h.id === harnessId);
        assert.ok(config?.builtinBridge, `expected built-in bridge config for ${harnessId}`);
        const resolved = resolveHarnessExecutable(config, { env }, env);
        assert.ok(resolved, `expected ${harnessId} to resolve via materialized built-in bridge`);
        assert.equal(resolved.bin, process.execPath);
        assert.equal(resolved.args.includes("-e"), false, "must never inline bridge source via -e");
        assert.equal(resolved.args.length, 4);
        assert.match(basename(resolved.args[0]!), filenameRe);
        assert.ok(resolved.args[0]!.includes(BUILTIN_ACP_BRIDGE_CACHE_DIR_NAME));
        assert.equal(resolved.args[1], "--");
        assert.equal(resolved.args[2], config.builtinBridge.kind);
        assert.equal(resolved.args[3], fakeBins[harnessId]);
        assert.deepEqual(resolved.displayArgs, ["(builtin-acp)"]);

        const totalCmdlineChars = [resolved.bin, ...resolved.args].join(" ").length;
        assert.ok(
          totalCmdlineChars < MAX_MATERIALIZED_SPAWN_CMDLINE_CHARS,
          `${harnessId} spawn cmdline (${totalCmdlineChars} chars) must stay under ${MAX_MATERIALIZED_SPAWN_CMDLINE_CHARS}`,
        );
        assert.ok(totalCmdlineChars < WINDOWS_CREATE_PROCESS_MAX_CMDLINE_CHARS);
        assert.equal(readFileSync(resolved.args[0]!, "utf8"), BUILTIN_CLI_ACP_BRIDGE_JS);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("concurrent 16-way materializeBuiltinAcpBridgeScript calls (in-process & multi-thread) produce identical valid .cjs with self-healing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-win-bridge-race-"));
    const expectedBytes = Buffer.from(BUILTIN_CLI_ACP_BRIDGE_JS, "utf8");
    const runnerModuleUrl = new URL("../src/acpAssistantRunner.ts", import.meta.url).href;

    try {
      // 1. In-process 16-way Promise.all against a path containing spaces and "--"
      const spacedBaseDir = join(dir, "cache dir -- with spaces");
      const inProcPaths = await Promise.all(
        Array.from({ length: CONCURRENT_MATERIALIZE_COUNT }, () =>
          Promise.resolve().then(() => materializeBuiltinAcpBridgeScript(spacedBaseDir)),
        ),
      );
      const uniqueInProc = new Set(inProcPaths);
      assert.equal(uniqueInProc.size, 1, "all 16 in-process calls must resolve to the exact same .cjs path");
      const inProcPath = inProcPaths[0]!;
      assert.ok(inProcPath.endsWith(".cjs"));
      assert.equal(readFileSync(inProcPath).equals(expectedBytes), true);
      if (process.platform !== "win32") {
        assert.equal(statSync(inProcPath).mode & POSIX_PERMISSION_MASK, POSIX_OWNER_RW_MODE);
      }
      const inProcCacheEntries = readdirSync(join(spacedBaseDir, BUILTIN_ACP_BRIDGE_CACHE_DIR_NAME));
      assert.deepEqual(inProcCacheEntries, [basename(inProcPath)], "no orphan temp files may remain");

      // 2. True OS-parallel 16-way Worker thread race on a brand-new empty directory
      const workerBaseDir = join(dir, "worker-race");
      const workerPaths = await Promise.all(
        Array.from({ length: CONCURRENT_MATERIALIZE_COUNT }, () => runWorkerMaterialize(runnerModuleUrl, workerBaseDir)),
      );
      const uniqueWorkerPaths = new Set(workerPaths);
      assert.equal(uniqueWorkerPaths.size, 1, "all 16 concurrent worker threads must agree on one .cjs path");
      const workerScriptPath = workerPaths[0]!;
      assert.equal(readFileSync(workerScriptPath).equals(expectedBytes), true);
      const workerCacheEntries = readdirSync(join(workerBaseDir, BUILTIN_ACP_BRIDGE_CACHE_DIR_NAME));
      assert.deepEqual(workerCacheEntries, [basename(workerScriptPath)], "concurrent writers must leave zero orphan .tmp files");

      // 3. Fast-path deletion self-healing
      rmSync(inProcPath, { force: true });
      assert.equal(existsSync(inProcPath), false);
      const healedPath = materializeBuiltinAcpBridgeScript(spacedBaseDir);
      assert.equal(healedPath, inProcPath);
      assert.equal(readFileSync(healedPath).equals(expectedBytes), true);

      // 4. Cold-path same-length corruption recovery
      const corruptBaseDir = join(dir, "corrupt-recovery");
      const corruptCacheDir = join(corruptBaseDir, BUILTIN_ACP_BRIDGE_CACHE_DIR_NAME);
      mkdirSync(corruptCacheDir, { recursive: true });
      const corruptTarget = join(corruptCacheDir, basename(inProcPath));
      writeFileSync(corruptTarget, Buffer.alloc(expectedBytes.length, 0x78));
      const recoveredPath = materializeBuiltinAcpBridgeScript(corruptBaseDir);
      assert.equal(recoveredPath, corruptTarget);
      assert.equal(readFileSync(recoveredPath).equals(expectedBytes), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("built-in claude, codex, and pi bridges execute end-to-end (probe + prompt) via materialized .cjs script", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-win-bridge-e2e-"));
    const codexHome = join(dir, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), 'model = "demo/gpt-bridge-e2e"\n', "utf8");

    writeFakeExecutable(
      dir,
      "claude",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version") || args.includes("-v")) {
        console.log("2.2.0 (Claude Code)");
        process.exit(0);
      }
      const modelIdx = args.indexOf("--model");
      const model = modelIdx >= 0 ? args[modelIdx + 1] : "claude-sonnet-4-6";
      const sidIdx = args.indexOf("--session-id");
      const sid = sidIdx >= 0 ? args[sidIdx + 1] : "claude-cjs-1";
      const prompt = args[args.length - 1] || "";
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "assistant", session_id: sid, message: { content: [{ type: "text", text: "cjs-claude:" + model + ":" + prompt }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: sid, result: "cjs-claude:" + model + ":" + prompt }) + "\\n");
      `,
    );

    writeFakeExecutable(
      dir,
      "codex",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version") || args.includes("-V")) {
        console.log("codex-cli 0.200.0");
        process.exit(0);
      }
      const isResume = args[0] === "exec" && args[1] === "resume";
      const modelIdx = args.indexOf("-m");
      const model = modelIdx >= 0 ? args[modelIdx + 1] : "demo/gpt-bridge-e2e";
      const tid = isResume ? args[2] : "codex-cjs-thread";
      const prompt = args[args.length - 1] || "";
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: tid }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "cjs-codex:" + tid + ":" + model + ":" + prompt } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
      `,
    );

    writeFakeExecutable(
      dir,
      "pi",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version") || args.includes("-v")) {
        console.log("0.70.0");
        process.exit(0);
      }
      const prompt = args[args.length - 1] || "";
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "cjs-pi:" + prompt } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      `,
    );

    const runner = new AcpAssistantRunner({
      env: { PATH: dir, HOME: dir, CODEX_HOME: codexHome },
      harnesses: ACP_HARNESSES.filter((h) => h.id === "claude" || h.id === "codex" || h.id === "pi"),
    });

    try {
      const discovered = await runner.discoverAcpHarnesses({ cwd: dir });
      const byId = new Map(discovered.map((d) => [d.id, d]));

      for (const id of ["claude", "codex", "pi"] as const) {
        const entry = byId.get(id);
        assert.equal(entry?.available, true, `${id} built-in bridge must probe cleanly via .cjs`);
        assert.equal(entry?.probeStatus, "installed");
        assert.deepEqual(entry?.args, ["(builtin-acp)"]);
      }
      assert.ok(byId.get("codex")?.models?.some((m) => m.id === "demo/gpt-bridge-e2e"));

      const claudeRes = await runner.runPromptWithFallback({
        harness: "claude",
        sessionKey: "e2e-claude",
        cwd: dir,
        model: "claude-opus-4-6",
        prompt: "ping-claude",
      });
      assert.equal(claudeRes.ok, true);
      assert.match(claudeRes.text, /cjs-claude:claude-opus-4-6:ping-claude/);

      const codexRes = await runner.runPromptWithFallback({
        harness: "codex",
        sessionKey: "e2e-codex",
        cwd: dir,
        prompt: "ping-codex",
      });
      assert.equal(codexRes.ok, true);
      assert.match(codexRes.text, /cjs-codex:codex-cjs-thread:demo\/gpt-bridge-e2e:ping-codex/);

      const piRes = await runner.runPromptWithFallback({
        harness: "pi",
        sessionKey: "e2e-pi",
        cwd: dir,
        prompt: "ping-pi",
      });
      assert.equal(piRes.ok, true);
      assert.match(piRes.text, /cjs-pi:ping-pi/);
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveDefaultProbeConcurrency scales on Windows, preserves explicit overrides, skips duplicate PATH scans inside probe(), and preserves auth_required across slow teardown", async () => {
    // 1. Platform concurrency scaling matrix
    assert.equal(resolveDefaultProbeConcurrency("win32", LOW_CORE_VCPU), EXPECTED_WIN_LOW_CORE_CONCURRENCY);
    assert.equal(resolveDefaultProbeConcurrency("win32", SINGLE_CORE_VCPU), EXPECTED_WIN_LOW_CORE_CONCURRENCY);
    assert.equal(resolveDefaultProbeConcurrency("win32", WIN_MID_CORE_VCPU), WIN_MID_CORE_VCPU);
    assert.equal(resolveDefaultProbeConcurrency("win32", WIN_HIGH_CORE_VCPU), ACP_DEFAULT_LIMITS.maxProbeConcurrency);
    assert.equal(resolveDefaultProbeConcurrency("darwin", LOW_CORE_VCPU), ACP_DEFAULT_LIMITS.maxProbeConcurrency);
    assert.equal(resolveDefaultProbeConcurrency("linux", LOW_CORE_VCPU), ACP_DEFAULT_LIMITS.maxProbeConcurrency);
    assert.equal(resolveDefaultProbeConcurrency("win32", Number.NaN), EXPECTED_WIN_LOW_CORE_CONCURRENCY);

    // Invalid explicit override still fails closed
    assert.throws(() => new AcpAssistantRunner({ limits: { maxProbeConcurrency: 0 } }), /invalid_request/);

    // 2. Explicit caller override is honored without being overwritten by platform defaults
    const slowPeerJs = `
      const { createInterface } = require("node:readline");
      const delayMs = Number(process.argv[1] || "0");
      createInterface({ input: process.stdin }).on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          setTimeout(() => {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: "slow-peer", version: "1.0.0" },
                agentCapabilities: {},
                models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] },
              },
            }) + "\\n");
          }, delayMs);
        }
      });
    `;
    let activeProbes = 0;
    let peakProbes = 0;
    const liveChildren = new Set<ChildProcessWithoutNullStreams>();
    const overrideRunner = new AcpAssistantRunner({
      harnesses: Array.from({ length: OVERRIDE_HARNESS_COUNT }, (_, idx) => ({
        id: `override-${idx}`,
        command: process.execPath,
        args: ["-e", slowPeerJs, String(CONCURRENCY_PROBE_DELAY_MS)],
      })),
      limits: {
        maxProbeConcurrency: EXPLICIT_PROBE_CONCURRENCY_OVERRIDE,
        probeTimeoutMs: E2E_PROBE_TIMEOUT_MS,
        rpcTimeoutMs: E2E_PROBE_TIMEOUT_MS,
      },
      spawn: (cmd, args, options) => {
        activeProbes += 1;
        peakProbes = Math.max(peakProbes, activeProbes);
        const child = spawn(cmd, args, options);
        liveChildren.add(child);
        child.once("close", () => {
          activeProbes -= 1;
          liveChildren.delete(child);
        });
        return child;
      },
    });
    try {
      const results = await overrideRunner.discoverAcpHarnesses();
      assert.equal(results.length, OVERRIDE_HARNESS_COUNT);
      assert.ok(results.every((r) => r.available && r.probeStatus === "installed"));
      assert.equal(
        peakProbes,
        EXPLICIT_PROBE_CONCURRENCY_OVERRIDE,
        `explicit maxProbeConcurrency=${EXPLICIT_PROBE_CONCURRENCY_OVERRIDE} must be respected exactly`,
      );
    } finally {
      await overrideRunner.close();
      assert.equal(liveChildren.size, 0);
    }

    // 3. Pre-resolved binary reuse skips duplicate PATH & candidate scans inside probe()
    const dir = mkdtempSync(join(tmpdir(), "hp-win-preresolve-"));
    try {
      writeFakeNpmAcpShim(
        dir,
        "alt-acp-peer",
        `
        import { createInterface } from "node:readline";
        createInterface({ input: process.stdin }).on("line", (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: "alt-acp-peer", version: "1.0.0" },
                agentCapabilities: {},
                models: { currentModelId: "demo-m", availableModels: [{ modelId: "demo-m", name: "Demo M" }] },
              },
            }) + "\\n");
          }
        });
        `,
      );

      let pathReads = 0;
      const trackedEnv: NodeJS.ProcessEnv = { HOME: dir };
      Object.defineProperty(trackedEnv, "PATH", {
        enumerable: true,
        get() {
          pathReads += 1;
          return dir;
        },
      });

      let alternateScans = 0;
      const rawAlternates: AcpCommandSpec[] = [{ command: "alt-acp-peer" }];
      const trackedAlternates = new Proxy(rawAlternates, {
        get(target, prop, receiver) {
          if (prop === Symbol.iterator) {
            return () => {
              alternateScans += 1;
              return target[Symbol.iterator]();
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const reuseConfig: AcpHarnessConfig = {
        id: "reuse-harness",
        label: "Reuse Harness",
        command: "definitely-missing-primary-acp",
        alternates: trackedAlternates,
      };
      const reuseRunner = new AcpAssistantRunner({
        env: trackedEnv,
        harnesses: [reuseConfig],
        limits: { probeTimeoutMs: E2E_PROBE_TIMEOUT_MS, rpcTimeoutMs: E2E_PROBE_TIMEOUT_MS },
      });
      try {
        const probed = await reuseRunner.probeHarness("reuse-harness", { cwd: dir });
        assert.equal(probed?.available, true);
        assert.equal(probed?.probeStatus, "installed");
        assert.equal(probed?.command, "alt-acp-peer");
        assert.equal(pathReads, 1, "probe() must read deps.env.PATH exactly once and reuse prepared env in launch()");
        assert.equal(
          alternateScans,
          1,
          "probe() must scan harness candidates once before scheduleProbe() and never re-scan inside launch()",
        );
      } finally {
        await reuseRunner.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 4. Slow process teardown crossing probeTimeoutMs must not overwrite an already-received auth_required reply
    const lingeringAuthPeerJs = `
      const { createInterface } = require("node:readline");
      const lingerMs = Number(process.argv[1] || "0");
      createInterface({ input: process.stdin }).on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: "AUTH_REQUIRED" },
          }) + "\\n");
          setTimeout(() => process.exit(0), lingerMs);
        }
      });
    `;
    const authRunner = new AcpAssistantRunner({
      harnesses: [
        {
          id: "linger-auth",
          command: process.execPath,
          args: ["-e", lingeringAuthPeerJs, String(AUTH_TEARDOWN_LINGER_MS)],
        },
      ],
      limits: {
        probeTimeoutMs: AUTH_TEARDOWN_PROBE_TIMEOUT_MS,
        rpcTimeoutMs: AUTH_TEARDOWN_PROBE_TIMEOUT_MS,
        shutdownGraceMs: AUTH_TEARDOWN_SHUTDOWN_GRACE_MS,
      },
      spawn: (cmd, args, options) => spawn(cmd, args, options),
    });
    try {
      const authInfo = await authRunner.probeHarness("linger-auth");
      assert.equal(authInfo?.available, false);
      assert.equal(authInfo?.authRequired, true);
      assert.equal(authInfo?.probeStatus, "auth_required");
      assert.equal(authInfo?.probeError, "auth_required");
    } finally {
      await authRunner.close();
    }
  });
});
