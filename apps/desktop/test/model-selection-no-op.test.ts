import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { schedulePendingModelSwitch, chatQueueStore, cancelPendingModelSwitch } from '../src/lib/chatQueue.ts';

test('reselecting a known model or a queued selection does not create or replace pending work', () => {
  const agent = { deviceId: 'fixture', key: 'fixture/hc:tab', harness: 'codex', model: 'a/test', thinkingLevel: 'high', programPid: 31 };
  const start = chatQueueStore.get();
  assert.equal(schedulePendingModelSwitch(agent, { modelId: 'a/test', thinkingLevel: 'high' }), null);
  assert.equal(chatQueueStore.get(), start);
  const first = schedulePendingModelSwitch(agent, { modelId: 'b/test', thinkingLevel: 'high' });
  assert.ok(first);
  try {
    for (let i = 0; i < 1024; i++) assert.equal(schedulePendingModelSwitch(agent, { modelId: 'b/test', thinkingLevel: 'high' }), first);
    assert.equal(chatQueueStore.get().pendingSwitchByAgent[agent.key], first);
  } finally { cancelPendingModelSwitch(agent.key); }
});

test('desktop and mobile stop exact choices before queuing or writing and gate success on a receipt', () => {
  for (const [path, marker] of [
    ['../src/views/AgentsView.tsx', 'const runModelOrThinkingSwitch ='],
    ['../../mobile/src/components/detail.tsx', 'function applyModelOrThinking('],
  ]) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    const action = source.slice(source.indexOf(marker), source.indexOf(marker) + 7000);
    const check = action.indexOf('isModelSelectionCurrent(');
    assert.ok(check > 0 && check < action.search(/schedule(?:MobilePendingSwitch|PendingModelSwitch)\(/));
    assert.match(action, /if \(!isModelSwitchConfirmed\(/);
  }
});

test('unconfirmed non-Codex changes keep their dependent prompt and never resubmit on drain', async t => {
  const { drainAgentQueueIfReady, enqueuePrompt, resetChatQueueForTest } = await import('../src/lib/chatQueue.ts');
  const { DEMO_URL, mockApi } = await import('../src/lib/mock.ts');
  const { liveStore, settingsStore } = await import('../src/lib/store.ts');
  const original = mockApi.call;
  const settings = settingsStore.get();
  const live = liveStore.get();
  const agent = { key: 'fixture/hc:agent', localId: 'agent', deviceId: 'fixture', source: 'hc' as const, harness: 'claude', status: 'idle' as const, isShell: false, updatedAt: 0, model: 'old' };
  const calls: string[] = [];
  t.after(() => { mockApi.call = original; settingsStore.set(settings); liveStore.set(live); resetChatQueueForTest(); });
  settingsStore.set({ ...settings, server: DEMO_URL });
  liveStore.set({ ...live, agents: { fixture: [agent] }, devices: { fixture: { id:'fixture', name:'fixture', kind:'host', online:true } } });
  mockApi.call = (async (_to: string, method: string) => {
    calls.push(method);
    if (method === 'agent.models') return { harness:'claude', models:[], canSwitch:true, currentModel:'old' };
    return { ok:true, application:'submitted', currentModel:'new' };
  }) as typeof mockApi.call;
  schedulePendingModelSwitch(agent, { modelId: 'new' });
  enqueuePrompt(agent, 'hold until confirmed', []);
  drainAgentQueueIfReady(agent);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(chatQueueStore.get().pendingSwitchByAgent[agent.key]?.failure);
  for (let i=0; i<100; i++) drainAgentQueueIfReady(agent);
  assert.deepEqual(calls, ['agent.setModel', 'agent.models']);
  assert.equal(chatQueueStore.get().queuedByAgent[agent.key]?.length, 1);
});
