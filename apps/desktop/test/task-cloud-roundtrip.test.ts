import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveStore, settingsStore } from '../src/lib/store.ts';
import { startRelayLink, stopRelayLink } from '../src/lib/relay.ts';
import { createTaskCard, deleteTaskCard, recordTaskExecutionResult, syncTaskBoard, taskBoardStore } from '../src/lib/taskBoardStore.ts';
import { addAssistantSource, assistantSourcesStore, removeAssistantSource, setPocketInternalSourceEnabled } from '../src/lib/assistantSourcesStore.ts';

// The desktop workspace has its own TypeScript configuration. Resolve the server at test time.
const serverModule = '../../relay/src/server.ts';
test('two viewer profiles share a sealed task, linked releases feed and deletes over real loopback HTTP', async t => {
  const { Relay }=await import(serverModule);
  const relay = new Relay({dbPath:':memory:',log:()=>{}});
  const port = await relay.listen(0,'127.0.0.1');
  const server = `http://127.0.0.1:${port}`;
  const storage = new Map<string,string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{ configurable:true,value:{getItem:(k:string)=>storage.get(k)??null,setItem:(k:string,v:string)=>storage.set(k,v),removeItem:(k:string)=>storage.delete(k)} });
  const settings = settingsStore.get();
  t.after(async()=>{stopRelayLink();settingsStore.set(settings);await relay.close();if(previous)Object.defineProperty(globalThis,'localStorage',previous);else Reflect.deleteProperty(globalThis,'localStorage');});
  const viewer = () => relay.store.createDevice({kind:'viewer',name:'test'});
  const a=viewer(),b=viewer();
  const connect = async (profile:typeof a)=>{
    stopRelayLink();
    settingsStore.set({server,deviceId:profile.device.id});
    startRelayLink(server,profile.token);
    await syncTaskBoard();
  };
  await connect(a);
  const card = createTaskCard({title:'profile test', goal:'deliver',trace:{sessionSnapshot:{agentKey:'fixture/hc:t',title:'archived',capturedAt:1},messages:[]}});
  recordTaskExecutionResult(card.id,'done',{role:'result',messageText:'saved'});
  setPocketInternalSourceEnabled(false);
  const src = addAssistantSource({kind:'github',name:'upstream',target:'owner/project',feedKind:'github-releases'});
  await syncTaskBoard();
  const first = taskBoardStore.get().tasks[0]!;
  assert.ok(first.trace?.cloudSyncedAt,JSON.stringify(taskBoardStore.get().sync));
  assert.equal(taskBoardStore.get().sync?.pending,0);
  await connect(b);
  assert.deepEqual(taskBoardStore.get().tasks[0],first);
  assert.equal(assistantSourcesStore.get().pocketInternalEnabled,false);
  assert.equal(taskBoardStore.get().feeds[0]?.kind,'github-releases');
  deleteTaskCard(card.id); removeAssistantSource(src.id); await syncTaskBoard();
  await connect(a);
  assert.equal(taskBoardStore.get().tasks.length,0);
  assert.equal(taskBoardStore.get().feeds.length,0);
  assert.equal(assistantSourcesStore.get().sources.length,0);
  assert.ok(['online','connecting'].includes(liveStore.get().link));
});
