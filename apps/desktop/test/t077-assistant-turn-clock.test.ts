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
import { AssistantView } from "/src/views/AssistantView.tsx";
import { CompactTraceViewport } from "/src/components/CompactTraceViewport.tsx";
import { buildAssistantActivityGroupRow } from "/src/lib/assistantExecProgress.ts";
import { assistantStore } from "/src/lib/assistant.ts";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/ui-flagship-polish.css";
const root = createRoot(document.getElementById("test"));
const noop=()=>{};
const second=1000;
const now=Date.now();
Date.now=()=>now;
window.run=(theme,scenario,phase,age)=>{
  document.documentElement.dataset.theme=theme;
  const ts=now-age*second;
  const user={id:"prompt",role:"user",text:"核对进度并汇总结果。",ts};
  const end=phase==="done";
  const text=phase==="thinking"?"":"已核对，正在整理。";
  const item={id:"answer",role:"assistant",text,streaming:!end,
    thinking:"对照任务记录，检查每项的进度。",ts:scenario==="stale"?ts+second:now};
  if(scenario==="tools") item.steps=["读取任务记录","检查状态"];
  if(scenario==="replaced" && end) item.id="written";
  const items=[user];
  const receipt={
    action:{action:{id:"request",kind:"create",state:"pending",summary:"等待确认",createdAt:now}},
    notice:{notice:{id:"receipt",kind:"reminder",title:"状态更新",body:"即将完成",ts:now}},
    voice:{via:"voice",text:"已接听语音。"},
  }[scenario];
  if(scenario==="multiple" || receipt) items.push({id:"intermediate",role:"assistant",text:"收到。",ts:ts+second});
  items.push(receipt ? {role:"assistant",text:"",id:scenario,ts:now,...receipt} : item);
  const view=scenario==="isolated"
    ? h(CompactTraceViewport,{mode:"deepseek",row:buildAssistantActivityGroupRow(item,{isTurnActive:!end}),
        groupActive:!end,turnStartedAt:ts})
    : h(AssistantView,{onOpenAgent:noop});
  flushSync(()=>{
    assistantStore.set({items,busy:!end,ready:true,loaded:true,error:null});
    root.render(h(Tooltip.Provider,null,h(ToastProvider,null,
      h("div",{className:"v3",style:{height:"100%"}},view))));
  });
  const timers=Array.from(document.querySelectorAll('[data-testid="compact-trace-deepseek-footer"], .ctv-t3-elapsed'));
  return {elapsed:timers.map(el=>el.innerText),
    orb:!!document.querySelector(".is-thinking-row")?.getClientRects().length,
    owners:document.querySelectorAll(".ctv-root.is-live,.asst-live-turn-footer,.is-thinking-row,.asst-prose-body.is-streaming").length};
};
`;

async function shot(page: { send: (method: string, params: object) => Promise<{ data: string }> }, name: string) {
  const dir = process.env.LIVE_TURN_SHOTS;
  if (!dir) return;
  const { data } = await page.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(dir, name + ".png"), Buffer.from(data, "base64"));
}

// Reproduce the observed 12s -> <1s flash without sleeping or remounting the conversation.
test("assistant elapsed survives thinking → streaming → settled and resets at the next prompt", async t => {
  await runRendererProbe(t, {entry, entries:["src/views/AssistantView.tsx"]}, async page => {
    const age = 12;
    const misses = [];
    for (const [theme,width] of [["light", 840], ["dark", 390]] as const) {
      await page.setViewport(width, 640);
      for (const scenario of ["single", "tools", "multiple", "stale", "replaced", "isolated"]) {
        for (const phase of ["thinking", "text", "done"]) {
          const state = await page.evalJson(`run("${theme}","${scenario}","${phase}",${age})`);
          if (state.owners !== Number(phase!=="done") || state.elapsed.length!==1 ||
            !state.elapsed[0].includes(age+" 秒")) misses.push({theme,scenario,phase,...state});
          if (scenario==="single") await shot(page, theme+"-"+phase);
        }
        const next=await page.evalJson(`run("${theme}","${scenario}","thinking",1)`);
        assert.equal(next.owners,1);
        assert.equal(next.elapsed.length,1);
        assert.match(next.elapsed[0], /(?:^| )1 秒/);
      }
      for (const card of ["action", "notice", "voice"]) {
        const pending = await page.evalJson(`run("${theme}","${card}","thinking",${age})`);
        assert.deepEqual(pending, { elapsed: [], orb: true, owners: 1 }, card);
        await shot(page, theme+"-"+card);
        const idle = await page.evalJson(`run("${theme}","${card}","done",${age})`);
        assert.deepEqual(idle, { elapsed: [], orb: false, owners: 0 }, card);
      }
    }
    assert.deepEqual(misses,[]);
  });
});
