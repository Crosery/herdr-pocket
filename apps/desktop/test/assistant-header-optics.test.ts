import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import {createElement as h, useState} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {AssistantHeader} from "/src/components/PureAssistantStage.tsx";
import {ToastProvider} from "/src/components/PocketUI.tsx";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/tea-house.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-hud.css";

const root = createRoot(document.getElementById("test"));
function Fixture() {
  const [card, toggle] = useState(false);
  return h("div", {className:"v3-assistant-stage is-centered-dot"},
    h(AssistantHeader, {showCard:card, toggleCard:()=>toggle(v=>!v), drawer:null,
      selectSpace:()=>{}, openTasks:()=>{}, onCall:()=>{}}));
}
window.run = theme => {
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.titlebar = "overlay";
  flushSync(()=>root.render(h(ToastProvider,null,h(Fixture,{key:theme}))));
};
window.inspect = async () => {
  const bar=document.querySelector(".v3-asst-topbar");
  await new Promise(r=>requestAnimationFrame(r));
  await Promise.allSettled(bar.getAnimations({subtree:true}).map(a=>a.finished));
  const all=s=>[...bar.querySelectorAll(s)], one=s=>bar.querySelector(s);
  const skin=el=>{
    const r=el.getBoundingClientRect(), s=getComputedStyle(el);
    return [r.y,r.height,s.backgroundColor,s.backgroundImage,s.boxShadow];
  };
  const point=el=>{
    const r=el.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
    return {x,y,hit:el.contains(document.elementFromPoint(x,y))};
  };
  const card=one('[data-testid="assistant-profile-toggle"]');
  const buttons=all(".v3-asst-switcher button,.v3-asst-tools button");
  const bars=all('[data-pure-icon-bar="1"]');
  return {bars:bars.map(skin),
    card:skin(card),
    expanded:card.ariaExpanded,point:point(card),
    keys:buttons.map(el=>{
      const svg=el.querySelector("svg"),r=svg.getBoundingClientRect();
      return [point(el).hit,Math.round(r.width),Math.round(r.height),parseFloat(getComputedStyle(svg).strokeWidth)];
    })};
};
`;

test("both header tracks, active chips and glyphs match at desktop breakpoints", async t => {
  await runRendererProbe(t, { entry, entries:["src/components/PureAssistantStage.tsx"] }, async page => {
    for (const width of [1440,1280,1024,960,780]) {
      await page.setViewport(width, 800);
      for (const theme of ["light","dark"]) {
        await page.evalJson("run("+JSON.stringify(theme)+")");
        const {point} = await page.evalJson("inspect()");
        assert.ok(point.hit);
        for (const type of ["mousePressed","mouseReleased"])
          await page.send("Input.dispatchMouseEvent",{type,x:point.x,y:point.y,button:"left",clickCount:1});
        const state = await page.evalJson("inspect()");
        const key = width+" "+theme;
        assert.equal(state.expanded,"true",key);
        assert.equal(state.bars.length,2,key);
        assert.equal(Math.round(state.bars[0][1]),36,key);
        assert.deepEqual(state.bars[0],state.bars[1],key);
        assert.equal(state.keys.length,8,key);
        for (const [hit,w,h,sw] of state.keys) {
          assert.equal(hit,true,key);
          assert.deepEqual([w,h],[18,18],key);
          assert.ok(sw===1.75 || sw===2.35, `${key}: strokeWidth=${sw}`);
        }
      }
    }
  });
});
