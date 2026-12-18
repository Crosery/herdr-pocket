import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { runTaskCompletionBenchmark } from "../../scripts/verify/task-completion-benchmark.mjs";

describe("Permanent Task Completion Lifecycle Benchmark (36 scenarios across 6 links)", () => {
  test("achieves 100% precision (0 false positives), >= 95% recall, >= 0.975 F1, and <= 25ms p95 latency", async () => {
    const report = await runTaskCompletionBenchmark();
    assert.equal(report.totalScenarios, 36);
    assert.equal(report.metrics.falsePositives, 0, "zero false positives allowed across adversarial traps");
    assert.equal(report.metrics.precision, 1);
    assert.ok(report.metrics.recall >= 0.95, `recall ${report.metrics.recall} < 0.95`);
    assert.ok(report.metrics.f1 >= 0.975, `f1 ${report.metrics.f1} < 0.975`);
    assert.ok(report.metrics.p95LatencyMs <= 25, `p95 ${report.metrics.p95LatencyMs}ms > 25ms`);
    assert.equal(report.ok, true);
  });
});
