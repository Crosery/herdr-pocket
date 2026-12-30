import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { StatusRightTelemetry } from "/src/components/StatusRightTelemetry.tsx";
import { PhoneSubscriptionEditor } from "/src/components/PhoneSubscriptionEditor.tsx";
import { assistantSourcesStore } from "/src/lib/assistantSourcesStore.ts";
import { liveStore } from "/src/lib/store.ts";
const root = createRoot(document.getElementById("test"));
const device = { id:"host", name:"测试主机", online:true, kind:"host", createdAt:0, lastSeenAt:0 };
const base = { key:"host/hc:review", localId:"review", deviceId:device.id, source:"hc", harness:"example",
  title:"检查", status:"blocked", statusKind:"permission", statusNote:"允许执行？", updatedAt:0 };
const prompt = { kind:"permission", source:"terminal", prompt:"允许执行？" };
const hosts = [];
window.run = state => {
  const agent = {...base, ...state};
  if (agent.confirmed) agent.interaction = prompt;
  flushSync(() => {
    assistantSourcesStore.set({pocketInternalEnabled:true});
    liveStore.set({devices:{host:device}, agents:{host:[agent]}});
    root.render(h("div",null,h(PhoneSubscriptionEditor),h(StatusRightTelemetry,{hosts})));
  });
  const fleet = document.querySelector('[data-testid="status-fleet-pill"]');
  const r = fleet.getBoundingClientRect();
  return { x:r.left + r.width/2, y:r.top + r.height/2 };
};
window.readCounts = () => {
  const card = document.querySelector('[data-testid="status-fleet-hover-card"]');
  return { fleet:card.textContent.includes("等待确认"), source:!!document.querySelector('[data-testid="phone-feed-seen"]') };
};
`;

test("fleet tooltip and assistant subscriptions follow the real request and remove it after withdrawal or error", async t => {
  await runRendererProbe(t, {entry, entries:["src/components/StatusRightTelemetry.tsx","src/components/PhoneSubscriptionEditor.tsx"]}, async page => {
    for (const state of [{}, {confirmed:true}, {confirmed:true,errored:true}, {confirmed:true}, {}]) {
      const visible = !!state.confirmed && !state.errored;
      const center = await page.evalJson(`run(${JSON.stringify(state)})`);
      await page.send("Input.dispatchMouseEvent", { type:"mouseMoved", ...center });
      await page.waitFor('!!document.querySelector("[data-testid=status-fleet-hover-card]")');
      assert.deepEqual(await page.evalJson("readCounts()"), {fleet:visible,source:visible});
    }
  });
});
