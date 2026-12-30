import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Exercise the real reply affordance with a local counter, never an actual recipient.
// A conversation can no longer be exported into the owner's main chat.
const entry = String.raw`
import { createElement as h, createRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AssistantPhoneThreadPane } from "/src/components/AssistantPhoneThreadPane.tsx";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-pages.css";
const host = document.querySelector("#test");
const root = createRoot(host);
host.className = "ap-screen";
const thread = { id:"room", chatType:"dm", title:"伙伴", channel:"qq", channelLabel:"消息", messages:[] };
const action = () => host.querySelector('[data-testid="assistant-phone-reply-send"]');
window.run = async theme => {
  document.documentElement.dataset.theme = theme;
  window.replies = 0;
  flushSync(() => root.render(h(AssistantPhoneThreadPane, {
    key: theme, thread, currentAssistant:{name:"助理"}, activeThreadIsoKey:"room",
    threadScrollRef:createRef(),
    phone:{ draftsByKey:{ room:"仅回复本会话" } },
    onSendTakeover: () => window.replies++,
  })));
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  await document.fonts.ready;
  await Promise.allSettled(host.getAnimations({subtree:true}).filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished));
  const button = action();
  if (!button || button.disabled) throw Error("The draft cannot be sent");
  const keys = Array.from(host.querySelectorAll("button,a"), el => el.dataset.testid);
  if (keys.join() !== ["assistant-phone-back-btn","assistant-phone-reply-send"].join())
    throw Error("Unexpected thread action: " + JSON.stringify(keys));
  const {x,y,width,height} = button.getBoundingClientRect();
  return {x:x+width/2, y:y+height/2};
};
// WCAG relative luminance of opaque sRGB surfaces. A translucent button
// needs an explicit compositing audit instead of a false passing result.
const luminance = color => {
  if (!color.startsWith("rgb(")) throw new Error("expected opaque button: "+color);
  const [r,g,b]=color.match(/\d+/g).map(Number).map(c => c/255)
    .map(v => v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4);
  return .2126*r + .7152*g + .0722*b;
};
window.contrast = () => {
  const style = getComputedStyle(action());
  const text = luminance(getComputedStyle(action().querySelector("svg")).color);
  const fill = luminance(style.backgroundColor);
  return (Math.max(text,fill)+.05)/(Math.min(text,fill)+.05);
};
`;

test("the isolated reply action keeps normal-text contrast before and during pointer interaction", async t => {
  await runRendererProbe(t, { entry, entries:["src/components/AssistantPhoneThreadPane.tsx"] }, async page => {
    const normalTextMinimum = 4.5;
    for (const theme of ["light", "dark"]) {
      await page.send("Input.dispatchMouseEvent", { type:"mouseMoved", x:0, y:0 });
      const center = await page.evalJson(`run("${theme}")`);
      for (const type of ["mouseMoved","mousePressed","mouseReleased"]) {
        const ratio = await page.evalJson("contrast()");
        assert.ok(ratio >= normalTextMinimum, `${theme} before ${type}: ${ratio}`);
        assert.equal(await page.evalJson("window.replies"), 0);
        await page.send("Input.dispatchMouseEvent", { type, ...center, button:"left", clickCount:1 });
      }
      assert.equal(await page.evalJson("window.replies"), 1);
    }
  });
});
