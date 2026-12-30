import assert from "node:assert/strict";
import {test} from "node:test";
import {runRendererProbe} from "./_v0347Renderer.mjs";

const entry = String.raw`
import {createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {Provider} from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import {ToastProvider} from "/src/components/PocketUI";
import {ShellSidebar} from "/src/shell/ShellSidebar";
import {shellStore} from "/src/shell/shellStore";
import {settingsStore} from "/src/lib/store";
import {mockApi, DEMO_URL} from "/src/lib/mock";
import "/src/styles/ui-flagship-polish.css";

const q=selector=>document.querySelector(selector);
const noop=()=>{};
window.run=()=>{
  document.documentElement.dataset.calm="";
  settingsStore.set({server:DEMO_URL,deviceId:"viewer"});
  mockApi.connect();
  shellStore.set({workbenchMode:"assistant"});
  const root=createRoot(q("#test"));
  flushSync(()=>root.render(h(Provider,null,h(ToastProvider,null,
    h("div",{className:"v3 is-assistant-mode"},h(ShellSidebar,{
      collapsed:false,canToggle:true,onToggle:noop,onConnectRelay:noop,onPairPhone:noop,
      onNewAgent:noop,onNewSpace:noop,onNewTerminal:noop
    }))))));
};
window.read=async(theme)=>{
  document.documentElement.dataset.theme=theme;
  await document.fonts.ready;
  await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  const sash=q(".v3-lists-sash");
  const bar=sash.getBoundingClientRect();
  const spaces=q(".v3-block-spaces");
  const box=spaces.getBoundingClientRect();
  const body=spaces.querySelector(".v3-block-body");
  const clip=body.getBoundingClientRect();
  const rows=[...body.querySelectorAll(".v3-row.v3-space,.v3-space-pages-pill")];
  const misses=[];
  let tested=0;
  const maxScroll=body.scrollHeight-body.clientHeight;
  // Exercise the partially clipped last row too. Every integer scroll offset
  // in the demo must preserve a center that is still inside the scrollport.
  for(let offset=0;offset<=maxScroll;offset++){
    body.scrollTop=offset;
    for(const el of rows){
      const r=el.getBoundingClientRect();
      const x=r.x+r.width/2,y=r.y+r.height/2;
      if(!r.width||!r.height||y<clip.top||y>=clip.bottom)continue;
      tested++;
      const hit=document.elementFromPoint(x,y);
      if(!el.contains(hit)) misses.push([offset,el.className,y,hit?.className]);
    }
  }
  body.scrollTop=0;
  const x=bar.x+bar.width/2, y=bar.y+bar.height/2;
  return {tested,misses,maxScroll,x,y,grab:bar.height,spaceHeight:box.height,
    free:clip.bottom<=bar.top && bar.bottom<=sash.nextElementSibling.getBoundingClientRect().top,
    handle:document.elementFromPoint(x,y)===sash,manual:spaces.classList.contains("has-ratio"),
    rowHeight:rows.at(-1).closest(".v3-row").getBoundingClientRect().height};
};
`;

test("space divider keeps its seven-pixel drag target outside visible row centers and double-click restores auto sizing", async t=>{
  await runRendererProbe(t,{entry,entries:["src/shell/ShellSidebar.tsx"]},async page=>{
    await page.setViewport(1280,720);
    await page.evalJson("run()");
    for (const [width,height,theme] of [[1280,720,"dark"],[1440,900,"light"]] as const) {
      await page.setViewport(width,height);
      await page.waitFor(`innerWidth===${width} && innerHeight===${height} && Math.round(document.querySelector(".v3")?.getBoundingClientRect().height ?? 0)===${height}`);
      const read=()=>page.evalJson(`read("${theme}")`);
      const initial=await read();
      assert.ok(initial.tested>0);
      if (height===720) assert.ok(initial.maxScroll>0);
      assert.deepEqual(initial.misses,[]);
      assert.equal(initial.grab,7);
      assert.ok(initial.handle && initial.free && !initial.manual);
      const mouse=(type:string,y:number,clickCount=1)=>page.send("Input.dispatchMouseEvent",{
        type,x:initial.x,y,button:"left",buttons:type==="mouseReleased"?0:1,clickCount,
      });
      await mouse("mousePressed",initial.y);
      await mouse("mouseMoved",initial.y-initial.rowHeight);
      await mouse("mouseReleased",initial.y-initial.rowHeight);
      const dragged=await read();
      assert.ok(dragged.handle && dragged.free && dragged.manual);
      assert.ok(dragged.spaceHeight<initial.spaceHeight);
      assert.deepEqual(dragged.misses,[]);
      for(const click of [1,2]){
        await mouse("mousePressed",dragged.y,click);
        await mouse("mouseReleased",dragged.y,click);
      }
      const restored=await read();
      assert.equal(restored.manual,false);
      assert.equal(restored.spaceHeight,initial.spaceHeight);
      assert.deepEqual(restored.misses,[]);
    }
  });
});
