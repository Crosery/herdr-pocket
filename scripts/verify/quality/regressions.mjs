import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, buildBugTestNodeArgs, buildWorkspaceTestEnv, collectBugLedger } from "../lib.mjs";
import { packageTest, promotedTests } from "./policy.mjs";
import { DOMAIN_CONTRACT_SUITES } from "../scorecard/staticAudits.mjs";
import { fileUsesBrowserTestRuntime } from "../run-desktop-ci-shard.mjs";
import { BENCHMARK_SUITE_TIMEOUT_MS } from "../benchmarkProbes.mjs";

// Preserve the four backend roundtrips which predate S1–S7. Use controlled
// processes, temporary stores and loopback, never a maintainer's live agent.
const roundtrips = ["project-progress", "acp-recovery", "room-live", "image-delivery"]
  .map(name => "scripts/verify/bench-v0346b19-" + name + ".mjs");
const critical = [
  "apps/mobile/test/t081-mobile-done-and-project-locator.test.ts",
  "apps/hostd/test/t081-hc-done-completion-meta.test.ts",
  "apps/desktop/test/t081-h5-done-and-project-locator.test.ts",
  "apps/mobile/test/b32-mobile-chatui-blank.test.ts",
  "apps/mobile/test/b32-mobile-chat-send-sticky.test.ts",
  "apps/desktop/test/b32-chatui-send-vanish-and-jank.test.ts",
  "apps/hostd/test/b32-hostd-transient-auto-resume.test.ts",
  "apps/hostd/test/b32-sync-disconnect-log-sweep.test.ts",
  "apps/hostd/test/b32-legacy-updater-self-heal.test.ts",
  "apps/mobile/test/b32-rebrand-update-channel.test.ts",
  "packages/protocol/test/b32-rebrand-assets-compat.test.ts",
  "packages/update/test/b32-rebrand-dual-read.test.ts",
];
const performanceFiles = new Set([
  "tests/bugs/perf-latency-bugs.test.ts",
  "tests/simulation/portal-lowlatency-perf-bench.test.ts",
]);

function discover(group) {
  const dir = "tests/" + group;
  return readdirSync(join(REPO_ROOT, dir), { recursive: true })
    .filter(name => /\.test\.(?:[cm]?[jt]s|tsx)$/.test(name))
    .map(name => dir + "/" + name.replaceAll("\\", "/")).sort();
}

export function regressionPlan(added = []) {
  // New package tests on the candidate are compulsory as well as the fixed
  // critical paths. Additional passes cannot earn extra points.
  const newTests = [...promotedTests(REPO_ROOT), ...added.filter(packageTest)];
  const groups = { roundtrips, critical: [...new Set([...critical, ...newTests])] };
  for (const id of ["bugs", "contracts", "simulation", "e2e"]) {
    groups[id] = discover(id).filter(file => !performanceFiles.has(file));
  }
  groups.boundaries = DOMAIN_CONTRACT_SUITES.map(s => s.file).filter(file => !groups.contracts.includes(file));
  return groups;
}

export function readEvents(raw, exitCode, file) {
  const { cases, worker, runner, errors } = JSON.parse(raw);
  const passed = cases.filter(c => c.status === "passed").length;
  const complete = cases.length > 0 && new Set(cases.map(c => c.name)).size === cases.length && [worker, runner].every(c => c?.tests === cases.length &&
    c.passed === passed && c.passed + c.failed === c.tests && !c.cancelled && !c.skipped && !c.todo) &&
    cases.every(c => (!file || file === c.file) && c.name && c.line > 0 && Number.isFinite(c.durationMs) && c.durationMs >= 0);
  return {
    ok: complete && !errors.length && exitCode === 0 && passed === cases.length,
    complete, counts: runner, cases,
  };
}

// A timeout can leave an empty or truncated event stream. Preserve the
// parent process evidence instead of replacing it with a generic parse error.
export function finishRegression(result, stdout, termination) {
  let evidence;
  try {
    evidence = readEvents(stdout, result.exitCode, result.file);
  } catch {
    return { ...result, ok: false, complete: false, cases: [], error: termination || "invalid event stream" };
  }
  if (termination) return { ...result, ...evidence, ok: false, complete: false, error: termination };
  return { ...result, ...evidence };
}

export async function runRegressionFile(file, loader) {
  const args = buildBugTestNodeArgs({ file, loader });
  args.splice(-1, 0, "--test-reporter=" + new URL("./suite-reporter.mjs", import.meta.url).href);
  const start = performance.now();
  const proc = await new Promise(resolve => execFile(process.execPath, args, {
    cwd: REPO_ROOT, env: buildWorkspaceTestEnv(), encoding: "utf8", timeout: BENCHMARK_SUITE_TIMEOUT_MS,
  }, (error, stdout) => resolve({
    stdout, status: error ? error.code ?? null : 0, signal: error?.signal,
    killed: error?.killed, code: typeof error?.code === "string" ? error.code : undefined,
  })));
  const result = { file, durationMs: Math.round(performance.now() - start), exitCode: proc.status };
  const timeout = proc.killed && proc.signal === "SIGTERM" && result.durationMs >= BENCHMARK_SUITE_TIMEOUT_MS;
  return finishRegression(result, proc.stdout ?? "", timeout ? "timeout" : proc.code ?? proc.signal);
}

// Preserve the manifest order in the report. Never overlap browser workers:
// parallel cold Chromium/Vite launches have exhausted the same suite deadline.
export async function runRegressionBatch(files, run, exclusive) {
  const results = new Array(files.length);
  const serial = [], ordinary = [];
  for (const [index, file] of files.entries()) {
    (exclusive(file) ? serial : ordinary).push(index);
  }
  const queue = ordinary.values();
  async function drain(indices) {
    for (const index of indices) results[index] = await run(files[index]);
  }
  // Retain the existing CI pool size for the non-browser queue.
  await Promise.all([drain(queue), drain(queue)]);
  await drain(serial);
  return results;
}

export async function runRegressions(progress = () => {}, added = []) {
  const loaders = new Map(collectBugLedger().entries.map(e => [e.file, e.loader]));
  const groups = {};
  const cache = new Map();
  const exclusive = file => fileUsesBrowserTestRuntime(join(REPO_ROOT, file), REPO_ROOT, cache);
  for (const [id, files] of Object.entries(regressionPlan(added))) {
    const runs = await runRegressionBatch(files, async file => {
      // The cross-platform ledger also imports the desktop image parser.
      const needsDesktop = file.startsWith("apps/desktop/test/") ||
        file === "tests/bugs/v0313-range-media-filter-bugs.test.ts";
      const loader = needsDesktop ? "./apps/desktop/test/_loader.mjs" : loaders.get(file);
      const run = await runRegressionFile(file, loader);
      if (!run.ok) progress("FAIL " + file + " " + (run.error || JSON.stringify(run.counts) || "no evidence"));
      return run;
    }, exclusive);
    groups[id] = runs;
    progress(id + ": " + runs.filter(r => r.ok).length + "/" + files.length + " files");
  }
  return groups;
}
