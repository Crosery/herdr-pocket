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
import "/src/styles/phone-os.css";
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
  return true;
};
window.measure=async()=>{
  await document.fonts.ready;
  await Promise.allSettled(document.getAnimations().filter(a=>a.effect?.getTiming().iterations===1).map(a=>a.finished));
  const {left,top,right,bottom}=tid("assistant-phone-shell").getBoundingClientRect();
  return [left,top,innerWidth-right,innerHeight-bottom];
};
window.launcher=()=>{
  const ear=tid("assistant-phone-ear");
  const r=ear.getBoundingClientRect();
  const center={x:r.left+r.width/2,y:r.top+r.height/2};
  const hit=el=>{
    const box=el.getBoundingClientRect();
    return box.left>=0 && box.right<=innerWidth && box.top>=0 && box.bottom<=innerHeight &&
      el.contains(document.elementFromPoint(box.left+box.width/2,box.top+box.height/2));
  };
  const controls=[...document.querySelectorAll(".assistant-pane-actions button")];
  const name=document.querySelector(".assistant-pane-title");
  return {center,actionCount:controls.length,hit:[...controls,ear].every(hit),icon:!!ear.querySelector("svg,img"),
    text:ear.innerText, nameFits:name.scrollWidth<=name.clientWidth, duplicate:!!document.querySelector(".composer-actions button .lucide-phone")};
};
`;

test("default H5 centers the assistant phone inside safe bounds, with a persistent labeled launcher and one call entry", async t=>{
  await runRendererProbe(t,{entry,entries:["src/mobile/MobileAppShell.tsx"]},async page=>{
    for (const [w,h] of [[320,680],[390,844]]) for (const theme of ["light","dark"]) {
      await page.setViewport(w,h);
      await page.evalJson(`run("${theme}")`);
      const before=await page.evalJson("launcher()");
      for (const type of ["mousePressed","mouseReleased"]) await page.send("Input.dispatchMouseEvent",{
        type,...before.center,button:"left",clickCount:1,
      });
      await page.waitFor('!!document.querySelector("[data-testid=assistant-phone-shell]")');
      const [left,top,right,bottom]=await page.evalJson("measure()");
      assert.ok(Math.abs(left-right)<=1 && Math.abs(top-bottom)<=1,JSON.stringify({w,h,left,right,top,bottom}));
      assert.ok(Math.min(left,top,right,bottom)>0);
      assert.ok(before.hit && before.icon && before.nameFits && before.text.includes("手机"),JSON.stringify(before));
      assert.equal(before.actionCount,5);
      assert.equal(before.duplicate,false);
      // Exercise unequal insets on each side using the measured outer gutter itself.
      const safe=[left,top,right/2,bottom/2];
      const inset=await page.evalJson(`(async()=>{
        const style=document.documentElement.style;
        ["left","top","right","bottom"].forEach((edge,i)=>style.setProperty("--safe-"+edge,${JSON.stringify(safe)}[i]+"px"));
        const box=await measure();
        ["left","top","right","bottom"].forEach(edge=>style.removeProperty("--safe-"+edge));
        return box;
      })()`);
      const [l,tInset,r,b]=inset.map((n:number,i:number)=>n-safe[i]!);
      assert.ok(Math.abs(l-r)<=1 && Math.abs(tInset-b)<=1,JSON.stringify({safe,inset}));
      for (const type of ["keyDown","keyUp"]) await page.send("Input.dispatchKeyEvent",{type,key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      await page.waitFor('document.activeElement?.dataset.testid==="assistant-phone-ear"');
      assert.deepEqual(await page.evalJson("launcher()"),before);
      await page.evalJson(`run("${theme}",true)`);
      assert.equal(await page.evalJson('document.body.hasAttribute("data-compact-phone")'),false);
    }
  });
});
