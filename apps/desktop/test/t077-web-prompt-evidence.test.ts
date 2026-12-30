import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { liveStore, settingsStore } from "/src/lib/store";
import { DEMO_URL } from "/src/lib/mock";
import { botCollaborationStore } from "/src/lib/botCollaborationClient";
import { ExperimentalSessionsHubWeb, buildWebSessionRowMeta, partitionWebSessions } from "/src/mobile/ExperimentalSessionsHubWeb";
import { MobileAgentsTabV3 } from "/src/mobile/MobileAgentsTabV3";
import { MobileAgentsTab } from "/src/mobile/MobileAgentsTab";
import { computeWebNeedsYouBadge } from "/src/mobile/ExperimentalMobileTabBar";
import { useWebSessionInbox } from "/src/mobile/useWebSessionInbox";
import { buildMobileSmartSearchResults } from "/src/mobile/mobileSmartSearch";
const root=createRoot(document.getElementById("test"));
const noop=()=>{};
const devices={host:{id:"host",name:"演示设备",kind:"host",online:true}};
settingsStore.set({server:DEMO_URL,deviceId:"viewer"});
function Inbox(){
  const {count}=useWebSessionInbox();
  return h("output",null,count);
}
window.run=(patch={})=>{
  const agent=Object.freeze({key:"a",sessionId:"a",title:"本地演示",status:"blocked",deviceId:"host",
    harness:"demo",updatedAt:Date.now(),...patch});
  const agentsMap={host:[agent]};
  liveStore.set({devices,agents:agentsMap});
  // A delayed notice must not bring an already cleared request back.
  botCollaborationStore.set({needsYou:{items:[{source:"agent_blocked",agentKey:agent.key,id:"notice",
    deviceId:"host",title:"遗留提醒",summary:"过期",createdAt:agent.updatedAt,updatedAt:agent.updatedAt}]}});
  const render=component=>{
    flushSync(()=>root.render(h(Provider,null,h(ToastProvider,null,
      h(Inbox),h(component,{onSelectAgent:noop,onOpenDevices:noop})))));
    return document.getElementById("test").textContent;
  };
  const hub=render(ExperimentalSessionsHubWeb);
  const count=Number(document.querySelector("output").textContent);
  const legacy=render(MobileAgentsTab);
  render(MobileAgentsTabV3);
  const rows=document.querySelectorAll(".mp-v3-task-row");
  const flags=document.querySelectorAll(".mp-v3-task-row .mp-v3-status-badge.is-blocked").length;
  const partition=partitionWebSessions([agent],devices);
  const meta=buildWebSessionRowMeta(agent,{online:true,hostName:null,inNeedsYouSection:false});
  return {hub,legacy,count,flags,rows:rows.length,semantic:meta.semanticHead,status:meta.statusKey,word:meta.statusWord,
    blocked:partition.needsYou.length,working:partition.working.length,
    badge:computeWebNeedsYouBadge({agentsMap,devices,assistantItems:[],projectOverview:null}),
    search:buildMobileSmartSearchResults({query:"需要你",agents:[agent],devices}).titles.length,
    raw:liveStore.get().agents.host[0].status};
};
`;

test("web session rows, filters, search and badges require a live prompt, without rewriting the host snapshot",async t=>{
  await runRendererProbe(t,{entry,entries:["src/mobile/ExperimentalSessionsHubWeb.tsx"]},async page=>{
    await page.setViewport(390,844);
    const render=(patch:object)=>page.evalJson(`run(${JSON.stringify(patch)})`);
    for (const patch of [{},{statusKind:"permission"},{interaction:{kind:"permission",prompt:"允许操作吗？"}},
      {interaction:{kind:"question",source:"terminal",prompt:"  "}},
      {interaction:{kind:"auth",source:"terminal",choices:[{label:"确认",key:""}]}},{subagentsWorking:1}]) {
      const state=await render(patch);
      assert.equal(state.raw,"blocked");
      assert.equal(state.rows,1);
      assert.deepEqual([state.count,state.badge,state.flags,state.blocked,state.search],[0,0,0,0,0]);
      assert.doesNotMatch(state.hub,/遗留提醒|需要你 ·|需要你，/);
      assert.doesNotMatch(state.legacy,/1 个需要你/);
      assert.equal(state.status,patch.subagentsWorking?"working":"idle");
      assert.equal(state.word,patch.subagentsWorking?"后台运行中":"空闲");
    }
    for (const interaction of [
      {kind:"permission",source:"terminal",prompt:"允许操作吗？"},
      {kind:"question",source:"structured_tool",choices:[{key:"1",label:"继续"}]},
    ]) {
      const live=await render({interaction});
      assert.deepEqual([live.count,live.badge,live.flags,live.blocked,live.search],[1,1,1,1,1]);
      assert.match(live.hub,/需要你 · 1/);
      assert.equal(live.semantic,"需要你");
    }
    const error=await render({errored:true});
    assert.equal(error.semantic,"出错了");
    assert.match(error.hub,/出错了/);
  });
});
