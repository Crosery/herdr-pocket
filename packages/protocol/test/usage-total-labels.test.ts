import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionTotals } from '../src/turnTelemetry.ts';

const session = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, turns: 1, prompts: 1, costUsd: 46.93, steps: 388, unpricedSteps: 0 };
test('only consolidate identical measured daily and session totals, never label missing daily data as today', () => {
  assert.equal(sessionTotals(session).costScope, 'session');
  const daily = { ...session, todayCostUsd: 46.93, todaySteps: 388, todayUnpricedSteps: 0 };
  assert.equal(sessionTotals(daily).costScope, 'same');
  assert.equal(sessionTotals({ ...daily, todayCostUsd: 0 }).costScope, 'both');
  assert.equal(sessionTotals({ ...daily, subagentCostUsd: 1 }).costScope, 'both');
  assert.equal(sessionTotals({ ...daily, todaySteps: 387 }).costScope, 'both');
});
