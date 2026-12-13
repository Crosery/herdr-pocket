import assert from 'node:assert/strict';
import test from 'node:test';
import { clearHostQuotasStoreForTest, fetchHostQuotas, getHostQuotasSnapshot, setHostQuotasSnapshot } from '../src/lib/hostQuotasStore.ts';

const result = (usedPct: number) => ({ quotas: [{provider:'openai', source:'codex', account:'sa***@example.com', label:'week', usedPct}], updatedAt: 1, sources:['codex'] });
test('an old poll cannot undo an explicit account refresh or resurrect a removed host', async t => {
  t.after(clearHostQuotasStoreForTest);
  for (const clearing of [false, true]) {
    const deferred = Promise.withResolvers<ReturnType<typeof result>>();
    const poll = fetchHostQuotas('device', {rpcCallImpl: () => deferred.promise});
    if (clearing) setHostQuotasSnapshot('device', null);
    else await fetchHostQuotas('device', {forceRefresh:true, rpcCallImpl: async () => result(6)});
    deferred.resolve(result(100));
    await poll;
    assert.deepEqual(getHostQuotasSnapshot('device').quotas.map(b => b.usedPct), clearing ? [] : [6]);
  }
});
test('transport errors make cached windows stale, an authoritative empty result clears them', async t => {
  t.after(clearHostQuotasStoreForTest);
  setHostQuotasSnapshot('device', result(6));
  await fetchHostQuotas('device', {rpcCallImpl: async () => { throw new Error('offline'); }});
  assert.equal(getHostQuotasSnapshot('device').quotas[0]?.stale, true);
  setHostQuotasSnapshot('device', {quotas:[], updatedAt:1, sources:[]});
  assert.deepEqual(getHostQuotasSnapshot('device').quotas, []);
});
