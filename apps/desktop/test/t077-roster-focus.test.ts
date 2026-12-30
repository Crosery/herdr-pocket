import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { BotTeamRosterSection } from "/src/components/BotTeamRosterSection.tsx";
import { botSideSurfaceStore as side } from "/src/lib/botLifecycle.ts";
import { botCollaborationStore as collab } from "/src/lib/botCollaborationClient.ts";
import { projectBotStore as project } from "/src/lib/projectBotClient.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/radio-command.css";

const root = createRoot(document.getElementById("test"));
const bot = (projectId, name, avatarId, counts={}) => ({
  bot:{projectId,name,avatarId,spaceName:"空间占位",specialty:"专长占位",soulSummary:"人设占位"},
  counts, latestUpdatedAt:0,
});
const team = [bot("review","审阅","otter-qa"),bot("plan","计划","bunny-pm",{working:1}),bot("notes","记录","dragon-chief")];
const item = (projectId,status,title) => ({projectId,status,title,updatedAt:Date.now()});
const room = (botId,role,text,metadata={},roomId=botId) => ({
  kind:"direct",roomId,directBotId:botId,messages:[
    {messageId:crypto.randomUUID(),roomId,botId,role,text,sequence:1,createdAt:Date.now(),...metadata}
  ]
});
const byId=id=>document.querySelector('[data-testid="'+id+'"]');
window.opened=[];
window.run=()=>{
  project.set({overview:{projects:team},itemsByProject:{
    plan:[item("notes","working","其他人任务"),item("plan","done","已结束"),item("plan","working","核对展期")],
    notes:[item("notes","working","过期任务")],
  }});
  collab.set({needsYou:{items:[{botId:"review",urgency:"now",title:"确认海报文案"}]},rooms:[]});
  flushSync(()=>root.render(h(ToastProvider,null,h("aside",{className:"rc-command v3-dot-card",id:"assistant-profile"},
    h(BotTeamRosterSection,{onManageTeam:()=>opened.push("manage"),onCloseCard:()=>opened.push("close")})))));
};
window.rows=()=>Array.from(document.querySelectorAll(".bot-team-row"),el=>[
  el.querySelector("strong").textContent, el.querySelector(".bot-team-row-meta > span").textContent,
  el.querySelectorAll("img").length,el.dataset.focus,
]);
window.update=async (status)=>{
  const latest=room("notes","system","停了。",{runStatus:status,failureReason:"read_project_progress"});
  const old=room("notes","bot","旧话题",{createdAt:0},"archived");
  const foreign=room("notes","bot","其他人回复",{botId:"plan"},"invalid");
  if(status==="busy")latest.busy=true;
  if(status==="stopped-room")Object.assign(latest,{sequence:1,stoppedThroughSequence:1});
  if(status==="tool")Object.assign(latest.messages[0],{role:"bot",text:"正在执行 image_generate…"});
  if(status==="answered")latest.messages.push({...latest.messages[0],messageId:crypto.randomUUID(),role:"bot",sequence:2,text:"**清单**已更新"});
  flushSync(()=>collab.set({rooms:[old,latest,foreign]}));
  await new Promise(requestAnimationFrame);
  return byId("bot-team-item-notes").innerText;
};
window.state=()=>[side.get().tab,side.get().botId,side.get().rosterAnchorBotId,opened];
window.point=id=>{
  const el=byId(id);
  el.scrollIntoView({block:"nearest",behavior:"instant"});
  const r=el.getBoundingClientRect();
  const x=r.x+r.width/2,y=r.y+r.height/2;
  const target=document.elementFromPoint(x,y);
  return {x,y,hit:el.contains(target),actual:target?.closest("button")?.dataset.testid};
};
`;

test("roster shows a single scoped focus per member and keeps the real team controls", async t => {
  await runRendererProbe(t, {entry, entries:["src/components/BotTeamRosterSection.tsx"]}, async page => {
    await page.setViewport(780,720);
    await page.evalJson("run()");
    assert.deepEqual(await page.evalJson("rows()"), [
      ["审阅","待处理 · 确认海报文案",1,"needs"],
      ["计划","进行中 · 核对展期",1,"working"],
      ["记录","暂无动态",1,"idle"],
    ]);
    assert.equal(await page.evalJson('!!document.querySelector("[data-testid=bot-team-needs-review]")'),true);
    for(const [status,summary] of [
      ["failed","上次回复失败"],["stopped","上次回复已停止"],["unverified","回复结果待确认"],
      ["busy","正在回复"],["stopped-room","上次回复已停止"],["tool","正在生成图片…"],["answered","清单已更新"],
    ]) {
      const text=await page.evalJson("update("+JSON.stringify(status)+")");
      assert.deepEqual(text.split("\n"),["记录",summary]);
    }
    const click=async (id:string)=>{
      const {x,y,hit,actual}=await page.evalJson("point("+JSON.stringify(id)+")");
      assert.equal(hit,true,id+" hit "+actual);
      for(const type of ["mousePressed","mouseReleased"])
        await page.send("Input.dispatchMouseEvent",{type,x,y,button:"left",clickCount:1});
    };
    await click("bot-team-manage-btn");
    await click("bot-team-add-toggle-btn");
    await page.waitFor('!!document.querySelector("[data-testid=bot-team-inline-create]")');
    await click("bot-team-create-cancel-btn");
    await page.waitFor('!!document.querySelector("[data-testid=bot-team-item-review]")');
    await click("dot-card-close-btn");
    await click("bot-team-item-review");
    assert.deepEqual(await page.evalJson("state()"),["bot","review","review",["manage","close"]]);
  });
});
