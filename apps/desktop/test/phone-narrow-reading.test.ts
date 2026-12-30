import test from "node:test";
import assert from "node:assert/strict";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import * as Tooltip from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { AssistantView } from "/src/views/AssistantView.tsx";
import { MobileSettingsTab } from "/src/mobile/MobileSettingsTab.tsx";
import { PhoneSettingsWeb } from "/src/mobile/PhoneSettingsWeb.tsx";
import { assistantStore } from "/src/lib/assistant.ts";
import { botCollaborationStore } from "/src/lib/botCollaborationClient.ts";
import { settingsStore } from "/src/lib/store.ts";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/mobile-parity.css";
import "/src/styles/mobile-v3.css";
import "/src/styles/mobile-phone.css";
import "/src/styles/theme-store.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/assistant-compact-header.css";
import "/src/mobile/phoneLayout.css";

const host = document.getElementById("test");
host.style.height="100dvh";
const root = createRoot(host);
const frame = () => new Promise(r => requestAnimationFrame(r));
const settle = async () => { await document.fonts.ready; for (let i=0; i<8; i++) await frame(); };
const noop = () => {};
const props = { onBack:noop, onPairPhone:noop, onDevices:noop, onConnectRelay:noop };
const $ = s => document.querySelector(s);
const draft="请保留编辑中的这份草稿 ABC・123".repeat(10);
function show(children,scale=1.3,mobileUiV3=false){
  document.documentElement.style.setProperty("--ts",String(scale));
  flushSync(()=>{
    settingsStore.set({ server:"demo://local", textScale:scale, mobileUiV3 });
    root.render(h(Tooltip.Provider,null,h(ToastProvider,null,
      h("div",{className:"mp-shell",style:{width:"100%",height:"100%"}},children))));
  });
}
window.run=async theme=>{
  document.documentElement.dataset.theme=theme;
  botCollaborationStore.set({needsYou:{nowCount:1,items:[]}});
  assistantStore.set({items:[{id:"answer",role:"assistant",text:"这里是本地演示模式：你可以随便点点各个 agent、发消息、试键盘按键，或者试试和助理对话。",ts:Date.now()}],
    busy:false,ready:true,loaded:true,voice:true,reminders:[{id:"review",text:"核对进度"}],
    memorySummary:{totalNodes:12}});
  show([h(AssistantView,{key:"chat",onOpenAgent:noop}),h("div",{key:"bar",className:"mp-tabbar",style:{height:"60px"}})]);
  await settle();
  const input=$(".asst-composer-wrap textarea");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,draft);
  input.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertText"}));
  await settle();
};
window.bounds=async kb=>{
  if(kb)document.documentElement.dataset.kbOpen="true";else delete document.documentElement.dataset.kbOpen;
  const input=$(".asst-composer-wrap textarea");
  if(kb)input.focus({preventScroll:true});
  await settle();
  const sc=$(".asst-chat-scroll").getBoundingClientRect(),last=$(".asst-chat-scroll .md-p").getBoundingClientRect();
  const send=$('[data-testid="assistant-send-btn"]'),box=send.getBoundingClientRect();
  return {draft:input.value===draft,inside:box.bottom<=innerHeight&&box.top>=0,
    hit:send.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)),
    answer:last.bottom<=sc.bottom+1&&last.bottom>=sc.top+30,
    height:input.clientHeight,scroll:input.scrollHeight>input.clientHeight&&getComputedStyle(input).overflowY==="auto",
    x:document.body.scrollWidth-innerWidth};
};
window.busyControls=async()=>{
  flushSync(()=>assistantStore.set({busy:true}));
  await settle();
  const controls=["assistant-send-btn","assistant-stop-btn"].map(id=>{
    const b=$('[data-testid="'+id+'"]');
    if(!b)return {id,visible:false};
    const r=b.getBoundingClientRect();
    return {id,visible:r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth&&
      b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))};
  });
  flushSync(()=>assistantStore.set({busy:false}));
  await settle();
  return controls;
};
window.reading=async v3=>{
  show(h(v3?PhoneSettingsWeb:MobileSettingsTab,props),1.2,Boolean(v3));
  await settle();
  const theme=[...document.querySelectorAll(".ts-active-select .pk-select-value")].map(node=>({
    width:node.clientWidth,overflow:node.scrollWidth>node.clientWidth+1,
  }));
  const open=v3?$('[data-testid="phone-setting-chat"]'):[...document.querySelectorAll(".mp-setting-row")].find(b=>b.innerText.includes("显示与排版"));
  const summary=open.innerText;
  open.click();await settle();
  const area=()=>v3?$('[data-testid="phone-panel-chat"]'):$(".mp-scale-grid").parentElement;
  const choices=()=>[...area().querySelectorAll(v3?'[aria-label="文字大小"] button':'.mp-scale-tile')];
  const current=()=>({label:area().innerText,pressed:choices().filter(b=>b.ariaPressed==="true").map(b=>b.innerText),scale:settingsStore.get().textScale});
  const custom=current();choices()[3].click();await settle();
  const large=current();choices()[1].click();await settle();
  return {summary,theme,custom,large,reset:current()};
};
`;

test("compact assistant keeps the reply, form and draft reachable across short and restored viewports", async t => {
  await runRendererProbe(t, { entry, entries: ["src/mobile/MobileAppShell.tsx"] }, async page => {
    for (const theme of ["light", "dark"]) {
      await page.setViewport(320, 640);
      await page.evalJson(`run("${theme}")`);
      const regular = await page.evalJson("bounds(false)");
      await page.setViewport(320, 480);
      const short = await page.evalJson("bounds(true)");
      const controls = await page.evalJson("busyControls()");
      for (const control of controls) assert.ok(control.visible, JSON.stringify(controls));
      await page.setViewport(320, 640);
      const restored = await page.evalJson("bounds(false)");
      for (const s of [regular, short, restored]) {
        assert.ok(s.draft && s.hit && s.inside && s.answer && s.scroll && !s.x, JSON.stringify(s));
      }
      assert.ok(regular.height > short.height, JSON.stringify({ regular, short }));
      assert.equal(restored.height, regular.height);
    }
    for (const v3 of [false, true]) {
      const state = await page.evalJson(`reading(${v3})`);
      assert.match(state.summary, /120%/);
      assert.match(state.custom.label, /120%/);
      assert.deepEqual(state.custom.pressed, []);
      assert.equal(state.custom.scale, 1.2);
      assert.equal(state.large.scale, 1.3);
      assert.match(state.large.pressed.join(""), /特大/);
      assert.equal(state.reset.scale, 1);
      assert.match(state.reset.pressed.join(""), /标准/);
      if (!v3) {
        assert.ok(state.theme.length >= 2);
        for (const s of state.theme) assert.ok(s.width > 96 && !s.overflow, JSON.stringify(s));
      }
    }
  });
});
