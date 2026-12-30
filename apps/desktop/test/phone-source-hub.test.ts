import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Exercise real stores. Even a valid article URL must never offer a handoff out of the phone.
const entry = String.raw`
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { SOCIAL_QR_PLATFORMS } from "@herdr-pocket/protocol";
import { settingsStore } from "/src/lib/store.ts";
import { DEMO_URL } from "/src/lib/mock.ts";
import { AssistantPhoneAccountRoster } from "/src/components/AssistantPhoneAccountRoster.tsx";
import { PhoneBriefDetail, usePhoneBriefs } from "/src/components/AssistantPhoneJournalTab.tsx";
import { assistantPhoneStore, computeAssistantPhoneLayout } from "/src/lib/assistantPhoneState.ts";
import { assistantSourcesStore } from "/src/lib/assistantSourcesStore.ts";
import { assistantConfigStore } from "/src/lib/assistant.ts";
import { taskBoardStore } from "/src/lib/taskBoardStore.ts";
import { filterInbox, phoneNavigationStore } from "/src/lib/phoneNavigation.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-pages.css";

settingsStore.set({server:DEMO_URL});
const account = (id, displayName, assistantId = "main") => ({
  id, assistantId, displayName, channelLabel: "工作号", enabled: true, liveState: "connected", unreadCount: 0,
});
const accounts = [
  account("visits", "参观接待"),
  account("guides", "展览导赏"),
  { ...account("paused", "暂停的账号"), enabled: false },
  { ...account("backup", "另一个名称很长的工作账号"), accountHint: "https://pocket.example.com/private-account-hint", liveState: "error" },
  { ...account("primary", "展览事务"), unreadCount: 1, avatarUrl: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>" },
  account("other", "另一位的账号", "other"),
];
const sources = [
  {id:"news", name:"展讯", enabled:true, linkedFeedId:"current"},
  {id:"old", name:"旧刊", enabled:false, linkedFeedId:"cached"},
  {id:"off", name:"停止同步", enabled:true, linkedFeedId:"disabled"},
  {id:"pending", name:"同步中断", enabled:true, linkedFeedId:"missing"},
];
assistantConfigStore.set({config:{ connectors:[
  { id:"legacy", label:"旧订阅", kind:"rss", enabled:false },
  { id:"duplicate", label:"旧刊", kind:"rss", enabled:true },
  { id:"notify", label:"活动提醒", role:"subscription", enabled:true },
  { id:"social", label:"不是订阅", role:"im", kind:"webhook", enabled:true },
  { id:"managed", label:"导赏报名与讲解机器人", role:"im", kind:"qq", enabled:true, liveState:"needs_credentials" },
]}});
const feed = (id, title, enabled = true) => ({
  id, enabled, items:[{ id:"item", feedId:id, title, summary:"第一段\n<em>第二段</em>" }],
});
function refresh(url) {
  const current = feed("current", "本期原文");
  current.items[0].url = url;
  current.items.push({id:"orphan", feedId:"disabled", title:"混入的旧条目"});
  taskBoardStore.resetForTest({tasks:[], feeds:[
    current, feed("cached","过期消息"), feed("disabled","已禁用消息",false),
  ]});
  assistantSourcesStore.set({sources, pocketInternalEnabled:false});
}
const root = createRoot(document.getElementById("test"));
window.calls = [];
window.expectedPlatforms = SOCIAL_QR_PLATFORMS.map(id => "social-platform-" + id);
window.open = (...args) => { calls.push(args); return null; };
window.byId = id => document.querySelector('[data-testid="' + id + '"]');
window.inbox = () => [phoneNavigationStore.get().filter, assistantPhoneStore.get().activeAccountId];
let retained;
function View({focus, detail}) {
  const id = assistantPhoneStore.use(s => s.activeAssistantId);
  const activeAccountId = assistantPhoneStore.use(s => s.activeAccountId);
  const [query, search] = useState("");
  const [setup, onSetup] = useState(null);
  const news = usePhoneBriefs(id);
  window.headlines = news.map(row => row.item.title);
  if (!retained) retained = news[0];
  const width = computeAssistantPhoneLayout(innerWidth, 0, true).phoneWidth;
  return h("div",{className:"ap-screen",style:{width,flex:"none",position:"relative"}},
    detail ? h(PhoneBriefDetail,{brief:retained, onBack:() => calls.push("back")}) :
      h(AssistantPhoneAccountRoster,{
        assistantId:id, accounts, activeAccountId, searchQuery:query, onSearchChange:search, focus, setup, onSetup,
        onSelectAccount:accountId => filterInbox(accountId ? "social" : "all",accountId),
      }));
}
document.documentElement.dataset.calm = "";
window.run = ({id = "main", focus = "accounts", detail = false, theme = "light"} = {}) => {
  document.documentElement.dataset.theme = theme;
  flushSync(() => {
    assistantPhoneStore.set({activeAssistantId:id});
    root.render(h(ToastProvider,null,h(View,{key:id,focus,detail})));
  });
};
window.refresh = url => flushSync(() => refresh(url));
window.unsubscribe = () => flushSync(() => assistantSourcesStore.set({
  sources: sources.map(s => ({...s,enabled:false})),
}));
refresh("https://pocket.example.com/story");
`;

test("source hub: owner-specific matrix, status/search, real selection, in-phone brief and live revocation", async t => {
  await runRendererProbe(t, {
    entry,
    entries: ["src/components/AssistantPhoneAccountRoster.tsx", "src/components/AssistantPhoneJournalTab.tsx"],
  }, async page => {
    const click = async (id: string) => {
      const hit = await page.evalJson(`(async () => {
        const el = byId(${JSON.stringify(id)});
        el.scrollIntoView({block:"center", behavior:"instant"});
        // CDP input follows the presented frame, not the synchronously updated scrollTop.
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const r = el.getBoundingClientRect(), x = r.x+r.width/2, y = r.y+r.height/2;
        return {x,y,r:r.toJSON(),cover:document.elementFromPoint(x,y)?.className,visible:r.top>=0 && r.left>=0 && r.bottom<=innerHeight && r.right<=innerWidth &&
          el.contains(document.elementFromPoint(x,y))};
      })()`);
      assert.ok(hit.visible, id + " " + JSON.stringify(hit));
      await page.send("Input.dispatchMouseEvent", { type:"mouseMoved", x:hit.x, y:hit.y });
      for (const type of ["mousePressed", "mouseReleased"])
        await page.send("Input.dispatchMouseEvent", { type, x:hit.x, y:hit.y, button:"left", clickCount:1 });
    };
    const inspectPage = async (id: string, label: string) => {
      await page.waitFor(`byId("${id}")?.getClientRects().length`);
      const result = await page.evalJson(`(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const section = byId("phone-source-setup");
        const root = section.closest(".ap-screen");
        const {x,y,width,height} = root.getBoundingClientRect();
        const clip = {x,y,width,height,scale:1};
        const targets = [...section.querySelectorAll("button, input")].filter(el=>el.getClientRects().length);
        return {
          clip,
          hosted:section.contains(byId("${id}")) && !byId("phone-source-hub").getClientRects().length,
          escaped:targets.filter(el=> {
            const r = el.getBoundingClientRect();
            return r.left < x || r.right > x + width;
          }).map(el=>el.dataset.testid || el.tagName),
          external:!!document.querySelector("a[href], [role=dialog], .v3-dot-drawer, [data-testid=settings-quick-connect-strip]"),
          disallowed:/过期消息|已禁用消息|混入的旧条目/.test(section.innerText),
          calls:window.calls,
        };
      })()`);
      const dir = process.env.PHONE_SCREENSHOT_DIR;
      if (dir) {
        const shot = await page.send("Page.captureScreenshot",{format:"png",clip:result.clip});
        writeFileSync(join(dir,label+".png"),Buffer.from(shot.data,"base64"));
      }
      assert.deepEqual(result.escaped,[],label);
      assert.ok(result.hosted && !result.external && !result.disallowed,label + JSON.stringify(result));
      assert.deepEqual(result.calls,[]);
    };
    // The device metrics change precedes the layout of vh-based ancestors. Never measure
    // the short dock against the preceding tall root, even when innerHeight already changed.
    for (const [width, height] of [[1440, 900], [820, 420]]) for (const theme of ["light", "dark"]) {
      await page.setViewport(width, height);
      await page.evalJson("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      await page.waitFor('document.getElementById("test").getBoundingClientRect().bottom <= innerHeight');
      await page.evalJson(`run({theme:"${theme}",focus:"subscriptions"})`);
      const matrix = await page.evalJson(`(() => {
        const hub = byId("phone-source-hub");
        const anchor = byId("assistant-phone-subscriptions").querySelector("header").getBoundingClientRect();
        return {
          widths:[hub.scrollWidth, hub.clientWidth],
          focused:anchor.top >= hub.getBoundingClientRect().top && anchor.bottom <= hub.getBoundingClientRect().bottom,
          accounts:[...hub.querySelectorAll(".ap-roster-brand-box")].length,
          states:Object.fromEntries([...hub.querySelectorAll("li")].map(el=>[el.firstChild.textContent, el.dataset.status])),
          exposed:/private-account-hint|另一位的账号|过期消息|本期原文|已禁用消息/.test(hub.outerHTML) ||
            /不是订阅/.test(byId("assistant-phone-subscriptions")?.outerHTML || ""),
          headlines,
        };
      })()`);
      assert.equal(matrix.widths[0], matrix.widths[1], theme);
      assert.equal(matrix.focused, true, theme);
      assert.equal(matrix.exposed, false);
      assert.equal(matrix.accounts, 5);
      assert.deepEqual(matrix.headlines, ["本期原文"]);
      assert.deepEqual(matrix.states, {
        工作动态:"paused", 展讯:"active", 旧刊:"paused", 停止同步:"paused",
        同步中断:"error", 旧订阅:"paused", 活动提醒:"active",
      });
      const label = `${width}-${theme}`;
      await click("phone-add-subscription");
      await inspectPage("assistant-add-source-inline", label+"-subscriptions");
      await click("phone-source-setup-back");
      assert.equal(await page.evalJson('document.activeElement === byId("phone-add-subscription")'),true);
      await page.evalJson(`run({theme:"${theme}"})`);
      assert.equal(await page.evalJson('byId("phone-source-hub").scrollTop'), 0);
      await click("phone-add-connection");
      await inspectPage("assistant-connector-space", label+"-connections");
      const renderedPlatforms = await page.evalJson('Array.from(byId("social-platform-list").querySelectorAll("button"),el=>el.dataset.testid)');
      for (const expectedId of await page.evalJson("expectedPlatforms")) {
        assert.ok(renderedPlatforms.includes(expectedId), `missing ${expectedId} in ${JSON.stringify(renderedPlatforms)}`);
      }
      assert.equal(await page.evalJson('!!byId("social-manage-managed")'),true);
      await click("social-account-add-btn");
      await click("social-platform-qq");
      await inspectPage("social-account-inline-form", label+"-manual");
      await click("social-mode-qr");
      await page.waitFor('document.querySelector(".v3-social-qr-frame img")?.naturalWidth > 0');
      await inspectPage("social-qr-provision-stage", label+"-qr");
      await click("phone-source-setup-back");
      await click("phone-source-setup-back");
      assert.equal(await page.evalJson('!!byId("phone-source-setup")'), false);
    }
    assert.equal(await page.evalJson('!!byId("phone-source-account-primary").querySelector("img")'), true);
    assert.equal(await page.evalJson('!!byId("phone-source-subscription-duplicate")'), false);
    assert.deepEqual(await page.evalJson(`Array.from(byId("phone-source-hub").querySelectorAll("button, a"),
      el => el.dataset.testid).filter(id => id && !id.startsWith("phone-notify-") && id !== "phone-desktop-notify-toggle")`), [
      "phone-add-connection", "phone-source-all", "phone-source-account-visits", "phone-source-account-guides",
      "phone-source-account-paused", "phone-source-account-backup", "phone-source-account-primary",
      "phone-manage-legacy", "phone-manage-duplicate", "phone-manage-notify", "phone-manage-social",
      "phone-manage-managed", "phone-add-subscription",
    ]);
    await click("phone-source-account-primary");
    assert.deepEqual(await page.evalJson("inbox()"), ["social", "primary"]);
    assert.deepEqual(await page.evalJson(`[...document.querySelectorAll('[aria-pressed="true"]')].map(el=>el.dataset.testid)`),
      ["phone-source-account-primary"]);
    await click("phone-source-all");
    assert.deepEqual(await page.evalJson("inbox()"), ["all", null]);
    await click("assistant-phone-account-search");
    await page.send("Input.insertText", {text:"已暂停"});
    await page.waitFor('!byId("phone-source-account-primary") && byId("phone-source-account-paused")');
    assert.ok(await page.evalJson('!!byId("phone-source-subscription-old")'));
    await click("phone-add-connection");
    await page.waitFor('!!byId("assistant-connector-space")');
    await page.evalJson('run({id:"other"})');
    assert.equal(await page.evalJson('!!byId("phone-source-setup") || !!byId("phone-add-connection") || !!byId("phone-add-subscription")'), false);
    assert.equal(await page.evalJson('!!byId("assistant-phone-subscriptions")'), false);
    assert.equal(await page.evalJson('!!byId("phone-source-account-other")'), true);
    assert.deepEqual(await page.evalJson("headlines"), []);

    await page.evalJson("run({detail:true})");
    assert.equal(await page.evalJson("document.querySelector('article p').textContent"), "第一段\n<em>第二段</em>");
    assert.equal(await page.evalJson("!!document.querySelector('article em,article time')"), false);
    assert.deepEqual(await page.evalJson(`Array.from(byId("phone-brief-detail").querySelectorAll("button, a"),
      el => el.dataset.testid)`), ["phone-brief-back"]);
    assert.deepEqual(await page.evalJson("calls"), []);
    for (const raw of ["javascript:void(0)", "data:text/plain,hello", "/relative", "https://user@pocket.example.com", "https://"]) {
      await page.evalJson(`refresh(${JSON.stringify(raw)})`);
      assert.equal(await page.evalJson('!!document.querySelector("article button, article a")'), false, raw);
    }
    await page.evalJson('run({id:"other",detail:true})');
    assert.doesNotMatch(await page.evalJson("document.body.innerText"), /展讯|本期原文|第一段/);
    await page.evalJson("run({detail:true})");
    assert.match(await page.evalJson("document.body.innerText"), /本期原文/);
    await page.evalJson("unsubscribe()");
    assert.deepEqual(await page.evalJson("headlines"), []);
    assert.doesNotMatch(await page.evalJson("document.body.innerText"), /展讯|本期原文|第一段/);
    await click("phone-brief-back");
    assert.equal(await page.evalJson("calls.at(-1)"), "back");
  });
});
