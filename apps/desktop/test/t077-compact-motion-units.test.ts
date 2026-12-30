import assert from "node:assert/strict";
import test from "node:test";
import { travelMilliseconds } from "../src/components/PocketSurfaceMotion.ts";

test("minified second values and authoring milliseconds yield identical handset travel timing", () => {
  for (const duration of [240, 160]) {
    const seconds = String(duration / 1000);
    for (const token of [duration+"ms", seconds+"s", " "+seconds.slice(1)+"s "]) {
      assert.equal(travelMilliseconds(token), duration);
    }
  }
  for (const token of ["","auto","1px","-1ms","1","NaNs"]) assert.equal(travelMilliseconds(token),0);
});

import { checkStage } from "./_phoneSourceRuntime.mjs";

test("handset swaps the shell for its return surface in one commit, even on a first-frame reversal", async t => {
  await checkStage(t,async ({page,click,wait})=>{
    await page.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]});
    await page.evalJson(`(()=>{
      delete document.documentElement.dataset.calm;
      window.__atmamisApplyPhonePreview({open:false,assistants:[{id:"main",name:"小羊",roleLabel:"助理",connectedChannels:[]}]});
      const q=selector=>document.querySelector(selector);
      const frames=window.swap=[];
      const observer=new MutationObserver(()=>{
        const live=q(".ap-shell"),plate=q(".ap-return-surface");
        const active=live||plate;
        if(!active)return;
        const motion=active.getAnimations().find(a=>a.effect.target===active);
        if(!motion)return;
        const previous=frames.at(-1);
        if(previous&&previous.plate===!!plate&&previous.live===!!live)return;
        frames.push({plate:!!plate,live:!!live,started:motion.startTime!==null});
      });
      observer.observe(document.body,{childList:true,subtree:true});
      window.finishSwap=()=>{observer.disconnect();return frames};
    })()`);
    await click("assistant-phone-ear");
    await wait("assistant-phone-collapse-btn");
    await click("assistant-phone-collapse-btn");
    await wait("assistant-phone-ear");
    const frames=await page.evalJson("finishSwap()");
    assert.deepEqual(frames,[
      {live:true,plate:false,started:true},
      {live:false,plate:true,started:true},
    ]);
  });
});
