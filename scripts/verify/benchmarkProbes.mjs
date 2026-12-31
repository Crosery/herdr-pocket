/**
 * Real Execution Probes for the 7-Scenario Benchmark Matrix (S1–S7).
 *
 * Executes actual Node test suites, benchmark scripts, Headless Chromium CDP +
 * Tracing + Memory GC + 4-cell Light/Dark UX probes, and isolated `hostd`
 * runtime probes — never mocks or fabricates pass counts or scores.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  REPO_ROOT,
  WORKSPACE_RESOLVE_HOOK_IMPORT,
  buildWorkspaceTestEnv,
  parseNodeTestSummary,
} from "./lib.mjs";
import { runDesktopChromeProbe } from "./scorecard/chromeProbe.mjs";
import { measureDesktopBundleAssets, measureHostdRuntime } from "./scorecard/runtimeProbes.mjs";

/** Per-suite timeout protecting benchmark runs from stalled subprocesses (120s for real Chromium E2E). */
export const BENCHMARK_SUITE_TIMEOUT_MS = 120_000;
const BENCHMARK_MAX_BUFFER_BYTES = 24 * 1024 * 1024;
const DEFAULT_TRACE_REL = "dist/benchmarks/traces";

/**
 * Extracts real passed/failed/total case counts from either `node --test` TAP/spec
 * summaries or structured standalone benchmark scripts (e.g. `[adaptive-bench] PASS`).
 */
export function parseBenchmarkOutputSummary(output, exitCode, mode = "test") {
  const text = String(output ?? "");
  if (mode !== "script") {
    const summary = parseNodeTestSummary(text);
    if (summary && summary.tests > 0) {
      let cancelled = 0;
      for (const m of text.matchAll(/^\s*(?:ℹ|#)\s+cancelled\s+(\d+)\s*$/gm)) {
        cancelled += Number(m[1]) || 0;
      }
      const failCount = (Number(summary.fail) || 0) + cancelled;
      return {
        totalCases: Number(summary.tests) || 0,
        passedCases: Number(summary.pass) || 0,
        failedCases: failCount,
        parsed: true,
      };
    }
  }

  // Standalone benchmark scripts emit `[tag] PASS ...` / `[tag] FAIL ...` and/or `ALL PASS: X/Y`.
  const passLines = text.match(/^\[\w[\w-]*\]\s+PASS\b/gm)?.length ?? 0;
  const failLines = text.match(/^\[\w[\w-]*\]\s+FAIL\b/gm)?.length ?? 0;
  if (passLines + failLines > 0) {
    return {
      totalCases: passLines + failLines,
      passedCases: passLines,
      failedCases: failLines,
      parsed: true,
    };
  }

  const ratioMatch = /\bALL PASS:\s*(\d+)\s*\/\s*(\d+)\b/i.exec(text);
  if (ratioMatch) {
    const passed = Number(ratioMatch[1]);
    const total = Number(ratioMatch[2]);
    return {
      totalCases: total,
      passedCases: passed,
      failedCases: Math.max(0, total - passed),
      parsed: true,
    };
  }

  return {
    totalCases: 1,
    passedCases: exitCode === 0 ? 1 : 0,
    failedCases: exitCode === 0 ? 0 : 1,
    parsed: false,
  };
}

/**
 * Extracts a concise single-line failure diagnostic from subprocess output.
 */
function extractFailureHint(stdout, stderr, errMsg) {
  if (errMsg) return String(errMsg).trim().slice(0, 180);
  const combined = `${stderr ?? ""}\n${stdout ?? ""}`;
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^[✔ℹ▶]/.test(l));
  const hit =
    lines.find((l) => /(?:AssertionError|TypeError|ReferenceError|^Error:|^✖\s|^not ok\b|^\[\w[\w-]*\]\s+FAIL\b)/i.test(l)) ??
    lines[lines.length - 1] ??
    "";
  return hit.slice(0, 180);
}

/**
 * Executes a single real benchmark test suite or standalone script check.
 */
export function runScenarioSuiteCheck(rootDir, checkSpec) {
  const absFile = resolve(rootDir, checkSpec.file);
  if (!existsSync(absFile)) {
    if (checkSpec.optionalUntilMerged) {
      return {
        id: checkSpec.id,
        title: checkSpec.title,
        file: checkSpec.file,
        pendingOptional: true,
        ok: true,
        passedCases: 0,
        failedCases: 0,
        totalCases: 0,
        durationMs: 0,
        exitCode: 0,
        errorSummary: "",
      };
    }
    return {
      id: checkSpec.id,
      title: checkSpec.title,
      file: checkSpec.file,
      pendingOptional: false,
      ok: false,
      passedCases: 0,
      failedCases: 1,
      totalCases: 1,
      durationMs: 0,
      exitCode: -1,
      errorSummary: `基准测试文件缺失: ${checkSpec.file}`,
    };
  }

  const nodeArgs = [
    "--import",
    WORKSPACE_RESOLVE_HOOK_IMPORT,
    "--experimental-strip-types",
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
  ];
  if (checkSpec.mode === "script") {
    nodeArgs.push(absFile);
  } else {
    nodeArgs.push("--test", "--test-concurrency=2");
    if (checkSpec.testNamePattern) {
      nodeArgs.push("--test-name-pattern", checkSpec.testNamePattern);
    }
    nodeArgs.push(absFile);
  }

  const t0 = performance.now();
  const proc = spawnSync(process.execPath, nodeArgs, {
    cwd: rootDir,
    env: buildWorkspaceTestEnv(process.env, rootDir),
    encoding: "utf8",
    timeout: checkSpec.timeoutMs ?? BENCHMARK_SUITE_TIMEOUT_MS,
    maxBuffer: BENCHMARK_MAX_BUFFER_BYTES,
  });
  const durationMs = Math.round(performance.now() - t0);
  const combined = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`;
  const parsed = parseBenchmarkOutputSummary(combined, proc.status, checkSpec.mode);
  const ok =
    proc.status === 0 &&
    !proc.error &&
    !proc.signal &&
    parsed.failedCases === 0 &&
    parsed.totalCases > 0 &&
    parsed.passedCases === parsed.totalCases;

  return {
    id: checkSpec.id,
    title: checkSpec.title,
    file: checkSpec.file,
    pendingOptional: false,
    ok,
    passedCases: parsed.passedCases,
    failedCases: parsed.failedCases,
    totalCases: parsed.totalCases,
    durationMs,
    exitCode: proc.status ?? (proc.signal ? -2 : -1),
    errorSummary: ok ? "" : extractFailureHint(proc.stdout, proc.stderr, proc.error?.message),
    rawOutput: ok ? "" : combined.slice(-4000),
  };
}

/**
 * Executes the real S6 probe:
 *   - Desktop compiled bundle gzip + lazy ratio (`apps/desktop/dist`)
 *   - Isolated `hostd` process idle RSS + idle/load event-loop P99 lag
 *   - Real Headless Chromium CDP: Chrome Tracing + Memory GC delta + 4-cell
 *     Wide/Narrow x Light/Dark 0-clip 0-`elementFromPoint`-occlusion UX matrix
 *   - Real desktop switch/media hotpath regression suite
 */
export async function runS6RuntimeProbe(rootDir = REPO_ROOT, spec, options = {}) {
  if (options.skipBrowser) {
    return {
      skipped: true,
      skipReason: "显式传入 --skip-s6-browser（按 0 分计入总分，封顶 Grade C，绝不归一化虚高）",
      durationMs: 0,
    };
  }

  const t0 = performance.now();
  const distDir = options.distDir
    ? resolve(rootDir, options.distDir)
    : join(rootDir, "apps", "desktop", "dist");
  const traceDir = resolve(rootDir, options.traceDir ?? DEFAULT_TRACE_REL);

  const bundleAssets = measureDesktopBundleAssets(distDir);
  const hostdRuntime = measureHostdRuntime(rootDir);
  const chromeResult = await runDesktopChromeProbe({
    distDir,
    traceDir,
    version: options.version ?? "bench",
    chromePath: options.chromePath,
  });
  const probeDurationMs = Math.round(performance.now() - t0);

  let perfSuiteCheck = null;
  const firstCheck = spec?.checks?.[0];
  if (firstCheck && chromeResult.available) {
    perfSuiteCheck = runScenarioSuiteCheck(rootDir, firstCheck);
  }

  const totalDurationMs = Math.round(performance.now() - t0);
  return {
    skipped: false,
    chromeResult,
    hostdRuntime,
    bundleAssets,
    perfSuiteCheck,
    probeDurationMs,
    durationMs: totalDurationMs,
  };
}
