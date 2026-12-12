import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerHooks } from 'node:module';
import ts from 'typescript';
import { computeTurnTelemetry } from '@herdr-pocket/protocol';

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.tsx')) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});

test('the glass gauge retains its scale and cache pill without duplicating context, model or cost', async () => {
  const { AgentUsageCard } = await import('../src/components/AgentUsageCard.tsx');
  const agent = { key: 'test', model: 'example-model', harness: 'codex', status: 'working' };
  const session = { input: 1000, cacheRead: 3000, cacheWrite: 0, output: 100, reasoning: 0, costUsd: 4.93,
    todayCostUsd: 4.93, steps: 8, todaySteps: 8, turns: 1, prompts: 1, unpricedSteps: 0,
    contextTokens: 124800, contextLimit: 200000 };
  const report = { harness: 'codex', session, models: [], quotas: [], day24h: null, day7d: null };
  const html = renderToStaticMarkup(createElement(AgentUsageCard, { agent, report,
    telemetry: computeTurnTelemetry([], report, agent), loading: false, error: null, onRefresh() {}, onClose() {} }));
  const text = html.replace(/<[^>]*>/g, ' ');
  for (const token of ['62.4%', 'example-model', '$4.93', '150k', '100k', '50k']) assert.equal(text.split(/\s+/).filter(word => word === token).length, 1, token);
  assert.match(html, /usage-vial-svg/);
  assert.match(html, /usage-cache-bar-fill/);
  assert.equal(html.split('role="progressbar"').length - 1, 1);
  assert.doesNotMatch(html, /NaN|Infinity/);
});
