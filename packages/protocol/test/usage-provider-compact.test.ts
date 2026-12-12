import test from 'node:test';
import assert from 'node:assert/strict';
import * as usage from '../src/turnTelemetry.ts';

const now = 1_800_000_000_000;
const rows = [
  { provider: 'openai', label: 'weekly', usedPct: 23 },
  { provider: 'google', label: '5h · Gemini', usedPct: 1.1 },
  { provider: 'google', label: '7d · Gemini', usedPct: 97, resetAt: now + 114 * 3_600_000, windowMinutes: 10_080 },
];

test('usage card shows alerts for the current provider only and omits repeated provider and percentages', () => {
  const data = usage.usageQuotaSummary(rows, 'codex', 'gpt-5', 20, now);
  const current = usage.selectUsageProvider(data, 'openai');
  assert.equal(current.alerts.length, 0);
  assert.equal(usage.selectUsageProvider(data, 'unavailable').active, data.groups[0]);
  const gemini = usage.selectUsageProvider(data, 'google');
  assert.equal(gemini.alerts.length, 1);
  assert.equal(gemini.alerts[0]?.remainPct, 3);
  assert.doesNotMatch(gemini.hint, /Gemini|%|重置/i);
  assert.match(gemini.hint, /耗尽|不足/);
  assert.ok(gemini.alerts[0]?.headline.includes('3%'));
  assert.deepEqual(gemini.active?.bars.map(b => b.windowLabel).sort(), ['5h窗口', '周额度']);
});

test('quota labels preserve distinct plans and do not turn 17d into a week', () => {
  const groups = usage.groupQuotasByProvider(['7d · Gemini', '7d · Pro', '17d', '5h · Flash'].map(label => ({ provider: 'google', label, usedPct: 12 })), now);
  assert.deepEqual(groups[0]?.bars.map(b => b.windowLabel), ['周额度', '周额度 · Pro', '17d', '5h窗口 · Flash']);
  const none = usage.selectUsageProvider(usage.usageQuotaSummary([], 'codex', undefined, 20, now), 'google');
  assert.equal(none.active, undefined);
  assert.equal(none.hint, '');
});
