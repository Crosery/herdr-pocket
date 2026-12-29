import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  assistantPhoneStore as phone, hydrateSocialPhoneSnapshot, openAssistantPhoneThread, resetAssistantPhoneSession,
  setAssistantPhoneOpen, updateAssistantPhoneDraft,
} from "../src/lib/assistantPhoneState";
import {
  backInPhone, launchPhoneSection, openPartnerPage, openPhone, phoneNavigationStore as nav,
  resetPhoneNavigation, showAssistantPhone,
} from "../src/lib/phoneNavigation";
import {runRendererProbe} from "./_v0347Renderer.mjs";

const sections = ["subscriptions", "accounts", "partners", "sources"] as const;
function team(generationUid = "current") {
  hydrateSocialPhoneSnapshot({
    assistants: ["main", "helper"].map(id => ({
      id, name: id, roleLabel: id, generationUid, connectedChannels: [],
    })),
    accounts: [], threads: [], onlineChannelCount: 0,
  });
}
afterEach(() => {
  resetAssistantPhoneSession();
  resetPhoneNavigation();
});

test("every pair of cockpit shortcuts returns to the original open or collapsed state in one step", () => {
  team();
  for (const open of [false, true]) for (const first of sections) for (const second of sections) {
    openPhone("messages");
    openAssistantPhoneThread("conversation");
    updateAssistantPhoneDraft("conversation", "未发送的原稿");
    setAssistantPhoneOpen(open);
    launchPhoneSection(first);
    launchPhoneSection(second);
    assert.equal(nav.get().route, second === "partners" ? "partners" : "sources");
    assert.equal(nav.get().sourceFocus, second === "accounts" || second === "subscriptions" ? second : null);
    assert.equal(phone.get().accountRosterOpen, second !== "partners");
    assert.equal(phone.get().activeThreadId, null);
    assert.ok(backInPhone());
    assert.equal(nav.get().route, "messages");
    assert.equal(phone.get().open, open);
    assert.equal(phone.get().accountRosterOpen, false);
    assert.equal(phone.get().activeThreadId, "conversation");
    assert.equal(phone.get().draftsByKey.conversation, "未发送的原稿");
    assert.equal(backInPhone(), false);
  }
});

test("a nested profile consumes only its own back step and an explicit new tab discards the shortcut", () => {
  team();
  openPhone("dress");
  launchPhoneSection("partners");
  openPartnerPage({kind:"profile", id:"peer"});
  assert.ok(backInPhone());
  assert.equal(nav.get().route, "partners");
  assert.equal(nav.get().page, null);
  assert.ok(backInPhone());
  assert.equal(nav.get().route, "dress");
  launchPhoneSection("accounts");
  openPhone("sources");
  assert.equal(backInPhone(), false);
  launchPhoneSection("partners");
  setAssistantPhoneOpen(false);
  showAssistantPhone("main");
  assert.equal(backInPhone(), false);
});

test("main account inspection returns to the teammate but never reattaches a replaced identity's thread", () => {
  team();
  openPhone("messages", "helper");
  openAssistantPhoneThread("private");
  launchPhoneSection("accounts", "main");
  assert.equal(phone.get().activeAssistantId, "main");
  assert.ok(backInPhone());
  assert.equal(phone.get().activeAssistantId, "helper");
  assert.equal(phone.get().activeThreadId, "private");
  launchPhoneSection("subscriptions");
  team("replacement");
  assert.ok(backInPhone());
  assert.equal(phone.get().activeThreadId, null);
  assert.equal(nav.get().route, "messages");
  assert.equal(nav.get().command, null);
});

const entry = String.raw`
import {createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {ToastProvider} from "/src/components/PocketUI.tsx";
import {AssistantPhoneSurface} from "/src/components/AssistantPhoneSurface.tsx";
import {applyAssistantPhonePreviewSeed,computeAssistantPhoneLayout} from "/src/lib/assistantPhoneState.ts";
import {BUILTIN_PHONE_SKINS, startPhoneSkinTryOn} from "/src/lib/phoneSkinStore.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/assistant-call.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/phone-skin-gallery.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-pages.css";
applyAssistantPhonePreviewSeed({open:true,assistants:[{id:"main",name:"助理",roleLabel:"主助理",connectedChannels:[]}]});
const root=createRoot(document.getElementById("test"));
flushSync(()=>root.render(h(ToastProvider,null,h(AssistantPhoneSurface,{
  layout:computeAssistantPhoneLayout(innerWidth,0,true),onOpenConnectionsDrawer:()=>{},
}))));
window.skins=BUILTIN_PHONE_SKINS.map(s=>s.id);
window.run=(id,theme)=>{
  document.documentElement.dataset.theme=theme;
  flushSync(()=>startPhoneSkinTryOn("main",id));
  const el=document.querySelector(".ap-shell");
  const style=getComputedStyle(el);
  const screen=el.querySelector(".ap-screen");
  const skin=BUILTIN_PHONE_SKINS.find(s=>s.id===id);
  const expected=skin.defaultCustomization;
  const lug=el.querySelector(":scope > .psg-charm-lug.is-stage");
  const glint=el.querySelector(":scope > .psg-chamfer-glint");
  const fullyVisible=node=>{
    const r=node.getBoundingClientRect();
    if(r.left<0 || r.top<0 || r.right>innerWidth || r.bottom>innerHeight)return false;
    for(let p=node.parentElement;p;p=p.parentElement) {
      const frame=p.getBoundingClientRect(), css=getComputedStyle(p);
      if(css.overflowX!=="visible" && (r.left<frame.left || r.right>frame.right))return false;
      if(css.overflowY!=="visible" && (r.top<frame.top || r.bottom>frame.bottom))return false;
    }
    return true;
  };
  const center=button=>{
    const r=button.getBoundingClientRect();
    return r.width>0 && r.height>0 && r.top>=0 && r.bottom<=innerHeight && r.left>=0 && r.right<=innerWidth && button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
  };
  return {
    size:[innerWidth,innerHeight,el.clientHeight,el.getBoundingClientRect().top,el.querySelector(".ap-list-pane").clientHeight],
    skin:el.dataset.skin===id && el.dataset.finish===expected.frameFinish && el.dataset.texture===skin.texture,
    glint:!!glint && glint.getBoundingClientRect().height>0 && getComputedStyle(glint).pointerEvents==="none",
    charm:expected.charm==="none" ? !lug : lug?.dataset.charm===expected.charm && getComputedStyle(lug).pointerEvents==="none" && fullyVisible(lug),
    fitted:style.backgroundImage,
    print:getComputedStyle(screen,"::before").backgroundImage,
    missed:[...el.querySelectorAll("button")].filter(el=>!center(el)).map(el=>{
      const r=el.getBoundingClientRect();
      return [el.dataset.testid,r.x,r.y,r.width,r.height,document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.className];
    }),
  };
};
`;

test("each built-in fitting reaches the actual shell, glass and strap without blocking keys", async t => {
  await runRendererProbe(t, {entry,entries:["src/components/AssistantPhoneSurface.tsx"]}, async page => {
    await page.setViewport(768, 420);
    await page.waitFor("document.querySelector('.ap-wallpaper') && document.querySelector('.ap-cover')");
    await page.evalJson("Promise.allSettled(document.getAnimations().filter(a=>a.effect.getTiming().iterations===1).map(a=>a.finished))");
    const skins = await page.evalJson("window.skins");
    for (const theme of ["light","dark"]) {
      const finishes = new Set(), textures = new Set();
      for (const skin of skins) {
        const r = await page.evalJson("window.run("+JSON.stringify(skin)+","+JSON.stringify(theme)+")");
        assert.deepEqual(r.missed,[],JSON.stringify(r));
        assert.ok(r.skin && r.glint && r.charm, JSON.stringify({skin,theme,r}));
        assert.notEqual(r.fitted, "none");
        assert.notEqual(r.print, "none");
        finishes.add(r.fitted);
        textures.add(r.print);
      }
      assert.equal(finishes.size,skins.length);
      assert.equal(textures.size,skins.length);
    }
  });
});

const inboxEntry = entry + String.raw`
import {assistantSourcesStore} from "/src/lib/assistantSourcesStore.ts";
import {taskBoardStore} from "/src/lib/taskBoardStore.ts";
const account = {id:"port",bindingId:"binding",assistantId:"main",channel:"qq",displayName:"项目组",
  channelLabel:"应用",liveState:"connected",enabled:true,unreadCount:0,pendingCount:0};
const message = {id:"thread",assistantId:"main",bindingId:account.bindingId,channel:account.channel,
  chatType:"group",title:"设计组",senderSummary:"小林",snippet:"收到",messages:[],lastMessageAt:Date.now()};
const feed = {id:"board",name:"简报",kind:"rss",enabled:true,
  items:[{id:message.id,feedId:"board",title:"最新进度",publishedAt:message.lastMessageAt+1,summary:"计划已更新"}]};
flushSync(()=>{
  applyAssistantPhonePreviewSeed({open:true,accounts:[account],threads:[message]});
  taskBoardStore.resetForTest({tasks:[],feeds:[feed]});
  assistantSourcesStore.set({sources:[{id:"source",name:feed.name,kind:feed.kind,linkedFeedId:feed.id,enabled:true}]});
});
window.find=id=>document.querySelector('[data-testid="'+id+'"]');
window.order=()=>Array.from(document.querySelectorAll(".ap-row"),el=>el.dataset.testid);
window.settle=async()=>{
  await document.fonts.ready;
  await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  await Promise.allSettled(document.getAnimations().filter(a=>a.effect?.getTiming().iterations===1).map(a=>a.finished));
};
`;

test("compact inbox exposes real entries before scrolling; palette exit keeps filter, original skin and draft", async t => {
  await runRendererProbe(t, {entry:inboxEntry,entries:["src/components/AssistantPhoneSurface.tsx"]}, async page => {
    const click = async (id: string, next: string) => {
      const target = await page.evalJson(`(async()=>{
        await settle();
        const el=find(${JSON.stringify(id)}), r=el.getBoundingClientRect();
        const x=r.x+r.width/2, y=r.y+r.height/2;
        return {x,y,hit:r.width>0 && r.height>0 && r.left>=0 && r.top>=0 && r.right<=innerWidth &&
          r.bottom<=innerHeight && el.contains(document.elementFromPoint(x,y))};
      })()`);
      assert.ok(target.hit, id);
      for (const type of ["mouseMoved","mousePressed","mouseReleased"])
        await page.send("Input.dispatchMouseEvent",{type,x:target.x,y:target.y,button:"left",clickCount:1});
      await page.waitFor("!!find("+JSON.stringify(next)+")");
    };
    await page.setViewport(1440,900);
    assert.deepEqual(page.pageErrors, []);
    await page.waitFor('window.order?.().length === 2');
    const update = "phone-update-row", social = "assistant-phone-row-thread";
    assert.deepEqual(await page.evalJson("order()"),[update,social]);
    assert.deepEqual(await page.evalJson('Array.from(document.querySelectorAll(".ap-navigation button"),b=>b.textContent)'), ["消息","来源"]);
    assert.deepEqual(await page.evalJson('Array.from(document.querySelectorAll(".ap-inbox-filter button"),b=>b.textContent)'), ["全部","外部应用","动态"]);
    await click("phone-filter-updates",update);
    await page.waitFor('order().length===1');
    await click(update,"phone-brief-detail");
    assert.match(await page.evalJson('find("phone-brief-detail").innerText'), /计划已更新/);
    await click("phone-brief-back",update);
    assert.deepEqual(await page.evalJson("order()"),[update]);
    await click("phone-filter-all",social);
    await click("assistant-phone-tab-sources","phone-source-account-port");
    await click("phone-source-account-port","phone-clear-account");
    assert.deepEqual(await page.evalJson("order()"),[social]);
    await click(social,"assistant-phone-reply-input");
    await click("assistant-phone-reply-input","assistant-phone-thread-view");
    const draft = "只写入未发送的草稿";
    await page.send("Input.insertText",{text:draft});
    const original = await page.evalJson('find("assistant-phone-shell").dataset.skin');
    await click("assistant-phone-skin-btn","phone-dressup-studio");
    const alternate = await page.evalJson('skins.find(id=>id!==find("assistant-phone-shell").dataset.skin)');
    await click("dressup-skin-"+alternate,"phone-command-back");
    await page.waitFor('find("assistant-phone-shell").dataset.skin==='+JSON.stringify(alternate));
    await click("phone-command-back","assistant-phone-reply-input");
    assert.equal(await page.evalJson('find("assistant-phone-shell").dataset.skin'),original);
    assert.equal(await page.evalJson('find("assistant-phone-reply-input").value'),draft);
    await click("assistant-phone-back-btn","phone-clear-account");
    await click("phone-clear-account",social);
    await page.waitFor('!find("phone-clear-account")');
    await click("phone-filter-all",update);
    assert.deepEqual(await page.evalJson("order()"),[update,social]);
  });
});
