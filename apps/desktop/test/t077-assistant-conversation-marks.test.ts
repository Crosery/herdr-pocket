import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import * as Tooltip from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { AssistantView, AssistantMessages } from "/src/views/AssistantView.tsx";
import { directTimeline } from "/src/components/CollabBotDirectStage.tsx";
import { assistantStore } from "/src/lib/assistant.ts";
import { resolveAssistantTurn } from "/src/lib/liveTurnPresentation.ts";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/assistant-conversation-marks.css";
const root = createRoot(document.getElementById("test"));
const noop=()=>{};
const local=(day,hour,minute)=>new Date(2026,2,day,hour,minute).getTime();
const failures={
  failed:"未收到有效回复，请检查模型后重试。",
  stopped:"本次回复已停止。需要继续时，请重新发送。",
  unverified:"服务中断，无法确认本次回复，未自动重发。请先核对记录。",
};
const calls=[];
window.run=(theme,kind,status="failed",lock="ready",scope="history")=>{
  document.documentElement.dataset.theme=theme;
  Date.now=()=>local(9,0,5);
  const items=[
    {id:"start",role:"user",text:"记录下检查结果。",ts:local(7,23,55)},
    {id:"note",role:"assistant",text:"已核对。",ts:local(8,0,1)},
    {id:"review",role:"user",text:"请继续整理第二部分。",ts:local(8,23,59)},
    {id:"receipt",role:"assistant",text:kind==="main"?"已整理完成。":"内部系统提示",ts:local(9,0,1)},
  ];
  if(scope==="single") for(const item of items) item.ts=local(9,0,1);
  const room={kind:"direct",directBotId:"reviewer",roomId:"review",messages:items.map((item,i)=>({
    messageId:item.id,sequence:i+1,roomId:"review",role:item.role==="user"?"user":"bot",text:item.text,createdAt:item.ts,
    ...(item.id==="receipt" && {role:"system",runId:"attempt",runStatus:status,failureReason:failures[status],replyToMessageId:"review"}),
  }))};
  const direct=directTimeline(room,new Map(),[]);
  const recoveries=new Map(Array.from(direct.receipts,([id,receipt])=>[id,{...receipt,
    pending:lock==="pending",canRetry:!receipt.reason && lock!=="blocked",
    reason:lock==="blocked"?"原消息暂不可用":receipt.reason,
    retry:()=>calls.push("retry"),changeModelAndRetry:()=>calls.push("model")}]));
  const list=h(AssistantMessages,{items:direct.items,turn:resolveAssistantTurn(direct.items,false),onOpenAgent:noop,recoveries});
  const view=kind==="main"?h(AssistantView,{onOpenAgent:noop}):
    h("div",{className:"assistant-pane-root", "data-conversation":"direct","data-chatui-parity":"1"},
      h("div",{className:"chat-scroll asst-chat-scroll"},h("div",{className:"asst-chat-column"},list)));
  flushSync(()=>{
    if(kind==="main") assistantStore.set({items,busy:false,ready:true,loaded:true,error:null});
    root.render(h(Tooltip.Provider,null,h(ToastProvider,null,
      h("div",{className:"v3",style:{width:"100%",height:"100%"}}, view))));
  });
  return snapshot();
};
window.advance=()=>{Date.now=()=>local(10,0,1);window.dispatchEvent(new Event("focus"));};
window.snapshot=()=>{
  const all=s=>Array.from(document.querySelectorAll(s));
  const cards=all('[data-testid="assistant-direct-failure"]');
  const buttons=all('[data-testid="assistant-direct-failure"] button');
  return {days:all('[data-testid="assistant-day-divider"]').map(el=>[el.dateTime,el.textContent]),
    cards:cards.map(el=>el.innerText), body:document.body.innerText, calls,
    copies:all('button[aria-label="复制回复"]').length, tasks:all('button[title="转存为任务"]').length,
    actions:buttons.map(el=>{
      const {left,right,top,bottom}=el.getBoundingClientRect();
      const x=(left+right)/2,y=(top+bottom)/2;
      return {x,y,label:el.textContent, disabled:el.disabled,
        hit:left>=0&&top>=0&&right<=innerWidth&&bottom<=innerHeight&&el.contains(document.elementFromPoint(x,y))};
    })};
};
`;

const days = [["2026-03-07","2026-03-07"],["2026-03-08","昨天"],["2026-03-09","今天"]];
const options = {entry,entries:["src/views/AssistantView.tsx"]};

test("main and direct: local calendar dividers survive the short spring day and a suspended midnight", async t => {
  await runRendererProbe(t, options, async page => {
    await page.send("Emulation.setTimezoneOverride",{timezoneId:"America/New_York"});
    for (const [width,theme] of [[840,"light"],[390,"dark"]] as const) for (const kind of ["main","direct"]) {
      await page.setViewport(width,960);
      const render = (scope:string) => page.evalJson(`run("${theme}","${kind}","failed","ready","${scope}")`);
      assert.deepEqual((await render("single")).days,[]);
      const state = await render("history");
      assert.deepEqual(state.days,days);
      if(kind==="main") {
        if(process.env.ASSISTANT_MARK_SHOTS) {
          const {data}=await page.send("Page.captureScreenshot",{format:"png"});
          writeFileSync(join(process.env.ASSISTANT_MARK_SHOTS,`main-${theme}-${width}.png`),Buffer.from(data,"base64"));
        }
        assert.equal(state.cards.length,0);
        assert.equal(state.copies,2);
        assert.equal(state.tasks,2);
      }
      await page.evalJson("advance()");
      await page.waitFor('snapshot().days.at(-1)[1]==="昨天"');
      assert.deepEqual(await page.evalJson("snapshot().days"),[days[0],["2026-03-08","2026-03-08"],["2026-03-09","昨天"]]);
    }
  });
});

test("direct system receipts never become copyable answers; only manual, enabled, single clicks reach retry callbacks", async t => {
  await runRendererProbe(t, options, async page => {
    const calls:string[]=[];
    for(const width of [840,390]) for(const theme of ["light","dark"]) {
      await page.setViewport(width,760);
      for(const [status,reason] of [["failed","请检查模型"],["stopped","已停止"],["unverified","未自动重发"]]) {
        const render=(lock:string)=>page.evalJson(`run("${theme}","direct","${status}","${lock}")`);
        for(const lock of ["blocked","pending","ready"]) {
          const state=await render(lock);
          assert.equal(state.cards.length,1);
          assert.ok(state.cards[0].includes(reason));
          assert.doesNotMatch(state.body,/内部系统提示/);
          assert.equal(state.copies,1);
          assert.equal(state.tasks,1);
          assert.deepEqual(state.calls,calls);
          assert.deepEqual(state.actions.map(a=>a.label),["重试","换模型重试"]);
          assert.ok(state.actions.every(a=>a.disabled===(lock!=="ready")));
          if(lock==="blocked") assert.match(state.cards[0],/原消息暂不可用/);
          if(lock==="ready" && process.env.ASSISTANT_MARK_SHOTS) {
            const {data}=await page.send("Page.captureScreenshot",{format:"png"});
            writeFileSync(join(process.env.ASSISTANT_MARK_SHOTS,`${status}-${theme}-${width}.png`),Buffer.from(data,"base64"));
          }
          for(const {x,y,label,hit} of state.actions) {
            assert.ok(hit,JSON.stringify(state.actions));
            for(const clickCount of [1,2]) for(const type of ["mousePressed","mouseReleased"]) {
              await page.send("Input.dispatchMouseEvent",{type,x,y,button:"left",clickCount});
            }
            if(lock==="ready") calls.push(label==="重试"?"retry":"model");
            assert.deepEqual(await page.evalJson("snapshot().calls"),calls);
          }
        }
      }
    }
  });
});

const draftEntry = String.raw`
import { createElement as h, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useComposerInput } from "/src/lib/composerKeys.ts";
import * as marks from "/src/components/AssistantConversationMarks.tsx";
const root=createRoot(document.getElementById("test"));
let submitCount=0;
let callback;
const bind=next=>{callback=next};
function Composer({occupied,locked,initial}) {
  const [draft,setDraft]=useState(initial);
  const api=useComposerInput(draft,()=>submitCount++,undefined,undefined,setDraft);
  const ref=useRef(api);
  ref.current=api;
  const lock=useRef(locked);
  lock.current=locked;
  marks.useDirectRetryPrefill(bind,ref,lock,occupied || !!draft,setDraft);
  return h("textarea",{...api.textareaProps});
}
window.run=mode=>{
  flushSync(()=>root.render(h(Composer,{key:mode,occupied:mode==="attachment",locked:mode==="sending",
    initial:mode==="draft"?"用户草稿":""})));
  const el=document.querySelector("textarea");
  if(mode==="editing") el.value="输入尚未同步";
  if(mode==="ime") el.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true}));
  const saved=callback;
  if(mode==="closed") flushSync(()=>root.render(null));
  let accepted;
  flushSync(()=>{accepted=saved("原始问题")});
  return {accepted,text:el.value,stale:saved("迟到回执"),submitCount};
};
`;

test("manual fallback fills an idle composer only; a draft, IME, attached file or unmounted topic stays intact", async t => {
  await runRendererProbe(t, {entry:draftEntry,entries:["src/views/AssistantView.tsx"]}, async page => {
    for(const [mode,text] of [["empty","原始问题"],["draft","用户草稿"],["editing","输入尚未同步"],
      ["ime",""],["attachment",""],["sending",""],["closed",""]]) {
      assert.deepEqual(await page.evalJson(`run("${mode}")`),{accepted:mode==="empty",text,stale:false,submitCount:0},mode);
    }
  });
});
