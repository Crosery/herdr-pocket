import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import {createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import {AgentDetailPanel} from "/src/views/AgentsView.tsx";
import {ToastProvider} from "/src/components/PocketUI.tsx";
import {mockApi,DEMO_URL} from "/src/lib/mock.ts";
import {liveStore,settingsStore} from "/src/lib/store.ts";
settingsStore.set({server:DEMO_URL});
mockApi.connect();
const base = Object.values(liveStore.get().agents).flat().find(a=>a.interaction?.choices?.length);
const host = base.deviceId;
const root = createRoot(document.getElementById("test"));
const render = () => {
  const agent = liveStore.get().agents[host][0];
  root.render(h(ToastProvider,null,h(AgentDetailPanel,{agent,mode:"chat",visible:true,portalHost:false})));
};
const server = mockApi.call.bind(mockApi);
window.writes = [];
window.reads = 0;
window.changeOnRead = false;
mockApi.call = async (to,method,params) => {
  if (method === "terminal.read") {
    window.reads++;
    if (window.changeOnRead) {
      window.changeOnRead=false;
      liveStore.set({agents:{[host]:[{...base,programPid:(base.programPid ?? 0)+1}]}});
    }
  }
  if (["terminal.keys","terminal.input","terminal.send","terminal.interrupt"].includes(method)) {
    window.writes.push(params.keys || method);
    return {ok:true};
  }
  if (method === "session.events") return {sessionKey:base.sessionKey,events:[],more:false};
  return server(to,method,params);
};
window.run = kind => {
  const agent = kind === "cancel" ? {...base,turn:base.turn+1} : kind === "real" ? base : {...base,interaction:undefined,statusNote:"等待确认",statusKind:"permission"};
  flushSync(()=>{
    liveStore.set({agents:{[host]:[agent]}});
    render();
  });
  return true;
};
window.snapshot = () => ({
  buttons:[...document.querySelectorAll(".t3-blocked-bar button,.ask-deck button")].map(b=>b.textContent.trim()),
  placeholder:document.querySelector(".composer-card textarea")?.placeholder,
  attention:!!document.querySelector(".term-attn-dot"),
  writes:window.writes,reads:window.reads,
});
`;

test("isolated chat panel: no blind keys for a bare block; stale process rejected, verified menu still usable", async t => {
  await runRendererProbe(t,{entry,entries:["src/views/AgentsView.tsx"]},async page=>{
    const capture = async (name:string) => {
      const dir=process.env.PROMPT_CAPTURE_DIR;
      if (!dir) return;
      const {data}=await page.send("Page.captureScreenshot",{format:"png"});
      writeFileSync(join(dir,name+".png"),Buffer.from(data,"base64"));
    };
    await page.evalJson('run("bare")');
    await page.waitFor('!!snapshot().placeholder');
    const before=await page.evalJson('snapshot()');
    assert.deepEqual(before.buttons,[]);
    assert.equal(before.attention,false);
    assert.doesNotMatch(before.placeholder,/立即送入终端/);
    assert.equal(before.reads,0);
    assert.deepEqual(before.writes,[]);
    await capture("no-prompt");
    const choose=async(stale:boolean)=>{
      await page.evalJson('run("real")');
      await page.waitFor('!!document.querySelector(".ask-deck-opt")');
      if (stale) await capture("active-request");
      const point = await page.evalJson(`(()=>{
        const b=document.querySelector(".ask-deck-opt"),r=b.getBoundingClientRect();
        const x=r.left+r.width/2,y=r.top+r.height/2;
        window.changeOnRead=${stale};
        return {x,y,hit:b.contains(document.elementFromPoint(x,y))};
      })()`);
      assert.ok(point.hit,JSON.stringify(point));
      for (const type of ["mousePressed","mouseReleased"]) await page.send("Input.dispatchMouseEvent",{
        type,x:point.x,y:point.y,button:"left",clickCount:1,
      });
    };
    await choose(true);
    await page.waitFor('!window.changeOnRead && !document.querySelector(".ask-deck-opt:disabled")');
    assert.deepEqual(await page.evalJson("writes"),[]);
    await page.evalJson('run("bare")');
    await choose(false);
    await page.waitFor('writes.length && !document.querySelector(".ask-deck")');
    assert.deepEqual(await page.evalJson("writes"),[["enter"]]);
    assert.deepEqual((await page.evalJson("snapshot()")).buttons,[]);
    await capture("answered");
    // A cancellation is a deliberate click on the verified menu, not an inferred shortcut.
    await page.evalJson('run("cancel")');
    await page.waitFor('!!document.querySelector(".ask-deck-foot-btn")');
    const cancel=await page.evalJson(`(()=>{
      const b=document.querySelector(".ask-deck-foot-btn"),r=b.getBoundingClientRect();
      const x=r.left+r.width/2,y=r.top+r.height/2;
      return {x,y,hit:b.contains(document.elementFromPoint(x,y))};
    })()`);
    assert.ok(cancel.hit);
    for (const type of ["mousePressed","mouseReleased"]) await page.send("Input.dispatchMouseEvent",{
      type,x:cancel.x,y:cancel.y,button:"left",clickCount:1,
    });
    await page.waitFor('writes.length === 2 && !document.querySelector(".ask-deck")');
    assert.deepEqual(await page.evalJson("writes"),[["enter"],["esc"]]);
  });
});
