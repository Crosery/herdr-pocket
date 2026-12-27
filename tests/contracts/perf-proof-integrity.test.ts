import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateEvidence, limits, parseBudget, verifyBudgetChange } from "../../scripts/verify/perf-proof.mjs";
import { parsePerfResults } from "../../scripts/verify/perf.mjs";

// Exercise the parser at each real boundary, then change only one input.
// The real, unfiltered benchmark runs independently of these negative controls.
const readings = Object.entries(limits as Record<string, Record<string, Record<string, string>>>).flatMap(
  ([, scenarios]) => Object.entries(scenarios).map(([id, spec]) => ({
    id,
    title: id,
    metrics: Object.entries(spec).map(([metric, budget]) => {
      const { unit, limit } = parseBudget(budget);
      return { metric, measured: limit, budget, unit, pass: true };
    }),
  })),
);
const all = () => ({
  suite: "all",
  summary: { tests: readings.length, pass: readings.length, skipped: 0, fail: 0 },
  filtered: false,
  markers: readings.length,
  scenarios: structuredClone(readings),
});
const reject = (input: ReturnType<typeof all>) => {
  const { gaps, metrics } = evaluateEvidence(input);
  assert(gaps.length || metrics.some((m: { pass: boolean }) => !m.pass), "incomplete evidence was accepted");
};

test("require full, unique benchmark reports and a clean test summary", () => {
  const input = all();
  const tap = readings.map(row => "# __PERF_RESULT__:" + JSON.stringify(row)).join("\n");
  input.scenarios = parsePerfResults(tap);
  assert.deepEqual(input.scenarios, readings);
  assert(readings.length > 0);
  assert(evaluateEvidence(input).metrics.every((m: { pass: boolean }) => m.pass));
  assert.deepEqual(evaluateEvidence(input).gaps, []);
  reject({ ...input, markers: input.markers + 1 });
  reject({ ...input, summary: { ...input.summary, skipped: 1 } });
  reject({ ...input, summary: { ...input.summary, pass: input.summary.tests - 1 } });
  for (const [index] of readings.entries()) {
    const missing = all();
    missing.scenarios.splice(index, 1);
    missing.markers--;
    missing.summary.pass--;
    missing.summary.tests--;
    reject(missing);
    const repeated = all();
    repeated.scenarios[index] = repeated.scenarios[(index + 1) % readings.length]!;
    reject(repeated);
  }
  // Only explicit filtering may select a subset. It may not omit a metric.
  const partial = all();
  partial.scenarios.splice(1);
  partial.summary.pass = partial.summary.tests = partial.markers = 1;
  partial.filtered = true;
  assert.deepEqual(evaluateEvidence(partial).gaps, []);
  partial.scenarios[0]!.metrics.pop();
  reject(partial);
});

test("recalculate every metric even if the producer reports a pass", () => {
  for (const [s, row] of readings.entries()) {
    for (const [i, m] of row.metrics.entries()) {
      const { op } = parseBudget(m.budget);
      for (const patch of [
        { measured: m.measured + (op === ">=" ? -1 : 1) },
        { measured: NaN },
        { measured: -1 },
        { unit: "" },
        { budget: "" },
        { pass: "false" },
        { pass: false },
      ]) {
        const input = all();
        Object.assign(input.scenarios[s]!.metrics[i]!, patch);
        reject(input);
      }
      const duplicate = all();
      duplicate.scenarios[s]!.metrics.push(m);
      reject(duplicate);
    }
  }
});

test("the PR ratchet rejects removing, weakening or changing units for any metric", () => {
  verifyBudgetChange(limits, structuredClone(limits));
  for (const [group, scenarios] of Object.entries(limits as Record<string, Record<string, Record<string, string>>>)) {
    for (const [scenario, metrics] of Object.entries(scenarios)) {
      for (const [metric, budget] of Object.entries(metrics)) {
        const next = structuredClone(limits);
        const target = next[group][scenario];
        delete target[metric];
        assert.throws(() => verifyBudgetChange(limits, next), /Removed metric/);
        const { op, limit, unit } = parseBudget(budget);
        target[metric] = [op, limit + (op === ">=" ? -1 : 1), unit].join(" ");
        assert.throws(() => verifyBudgetChange(limits, next), /Weaker budget/);
        target[metric] = [op, limit, unit === "ms" ? "fps" : "ms"].join(" ");
        assert.throws(() => verifyBudgetChange(limits, next), /Weaker budget/);
      }
    }
  }
});
