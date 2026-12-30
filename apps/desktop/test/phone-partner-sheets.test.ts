import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import {createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {ToastProvider} from "/src/components/PocketUI.tsx";
import {AssistantPhoneSurface} from "/src/components/AssistantPhoneSurface.tsx";
import {TeaHouseModals} from "/src/components/TeaHouseSurface.tsx";
import {assistantStore} from "/src/lib/assistant.ts";
import {computeAssistantPhoneLayout} from "/src/lib/assistantPhoneState.ts";
import {settingsStore} from "/src/lib/store.ts";
import {openPhone} from "/src/lib/phoneNavigation.ts";
import {ensureTeaHouseStarted,setTeaE2eeModalOpen} from "/src/lib/teaHouse.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/tea-house.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-pages.css";
settingsStore.set({server:"demo://local"});
assistantStore.set(s=>({...s,settings:{...s.settings,teaHouseEnabled:true}}));
const root=createRoot(document.getElementById("test"));
document.documentElement.dataset.calm="";
window.desktopSync=()=>setTeaE2eeModalOpen(true);
window.run=async theme=>{
  document.documentElement.dataset.theme=theme;
  await ensureTeaHouseStarted();
  flushSync(()=>{
    openPhone("partners");
    root.render(h(ToastProvider,null,h(AssistantPhoneSurface,{
      layout:computeAssistantPhoneLayout(innerWidth,0,true)
    }),h(TeaHouseModals)));
  });
};
window.geometry=async selector=>{
  await document.fonts.ready;
  await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  const el=document.querySelector(selector);
  el.scrollIntoView({block:"nearest"});
  const box=el.getBoundingClientRect(), x=box.left+box.width/2,y=box.top+box.height/2;
  const frame=document.querySelector(".ap-screen").getBoundingClientRect();
  const fits=r=>r.width>0 && r.height>0 && r.left>=frame.left && r.top>=frame.top &&
    r.right<=frame.right && r.bottom<=frame.bottom && r.right<=innerWidth && r.bottom<=innerHeight;
  const sheet=el.closest("[data-contained]");
  return {x,y,hit:el.contains(document.elementFromPoint(x,y)),inFrame:fits(box),
    local:!!sheet && fits(sheet.getBoundingClientRect()) && sheet.parentElement.matches(".ap-screen"),
    overflow:sheet ? sheet.querySelector(".pk-contained-body").scrollWidth - sheet.querySelector(".pk-contained-body").clientWidth : 0};
};
`;

test("partner sync, invite, and confirmation stay in the dock or phone modal; independent callers keep the desktop portal", async t => {
  await runRendererProbe(t, { entry, entries: ["src/components/AssistantPhoneSurface.tsx"] }, async page => {
    const id = (name: string) => '[data-testid="' + name + '"]';
    const visible = async (selector:string) =>
      page.waitFor("document.querySelector("+JSON.stringify(selector)+")?.getBoundingClientRect().width>0");
    const click = async (selector:string, local=false) => {
      await visible(selector);
      const g = await page.evalJson("geometry("+JSON.stringify(selector)+")");
      assert.deepEqual([g.hit,g.inFrame,g.local,g.overflow],[true,true,local,0],selector+" "+JSON.stringify(g));
      for (const type of ["mouseMoved","mousePressed","mouseReleased"])
        await page.send("Input.dispatchMouseEvent",{type,x:g.x,y:g.y,button:"left",clickCount:1});
    };
    const close = '[data-contained] .pk-dialog-head [aria-label="关闭"]';
    const returned = async () => {
      await page.waitFor('!document.querySelector("[data-contained]") && !!document.querySelector(".ap-screen:not([data-sheet-active])")');
    };
    for (const [width,height,theme] of [[1440,900,"light"],[390,844,"dark"]] as const) {
      await page.setViewport(width,height);
      await page.evalJson("run("+JSON.stringify(theme)+")");
      await click('[aria-label="设备与同步"]');
      await visible(id("tea-e2ee-modal"));
      await click(close,true);
      await returned();
      await click(id("phone-add-partner"));
      await click(id("phone-new-invite"));
      await visible(id("tea-invite-modal"));
      await click(id("tea-demo-incoming-invite-btn"),true);
      await visible(id("tea-confirm-invite-modal"));
      await click(id("tea-dismiss-invite-btn"),true);
      await returned();
      await click(id("phone-partner-back"));
      if (theme==="light") {
        await page.evalJson("desktopSync()");
        await visible(id("tea-e2ee-modal"));
        assert.equal(await page.evalJson('!!document.querySelector(".ap-screen [data-testid=tea-e2ee-modal]")'), false);
        for (const type of ["keyDown","keyUp"]) await page.send("Input.dispatchKeyEvent",{type,key:"Escape",code:"Escape"});
        await page.waitFor('!document.querySelector("[data-testid=tea-e2ee-modal]")');
      }
    }
  });
});
