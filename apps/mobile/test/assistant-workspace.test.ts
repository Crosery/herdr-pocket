import assert from 'node:assert/strict';
import test from 'node:test';
const mod = 'node:module';
const {registerHooks} = await import(mod);
const protocol = new URL('../../../packages/protocol/src/index.ts', import.meta.url).href;
const mock:Record<string,string> = {
  './store': 'export const useSettings={getState:()=>({server:"mock://demo",deviceId:globalThis.viewer}),subscribe:fn=>{globalThis.resetViewer=fn}};',
  './assistant': 'export const assistantRequest=()=>{throw Error("demo must not call the network")};',
  './mock': 'export const isMockServer=()=>true;',
};
type Context = { parentURL?: string };
const hooks = registerHooks({ resolve(id:string,ctx:Context,next:(id:string,ctx:Context)=>{url:string}){
  if(id==='@herdr-pocket/protocol')return next(protocol,ctx);
  if(ctx.parentURL?.endsWith('/lib/assistantWorkspace.ts') && mock[id])return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mock[id])};
  return next(id,ctx);
}});
const board = await import('../src/lib/assistantWorkspace.ts');
hooks.deregister();
test('mobile mock commits source changes and does not retain another viewer’s entries',async()=>{
  await board.updateWorkspaceItem('src',{kind:'source',value:{id:'src',kind:'qq',name:'fixture',target:'group',enabled:true,createdAt:1}});
  const state=board.useAssistantWorkspace.getState();
  assert.equal(state.pending,0);
  assert.equal(state.entries['source:src']?.version,1);
  const g=globalThis as unknown as {viewer:string;resetViewer:()=>void};
  g.viewer='other';g.resetViewer();
  assert.equal(Object.keys(board.useAssistantWorkspace.getState().entries).length,0);
});
