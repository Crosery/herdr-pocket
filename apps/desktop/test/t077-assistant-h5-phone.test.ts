import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry=String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import * as Tooltip from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { MobileAppShell } from "/src/mobile/MobileAppShell.tsx";
import { assistantStore } from "/src/lib/assistant.ts";
import { settingsStore } from "/src/lib/store.ts";
import { botCollaborationStore } from "/src/lib/botCollaborationClient.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/mobile-parity.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-hud.css";
import "/src/styles/radio-pages.css";
import "/src/styles/assistant-compact-header.css";
const root=createRoot(document.getElementById("test"));
const noop=()=>{};
const props={tab:"assistant",onTab:noop,onSelectAgent:noop,onOpenWorkbench:noop,onPairPhone:noop,
  onConnectRelay:noop,selectedAgentKey:null,workbenchAgent:null,fontSize:"14px"};
const tid=id=>document.querySelector('[data-testid="'+id+'"]');
window.run=(theme,v3=false)=>{
  document.documentElement.dataset.theme=theme;
  flushSync(()=>{
    settingsStore.set({theme,server:"demo://local",mobileUiV3:v3});
    botCollaborationStore.set({needsYou:{nowCount:1,items:[]}});
    assistantStore.set({ready:true,loaded:true,busy:false,voice:true,memorySummary:{totalNodes:12},
      reminders:[{id:"review",text:"核对"}],items:[{id:"answer",role:"assistant",text:"已核对。",ts:Date.now()}]});
    root.render(h(Tooltip.Provider,null,h(ToastProvider,null,h(MobileAppShell,props))));
  });
  return counts();
};
window.counts=()=>({ears:document.querySelectorAll('[data-testid="assistant-phone-ear"]').length,
  phones:document.querySelectorAll(".ap-shell").length,docks:document.querySelectorAll(".ap-dock").length});
window.seed=()=>window.__atmamisApplyPhonePreview({
  activeAssistantId:"main",open:false,assistants:[{id:"main",name:"小羊",roleLabel:"主助理",connectedChannels:[]}],
  accounts:[{id:"desk",assistantId:"main",channel:"wechat",channelLabel:"讨论",displayName:"工作室",enabled:true}],
  threads:[{id:"review",assistantId:"main",bindingId:"desk",title:"核对进度",chatType:"group",channel:"wechat",
    channelLabel:"讨论",unreadCount:1,status:"unreplied",takenOver:false,avatarInitial:"核",senderSummary:"设计组",
    snippet:"明天几点见？",timeLabel:"14:00",messages:[]}],
});
window.inspect=async id=>{
  await document.fonts.ready;
  for(let i=0;i<2;i++)await new Promise(done=>requestAnimationFrame(done));
  const el=tid(id),r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
  return {x,y,inHeader:!!el.closest(".assistant-pane-header"),hit:el.contains(document.elementFromPoint(x,y)),
    fits:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight};
};
`;

test("default H5 uses one reachable phone ear and modal, retains unsent text, never leaks into the alternate shell", async t=>{
  await runRendererProbe(t,{entry,entries:["src/mobile/MobileAppShell.tsx"]},async page=>{
    const click=async(id:string)=>{
      await page.waitFor(`!!document.querySelector('[data-testid="${id}"]')`);
      const state=await page.evalJson(`inspect("${id}")`);
      assert.ok(state.hit&&state.fits,JSON.stringify({id,...state}));
      if(id==="assistant-phone-ear") assert.ok(state.inHeader);
      for(const type of ["mousePressed","mouseReleased"]) await page.send("Input.dispatchMouseEvent",{
        type,x:state.x,y:state.y,button:"left",clickCount:1,
      });
    };
    const ear={ears:1,phones:0,docks:0}, modal={ears:0,phones:1,docks:0};
    let previous="";
    for(const [w,h,kb] of [[320,680,380],[390,844,480]]) for(const theme of ["light","dark"]) {
      await page.setViewport(w,h);
      assert.deepEqual(await page.evalJson(`run("${theme}")`),ear);
      await page.evalJson("seed()");
      await click("assistant-phone-ear");
      await click("assistant-phone-row-review");
      assert.deepEqual(await page.evalJson("counts()"),modal);
      await click("assistant-phone-reply-input");
      await page.setViewport(w,kb);
      const draft=theme+" "+w;
      const input='document.querySelector("[data-testid=assistant-phone-reply-input]")';
      assert.equal(await page.evalJson(input+".value"),previous);
      await page.evalJson(input+".select()");
      await page.send("Input.insertText",{text:draft});
      previous=draft;
      await page.waitFor(input+".value==="+JSON.stringify(draft));
      await click("assistant-phone-collapse-btn");
      await page.setViewport(w,h);
      await click("assistant-phone-ear");
      await page.waitFor(input+"?.value==="+JSON.stringify(draft));
      await click("assistant-phone-back-btn");
      await click("assistant-phone-collapse-btn");
      assert.deepEqual(await page.evalJson(`run("${theme}",true)`),{ears:0,phones:0,docks:0});
    }
  });
});
