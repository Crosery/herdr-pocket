/** Exercise the actual worker/reporting boundary, not just the final percentage. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseBenchmarkOutputSummary, runScenarioSuiteCheck } from "../../scripts/verify/benchmarkProbes.mjs";
import {
  SCENARIO_SPECS,
  computeScenarioComposite,
  evaluateS6PerformanceAndUxScenario,
  evaluateTestBackedScenario,
} from "../../scripts/verify/benchmarkScenarios.mjs";
import { UX_THEMES, UX_VIEWPORTS } from "../../scripts/verify/scorecard/chromeHarness.mjs";
import { round2 } from "../../scripts/verify/scorecard/rubric.mjs";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "quality-suite-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return (source: string, overrides = {}) => {
    const spec = { id: "sample", file: "sample.mjs", mode: "test", ...overrides };
    writeFileSync(join(dir, spec.file), 'import {test, describe} from "node:test";\n' + source);
    return runScenarioSuiteCheck(dir, spec);
  };
}

test("empty exit-0 workers, synthetic file passes, skipped/todo rows and duplicated names never earn credit", (t) => {
  const run = fixture(t);
  const pass = 'test("first", () => {});';
  for (const [source, options] of [
    ["", {}],
    ["process.exit(0);", {}],
    ['console.log("# tests 1\\n# pass 1\\n# fail 0");', {}],
    [pass, { testNamePattern: "absent" }],
    [pass, { minimumCases: 2 }],
    [pass + 'test.skip("second", () => {});', {}],
    [pass + 'describe.skip("suite", () => {});', {}],
    [pass + 'test("second", (t) => t.skip("missing browser"));', {}],
    [pass + 'test.todo("later");', {}],
    [pass + pass, {}],
  ] as const) {
    const result = run(source, options);
    assert.equal(result.exitCode, 0);
    assert.equal(result.ok, false, source);
    assert.ok(result.errorSummary, source);
  }
  const result = run(pass + 'test("second", () => {});', { testNamePattern: "second" });
  assert.ok(result.ok, result.errorSummary);
  assert.deepEqual(result.cases.map(({ name, status, line }) => [name, status, line]), [["second", "passed", 2]]);
});

test("aggregate parsers reject missing, contradictory or repeated evidence without minting a pass", () => {
  const summary = "# tests 1\n# pass 1\n# fail 0\n";
  for (const output of ["", "# tests 0", summary + summary, summary + "# skipped 1", "[sample] PASS fake"]) {
    assert.equal(parseBenchmarkOutputSummary(output, 0).passedCases, 0);
  }
  for (const output of ["", "ALL PASS: 1/1", "[sample] PASS first\n[sample] PASS first", "[sample] PASS first\nALL PASS: 1/2"]) {
    assert.equal(parseBenchmarkOutputSummary(output, 0, "script").passedCases, 0);
  }
});

test("the standalone script must cover each registered case exactly once and close the run", (t) => {
  const run = fixture(t);
  const spec = SCENARIO_SPECS.flatMap((s) => s.checks).find((c) => c.mode === "script")!;
  const ids = spec.requiredCaseIds;
  const execute = (rows: string[], complete = true) => {
    const output = rows.map((id) => `[adaptive-bench] PASS  ${id} (0ms)`);
    if (complete) output.push(`[adaptive-bench] ALL PASS: ${rows.length}/${rows.length}`);
    return run(`console.log(${JSON.stringify(output.join("\n"))});`, { ...spec, file: "sample.mjs" });
  };
  assert.equal(execute(ids).ok, true);
  assert.equal(execute(ids, false).ok, false);
  assert.equal(execute(ids.slice(1)).ok, false);
  assert.equal(execute([...ids.slice(1), ids.at(-1)]).ok, false);
  assert.equal(execute([...ids.slice(1), "unregistered"]).ok, false);
});

function completeSuite(check: { id: string; file: string; minimumCases: number }) {
  const count = check.minimumCases;
  return {
    ...check, ok: true, exitCode: 0, passedCases: count, totalCases: count, failedCases: 0,
    cases: Array.from({ length: count }, (_, i) => ({ name: `${check.id}-${i}`, status: "passed" })),
  };
}

test("all registered suites are mandatory; stale optional flags, aliases and contradictory counters fail closed", () => {
  const spec = SCENARIO_SPECS[0];
  const [first, ...others] = spec.checks.map(completeSuite);
  assert.equal(evaluateTestBackedScenario(spec, [first, ...others]).ok, true);
  for (const input of [
    others, [first, first, ...others],
    [{ id: "unknown", ok: true, passedCases: 1, totalCases: 1, exitCode: 0 }],
    ...[
      { pendingOptional: true }, { exitCode: 1 }, { passedCases: first.totalCases + 1 },
      { file: others[0].file }, { cases: [] }, { cases: first.cases.map(() => first.cases[0]) },
    ].map((patch) => [{ ...first, ...patch }, ...others]),
  ]) {
    const result = evaluateTestBackedScenario(spec, input);
    assert.equal(result.ok, false);
    assert.equal(result.score, 0);
    assert.equal(result.incomplete, true);
    assert.ok(result.deductions.length > 0);
  }
});

test("omitted or repeated scenarios and reweighted results cannot change the canonical denominator", () => {
  const spec = SCENARIO_SPECS[0];
  const result = evaluateTestBackedScenario(spec, spec.checks.map(completeSuite));
  const only = computeScenarioComposite([result]);
  assert.equal(only.totalWeight, 100);
  assert.equal(only.score, spec.weight);
  assert.equal(only.incomplete, true);
  assert.equal(computeScenarioComposite([result, result]).score, 0);
  assert.equal(computeScenarioComposite([{ ...result, weight: 100 }]).score, 0);
});

import { TIMING_STEPS, MEMORY_STEPS } from "../../scripts/verify/scorecard/desktopSweep.mjs";
const s6 = SCENARIO_SPECS.find((s) => s.id === "S6")!;
function runtime() {
  const cells = UX_VIEWPORTS.flatMap(({ label, width, height }) => UX_THEMES.map((theme) => ({
    viewport: `${width}x${height}`, assistantViewport: `${width}x${height}`, assistantTheme: theme,
    viewportLabel: label, theme, totalControls: 2, workControls: 1, assistantControls: 1, clippedCount: 0, occludedCount: 0,
    horizontalOverflowPx: 0, errorCount: 0,
  })));
  const snapshot = { jsHeapUsedMB: 1, domNodes: 1, jsEventListeners: 1 };
  return {
    chromeResult: {
      available: true,
      performance: {
        transitions: TIMING_STEPS.map(label => ({ label, ms: 1 })),
        loadReadyMs: 1, interactionP95Ms: 1, fps: 60, droppedFramePct: 0,
        traceSummary: { complete: true, totalEvents: 1, longTaskCount: 0, tbtMs: 0 },
      },
      memory: { visitedSurfaces: [...MEMORY_STEPS], before: snapshot, after: snapshot, heapDeltaMB: 0, listenersDelta: 0, nodesDelta: 0 },
      uxMatrix: {
        cells, totalControls: cells.reduce((n, c) => n + c.totalControls, 0), clippedCount: 0, occludedCount: 0,
        zeroClipRatePct: 100, zeroOcclusionRatePct: 100, overflowCellFails: 0, runtimeErrorCount: 0,
      },
    },
    bundleAssets: { available: true, initialTotalGzipKB: 1, lazyChunkRatioPct: 0 },
    hostdRuntime: { available: true, rssMB: 1, idleLagP99Ms: 1, loadLagP99Ms: 1 },
    perfSuiteCheck: completeSuite(s6.checks[0]),
  };
}

test("S6 requires all four distinct nonempty cells, trace, GC, host, bundle, and the real desktop suite", () => {
  const input = runtime();
  const pass = evaluateS6PerformanceAndUxScenario(s6, input);
  assert.ok(pass.ok, pass.evidence);
  assert.equal(pass.checks[0].cases.length, pass.checks[0].totalCases);
  for (const mutate of [
    (p) => { p.chromeResult.performance = null; },
    (p) => { p.chromeResult.performance.traceSummary.totalEvents = 0; },
    (p) => { p.chromeResult.performance.traceSummary.complete = false; },
    (p) => { p.chromeResult.uxMatrix.cells[0].assistantTheme = ""; },
    (p) => { p.chromeResult.performance.fps = NaN; },
    (p) => { p.chromeResult.performance.transitions.pop(); },
    (p) => { p.chromeResult.performance.transitions[0].ms *= 2; },
    (p) => { p.chromeResult.memory.visitedSurfaces.reverse(); },
    (p) => { p.chromeResult.uxMatrix.cells[0].assistantControls = 0; },
    (p) => { p.chromeResult.memory = {}; },
    (p) => { p.chromeResult.uxMatrix = {}; },
    (p) => { p.chromeResult.uxMatrix.cells[0].totalControls = 0; },
    (p) => { p.chromeResult.uxMatrix.cells[0] = p.chromeResult.uxMatrix.cells[1]; },
    (p) => { p.chromeResult.uxMatrix.cells.pop(); },
    (p) => { p.chromeResult.uxMatrix.cells[0].clippedCount = 1; },
    (p) => { p.chromeResult.uxMatrix.cells[0].clippedSample = [{}]; },
    (p) => { p.hostdRuntime = { available: true }; },
    (p) => { p.bundleAssets = null; },
    (p) => { p.perfSuiteCheck = null; },
    (p) => { p.perfSuiteCheck.cases = []; },
  ]) {
    const probe = runtime();
    mutate(probe);
    const result = evaluateS6PerformanceAndUxScenario(s6, probe);
    assert.equal(result.ok, false, String(mutate));
    assert.equal(result.score, 0, String(mutate));
    assert.ok(result.deductions.length, String(mutate));
  }
});

test("a single real clip is a failed S6 check even when every other metric is healthy", () => {
  const input = runtime();
  const ux = input.chromeResult.uxMatrix;
  ux.cells[0].clippedCount = ux.clippedCount = 1;
  ux.zeroClipRatePct = round2(100 * (ux.totalControls - ux.clippedCount) / ux.totalControls);
  const result = evaluateS6PerformanceAndUxScenario(s6, input);
  assert.equal(result.ok, false);
  assert.equal(result.checks[0].ok, false);
  assert.equal(result.passedCases, result.totalCases - 1);
  assert.match(result.evidence, /裁切/);
  const composite = computeScenarioComposite(SCENARIO_SPECS.map((s) => s === s6 ? result : {
    id: s.id, weight: s.weight, status: "measured", ok: true, score: 100,
  }));
  assert.equal(composite.incomplete, false);
  assert.equal(composite.gradeCapped, true);
  assert.match(composite.gradeLabel, /S6 未通过/);
});
