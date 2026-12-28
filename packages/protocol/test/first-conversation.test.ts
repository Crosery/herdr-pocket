import test from "node:test";
import assert from "node:assert/strict";
import {
  PAIR_CODE_WORDS, pairLink, pairAppLink, joinLink, joinAppLink, parsePairInput,
  FirstDraftBridge, saveFirstProfile, firstEngineChoices, FirstConversation, FIRST_NOTE_FIELDS, INTRO_TEXT_LIMIT, parseFirstNote, parseFirstChecklist,
  readFirstProfile, firstGreeting, firstRunPath, firstRunStorageKey, firstNoteIsSensitive,
  type FirstNote, type FirstConversationPorts, type FirstProfile, type FirstRunContext,
} from "../src/index.ts";

function standIn(overrides: Partial<FirstConversationPorts> = {}, raw: string | null = null) {
  const writes: FirstProfile[] = [], sent: string[] = [];
  const session = new FirstConversation({
    current: () => true,
    save: async (next, rev) => {
      assert.equal(next.revision, rev + 1);
      writes.push(next);
      return "saved";
    },
    ...overrides,
  }, raw);
  return {session, sent, writes, get: session.snapshot, doIt: session.dispatch};
}
const introduction = "我叫秋水，你就叫阿澄吧。以后先说结论。";
const example = "复核标题、试用按钮、发出预览";
const recognized: FirstNote = {callMe:"秋水", companion:"阿澄", preference:"先说结论"};
const welcome = {paired:false, previous:false, explicitlyEnabled:true} satisfies FirstRunContext;

test("only cold and authoritatively new accounts enter; old, pending and ambiguous installs are never reset", () => {
  assert.equal(firstRunPath(welcome),"local");
  assert.equal(firstRunPath({...welcome, explicitlyEnabled:false}),"original");
  assert.equal(firstRunPath({...welcome, previous:true}),"original");
  const fresh = {paired:true, explicitlyEnabled:true, loaded:true, eligible:true, hasHistory:false, ready:true} satisfies FirstRunContext;
  assert.equal(firstRunPath(fresh),"ready");
  assert.equal(firstRunPath({...fresh,ready:false}),"connect");
  assert.equal(firstRunPath({...fresh,loaded:false}),"waiting");
  assert.equal(firstRunPath({...fresh,hasHistory:true}),"existing");
  assert.equal(firstRunPath({...fresh,eligible:undefined}),"original");
  assert.equal(firstRunPath({...fresh,eligible:false}),"existing");
  const x = firstRunStorageKey("https://pocket.example.com", "a");
  assert.ok(x);
  assert.notEqual(x,firstRunStorageKey("https://pocket.example.com", "b"));
  assert.notEqual(x,firstRunStorageKey("https://pocket.example.com/team","a"));
  assert.notEqual(x,firstRunStorageKey(null,null));
  assert.equal(firstRunStorageKey("https://pocket.example.com", null),null);
  assert.equal(firstRunStorageKey("https://pocket.example.com/path?private", "a"), null);
});

test("the local first task really works, no model, numbering, questionnaire, prior relationship or retained transcript", async () => {
  const {get, doIt,writes} = standIn();
  const greeting=firstGreeting(get());
  assert.equal(get().profile.facts.companion,undefined);
  assert.doesNotMatch(greeting.join(" "), /小羊|老朋友|好久|[1-4][.、]/);
  assert.ok(greeting.some(x=>x.includes("名字")));
  await doIt({type:"type", value:"先别聊了，直接干活，列清单："+example});
  await doIt({type:"submit"});
  const card=get().log.at(-1);
  assert.ok(card?.kind==="list");
  assert.deepEqual(card.items.map(x=>x.text),example.split("、"));
  assert.equal(get().profile.intro,"skipped");
  await doIt({type:"check", id:card.id, row:1});
  const now=get().log.at(-1);
  assert.ok(now?.kind==="list" && now.items[1]?.done);
  await doIt({type:"check", id:card.id, row:1});
  assert.deepEqual(get().log.at(-1),card);
  assert.equal(writes.length,1);
  assert.doesNotMatch(JSON.stringify(writes),/复核|干活|阿澄/);
  const resumed=standIn({},JSON.stringify(writes[0]));
  assert.doesNotMatch(firstGreeting(resumed.get()).join(" "), /名字|叫什么/);
  assert.equal(resumed.get().log.length,0);
});

test("natural-list variants preserve meaningful content and punctuation",()=>{
  for(const v of ["列清单："+example,"帮我列一份待办："+example,"把"+example+"整理成清单","清单\n- 复核标题\n- 试用按钮\n- 发出预览"]){
    assert.deepEqual(parseFirstChecklist(v),example.split("、"));
  }
  assert.deepEqual(parseFirstChecklist("清单：1. 校对 v1.2.3\n2. 发预览"),["校对 v1.2.3","发预览"]);
  for(const v of ["列清单", "帮我列一个清单吗？","翻译这句话：列清单：上班","清单：  ",""])assert.equal(parseFirstChecklist(v),undefined);
});

test("name and preference need an explicit durable choice; once is not permission to persist", async () => {
  const {get,doIt,writes}=standIn();
  assert.deepEqual(parseFirstNote(introduction),recognized);
  await doIt({type:"type",value:introduction});await doIt({type:"submit"});
  assert.equal(writes.length,0);
  assert.equal(get().panel?.kind,"proposal");
  await doIt({type:"edit",field:"companion",value:"  阿墨  "});
  await doIt({type:"once"});
  assert.equal(get().once.companion,"阿墨");
  assert.equal(writes.length,0);
  assert.deepEqual(get().profile.facts,{});
  await doIt({type:"type",value:"以后先给摘要"});await doIt({type:"submit"});
  await doIt({type:"save"});
  assert.deepEqual(writes[0]?.facts,{preference:"先给摘要"});
  assert.equal(get().once.companion,"阿墨");
  assert.doesNotMatch(JSON.stringify(writes),/阿墨|秋水/);
});

test("editable receipt + revision-checked undo, clear and refusal to overwrite a newer or malformed profile", async () => {
  const {get,doIt,writes}=standIn();
  await doIt({type:"type",value:introduction});await doIt({type:"submit"});await doIt({type:"save"});
  const first=get().profile;
  assert.deepEqual(first.facts,recognized);
  assert.equal(get().log.at(-1)?.kind,"receipt");
  await doIt({type:"notes"});
  await doIt({type:"edit",field:"companion",value:" 小岛 "});
  await doIt({type:"save"});
  await doIt({type:"undo",revision:first.revision});
  assert.equal(get().profile.facts.companion,"小岛");
  await doIt({type:"undo",revision:get().profile.revision});
  assert.deepEqual(get().profile.facts,recognized);
  await doIt({type:"notes"});await doIt({type:"clear"});
  assert.deepEqual(get().profile.facts,{});
  assert.deepEqual(readFirstProfile(JSON.stringify(writes.at(-1))),get().profile);
  for(const bad of ['{',JSON.stringify({...first,revision:-1}),JSON.stringify({...first,version:2}),JSON.stringify({...first,facts:{body:"私有草稿"}})]){
    assert.equal(readFirstProfile(bad),null);
    const ro=standIn({},bad);
    await ro.doIt({type:"notes"});await ro.doIt({type:"edit",field:"callMe",value:"甲"});await ro.doIt({type:"save"});
    assert.equal(ro.writes.length,0);
  }
});

test("sensitive strings and denials don't reach profile, receipt or transport; no truncation of long requests",async()=>{
  for(const input of ["她说我叫秋水","请帮我翻译，我叫秋水","以后不要叫我秋水","你叫小禾吗？","你叫什么名字","以后叫我小何？","帮我起名", "我叫你打开文件"]){
    assert.equal(parseFirstNote(input),undefined,input);
  }
  const server = "https://pocket.example.com/team", invite = "MEOW-4821";
  const id = "join-request";
  const privateForms = [invite, invite.toLowerCase().replace("-", ""), pairLink(server, invite),
    pairAppLink(server, invite), joinLink(server, id), joinAppLink(server, id)];
  assert.ok(parsePairInput(privateForms[2]!)); // Valid on the connection surface only.
  for(const key of [...privateForms, "密钥","密\u200b码","API_KEY","验证码","Ｂｅａｒｅｒ 示例","private key"]){
    const {doIt,get,writes,sent}=standIn({send:async(body)=>{sent.push(body);}});
    const s="记住："+key+" 示例内容";
    assert.equal(firstNoteIsSensitive(s),true);
    await doIt({type:"type",value:s});await doIt({type:"submit"});
    assert.equal(get().input,s);assert.equal(get().log.length,0);
    await doIt({type:"pair"});
    assert.equal(get().panel,undefined);
    assert.ok(get().hint);
    const bridge = new FirstDraftBridge();
    bridge.deposit("viewer",s);
    assert.equal(bridge.peek("viewer"),"");
    await doIt({type:"notes"});await doIt({type:"edit",field:"preference",value:s});await doIt({type:"save"});
    assert.equal(writes.length+sent.length,0);
  }
  // Exhaust the actual issuer vocabulary and lengths; use a reproducible
  // sequence for digit draws, including both separators and invisible marks.
  let seed = 0x1ace;
  for (const word of PAIR_CODE_WORDS) for (let length = 4; length <= 8; length++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const digits = String(seed).padStart(length, "0").slice(-length);
    for (const raw of [word + "-" + digits, word.toLowerCase() + digits]) {
      assert.ok(parsePairInput(raw));
      assert.equal(firstNoteIsSensitive("把" + raw + "写下。"), true);
      assert.equal(firstNoteIsSensitive(raw.slice(0,1) + "\u200b" + raw.slice(1)), true);
    }
  }
  assert.equal(firstRunStorageKey(pairLink(server, invite), "device"), null);
  for(const text of ["排查 HTTP 500","读一下 issue-2026","查 https://pocket.example.com/p/gallery"]) {
    assert.equal(firstNoteIsSensitive(text),false);
  }
  const {doIt,get,sent}=standIn({send:async(body)=>{sent.push(body);}});
  const tooLong="话".repeat(INTRO_TEXT_LIMIT+1);
  await doIt({type:"type",value:tooLong});await doIt({type:"submit"});
  assert.equal(get().input,tooLong);assert.equal(sent.length,0);
});

test("offline draft stays inline through model/pair and back; explicit handoff only, no automatic send",async()=>{
  const {get,doIt,writes}=standIn();const request="把标题再短一点";
  await doIt({type:"type",value:request});await doIt({type:"submit"});
  assert.equal(get().panel?.kind,"route");assert.equal(get().input,request);
  await doIt({type:"pair"});await doIt({type:"back"});assert.equal(get().input,request);
  await doIt({type:"back"});assert.equal(get().panel,undefined);
  await doIt({type:"sample"});assert.equal(get().input,request);
  await doIt({type:"type",value:"跳过，"+request});await doIt({type:"submit"});
  assert.equal(get().profile.intro,"skipped");assert.equal(get().input,request);
  assert.doesNotMatch(JSON.stringify(writes),/标题/);
});

test("live model submit is single-flight; stale owner cannot send, consume draft, replace a reply or reopen the introduction",async()=>{
  let current=true;
  const queue=Promise.withResolvers<void>();
  const {get,doIt,sent}=standIn({current:()=>current,send:async(v)=>{sent.push(v);return queue.promise;}});
  const request="推敲一下首页这句话。";
  await doIt({type:"type",value:request});
  const a=doIt({type:"submit"});const b=doIt({type:"submit"});
  assert.deepEqual(sent,[request]);assert.equal(get().busy,"send");
  current=false;queue.resolve();await Promise.all([a,b]);
  assert.notEqual(get().delivered,true);
  await doIt({type:"submit"});assert.equal(sent.length,1);
  const late=standIn({send:async()=>{throw Error("late receipt")}});
  await late.doIt({type:"type",value:request});await late.doIt({type:"submit"});
  assert.equal(late.get().input,request);assert.equal(late.get().busy,undefined);assert.ok(late.get().hint);
});

test("storage failures and racing writes give no fake 'saved' receipt; retry is explicit, typed spaces aren't trimmed during edit",async()=>{
  const d=Promise.withResolvers<"unavailable"|"conflict">();
  const {get,doIt,writes}=standIn({save:async(next)=>{writes.push(next);return d.promise}});
  await doIt({type:"notes"});await doIt({type:"edit",field:"preference",value:"Run tests "});
  const x=get().panel;assert.ok(x?.kind==="notes");assert.equal(x.fields.preference,"Run tests ");
  const a=doIt({type:"save"});const b=doIt({type:"save"});
  assert.equal(writes.length,1);
  d.resolve("conflict");await Promise.all([a,b]);
  assert.equal(get().profile.revision,0);
  assert.equal(get().log.length,0);assert.equal(get().panel?.kind,"notes");assert.ok(get().hint);
  for (const field of FIRST_NOTE_FIELDS)assert.equal(get().profile.facts[field],undefined);
});

test("a new route never dispatches a local draft implicitly or reuses another viewer's handoff", async () => {
  const {session, doIt, get, sent} = standIn();
  const draft = "检查主页";
  const bridge = new FirstDraftBridge();
  bridge.deposit("bound", draft);
  assert.equal(bridge.peek("another"), "");
  await doIt({type:"type", value:bridge.peek("bound")}); bridge.clear();
  assert.equal(bridge.peek("bound"), "");
  await doIt({type:"submit"}); await doIt({type:"pair"});
  session.updateSender(async text => {sent.push(text)});
  assert.equal(get().input,draft); assert.equal(get().panel,undefined);
  assert.deepEqual(sent,[]);
  session.updateSender(undefined);
  await doIt({type:"submit"});assert.equal(get().panel?.kind,"route");
  session.updateSender(async text=>{sent.push(text)});
  await doIt({type:"submit"});
  assert.deepEqual(sent,[draft]);
  const installed={id:"local",available:true,probeStatus:"installed"};
  assert.deepEqual(firstEngineChoices([installed,{...installed,authRequired:true},{...installed,available:false},
    ...["cancelled","timeout","error","missing_binary"].map(probeStatus=>({...installed,probeStatus}))]), [installed]);
});

test("shared storage checks revision under lock, re-reads after writes, and never saves an extra field",async()=>{
  const next={revision:1, version:1, intro:"known", facts:recognized} as const;
  const key=firstRunStorageKey(null,null)!;
  let raw:string|null=null;
  const db={get:()=>raw,put:(_:string,s:string)=>{raw=s}};
  const withDraft={...next,input:"不要保存"};
  assert.deepEqual(await Promise.all([withDraft,next].map(n=>saveFirstProfile(db,key,()=>true,n,0))),["saved","conflict"]);
  assert.deepEqual(JSON.parse(raw!),next);
  const revoked=()=>false;
  raw=null;
  assert.equal(await saveFirstProfile(db,key,revoked,next,0),"unavailable");
  assert.equal(raw,null);
  assert.equal(await saveFirstProfile({...db,put:()=>{}},key,()=>true,next,0),"unavailable");
  assert.equal(await saveFirstProfile({...db,put:()=>{throw Error()}},key,()=>true,next,0),"unavailable");
  raw="future";
  assert.equal(await saveFirstProfile(db,key,()=>true,next,0),"unavailable");
  assert.equal(raw,"future");
});

test("a connection arriving during '先做事' cannot convert a local submission to a network call", async () => {
  for (const online of [false,true]) {
    const stored = Promise.withResolvers<"saved">();
    const outgoing: string[] = [];
    const { session,get,doIt } = standIn({
      save: () => stored.promise,
      ...(online ? {send: async (v: string)=>{outgoing.push(v)}} : {}),
    });
    const words="检查一下标题";
    await doIt({type:"type",value:"先别聊了，"+words});
    const pending=doIt({type:"submit"});
    assert.equal(get().busy,"save");
    session.updateSender(async text=>{outgoing.push(text)});
    stored.resolve("saved");
    await pending;
    assert.equal(get().input,words);
    assert.equal(get().profile.intro,"skipped");
    assert.deepEqual(outgoing,[]);
    await doIt({type:"notes"});
    await doIt({type:"submit"});
    assert.deepEqual(outgoing,[]);
    await doIt({type:"back"});
    await doIt({type:"submit"});
    assert.deepEqual(outgoing,[words]);
  }
});

test("when the user asks what the assistant remembers, a local preference stays local, including after undo",async()=>{
  const remote: string[]=[];
  const {get,doIt}=standIn({send:async value=>{remote.push(value)}});
  const submit=async(value:string)=>{
    await doIt({type:"type",value});
    await doIt({type:"submit"});
  };
  await submit("以后先说结论");
  await doIt({type:"save"});
  const r=get().profile.revision;
  await submit("还记得我的习惯吗？");
  const saved=get().log.at(-1);
  assert.ok(saved?.kind==="text" && saved.body.includes("先说结论"));
  await doIt({type:"undo",revision:r});
  await submit("你知道我的习惯吗？");
  const cleared=get().log.at(-1);
  assert.ok(cleared?.kind==="text" && !cleared.body.includes("先说结论"));
  assert.deepEqual(remote,[]);
});
