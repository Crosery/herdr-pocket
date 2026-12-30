import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { RadioDispatch } from "/src/components/RadioDispatch.tsx";
import "/src/styles/tokens.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-pages.css";

const root = createRoot(document.querySelector("#test"));
flushSync(() => root.render(h("div", {className:"ap-shell", "data-standard":"true"},
  h("div", {className:"ap-screen"}, ["unverified", "failed"].map(receipt =>
    h(RadioDispatch,{key:receipt, side:"owner_takeover", name:"你", time:"12:00", receipt}, "待核对"))))));
window.run = theme => {
  document.documentElement.dataset.theme = theme;
  return Array.from(document.querySelectorAll(".rd-stamp"), el => {
    const css = getComputedStyle(el);
    return [el.textContent,css.backgroundColor,css.color,getComputedStyle(el.querySelector("svg")).color];
  });
};
`;

function luminance(rgb: string) {
  assert.match(rgb, /^rgb\(/, "receipt uses an opaque pair, independent of wallpaper");
  const [r,g,b] = rgb.match(/\d+/g)!.map(Number).map(n => n/255)
    .map(v => v <= 0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4);
  return r!*0.2126 + g!*0.7152 + b!*0.0722;
}

test("unverified and failed receipts keep normal text and icon contrast in the standard handset", async t => {
  await runRendererProbe(t, {entry,entries:["src/components/RadioDispatch.tsx"]}, async page => {
    const normalTextMinimum = 4.5;
    const measurements = [];
    for (const theme of ["dark","light"]) {
      const stamps = await page.evalJson(`run("${theme}")`);
      assert.deepEqual(stamps.map(([label]:string[]) => label),["未核验","发送失败"]);
      for(const [label,fill,text,icon] of stamps) {
        assert.equal(text,icon);
        const low = Math.min(luminance(fill),luminance(text));
        const high = Math.max(luminance(fill),luminance(text));
        measurements.push({theme,label,fill,text,contrast:(high+0.05)/(low+0.05)});
      }
    }
    t.diagnostic(JSON.stringify(measurements));
    assert.ok(measurements.every(row=>row.contrast >= normalTextMinimum));
  });
});
