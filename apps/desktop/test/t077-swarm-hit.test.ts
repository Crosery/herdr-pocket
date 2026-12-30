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
import {liveStore,settingsStore} from "/src/lib/store";
import {mockApi, DEMO_URL} from "/src/lib/mock";
import "/src/styles/chat-tools.css";
import "/src/styles/subagent-composer.css";
import "/src/styles/ui-flagship-polish.css";

const q=selector=>document.querySelector(selector);
const noop=()=>{};
window.run=()=>{
  document.documentElement.dataset.calm="";
  document.documentElement.dataset.theme="dark";
  q("#test").style.height="100vh";
  settingsStore.set({server:DEMO_URL,deviceId:"viewer"});
  mockApi.connect();
  const agents=Object.values(liveStore.get().agents).flat();
  const tabs=agents.filter(a=>!a.subagents || a.listeningPorts?.length).map(a=>({id:a.key,kind:"agent",agentKey:a.key}));
  shellStore.set({workbenchMode:"assistant",tabs,active:tabs[0]?.id});
  const root=createRoot(q("#test"));
  flushSync(()=>root.render(h(Provider,null,h(ToastProvider,null,
    h("div",{className:"v3 is-assistant-mode"},h(ShellSidebar,{
      collapsed:false,canToggle:true,onToggle:noop,onConnectRelay:noop,onPairPhone:noop,
      onNewAgent:noop,onNewSpace:noop,onNewTerminal:noop
    }))))));
};
window.measure=async()=>{
  await document.fonts.ready;
  await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  const chip=q('[data-testid="sidebar-swarm-toggle"]');
  const body=chip.closest(".v3-block-body");
  const area=body.getBoundingClientRect();
  const footer=q(".v3-footer").getBoundingClientRect();
  const at=top=>{
    body.scrollTop=top;
    const r=chip.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    const hit=document.elementFromPoint(x,y);
    return {x,y,hit:chip.contains(hit),target:hit?.className,inside:r.top>=area.top&&r.bottom<=area.bottom};
  };
  const initial=at(0), misses=[];
  const max=body.scrollHeight-body.clientHeight;
  for(let i=0;i<=max;i++){
    const state=at(i);
    if(state.y>=area.top&&state.y<area.bottom&&!state.hit)misses.push(state);
  }
  at(0);
  return {initial,rows:[...body.querySelectorAll(".v3-row")].map(x=>[x.innerText,x.offsetHeight,[...x.querySelectorAll(".v3-agent-body>*")].map(c=>[c.className,c.offsetHeight])]),misses,max,clip:area.bottom,footer:footer.top};
};
`;

test("short desktop sidebar leaves the swarm toggle clickable above settings, including after scrolling",async t=>{
  await runRendererProbe(t,{entry,entries:["src/shell/ShellSidebar.tsx"]},async page=>{
    await page.setViewport(1280,720);
    await page.evalJson("run()");
    await page.waitFor('!!document.querySelector("[data-testid=sidebar-swarm-toggle]")');
    const state=await page.evalJson("measure()");t.diagnostic(JSON.stringify(state));
    assert.ok(state.initial.hit&&state.initial.inside,JSON.stringify(state));
    assert.ok(state.max>0 && state.clip<=state.footer);
    assert.deepEqual(state.misses,[]);
    for(const expanded of [true,false]){
      for(const type of ["mousePressed","mouseReleased"])await page.send("Input.dispatchMouseEvent",{
        type,x:state.initial.x,y:state.initial.y,button:"left",clickCount:1,
      });
      await page.waitFor(`document.querySelector("[data-testid=sidebar-swarm-toggle]").getAttribute("aria-expanded")==="${expanded}"`);
    }
  });
});
