import { test } from "node:test";
import assert from "node:assert/strict";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Exercise the product renderer and cascading styles, including the old
// .pk-trace-motion override that reintroduced pulsing dots on just one surface.
const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/collab-bot-stage.css";
import { AssistantTurnProgressPreview } from "/src/views/AssistantView.tsx";
import { BotChatBusyIndicator } from "/src/components/BotChatSurface.tsx";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import * as Tooltip from "@radix-ui/react-tooltip";
const host = document.createElement("div");document.body.appendChild(host);
const root=createRoot(host);
window.run = async phase => {
  const item = { id:"live", role:"assistant", ts:Date.now()-5000, text:phase==="reply"?"第一行":"", streaming:true,
    ...(phase==="thinking" ? {thinking:"核对最后一步"} :
    {traceSteps:[{id:"op",title:"读取文件",kind:"read",detail:"结果：README",status:phase==="tool"?"running":"done"}]}) };
  flushSync(()=>root.render(h(Tooltip.Provider,null,h(ToastProvider,null,
    h("section",{className:"assistant-pane-root","data-conversation":"direct"},
      h(AssistantTurnProgressPreview,{item,isTurnActive:phase!=="reply"}),
      phase!=="reply" && h(BotChatBusyIndicator,{label:"正在核对文件"}))))));
  await new Promise(r=>requestAnimationFrame(r));
  const row=host.querySelector(".ctv-ds-head-btn");
  const loops=host.getAnimations({subtree:true}).filter(a=>a.playState==="running"&&a.effect?.getComputedTiming().iterations===Infinity);
  return {title:row?.innerText, state:row?.getAttribute('aria-expanded'),
    round:[...host.querySelectorAll(".ctv-ds-row-live-dot,.bot-chat-busy-dot")].filter(e=>{
      const a=e.getBoundingClientRect();return a.width>0&&Math.abs(a.width-a.height)<1
    }).length, pulse:loops.some(a=>/breathe|pulse|bounce/i.test(a.animationName)),
    looping:loops.length };
};
`;

test("live text hands off to results without bouncing row dots or a second pulsing header", async t => {
  await runRendererProbe(t, { entry, entries:["src/views/AssistantView.tsx"] }, async page => {
    await page.setViewport(640, 740);
    for (const phase of ["thinking", "tool", "gap", "reply"]) {
      const state = await page.evalJson(`run("${phase}")`);
      assert.ok(state.title?.trim(), phase);
      assert.equal(state.pulse, false, JSON.stringify(state));
      assert.equal(state.round, 0, JSON.stringify(state));
      assert.ok(state.looping <= (phase === "reply" ? 0 : 1), JSON.stringify(state));
    }
  });
});
