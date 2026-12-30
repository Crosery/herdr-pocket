import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSISTANT_PHONE_LEFT_OFFSET, ASSISTANT_PHONE_MODAL_BREAKPOINT } from "../src/lib/assistantPhoneTypes.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import {createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {Provider} from "@radix-ui/react-tooltip";
import {ToastProvider} from "/src/components/PocketUI.tsx";
import {AssistantCompactPhone} from "/src/components/AssistantCompactPhone.tsx";
import {AssistantPhoneSurface} from "/src/components/AssistantPhoneSurface.tsx";
import {assistantPhoneStore,computeAssistantPhoneLayout} from "/src/lib/assistantPhoneState.ts";
import {BUILTIN_PHONE_SKINS,setGlobalDefaultPhoneSkin} from "/src/lib/phoneSkinStore.ts";
import {DEMO_URL} from "/src/lib/mock.ts";
import {settingsStore} from "/src/lib/store.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-hud.css";
import "/src/styles/assistant-compact-header.css";

settingsStore.set({server:DEMO_URL,deviceId:"viewer"});
const root=createRoot(document.getElementById("test"));
function Desktop() {
  const open=assistantPhoneStore.use(s=>s.open);
  return h("div",{className:"v3-asst-body",style:{width:"100%"}},
    h(AssistantPhoneSurface,{layout:computeAssistantPhoneLayout(innerWidth,0,open)}));
}
window.run=(compact,theme,custom)=>{
  document.documentElement.dataset.theme=theme;
  if(custom)setGlobalDefaultPhoneSkin(BUILTIN_PHONE_SKINS[0].id);
  const host=compact
    ? h("div",{className:"mp-shell"},h("div",{className:"mp-body"},h(AssistantCompactPhone)))
    : h(Desktop);
  flushSync(()=>root.render(h(Provider,null,h(ToastProvider,null,host))));
};
`;

test("blocking phone is horizontally centered in desktop and compact layouts; dock retains its leading gutter", async t => {
  await runRendererProbe(t, {entry, entries:["src/components/AssistantCompactPhone.tsx"]}, async page => {
    const click = async (id: string) => {
      const point = await page.evalJson(`(async()=>{
        const button=document.querySelector('[data-testid="${id}"]');
        await document.fonts.ready;
        for(let el=button;el;el=el.parentElement) {
          await Promise.allSettled(el.getAnimations().filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished));
        }
        const r=button.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
        return {x,y,hit:button.contains(document.elementFromPoint(x,y)),
          inside:r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight};
      })()`);
      assert.ok(point.hit && point.inside, id);
      for(const type of ["mousePressed","mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent",{type,x:point.x,y:point.y,button:"left",clickCount:1});
      }
    };
    for (const custom of [false,true]) {
      for (const [width,compact] of [[780,false],[390,true],[ASSISTANT_PHONE_MODAL_BREAKPOINT-1,false],[1440,false]] as const) {
        const theme=custom?"dark":"light";
        await page.setViewport(width, 844);
        await page.evalJson(`run(${compact},"${theme}",${custom})`);
        await page.waitFor('document.querySelector("[data-testid=assistant-phone-ear]")');
        await click("assistant-phone-ear");
        await page.waitFor('document.querySelector(".ap-shell")');
        const pos = await page.evalJson(`(async()=>{
          const phone=document.querySelector(".ap-shell");
          await Promise.allSettled(phone.getAnimations().map(a=>a.finished));
          const b=phone.getBoundingClientRect();
          return {left:b.left,right:innerWidth-b.right,top:b.top,bottom:innerHeight-b.bottom,
            modal:!!phone.closest(".ap-modal-sheet"),standard:phone.hasAttribute("data-standard")};
        })()`);
        const context=JSON.stringify({width,compact,theme,...pos});
        assert.equal(pos.standard,!custom,context);
        assert.equal(pos.modal,compact||width<ASSISTANT_PHONE_MODAL_BREAKPOINT,context);
        assert.ok(Math.min(pos.left,pos.right,pos.top,pos.bottom)>=0,context);
        if(pos.modal)assert.ok(Math.abs(pos.left-pos.right)<1,context);
        else assert.equal(pos.left,ASSISTANT_PHONE_LEFT_OFFSET,context);
        await click("assistant-phone-collapse-btn");
        await page.waitFor('!document.querySelector(".ap-shell,.ap-return-surface,.ap-modal-overlay")');
        assert.equal(await page.evalJson('document.activeElement.dataset.testid'),"assistant-phone-ear",context);
      }
    }
  });
});
