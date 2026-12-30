import { test } from "node:test";
import assert from "node:assert/strict";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Isolate input and delivery. The timeline, progress rows, status icon and both
// retry controls are real components; only the two delivery callbacks are local.
const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import * as Tooltip from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { setCompactTraceStyle } from "/src/lib/compactTraceMode.ts";
import { AssistantMessages } from "/src/views/AssistantView.tsx";
import { AssistantThinkingOrb } from "/src/components/ConversationPresence.tsx";
import { resolveAssistantTurn } from "/src/lib/liveTurnPresentation.ts";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/assistant-conversation-marks.css";
setCompactTraceStyle("deepseek");

const root = createRoot(document.getElementById("test"));
const prompt = { id:"request", role:"user", text:"请帮我整理今天的工作要点。", ts:Date.now() };
const answer = { id:"answer", role:"assistant", text:"", ts:prompt.ts };
const calls = [];
const q = s => document.querySelector(s);
window.run = (phase, theme) => {
  if (theme) document.documentElement.dataset.theme = theme;
  const items = [prompt];
  const recoveries = new Map();
  const failed = phase === "failed" || phase === "pending";
  if (failed) {
    items.push(answer);
    recoveries.set(answer.id, {
      runStatus:"failed", failureReason:"回复中断，请检查模型后重试。",
      pending:phase === "pending", canRetry:true,
      retry:() => calls.push("retry"), changeModelAndRetry:() => calls.push("model"),
    });
  } else if (phase !== "thinking") {
    items.push({ ...answer, streaming:true, thinking:"核对工作记录，整理待办。",
      thinkingStreaming:phase === "trace",
      text:phase === "trace" ? "" : phase === "first" ? "已" : "已整理出以下工作要点：" });
  }
  const turn = resolveAssistantTurn(items, !failed);
  const column = "asst-chat-column" + (phase === "thinking" ? " is-first-msg-entering" : "");
  flushSync(() => root.render(h(Tooltip.Provider,null,h(ToastProvider,null,
    h("div",{className:"v3",style:{width:"100%",height:"100%"}},
      h("div",{className:"assistant-pane-root","data-conversation":"direct","data-chatui-parity":"1"},
        h("div",{className:"chat-scroll asst-chat-scroll"},h("div",{className:column},
          h(AssistantMessages,{items,turn,recoveries,onOpenAgent:()=>{}}),
          turn.standalone && h("div",{className:"bubble-row assistant is-thinking-row"},
            h(AssistantThinkingOrb,{mood:"thinking",label:"正在思考…"})))),
        h("div",{className:"asst-composer-wrap","data-composer-layout":"thread"},
          h("div",{className:"composer-card is-dot-pill"},
            h("div",{className:"composer-input-wrap"},
              h("textarea",{defaultValue:"草稿", "aria-label":"草稿"}))))))))));
};
window.sample = () => {
  const column = q(".asst-chat-column");
  const buttons = [...column.querySelectorAll(".asst-direct-failure-actions button")];
  return {
    focused:document.activeElement === q("textarea") && q("textarea").value==="草稿",
    status:q(".pk-thought")?.textContent,
    tracing:!!q(".asst-exec-chain.is-live"),
    text:q(".asst-prose-body")?.textContent.trim(),
    opacity:getComputedStyle(column).opacity,
    overlays:[...column.querySelectorAll(".ctv-shimmer-decor")].filter(e=>e.getClientRects().length).length,
    running:column.getAnimations({subtree:true}).filter(a=>a.playState==="running").map(a=>a.animationName || a.transitionProperty),
    actions:buttons.map(b=>{
      const {x,y,width,height}=b.getBoundingClientRect();
      const cx=x+width/2, cy=y+height/2;
      return {
        box:[x,y,width,height], cx,cy, hit:b.contains(document.elementFromPoint(cx,cy)),
        bg:getComputedStyle(b).backgroundColor, opacity:getComputedStyle(b).opacity,
        disabled:b.disabled, pressed:b.matches(":active"),
        icon:getComputedStyle(b.querySelector("svg")).transform,
      };
    }), calls,
  };
};
window.frame = () => new Promise(resolve=>requestAnimationFrame(()=>resolve(sample())));
`;

const options = {entry, entries:["src/views/AssistantView.tsx"]};
const paused = ["data-idle", "data-calm", "data-blurred", "data-user-idle", "data-app-focused"];
const suspend = (attr:string) => `document.documentElement.setAttribute("${attr}","${attr==="data-app-focused"?"false":"1"}"); frame()`;
const resume = (attr:string) => `document.documentElement.removeAttribute("${attr}"); true`;

test("thinking hands off a single motion cue; first text and failures do not replay entry or steal draft focus", async t => {
  await runRendererProbe(t, options, async page => {
    await page.setViewport(840,760);
    for (const reduce of [false,true]) {
      await page.send("Emulation.setEmulatedMedia", {features:[{name:"prefers-reduced-motion", value:reduce ? "reduce" : "no-preference"}]});
      await page.evalJson('run("thinking","light"); document.querySelector("textarea").focus(); true');
      for (const phase of ["thinking","trace","first","more","failed"]) {
        const state = await page.evalJson(`run("${phase}"); frame()`);
        assert.ok(state.focused,phase);
        assert.equal(state.opacity,"1",phase);
        assert.equal(state.overlays,0,phase);
        if (phase === "thinking") assert.match(state.status,/正在思考/);
        else assert.equal(state.status,undefined);
        if (phase === "trace") assert.ok(state.tracing);
        if (phase === "first") assert.equal(state.text,"已");
        if (phase === "more") await page.waitFor('sample().text?.includes("工作要点")');
        if (phase === "failed") assert.equal(state.actions.length,2);
        assert.equal(state.running.length, !reduce && (phase === "thinking" || phase === "trace") ? 1 : 0, JSON.stringify(state));
        if (!reduce && (phase==="thinking" || phase==="trace")) {
          for (const attr of paused) {
            assert.deepEqual((await page.evalJson(suspend(attr))).running,[],attr);
            await page.evalJson(resume(attr));
            assert.equal((await page.evalJson("frame()")).running.length,1,attr);
          }
        }
      }
    }
  });
});

test("retry buttons respond on the first pressed frame, retain their hit boxes and abort settling on re-press", async t => {
  await runRendererProbe(t, options, async page => {
    await page.setViewport(390,760);
    const calls:string[] = [];
    for (const reduce of [false,true]) {
      await page.evalJson(`run("failed","${reduce ? "dark" : "light"}"); true`);
      await page.waitFor("sample().running.length===0");
      await page.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:reduce ? "reduce" : "no-preference"}]});
      const ready = await page.evalJson("frame()");
      assert.equal(ready.actions.length,2);
      for (const [index,button] of ready.actions.entries()) {
        const point = {x:button.cx,y:button.cy,button:"left"};
        await page.send("Input.dispatchMouseEvent",{type:"mouseMoved",...point});
        const hover = (await page.evalJson("frame()")).actions[index];
        for (const clickCount of [1,2]) {
          await page.send("Input.dispatchMouseEvent",{type:"mousePressed",...point,clickCount});
          const down = await page.evalJson("frame()");
          const pressed = down.actions[index];
          assert.ok(pressed.hit && pressed.pressed);
          assert.deepEqual(pressed.box,button.box);
          assert.notEqual(pressed.bg,hover.bg);
          assert.equal(pressed.icon==="none",reduce);
          assert.deepEqual(down.running,[]);
          if (!reduce && clickCount===2) {
            for (const attr of paused) {
              const stopped = await page.evalJson(suspend(attr));
              assert.equal(stopped.actions[index].icon,"none",attr);
              assert.equal(stopped.actions[index].bg,pressed.bg,attr);
              assert.deepEqual(stopped.running,[],attr);
              await page.evalJson(resume(attr));
            }
          }
          await page.send("Input.dispatchMouseEvent",{type:"mouseReleased",...point,clickCount});
          if (clickCount===1) calls.push(index===0?"retry":"model");
          const up = await page.evalJson("frame()");
          assert.deepEqual(up.calls,calls);
          assert.deepEqual(up.actions[index].box,button.box);
          assert.equal(up.actions[index].bg,hover.bg);
          assert.ok(up.running.every(name=>!reduce && name==="transform"));
        }
        await page.waitFor("sample().running.length===0");
        assert.equal((await page.evalJson("sample()")).actions[index].icon,"none");
      }
      const busy = await page.evalJson('run("pending"); frame()');
      assert.deepEqual(busy.running,[]);
      assert.ok(busy.actions.every(b=>b.disabled && b.opacity==="1"));
      assert.deepEqual(busy.calls,calls);
    }
  });
});
