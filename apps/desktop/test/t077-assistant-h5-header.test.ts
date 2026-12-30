import { test } from "node:test";
import assert from "node:assert/strict";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import * as Tooltip from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { AssistantView } from "/src/views/AssistantView.tsx";
import { assistantStore } from "/src/lib/assistant.ts";
import { botCollaborationStore } from "/src/lib/botCollaborationClient.ts";
import { settingsStore } from "/src/lib/store.ts";
import { createIndependentBot } from "/src/components/collabBotClient.ts";
import { openBotDirectSideSurface } from "/src/lib/botLifecycle.ts";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/mobile-parity.css";
import "/src/styles/mobile-v3.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/assistant-compact-header.css";
const root = createRoot(document.getElementById("test"));
window.openRoom=async()=>{
  settingsStore.set({server:"demo://local"});
  const bot=await createIndependentBot("展览导赏","作品讲解","");
  flushSync(()=>{
    openBotDirectSideSurface(bot.projectId);
    root.render(h(Tooltip.Provider,null,h(ToastProvider,null,
      h("div",{className:"v3-assistant-stage is-centered-dot",style:{width:"100%",height:"100%"}},
        h(AssistantView,{onOpenAgent:()=>{},fullStage:true})))));
  });
};
window.directBounds=async(theme)=>{
  document.documentElement.dataset.theme=theme;
  const frame=()=>new Promise(done=>requestAnimationFrame(done));
  await document.fonts.ready;
  await frame();await frame();
  const pane=document.querySelector('[data-conversation="direct"]');
  const bounds=selector=>pane.querySelector(selector).getBoundingClientRect();
  const header=bounds(".cb-header"), composer=bounds(".asst-composer-wrap");
  const buttons=Array.from(pane.querySelectorAll(".cb-header button,.cb-hero-avatar-btn"));
  const blocked=buttons.filter(el=>{
    const r=el.getBoundingClientRect();
    return r.top<0 || r.left<0 || r.bottom>innerHeight || r.right>innerWidth ||
      !el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
  }).map(el=>el.ariaLabel);
  const avatar=bounds(".cb-hero-avatar-btn");
  return {count:buttons.length,blocked,header:header.bottom,avatar:avatar.top,composer:composer.top,
    clear:avatar.top>=header.bottom && avatar.bottom<=composer.top && bounds(".cb-hero-title").top>=header.bottom};
};
window.run=(theme,scale)=>{
  document.documentElement.dataset.theme=theme;
  document.documentElement.style.setProperty("--ts",String(scale));
  flushSync(()=>{
    botCollaborationStore.set({needsYou:{nowCount:1,items:[]}});
    assistantStore.set({items:[{id:"answer",role:"assistant",text:"已核对。",ts:Date.now()}],
      busy:false,ready:true,loaded:true,voice:true,reminders:[{id:"review",text:"核对进度"}],
      memorySummary:{totalNodes:12}});
    root.render(h(Tooltip.Provider,null,h(ToastProvider,null,
      h("div",{className:"mp-shell is-v3",style:{width:"100%",height:"100%"}},h(AssistantView,{onOpenAgent:()=>{}})))));
  });
  const header=document.querySelector(".assistant-pane-header");
  const container=header.getBoundingClientRect();
  const buttons=Array.from(header.querySelectorAll("button"));
  const fits=el=>{
    const r=el.getBoundingClientRect();
    return r.width>0 && r.height>0 && r.left>=Math.max(0,container.left) && r.right<=Math.min(innerWidth,container.right) &&
      r.top>=Math.max(0,container.top) && r.bottom<=Math.min(innerHeight,container.bottom);
  };
  return buttons.map(el=>{
    const {left,top,right,bottom}=el.getBoundingClientRect();
    const hit=el.contains(document.elementFromPoint((left+right)/2,(top+bottom)/2));
    return {name:el.innerText,left,right,hit,fits:[el,el.querySelector("svg"),el.querySelector("span")].every(fits)};
  });
};
`;

test("narrow H5 assistant: all four header icons and labels stay reachable with reduced keyboard height", async t => {
  await runRendererProbe(t,{entry,entries:["src/views/AssistantView.tsx"]},async page=>{
    const overflow=[];
    for(const [width,height] of [[320,680],[320,380],[390,844],[390,480]]) {
      await page.setViewport(width,height);
      for(const theme of ["light","dark"]) for(const scale of [1,1.25]) {
        const controls=await page.evalJson(`run("${theme}",${scale})`);
        assert.deepEqual(controls.map(c=>c.name),["需要你 1","记忆 12","提醒 1","语音通话"]);
        for(const c of controls) if(!c.fits||!c.hit) overflow.push({width,height,theme,scale,...c});
      }
    }
    assert.deepEqual(overflow,[]);
  });
});

test("short direct composer keeps the welcome portrait below all four topic controls", async t => {
  await runRendererProbe(t,{entry,entries:["src/views/AssistantView.tsx"]},async page=>{
    await page.setViewport(320,680);
    await page.evalJson("openRoom()");
    await page.waitFor('!!document.querySelector("[data-conversation=direct] .cb-hero-avatar-btn")');
    for (const [width,height] of [[320,380],[390,480],[320,680]]) {
      await page.setViewport(width,height);
      for (const theme of ["light","dark"]) {
        const state=await page.evalJson(`directBounds("${theme}")`);
        assert.equal(state.count,5);
        assert.deepEqual(state.blocked,[],JSON.stringify(state));
        assert.ok(state.clear,JSON.stringify(state));
      }
    }
  });
});
