/**
 * Permanent Anti-Forgery & End-to-End Guardrail Tests for the 7-Scenario
 * Real Benchmark Matrix (`scripts/verify/benchmarkScenarios.mjs`,
 * `scripts/verify/benchmarkProbes.mjs`, and `scripts/verify/run-benchmarks.mjs`).
 *
 * Enforces:
 *   1. Fixed 7 product scenarios (`S1`–`S7`) with weights summing strictly to 100.
 *   2. Zero score fabrication & zero missing-dimension normalization:
 *      - Any skipped scenario scores 0 in the fixed 100-point denominator, sets
 *        `incomplete: true` / `normalized: false`, and caps Grade at `C`.
 *      - Any failing check or failed test case genuinely lowers both scenario
 *        score and composite score while exposing exact deduction reasons.
 *      - S6 missing Chrome/dist fails closed as `skipped`; S6 runtime regressions
 *        (clipping, occlusion, Long Tasks, bundle bloat, perf test fail) deduct honestly.
 *   3. Exact Boss-ready Markdown 8-column table, self-contained zero-Emoji/zero-brand
 *      HTML fragment, history upsert + delta comparison, and `product-scorecard.mjs`
 *      compatibility.
 *   4. Real subprocess CLI verification proving partial runs (`--only S7`) fail closed
 *      with `incomplete: true`, `normalized: false`, and capped composite Grade.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { parseBenchmarkOutputSummary, runScenarioSuiteCheck } from "../../scripts/verify/benchmarkProbes.mjs";
import {
  FAILED_SCENARIO_MAX_SCORE,
  INCOMPLETE_MAX_GRADE,
  SCENARIO_SPECS,
  assembleScenarioBenchmarkReport,
  compareScenarioReports,
  computeScenarioComposite,
  evaluateS6PerformanceAndUxScenario,
  evaluateTestBackedScenario,
  loadLatestScenarioBenchmark,
  recordScenarioBenchmarkHistory,
  renderScenarioHtmlSection,
  renderScenarioMarkdownTable,
  toScorecardAiBenchSummary,
  writeLatestScenarioBenchmark,
} from "../../scripts/verify/benchmarkScenarios.mjs";
import { scanBrandText } from "../../scripts/verify/brand-hygiene-watchdog.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const RUNNER_CLI = join(REPO_ROOT, "scripts", "verify", "run-benchmarks.mjs");
const EMOJI_RE = /(?:\p{Emoji_Presentation}|[\u{1F000}-\u{1FAFF}]|\p{Extended_Pictographic}\uFE0F)/u;
const CLI_TIMEOUT_MS = 45_000;

function makePassingScenarioList(overrides: Record<string, Record<string, unknown>> = {}) {
  return SCENARIO_SPECS.map((spec) => {
    const custom = overrides[spec.id];
    if (custom) {
      return {
        id: spec.id,
        key: spec.key,
        title: spec.title,
        weight: spec.weight,
        kind: spec.kind,
        status: "measured",
        ok: true,
        score: 100,
        grade: "S",
        gradeLabel: "极致标杆",
        passedCases: 5,
        totalCases: 5,
        passedSuites: 1,
        totalSuites: 1,
        durationMs: 250,
        evidence: "1/1 套件实测 (5/5 用例) · 零失败、零扣分",
        deductions: [],
        checks: [
          {
            id: `${spec.id.toLowerCase()}-check`,
            title: spec.title,
            file: spec.checks[0]?.file ?? "scripts/verify/run-benchmarks.mjs",
            ok: true,
            passedCases: 5,
            totalCases: 5,
            durationMs: 250,
            exitCode: 0,
          },
        ],
        ...custom,
      };
    }
    return {
      id: spec.id,
      key: spec.key,
      title: spec.title,
      weight: spec.weight,
      kind: spec.kind,
      status: "measured",
      ok: true,
      score: 100,
      grade: "S",
      gradeLabel: "极致标杆",
      passedCases: 5,
      totalCases: 5,
      passedSuites: 1,
      totalSuites: 1,
      durationMs: 250,
      evidence: "1/1 套件实测 (5/5 用例) · 零失败、零扣分",
      deductions: [],
      checks: [
        {
          id: `${spec.id.toLowerCase()}-check`,
          title: spec.title,
          file: spec.checks[0]?.file ?? "scripts/verify/run-benchmarks.mjs",
          ok: true,
          passedCases: 5,
          totalCases: 5,
          durationMs: 250,
          exitCode: 0,
        },
      ],
    };
  });
}

describe("7-scenario real benchmark matrix schema & anti-forgery invariants", () => {
  test("defines exactly 7 scenarios S1–S7 with canonical weights summing strictly to 100 and valid check paths", () => {
    assert.equal(SCENARIO_SPECS.length, 7);
    assert.deepEqual(
      SCENARIO_SPECS.map((s) => s.id),
      ["S1", "S2", "S3", "S4", "S5", "S6", "S7"],
    );
    assert.deepEqual(
      SCENARIO_SPECS.map((s) => s.weight),
      [20, 12, 15, 15, 13, 13, 12],
    );
    const totalWeight = SCENARIO_SPECS.reduce((sum, s) => sum + s.weight, 0);
    assert.equal(totalWeight, 100);

    for (const spec of SCENARIO_SPECS) {
      assert.ok(spec.checks.length >= 1, `${spec.id} must define at least one real check`);
      for (const check of spec.checks) {
        if (check.optionalUntilMerged) continue;
        assert.equal(
          existsSync(join(REPO_ROOT, check.file)),
          true,
          `${spec.id}/${check.id} required benchmark file missing: ${check.file}`,
        );
      }
    }

    const s1CapCheck = SCENARIO_SPECS[0].checks.find((c) => c.id === "b32-app-capability-registry");
    assert.ok(s1CapCheck, "S1 must include auto-discovery entry for b32-app-capability-registry.test.ts");
    assert.equal(s1CapCheck.optionalUntilMerged, true);
  });

  test("reverse assertion: skipping ANY scenario drops total score with /100 denominator, sets incomplete=true & normalized=false, and caps Grade at C", () => {
    const withS2Skipped = makePassingScenarioList({
      S2: {
        status: "skipped",
        ok: false,
        score: null,
        grade: "N/A",
        passedCases: 0,
        totalCases: 0,
        evidence: "未实跑",
        deductions: ["S2 未实跑"],
        checks: [],
      },
    });
    const comp = computeScenarioComposite(withS2Skipped);
    // Strict /100 denominator: (100*88 + 0*12) / 100 = 88.0 (NEVER inflated to 100.0!)
    assert.equal(comp.score, 88);
    assert.equal(comp.totalWeight, 100);
    assert.equal(comp.measuredWeight, 88);
    assert.equal(comp.normalized, false);
    assert.equal(comp.incomplete, true);
    assert.equal(comp.unmeasuredPenaltyPoints, 12);
    assert.deepEqual(comp.skippedIds, ["S2"]);
    assert.equal(comp.uncappedGrade, "A");
    assert.equal(comp.grade, INCOMPLETE_MAX_GRADE);
    assert.equal(comp.gradeCapped, true);

    // Skipping S1 (20%) + S6 (13%) -> max possible is 67.0, Grade C, incomplete=true
    const twoSkipped = makePassingScenarioList({
      S1: { status: "skipped", ok: false, score: null, grade: "N/A", checks: [] },
      S6: { status: "skipped", ok: false, score: null, grade: "N/A", checks: [] },
    });
    const comp2 = computeScenarioComposite(twoSkipped);
    assert.equal(comp2.score, 67);
    assert.equal(comp2.incomplete, true);
    assert.equal(comp2.normalized, false);
    assert.deepEqual(comp2.skippedIds, ["S1", "S6"]);
    assert.equal(comp2.grade, "C");

    // Full 7/7 measured run gets full uncapped Grade and incomplete=false.
    const allSeven = computeScenarioComposite(makePassingScenarioList());
    assert.equal(allSeven.score, 100);
    assert.equal(allSeven.incomplete, false);
    assert.equal(allSeven.normalized, false);
    assert.equal(allSeven.gradeCapped, false);
    assert.equal(allSeven.grade, "S");
  });

  test("reverse assertion: failing a test case or suite genuinely drops scenario & composite scores and exposes exact deduction reason", () => {
    const s1Spec = SCENARIO_SPECS[0];
    const partialFail = evaluateTestBackedScenario(s1Spec, [
      {
        id: "suite-a",
        title: "Suite A",
        file: "a.test.ts",
        ok: true,
        passedCases: 10,
        failedCases: 0,
        totalCases: 10,
        durationMs: 120,
        exitCode: 0,
      },
      {
        id: "suite-b",
        title: "Suite B",
        file: "b.test.ts",
        ok: false,
        passedCases: 8,
        failedCases: 2,
        totalCases: 10,
        durationMs: 180,
        exitCode: 1,
        errorSummary: "AssertionError: owner read blocked",
      },
    ]);

    assert.equal(partialFail.status, "measured");
    assert.equal(partialFail.ok, false);
    assert.equal(partialFail.passedCases, 18);
    assert.equal(partialFail.totalCases, 20);
    // 18/20 * 70 + 1/2 * 30 = 63 + 15 = 78.0
    assert.equal(partialFail.score, 78);
    assert.ok(partialFail.score <= FAILED_SCENARIO_MAX_SCORE);
    assert.match(partialFail.evidence, /suite-b 失败/);
    assert.match(partialFail.deductions[0], /owner read blocked/);

    // Composite MUST genuinely drop from 100.0 to 100 - (100 - 78) * 0.20 = 95.6
    const withS1Degraded = makePassingScenarioList({ S1: partialFail });
    const composite = computeScenarioComposite(withS1Degraded);
    assert.equal(composite.score, 95.6);
    assert.equal(composite.incomplete, false);
    assert.equal(composite.normalized, false);

    // 0-case check MUST score 0 and fail (never fabricate 100).
    const zeroCases = evaluateTestBackedScenario(s1Spec, [
      {
        id: "empty-suite",
        title: "Empty",
        file: "empty.test.ts",
        ok: false,
        passedCases: 0,
        failedCases: 0,
        totalCases: 0,
        durationMs: 10,
        exitCode: 1,
      },
    ]);
    assert.equal(zeroCases.ok, false);
    assert.equal(zeroCases.score, 0);
  });

  test("reverse assertion: S6 fails closed when Chromium is unavailable and deducts honestly on real UX/Perf/Memory regressions", () => {
    const s6Spec = SCENARIO_SPECS.find((s) => s.id === "S6")!;
    const missingChrome = evaluateS6PerformanceAndUxScenario(s6Spec, {
      chromeResult: { available: false, reason: "Desktop dist missing" },
    });
    assert.equal(missingChrome.status, "skipped");
    assert.equal(missingChrome.score, null);
    assert.equal(missingChrome.ok, false);

    const degraded = evaluateS6PerformanceAndUxScenario(s6Spec, {
      chromeResult: {
        available: true,
        performance: {
          loadReadyMs: 2500,
          interactionP95Ms: 420,
          fps: 42,
          droppedFramePct: 18,
          traceSummary: { totalEvents: 500, longTaskCount: 9, tbtMs: 750, maxTaskMs: 180, topSlowEvents: [] },
        },
        memory: {
          before: { jsHeapUsedMB: 20, domNodes: 800, jsEventListeners: 100 },
          after: { jsHeapUsedMB: 48, domNodes: 1500, jsEventListeners: 360 },
          heapDeltaMB: 28,
          nodesDelta: 700,
          listenersDelta: 260,
        },
        uxMatrix: {
          cells: [
            { viewportLabel: "wide", theme: "light", totalControls: 100, clippedCount: 5, occludedCount: 2, horizontalOverflowPx: 0, errorCount: 0 },
            { viewportLabel: "narrow", theme: "dark", totalControls: 100, clippedCount: 0, occludedCount: 0, horizontalOverflowPx: 14, errorCount: 1 },
          ],
          totalControls: 200,
          clippedCount: 5,
          occludedCount: 2,
          zeroClipRatePct: 97.5,
          zeroOcclusionRatePct: 99,
          overflowCellFails: 1,
          runtimeErrorCount: 1,
        },
      },
      hostdRuntime: { available: true, rssMB: 210, heapUsedMB: 85, idleLagP99Ms: 35, loadLagP99Ms: 65 },
      bundleAssets: {
        available: true,
        initialTotalGzipKB: 2200,
        initialJsGzipKB: 2000,
        initialCssGzipKB: 200,
        lazyChunkRatioPct: 35,
        lazyJsChunks: 10,
        totalJsChunks: 25,
      },
      durationMs: 3200,
    });

    assert.equal(degraded.status, "measured");
    assert.equal(degraded.ok, false, "occlusion + overflow + runtime error must fail S6 hard gate");
    assert.ok(typeof degraded.score === "number" && degraded.score < 85, `expected degraded S6 score < 85, got ${degraded.score}`);
    assert.ok(degraded.deductions.length >= 2);
    assert.ok(degraded.passedCases < degraded.totalCases, "failing UX cells must reduce passedCases");
  });

  test("output parser handles both node:test summaries (with/without cancelled) and standalone benchmark scripts without NaN", () => {
    const nodeOut = "ℹ tests 18\nℹ suites 1\nℹ pass 18\nℹ fail 0\nℹ cancelled 0\n";
    const parsedNode = parseBenchmarkOutputSummary(nodeOut, 0, "test");
    assert.deepEqual(parsedNode, { totalCases: 18, passedCases: 18, failedCases: 0, parsed: true });

    const nodeCancel = "ℹ tests 4\nℹ pass 2\nℹ fail 1\nℹ cancelled 1\n";
    const parsedCancel = parseBenchmarkOutputSummary(nodeCancel, 1, "test");
    assert.deepEqual(parsedCancel, { totalCases: 4, passedCases: 2, failedCases: 2, parsed: true });

    const scriptOut = "[adaptive-bench] PASS  A01 (1ms)\n[adaptive-bench] PASS  A02 (0ms)\n[adaptive-bench] FAIL  A03 (2ms)\n";
    const parsedScript = parseBenchmarkOutputSummary(scriptOut, 1, "script");
    assert.deepEqual(parsedScript, { totalCases: 3, passedCases: 2, failedCases: 1, parsed: true });
  });

  test("optionalUntilMerged auto-enrolls S1 b32-app-capability-registry.test.ts when present and reports pendingOptional when absent", (t) => {
    const sandbox = mkdtempSync(join(tmpdir(), "atmamis-s1-opt-"));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));

    const optSpec = {
      id: "b32-app-capability-registry",
      title: "主助理能力自注册",
      file: "apps/relay/test/b32-app-capability-registry.test.ts",
      mode: "test",
      optionalUntilMerged: true,
    };

    const whenAbsent = runScenarioSuiteCheck(sandbox, optSpec);
    assert.equal(whenAbsent.pendingOptional, true);

    const filePath = join(sandbox, optSpec.file);
    mkdirSync(join(sandbox, "apps", "relay", "test"), { recursive: true });
    writeFileSync(
      filePath,
      'import test from "node:test"; import assert from "node:assert/strict"; test("auto enrolled", () => assert.equal(1 + 1, 2));\n',
      "utf8",
    );
    const whenPresent = runScenarioSuiteCheck(sandbox, optSpec);
    assert.equal(whenPresent.pendingOptional, false);
    assert.equal(whenPresent.ok, true);
    assert.equal(whenPresent.passedCases, 1);
    assert.equal(whenPresent.totalCases, 1);
  });
});

describe("Boss-ready Markdown table, self-contained HTML section, history & real CLI fail-closed", () => {
  test("renders exact 8-column Markdown table, self-contained zero-Emoji/zero-brand HTML section, and history delta roundtrip", (t) => {
    const sandbox = mkdtempSync(join(tmpdir(), "atmamis-bench-io-"));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));

    const prevReport = assembleScenarioBenchmarkReport({
      version: "v0.3.46-beta.31",
      commit: "11111111aaaa",
      branch: "main",
      durationMs: 14000,
      scenarios: makePassingScenarioList({
        S6: { score: 82.5, grade: "B", gradeLabel: "良好可用", evidence: "首屏偏大", deductions: ["首屏 gzip 偏大"] },
      }),
    });
    const currScenarios = makePassingScenarioList({
      S6: { score: 89.4, grade: "A", gradeLabel: "优秀稳健", evidence: "UX 零遮挡 100% · 首屏 2627KB", deductions: ["首屏 2627KB"] },
    });
    const currBase = assembleScenarioBenchmarkReport({
      version: "v0.3.46-beta.32",
      commit: "22222222bbbb",
      branch: "feat/b32-bench-matrix",
      durationMs: 12500,
      scenarios: currScenarios,
    });
    const cmp = compareScenarioReports(currBase, prevReport);
    assert.ok(cmp !== null);
    assert.equal(cmp.scenarios.S6.delta, 6.9);
    assert.equal(cmp.scenarios.S6.direction, "up");
    assert.ok(cmp.compositeDelta !== null && cmp.compositeDelta > 0);

    const currReport = { ...currBase, comparison: cmp };
    const md = renderScenarioMarkdownTable(currReport, cmp);
    assert.match(
      md,
      /\| 场景编号 \| 场景名称 \| 权重 \| 实测得分 \| 等级 \| 实跑用例\(通过\/总数\) \| 耗时 \| 实测证据与扣分原因 \|/,
    );
    for (const id of ["S1", "S2", "S3", "S4", "S5", "S6", "S7"]) {
      assert.match(md, new RegExp(`\\| ${id} \\|`));
    }
    assert.match(md, /incomplete=false, normalized=false/);
    assert.match(md, /\*\*总计\*\*/);
    assert.equal(EMOJI_RE.test(md), false, "Markdown table must contain zero Emoji");
    assert.deepEqual(scanBrandText("docs/reports/scenario-bench.md", md), []);

    const htmlFrag = renderScenarioHtmlSection(currReport, cmp);
    assert.match(htmlFrag, /^<section class="atmamis-scenario-benchmark-card"/);
    assert.equal(/<script\b/i.test(htmlFrag), false, "HTML fragment must not embed scripts");
    assert.equal(/https?:\/\//i.test(htmlFrag), false, "HTML fragment must be 100% self-contained");
    assert.equal(EMOJI_RE.test(htmlFrag), false, "HTML fragment must contain zero Emoji");
    assert.deepEqual(scanBrandText("docs/reports/v0.3.46-beta.32-delivery-report.html", htmlFrag), []);

    // Persist latest + history and verify idempotent upsert & loader compatibility.
    const latestPath = join(sandbox, "docs", "benchmarks", "scenario-benchmark-latest.json");
    const historyPath = join(sandbox, "docs", "benchmarks", "scenario-benchmark-history.json");
    writeLatestScenarioBenchmark(latestPath, currReport);
    recordScenarioBenchmarkHistory(historyPath, prevReport);
    const histAfter = recordScenarioBenchmarkHistory(historyPath, currReport);
    assert.equal(histAfter.entries.length, 2);
    // Upserting same version+commit must update in place rather than duplicating.
    const histUpsert = recordScenarioBenchmarkHistory(historyPath, currReport);
    assert.equal(histUpsert.entries.length, 2);

    const loaded = loadLatestScenarioBenchmark(sandbox);
    assert.ok(loaded !== null);
    assert.equal(loaded.composite.score, currReport.composite.score);
    assert.equal(loaded.composite.incomplete, false);
    assert.equal(loaded.composite.normalized, false);

    // Verify scorecard D7 compatibility adapter.
    const d7Summary = toScorecardAiBenchSummary(loaded);
    assert.ok(d7Summary !== null);
    assert.equal(d7Summary.total, loaded.results.length);
    assert.equal(d7Summary.incomplete, false);
  });

  test("real CLI execution with --only S7 fails closed on incomplete coverage with normalized=false and capped score", (t) => {
    const outDir = mkdtempSync(join(tmpdir(), "atmamis-bench-cli-"));
    t.after(() => rmSync(outDir, { recursive: true, force: true }));

    const outJson = join(outDir, "partial.json");
    const outMd = join(outDir, "partial.md");
    const outHtml = join(outDir, "partial.html");

    const res = spawnSync(
      process.execPath,
      [
        RUNNER_CLI,
        "--only",
        "S7",
        "--no-persist",
        "--quiet",
        "--json",
        outJson,
        "--markdown",
        outMd,
        "--html-fragment",
        outHtml,
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: CLI_TIMEOUT_MS },
    );

    // Must exit non-zero because S1–S6 were skipped (fail-closed anti-forgery!)
    assert.equal(res.status, 1, `Expected fail-closed exit 1 for incomplete run, got ${res.status}: ${res.stderr}`);
    assert.match(res.stderr, /INCOMPLETE/i);

    const parsed = JSON.parse(readFileSync(outJson, "utf8"));
    assert.equal(parsed.composite.incomplete, true);
    assert.equal(parsed.composite.normalized, false);
    assert.equal(parsed.composite.measuredWeight, 12);
    assert.equal(parsed.composite.totalWeight, 100);
    assert.deepEqual(parsed.composite.skippedIds, ["S1", "S2", "S3", "S4", "S5", "S6"]);

    const s7 = parsed.scenarios.find((s: { id: string }) => s.id === "S7");
    assert.equal(s7.status, "measured");
    assert.equal(s7.ok, true);
    assert.equal(s7.score, 100);
    assert.ok(s7.totalCases >= 8, `Expected >= 8 real S7 test cases, got ${s7.totalCases}`);
    // Strict /100 denominator: 100 * 12 / 100 = 12.0 (NOT inflated 100.0!)
    assert.equal(parsed.composite.score, 12);
    assert.equal(parsed.composite.grade, "D");

    const mdText = readFileSync(outMd, "utf8");
    const htmlText = readFileSync(outHtml, "utf8");
    assert.match(mdText, /incomplete=true, normalized=false/);
    assert.equal(EMOJI_RE.test(mdText), false);
    assert.equal(EMOJI_RE.test(htmlText), false);
  });
});
