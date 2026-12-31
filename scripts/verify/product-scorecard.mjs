#!/usr/bin/env node
/**
 * Atmamis Fixed 7-Dimension Product Scorecard, Trace Analyzer & Version Comparison CLI.
 *
 * Runs real Chromium CDP + Tracing, hostd runtime RSS/event-loop probes, compiled
 * bundle gzip analysis, UI/brand/GPU design audits, architecture & duplication
 * metrics, domain reliability & security contract suites, and optional AI benchmarks.
 *
 * Usage:
 *   node scripts/verify/product-scorecard.mjs [options]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { REPO_ROOT, isDirectRun, normalizeCliArgs, runGit, toPosixPath } from "./lib.mjs";
import { runDesktopChromeProbe } from "./scorecard/chromeProbe.mjs";
import {
  assembleScorecard,
  evaluateD1Performance,
  evaluateD2Memory,
  evaluateD3UxMatrix,
  evaluateD4DesignAndBrand,
  evaluateD5Architecture,
  evaluateD6DomainReliability,
  evaluateD7AiBenchmark,
} from "./scorecard/evaluators.mjs";
import {
  renderHtmlCardFragment,
  renderMarkdownReport,
  renderStandaloneHtmlReport,
} from "./scorecard/reporters.mjs";
import { SCORECARD_SCHEMA_VERSION, compareScorecards } from "./scorecard/rubric.mjs";
import { measureDesktopBundleAssets, measureHostdRuntime } from "./scorecard/runtimeProbes.mjs";
import {
  auditAiBenchmark,
  auditArchitectureHealth,
  auditDesignAndBrand,
  auditDomainReliability,
} from "./scorecard/staticAudits.mjs";

const DEFAULT_HISTORY_REL = "docs/benchmarks/scorecard-history.json";
const DEFAULT_TRACE_REL = "dist/scorecard";

const USAGE = `Usage: node scripts/verify/product-scorecard.mjs [options]

Computes the fixed 7-dimension Atmamis Product Scorecard with real Chromium CDP
Tracing, memory delta, UX geometry, design/brand purity, architecture health,
domain security contracts, and optional AI benchmark pass rate.

Options:
  --record              Append/update this run in docs/benchmarks/scorecard-history.json
  --compare <file>      Compare against a previous scorecard JSON (or history JSON)
  --json <out.json>     Write full structured scorecard JSON to file
  --markdown <out.md>   Write Markdown scorecard report to file
  --html <out.html>     Write self-contained HTML scorecard document to file
  --html-fragment <out> Write embeddable HTML <section> fragment for delivery reports
  --trace-dir <dir>     Directory for Chrome Trace JSON (default: dist/scorecard, gitignored)
  --history <file>      Path to history ledger JSON (default: docs/benchmarks/scorecard-history.json)
  --with-ai-bench       Run full scripts/verify/run-benchmarks.mjs for D7 (all suites)
  --ai-bench-json <p>   Use a real saved run-benchmarks.mjs JSON report for D7
  --skip-ai-bench       Skip D7 (scores strictly 0 and caps composite Grade at C)
  --chrome <path>       Explicit Chrome/Chromium binary path
  --dist-dir <dir>      Compiled desktop dist directory (default: apps/desktop/dist)
  --skip-browser        Skip Chromium CDP probes (D3 skipped; D1/D2 use non-browser probes)
  --skip-hostd          Skip isolated hostd RSS / event-loop probe
  --skip-contracts      Skip D6 contract subprocess battery (for fast dry runs)
  --version <ver>       Override version label (default: v<package.json version>)
  --quiet               Suppress Markdown stdout summary
  -h, --help            Show this help message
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

/**
 * Strips bulky per-event arrays and converts trace path to repo-relative display
 * when saving a compact entry into `docs/benchmarks/scorecard-history.json`.
 */
export function buildCompactHistoryEntry(scorecard) {
  return {
    schemaVersion: scorecard.schemaVersion,
    version: scorecard.version,
    commit: scorecard.commit,
    branch: scorecard.branch,
    generatedAt: scorecard.generatedAt,
    durationMs: scorecard.durationMs,
    composite: scorecard.composite,
    dimensions: scorecard.dimensions.map((d) => ({
      id: d.id,
      key: d.key,
      title: d.title,
      weight: d.weight,
      status: d.status,
      score: d.score,
      keyMetrics: d.keyMetrics,
      primaryDeduction: d.primaryDeduction,
      subMetrics: (d.subMetrics ?? []).map((m) => ({
        id: m.id,
        label: m.label,
        weight: m.weight,
        measured: m.measured,
        measuredDisplay: m.measuredDisplay,
        targetDisplay: m.targetDisplay,
        score: m.score,
      })),
    })),
    traceSummary: scorecard.trace?.summary ?? null,
    topDeductions: scorecard.topDeductions,
    lowDimensionAnalysis: scorecard.lowDimensionAnalysis ?? [],
  };
}

/**
 * Loads a previous scorecard object from either a single scorecard JSON file
 * or a history ledger file (selecting the most recent distinct entry).
 */
export function loadComparisonTarget(filePath, currentCommit = "") {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`Comparison scorecard not found: ${abs}`);
  }
  const parsed = JSON.parse(readFileSync(abs, "utf8"));
  if (Array.isArray(parsed?.entries)) {
    const entries = parsed.entries;
    if (entries.length === 0) return null;
    const distinct = [...entries].reverse().find((e) => e.commit !== currentCommit);
    return distinct ?? entries[entries.length - 1];
  }
  if (parsed?.scorecard && Array.isArray(parsed.scorecard.dimensions)) {
    return parsed.scorecard;
  }
  if (parsed && Array.isArray(parsed.dimensions)) {
    return parsed;
  }
  throw new Error(`Unrecognized scorecard JSON format in ${abs}`);
}

/**
 * Upserts a compact scorecard record into `docs/benchmarks/scorecard-history.json`.
 */
export function recordScorecardHistory(historyPath, scorecard) {
  const abs = resolve(historyPath);
  let history = { schemaVersion: SCORECARD_SCHEMA_VERSION, entries: [] };
  if (existsSync(abs)) {
    try {
      const existing = JSON.parse(readFileSync(abs, "utf8"));
      if (existing && Array.isArray(existing.entries)) {
        history = existing;
      }
    } catch {
      // reset corrupt file cleanly
    }
  }

  const entry = buildCompactHistoryEntry(scorecard);
  const idx = history.entries.findIndex(
    (item) => item.version === entry.version && item.commit === entry.commit,
  );
  if (idx >= 0) history.entries[idx] = entry;
  else history.entries.push(entry);

  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(history, null, 2)}\n`, "utf8");
  return history;
}

/**
 * Runs the complete 7-dimension scorecard pipeline programmatically.
 */
export async function runProductScorecard(options = {}) {
  const rootDir = resolve(options.rootDir ?? REPO_ROOT);
  const started = performance.now();
  const meta = detectRepoMetadata(rootDir, options.version ?? "");
  const traceDir = resolve(rootDir, options.traceDir ?? DEFAULT_TRACE_REL);

  // 1. Desktop bundle gzip + lazy chunk ratio (D2)
  const bundleAssets = measureDesktopBundleAssets(
    options.distDir ? resolve(rootDir, options.distDir) : join(rootDir, "apps", "desktop", "dist"),
  );

  // 2. Isolated hostd idle RSS + event-loop P99 lag (D1 + D2)
  const hostdRuntime = options.skipHostd ? { available: false, reason: "Skipped via --skip-hostd" } : measureHostdRuntime(rootDir);

  // 3. Real Headless Chromium CDP + Tracing + Memory + UX Matrix (D1 + D2 + D3 + D4 runtime tokens)
  const chromeResult = options.skipBrowser
    ? { available: false, reason: "Skipped via --skip-browser" }
    : await runDesktopChromeProbe({
        distDir: options.distDir ? resolve(rootDir, options.distDir) : join(rootDir, "apps", "desktop", "dist"),
        traceDir,
        version: meta.version,
        chromePath: options.chromePath,
      });

  // 4. D4 Design Spec & Brand Purity
  const designAudit = auditDesignAndBrand(rootDir, chromeResult.available ? chromeResult.runtimeThemeTokens : null);

  // 5. D5 Architecture & Modularity Health
  const archAudit = auditArchitectureHealth(rootDir);

  // 6. D6 Domain Reliability & Security Boundaries
  const domainAudit = options.skipContracts
    ? null
    : auditDomainReliability(rootDir, archAudit);

  // 7. D7 AI Capability & Human-Likeness (default: run real local deterministic D7 suites for 7/7 honest coverage)
  const aiAudit = auditAiBenchmark(rootDir, {
    withAiBench: Boolean(options.withAiBench),
    aiBenchJsonPath: options.aiBenchJsonPath ?? "",
    runDeterministicLocal: !options.skipAiBench,
    skipAiBench: Boolean(options.skipAiBench),
  });

  // Evaluate all 7 dimensions cleanly.
  const d1 = evaluateD1Performance({
    chromePerf: chromeResult.available ? chromeResult.performance : null,
    hostdRuntime,
  });
  const d2 = evaluateD2Memory({
    chromeMemory: chromeResult.available ? chromeResult.memory : null,
    bundleAssets,
    hostdRuntime,
  });
  const d3 = evaluateD3UxMatrix(chromeResult.available ? chromeResult.uxMatrix : null);
  const d4 = evaluateD4DesignAndBrand(designAudit);
  const d5 = evaluateD5Architecture(archAudit);
  const d6 = domainAudit
    ? evaluateD6DomainReliability(domainAudit)
    : {
        id: "D6",
        key: "domain_reliability_security",
        title: "领域可靠性与安全边界",
        weight: 10,
        status: "skipped",
        score: null,
        keyMetrics: "skipped (--skip-contracts)",
        primaryDeduction: "未运行 D6 领域契约套件",
        subMetrics: [],
        raw: null,
      };
  const d7 = evaluateD7AiBenchmark(aiAudit);

  const tracePathRel =
    chromeResult.available && chromeResult.performance?.tracePath
      ? toPosixPath(relative(rootDir, chromeResult.performance.tracePath))
      : null;

  const scorecard = assembleScorecard({
    version: meta.version,
    commit: meta.commit,
    branch: meta.branch,
    durationMs: performance.now() - started,
    dimensions: [d1, d2, d3, d4, d5, d6, d7],
    traceSummary: chromeResult.available ? chromeResult.performance.traceSummary : null,
    tracePath: tracePathRel,
  });

  return scorecard;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgs(),
      allowPositionals: false,
      options: {
        record: { type: "boolean", default: false },
        compare: { type: "string" },
        json: { type: "string" },
        markdown: { type: "string" },
        html: { type: "string" },
        "html-fragment": { type: "string" },
        "trace-dir": { type: "string" },
        history: { type: "string", default: DEFAULT_HISTORY_REL },
        "with-ai-bench": { type: "boolean", default: false },
        "ai-bench-json": { type: "string" },
        "skip-ai-bench": { type: "boolean", default: false },
        chrome: { type: "string" },
        "dist-dir": { type: "string" },
        "skip-browser": { type: "boolean", default: false },
        "skip-hostd": { type: "boolean", default: false },
        "skip-contracts": { type: "boolean", default: false },
        version: { type: "string" },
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

  const historyPath = resolve(REPO_ROOT, values.history);
  let previousTarget = null;
  if (values.compare) {
    previousTarget = loadComparisonTarget(resolve(REPO_ROOT, values.compare));
  } else if (existsSync(historyPath)) {
    const headRev = runGit(["rev-parse", "HEAD"]);
    previousTarget = loadComparisonTarget(historyPath, headRev.ok ? headRev.stdout.trim() : "");
  }

  const scorecard = await runProductScorecard({
    rootDir: REPO_ROOT,
    traceDir: values["trace-dir"],
    withAiBench: values["with-ai-bench"],
    aiBenchJsonPath: values["ai-bench-json"],
    skipAiBench: values["skip-ai-bench"],
    chromePath: values.chrome,
    distDir: values["dist-dir"],
    skipBrowser: values["skip-browser"],
    skipHostd: values["skip-hostd"],
    skipContracts: values["skip-contracts"],
    version: values.version,
  });

  const comparison =
    previousTarget && (previousTarget.commit !== scorecard.commit || Boolean(values.compare))
      ? compareScorecards(scorecard, previousTarget)
      : null;

  if (values.record) {
    recordScorecardHistory(historyPath, scorecard);
  }

  if (values.json) {
    const outPath = resolve(REPO_ROOT, values.json);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify({ scorecard, comparison }, null, 2)}\n`, "utf8");
  }

  const markdown = renderMarkdownReport(scorecard, comparison);
  if (values.markdown) {
    const outPath = resolve(REPO_ROOT, values.markdown);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, markdown, "utf8");
  }

  if (values.html) {
    const outPath = resolve(REPO_ROOT, values.html);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, renderStandaloneHtmlReport(scorecard, comparison), "utf8");
  }

  if (values["html-fragment"]) {
    const outPath = resolve(REPO_ROOT, values["html-fragment"]);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${renderHtmlCardFragment(scorecard, comparison)}\n`, "utf8");
  }

  if (!values.quiet) {
    process.stdout.write(markdown);
  }
}

if (isDirectRun(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[product-scorecard] ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
