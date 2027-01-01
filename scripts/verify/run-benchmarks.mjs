#!/usr/bin/env node
/**
 * Unified 7-Scenario Real Product Benchmark Runner (`pnpm verify:benchmark`).
 *
 * Executes all 7 real product scenarios (`S1`–`S7`, weights sum to 100%, zero
 * score fabrication, zero missing-dimension normalization):
 *   - S1 (20%): 主助理全软件自操作与自扩展
 *   - S2 (12%): 飞书通道与纯文本/身份鉴权
 *   - S3 (15%): 浏览器空间与复杂动态网页
 *   - S4 (15%): 桌面操控与 20+ 步长链路深度执行
 *   - S5 (13%): 统一双层记忆（=备忘录）FTS5 召回与去重
 *   - S6 (13%): 性能、内存与明暗双主题零遮挡/零裁切
 *   - S7 (12%): 拟人度与反 AI 腔（CharacterEval + EQ-Bench Anti-Slop）
 *
 * Usage:
 *   node scripts/verify/run-benchmarks.mjs
 *   node scripts/verify/run-benchmarks.mjs --json dist/benchmarks/latest.json
 *   node scripts/verify/run-benchmarks.mjs --only S1,S2 --no-persist
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { runS6RuntimeProbe, runScenarioSuiteCheck } from "./benchmarkProbes.mjs";
import {
  DEFAULT_HISTORY_REL,
  DEFAULT_LATEST_REL,
  SCENARIO_SPECS,
  assembleScenarioBenchmarkReport,
  compareScenarioReports,
  evaluateS6PerformanceAndUxScenario,
  evaluateTestBackedScenario,
  loadPreviousScenarioBenchmark,
  recordScenarioBenchmarkHistory,
  renderScenarioHtmlSection,
  renderScenarioMarkdownTable,
  writeLatestScenarioBenchmark,
} from "./benchmarkScenarios.mjs";
import { REPO_ROOT, isDirectRun, normalizeCliArgs, runGit } from "./lib.mjs";

const USAGE = `Usage: node scripts/verify/run-benchmarks.mjs [options]

Rebuilds the previous release and candidate, executes paired quality probes
and persists a unique evidence directory in dist/benchmarks/runs/. The legacy
S1–S7 matrix is available separately for diagnostics via --scenarios-only.

Options:
  --json <path>           Write full structured benchmark JSON to <path>
  --latest <path>         Legacy option for diagnostics only
  --history <path>        Diagnostic scenario history to compare (not release evidence)
  --markdown <path>       Write Markdown score table to <path>
  --html-fragment <path>  Write self-contained HTML <section> table to <path>
  --scenarios-only        Diagnostic S1–S7 run, no release comparison or gate
  --only <S1,S2,...>      Run only selected scenarios (others marked skipped, incomplete=true, Grade capped C)
  --skip-s6-browser       Skip S6 Headless Chromium probe (marks S6 skipped, incomplete=true, Grade capped C)
  --dist-dir <dir>        Desktop dist directory for S6 Chromium probe (default: apps/desktop/dist)
  --chrome <path>         Explicit Chrome/Chromium binary path
  --version <ver>         Override version label (default: v<package.json version>)
  --no-persist            Do not replace dist/benchmarks/latest.json; raw evidence is retained
  --allow-incomplete      Do not exit non-zero solely because scenarios were skipped via --only/--skip-s6-browser
  --quiet                 Suppress stdout progress and Markdown table
  -h, --help              Show this help message
`;

function detectRepoMetadata(rootDir = REPO_ROOT, versionOverride = "") {
  const pkgPath = join(rootDir, "package.json");
  let pkgVersion = "0.0.0";
  if (existsSync(pkgPath)) {
    try {
      pkgVersion = JSON.parse(readFileSync(pkgPath, "utf8")).version || pkgVersion;
    } catch {
      // keep default
    }
  }
  const version = versionOverride
    ? versionOverride.startsWith("v")
      ? versionOverride
      : `v${versionOverride}`
    : `v${pkgVersion}`;
  const rev = runGit(["rev-parse", "HEAD"], { cwd: rootDir });
  const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: rootDir });
  return {
    version,
    commit: rev.ok ? rev.stdout.trim() : "unknown",
    branch: branch.ok ? branch.stdout.trim() : "unknown",
  };
}

function parseOnlySet(raw) {
  if (!raw || !String(raw).trim()) return null;
  const ids = String(raw)
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  return ids.length > 0 ? new Set(ids) : null;
}

/**
 * Programmatic runner for the 7-scenario benchmark matrix.
 */
export async function runScenarioBenchmarkMatrix(options = {}) {
  const rootDir = resolve(options.rootDir ?? REPO_ROOT);
  const onlySet = options.onlyIds ? new Set(options.onlyIds.map((s) => s.toUpperCase())) : null;
  const quiet = Boolean(options.quiet);
  const meta = detectRepoMetadata(rootDir, options.version ?? "");
  const startedAt = new Date().toISOString();
  const tStart = performance.now();

  const evaluatedScenarios = [];

  for (const spec of SCENARIO_SPECS) {
    if (onlySet && !onlySet.has(spec.id)) {
      const skipped =
        spec.kind === "runtime-probe"
          ? evaluateS6PerformanceAndUxScenario(spec, {
              skipped: true,
              skipReason: `未包含在 --only 列表中（按 0 分计入总分，封顶 Grade C）`,
            })
          : evaluateTestBackedScenario(spec, [], {
              skipped: true,
              skipReason: `未包含在 --only 列表中（按 0 分计入总分，封顶 Grade C）`,
            });
      evaluatedScenarios.push(skipped);
      if (!quiet) {
        console.log(`[benchmark] SKIP  ${spec.id} (0ms) — ${spec.title}`);
      }
      continue;
    }

    let result;
    if (spec.kind === "runtime-probe") {
      const probeInput = await runS6RuntimeProbe(rootDir, spec, {
        skipBrowser: Boolean(options.skipS6Browser),
        distDir: options.distDir,
        chromePath: options.chromePath,
        traceDir: options.traceDir,
        version: meta.version,
      });
      result = evaluateS6PerformanceAndUxScenario(spec, probeInput);
    } else {
      const checkResults = spec.checks.map((check) => runScenarioSuiteCheck(rootDir, check));
      result = evaluateTestBackedScenario(spec, checkResults);
    }

    evaluatedScenarios.push(result);
    if (!quiet) {
      const tag = result.status === "skipped" ? "SKIP" : result.ok ? "PASS" : "FAIL";
      const scoreText = typeof result.score === "number" ? `${result.score.toFixed(1)} (${result.grade})` : "N/A";
      console.log(
        `[benchmark] ${tag}  ${result.id} ${scoreText} [${result.passedCases}/${result.totalCases}] (${result.durationMs}ms) — ${result.title}`,
      );
      if (!result.ok && result.status === "measured") {
        for (const c of result.checks ?? []) {
          if (!c.ok && c.rawOutput) {
            console.error(`--- ${result.id}/${c.id} failure tail ---\n${c.rawOutput}`);
          }
        }
      }
    }
  }

  const finishedAt = new Date().toISOString();
  const durationMs = Math.round(performance.now() - tStart);
  const historyPath = resolve(rootDir, options.historyPath ?? DEFAULT_HISTORY_REL);
  const previous = options.ignoreHistory ? null : loadPreviousScenarioBenchmark(historyPath, meta.commit);

  const prelimReport = assembleScenarioBenchmarkReport({
    version: meta.version,
    commit: meta.commit,
    branch: meta.branch,
    startedAt,
    finishedAt,
    durationMs,
    scenarios: evaluatedScenarios,
  });
  const comparison = previous ? compareScenarioReports(prelimReport, previous) : null;
  const report = {
    ...prelimReport,
    comparison,
  };
  const markdownTable = renderScenarioMarkdownTable(report, comparison);
  report.markdownTable = markdownTable;

  if (!options.noPersist) {
    const latestPath = resolve(rootDir, options.latestPath ?? DEFAULT_LATEST_REL);
    writeLatestScenarioBenchmark(latestPath, report);
    recordScenarioBenchmarkHistory(historyPath, report);
  }

  return { report, markdownTable };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgs(),
      allowPositionals: false,
      options: {
        json: { type: "string" },
        latest: { type: "string" },
        history: { type: "string" },
        markdown: { type: "string" },
        "html-fragment": { type: "string" },
        "scenarios-only": { type: "boolean" },
        only: { type: "string" },
        "skip-s6-browser": { type: "boolean", default: false },
        "dist-dir": { type: "string" },
        chrome: { type: "string" },
        version: { type: "string" },
        "no-persist": { type: "boolean", default: false },
        "allow-incomplete": { type: "boolean", default: false },
        quiet: { type: "boolean", default: false },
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

  const onlySet = parseOnlySet(values.only);
  if (!values["scenarios-only"] && !onlySet && !values["skip-s6-browser"]) {
    if (["version", "dist-dir", "chrome", "history", "latest"].some(key => values[key] !== undefined)) {
      throw new Error("Overrides require --scenarios-only; a paired benchmark always measures fresh builds and real revisions");
    }
    const { benchmark } = await import("./quality/benchmark.mjs");
    process.exitCode = await benchmark(values);
    return;
  }
  const { report, markdownTable } = await runScenarioBenchmarkMatrix({
    rootDir: REPO_ROOT,
    onlyIds: onlySet ? [...onlySet] : null,
    skipS6Browser: values["skip-s6-browser"],
    distDir: values["dist-dir"],
    chromePath: values.chrome,
    version: values.version,
    latestPath: values.latest ?? DEFAULT_LATEST_REL,
    historyPath: values.history ?? DEFAULT_HISTORY_REL,
    noPersist: true, // diagnostics cannot replace the latest full release measurement
    quiet: values.quiet,
  });

  if (values.json) {
    const outPath = resolve(REPO_ROOT, values.json);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (values.markdown) {
    const outPath = resolve(REPO_ROOT, values.markdown);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, markdownTable, "utf8");
  }

  if (values["html-fragment"]) {
    const outPath = resolve(REPO_ROOT, values["html-fragment"]);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${renderScenarioHtmlSection(report, report.comparison)}\n`, "utf8");
  }

  if (!values.quiet) {
    process.stdout.write(`\n${markdownTable}`);
  }

  const failedScenarios = report.scenarios.filter((s) => s.status === "measured" && !s.ok);
  if (failedScenarios.length > 0) {
    process.stderr.write(
      `[benchmark] FAILED: ${failedScenarios.map((s) => s.id).join(", ")} (${report.failed}/${report.total} check(s) failed)\n`,
    );
    process.exit(1);
  }
  if (report.composite.incomplete && !values["allow-incomplete"]) {
    process.stderr.write(
      `[benchmark] INCOMPLETE: skipped scenario(s) ${report.composite.skippedIds.join(", ")} (Grade capped at ${report.composite.grade})\n`,
    );
    process.exit(1);
  }
  if (!values.quiet) {
    console.log(
      `[benchmark] DIAGNOSTIC (not release evidence): ${report.passedScenarios}/${report.totalScenarios} scenarios, ${report.passedCases}/${report.totalCases} cases | Score ${report.composite.score.toFixed(1)}/100 (Grade ${report.composite.grade}).`,
    );
  }
}

if (isDirectRun(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(
      `[benchmark] ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
