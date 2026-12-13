import assert from 'node:assert/strict';
import { setImmediate as drain } from 'node:timers/promises';
import test from 'node:test';
import type { SubSession } from '@herdr-pocket/protocol';
import { AntigravityWorkerIdentity } from '../src/antigravityWorkerIdentity.ts';

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function group(i: number, count = 1) {
  const parent = `antigravity:team-${i}`;
  const rows: SubSession[] = Array.from({length: count}, (_, j) => ({
    key: `antigravity:c-${i}-${j}`, parent, parentCall: `call-${i}-${j}`, title: 'self',
    harness: 'antigravity', updatedAt: i, status: 'idle', children: 0,
  }));
  const page = { events: rows.map((row, j) => ({ session: parent, kind: 'tool_call', name: 'invoke_subagent',
    call_id: row.parentCall, input: { Role: `Team ${i} member ${j}`, Prompt: `Job ${i} ${j}` } })) };
  return {parent, rows, page};
}

test('parallel cold rosters wait for an available reader, coalesce per parent and never mix identities', async () => {
  const store = new AntigravityWorkerIdentity();
  const teams = [15,18,20,22,23, ...Array(43).fill(2)].map((n,i) => group(i,n));
  let live = 0, high = 0, reads = 0;
  const gate = barrier();
  const run = (team: ReturnType<typeof group>) => store.enrich(team.parent, team.rows, async () => {
    high = Math.max(++live, high);
    reads++;
    await gate.promise;
    await drain();
    live--;
    return team.page;
  });
  const all = Promise.all(Array.from({length: 32}, () => Promise.all(teams.map(run))));
  await drain();
  assert.equal(live, 4);
  gate.resolve();
  for (const results of await all) {
    for (const [i, batch] of results.entries()) for (const [j, row] of batch.entries()) {
      assert.equal(row.title, `Team ${i} member ${j}`);
      assert.equal(row.preview, `Job ${i} ${j}`);
    }
  }
  assert.equal(high, 4);
  assert.equal(reads, teams.length);
  assert.equal(live, 0);
});

test('a changed roster arriving during a cold lookup is not served metadata for an older child list', async () => {
  const store = new AntigravityWorkerIdentity();
  const a = group(1), b = group(1,2);
  let reads = 0;
  const gate = barrier();
  const old = store.enrich(a.parent, a.rows, async () => { reads++; await gate.promise; return a.page; });
  const live = Array.from({length: 64}, () => store.enrich(b.parent, b.rows, async () => { reads++; return b.page; }));
  gate.resolve();
  await old;
  for (const batch of await Promise.all(live)) assert.equal(batch[1]?.role, 'Team 1 member 1');
  assert.equal(reads, 2);
});

test('clearing the adapter drops queued work, fences late results and allows a fresh lookup', async () => {
  const store = new AntigravityWorkerIdentity();
  const gate = barrier();
  let reads = 0;
  const jobs = Array.from({length: 40}, (_,i) => {
    const g = group(i);
    return store.enrich(g.parent, g.rows, async () => { reads++; await gate.promise; return g.page; });
  });
  await drain();
  store.clear();
  gate.resolve();
  await Promise.all(jobs);
  assert.equal(reads, 4);
  const g = group(0);
  const fresh = await store.enrich(g.parent, g.rows, async () => { reads++; return g.page; });
  assert.equal(reads, 5);
  assert.equal(fresh[0]?.role, 'Team 0 member 0');
});
