import assert from 'node:assert/strict';
import test from 'node:test';
import type { Agent } from '@herdr-pocket/protocol';
import { Host } from '../src/host.ts';
import * as observed from '../src/observedModels.ts';

test('ambiguous picker repaints are read again without resubmitting or mixing different screens', async () => {
  const request = { modelId: 'a/model', thinkingLevel: 'low' };
  const screens = [
    { currentModel: 'a/previous', currentThinking: 'low' },
    { currentModel: 'a/model', currentThinking: 'high' },
    { currentModel: 'a/model', currentThinking: 'low' },
  ];
  let reads = 0;
  const result = await observed.readSwitchReceipt(request, async () => screens[reads++]!, async () => {});
  assert.equal(reads, 3);
  assert.deepEqual(result, screens[2]);
  let attempts = 0;
  const stale = await observed.readSwitchReceipt(request, async () => screens[attempts++ % 2]!, async () => {});
  assert.ok(attempts > 1 && attempts < 100);
  assert.equal(stale, undefined);
  await assert.rejects(observed.readSwitchReceipt(request, async () => { throw Error('rebound'); }, async () => {}), /rebound/);
});

test('a bound identical model and effort never open a picker, even if the queue repeats the RPC', async t => {
  const id = 'fixture';
  const host = new Host({ config: { deviceId: id, name: id, token: 'fixture', server: 'http://localhost:9' }, readOnly: false, autoStartUniflo: false, log: () => {} });
  t.after(() => host.stop());
  const agent: Agent = { deviceId: id, key: id + '/hc:pane', localId: 'pane', source: 'hc', harness: 'codex', status: 'idle', isShell: false, updatedAt: 0, sessionKey: 'codex:fixture', model: 'provider/model', thinkingLevel: 'high', programPid: 21 };
  host.agents = [agent];
  host['selfByKey'].set(agent.key, agent);
  host['selfByLocal'].set(agent.localId, agent);
  host.hc.terminals.set(agent.localId, { address: agent.localId, foreground: { pid: 21, name: 'codex' }, status: { state: 'idle', app: 'codex' } } as never);
  host.hc.send = host.hc.input = host.hc.keys = async () => assert.fail('must not write');
  host.hc.snapshotText = async () => assert.fail('must not invoke terminal');
  const select = (pid: number) => host['handlers']['agent.setModel']({ agent: agent.key, modelId: agent.model, thinkingLevel: agent.thinkingLevel, target: { sessionKey: agent.sessionKey, programPid: pid, model: agent.model } }, 'viewer');
  for (let i = 0; i < 8; i++) assert.equal((await select(21)).application, 'observed');
  await assert.rejects(select(22), /已更换/);
});
