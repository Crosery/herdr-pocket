import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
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
  // Identity generation replacement immediately resets stale shortcuts & thread state to home.
  assert.equal(backInPhone(), false);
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
  layout:computeAssistantPhoneLayout(innerWidth,0,true),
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
    await page.waitFor('window.order?.().length === 1');
    const social = "assistant-phone-row-thread";
    assert.deepEqual(await page.evalJson("order()"),[social]);
    assert.deepEqual(await page.evalJson('Array.from(document.querySelectorAll(".ap-navigation button"),b=>b.textContent)'), ["消息","伙伴","动态","记忆","设置"]);
    await click("assistant-phone-tab-journal","phone-journal-tab");
    assert.match(await page.evalJson('find("phone-journal-tab").innerText'), /最新进度|动态/);
    await click("assistant-phone-tab-messages",social);
    await click("assistant-phone-tab-settings","phone-settings-sources-row");
    await click("phone-settings-sources-row","phone-source-account-port");
    await click("phone-source-account-port","phone-clear-account");
    assert.deepEqual(await page.evalJson("order()"),[social]);
    await click(social,"assistant-phone-reply-input");
    await click("assistant-phone-reply-input","assistant-phone-thread-view");
    const draft = "只写入未发送的草稿";
    await page.send("Input.insertText",{text:draft});
    const original = await page.evalJson('find("assistant-phone-shell").dataset.skin');
    await click("assistant-phone-back-btn","phone-clear-account");
    await click("assistant-phone-tab-settings","phone-settings-dress-row");
    await click("phone-settings-dress-row","phone-dressup-studio");
    const alternate = await page.evalJson('skins.find(id=>id!==find("assistant-phone-shell").dataset.skin)');
    await click("dressup-skin-"+alternate,"phone-command-back");
    await page.waitFor('find("assistant-phone-shell").dataset.skin==='+JSON.stringify(alternate));
    await click("phone-command-back","phone-settings-tab");
    assert.equal(await page.evalJson('find("assistant-phone-shell").dataset.skin'),original);
    await click("assistant-phone-tab-messages",social);
    await click(social,"assistant-phone-reply-input");
    assert.equal(await page.evalJson('find("assistant-phone-reply-input").value'),draft);
    await click("assistant-phone-back-btn","assistant-phone-tab-messages");
    await click("assistant-phone-tab-settings","phone-settings-sources-row");
    await click("phone-settings-sources-row","phone-source-account-port");
    await click("phone-source-account-port","phone-clear-account");
    await click("phone-clear-account",social);
    await page.waitFor('!find("phone-clear-account")');
    assert.deepEqual(await page.evalJson("order()"),[social]);
  });
});


const switchEntry = inboxEntry + String.raw`
import {assistantPhoneStore} from "/src/lib/assistantPhoneState.ts";
import {openPhone} from "/src/lib/phoneNavigation.ts";
const picture = "data:image/svg+xml," + encodeURIComponent(
  '<svg width="180" height="130" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="seagreen"/></svg>');
const options = [
  { id:"main", name:"小羊", roleLabel:"主助理" },
  { id:"guide", name:"负责跨团队展览接待与预约的协作伙伴", roleLabel:"协作助理" },
  { id:"design", name:"美术", roleLabel:"协作助理" },
].map(a => ({...a,connectedChannels:[]}));
window.prepare = async theme => {
  await settle();
  document.documentElement.dataset.theme = theme;
  flushSync(()=>{
    applyAssistantPhonePreviewSeed({open:true,assistants:options,accounts:[account],threads:[{
      ...message, messages:[{ id:"incoming",senderKind:"external",senderName:"伙伴",timeLabel:"下午",
        text:"展厅入口", attachments:[{id:"map",kind:"image",name:"平面图",dataUrl:picture}] }],
    }]});
    openPhone("sources","main");
    root.render(h(ToastProvider,null,h(AssistantPhoneSurface,{layout:computeAssistantPhoneLayout(innerWidth,0,true)})));
  });
  await settle();
};
window.geometry = id => {
  const el=find(id),r=el.getBoundingClientRect(),screen=document.querySelector(".ap-screen").getBoundingClientRect();
  const x=r.x+r.width/2,y=r.y+r.height/2;
  return { x,y,w:r.width,h:r.height,
    hit:r.width>0 && r.height>0 && r.left>=Math.max(screen.left,0) && r.top>=Math.max(screen.top,0) &&
      r.bottom<=Math.min(screen.bottom,innerHeight) && r.right<=Math.min(screen.right,innerWidth) &&
      el.contains(document.elementFromPoint(x,y)) };
};
window.switchState = () => {
  const panel=find("phone-switch-page");
  const screen=document.querySelector(".ap-screen");
  return {
    searchVisible:find("assistant-phone-account-search")?.getClientRects().length > 0,
    inside:screen.contains(panel) && !document.querySelector('[role="listbox"]'),
    overflow:panel.scrollWidth>panel.clientWidth || panel.firstChild.scrollWidth>panel.firstChild.clientWidth,
    selected:panel.querySelector('[aria-pressed="true"]')?.dataset.testid,
    missed:Array.from(screen.querySelectorAll("button")).filter(el => el.getClientRects().length &&
      !geometry(el.dataset.testid).hit).map(el=>el.dataset.testid),
  };
};
window.activePhone = () => assistantPhoneStore.get().activeAssistantId;
`;

test("identity choices, attachment and back actions stay in the phone without crushing account search", async t => {
  await runRendererProbe(t, { entry:switchEntry, entries:["src/components/AssistantPhoneSurface.tsx"] }, async page => {
    const click = async (id: string) => {
      const r = await page.evalJson(`settle().then(()=>geometry(${JSON.stringify(id)}))`);
      assert.ok(r.hit, id + ": " + JSON.stringify(r));
      for (const type of ["mouseMoved","mousePressed","mouseReleased"])
        await page.send("Input.dispatchMouseEvent",{type,x:r.x,y:r.y,button:"left",clickCount:1});
      await page.evalJson("settle()");
    };
    const capture = async (name: string) => {
      const dir = process.env.PHONE_SCREENSHOT_DIR;
      if (!dir) return;
      const clip = await page.evalJson(`(() => {
        const {x,y,width,height} = find("assistant-phone-shell").getBoundingClientRect();
        return {x,y,width,height,scale:1};
      })()`);
      const shot = await page.send("Page.captureScreenshot", {format:"png",clip});
      writeFileSync(join(dir,name+".png"),Buffer.from(shot.data,"base64"));
    };
    const trigger = "phone-switch-trigger", search = "assistant-phone-account-search";
    const draft = "项目组";
    for (const [width,height] of [[1440,900],[820,420],[390,700]]) for (const theme of ["light","dark"]) {
      const label = `${width}-${theme}`;
      await page.setViewport(width,height);
      await page.evalJson(`prepare("${theme}")`);
      await click(search);
      await page.send("Input.insertText",{text:draft});
      await page.waitFor(`find("${search}").value==="${draft}"`);
      const before = await page.evalJson(`geometry("${search}")`);
      assert.ok(await page.evalJson(`find("phone-source-account-port").getBoundingClientRect().bottom <=
        find("phone-source-hub").getBoundingClientRect().bottom`),label+" first account clipped");
      await capture(label+"-sources");
      await click(trigger);
      const expected = {searchVisible:false,inside:true,overflow:false,selected:"phone-switch-to-main",missed:[]};
      assert.deepEqual(await page.evalJson("switchState()"),expected,label);
      await capture(label+"-switch");
      await click("phone-switch-back");
      assert.equal(await page.evalJson(`find("${search}").value`),draft);
      assert.deepEqual(await page.evalJson(`geometry("${search}")`),before);
      await click(trigger);
      await click("phone-switch-to-guide");
      assert.equal(await page.evalJson("activePhone()"),"guide");
      assert.equal(await page.evalJson('!!find("phone-switch-page") || !!find("assistant-phone-subscriptions")'),false);
      await click(trigger);
      assert.deepEqual(await page.evalJson("switchState()"),{...expected,selected:"phone-switch-to-guide"},label);
      await click("phone-switch-to-main");
      assert.equal(await page.evalJson("activePhone()"),"main");
      await click("assistant-phone-row-thread");
      await click("assistant-phone-img-map");
      assert.equal(await page.evalJson('find("assistant-phone-shell").contains(find("phone-image-preview"))'),true);
      await capture(label+"-picture");
      await click("phone-image-back");
      assert.equal(await page.evalJson('geometry("assistant-phone-reply-input").hit'),true);
      await click("assistant-phone-back-btn");
    }
  });
});
