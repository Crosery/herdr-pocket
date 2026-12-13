import assert from 'node:assert/strict';
import test from 'node:test';
import { settingsStore } from '../src/lib/store.ts';

test('offline edits never invent a cloud receipt, even when local storage is unavailable', async t => {
  const settings = settingsStore.get();
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map<string,string>();
  let denied = false;
  Object.defineProperty(globalThis,'localStorage',{ configurable:true, value:{ getItem:(k:string)=>data.get(k)??null, setItem:(k:string,v:string)=>{if(denied)throw Error('full');data.set(k,v);} } });
  t.after(()=>{ settingsStore.set(settings); if(saved)Object.defineProperty(globalThis,'localStorage',saved);else Reflect.deleteProperty(globalThis,'localStorage'); });
  settingsStore.set({server:'http://127.0.0.1:1',deviceId:'viewer-fixture'});
  const load = (i:number) => import(`../src/lib/taskBoardStore.ts?fixture=${i}`) as Promise<typeof import('../src/lib/taskBoardStore.ts')>;
  const m=await load(1);
  const card=m.createTaskCard({ title:'offline', goal:'preserve trace', trace:{sessionSnapshot:{agentKey:'a',title:'ended',capturedAt:1}, messages:[]} });
  for(let i=0;i<64;i++) m.recordTaskExecutionResult(card.id,'done',{messageText:'step '+i});
  const current=m.taskBoardStore.get().tasks[0]!;
  assert.equal(current.trace?.cloudSyncedAt,undefined);
  assert.equal(current.trace?.messages.length,64);
  assert.deepEqual((await load(2)).taskBoardStore.get().tasks[0]?.trace,current.trace);
  denied=true;
  const failed=m.recordTaskExecutionResult(card.id,'later');
  assert.equal(failed?.trace?.cloudSyncedAt,undefined);
  assert.equal(m.taskBoardStore.get().sync?.storageFailed,true);
  settingsStore.set({server:'http://127.0.0.1:2',deviceId:'viewer-fixture'});
  assert.equal(m.taskBoardStore.get().tasks.length,0);
});
