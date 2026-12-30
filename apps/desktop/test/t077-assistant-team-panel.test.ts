import assert from "node:assert/strict";
import { test } from "node:test";
import { checkStage } from "./_phoneSourceRuntime.mjs";

const card = "#assistant-profile";
const trigger = "assistant-profile-toggle";
const tools = "dot-utility-toggle";
const device = "dot-device-summary";
const team = "bot-team-roster";

test("opening the team shows only work; utilities are reversible and source actions stay inside the phone", async t => {
  await checkStage(t,async ({page,click,wait})=>{
    await page.evalJson(`(async()=>{
      const {assistantStore} = await import("/src/lib/assistant.ts");
      const ts=Date.now();
      const notice={id:"update",kind:"done",agent:"room",title:"核对海报 · 停止",
        body:"核对海报停了。",verdict:"stopped",presentation:"inline_prose",ts,
        anchors:[{id:"lead",label:"核对海报",targetKind:"agent",targetId:"room"}]};
      assistantStore.set({items:[
        {id:"reply",role:"assistant",text:"展厅动线和文字校对已完成。".repeat(12),ts},
        {id:"progress",role:"assistant",text:"",notice,ts},
        {id:"partial",role:"assistant",text:"这段正文已保留",ts,stopped:true,stopReason:"user_stopped"},
        {id:"receipt",role:"assistant",text:"已停止当前回复。",ts,stopped:true,stopReason:"user_stopped"}
      ],loaded:true,busy:false});
    })()`);
    await wait(".asst-inline-prose-wrap");
    const status = await page.evalJson('document.querySelector(".asst-inline-prose-wrap").innerText');
    assert.match(status,/已停止处理/);
    assert.doesNotMatch(status,/停了。/);
    const stops = await page.evalJson(`[...document.querySelectorAll(".asst-chat-column .bubble-row.assistant")].slice(-2).map(row=>
      [row.innerText.includes("已停止当前回复。"),row.querySelectorAll(".asst-save-task-link").length])`);
    assert.deepEqual(stops,[[false,2],[true,0]]);
    assert.deepEqual(await page.evalJson(`[
      document.querySelectorAll(".asst-party-rail .lucide-smartphone").length,
      document.querySelectorAll(".asst-party-rail img").length
    ]`),[1,0]);
    const visible = (name: string) => `document.querySelector('[data-testid="${name}"]')?.getBoundingClientRect().width > 0`;
    for (const [width,height] of [[1480,981],[1280,720],[390,844]]) {
      await page.setViewport(width,height);
      await wait(trigger);
      for(const theme of ["light","dark"]) {
        await page.evalJson(`document.documentElement.dataset.theme="${theme}"`);
        await click(trigger);
        await wait(team);
        const report=await page.evalJson(`(()=>{
          const panel=document.querySelector("${card}");
          const slots=[...panel.querySelectorAll(".rc-console button")];
          return {identity:!!panel.querySelector(".rc-lead, .rc-portrait"),
            visible:slots.filter(n=>n.getBoundingClientRect().width>0).map(n=>n.innerText),
            controls:slots.length, tools:${visible(tools)}};
        })()`);
        assert.equal(report.identity,false);
        assert.equal(report.tools,true);
        assert.ok(report.controls>0);
        assert.deepEqual(report.visible,[]);
        if(width>390) {
          const edges=await page.evalJson(`[ ".composer-card", ".asst-chat-column", ".asst-inline-prose-wrap", ".asst-prose-body" ].map(selector=>{
            const r=document.querySelector('[data-conversation="main"] '+selector).getBoundingClientRect();
            return [r.left,r.right];
          })`);
          const [composer,...items]=edges;
          for(const row of items) {
            assert.ok(row[1]>row[0]);
            assert.ok(row.every((x:number,i:number)=>Math.abs(x-composer[i])<=1), JSON.stringify(edges));
          }
        }
        await click(tools);
        await wait(device);
        await click(device);
        await page.waitFor('!!document.querySelector(".v3-dot-device-details[open]")');
        await click(device);
        await click(tools);
        await page.waitFor(`!(${visible(device)})`);
        await click("dot-card-close-btn");
        await page.waitFor(`!document.querySelector("${card}")`);
        await wait("assistant-phone-ear");
      }
    }
    await page.setViewport(1480,981);
    await click(trigger);
    await click(tools);
    await click("dot-subscriptions-btn");
    await wait("assistant-phone-subscriptions");
    assert.equal(await page.evalJson(`!!document.querySelector(".ap-shell [data-testid=assistant-phone-subscriptions]") &&
        !document.querySelector(".v3-dot-drawer")`),true);
    await click("phone-command-back");
    await wait("assistant-phone-ear");
  });
});
