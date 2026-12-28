import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Hardware-accelerated browsers exercise both renderers. Software-only CI still
// runs the actual terminal parser, DOM renderer and both lifecycle boundaries.
const entry = String.raw`
import React from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {TerminalSurface} from "/src/components/TerminalSurface.tsx";
import {IDLE_WARM_DECAY_MS} from "/src/lib/terminalWebglPool.ts";
import {INACTIVE_RELAY_SUSPEND_MS} from "/src/lib/terminalActivation.ts";
import "/src/styles/shell.css";

const timers = new Map(), start = window.setTimeout.bind(window), stop = window.clearTimeout.bind(window);
window.setTimeout = (fn, ms, ...args) => {
  const id = start(fn, ms, ...args);
  if (ms === IDLE_WARM_DECAY_MS || ms === INACTIVE_RELAY_SUSPEND_MS) timers.set(id, {fn, args});
  return id;
};
window.clearTimeout = (id) => { timers.delete(id); stop(id); };
const gl = new WeakSet(), context = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function(kind, ...args) {
  const ctx = context.call(this, kind, ...args);
  if (kind === "webgl2" && ctx) gl.add(this);
  return ctx;
};
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const paint = async () => { await frame(); await frame(); };
const root = createRoot(document.getElementById("test"));
const agents = ["left","right"].map(key=>({key:"studio/hc:"+key, localId:key, source:"hc", deviceId:"studio", harness:"shell", isShell:true}));
const viewport = (i, chat=false) => {
  flushSync(()=>root.render(agents.map((agent,n) => {
    const active=n===i&&!chat;
    return React.createElement("div",{key:agent.key,className:"v3-tab-layer "+(n===i?"is-active":"is-hidden")},
      React.createElement("div",{className:"v3-split-slot",style:{display:"flex",width:"100%",visibility:active?"visible":"hidden"}},
        React.createElement(TerminalSurface,{agent,active,focused:active})));
  })));
};
const host=()=>document.querySelector(".v3-tab-layer.is-active .tp-term-host");
const screen=()=>host().querySelector(".xterm-screen");
function ink() {
  if (host().dataset.ready!=="true" || getComputedStyle(host()).opacity==="0") return false;
  const cover=screen().querySelector("[data-terminal-frozen]");
  const front=cover||screen();
  const canvas=cover?.querySelector("canvas") || [...front.querySelectorAll("canvas")].find(c=>gl.has(c));
  if (!canvas) return !!front.querySelector(".xterm-rows")?.textContent.trim();
  const fragment=document.createElement("canvas");
  fragment.width=canvas.width; fragment.height=canvas.height;
  const ctx=fragment.getContext("2d");
  ctx.drawImage(canvas,0,0);
  // Exclude the single cursor cell, all scrollbars and the edge of the layer.
  const body=ctx.getImageData(0,0,fragment.width,fragment.height/2).data;
  return body.some((value,i)=>value!==body[i%4]);
}
const nextInk=async()=>{while(!ink()) await frame()};
const receive=(api,id,seq,text)=>api.subs.get(id)({kind:"terminal_data",data:btoa(text),seq});
const body = agent => Array.from({length:window.innerHeight},()=>agent+"  full terminal line").join("\r\n");
window.run = async api => {
  for (const i of [0,1,0]) {
    viewport(i);
    const id=agents[i].key;
    if (!api.subs.has(id)) {
      while (!api.subs.has(id)) await frame();
      receive(api,id,1,body(id));
    }
    await nextInk();
  }
  await document.fonts.ready;
  const result={tabs:0,modes:0,held:0,misses:[],unsubscribed:false,retired:false};
  const check=label=>{if(!ink()) result.misses.push(label)};
  const verify=async label=>{await frame();check(label);await frame();check(label)};
  const switches=20;
  for(let i=0;i<switches;i++){viewport((i+1)%2);await verify("tab "+i);result.tabs++}
  for(let i=0;i<switches;i++){viewport(0,true);await frame();viewport(0);await verify("mode "+i);result.modes++}
  const left=agents[0].key;
  viewport(0,true);
  await paint();
  for (const [id,{fn,args}] of timers) { clearTimeout(id); fn(...args); }
  result.unsubscribed=!api.subs.has(left);
  result.retired=![...screen().querySelectorAll("canvas")].some(c=>gl.has(c));
  viewport(0);
  await verify("resume");
  receive(api,left,1,"\x1b[2J\x1b[H");
  // Drain the actual xterm write task; no data follows until after this check.
  await paint();
  await new Promise(resolve=>start(resolve,0));
  await verify("clear without body");
  result.held=screen().querySelectorAll("[data-terminal-frozen]").length;
  receive(api,left,2,body("replayed"));
  while (screen().querySelector("[data-terminal-frozen]")) await frame();
  await verify("committed");
  const canvas = [...screen().querySelectorAll("canvas")].find(c=>gl.has(c));
  const ext = canvas?.getContext("webgl2")?.getExtension("WEBGL_lose_context");
  if (ext) {
    // Context loss invalidates the texture synchronously. The compositor
    // can present a frame before the loss event gives xterm a chance to
    // switch to its DOM renderer. Inspect the remaining visible siblings.
    ext.loseContext();
    const backing = screen().querySelector("[data-terminal-backing]");
    if (!backing?.isConnected || backing.parentNode !== canvas.parentNode ||
        getComputedStyle(backing).opacity === "0" || !backing.getBoundingClientRect().width) {
      result.misses.push("no backing at loss");
    } else {
      const pixels = backing.getContext("2d").getImageData(0,0,backing.width,backing.height/2).data;
      if (!pixels.some((value,i)=>value!==pixels[i%4])) result.misses.push("blank backing at loss");
    }
    while (screen().contains(canvas)) await frame();
    await verify("restored DOM");
    if (screen().querySelector("[data-terminal-backing]")) result.misses.push("not released");
  }
  root.unmount();
  result.released=api.subs.size===0;
  return result;
};
`;

const transport = String.raw`
export const isDirectConnected=()=>false, getInteractiveRpcRoute=()=>"relay";
export const rpcCall=async()=>({});
export function subscribeStream(_device, stream, params, receive) {
  if(stream!=="terminal")throw Error("unexpected subscription");
  window.driver.subs.set(params.agent, receive);
  return ()=>window.driver.subs.delete(params.agent);
}
`;

test("rendered terminal: tab, conversation, idle eviction and split snapshot replay never show an empty frame", async t => {
  await runRendererProbe(t, { entry, transport, entries: ["src/components/TerminalSurface.tsx"] }, async page => {
    const result = await page.evalJson("window.run(window.driver={subs:new Map()})");
    assert.deepEqual([result.tabs,result.modes],[20,20]);
    assert.deepEqual(result.misses,[]);
    assert.equal(result.unsubscribed,true);
    assert.equal(result.retired,true);
    assert.equal(result.held,1);
    assert.equal(result.released,true);
  });
});
