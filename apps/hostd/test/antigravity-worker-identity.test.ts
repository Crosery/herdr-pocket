import assert from 'node:assert/strict';
import test from 'node:test';
import { UnifloAdapter, type UnifloSession } from '../src/uniflo.ts';
const parent='antigravity:parent';
function worker(i:number):UnifloSession { return { key:`antigravity:child-${i}`,parent,title:'self',harness:'antigravity',status:'idle',updated_at:i }; }
const spawn = (i:number) => ({session:parent,kind:'tool_call',name:'invoke_subagent',call_id:`s0:${i}`,input:{Role:`Role ${i}`,TypeName:'self',Prompt:`Check ${i} <b>now</b>`}});
const created = (i:number) => ({session:parent,kind:'tool_result',name:'invoke_subagent',call_id:`s0:${i}`,output:`Created the following subagent:\n${JSON.stringify({conversationId:`child-${i}`,workspaceUris:[]})}\nUse the message tool.`});
function setup(list:UnifloSession[],events:(p:URLSearchParams)=>unknown){
  const adapter=new UnifloAdapter('http://127.0.0.1:1');
  let reads=0;
  adapter['get']=async url=>{
    const p=new URL(url,'http://localhost');
    if(p.pathname==='/v1/sessions')return list;
    assert.equal(decodeURIComponent(p.pathname), `/v1/sessions/${parent}/events`);
    reads++;return events(p.searchParams);
  };
  return { adapter, reads:()=>reads };
}

test('six self workers join their own call across pages irrespective of order, timestamps and concurrent viewers',async()=>{
  const ids=[2,0,4,1,5,3];const list=ids.map(worker);
  const f=setup(list,p=>p.has('before') ? {events:ids.map(spawn),next_before:null} : {events:ids.toReversed().map(created),next_before:'4'});
  const batches=await Promise.all(Array.from({length:128},()=>f.adapter.children(parent)));
  for(const children of batches)for(const c of children){
    const i=Number(c.key.split('-').at(-1));
    assert.equal(c.title,`Role ${i}`);assert.equal(c.role,`Role ${i}`);assert.equal(c.preview,`Check ${i} now`);
    assert.equal(c.parentCall,`s0:${i}`);assert.equal(c.parent,parent);
  }
  await f.adapter.children(parent);assert.equal(f.reads(),2);
});

test('live snapshots read exact roster identities without overriding a genuine title or trusting unrelated output',async()=>{
  const list=[{...worker(0),title:'reviewed by editor'},worker(1),worker(2),worker(3),worker(4),worker(5)];
  const f=setup(list,()=>({events:[spawn(0),created(0),
    {session:parent,kind:'tool_result',name:'manage_subagents',output:'You have 1 active subagent(s):\n[{"type":"self","role":"Tester","conversationId":"child-1"}]'},
    spawn(2),{...created(2),session:'antigravity:another'},spawn(3),{...created(3),is_error:true},spawn(4),{...created(4),name:'read_file'},
    { ...spawn(5),input:JSON.stringify({Role:'Planner',Prompt:'Plan'}) },created(5)],next_before:null}));
  const a=f.adapter;
  a['live']=true;a['subSessionsLoaded']=true;a['lastSubRefreshAt']=1;
  a['childByParent'].set(parent,new Map(list.map(s=>[s.key,'idle'])));
  for(const s of list)a['subSessionsByKey'].set(s.key,s);
  const rows=await a.children(parent); const find=(i:number)=>rows.find(s=>s.key===worker(i).key)!;
  assert.equal(find(0).title,'reviewed by editor');assert.equal(find(0).role,'Role 0');assert.equal(find(1).role,'Tester');
  for(const i of [2,3,4]){assert.equal(find(i).role,undefined);assert.equal(find(i).title,undefined);}
  assert.equal(find(5).role,'Planner');
});

test('unknown child parent links never leak unrelated metadata or fabricate a role',async()=>{
  const f=setup([worker(0),{...worker(1),parent:'antigravity:other'}],()=>{throw Error('offline')});
  const rows=await f.adapter.children(parent);assert.equal(rows.length,1);assert.equal(rows[0]?.title,undefined);assert.equal(rows[0]?.role,undefined);
  const g=setup([{...worker(0),harness:'claude',title:'self',parent:'claude:root'}],()=>assert.fail('no agent-specific queries'));
  assert.equal((await g.adapter.children('claude:root'))[0]?.title,'self');assert.equal(g.reads(),0);
});
