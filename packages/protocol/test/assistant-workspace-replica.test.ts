import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceReplica, createDemoWorkspace, type WorkspaceApi, type WorkspaceDocument } from '../src/index.ts';

const task = (title:string): WorkspaceDocument => ({kind:'task',value:{id:'abc',title,dateKey:'backlog',source:'manual',priority:'p1',status:'todo',createdAt:1,updatedAt:1}});
function fixture() {
  const relay=createDemoWorkspace();
  const api: WorkspaceApi={ read:async cursor=>relay.read(cursor),write:async change=>relay.write(change) };
  let seq=0;
  const create=() => new WorkspaceReplica(undefined, () => 'mutation-'+(++seq));
  return {api,create};
}

test('a late ack advances the base without certifying a newer draft', async () => {
  const {api,create}=fixture();const c=create();
  c.edit('abc',task('one'));
  let calls=0;
  await c.sync({...api, write:async change=>{
    calls++;
    const result=await api.write(change);
    c.edit('abc',task('two'));
    return result;
  }});
  assert.equal(calls,1);
  assert.equal(c.pending,1);
  assert.equal(c.entries['task:abc']?.savedAt,undefined);
  await c.sync(api);
  assert.equal(c.pending,0);
  assert.ok(c.entries['task:abc']?.savedAt);
  const b=create();await b.sync(api);
  assert.deepEqual(b.entries['task:abc']?.value,task('two').value);
});

test('a lost receipt can be recovered following restart without a second committed version', async () => {
  const {api,create}=fixture();const a=create();
  a.edit('abc',task('first'));
  await assert.rejects(a.sync({...api,write:async change=>{await api.write(change);throw Error('lost');}}));
  assert.equal(a.pending,1);
  const b=new WorkspaceReplica(JSON.parse(JSON.stringify(a.exportState())),()=> 'another');
  await b.sync(api);
  assert.equal(b.pending,0); assert.equal(b.entries['task:abc']?.version,1);
  assert.equal((await api.read(0)).rows.length,1);
});

test('conflicts keep both edits, require an explicit choice and never resurrect a deleted card automatically',async()=>{
  const {api,create}=fixture(); const a=create(),b=create();
  a.edit('abc',task('first')); await a.sync(api); await b.sync(api);
  a.edit('abc',task('local')); b.edit('abc',task('other')); await b.sync(api); await a.sync(api);
  assert.deepEqual(a.entries['task:abc']?.value,task('local').value);
  assert.deepEqual(a.entries['task:abc']?.conflict?.value,task('other').value);
  assert.equal(a.conflicts,1);
  await a.sync({...api,write:async()=>assert.fail('unexpected replay')});
  a.resolve('task:abc','local');await a.sync(api);await b.sync(api);
  assert.deepEqual(b.entries['task:abc']?.value,task('local').value);
  a.edit('abc',{kind:'task',value:null});b.edit('abc',task('stale')); await a.sync(api);await b.sync(api);
  assert.equal(b.conflicts,1); b.resolve('task:abc','remote'); assert.equal(b.entries['task:abc']?.value,null);
  assert.equal(b.pending,0);
});

test('all pages arrive in order and a broken acknowledgement cannot mark a draft saved', async()=>{
  const {api,create}=fixture(); const a=create();
  for(let i=0;i<257;i++)a.edit('card-'+i,{kind:'source',value:{id:'card-'+i,name:'test',kind:'rss',target:'feed',enabled:true,createdAt:1}});
  await a.sync(api);const b=create();await b.sync(api);assert.equal(Object.keys(b.entries).length,257);
  b.edit('abc',task('pending'));
  await assert.rejects(b.sync({...api,write:async()=>({saved:true,row:(await api.read(0)).rows[0]!})}));
  assert.equal(b.pending,1);
});
