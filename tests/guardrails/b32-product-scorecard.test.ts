/**
 * Regression & E2E guardrail tests for the Atmamis Fixed 7-Dimension Product Scorecard
 * (`scripts/verify/product-scorecard.mjs` & `scripts/verify/scorecard/*.mjs`).
 *
 * Covers:
 *   1. Real scoring formulas, monotonicity, clamping, and 7-dimension weight sum (= 100).
 *   2. Honest missing-dimension normalization (skipped dimensions are excluded, never faked).
 *   3. Chrome Trace analyzer Long Task / TBT math and Top 5 slow-event attribution + path scrubbing.
 *   4. Version-to-version Delta calculation, Markdown table, and self-contained HTML card rendering.
 *   5. Real end-to-end CLI execution generating JSON, Markdown, HTML, history, and Trace summary.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { scanBrandText } from "../../scripts/verify/brand-hygiene-watchdog.mjs";
import { analyzeChromeTraceEvents, resolveChromeBinary } from "../../scripts/verify/scorecard/chromeProbe.mjs";
import { assembleScorecard, evaluateD7AiBenchmark } from "../../scripts/verify/scorecard/evaluators.mjs";
import {
  renderHtmlCardFragment,
  renderMarkdownReport,
  renderStandaloneHtmlReport,
} from "../../scripts/verify/scorecard/reporters.mjs";
import {
  DIMENSION_SPECS,
  buildDeductionGuidance,
  compareScorecards,
  computeWeightedComposite,
  scoreHigherBetter,
  scoreLowerBetter,
  scoreZeroViolation,
} from "../../scripts/verify/scorecard/rubric.mjs";
import { auditAiBenchmark } from "../../scripts/verify/scorecard/staticAudits.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const CLI_PATH = join(REPO_ROOT, "scripts", "verify", "product-scorecard.mjs");
const DESKTOP_DIST_INDEX = join(REPO_ROOT, "apps", "desktop", "dist", "index.html");
const EMOJI_RE = /(?:\p{Emoji_Presentation}|[\u{1F000}-\u{1FAFF}]|\p{Extended_Pictographic}\uFE0F)/u;
const CLI_E2E_TIMEOUT_MS = 120_000; // Full repo static scan + optional Chromium CDP budget under concurrent CI load.

describe("product scorecard rubric math & honest normalization", () => {
  test("defines exactly 7 fixed dimensions whose canonical weights sum to 100", () => {
    assert.equal(DIMENSION_SPECS.length, 7);
    const ids = DIMENSION_SPECS.map((d) => d.id);
    assert.deepEqual(ids, ["D1", "D2", "D3", "D4", "D5", "D6", "D7"]);
    const totalWeight = DIMENSION_SPECS.reduce((sum, d) => sum + d.weight, 0);
    assert.equal(totalWeight, 100);
  });

  test("scoring primitives are bounded, monotonic, and return null for non-finite inputs", () => {
    assert.equal(scoreLowerBetter(100, 200, 1000), 100);
    assert.equal(scoreLowerBetter(600, 200, 1000), 50);
    assert.equal(scoreLowerBetter(1400, 200, 1000), 0);
    assert.equal(scoreLowerBetter(Number.NaN, 200, 1000), null);

    assert.equal(scoreHigherBetter(60, 20, 55), 100);
    assert.equal(scoreHigherBetter(37.5, 20, 55), 50);
    assert.equal(scoreHigherBetter(10, 20, 55), 0);
    assert.equal(scoreHigherBetter(undefined, 20, 55), null);

    assert.equal(scoreZeroViolation(0, 25), 100);
    assert.equal(scoreZeroViolation(2, 25), 50);
    assert.equal(scoreZeroViolation(9, 25), 0);
  });

  test("excludes skipped dimensions from denominator without fabricating scores", () => {
    const dims = DIMENSION_SPECS.map((spec) =>
      spec.id === "D7"
        ? { ...spec, status: "skipped", score: null, keyMetrics: "N/A", primaryDeduction: "skipped", subMetrics: [] }
        : {
            ...spec,
            status: "measured",
            score: spec.id === "D1" ? 80 : 90,
            keyMetrics: "ok",
            primaryDeduction: "none",
            subMetrics: [],
          },
    );

    const composite = computeWeightedComposite(dims);
    // Expected exact normalized weighted average: (20*80 + 75*90) / 95 = 8350 / 95 = 87.89
    assert.equal(composite.measuredWeight, 95);
    assert.equal(composite.totalWeight, 100);
    assert.equal(composite.normalized, true);
    assert.deepEqual(composite.skippedIds, ["D7"]);
    assert.equal(composite.score, 87.89);
    assert.equal(composite.grade, "A");
    assert.equal(composite.effectiveWeights.D7, 0);
    const sumEff = Object.values(composite.effectiveWeights).reduce((s, v) => s + v, 0);
    assert.ok(Math.abs(sumEff - 100) < 0.2, `effective weights must sum near 100, got ${sumEff}`);
  });

  test("D7 AI benchmark returns skipped when absent and measured when valid archive exists", (t) => {
    const sandbox = mkdtempSync(join(tmpdir(), "atmamis-scorecard-d7-"));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));

    const skippedAudit = auditAiBenchmark(sandbox, { withAiBench: false });
    const skippedDim = evaluateD7AiBenchmark(skippedAudit);
    assert.equal(skippedDim.status, "skipped");
    assert.equal(skippedDim.score, null);

    const archiveDir = join(sandbox, "dist", "benchmarks");
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(
      join(archiveDir, "latest.json"),
      JSON.stringify({
        passed: 11,
        failed: 2,
        total: 13,
        finishedAt: "2026-12-31T08:00:00.000Z",
        results: Array.from({ length: 13 }, (_, idx) => ({ id: `suite-${idx}`, ok: idx < 11 })),
      }),
      "utf8",
    );

    const cachedAudit = auditAiBenchmark(sandbox, { withAiBench: false });
    const cachedDim = evaluateD7AiBenchmark(cachedAudit);
    assert.equal(cachedDim.status, "measured");
    assert.equal(cachedDim.score, 84.62);
  });
});

describe("chrome trace attribution, version comparison & report renderers", () => {
  test("analyzes Chrome Trace Long Tasks (>50ms), TBT, and Top 5 slow events while scrubbing private paths", () => {
    const sampleEvents = [
      { ph: "X", name: "RunTask", cat: "toplevel", dur: 120_000 }, // 120ms -> +70ms TBT
      { ph: "X", name: "RunTask", cat: "toplevel", dur: 70_000 }, // 70ms -> +20ms TBT
      { ph: "X", name: "RunTask", cat: "toplevel", dur: 30_000 }, // 30ms -> not long task
      {
        ph: "X",
        name: "EvaluateScript",
        cat: "devtools.timeline",
        dur: 85_000,
        args: { data: { url: "http://127.0.0.1:41234/assets/index-abc.js" } },
      },
      {
        ph: "X",
        name: "Layout",
        cat: "devtools.timeline",
        dur: 42_500,
        args: { data: { functionName: "recomputeShell" } },
      },
      {
        ph: "X",
        name: "MajorGC",
        cat: "v8.execute",
        dur: 19_000,
        args: { data: { scriptName: "/Users/alice/repo/bundle.js" } },
      },
    ];

    const summary = analyzeChromeTraceEvents(sampleEvents);
    assert.equal(summary.totalEvents, sampleEvents.length);
    assert.equal(summary.longTaskCount, 2);
    assert.equal(summary.tbtMs, 90);
    assert.equal(summary.maxTaskMs, 120);
    assert.equal(summary.topSlowEvents.length, 3);
    assert.equal(summary.topSlowEvents[0].name, "EvaluateScript");
    assert.equal(summary.topSlowEvents[0].durationMs, 85);
    assert.equal(summary.topSlowEvents[0].detail, "assets/index-abc.js");
    assert.ok(!summary.topSlowEvents[2].detail.includes("/Users/alice"), "home path must be scrubbed");
  });

  test("computes version Deltas and renders clean Markdown & self-contained HTML without Emoji or external brands", () => {
    const mkCard = (version, commit, d1Score, d2Score, d7Score) => {
      const dimensions = DIMENSION_SPECS.map((spec) => {
        if (spec.id === "D7" && d7Score === null) {
          return { ...spec, status: "skipped", score: null, keyMetrics: "N/A", primaryDeduction: "skipped", subMetrics: [] };
        }
        const score =
          spec.id === "D1" ? d1Score : spec.id === "D2" ? d2Score : spec.id === "D7" ? d7Score : 92;
        return {
          ...spec,
          status: "measured",
          score,
          keyMetrics: `metric-${spec.id}=${score}`,
          primaryDeduction: score < 90 ? `item-${spec.id}` : "无明显扣分项",
          subMetrics: [
            {
              id: `sub_${spec.id}`,
              label: `${spec.title}核心项`,
              weight: 100,
              measured: score,
              measuredDisplay: `${score}`,
              targetDisplay: "100",
              score,
              recommendation: `提升 ${spec.title}`,
            },
          ],
        };
      });
      return assembleScorecard({
        version,
        commit,
        branch: "main",
        generatedAt: "2026-12-31T08:30:00.000Z",
        durationMs: 4200,
        dimensions,
        traceSummary: {
          totalEvents: 250,
          completeEvents: 200,
          runTaskCount: 15,
          longTaskCount: 1,
          tbtMs: 24.5,
          maxTaskMs: 74.5,
          topSlowEvents: [{ name: "EvaluateScript", category: "devtools.timeline", durationMs: 62.1, detail: "assets/main.js" }],
        },
        tracePath: "dist/scorecard/desktop-trace-sample.json",
      });
    };

    const prev = mkCard("v0.3.46-beta.31", "11111111aaaa", 72, 65, null);
    const curr = mkCard("v0.3.46-beta.32", "22222222bbbb", 84, 60, null);
    const cmp = compareScorecards(curr, prev);

    assert.ok(cmp !== null);
    assert.equal(cmp.dimensions.D1.delta, 12);
    assert.equal(cmp.dimensions.D1.direction, "up");
    assert.equal(cmp.dimensions.D2.delta, -5);
    assert.equal(cmp.dimensions.D2.direction, "down");
    assert.equal(cmp.dimensions.D7.delta, null);
    assert.equal(cmp.dimensions.D7.direction, "na");

    const deductions = buildDeductionGuidance(curr.dimensions, curr.composite, 5);
    assert.equal(deductions[0].dimensionId, "D2", "lowest high-weight dimension should rank P1");

    const md = renderMarkdownReport(curr, cmp);
    assert.match(md, /### 一、7 维版本评分总表/);
    assert.match(md, /### 二、Chromium Trace 慢事件归因（Top 5）/);
    assert.match(md, /### 三、下版优化导向（扣分影响 Top 5）/);
    assert.match(md, /\+12\.0/);
    assert.match(md, /-5\.0/);
    assert.equal(EMOJI_RE.test(md), false, "Markdown report must contain zero Emoji");
    assert.deepEqual(scanBrandText("docs/reports/scorecard-test.md", md), []);

    const fragment = renderHtmlCardFragment(curr, cmp);
    const fullHtml = renderStandaloneHtmlReport(curr, cmp);
    assert.match(fragment, /^<section class="atmamis-scorecard-card"/);
    assert.match(fullHtml, /^<!doctype html>/i);
    assert.equal(/<script\b/i.test(fullHtml), false, "HTML report must not embed scripts");
    assert.equal(/https?:\/\//i.test(fullHtml), false, "HTML report must be 100% self-contained with zero external URLs");
    assert.equal(EMOJI_RE.test(fullHtml), false, "HTML report must contain zero Emoji");
    assert.deepEqual(scanBrandText("docs/reports/scorecard-test.html", fullHtml), []);
  });
});

describe("product-scorecard.mjs real end-to-end execution", () => {
  test("runs CLI end-to-end and outputs valid JSON, Markdown, HTML, history record, and real Trace summary when desktop dist + Chrome are present", (t) => {
    const outDir = mkdtempSync(join(tmpdir(), "atmamis-scorecard-e2e-"));
    t.after(() => rmSync(outDir, { recursive: true, force: true }));

    const outJson = join(outDir, "scorecard.json");
    const outMd = join(outDir, "scorecard.md");
    const outHtml = join(outDir, "scorecard.html");
    const outFrag = join(outDir, "scorecard-card.html");
    const outHistory = join(outDir, "history.json");
    const traceDir = join(outDir, "traces");

    const hasBrowserAndDist = existsSync(DESKTOP_DIST_INDEX) && Boolean(resolveChromeBinary());
    const args = [
      CLI_PATH,
      "--record",
      "--quiet",
      "--json",
      outJson,
      "--markdown",
      outMd,
      "--html",
      outHtml,
      "--html-fragment",
      outFrag,
      "--history",
      outHistory,
      "--trace-dir",
      traceDir,
      "--skip-contracts",
      ...(hasBrowserAndDist ? [] : ["--skip-browser"]),
    ];

    const res = spawnSync(process.execPath, args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: CLI_E2E_TIMEOUT_MS,
    });
    assert.equal(res.status, 0, `CLI exited with ${res.status}: ${res.stderr}`);

    const payload = JSON.parse(readFileSync(outJson, "utf8"));
    const sc = payload.scorecard;
    assert.equal(sc.schemaVersion, 1);
    assert.equal(sc.dimensions.length, 7);
    assert.equal(typeof sc.composite.score, "number");
    assert.ok(sc.composite.score >= 0 && sc.composite.score <= 100);

    // D7 is unmeasured in fast mode unless a real benchmark cache exists; verify honest state.
    const d7 = sc.dimensions.find((d: { id: string }) => d.id === "D7");
    assert.ok(d7 && (d7.status === "skipped" || d7.status === "measured"));
    if (d7.status === "skipped") {
      assert.equal(d7.score, null);
      assert.equal(sc.composite.normalized, true);
    }

    // D4 & D5 & hostd-backed D1/D2 must always be measured.
    for (const id of ["D1", "D2", "D4", "D5"]) {
      const dim = sc.dimensions.find((d: { id: string }) => d.id === id);
      assert.equal(dim.status, "measured", `${id} must be measured`);
      assert.equal(typeof dim.score, "number");
    }

    if (hasBrowserAndDist) {
      const d3 = sc.dimensions.find((d: { id: string }) => d.id === "D3");
      assert.equal(d3.status, "measured", "D3 must be measured when Chrome + dist are available");
      assert.ok(sc.trace?.summary && sc.trace.summary.totalEvents > 0, "real Chrome Trace events must be captured");
      assert.ok(sc.trace.summary.topSlowEvents.length > 0, "Top slow trace events must be populated");
    }

    // Verify history ledger, Markdown, and HTML outputs were generated cleanly.
    const history = JSON.parse(readFileSync(outHistory, "utf8"));
    assert.equal(history.entries.length, 1);
    const mdText = readFileSync(outMd, "utf8");
    const htmlText = readFileSync(outHtml, "utf8");
    const fragText = readFileSync(outFrag, "utf8");
    assert.match(mdText, /7 维版本评分总表/);
    assert.match(htmlText, /atmamis-scorecard-card/);
    assert.match(fragText, /^<section class="atmamis-scorecard-card"/);
    assert.equal(EMOJI_RE.test(mdText), false);
    assert.equal(EMOJI_RE.test(htmlText), false);

    // Verify `--compare <prev.json>` seamlessly accepts CLI `--json` envelope output.
    const cmpJson = join(outDir, "compared.json");
    const cmpMd = join(outDir, "compared.md");
    const cmpRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "--quiet",
        "--compare",
        outJson,
        "--json",
        cmpJson,
        "--markdown",
        cmpMd,
        "--skip-browser",
        "--skip-hostd",
        "--skip-contracts",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: CLI_E2E_TIMEOUT_MS },
    );
    assert.equal(cmpRes.status, 0, `--compare roundtrip failed: ${cmpRes.stderr}`);
    const cmpPayload = JSON.parse(readFileSync(cmpJson, "utf8"));
    assert.ok(cmpPayload.comparison !== null, "comparison payload must be populated");
    assert.equal(cmpPayload.comparison.previousVersion, sc.version);
    assert.equal(typeof cmpPayload.comparison.dimensions.D4.delta, "number");
    assert.match(readFileSync(cmpMd, "utf8"), /较 v/);
  });
});
