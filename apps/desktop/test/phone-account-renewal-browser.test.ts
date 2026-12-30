import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { AssistantPhoneAccountRoster } from "/src/components/AssistantPhoneAccountRoster.tsx";
import { assistantPhoneStore, hydrateSocialPhoneSnapshot } from "/src/lib/assistantPhoneState.ts";
import { filterInbox } from "/src/lib/phoneNavigation.ts";
import { settingsStore } from "/src/lib/store.ts";
import { DEMO_URL } from "/src/lib/mock.ts";
settingsStore.set({server:DEMO_URL});
const root = createRoot(document.getElementById("test"));
function Roster() {
  const activeAccountId = assistantPhoneStore.use(s => s.activeAccountId);
  const accounts = assistantPhoneStore.use(s => s.accounts);
  return h(AssistantPhoneAccountRoster, {
    assistantId:"main", accounts, activeAccountId, searchQuery:"", onSearchChange:()=>{}, focus:"accounts",
    onSelectAccount: id => filterInbox(id ? "social" : "all", id),
  });
}
window.run = (next, selector) => {
  const button = id => document.querySelector('[data-testid="phone-source-' + id + '"]');
  flushSync(() => {
    if (next) hydrateSocialPhoneSnapshot({
      accounts: [{id:next, assistantId:"main", bindingId:next, connectorId:"same", channel:"feishu",
        channelLabel:"飞书", displayName:"同名", enabled:true, liveState:"connected", unreadCount:0}],
      assistants:[{id:"main", kind:"main"}], threads:[], onlineChannelCount:1,
    });
    if (selector) button(selector).click();
    root.render(h(ToastProvider,null,h(Roster)));
  });
  const pressed = id => button(id)?.getAttribute("aria-pressed");
  const id = assistantPhoneStore.get().accounts[0].id;
  return [assistantPhoneStore.get().activeAccountId, pressed("all"), pressed("account-" + id),
    !!document.querySelector('[data-testid="phone-source-unavailable"]')];
};
`;

test("a replaced binding is neither the new same-name account nor all messages until explicitly selected", async t => {
  await runRendererProbe(t, { entry, entries: ["src/components/AssistantPhoneAccountRoster.tsx"] }, async page => {
    const view = (next?: string, click?: string) => page.evalJson(`window.run(${JSON.stringify(next)},${JSON.stringify(click)})`);
    assert.deepEqual(await view("old"), [null, "true", "false", false]);
    assert.deepEqual(await view(undefined, "account-old"), ["old", "false", "true", false]);
    assert.deepEqual(await view("new"), ["old", "false", "false", true]);
    assert.deepEqual(await view(undefined, "account-new"), ["new", "false", "true", false]);
    assert.deepEqual(await view("again"), ["new", "false", "false", true]);
    assert.deepEqual(await view(undefined, "all"), [null, "true", "false", false]);
  });
});
