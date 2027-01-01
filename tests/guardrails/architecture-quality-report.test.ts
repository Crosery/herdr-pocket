import assert from "node:assert/strict";
import test from "node:test";
import { renderPairHtml } from "../../scripts/verify/quality/report.mjs";

test("paired report separates missing evidence, raw failures and score deltas without interpreting labels as markup", () => {
  const side = {
    score: 100, families: { architecture: 100 }, phases: { probe: 0 }, inventory: {},
    dimensions: [{ id: "layering", score: 100, measured: true, evidence: "no inversions" }],
    metrics: [{ scenario: "PERF-03", metric: "event-loop", median: 0, unit: "ms", values: [0], budget: 0, ok: true }],
  };
  const probe = { graph: { ok: true, dimensions: [] }, audits: { monoliths: 0, excessLines: 0 } };
  const dirty = "<script>not markup</script>";
  const html = renderPairHtml({
    meta: { head: dirty, dirty: true, baseline: { tag: "baseline" }, runId: "fixture" },
    before: { probe }, after: { probe },
    quality: {
      before: side,
      after: { ...side, dimensions: [{ id: "layering", score: 0, measured: false }],
        metrics: [{ ...side.metrics[0], median: null, values: [], ok: false }] },
      ok: false, removed: [dirty], newlyFailing: [], recovered: [], blockers: ["incomplete"],
    },
  });
  assert.match(html, /发布阻断/);
  assert.match(html, /缺测计零/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script|NaN|undefined/);
});
