import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Relay } from '../src/server.ts';

async function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pocket-board-'));
  const dbPath = join(dir, 'test.db');
  const open = () => new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  let relay = open();
  let port = await relay.listen(0, '127.0.0.1');
  t.after(async () => { await relay.close(); rmSync(dir, { recursive: true, force: true }); });
  const user = (kind: 'host' | 'viewer') => relay.store.createDevice({ kind, name: 'fixture' }).token;
  const a = user('viewer'), b = user('viewer'), host = user('host');
  const request = async (token: string, patch?: unknown, after = 0) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/assistant/workspace?after=${after}`, {
      method: patch ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(patch ? { body: JSON.stringify(patch) } : {}),
    });
    return { status: res.status, body: await res.json() as any };
  };
  return { a, b, host, request, restart: async () => {
    await relay.close();
    assert.ok(!readFileSync(dbPath).includes('archive the reports before Monday'));
    relay = open(); port = await relay.listen(0, '127.0.0.1');
  } };
}
const task = { id:'task-a', title:'test', goal:'archive the reports before Monday', status:'todo', dateKey:'backlog', priority:'p0', source:'manual', createdAt:1, updatedAt:1,
  trace: { sessionSnapshot:{ agentKey:'fixture/hc:tab', title:'archived thread', harness:'codex', sessionKey:'codex:fixture', capturedAt:10 },
    messages: Array.from({length:64}, (_,i)=>({id:`m-${i}`,role:'assistant',text:`step ${i}`,ts:i})),executionResult:'done' } };
const put = { kind:'task', id:task.id, base:0, mutation:'write-1', value:task };

test('only paired viewers share durable goals, messages, snapshots and execution results across relay restart', async t => {
  const f = await setup(t);
  for (const denied of ['',f.host]) {
    assert.equal((await f.request(denied)).status,401);
    assert.equal((await f.request(denied,put)).status,401);
  }
  const saved = await f.request(f.a,put);
  assert.equal(saved.status,200);
  assert.ok(saved.body.saved && saved.body.row.version > 0 && saved.body.row.savedAt > 0);
  await f.restart();
  const remote = await f.request(f.b);
  assert.deepEqual(remote.body.rows,[saved.body.row]);
  assert.deepEqual(remote.body.rows[0].value,task);
  assert.deepEqual((await f.request(f.a,put)).body,saved.body);
  assert.deepEqual((await f.request(f.b,undefined,saved.body.row.version)).body.rows,[]);
});

test('concurrent writers use versions, never clocks, and stale clients cannot resurrect a deletion', async t => {
  const f = await setup(t);
  const replies = await Promise.all(Array.from({length:64}, (_,i) => f.request(i%2?f.a:f.b,{...put,mutation:`race-${i}`,value:{...task,title:`rev-${i}`,updatedAt:i%2?1:9999999999999}})));
  const wins = replies.filter(x=>x.body.saved);
  assert.equal(wins.length,1);
  const winner = wins[0]!.body.row;
  assert.ok(replies.every(x=>x.body.row.version === winner.version));
  const drop = await f.request(f.b,{ ...put, base:winner.version,mutation:'delete',value:null });
  assert.ok(drop.body.saved);
  assert.equal(drop.body.row.value,null);
  await f.restart();
  const stale = await f.request(f.a,{...put,base:winner.version});
  assert.equal(stale.body.saved,false);
  assert.deepEqual(stale.body.row,drop.body.row);
});

test('all assistant source families, including both GitHub streams, round trip without fetching the target', async t => {
  const f = await setup(t);
  const sources = ['pocket','qq','webhook','custom','github','github','rss'].map((kind,i) => {
    const id=`src-${i}`;
    const value={id,kind,name:kind,target:kind==='github'?'owner/repo':'https://pocket.example.com/feed',enabled:false,createdAt:10,
      ...(kind==='github'?{feedKind:i===4?'github-issues':'github-releases',linkedFeedId:`feed-${i}`}:{})};
    return {kind:'source',id,base:0,mutation:id,value};
  });
  for (const item of sources) assert.equal((await f.request(f.a,item)).body.saved,true);
  await f.restart();
  assert.deepEqual((await f.request(f.b)).body.rows.map((r:any)=>r.value),sources.map(s=>s.value));
});

test('reject malformed operations, forged acknowledgements and excessive payloads without replacing good data', async t => {
  const f=await setup(t);
  for(const bad of [{...put,value:{...task,trace:{...task.trace,cloudSyncedAt:1}}},{...put,value:{...task,id:'other'}},
    {...put,kind:'other'}, {...put,base:-1}, {...put,id:'__proto__'}, {...put,mutation:''}, {...put,value:{...task,unknown:true}},
    {...put,value:{...task,trace:{messages:[{ts:1,text:2}]}}}, {...put,value:{...task,notes:'x'.repeat(1024*1024)}}]) {
    assert.ok([400,413].includes((await f.request(f.a,bad)).status));
  }
  assert.deepEqual((await f.request(f.a)).body.rows,[]);
});
