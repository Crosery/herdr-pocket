import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutLegacyMobileLayout } from "../src/lib/mobileUiDefaultPolicy.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const retired = { mobileUiV3: false, mobileUiClassicLocked: true, mobileUiDefaultPolicyVersion: 1 };

test("retire only the old phone-layout choice, including a deliberate Classic lock", () => {
  for (const h5LayoutMode of ["mobile", "auto", "desktop"]) {
    for (const defaultAgentMode of ["chat", "term"]) {
      const preferences = { h5LayoutMode, defaultAgentMode, theme: "dark", foldedGroups: ["workspace"] };
      for (const mobileUiV3 of [false, true, undefined]) {
        const source = Object.freeze({ ...preferences, ...retired, mobileUiV3 });
        const migrated = withoutLegacyMobileLayout(source);
        assert.deepEqual(migrated, preferences);
        assert.deepEqual(withoutLegacyMobileLayout(migrated), preferences);
      }
    }
  }
});

const entry = String.raw`
import {createElement as h, useState} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {Provider} from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/mobile-phone.css";
import "/src/styles/tea-house.css";

window.run = async old => {
  const key = "herdr-pocket-client-prefs-v1";
  // Upgrade an existing isolated browser profile, including a stale bookmarked URL.
  localStorage.setItem(key,JSON.stringify({...old,theme:"dark",h5LayoutMode:"mobile",defaultAgentMode:"term"}));
  history.replaceState(null,"","?mobileUiV3=0");
  const {settingsStore,liveStore,updateSettings,flushSettingsPersistenceNow} = await import("/src/lib/store.ts");
  const {DEMO_URL} = await import("/src/lib/demoIdentity.ts");
  const {assistantStore} = await import("/src/lib/assistant.ts");
  const {ToastProvider} = await import("/src/components/PocketUI.tsx");
  const {MobileAppShell} = await import("/src/mobile/MobileAppShell.tsx");
  const {TeaHouseSideCardPanel} = await import("/src/components/TeaHouseSurface.tsx");
  settingsStore.set({server:DEMO_URL});
  const {mockApi} = await import("/src/lib/mock.ts");
  const {WEB_QUICK_SESSIONS_STORAGE_PREFIX,isEligibleWebQuickSessionAgent} = await import("/src/mobile/mobileQuickSessions.ts");
  mockApi.connect();
  const pinned = Object.values(liveStore.get().agents).flat().find(isEligibleWebQuickSessionAgent).key;
  const bucket = WEB_QUICK_SESSIONS_STORAGE_PREFIX + DEMO_URL;
  localStorage.setItem(bucket,JSON.stringify({recentAgentKeys:[pinned],pinnedAgentKeys:[pinned]}));
  window.pinnedKey = pinned;
  window.readPins = () => JSON.parse(localStorage.getItem(bucket)).pinnedAgentKeys;
  updateSettings({...old, notifications:!settingsStore.get().notifications});
  flushSettingsPersistenceNow();
  const saved = JSON.parse(localStorage.getItem(key));
  const noop = () => {};
  const root = createRoot(document.getElementById("test"));
  function Shell(){
    const [tab,onTab] = useState("devices");
    return h(MobileAppShell,{tab,onTab,selectedAgentKey:null,onSelectAgent:noop,workbenchAgent:null,
      onOpenWorkbench:noop,onPairPhone:noop,onConnectRelay:noop,banner:null,overlays:null,fontSize:"inherit"});
  }
  window.partners = enabled => flushSync(()=>assistantStore.set({
    settings:{ ...assistantStore.get().settings, teaHouseEnabled:enabled }
  }));
  window.desktopPartner = () => {
    const expand = () => { window.expanded = true; };
    flushSync(()=>root.render(h(Provider,null,h(ToastProvider,null,h(TeaHouseSideCardPanel,{onExpandFull:expand})))));
  };
  window.partners(false);
  flushSync(()=>root.render(h(Provider,null,h(ToastProvider,null,h(Shell)))));
  return {
    obsolete:Object.keys(old).filter(k=> k in settingsStore.get() || k in saved),
    mode:saved.h5LayoutMode,defaultView:saved.defaultAgentMode,theme:saved.theme
  };
};
`;

test("upgraded H5 profiles keep tasks, gated partners and a one-step return on the same phone navigation", async t => {
  await runRendererProbe(t, { entry, entries: ["src/mobile/MobileAppShell.tsx"] }, async page => {
    await page.setViewport(390, 844);
    const state = await page.evalJson(`run(${JSON.stringify(retired)})`);
    assert.deepEqual(state, { obsolete: [], mode: "mobile", defaultView: "term", theme: "dark" });
    const item = (id: string) => `document.querySelector('[data-testid="${id}"]')`;
    async function click(id: string, next: string) {
      await page.waitFor(item(id));
      await page.evalJson(`${item(id)}.click()`);
      await page.waitFor(item(next));
    }

    await click("mp-exp-tab-more", "phone-more-tasks");
    assert.equal(await page.evalJson(`!!${item("phone-more-partners")}`), false);
    await click("phone-more-tasks", "mobile-tasks-back-btn");
    await click("mobile-tasks-back-btn", "mp-exp-tab-devices");
    assert.equal(await page.evalJson(`${item("mp-exp-tab-devices")}.getAttribute("aria-current")`), "page");
    await page.evalJson("partners(true)");
    await click("mp-exp-tab-more", "phone-more-partners");
    await click("phone-more-partners", "phone-partners-back");
    assert.equal(await page.evalJson(`!!${item("tea-side-toggle-wide-btn")}`), false);
    assert.equal(await page.evalJson(`!!${item("tea-side-open-full-btn")}`), false);
    const drift = await page.evalJson(`(() => {
      const panel = ${item("tea-comp-toolbar")};
      const center = node => { const r = node.getBoundingClientRect(); return r.left + r.width / 2; };
      return Math.abs(center(panel) - center(panel.querySelector("[role=tablist]")));
    })()`);
    assert.ok(drift <= 4, "partner tabs must remain inside the QA 4px center tolerance: " + drift);
    await click("tea-comp-tab-contacts", "tea-contact-row");
    await click("tea-comp-tab-chats", "tea-side-dm-row");
    await click("tea-side-dm-row", "tea-side-thread-back-btn");
    await click("tea-side-thread-back-btn", "phone-partners-back");
    await click("phone-partners-back", "mp-exp-tab-devices");
    assert.equal(await page.evalJson(`${item("mp-exp-tab-devices")}.getAttribute("aria-current")`), "page");
    await click("mp-exp-tab-more", "phone-more-settings");
    await click("phone-more-settings", "phone-setting-labs");
    await click("phone-setting-labs", "phone-settings-back");
    await page.waitFor('document.querySelector(".phone-detail")?.innerText.includes("伙伴")');
    assert.doesNotMatch(await page.evalJson("document.body.innerText"), /经典布局|切回经典|聚焦极简布局|实验性新版界面/);
    await click("phone-settings-back", "phone-setting-labs");
    await click("phone-settings-back", "mp-exp-tab-devices");
    assert.equal(await page.evalJson(`${item("mp-exp-tab-devices")}.getAttribute("aria-current")`), "page");
    const key = await page.evalJson("window.pinnedKey");
    const pin = "mobile-qs-pin-" + key;
    await click("mp-exp-tab-agents", "mp-exp-scope-trigger");
    await click("mp-exp-scope-trigger", pin);
    assert.equal(await page.evalJson(`${item(pin)}.getAttribute("aria-pressed")`), "true");
    await page.evalJson(`${item(pin)}.click()`);
    await page.waitFor("readPins().length === 0");
    await page.evalJson(`${item(pin)}.click()`);
    await page.waitFor("readPins()[0] === window.pinnedKey");
    await page.setViewport(1440, 900);
    await page.evalJson("desktopPartner()");
    await page.waitFor(item("tea-side-toggle-wide-btn"));
    assert.equal(await page.evalJson(`!!${item("phone-partners-back")}`), false);
    await page.evalJson(`${item("tea-side-toggle-wide-btn")}.click()`);
    await page.waitFor('document.querySelector(".tea-side-panel.is-wide")');
    await page.evalJson(`${item("tea-side-open-full-btn")}.click()`);
    await page.waitFor("window.expanded === true");
  });
});
