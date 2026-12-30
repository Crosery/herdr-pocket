import assert from "node:assert/strict";
import test from "node:test";
import { botRoomRetryPath } from "@herdr-pocket/protocol";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = `
import {createElement as h} from "react";
import {flushSync} from "react-dom";
import {createRoot} from "react-dom/client";
import {ToastProvider} from "/src/components/PocketUI.tsx";
import {RoomConversation} from "/src/components/CollabBotDirectStage.tsx";
import {collabClient} from "/src/components/collabBotClient.ts";
import {botCollaborationStore,normalizeBotRoomRecord} from "/src/lib/botCollaborationClient.ts";
import {assistantConfigStore} from "/src/lib/assistant.ts";
import {DEMO_URL} from "/src/lib/mock.ts";
import {liveStore,settingsStore} from "/src/lib/store.ts";
import "/src/styles/collab-bot-stage.css";
const root = createRoot(document.querySelector("#test"));
const bot = {projectId:"reviewer", name:"复核", specialty:"明确目标、分工和验收条件，跟进阻塞与交付。"};
const roomId = "review-topic", botId = bot.projectId;
const prompt = {role:"user",messageId:"question",runId:"first",text:"核对附件",sequence:1,
  attachments:[{id:"original",kind:"image",name:"图.png",mime:"image/png",size:1}]};
const receipt = {role:"system",messageId:"failure",runId:"first",replyToMessageId:prompt.messageId,
  botId,text:"未完成",failureReason:"本轮未完成",runStatus:"failed",sequence:2};
const settings = {bot,chatModel:{executionMode:"follow_main",enabled:true,thinkingEffort:"default"},profile:{revision:"current"}};
const presence = {liveMood:"idle",liveExpression:"idle",status:"idle"};
let turn, room, version = 0, requests = [], done;
const noop = () => {};
settingsStore.set({...settingsStore.get(),server:location.origin});
liveStore.set({...liveStore.get(),link:"online"});
window.fetch = async (url,init) => {
  const path = new URL(url,location.href).pathname;
  if (init?.method === "PATCH") {
    const body = JSON.parse(init.body);
    requests.push({path, body});
    return Response.json({...settings, chatModel:body, profile:{revision:"saved"}});
  }
  if (init?.method === "POST") {
    requests.push({path,body:JSON.parse(init.body)});
    return new Promise(resolve => {done = (code,payload) => resolve(Response.json(payload,{status:code}));});
  }
  if (path.endsWith("/messages")) return Response.json({room,messages:room.messages});
  return Response.json({});
};
function begin(patch={}, question={}, more=[]) {
  requests = [];
  room = normalizeBotRoomRecord({roomId,kind:"direct",directBotId:botId,memberBotIds:[botId],
    sequence:receipt.sequence + more.length, runRevision:1,busy:false,
    messages:[{...prompt,...question},{...receipt,...patch},...more]});
  botCollaborationStore.set({...botCollaborationStore.get(),rooms:[room],activeRoomId:roomId});
  const client = collabClient(botId);
  flushSync(() => root.render(h(ToastProvider,null,h(RoomConversation,{
    key:++version,room,settings,client,topics:[{roomId}],setSettings:noop,choose:noop,create:noop,
    home:noop,roster:noop,configure:noop,render(value){
      turn = value;
      return h("div",null,value.header(presence),value.after);
    }
  }))));
}
window.run = {
  begin, get target(){return turn.recoveries?.get(receipt.messageId);},
  get requests(){return requests;},
  finish(code,payload) {done(code,payload);},
  accept() {done(202,{room:{...room,busy:true,runRevision:room.runRevision+1},runId:"accepted"});},
  changeModel() {
    assistantConfigStore.set({...assistantConfigStore.get(),loaded:true,config:{providers:[{id:"local"}],models:[]}});
    settings.chatModel = {...settings.chatModel,executionMode:"cloud",providerId:"local",model:"original"};
    begin();
    this.target.changeModelAndRetry();
  },
  demo() {
    settingsStore.set({...settingsStore.get(),server:DEMO_URL});
    begin();
  },
  prefill() {
    turn.setRetryPrefill(text=>{window.prefilled = text;return true;});
  },
  messages() {return botCollaborationStore.get().rooms[0].messages;},
  inspect() {
    const {role,runStatus,failureReason,replyToMessageId,canRetry,pending,reason} = this.target ?? {};
    return {role,runStatus,failureReason,replyToMessageId,canRetry,pending,reason};
  },
  doubleClick() {const current = this.target; current.retry(); current.retry(); current.changeModelAndRetry();},
  snapshot() {return botCollaborationStore.get().rooms[0].messages.filter(m=>m.role==="user");}
};
begin();`;

test("direct recovery keeps terminal receipts, retries the original question once and never resends a user message", async t => {
  await runRendererProbe(t, {entry, entries:["src/components/CollabBotDirectStage.tsx"]}, async page => {
    await t.test("header separates identity from model and names the local tools", async () => {
      assert.deepEqual(await page.evalJson(`[document.querySelector(".cb-title small").textContent,
        ...["助理列表","编辑能力档案"].map(label=>document.querySelector('.cb-header [aria-label="'+label+'"]').textContent)]`),
        ["明确目标、分工和验收条件，跟进阻塞与交付。","名单","档案"]);
    });
    await t.test("typed system receipts survive mapping; foreign and superseded replies are not actionable", async () => {
      for (const runStatus of ["failed","stopped","unverified"]) {
        await page.evalJson(`run.begin({runStatus:"${runStatus}"})`);
        const state = await page.evalJson("run.inspect()");
        assert.equal(state.role, "system");
        assert.equal(state.runStatus, runStatus);
        assert.equal(state.failureReason, "本轮未完成");
        assert.equal(state.replyToMessageId, "question");
      }
      for (const args of ['{role:"bot"}','{botId:"foreign"}','{roomId:"foreign"}','{replyToMessageId:"missing"}',
        '{},{roomId:"foreign"}','{},{},[{role:"bot",text:"完成",replyToMessageId:"question",sequence:3,runStatus:"answered",messageId:"done"}]']) {
        await page.evalJson("run.begin(" + args + ")");
        assert.equal(await page.evalJson("!!run.target?.canRetry"), false, args);
      }
    });
    await t.test("synchronous double-click fence and legacy rejection keep the exact prompt and attachment", async () => {
      await page.evalJson("run.begin()");
      assert.equal(await page.evalJson("run.target?.canRetry"), true);
      const before = await page.evalJson("run.snapshot()");
      assert.equal(before[0].attachments[0].id, "original");
      await page.evalJson("run.prefill();run.doubleClick()");
      await page.waitFor("run.requests.length && run.target.pending");
      assert.equal(await page.evalJson("run.requests.length"), 1);
      await page.evalJson("run.finish(404,{})");
      await page.waitFor("!run.target.pending");
      assert.match(await page.evalJson("run.target.reason"), /升级|不支持/);
      assert.equal(await page.evalJson("window.prefilled"), before[0].text);
      assert.equal(await page.evalJson("run.target.canRetry"), false);
      assert.deepEqual(await page.evalJson("run.snapshot()"), before);
      assert.equal(await page.evalJson("run.requests.length"), 1);
      assert.equal(await page.evalJson('!!document.querySelector(".cb-modal")'), false);
    });
    await t.test("uncertain results reuse one id; success acknowledges only the original turn", async () => {
      await page.evalJson("run.begin();run.target.retry()");
      await page.waitFor("run.requests.length && run.target.pending");
      const [first] = await page.evalJson("run.requests");
      assert.equal(first.path, botRoomRetryPath("review-topic"));
      assert.deepEqual(first.body, {requestId:first.body.requestId,messageId:"question",runId:"first"});
      assert.ok(first.body.requestId);
      await page.evalJson('run.finish(200,{room:{kind:"direct",roomId:"other",directBotId:"reviewer"},runId:"bad"})');
      await page.waitFor("!run.target.pending");
      assert.match(await page.evalJson("run.target.reason"), /未能确认/);
      await page.evalJson("run.target.retry()");
      await page.waitFor("run.requests.length === 2");
      assert.deepEqual(await page.evalJson("run.requests[1]"), first);
      await page.evalJson("run.accept()");
      await page.waitFor("!run.target.pending");
      assert.equal(await page.evalJson("run.target.canRetry"), false);
      assert.equal(await page.evalJson("run.snapshot().length"), 1);
      assert.match(await page.evalJson("run.target.reason"), /受理/);
    });
    await t.test("409 never sends to a fallback path or edits the draft; unverified needs confirmation", async () => {
      await page.evalJson('run.begin({runStatus:"unverified"});run.target.retry()');
      await page.waitFor('document.querySelector(".cb-modal")');
      assert.deepEqual(await page.evalJson("run.requests"), []);
      await page.evalJson('document.querySelector(".cb-modal .cb-actions .primary").click()');
      await page.waitFor("run.target.pending && run.requests.length === 1");
      await page.evalJson("run.finish(409,{})");
      await page.waitFor("!run.target.pending");
      assert.match(await page.evalJson("run.target.reason"), /核对/);
      assert.equal(await page.evalJson("run.requests.length"), 1);
      assert.equal(await page.evalJson("run.snapshot().length"), 1);
    });
    await t.test("change-model retry requires a deliberate change and persists the scoped profile before posting", async () => {
      await page.evalJson("run.changeModel()");
      const input = `document.querySelector('.cb-modal [aria-label="模型标识"]')`;
      const confirm = 'document.querySelector(".cb-modal .cb-actions .primary")';
      await page.waitFor(input);
      assert.equal(await page.evalJson(confirm + ".disabled"), true);
      await page.evalJson(input + ".select()");
      await page.send("Input.insertText", {text:"selected"});
      await page.waitFor("!" + confirm + ".disabled");
      await page.evalJson(confirm + ".click()");
      await page.waitFor("run.requests.length === 2 && run.target.pending");
      const [change, retry] = await page.evalJson("run.requests");
      assert.ok(change.path.endsWith("/reviewer/profile"));
      assert.equal(change.body.revision, "current");
      assert.equal(change.body.model, "selected");
      assert.equal(retry.path, botRoomRetryPath("review-topic"));
      assert.equal(retry.body.messageId, "question");
      await page.evalJson("run.accept()");
      await page.waitFor("!run.target.pending");
      assert.equal(await page.evalJson("run.snapshot().length"), 1);
    });
    await t.test("explicit demo retry produces exactly one labeled local reply and never contacts a provider", async () => {
      await page.evalJson("run.demo();run.doubleClick()");
      await page.waitFor("!run.target.pending");
      assert.deepEqual(await page.evalJson("run.requests"), []);
      const messages = await page.evalJson("run.messages()");
      assert.equal(messages.filter(m => m.role === "user").length, 1);
      assert.equal(messages.filter(m => m.role === "bot").length, 1);
      assert.equal(messages.at(-1).replyToMessageId, "question");
      assert.equal(messages.at(-1).runStatus, "answered");
      assert.match(messages.at(-1).text, /演示/);
    });
  });
});
