import assert from 'node:assert/strict';
import test from 'node:test';
import * as protocol from '../src/index.ts';

test('an exact selection is idempotent only when every requested dimension is known and equal', () => {
  const current = { currentModel: 'provider/model', currentThinking: 'high' };
  for (const request of [
    { modelId: ' Provider/Model ' }, { thinkingLevel: ' HIGH ' },
    { modelId: 'provider/model:high' }, { modelId: 'provider/model', thinkingLevel: 'high' },
  ]) assert.equal(protocol.isModelSelectionCurrent(request, current), true);
  for (const request of [
    {}, { modelId: 'model' }, { modelId: 'provider/model-fast' }, { modelId: 'another/model' },
    { modelId: 'provider/model:low' }, { modelId: '@default' }, { thinkingLevel: 'persistent' },
    { modelId: 'provider/model', thinkingLevel: 'medium' },
  ]) assert.equal(protocol.isModelSelectionCurrent(request, current), false);
  assert.equal(protocol.isModelSelectionCurrent({ thinkingLevel: 'high' }, { currentModel: 'provider/model' }), false);
  assert.equal(protocol.isModelSelectionCurrent({ modelId: 'p/m:8b' }, { currentModel: 'p/m' }), false);
  assert.equal(protocol.isModelSelectionCurrent({ modelId: 'p/m:high' }, { currentModel: 'p/m:high' }), true);
});

test('a submitted selector with an embedded effort needs fresh observed effort evidence too', () => {
  const request = { modelId: 'provider/model:low' };
  const receipt = { application: 'observed' as const, currentModel: 'provider/model', currentThinking: 'low' };
  assert.ok(protocol.isModelSwitchConfirmed(request, receipt));
  assert.ok(!protocol.isModelSwitchConfirmed(request, { ...receipt, currentThinking: 'high' }));
  assert.ok(!protocol.isModelSwitchConfirmed(request, { ...receipt, application: 'submitted' }));
});

test('a hyphen is part of the model ID, only a colon is an explicit effort command', () => {
  const current = { currentModel: 'p/carbon-high', currentThinking: 'low' };
  assert.ok(protocol.isModelSelectionCurrent({ modelId: 'p/carbon-high' }, current));
  assert.ok(!protocol.isModelSelectionCurrent({ modelId: 'p/carbon' }, current));
  assert.ok(!protocol.isModelSelectionCurrent({ thinkingLevel: 'high' }, { currentModel: 'p/carbon-high' }));
});

test('a pending non-Codex write also holds dependent prompts and never replays after restore', () => {
  assert.ok(protocol.shouldQueueChatPrompt(false, { applying: true }));
  assert.ok(protocol.restoreSwitchState({ harness: 'claude', applying: true }).failure);
  assert.equal(protocol.restoreSwitchState({ harness: 'claude', failure: 'rejected' }).failure, 'rejected');
});
