import test from "node:test";
import assert from "node:assert/strict";
import {
  createUsageRequests,
  computeTurnTelemetry,
  mergeLiteUsageReport,
  type ConvEvent,
} from "@herdr-pocket/protocol";
test("manual refresh wins over stale callbacks; completion of older requests cannot hide loading", () => {
  const requests = createUsageRequests();
  const background = requests.start("a", true)!;
  const one = requests.start("a", false)!;
  assert.equal(background.current(), false);
  assert.equal(requests.start("a", true), undefined);
  const two = requests.start("a", false)!;
  assert.equal(one.finish(), false);
  assert.equal(two.current(), true);
  assert.equal(background.finish(), false);
  assert.equal(two.finish(), true);
  assert.equal(requests.pending("a"), false);
  const pending = requests.start("a", true)!;
  requests.reset();
  assert.equal(pending.current(), false);
});
test("partial usage cannot inherit stale context and turns from another response", () => {
  const base = {
    harness: "test",
    sessionKey: "one",
    models: [],
    quotas: [],
    session: {
      input: 0,
      output: 0,
      costUsd: 0,
      unpricedSteps: 0,
      turns: 1,
      prompts: 1,
      steps: 1,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    },
    day24h: null,
    day7d: null,
  };
  const prev = { ...base, session: { ...base.session, subagentCount: 3, contextPct: 53, todaySteps: 4 } };
  assert.deepEqual(JSON.parse(JSON.stringify(mergeLiteUsageReport(prev, base).session)), {
    ...base.session,
    subagentCount: 3,
  });
  assert.equal(mergeLiteUsageReport(prev, { ...base, sessionKey: "two" }).session?.subagentCount, undefined);
});
test("out-of-order timestamp at turn start cannot mask later valid TTFT and end", () => {
  const events = [
    { kind: "turn_start", ts: 500 },
    { kind: "assistant_message", ts: 410 },
    { kind: "reasoning", ts: 1100 },
    { kind: "usage", ts: 1800, output: 100 },
    { kind: "turn_end", ts: 2100 },
    { kind: "turn_end", ts: 120 },
  ] as ConvEvent[];
  const t = computeTurnTelemetry(events, null);
  assert.equal(t.ttftMs, 600);
  assert.equal(t.tps, 100);
});
