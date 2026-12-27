import assert from "node:assert/strict";
import { test } from "node:test";
import { isWorkCompletionTurn, type AgentSource, type AgentStatus } from "../src/index.ts";

test("only an hc completion can consume a single completed-turn increment", () => {
  const sources: AgentSource[] = ["hc", "herdr", "uniflo"];
  const states: AgentStatus[] = ["working", "done", "blocked", "idle", "unknown"];
  for (const source of sources) for (const status of states) {
    const stop = { source, status };
    const done = status === "done";
    assert.equal(isWorkCompletionTurn(undefined, stop), done, "legacy hosts without a counter");
    for (const turn of [0, 1, Number.MAX_SAFE_INTEGER - 1]) {
      assert.equal(isWorkCompletionTurn(turn, { ...stop, turn }), done);
      assert.equal(isWorkCompletionTurn(turn, { ...stop, turn: turn + 1 }), done && source === "hc");
      assert.equal(isWorkCompletionTurn(turn + 1, { ...stop, turn }), false);
      assert.equal(isWorkCompletionTurn(turn, { ...stop, turn: turn + 2 }), false);
      assert.equal(isWorkCompletionTurn(turn, stop), false);
      assert.equal(isWorkCompletionTurn(undefined, { ...stop, turn }), false);
    }
  }
});

test("malformed or imprecise counters are not completion evidence, even when equal", () => {
  const end = { source: "hc", status: "done" } as const;
  // Even a fractional start can round to a safe integer on increment (MIN_VALUE + 1 === 1).
  for (const invalid of [-1, 0.5, Number.MIN_VALUE, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(isWorkCompletionTurn(invalid, { ...end, turn: invalid }), false);
    assert.equal(isWorkCompletionTurn(invalid, { ...end, turn: invalid + 1 }), false);
    assert.equal(isWorkCompletionTurn(invalid - 1, { ...end, turn: invalid }), false);
  }
  const last = Number.MAX_SAFE_INTEGER;
  assert.equal(isWorkCompletionTurn(last, { ...end, turn: last }), true);
  assert.equal(isWorkCompletionTurn(last, { ...end, turn: last + 1 }), false);
});
