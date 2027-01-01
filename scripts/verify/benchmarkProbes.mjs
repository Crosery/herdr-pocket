/**
 * Real Execution Probes for the 7-Scenario Benchmark Matrix (S1–S7).
 *
 * Executes actual Node test suites, benchmark scripts, Headless Chromium CDP +
 * Tracing + Memory GC + 4-cell Light/Dark UX probes, and isolated `hostd`
 * runtime probes — never mocks or fabricates pass counts or scores.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import {
  REPO_ROOT,
  WORKSPACE_RESOLVE_HOOK_IMPORT,
  buildWorkspaceTestEnv,
  toNodeImportSpecifier,
} from "./lib.mjs";
import { collectSuiteEvidence } from "./quality/suite-evidence.mjs";
import { runDesktopChromeProbe } from "./scorecard/chromeProbe.mjs";
import { measureDesktopBundleAssets, measureHostdRuntime } from "./scorecard/runtimeProbes.mjs";

export { parseBenchmarkOutputSummary } from "./quality/suite-evidence.mjs";

/** Per-suite timeout protecting benchmark runs from stalled subprocesses (120s for real Chromium E2E). */
export const BENCHMARK_SUITE_TIMEOUT_MS = 120_000;
const BENCHMARK_MAX_BUFFER_BYTES = 24 * 1024 * 1024;
const DEFAULT_TRACE_REL = "dist/benchmarks/traces";

const SUITE_REPORTER = new URL("./quality/suite-reporter.mjs", import.meta.url).href;

/**
 * Executes a single real benchmark test suite or standalone script check.
 */
export function runScenarioSuiteCheck(rootDir, checkSpec) {
  const absFile = resolve(rootDir, checkSpec.file);
  if (!existsSync(absFile)) {
    if (checkSpec.optionalUntilMerged && !checkSpec.minimumCases) {
      return {
        id: checkSpec.id,
        title: checkSpec.title,
        file: checkSpec.file,
        pendingOptional: true,
        cases: [],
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
      cases: [],
      failedCases: 0,
      totalCases: 0,
      incomplete: true,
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
    // Match package CI and the regression runner. Resolve each revision's own
    // loader so the reference cannot accidentally execute candidate modules.
    if (relative(rootDir, absFile).split(sep).join("/").startsWith("apps/desktop/test/")) {
      nodeArgs.push("--import", toNodeImportSpecifier("./apps/desktop/test/_loader.mjs", rootDir));
    }
    nodeArgs.push("--test", "--test-concurrency=2", "--test-reporter", SUITE_REPORTER);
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
  const evidence = collectSuiteEvidence(checkSpec, proc, relative(rootDir, absFile).split(sep).join("/"));
  return {
    ...evidence,
    title: checkSpec.title,
    pendingOptional: false,
    durationMs,
    exitCode: proc.status ?? (proc.signal ? -2 : -1),
    rawOutput: evidence.ok ? "" : evidence.errorSummary,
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
