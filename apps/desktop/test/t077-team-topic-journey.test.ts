import assert from "node:assert/strict";
import test from "node:test";
import { checkStage } from "./_phoneSourceRuntime.mjs";

// The assistant is real; only the built-in local transport supplies room history.
// Keep both the failed and the active topic out of the first slot.
const setup = String.raw`(async()=>{
  const {settingsStore}=await import("/src/lib/store.ts");
  const {isMockServer}=await import("/src/lib/mock.ts");
  if(!isMockServer(settingsStore.get().server)) throw Error("local transport required");
  const {botCollaborationStore:store}=await import("/src/lib/botCollaborationClient.ts");
  const {projectBotStore:project}=await import("/src/lib/projectBotClient.ts");
  const {createIndependentBot,collabClient}=await import("/src/components/collabBotClient.ts");
  const member=await createIndependentBot("记录员","资料归档","otter-qa");
  const id=member.projectId,client=collabClient(id);
  const main=await client.open();
  const first=await client.newTopic("展览布置");
  const second=await client.newTopic("展览布置");
  await client.choose(main.roomId);
  const roomId=first.roomId;
  const current=project.get().overview;
  const team=Array.from({length:63},(_,i)=>({
    bot:{projectId:"extra-"+i,name:"协作者 "+i,specialty:i===62?"墙面设计":"现场",avatarId:"bunny-pm"},
    counts:{},latestUpdatedAt:0
  }));
  project.set({overview:{...current,projects:[...current.projects,...team]}});
  const message=(room,sequence,role,text,extra={})=>({
    messageId:room.roomId+"-"+sequence,roomId:room.roomId,sequence,role,text,createdAt:Date.now(),...extra,
  });
  const question=message(first,1,"user","待核对的原题");
  const receipt=message(first,2,"system","网络中断",
    {botId:id,runId:"run",runStatus:"failed",replyToMessageId:question.messageId,failureCode:"offline"});
  window.teamState=mode=>store.set({rooms:[
    {...main,sequence:1,messages:[message(main,1,"bot","另一个话题的最近消息",{botId:id})]},
    {...first,sequence:mode==="resolved"?3:2,messages:[question,receipt,...(mode==="resolved"?[
      message(first,3,"bot","已经恢复",{botId:id,replyToMessageId:question.messageId})]:[])]},
    {...second,sequence:1,busy:mode==="busy",messages:[message(second,1,"user","另一个展览问题")]},
  ]});
  window.currentTopic=()=>store.get().activeRoomId;
  teamState("busy");
  return {id,roomId,other:second.roomId};
})()`;

test("secondary topics win over idle history; opening a failed topic, searching and returning never guesses an identity", async t => {
  await checkStage(t, async ({ page, click, wait }) => {
    await page.setViewport(1280,720);
    const {id,roomId,other}=await page.evalJson(setup);
    const row="bot-team-item-"+id;
    const field="bot-team-search";
    const q=(name:string)=>`document.querySelector('[data-testid="${name}"]')`;
    const state=()=>page.evalJson(`[${q(row)}.dataset.status,${q(row)}.dataset.room,${q(row)}.innerText]`);
    if (!await page.evalJson('!!document.querySelector("#assistant-profile")')) await click("assistant-profile-toggle");
    await wait(row);
    const [status,destination,text]=await state();
    assert.equal(status,"working");
    assert.equal(destination,other);
    assert.match(text,/正在回复/);
    assert.equal(await page.evalJson(q("bot-team-needs-topic")+".dataset.room"),roomId);
    const panelText=await page.evalJson(q("bot-team-roster")+".innerText");
    assert.doesNotMatch(panelText,/待核对的原题|另一个展览问题|网络中断/);
    await page.evalJson('teamState("failed")');
    await page.waitFor(q(row)+'.dataset.focus==="failed"');
    const failed=await state();
    assert.equal(failed[1],roomId);
    assert.notEqual(failed[0],"idle");
    await click(row);
    await wait("assistant-direct-failure");
    assert.equal(await page.evalJson("currentTopic()"),roomId);
    assert.equal(await page.evalJson('document.querySelector("[data-conversation=direct]").innerText.includes("待核对的原题")'),true);
    await page.waitFor(`document.querySelector("#assistant-profile")?.dataset.activeAssistant === ${JSON.stringify(id)}`);
    await click(".cb-header [aria-label=返回主助理]");
    await wait("assistant-phone-ear");
    await page.evalJson('teamState("resolved")');
    if (!await page.evalJson('!!document.querySelector("#assistant-profile")')) await click("assistant-profile-toggle");
    await wait(field);
    assert.notEqual((await state())[0],"needs_you");
    const enter=async (term:string)=>{
      await click(field);
      await page.evalJson(q(field)+".select()");
      await page.send("Input.insertText",{text:term});
      await page.waitFor(q(field)+".value === "+JSON.stringify(term));
    };
    await enter("墙面设计");
    await wait("bot-team-item-extra-62");
    assert.equal(await page.evalJson('document.querySelectorAll(".bot-team-row").length'),1);
    await enter("记录员");
    assert.equal(await page.evalJson(q(row)+".dataset.member"),id);
    await enter("展览布置");
    await wait("bot-team-topic");
    const matches=await page.evalJson(`[...document.querySelectorAll('[data-testid="bot-team-topic"]')].map(b=>[b.dataset.room,b.innerText])`);
    assert.deepEqual(matches.map(([key]:string[])=>key).sort(),[roomId,other].sort());
    assert.notEqual(matches[0][1],matches[1][1]);
    await click('.bot-team-row[data-room="'+other+'"]');
    await page.waitFor("currentTopic() === "+JSON.stringify(other));
    await wait(".assistant-pane-root[data-conversation=direct]");
  });
});
