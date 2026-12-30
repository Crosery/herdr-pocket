import assert from "node:assert/strict";
import { test } from "node:test";
import { checkStage } from "./_phoneSourceRuntime.mjs";

test("pinned messages and dressing yield to every explicit conflicting panel action", async t => {
  await checkStage(t,async ({page,click,wait})=>{
    const errors:string[]=[];
    for (const [width,theme] of [[820,"light"],[960,"dark"]] as const) {
      await page.setViewport(width,768);
      await page.evalJson("document.documentElement.dataset.theme="+JSON.stringify(theme));
      for(const route of ["messages","dress"]) {
        for(const [key,target] of [
          ["assistant-abilities-btn","assistant-abilities-space"],
          ["assistant-inline-config-btn","assistant-inline-config-space"],
          ["assistant-profile-toggle","assistant-dot-companion-card"],
          [".v3-asst-call","assistant-inline-config-space"]
        ]) {
          assert.equal(await page.evalJson("pin("+JSON.stringify(route)+")"),"pinned");
          await wait(route==="dress"?"phone-dressup-studio":"assistant-phone-tab-messages");
          await wait("assistant-phone-dock");
          await click(key);
          const ok=await page.evalJson(`(async()=>{
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            const dest=document.querySelector('[data-testid="${target}"]');
            return !document.querySelector(".ap-screen") && !!dest?.offsetWidth &&
              !dest.closest('[data-motion="closing"]');
          })()`);
          if(!ok)errors.push([width,route,key].join("/"));
          await click("assistant-chat-btn");
          if(await page.evalJson('!!document.querySelector(".v3-dot-identity[aria-expanded=true]")'))
            await click("assistant-profile-toggle");
          await page.waitFor('!document.querySelector(".v3-dot-drawer,#assistant-profile")');
        }
      }
    }
    assert.deepEqual(errors,[]);
  });
});

test("unmounting the outgoing drawer cannot steal the profile quota inset",async t=>{
  await checkStage(t,async ({page,click,wait})=>{
    await page.evalJson(`(()=>{
      const alert=document.createElement("div");
      alert.className="pk-quota-alert-dock is-assistant";
      alert.innerText="额度提醒";
      document.body.append(alert);
    })()`);
    await click("assistant-abilities-btn");
    await wait("assistant-abilities-space");
    await click("assistant-profile-toggle");
    await wait("assistant-dot-companion-card");
    await page.waitFor('!document.querySelector(".v3-dot-drawer")');
    const state=await page.evalJson(`(()=>{
      const alert=document.querySelector(".pk-quota-alert-dock").getBoundingClientRect();
      const profile=document.getElementById("assistant-profile").getBoundingClientRect();
      return [document.documentElement.dataset.asstDrawer,alert.right<=profile.left];
    })()`);
    assert.deepEqual(state,["card",true]);
    await click("assistant-profile-toggle");
    await page.waitFor('!document.getElementById("assistant-profile")');
    assert.equal(await page.evalJson('!!document.documentElement.dataset.asstDrawer'),false);
  });
});
