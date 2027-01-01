// Each worker runs from the revision under measurement. No command-line path
// accepts an existing scorecard or a "passed" result as input.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runScenarioBenchmarkMatrix } from "../run-benchmarks.mjs";
import { REPO_ROOT, isDirectRun } from "../lib.mjs";
import { evaluateD4DesignAndBrand, evaluateD5Architecture } from "../scorecard/evaluators.mjs";
import { auditDesignAndBrand, auditArchitectureHealth } from "../scorecard/staticAudits.mjs";
import { measureArchitecture } from "./architecture.mjs";
import { runRegressions } from "./regressions.mjs";
import { measureRelay } from "./relay-sample.mjs";
import { measureJourney } from "./ux-journey.mjs";
import { BENCHMARK_SUITE_TIMEOUT_MS } from "../benchmarkProbes.mjs";

async function collect(out) {
  const { report } = await runScenarioBenchmarkMatrix({
    noPersist: true, quiet: true, traceDir: join(out, "traces"), ignoreHistory: true,
  });
  const journey = await measureJourney(REPO_ROOT);
  const graph = measureArchitecture(REPO_ROOT);
  const design = auditDesignAndBrand(REPO_ROOT, report.scenarios.find(s => s.id === "S6")?.metrics?.themeTokens);
  const structure = auditArchitectureHealth();
  const audits = {
    design: evaluateD4DesignAndBrand(design), structure: evaluateD5Architecture(structure),
    sources: design.scannedUiFiles, hygiene: structure.hygieneChecks,
    monoliths: structure.monolithCount, excessLines: structure.totalExcessLines, top: structure.topMonoliths,
  };
  // Do not persist arbitrary stdout/error dumps from tests.
  for (const sc of report.scenarios) for (const check of sc.checks) delete check.rawOutput;
  return { report, graph, journey, audits };
}

function perf() {
  const run = spawnSync(process.execPath, ["scripts/verify/perf.mjs", "--json"], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: BENCHMARK_SUITE_TIMEOUT_MS,
  });
  try {
    const data = JSON.parse(run.stdout);
    return { ...data, processExit: run.status };
  } catch {
    return { processExit: run.status, error: run.error?.code ?? "missing performance results" };
  }
}

if (isDirectRun(import.meta.url)) {
  const [phase, out, ...added] = process.argv.slice(2);
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const data = phase === "probe" ? await collect(out)
    : phase === "regression" ? await runRegressions(msg => console.log("[regression]", msg), added)
    : phase.startsWith("perf-") ? { ...perf(), relay: await measureRelay() } : null;
  if (!data) throw new Error("Unknown benchmark phase");
  writeFileSync(join(out, phase + ".json"), JSON.stringify({
    startedAt, durationMs: Math.round(performance.now() - t0), data,
  }) + "\n", { flag: "wx" });
}
