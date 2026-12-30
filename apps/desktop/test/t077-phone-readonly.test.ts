import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AssistantPhoneSurface } from "/src/components/AssistantPhoneSurface.tsx";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { assistantPhoneStore as phone, computeAssistantPhoneLayout, deriveLivePhoneThreadsFromItems } from "/src/lib/assistantPhoneState.ts";
import { phoneSyncStore as sync } from "/src/lib/phoneSyncState.ts";
import { settingsStore as settings } from "/src/lib/store.ts";
import { assistantStore } from "/src/lib/assistant.ts";
import { startRelayLink, stopRelayLink } from "/src/lib/relay.ts";
import { DEMO_URL } from "/src/lib/mock.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-pages.css";

const replies = [], handoffs = [];
let waitForReceipt, handoffReceipt;
window.WebSocket = class { static OPEN = 1; close() {} };
window.fetch = async (url, init) => {
  if (String(url).endsWith("/reply")) {
    const {text} = JSON.parse(init.body);
    replies.push(text);
    if (waitForReceipt) {
      await waitForReceipt.promise;
      const message = {
        id:crypto.randomUUID(), senderKind:"owner_takeover", senderName:"你",
        text, deliveryState:"unverified", createdAt:Date.now(),
      };
      return Response.json({ok:false,deliveryState:"unverified",thread:{
        ...thread, takenOver:true,status:"taken_over",lastMessageAt:message.createdAt,messages:[message],
      }});
    }
  }
  if (String(url).endsWith("/takeover")) {
    handoffs.push(JSON.parse(init.body));
    if (handoffReceipt) await handoffReceipt.promise;
    return Response.json({ok:true,thread:{...phone.get().threads[0],takenOver:false,status:"replied"}});
  }
  return Response.json({ ok:true, deliveryState:"sent" });
};
const server = "https://pocket.example.com";
const assistant = { id:"main", name:"小羊", generationUid:crypto.randomUUID(), connectedChannels:["qq"] };
const account = {
  id:crypto.randomUUID(), bindingId:crypto.randomUUID(), connectorId:crypto.randomUUID(), assistantId:assistant.id,
  channel:"qq",channelLabel:"协作", displayName:"设计组", enabled:true,liveState:"connected",
};
const items = [{ id:"record", text:"已有记录", origin:{
  channel:account.channel,channelLabel:account.channelLabel,connectorId:account.connectorId,
  sender:"春季展览筹备组",threadId:"room",chatType:"group",
} }];
const [mirror] = deriveLivePhoneThreadsFromItems(items, assistant.id, assistant.name);
const thread = {...mirror, bindingId:account.bindingId, roomId:"room"};
settings.set({server,deviceId:crypto.randomUUID(),notifications:false});
assistantStore.set({items, settings:{...assistantStore.get().settings, teaHouseEnabled:false}});
const active = {
  open:true,activeAssistantId:assistant.id,activeThreadId:thread.id,
  assistants:[assistant],accounts:[account],threads:[thread],
};
phone.set(active);
const root = createRoot(document.getElementById("test"));
const mount = () => flushSync(()=>root.render(h(ToastProvider,null,
  h(AssistantPhoneSurface,{layout:computeAssistantPhoneLayout(innerWidth,0,true)}))));
mount();
startRelayLink(server,crypto.randomUUID());

const reply = key => document.querySelector("[data-testid=assistant-phone-reply-"+key+"]");
const edit = value => {
  const field = reply("input");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,value);
  flushSync(()=>field.dispatchEvent(new Event("input",{bubbles:true})));
};
window.read = () => [reply("readonly")?.textContent || "", !!reply("input"), !!reply("send")];
window.run = (phase,patch={}) => {
  flushSync(()=>{
    phone.set({...active,serverBacked:true, ...patch});
    sync.set({phase,reason:""});
  });
  return read();
};
window.group = async (theme,phase) => {
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.calm = "";
  mount();
  run(phase);
  await document.fonts.ready;
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  const bar = document.querySelector("[data-testid=assistant-phone-route-bar]");
  const title = document.querySelector(".ap-thread-name");
  const pieces = [title,bar,...bar.querySelectorAll("span,bdi")];
  const width = document.querySelector(".ap-thread-pane").clientWidth;
  return [title.textContent,bar.textContent,
    width > 0 && pieces.every(el=>el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight &&
      el.getBoundingClientRect().width<=width)];
};
window.disconnected = () => run("ready",{accounts:[{...account,liveState:"paused"}]});
window.ambiguous = () => run("ready",{threads:[thread,{...thread,assistantId:"other"}]});
window.duplicate = () => {
  const other = {...thread,bindingId:crypto.randomUUID()};
  run("ready",{threads:[thread,other]});
  const inRoom = () => !!document.querySelector("[data-testid=assistant-phone-thread-view]");
  const ambiguous = [inRoom(), phone.get().activeThreadId];
  flushSync(()=>phone.set({threads:[other]}));
  return [...ambiguous,inRoom()];
};
window.oldOwner = () => run("ready",{threads:[{...thread,assistantGeneration:crypto.randomUUID()}]});
window.race = async change => {
  run("ready");
  edit("不应发出");
  const send = reply("send");
  if (send.disabled) throw Error("No enabled control for the stale-click probe");
  // Keep the old DOM alive for the duration of the same input event.
  if (change === "instance") phone.set({assistants:[{...assistant,generationUid:crypto.randomUUID()}]});
  else if (change === "thread") phone.set({threads:[{...thread,bindingId:crypto.randomUUID()}]});
  else if (change === "device") {
    const {deviceId} = settings.get();
    const old = phone.get();
    settings.set({deviceId:crypto.randomUUID()});
    settings.set({deviceId});
    phone.set(old);
    sync.set({phase:"ready"});
  }
  else sync.set({phase:change});
  send.click();
  await new Promise(requestAnimationFrame);
  return [replies.length,document.querySelectorAll(".toast-item").length];
};
window.send = () => { run("ready"); edit("当前会话"); reply("send").click(); };
window.sent = () => replies;
const handoff = () => document.querySelector("[data-testid=assistant-phone-handoff]");
const warning = () => document.querySelector("[data-testid=assistant-phone-unverified]");
window.unsure = () => {
  if (handoff()) throw Error("Not taken over");
  waitForReceipt = Promise.withResolvers();
  edit("待核对");
  reply("send").click();
  reply("send").click();
  edit("新的草稿");
  reply("input").focus();
  waitForReceipt.resolve();
};
window.received = () => !!warning() && handoff() && !handoff().disabled;
window.reopen = () => {
  if (document.activeElement !== reply("input")) throw Error("A receipt blurred the new draft");
  const original = reply("input").value;
  flushSync(()=>document.querySelector("[data-testid=assistant-phone-back-btn]").click());
  if (warning()) throw Error("Did not return to the inbox");
  flushSync(()=>document.querySelector("[data-testid^=assistant-phone-row-]").click());
  const restored = reply("input").value;
  edit(" 待核对 ");
  reply("send").click();
  reply("input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
  const disabled = reply("send").disabled;
  edit(original);
  return [original,restored,warning()?.textContent.includes("核对原渠道"),disabled,replies];
};
window.guardHandoff = () => {
  const current = phone.get().threads[0];
  const states = [];
  for (const patch of [
    {phase:"error"},{phase:"loading"},{accounts:[]},{accounts:[{...account,enabled:false}]},
    {threads:[current,{...current,assistantId:"other"}]},
  ]) {
    const {phase="ready",...state} = patch;
    run(phase,{threads:[current],...state});
    states.push(handoff()?.disabled);
    handoff()?.click();
  }
  run("ready",{threads:[current]});
  return [states,handoffs.length];
};
window.handBack = async () => {
  handoffReceipt = Promise.withResolvers();
  reply("input").focus();
  await new Promise(requestAnimationFrame);
  const r = handoff().getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
  if (!handoff().contains(document.elementFromPoint(x,y))) throw Error("Handoff blocked");
  return {x,y};
};
window.pendingHandoff = () => handoffs.length && handoff()?.disabled;
window.resolveHandoff = () => {
  handoff().click();
  handoffReceipt.resolve();
};
window.returned = () => !handoff() && [reply("input")?.value,handoffs,document.activeElement===reply("input")];
window.topic = () => {
  run("ready",{threads:[{...thread,chatType:"thread",takenOver:true,externalThreadId:crypto.randomUUID()}]});
  return [!!reply("readonly"),handoff()?.disabled];
};
window.local = demo => {
  if (demo) {
    flushSync(()=>{ settings.set({server:DEMO_URL}); assistantStore.set({items}); });
    if (!run("ready",{previewActive:false})[0].includes("只读")) throw Error("Demo exposed a live snapshot");
  }
  run("error",{previewActive:!demo,serverBacked:!demo});
  edit("本地草稿");
  const field = reply("input");
  const draft = field.value;
  flushSync(()=>field.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})));
  const last = phone.get().threads[0].messages.at(-1).text;
  flushSync(()=>handoff().click());
  return [draft,last,phone.get().threads[0].takenOver,replies.length,handoffs.length];
};
window.finish = () => { root.unmount(); stopRelayLink(); };
`;

test("phone replies require a unique current ready room; preview and demo edit locally only", async t => {
  await runRendererProbe(t, {entry, entries:["src/components/AssistantPhoneSurface.tsx"]}, async page => {
    const readOnly = async (expr: string) => {
      const [hint,input,send] = await page.evalJson(expr);
      assert.match(hint,/只读/,expr);
      assert.deepEqual([input,send],[false,false],expr);
    };
    await readOnly("read()");
    await readOnly('run("ready",{serverBacked:false})');
    for (const phase of ["idle","loading","error"]) await readOnly(`run("${phase}")`);
    await readOnly("ambiguous()");
    await readOnly("disconnected()");
    await readOnly("oldOwner()");
    assert.deepEqual(await page.evalJson("duplicate()"),[false,null,false],"a resolved duplicate still needs a fresh tap");
    for (const width of [780,1440]) {
      await page.setViewport(width,720);
      for (const theme of ["light","dark"]) {
        for (const phase of ["ready","error"]) {
          const [title,bar,fits] = await page.evalJson(`group("${theme}","${phase}")`);
          assert.equal(title,"春季展览筹备组");
          assert.ok(!bar.includes(title),"the group has just one heading");
          assert.match(bar,/协作.*账号：设计组/);
          assert.equal(bar.endsWith(phase === "ready" ? "代小羊回复" : "只读"),true);
          assert.equal(fits,true,`${width} ${theme} ${phase}${bar}`);
        }
      }
    }
    for (const change of ["loading","error","thread","instance","device"]) {
      assert.deepEqual(await page.evalJson(`race("${change}")`),[0,0],change);
    }
    await page.evalJson("send()");
    await page.waitFor("sent().length && document.querySelector('[data-testid=assistant-phone-reply-input]')?.value === ''");
    assert.deepEqual(await page.evalJson("sent()"),["当前会话"]);
    await page.evalJson("unsure()");
    await page.waitFor("received()");
    assert.deepEqual(await page.evalJson("reopen()"),["新的草稿","新的草稿",true,true,["当前会话","待核对"]]);
    assert.deepEqual(await page.evalJson("guardHandoff()"),[[true,true,true,true,true],0]);
    const point = await page.evalJson("handBack()");
    for (const type of ["mousePressed","mouseReleased"]) {
      await page.send("Input.dispatchMouseEvent",{type,...point,button:"left",clickCount:1});
    }
    await page.waitFor("pendingHandoff()");
    await page.evalJson("resolveHandoff()");
    await page.waitFor("returned()");
    assert.deepEqual(await page.evalJson("returned()"),["新的草稿",[{takenOver:false}],true]);
    assert.deepEqual(await page.evalJson("topic()"),[true,false],"a verified owner may hand a topic back without posting");
    for (const demo of [false,true]) {
      assert.deepEqual(await page.evalJson(`local(${demo})`),["本地草稿","本地草稿",false,2,1]);
    }
    await page.evalJson("finish()");
  });
});
