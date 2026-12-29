import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { buildSplitUserMemoryPrompt, type CoreMemoryCacheEntry } from "../src/assistant/promptCompiler.ts";
import {
  forgetAcrossStores, forgetViewerMemory, explicitMemoryRequest, turnMemoryScopes, withActiveProject,
  STATIC_MEMORY_BYTES, TURN_MEMORY_BYTES,
} from "../src/assistant/memoryPromptPolicy.ts";
import { ASSISTANT_MEMORY_LIMITS } from "@herdr-pocket/protocol";

const nowMs = Date.UTC(2026,0,1);
const fact = "上传作品前先核对署名";
function setup(t:TestContext){
  const store = new Store(":memory:");
  t.after(()=>store.close());
  const sealer = new Sealer(null);
  const mesh = store.memoryMesh(sealer,{now:()=>nowMs});
  const notes = store.structuredMemory(sealer,{now:()=>nowMs});
  function inject(project:string|null,cachedCore?:CoreMemoryCacheEntry,currentQuery="作品署名"){
    return buildSplitUserMemoryPrompt({memoryMesh:mesh,structuredMemory:notes,cachedCore,currentQuery,recordRecall:true,nowMs,
      scopes:turnMemoryScopes(withActiveProject({kind:"chat",at:nowMs},project)),onTelemetry:()=>{}});
  }
  return {mesh,notes,inject};
}
test("global prefix is independent of workspace; project and dynamic lanes never expose other projects, private agents or pending claims", t=>{
  const {mesh,notes,inject}=setup(t);
  mesh.create({fact,memoryKind:"rule",pinned:true,authority:"owner"});
  notes.upsertOwnerRule({content:fact+"。"});
  notes.upsertProfile({content:"熟悉丝网印刷"});
  for(const [scope,tag] of [["project:studio","画室"],["project:gallery","展厅"],["agent:studio","私有"]] as const)
    mesh.create({fact:tag+"作品署名采用双行排版",scope,memoryKind:"procedure"});
  mesh.create({fact:"作品署名的临时推断",memoryStatus:"candidate"});
  mesh.create({fact:"作品署名旧习",memoryStatus:"superseded"});
  const a=inject("Studio"), b=inject("gallery",a.nextCache), c=inject(null,b.nextCache);
  assert.equal(a.stableCoreBlock,b.stableCoreBlock);
  assert.equal(a.stableCoreBlock,c.stableCoreBlock);
  assert.equal(a.stableCoreBlock.split(fact).length,2);
  assert.match(a.stableCoreBlock,/丝网印刷/);
  assert.match(a.dynamicRecalledBlock,/画室/);
  assert.match(b.dynamicRecalledBlock,/展厅/);
  assert.doesNotMatch(a.dynamicRecalledBlock,/展厅/);
  assert.doesNotMatch(b.dynamicRecalledBlock,/画室/);
  for(const out of [a,b,c]){
    assert.doesNotMatch(out.stableCoreBlock,/画室|展厅/);
    assert.doesNotMatch(JSON.stringify(out.memoryContext)+out.stableCoreBlock+out.dynamicRecalledBlock,/私有|临时推断|旧习/);
  }
  assert.deepEqual(turnMemoryScopes({kind:"agent_turn",agentKey:"studio",at:nowMs}),["global"]);
});
test("forgetting either representation also revokes cached duplicates, but a stale viewer id is never a keyword", t=>{
  const {mesh,notes,inject}=setup(t);
  for(const mode of ["entry","keyword","viewer"]){
    const rule=notes.upsertOwnerRule({content:fact,explicitRemember:true});
    const {node}=mesh.create({fact,authority:"owner",pinned:true},{explicitRemember:true});
    const cache=inject(null).nextCache;
    assert.throws(()=>forgetViewerMemory(mesh,notes,"署名",nowMs));
    if(mode==="viewer") assert.equal(forgetViewerMemory(mesh,notes,node.id,nowMs).removedId,node.id);
    else assert.equal(forgetAcrossStores(mesh,notes,mode==="entry"?rule.id:"作品",nowMs,["global"]),1);
    assert.equal(notes.list().length,0);
    assert.equal(mesh.get(node.id),null);
    const after=inject(null,cache);
    assert.ok(!(after.stableCoreBlock+after.dynamicRecalledBlock).includes(fact));
    assert.throws(()=>mesh.create({fact,authority:"inferred"}));
  }
  assert.equal(explicitMemoryRequest("请重新记住"+fact),true);
  assert.equal(explicitMemoryRequest("不要记住"+fact),false);
});
test("only the originating scope can remove project material; forgetting a project id cannot erase a global rule", t=>{
  const {mesh,notes}=setup(t);
  notes.upsertOwnerRule({content:fact});
  const node=mesh.create({fact,scope:"project:studio",memoryKind:"procedure"}).node;
  assert.equal(forgetAcrossStores(mesh,notes,node.id,nowMs,["global"]),0);
  assert.equal(forgetAcrossStores(mesh,notes,node.id,nowMs,["global","project:studio"]),1);
  assert.equal(notes.list().length,1);
  assert.match(notes.buildStablePromptBlock(),new RegExp(fact));
});
test("prompt byte envelopes keep a pinned rule ahead of maximum-size observations and report only exposed ids", t=>{
  const {mesh,inject}=setup(t);
  mesh.create({fact,pinned:true,memoryKind:"rule",authority:"owner"});
  for(const scope of ["global","project:studio"]) for(let n=0;n<16;n++){
    const detail = "作品署名"+n+" "+"画".repeat(ASSISTANT_MEMORY_LIMITS.maxFactChars);
    mesh.create({fact:detail.slice(0,ASSISTANT_MEMORY_LIMITS.maxFactChars),scope,memoryKind:"preference"},{skipAutoLinks:true,distinct:true});
  }
  const out=inject("studio");
  assert.ok(Buffer.byteLength(out.stableCoreBlock)<=STATIC_MEMORY_BYTES);
  assert.ok(Buffer.byteLength(out.dynamicRecalledBlock)<=TURN_MEMORY_BYTES);
  assert.match(out.stableCoreBlock,new RegExp(fact));
  for(const node of out.memoryContext.injectedNodes)
    assert.ok((out.stableCoreBlock+out.dynamicRecalledBlock).includes(node.fact),node.id);
});
