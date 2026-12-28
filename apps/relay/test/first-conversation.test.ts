import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { ConfigStore } from "../src/assistant/configstore.ts";
import { personaPrompt, systemPrompt } from "../src/assistant/prompts.ts";

function open(path: string, enabled: boolean, name?: string) {
  const db = new Store(path, enabled);
  const cfg = new ConfigStore(db, db.defaultSealer(), { targets: [], name });
  return { db, cfg, get: () => cfg.effective() };
}

test("opted-in truly new relay starts without a name; model, delegated wake-up and call never claim a past", t => {
  const {db,get} = open(":memory:",true);
  t.after(()=>db.close());
  const fresh = get();
  assert.equal(fresh.name,"");
  assert.equal(fresh.view.firstConversation,"unnamed");
  assert.equal(fresh.view.name,"助理");
  const copy = [personaPrompt(fresh.name),...(["text","call","woken"] as const).map(mode=>systemPrompt(fresh.name,mode,""))];
  for (const text of copy) {
    assert.match(text,/还没有名字/);
    assert.doesNotMatch(text,/跟了(?:我)?很久|你叫[。，“”]|你叫小羊|你叫助理/);
  }
});

test("a saved name, even one matching an old default, wins across opt-in, restarts and model changes", t => {
  const dir = mkdtempSync(join(tmpdir(),"pocket-welcome-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for (const enabled of [true,false]) for(const [i,name] of ["小羊","林间"].entries()){
    const path=join(dir,String(enabled)+i+".db");
    const current=open(path,enabled);
    const revision=current.get().view.rev;
    current.cfg.apply({rev:revision,name},"viewer");
    current.cfg.patchOnboarding({status:"completed"},"viewer");
    current.db.putSetting("first-test-note",{body:"先说结论"});
    current.db.close();
    const restart=open(path,true);
    try {
      assert.equal(restart.get().name,name);
      assert.equal(restart.get().view.firstConversation,"established");
      assert.equal(restart.get().onboardingCompleted,true);
      assert.deepEqual(restart.db.getSetting("first-test-note"),{body:"先说结论"});
      assert.equal(restart.get().view.rev,revision+1);
      assert.ok(systemPrompt(name,"text","").startsWith("你叫"+name+"。"));
      assert.ok(personaPrompt(name).startsWith("你叫"+name+"。"));
    } finally {restart.db.close()}
  }
});

test("blank or old local state isn't a migration signal: only a virgin DB may start nameless", t => {
  const dir=mkdtempSync(join(tmpdir(),"pocket-resume-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"relay.db");
  const previous=open(path,false);
  const original=previous.get().name;
  assert.equal(previous.get().view.firstConversation,undefined);
  previous.db.close();
  const after=open(path,true);
  t.after(()=>after.db.close());
  assert.equal(after.get().name,original);
  assert.equal(after.get().view.firstConversation,"established");
  const deployment=open(":memory:",true,"林间");
  t.after(()=>deployment.db.close());
  assert.equal(deployment.get().name,"林间");
  assert.equal(deployment.get().view.firstConversation,"established");
});

test("a real relay exposes opt-in admission; only the explicitly submitted draft reaches an unnamed model", async t => {
  const { Relay } = await import("../src/server.ts");
  const before=process.env.POCKET_FIRST_CHAT;
  process.env.POCKET_FIRST_CHAT="1";
  t.after(()=>{
    if(before===undefined)delete process.env.POCKET_FIRST_CHAT;
    else process.env.POCKET_FIRST_CHAT=before;
  });
  type Seen = {system:string; user:string};
  let record!:(message:Seen)=>void;
  const prepared=new Promise<Seen>(ok=>{ record=ok; });
  let count=0;
  const relay=new Relay({dbPath:":memory:",log:()=>{}, releasePollIntervalMs:0,llm:async req=>{
    count++;
    record({system:req.system,user:JSON.stringify(req.messages)});
    return {content:[{type:"text",text:"早上好。"}],stopReason:"end_turn",model:"local"};
  }});
  const port=await relay.listen(0,"127.0.0.1");
  t.after(()=>relay.close());
  const viewer=relay.store.createDevice({kind:"viewer",name:"我的手机"});
  const api=async (route:string,body?:object)=>{
    const res=await fetch(`http://127.0.0.1:${port}/v1/assistant${route}`,{
      method:body?"POST":"GET",
      headers:{authorization:"Bearer "+viewer.token,"Content-Type":"application/json"},
      body:body?JSON.stringify(body):undefined,
    });
    assert.equal(res.ok,true,"assistant"+route+" "+res.status);
    return await res.json();
  };
  const fresh=await api("/config") as {firstConversation?:string;name:string};
  assert.equal(fresh.firstConversation,"unnamed");
  assert.equal(fresh.name,"助理");
  const { FirstConversation }=await import("@herdr-pocket/protocol");
  const chat=new FirstConversation({current:()=>true,save:async()=>"saved"},null);
  const act=chat.dispatch;
  await act({type:"type",value:"我叫秋水，你叫阿澄。"});
  await act({type:"submit"}); await act({type:"save"});
  assert.equal(chat.snapshot().profile.facts.callMe,"秋水");
  const line="用四个字写一条清晨的问候。";
  await act({type:"type",value:line});
  await act({type:"submit"});
  chat.updateSender(async text=>{await api("/messages",{text})});
  assert.equal(count,0);
  assert.equal(chat.snapshot().input,line);
  await act({type:"submit"});
  assert.ok(chat.snapshot().delivered);
  const sent=await prepared;
  assert.equal(count,1);
  assert.match(sent.system,/还没有名字/);
  assert.ok(sent.user.includes(line));
  assert.doesNotMatch(sent.system+sent.user,/阿澄|秋水/);
});
