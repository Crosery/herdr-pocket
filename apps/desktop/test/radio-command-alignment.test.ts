import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import {createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {AssistantDotCompanionCard} from "/src/components/AssistantInlineWorkspace.tsx";
import {ToastProvider} from "/src/components/PocketUI.tsx";
import {assistantStore} from "/src/lib/assistant.ts";
import {ASSISTANT_AVATAR_OPTIONS} from "/src/lib/assistantAvatarStore.ts";
import {assistantSourcesStore} from "/src/lib/assistantSourcesStore.ts";
import {assistantPhoneStore, SOCIAL_PHONE_CHANNELS} from "/src/lib/assistantPhoneState.ts";
import {phoneNavigationStore} from "/src/lib/phoneNavigation.ts";
import {teaHouseStore} from "/src/lib/teaHouse.ts";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/bot-collaboration.css";
import "/src/styles/tea-house.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-command.css";
const host=document.getElementById("test");
host.className="is-centered-dot";
const root=createRoot(host);
window.other=[];
const noop=target=>window.other.push(target);
assistantStore.set({settings:{...assistantStore.get().settings,teaHouseEnabled:true}});
assistantSourcesStore.set({pocketInternalEnabled:true,sources:[{id:"feed",name:"本周要闻",enabled:true}]});
assistantPhoneStore.set({serverBacked:true, activeAssistantId:"main",accounts:SOCIAL_PHONE_CHANNELS.slice(0,4)
  .map(({id})=>({id,channel:id,assistantId:"main",enabled:true,liveState:"connected"}))});
teaHouseStore.set({ready:true,vaultLocked:false,identity:{identityId:"self"},
  peers:ASSISTANT_AVATAR_OPTIONS.slice(1,4).map(p=>({peerIdentityId:p.id,displayName:p.label,avatarId:p.id}))});
flushSync(()=>root.render(h("div",{className:"v3-asst-body is-exclusive",style:{width:"100%",height:"100%"}},
  h(ToastProvider,null,h(AssistantDotCompanionCard,{
    onSelectSpace:noop,onOpenBrowserHub:noop,onCall:noop,onClose:noop,
  })))));
const card=document.getElementById("assistant-profile");
const buttons=[".bot-team-empty-btn",".rc-ticket",".rc-feed",".rc-accounts",".rc-browser",".rc-partners",
  ".rc-plugins",".rc-edit",".rc-notify",".v3-dot-device-summary"];
const box=el=>el.getBoundingClientRect();
window.selected=()=>{
  const {route,sourceFocus}=phoneNavigationStore.get();
  return [assistantPhoneStore.get().open,route,sourceFocus,window.other];
};
window.run=async(theme,scale)=>{
  document.documentElement.dataset.theme=theme;
  document.documentElement.style.setProperty("--ts",scale);
  const toolsDetails = card.querySelector("details.rc-tools");
  if (toolsDetails && !toolsDetails.open) {
    card.querySelector('[data-testid="dot-utility-toggle"]')?.click();
  }
  await document.fonts.ready;
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  await Promise.allSettled(card.getAnimations({subtree:true})
    .filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished));
  const {x,y,width,height}=box(card);
  const rows=buttons.map(key=>{
    const btn=card.querySelector(key);
    const label=btn.querySelector(".v3-dot-utility-label,.rc-partners-caption strong,.v3-dot-device-summary-left span,:scope > span:not(.rc-negative):not(.rc-partners-caption):not(.rc-keyline):not(.v3-dot-device-summary-left)");
    const icon=btn.querySelector("svg");
    const pos=icon&&box(icon), title=box(label), area=box(btn);
    const count=btn.querySelector(".mono");
    return {key,icon:icon?.getAttribute("class"),w:pos?.width,h:pos?.height,stroke:icon?.getAttribute("stroke-width"),
      x:pos?.x,left:title.x,center:pos&&pos.y+pos.height/2,baseline:title.y+title.height/2,
      font:getComputedStyle(label).fontSize,
      count:count?.innerText,overflow:btn.scrollWidth>btn.clientWidth,top:area.y,
      target:{x:area.x+area.width/2,y:area.y+area.height/2},
      hit:btn.contains(document.elementFromPoint(area.x+area.width/2,area.y+area.height/2))};
  });
  return {rows,clip:{x,y,width,height,scale:1},overflow:card.scrollWidth>card.clientWidth};
};
`;

test("profile keys share one grid; both source buttons and partners only launch the phone", async t => {
  await runRendererProbe(t,{entry,entries:["src/components/AssistantInlineWorkspace.tsx"]},async page=>{
    await page.waitFor('document.querySelector("#assistant-profile")?.dataset.motion==="open"');
    // Exercise the natural desktop width and the constrained rail below its compact breakpoint.
    for (const width of [1440,268]) for (const theme of ["light","dark"]) {
      await page.setViewport(width,900);
      const result=await page.evalJson(`run("${theme}",1)`);
      const {rows,clip}=result;
      const dir=process.env.PROFILE_SCREENSHOT_DIR;
      if (dir) {
        const shot=await page.send("Page.captureScreenshot",{format:"png",clip});
        writeFileSync(join(dir,`profile-${width}-${theme}.png`),Buffer.from(shot.data,"base64"));
      }
      const [add,memory,feed,accounts,browser,partners,plugins,edit,notify,devices]=rows;
      assert.match(accounts.icon??"",/lucide-plug|lucide-link-2/);
      assert.match(feed.icon??"",/lucide-radio/);
      assert.equal(feed.count,"2");
      assert.equal(accounts.count,"4");
      assert.equal(result.overflow,false);
      for (const row of rows) {
        assert.deepEqual([row.w,row.h,row.stroke],[15,15,"1.75"],JSON.stringify(row));
        assert.equal(row.hit && !row.overflow,true,JSON.stringify(row));
        assert.ok(Math.abs(row.center-row.baseline)<1,JSON.stringify(row));
        assert.equal(row.font,memory.font,row.key);
      }
      for(const row of [add,feed,browser,partners,plugins,edit,devices]) {
        assert.equal(row.x,memory.x,row.key);
        assert.equal(row.left,memory.left,row.key);
      }
      assert.equal(accounts.x,notify.x);
      assert.equal(feed.baseline,accounts.baseline);
      assert.ok(Math.abs(edit.baseline-notify.baseline)<1,JSON.stringify([edit,notify]));
      assert.ok(browser.top < partners.top && partners.top < plugins.top);
      for (const [row,route,focus] of [[feed,"sources","subscriptions"],[accounts,"sources","accounts"],[partners,"partners",null]] as const) {
        for (const type of ["mouseMoved","mousePressed","mouseReleased"])
          await page.send("Input.dispatchMouseEvent",{type,...row.target,button:"left",clickCount:1});
        assert.deepEqual(await page.evalJson("selected()"),[true,route,focus,[]]);
      }
    }
  });
});
