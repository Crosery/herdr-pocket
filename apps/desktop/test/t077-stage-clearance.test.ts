import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import { checkStage } from "./_phoneSourceRuntime.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/assistant-phone.css";
import { PureAssistantStage } from "/src/components/PureAssistantStage.tsx";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { QuotaAlertDock } from "/src/components/QuotaAlertDock.tsx";
import { createIndependentBot } from "/src/components/collabBotClient.ts";
import { openBotDirectSideSurface } from "/src/lib/botLifecycle.ts";
import { settingsStore } from "/src/lib/store.ts";
import { shellStore } from "/src/shell/shellStore.ts";
import { setHostQuotasSnapshot } from "/src/lib/hostQuotasStore.ts";
import { assistantConfigStore } from "/src/lib/assistant.ts";
import { DEMO_URL, mockApi } from "/src/lib/mock.ts";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-hud.css";
import "/src/styles/radio-phone.css";
import "/src/styles/assistant-compact-header.css";
const root=createRoot(document.getElementById("test"));
const q=s=>document.querySelector(s);
window.run=()=>{
  settingsStore.set({server:DEMO_URL,deviceId:"viewer"});
  shellStore.set({workbenchMode:"assistant"});
  assistantConfigStore.set({loaded:true,config:mockApi.configView()});
  document.documentElement.dataset.calm="";
  // An exhausted window stays until acknowledgement; no auto-dismiss race.
  setHostQuotasSnapshot("demo",{
    updatedAt:Date.now(),sources:["demo"],
    quotas:[{provider:"demo",source:"demo",label:"本周",usedPct:100}]
  },"演示设备");
  flushSync(()=>root.render(h(Provider,null,h(ToastProvider,null,
    // Match the collapsed desktop rail footprint at handheld widths.
    h("div",{className:"v3 collapsed",style:{"--v3-sidebar-effective":"48px"}},
      h("div",{className:"v3-work",style:{marginLeft:"var(--v3-sidebar-effective)"}},
        h("div",{className:"v3-stage-surface is-assistant-enter"},h(PureAssistantStage))),
      h(QuotaAlertDock,{variant:"desktop"}))))));
};
window.switchMode=workbenchMode=>shellStore.set({workbenchMode});
window.direct=async()=>{
  const bot=await createIndependentBot("展览导赏","作品讲解","");
  openBotDirectSideSurface(bot.projectId);
};
window.measure=async()=>{
  await document.fonts.ready;
  const frame=()=>new Promise(done=>requestAnimationFrame(done));
  await frame();await frame();
  const pane=q(".assistant-pane-root:not([inert])");
  const y=s=>pane.querySelector(s).getBoundingClientRect().top;
  const alert=q(".pk-quota-alert-card")?.getBoundingClientRect();
  const controls=[...document.querySelectorAll(".pk-quota-alert-card button")];
  const ear=q('[data-testid="assistant-phone-ear"]')?.getBoundingClientRect();
  const center=s=>{
    const box=s?pane.querySelector(s)?.getBoundingClientRect():pane.getBoundingClientRect();
    return box && (box.left+box.right)/2;
  };
  return {
    chat:pane.dataset.conversation, top:y(".asst-stage-lower"), feed:y(".asst-chat-scroll"),
    first:pane.querySelector(".asst-prose-body")?.getBoundingClientRect().top,
    start:alert?.top,end:alert?.bottom, bar:q(".v3-asst-topbar").getBoundingClientRect().bottom,
    slot:q(".v3").dataset.stageBanner,
    center:center(), hero:center(".cb-hero-avatar-btn"), compose:center(".composer-card"),
    railWidth:q(".asst-party-rail")?.getBoundingClientRect().width,
    clearEar:!!alert && !!ear && (alert.left>=ear.right || alert.top>=ear.bottom || alert.bottom<=ear.top),
    hits:controls.map(button=>{
      const r=button.getBoundingClientRect();
      return r.left>=0&&r.top>=0&&r.bottom<=innerHeight&&r.right<=innerWidth&&
        button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }),
  };
};
`;

test("quota dock follows the visible room, keeps the masked slot and releases it after acknowledgement",async t=>{
  await runRendererProbe(t,{entry,entries:["src/components/PureAssistantStage.tsx"]},async page=>{
    const click=async (selector:string)=>{
      const point=await page.evalJson(`(()=>{
        const el=document.querySelector(${JSON.stringify(selector)});
        const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
        return {x,y,hit:el.contains(document.elementFromPoint(x,y))};
      })()`);
      assert.ok(point.hit,selector);
      for (const type of ["mousePressed","mouseReleased"])
        await page.send("Input.dispatchMouseEvent",{type,x:point.x,y:point.y,button:"left",clickCount:1});
    };
    await page.setViewport(390,844);
    await page.evalJson("run()");
    await page.waitFor('document.querySelector(".v3").dataset.stageBanner==="chat"');
    const main=await page.evalJson("measure()");
    await page.evalJson("direct()");
    await page.waitFor('!!document.querySelector("[data-conversation=direct] .cb-hero-title")');
    const direct=[];
    for (const [width,height] of [[320,680],[390,844]]) {
      await page.setViewport(width,height);
      for (const theme of ["light","dark"]) {
        direct.push(await page.evalJson(`document.documentElement.dataset.theme="${theme}";measure()`));
      }
    }
    await click('[aria-label="返回主助理"]');
    await page.waitFor('!document.querySelector("[data-conversation=direct]")');
    const returned=await page.evalJson("measure()");
    await page.setViewport(780,720);
    await page.waitFor('!!document.querySelector(".asst-prose-body")');
    const before=await page.evalJson("measure()");
    await page.evalJson(`(()=>{
      const chat = document.querySelector(".asst-chat-scroll");
      const first = chat.querySelector(".asst-prose-body");
      const frames = window.samples=[];
      const sample=()=>{
        frames.push([chat.getBoundingClientRect().top,first.getBoundingClientRect().top]);
        window.nextSample=requestAnimationFrame(sample);
      };
      sample();
    })()`);
    await click('[data-testid="assistant-phone-ear"]');
    await page.waitFor('!!document.querySelector(".ap-shell")&&!document.querySelector(".pk-quota-alert-card")');
    const masked=await page.evalJson("measure()");
    await click('[data-testid="assistant-phone-collapse-btn"]');
    await page.waitFor('!!document.querySelector(".pk-quota-alert-card")');
    const closed=await page.evalJson("measure()");
    const positions=await page.evalJson("cancelAnimationFrame(window.nextSample); samples");
    await page.evalJson('switchMode("work")');
    await page.waitFor('!!document.querySelector(".pk-quota-alert-dock.is-work")');
    const exited=await page.evalJson("measure()");
    await page.evalJson('switchMode("assistant")');
    await page.waitFor('document.querySelector(".v3").dataset.stageBanner==="chat"');
    await click('[data-testid="quota-alert-close-btn"]');
    await page.waitFor('!document.querySelector(".pk-quota-alert-card")');
    const dismissed=await page.evalJson("measure()");
    assert.equal(main.chat,"main");
    assert.equal(returned.chat,"main");
    assert.ok(direct.every(state=>state.chat==="direct"));
    for (const state of direct) {
      assert.equal(state.railWidth,44,"single phone rail");
      assert.equal(state.hero,state.center,"direct room introduction");
      assert.equal(state.compose,state.center,"direct composer");
    }
    for (const state of [main,...direct,returned,before,closed]){
      assert.ok(state.start>=state.bar && state.end<=state.top,JSON.stringify(state));
      assert.deepEqual(state.hits,[true,true]);
      assert.ok(state.clearEar,JSON.stringify(state));
    }
    assert.deepEqual(masked.hits,[]);
    assert.ok(Number.isFinite(before.first));
    for (const state of [masked,closed]) {
      assert.equal(state.feed,before.feed);
      assert.equal(state.first,before.first);
    }
    assert.ok(positions.length>0);
    for (const position of positions) assert.deepEqual(position,[before.feed,before.first]);
    assert.equal(exited.slot,undefined);
    assert.equal(dismissed.slot,undefined);
    assert.ok(dismissed.feed<closed.feed);
  });
});

test("a docked phone never covers text or the composer, even when the stage uses its natural centered margin",async t=>{
  await checkStage(t,async ({page,click,wait})=>{
    await page.waitFor('!!document.querySelector(".asst-prose-body")');
    if (await page.evalJson('!!document.querySelector("#assistant-profile")')) {
      await click("dot-card-close-btn");
      await page.waitFor('!document.querySelector("#assistant-profile")');
    }
    await click("assistant-phone-ear");
    await wait("assistant-phone-shell");
    for (const width of [1284,1440,1680,1920]) {
      await page.setViewport(width,900);
      // ResizeObserver publishes the lane reservation separately from the
      // viewport resize. Wait for that contract, not a guessed frame count.
      const layout=await page.evalJson(`(async()=>{
        const {computeAssistantPhoneLayout}=await import("/src/lib/assistantPhoneTypes.ts");
        return computeAssistantPhoneLayout(innerWidth,0,true);
      })()`);
      await page.waitFor(`(()=>{
        const stage=document.querySelector(".v3-asst-body");
        const pad=parseFloat(stage.style.getPropertyValue("--asst-pad-left"))||0;
        return stage.clientWidth===innerWidth && pad===${layout.padLeft} &&
          document.querySelector(".ap-shell").offsetWidth===${layout.phoneWidth};
      })()`);
      const space=await page.evalJson(`(async()=>{
        const frame=()=>new Promise(done=>requestAnimationFrame(done));
        await frame();await frame();
        await Promise.allSettled(document.getAnimations().filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished));
        const rect=s=>document.querySelector(s).getBoundingClientRect();
        const stage=rect(".v3-asst-body"), phone=rect(".ap-shell"), column=rect(".asst-chat-column");
        return {phone:phone.right, text:rect(".asst-prose-body").left, composer:rect(".composer-card").left,
          center:(stage.left+stage.right)/2, chat:(column.left+column.right)/2};
      })()`);
      assert.ok(space.phone>0 && space.text>space.phone && space.composer>space.phone,JSON.stringify(space));
      assert.equal(space.chat,space.center+layout.padLeft/2);
    }
  });
});
