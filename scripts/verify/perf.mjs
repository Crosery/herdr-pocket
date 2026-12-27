#!/usr/bin/env node
/**
 * Quantitative performance & latency benchmark runner.
 *
 * Executes the hermetic, deterministic performance benchmark suite
 * (`tests/bugs/perf-latency-bugs.test.ts`), extracts structured metrics
 * (`p50`, `p95`, `p99`, `max`, RPC counts, event-loop delay) emitted by
 * each scenario, and prints an aligned Baseline/Measured vs Target Budget table.
 *
 * Uses Node.js built-ins only (zero external dependencies).
 *
 * Usage:
 *   node scripts/verify/perf.mjs [options]
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { evaluateEvidence, verifyBudgetChange } from "./perf-proof.mjs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import {
  REPO_ROOT,
  WORKSPACE_RESOLVE_HOOK_IMPORT,
  buildWorkspaceTestEnv,
  formatDuration,
  formatTable,
  isDirectRun,
  normalizeCliArgs,
  parseNodeTestSummary,
} from "./lib.mjs";

const PERF_SUITE_REL = "tests/bugs/perf-latency-bugs.test.ts";
const PORTAL_BENCH_SUITE_REL = "tests/simulation/portal-lowlatency-perf-bench.test.ts";
const PERF_MARKER = "__PERF_RESULT__:";

const USAGE = `Usage: node scripts/verify/perf.mjs [options]

Runs deterministic end-to-end and component performance benchmarks
(${PERF_SUITE_REL}) and compares measured metrics against strict budgets.

Options:
  --report-only       Capture and display baseline metrics table and exit 0
                      even when performance budgets currently fail
  --suite <name>      Suite to run: all (default), bugs, or portal
  --base-budgets <path> Reject removed metrics or weaker limits against a base revision
  --filter <pattern>  Run only matching scenario(s) (forwarded to --test-name-pattern)
  --json              Emit machine-readable JSON benchmark report to stdout
  -h, --help          Show this help message
`;

/**
 * Extracts structured `__PERF_RESULT__:<json>` records from Node TAP output.
 */
export function parsePerfResults(output) {
  const scenarios = [];
  if (!output) return scenarios;
  const lines = String(output).split(/\r?\n/);
  for (const rawLine of lines) {
    const idx = rawLine.indexOf(PERF_MARKER);
    if (idx < 0) continue;
    const jsonText = rawLine.slice(idx + PERF_MARKER.length).trim();
    if (!jsonText) continue;
    try {
      const parsed = JSON.parse(jsonText);
      if (parsed && typeof parsed.id === "string" && Array.isArray(parsed.metrics)) {
        scenarios.push(parsed);
      }
    } catch {
      // ignore malformed diagnostic lines
    }
  }
  return scenarios;
}

function formatMeasured(value, unit) {
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value ?? "-");
  const formatted = Number.isInteger(value) ? String(value) : value.toFixed(2);
  if (unit === "ms") return `${formatted}ms`;
  if (unit === "KB/s") return `${formatted} KB/s`;
  return unit ? `${formatted} ${unit}` : formatted;
}

export function runPerfBenchmarks(options = {}) {
  const { reportOnly = false, json = false, filter = "", suite = "all" } = options;
  const suites = [];
  if (suite === "all" || suite === "bugs") {
    const suiteAbs = join(REPO_ROOT, PERF_SUITE_REL);
    if (!existsSync(suiteAbs)) {
      throw new Error(`Performance suite not found: ${PERF_SUITE_REL}`);
    }
    suites.push(PERF_SUITE_REL);
  }
  if (suite === "all" || suite === "portal") {
    if (!existsSync(join(REPO_ROOT, PORTAL_BENCH_SUITE_REL))) {
      throw new Error("Performance suite not found: " + PORTAL_BENCH_SUITE_REL);
    }
    suites.push(PORTAL_BENCH_SUITE_REL);
  }
  if (suites.length === 0) {
    throw new Error(`Unknown or missing performance suite: ${suite}`);
  }
  const nodeArgs = ["--import", WORKSPACE_RESOLVE_HOOK_IMPORT, "--test", "--test-concurrency=1", "--test-reporter=tap"];
  if (filter) {
    nodeArgs.push("--test-name-pattern", filter);
  }
  nodeArgs.push(...suites);

  const started = performance.now();
  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: REPO_ROOT,
    env: buildWorkspaceTestEnv(),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const durationMs = Math.round(performance.now() - started);

  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  const testSummary = parseNodeTestSummary(combined);
  const scenarios = parsePerfResults(combined);
  const rawExit = typeof res.status === "number" ? res.status : 1;

  const { metrics: flatMetrics, gaps } = evaluateEvidence({
    scenarios, suite, filtered: Boolean(filter), summary: testSummary,
    markers: combined.split(PERF_MARKER).length - 1,
  });
  const passedMetrics = flatMetrics.filter((m) => m.pass).length;
  const failedMetrics = flatMetrics.length - passedMetrics;
  const suiteExecuted = Boolean(!res.error && !res.signal && !gaps.length && flatMetrics.length > 0);
  const allBudgetsPass = suiteExecuted && rawExit === 0 && testSummary?.fail === 0 && failedMetrics === 0;
  const ok = reportOnly ? suiteExecuted : allBudgetsPass;
  const exitCode = ok ? 0 : 1;

  const report = {
    suite: "verify:perf",
    file: PERF_SUITE_REL,
    mode: reportOnly ? "report-only" : "strict-gate",
    ok,
    allBudgetsPass,
    exitCode,
    durationMs,
    gaps,
    testSummary: testSummary ?? { tests: 0, pass: 0, fail: 0, skipped: 0 },
    counts: {
      scenarios: scenarios.length,
      metricsTotal: flatMetrics.length,
      metricsPass: passedMetrics,
      metricsFail: failedMetrics,
    },
    scenarios,
    ...(res.error ? { error: res.error.message } : {}),
    ...(res.signal ? { signal: res.signal } : {}),
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report;
  }

  process.stdout.write(
    `=== Herdr Pocket Performance Benchmarks (${reportOnly ? "Baseline Report" : "Budget Gate"}) ===\n`,
  );

  for (const gap of gaps) process.stderr.write("ERROR: " + gap + "\n");
  if (flatMetrics.length > 0) {
    const rows = flatMetrics.map((m) => [
      m.scenario,
      m.metric,
      formatMeasured(m.measured, m.unit),
      m.budget,
      m.pass ? "PASS" : "FAIL",
    ]);
    process.stdout.write(
      `${formatTable(
        ["Scenario", "Metric", "Measured", "Target Budget", "Status"],
        rows,
        ["left", "left", "right", "left", "left"],
      )}\n`,
    );
  } else {
    process.stderr.write("ERROR: No benchmark metrics were captured.\n");
    if (res.stderr) process.stderr.write(`${res.stderr}\n`);
  }

  const summaryTests = testSummary
    ? `${testSummary.pass}/${testSummary.tests} test case(s) within budget (${testSummary.fail} failing)`
    : "unknown test summary";
  const verdict = allBudgetsPass
    ? "PASS"
    : reportOnly && suiteExecuted
      ? "REPORTED (baseline violations present)"
      : "FAIL";

  process.stdout.write(
    `\nPerf Result: ${verdict} — ${passedMetrics}/${flatMetrics.length} metrics within budget across ${scenarios.length} scenarios (${summaryTests}) in ${formatDuration(durationMs)}\n`,
  );

  return report;
}

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgs(),
      allowPositionals: false,
      options: {
        "report-only": { type: "boolean", default: false },
        suite: { type: "string", default: "all" },
        "base-budgets": { type: "string" },
        filter: { type: "string", default: "" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    process.stderr.write(`ERROR: ${err.message}\n\n${USAGE}`);
    process.exit(2);
  }

  const { values } = parsed;
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  try {
    if (values["base-budgets"]) verifyBudgetChange(JSON.parse(readFileSync(values["base-budgets"], "utf8")));
    const report = runPerfBenchmarks({
      reportOnly: values["report-only"],
      suite: values.suite,
      filter: values.filter,
      json: values.json,
    });
    process.exit(report.exitCode);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (values.json) {
      process.stdout.write(
        `${JSON.stringify({ suite: "verify:perf", ok: false, exitCode: 1, error: msg }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`[perf] ERROR: ${msg}\n`);
    }
    process.exit(1);
  }
}

if (isDirectRun(import.meta.url)) {
  main();
}
