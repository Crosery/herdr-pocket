import assert from "node:assert/strict";
import { test } from "node:test";
import { checkStage } from "./_phoneSourceRuntime.mjs";

test("pinned phone messages and dressing coexist cleanly with topbar popovers without legacy right-drawer occlusion", async t => {
  await checkStage(t,async ({page,click,wait})=>{
    const errors:string[]=[];
    for (const [width,theme] of [[820,"light"],[960,"dark"]] as const) {
      await page.setViewport(width,768);
      await page.evalJson("document.documentElement.dataset.theme="+JSON.stringify(theme));
      for(const route of ["messages","dress"]) {
        assert.equal(await page.evalJson("pin("+JSON.stringify(route)+")"),"pinned");
        await wait(route==="dress"?"phone-dressup-studio":"assistant-phone-tab-messages");
        await wait("assistant-phone-dock");
        for(const [key,target] of [
          ["topbar-browser-btn","topbar-browser-popover"],
          ["topbar-devices-btn","topbar-devices-popover"],
          ["assistant-more-btn","assistant-more-menu"],
        ]) {
          await click(key);
          const ok=await page.evalJson(`(async()=>{
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            const dest=document.querySelector('[data-testid="${target}"]');
            const r=dest?.getBoundingClientRect();
            return !!r && r.width>0 && r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight &&
              !document.querySelector(".v3-dot-drawer,#assistant-profile");
          })()`);
          if(!ok)errors.push([width,route,key].join("/"));
          await click(key);
          await page.waitFor(`!document.querySelector('[data-testid="${target}"]')`);
        }
      }
    }
    assert.deepEqual(errors,[]);
  });
});

test("retired right drawer never steals the quota alert inset",async t=>{
  await checkStage(t,async ({page})=>{
    await page.evalJson(`(()=>{
      const alert=document.createElement("div");
      alert.className="pk-quota-alert-dock is-assistant";
      alert.innerText="额度提醒";
      document.body.append(alert);
    })()`);
    assert.equal(await page.evalJson('!!document.querySelector(".v3-dot-drawer,#assistant-profile")'),false);
    assert.equal(await page.evalJson('!!document.documentElement.dataset.asstDrawer'),false);
  });
});
