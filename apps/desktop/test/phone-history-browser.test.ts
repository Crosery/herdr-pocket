import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h, useRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { AssistantPhoneThreadPane } from "/src/components/AssistantPhoneThreadPane.tsx";
import { assistantPhoneStore, openAssistantPhoneThread, setAssistantPhoneOpen } from "/src/lib/assistantPhoneState.ts";
import { loadSocialPhoneState } from "/src/lib/assistantPhoneClient.ts";
import { settingsStore } from "/src/lib/store.ts";
import { startRelayLink, stopRelayLink } from "/src/lib/relay.ts";
import "/src/styles/tokens.css";
import "/src/styles/assistant-phone.css";
const root = createRoot(document.getElementById("test"));
const server = "https://offline.invalid";
const account = { id:"bind", bindingId:"bind", assistantId:"main", connectorId:"feed", channel:"feishu",
  channelLabel:"飞书", enabled:true, ownerPaired:true, liveState:"connected", botName:"测试号", updatedAt:100 };
const row = (id, text) => ({ ...account, id, text, roomId:"group", threadId:"thread", createdAt:100,
  senderName:"甲", senderKind:"external" });
const first = row("m1","归档中的历史"), observed = row("m2","当前打开的消息"), incoming = row("m3","延迟到达");
const live = { ...account, id:"thread", roomId:"group", title:"测试会话", chatType:"group",
  senderSummary:"甲", snippet:observed.text, avatarInitial:"甲", status:"unreplied", takenOver:true,
  beforeMessageId:"m2", messages:[observed], unreadCount:2, lastMessageAt:100 };
const unread = new Set(["m1","m2"]);
const receipts = [], errors = [];
window.WebSocket = class { static OPEN = 1; readyState = 0; close() { this.readyState=3; } };
window.fetch = async (input, init) => {
  const url = new URL(input);
  const path = url.pathname;
  if (url.origin !== server) throw new Error("unexpected transport");
  if (path === "/v1/logs") return Response.json({ok:true}); // Local lifecycle diagnostics only.
  if (path.endsWith("/state")) return Response.json({ok:true, assistants:[{id:"main",kind:"main",name:"主助理"}],
    accounts:[account], threads:[live], recentActivity:[], onlineChannelCount:1});
  if (path.endsWith("/history")) {
    if (url.searchParams.get("before") !== "m2" || url.searchParams.get("assistantId") !== "main") errors.push("cursor");
    return Response.json({ok:true, thread:{...live,beforeMessageId:undefined,messages:[first]}});
  }
  if (path.endsWith("/read")) {
    unread.add("m3");
    const ids = JSON.parse(init.body).visibleMessageIds;
    receipts.push(ids);
    for (const id of ids) unread.delete(id);
    return Response.json({ok:true, thread:{...live,messages:[observed,incoming],unreadCount:unread.size}});
  }
  errors.push(path);
  return Response.json({ok:false},{status:404});
};
function Screen() {
  const phone = assistantPhoneStore.use(s => s);
  return h(AssistantPhoneThreadPane, {phone, thread:phone.threads[0], currentAssistant:phone.assistants[0],
    activeThreadAccount:phone.accounts[0], activeThreadIsoKey:"main/room", threadScrollRef:useRef(null),
    onSendTakeover:()=>errors.push("reply"), onHandoff:()=>errors.push("release")});
}
window.inspectPhone = () => ({
  receipts, errors, count:assistantPhoneStore.get().accounts[0]?.unreadCount, balance:[...unread],
  composer:!!document.querySelector(".ap-composer input"), body:document.querySelector(".ap-messages")?.innerText,
});
window.byTest = name => document.querySelector('[data-testid="'+name+'"]');
window.run = async () => {
  settingsStore.set({server,deviceId:"fixture",notifications:false});
  startRelayLink(server,"local-fixture");
  if (!await loadSocialPhoneState()) return false;
  flushSync(() => {
    setAssistantPhoneOpen(true);
    openAssistantPhoneThread("thread");
    root.render(h(ToastProvider,null,h(Screen)));
  });
  return true;
};
window.closePhone = () => { root.unmount(); stopRelayLink(); };
`;

test("live pane acknowledges only its rendered page; history is read-only and never consumes a delayed arrival", async t => {
  await runRendererProbe(t, { entry, entries: ["src/components/AssistantPhoneThreadPane.tsx"] }, async page => {
    assert.equal(await page.evalJson("run()"), true);
    await page.waitFor('inspectPhone().receipts.length===1');
    const live = await page.evalJson("inspectPhone()");
    assert.deepEqual(live.receipts, [["m2"]]);
    assert.deepEqual(live.balance, ["m1", "m3"]);
    assert.equal(live.composer, true);
    assert.match(live.body, /当前打开的消息/);
    await page.evalJson('byTest("phone-older-messages").click()');
    await page.waitFor('!!byTest("phone-live-messages") && inspectPhone().count===1');
    const history = await page.evalJson("inspectPhone()");
    assert.match(history.body, /归档中的历史/);
    assert.doesNotMatch(history.body, /当前打开的消息/);
    assert.equal(history.composer, false);
    assert.deepEqual(history.receipts, [["m2"], ["m1"]]);
    await page.evalJson('byTest("phone-live-messages").click()');
    await page.waitFor('inspectPhone().composer');
    const returned = await page.evalJson("inspectPhone()");
    assert.deepEqual(returned.balance, ["m3"]);
    assert.deepEqual(returned.errors, []);
    await page.evalJson("closePhone()");
  });
});
