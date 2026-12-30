import { test } from "node:test";
import assert from "node:assert/strict";
import { checkStage } from "./_phoneSourceRuntime.mjs";

// The dialog locks pointers on body before its layer stack commits its own
// pointer policy. Observe the first DOM commit too, not only the settled UI.
test("a visible phone immediately owns the close target while the modal locks outside clicks", async t => {
  await checkStage(t, async ({page, click, wait}) => {
    for (const [width, motion] of [[390,"reduce"], [780,"no-preference"]] as const) {
      await page.setViewport(width, 720);
      await page.send("Emulation.setEmulatedMedia", {
        features: [{name:"prefers-reduced-motion", value:motion}],
      });
      await page.evalJson(`(()=>{
        delete document.documentElement.dataset.calm;
        const points = window.firstTouch = [];
        const sample = () => {
          const key = document.querySelector('.ap-modal-sheet [data-testid="assistant-phone-collapse-btn"]');
          if (!key || document.body.style.pointerEvents !== 'none') return;
          const b = key.getBoundingClientRect();
          if (!b.width || !b.height) return;
          const hit = document.elementFromPoint(b.x+b.width/2, b.y+b.height/2);
          points.push({hit:key.contains(hit),pointer:getComputedStyle(key).pointerEvents});
        };
        const observer = new MutationObserver(sample);
        observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:["style"]});
        window.finishTouch = () => new Promise(resolve => requestAnimationFrame(()=>{
          sample();
          observer.disconnect();
          resolve(points);
        }));
      })()`);
      await click("assistant-phone-ear");
      await wait("assistant-phone-collapse-btn");
      const points: {hit:boolean;pointer:string}[] = await page.evalJson("finishTouch()");
      assert.ok(points.length, "outside lock not observed");
      assert.ok(points.every(p => p.hit && p.pointer === "auto"), JSON.stringify({width, points}));
      await click("assistant-phone-collapse-btn");
      await wait("assistant-phone-ear");
      await page.waitFor("!document.querySelector('.ap-modal-sheet') && document.body.style.pointerEvents !== 'none'");
    }
  });
});
