import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { AgentTurnStatus } from "/src/views/AgentsView.tsx";
import { AssistantMessages } from "/src/views/AssistantView.tsx";
import { ChatTimelineRows } from "/src/components/ChatTimeline.tsx";
import { foldConvEvents } from "/src/lib/chatFold.ts";
import { setCompactTraceStyle } from "/src/lib/compactTraceMode.ts";
import { resolveAssistantTurn, resolveTimelineTurn } from "/src/lib/liveTurnPresentation.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/ui-flagship-polish.css";
const root = createRoot(document.getElementById("test"));
const now = Date.now();
Date.now = () => now;
const second = 1000;
const statusSince = now - 71 * 60 * second;
const session = "chat";
const text = "查看后台任务的进度，确认结果后再汇总。";
const thought = "正在核对每项任务的最新状态。";
const answer = "已核对后台任务，正在汇总结果。";
const noop = () => {};
function renderAgent(phase,ts){
  const prompt = {id:"question",session,kind:"user_message",text,ts};
  const calls = ["list","status"].flatMap((action,i)=>{
    const tool={session,call_id:action,name:"manage_task",ts:ts+(i+1)*second};
    return [
      {...tool,id:action,kind:"tool_call",input:{Action:JSON.stringify(action),TaskId:JSON.stringify("task")}},
      {...tool,id:action+"-result",kind:"tool_result",output:"ok",is_error:false},
    ];
  });
  const events = [prompt];
  if(phase!=="waiting") events.push(...calls);
  if(phase==="tool") events.pop();
  if(phase==="stream") events.push({id:"reply",session,kind:"assistant_message",partial:true,ts:now,text:answer});
  const rows = foldConvEvents(events,"compact");
  const turn = resolveTimelineTurn(rows,{events,statusSince});
  const card = {kind:"command_result",command:"/status",id:"status",text:"检查完成",ts:now,isError:false};
  // A receipt or command may split the physical tail away from its live entry.
  const separate = phase === "card";
  return h("div",{className:"chat-scroll agent-chat"},
    h("div",{className:"t3-chat-column"},
      h(ChatTimelineRows,{rows,subs:[],isWorking:!separate,liveTurn:turn,isTailSegment:!separate}),
      separate && h(ChatTimelineRows,{rows:[card],subs:[],isWorking:true,liveTurn:null}),
      h(AgentTurnStatus,{turn,active:true})));
}
function renderAssistant(phase,ts){
  const items=[
    {id:"orphan",role:"assistant",text:"上个回合已结束。",ts:statusSince,streaming:true,thinking:"已处理"},
    {id:"user",role:"user",text,ts},
    {id:"draft",role:"assistant",text:phase==="stream"||phase==="text-only"?answer:"",ts:now,
      streaming:true,thinking:phase==="waiting"||phase==="text-only"?undefined:thought},
  ];
  const turn=resolveAssistantTurn(items,true);
  if(turn.standalone) throw Error("unexpected standalone thinking orb");
  return h("div",{className:"chat-scroll asst-chat-scroll"},
    h("div",{className:"asst-chat-column"},h(AssistantMessages,{items,turn,onOpenAgent:noop})));
}
window.run=(theme,kind,phase,age=21,mode="deepseek")=>{
  document.documentElement.dataset.theme=theme;
  setCompactTraceStyle(mode);
  const ts=now-age*second;
  flushSync(()=>root.render(h(ToastProvider,null,kind==="assistant"?renderAssistant(phase,ts):renderAgent(phase,ts))));
};
window.snapshot=()=>{
  const all=s=>Array.from(document.querySelectorAll(s));
  const active=all(".ctv-root.is-live,.t3-work-block.running,.t3-working-row,.asst-live-turn-footer,[data-streaming=true].t3-assistant-body");
  return {
    owners:active.map(e=>e.className),
    clocks:all(".is-live .ctv-ds-settled-meta,.t3-working-elapsed,.asst-live-turn-elapsed,.ctv-root.is-live .ctv-t3-elapsed").map(e=>e.innerText),
    labels:all(".ctv-ds-verb,.t3-step-name").map(e=>e.textContent),
    cancels:all('[data-icon-kind="cancel"]').length,
    liveHeaders:all(".ctv-root.is-live").length,
    liveMessages:all(".bubble-row.is-live-turn").length,
    stream:all(".t3-assistant-body[data-streaming=true]").length,
    footer:all(".asst-live-turn-footer,.t3-working-row").length,
    text:document.body.innerText
  };
};
`;

test("same-worker handoff: one live trace, caret or fallback through collapse, receipt split, reply and next prompt", async t => {
  await runRendererProbe(t, {entry, entries:["src/views/AgentsView.tsx", "src/views/AssistantView.tsx"]}, async page => {
    const snapshot = () => page.evalJson("snapshot()");
    for (const [width, height] of [[840, 480], [390, 600]]) {
      await page.setViewport(width, height);
      for (const theme of ["light", "dark"]) {
        const show = async (kind: string, phase: string, age = 21, mode = "deepseek") => {
          await page.evalJson(`run("${theme}","${kind}","${phase}",${age},"${mode}")`);
          const state = await snapshot();
          assert.doesNotMatch(state.text, /1h 11m|71m/);
          assert.equal(state.cancels, 0);
          assert.equal(state.owners.length, 1, JSON.stringify(state));
          if (kind === "assistant") assert.equal(state.liveMessages, 1);
          if (process.env.LIVE_TURN_SHOTS && mode === "deepseek" && age===21) {
            const {data} = await page.send("Page.captureScreenshot",{format:"png"});
            writeFileSync(join(process.env.LIVE_TURN_SHOTS,`${kind}-${phase}-${theme}-${width}.png`),Buffer.from(data,"base64"));
          }
          return state;
        };
        const tool = await show("agent","tool");
        assert.deepEqual(tool.labels, ["查看后台任务","查看后台任务"]);
        for(const phase of ["gap","card"]) {
          const trace=await show("agent",phase);
          assert.equal(trace.liveHeaders,1);
          assert.equal(trace.footer,0);
          assert.match(trace.clocks.join(), /21 秒/);
          assert.deepEqual(trace.labels,["查看后台任务","查看后台任务"]);
        }
        const head = ".ctv-root.is-live .ctv-ds-head-btn";
        const {x,y,hit} = await page.evalJson(`(()=>{
          const el=document.querySelector("${head}"), r=el.getBoundingClientRect();
          const x=r.left+r.width/2,y=r.top+r.height/2;
          return {x,y,hit:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight&&el.contains(document.elementFromPoint(x,y))};
        })()`);
        assert.equal(hit,true);
        for (const expanded of [false,true]) {
          for (const type of ["mousePressed","mouseReleased"]) await page.send("Input.dispatchMouseEvent",{type,x,y,button:"left",clickCount:1});
          await page.waitFor(`document.querySelector("${head}").getAttribute("aria-expanded")==="${expanded}"`);
          assert.equal((await snapshot()).owners.length,1);
        }
        const textOnly=await show("assistant","text-only");
        assert.equal(textOnly.stream,1);
        assert.equal(textOnly.footer,0);
        for(const kind of ["agent","assistant"]) {
          const stream=await show(kind,"stream");
          assert.equal(stream.stream,1);
          assert.equal(stream.footer,0);
          assert.equal(stream.liveHeaders,0);
          for(const age of [21,1]) {
            const fallback=await show(kind,"waiting",age);
            assert.deepEqual(fallback.clocks,[age+"s"]);
            assert.equal(fallback.footer,1);
          }
          const trace=await show(kind,"gap");
          assert.match(trace.clocks.join(),/21 秒/);
          assert.equal(trace.liveHeaders,1);
        }
        assert.match((await show("agent","gap",21,"t3")).clocks.join(),/21 秒/);
        const full=await show("agent","gap",21,"detailed");
        assert.equal(full.footer,0);
        assert.deepEqual(full.labels,["查看后台任务","查看后台任务"]);
      }
    }
  });
});
