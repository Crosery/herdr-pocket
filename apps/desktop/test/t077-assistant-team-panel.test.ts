import assert from "node:assert/strict";
import { test } from "node:test";
import { checkStage } from "./_phoneSourceRuntime.mjs";

const team = "bot-team-roster";

test("opening the team inside the companion phone shows work cleanly; topbar popovers are reversible and source actions stay inside the phone", async t => {
  await checkStage(t,async ({page,click,wait})=>{
    await page.evalJson(`(async()=>{
      const {assistantStore} = await import("/src/lib/assistant.ts");
      const ts=Date.now();
      assistantStore.set({items:[
        {id:"reply",role:"assistant",text:"展厅动线和文字校对已完成。".repeat(12),ts},
        {id:"partial",role:"assistant",text:"这段正文已保留",ts,stopped:true,stopReason:"user_stopped"},
        {id:"receipt",role:"assistant",text:"已停止当前回复。",ts,stopped:true,stopReason:"user_stopped"}
      ],loaded:true,busy:false});
    })()`);
    await wait(".asst-prose-body");
    const stops = await page.evalJson(`[...document.querySelectorAll(".asst-chat-column .bubble-row.assistant")].slice(-2).map(row=>
      [row.innerText.includes("已停止当前回复。"),row.querySelectorAll(".asst-save-task-link").length])`);
    assert.deepEqual(stops,[[false,2],[true,0]]);
    assert.deepEqual(await page.evalJson(`[
      document.querySelectorAll(".asst-party-rail .lucide-smartphone").length,
      document.querySelectorAll(".asst-party-rail img").length
    ]`),[1,0]);
    for (const [width,height] of [[1480,981],[1280,720],[390,844]]) {
      await page.setViewport(width,height);
      for(const theme of ["light","dark"]) {
        await page.evalJson(`document.documentElement.dataset.theme="${theme}"`);
        assert.equal(await page.evalJson('!!document.querySelector("#assistant-profile,.v3-dot-drawer")'),false);
        if(width>390) {
          const edges=await page.evalJson(`[ ".composer-card", ".asst-chat-column", ".asst-prose-body" ].map(selector=>{
            const r=document.querySelector('[data-conversation="main"] '+selector).getBoundingClientRect();
            return [r.left,r.right];
          })`);
          const [composer,...items]=edges;
          for(const row of items) {
            assert.ok(row[1]>row[0]);
            assert.ok(row.every((x:number,i:number)=>Math.abs(x-composer[i])<=1), JSON.stringify(edges));
          }
        }
        await click("topbar-devices-btn");
        await wait("topbar-devices-popover");
        await click("topbar-devices-btn");
        await page.waitFor('!document.querySelector("[data-testid=topbar-devices-popover]")');
        await wait("assistant-phone-ear");
      }
    }
    await page.setViewport(1480,981);
    await click("assistant-phone-ear");
    await click("assistant-phone-tab-partners");
    await click("assistant-phone-tab-contacts");
    await wait(team);
    await click("assistant-phone-tab-settings");
    await click("phone-settings-sources-row");
    await wait("assistant-phone-subscriptions");
    assert.equal(await page.evalJson(`!!document.querySelector(".ap-shell [data-testid=assistant-phone-subscriptions]") &&
        !document.querySelector(".v3-dot-drawer")`),true);
    await click("assistant-phone-collapse-btn");
    await wait("assistant-phone-ear");
  });
});
