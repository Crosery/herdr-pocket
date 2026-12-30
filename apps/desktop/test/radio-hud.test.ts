import assert from "node:assert/strict";
import {test} from "node:test";
import {runRendererProbe} from "./_v0347Renderer.mjs";

const entry = String.raw`
import {createElement as h, useState, useRef} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {AssistantHeader} from "/src/components/PureAssistantStage.tsx";
import {AssistantAvatarChooser} from "/src/components/AssistantAvatarChooser.tsx";
import {AssistantPartyRail} from "/src/components/AssistantPartyRail.tsx";
import {AssistantInlineExtras} from "/src/components/AssistantInlineProseNotice.tsx";
import {ToastProvider, topBannerVisibilityStore} from "/src/components/PocketUI.tsx";
import {useAssistantBannerSlot} from "/src/components/useAssistantBannerSlot.ts";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/assistant-call.css";
import "/src/styles/tea-house.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-hud.css";
const root = createRoot(document.getElementById("test"));
const noop = () => {};
const member = (id,name) => ({id,name,roleLabel:name,connectedChannels:[]});
const main = member("main","小羊");
const side = member("assistant","协作助理");
const anchors = ["urgent", "waiting"].map((status,i) => ({
  id:status, status, targetKind:"task", targetId:status, label:i ? "确认文稿" : "部署检查",
}));
// A two-digit overflow and a capped unread badge must share one seat.
const roster = [main, ...Array.from({length:31}, (_,i)=>member("member"+i, "助理"+i))];
function Stage({partners,tucked,many,exclusive=false}) {
  const body = useRef(null);
  useAssistantBannerSlot(body,exclusive,exclusive ? "none" : "card",0);
  const [drawer, setDrawer] = useState(null);
  const [card, setCard] = useState(false);
  const [restored, setRestored] = useState(false);
  const toggle = () => setCard(old => !old);
  return h("div", {className:"v3-assistant-stage is-centered-dot"},
    h(AssistantHeader, {drawer, showCard:card, toggleCard:toggle, onCall:()=>window.action="call", openTasks:()=>window.action="calendar",
      selectSpace:space=>setDrawer(space==="chat"?null:space),
      tuckedBrowserLabel:tucked && !restored ? "展开浮窗" : null, onRestoreTuckedBrowser:()=>setRestored(true)}),
    h("div", {ref:body, className:"v3-asst-body is-centered"+(exclusive?" is-exclusive":""), "data-anchor-fit":"full", "data-rail":"none"},
      h(AssistantPartyRail,{assistants:many ? roster : partners ? [main,side] : [main], onSelect:id=>window.opened=id,
        activeAssistantId:"main", unreadById:many ? {member9:100} : partners ? {assistant:1} : {}}),
      exclusive && h("aside",{className:"v3-dot-card"},"资料与小队"),
      h("main", {className:"v3-asst-center"},
        h("div", {className:"assistant-pane-root is-full-stage", "data-chatui-parity":"1"},
          h(AssistantAvatarChooser, {variant:"stage", assistantName:main.name, onToggleProfile:toggle, profileOpen:card}),
          h("div", {className:"asst-stage-lower", "data-stage-layout":"thread"},
            h("div", {className:"chat-scroll asst-chat-scroll"}, h("div", {className:"asst-chat-column"},
              h(AssistantInlineExtras,{anchors, onOpenTask:id=>window.task=id, onOpenAgent:noop}))))))));
}
window.run = (theme,partners,scale,many=false,collapsed=false) => {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.setProperty("--ts",scale);
  document.documentElement.dataset.titlebar = "overlay";
  const host=document.getElementById("test");
  // Minimum desktop window, auto-collapsed search and widest reported traffic lights.
  host.className = collapsed ? "v3 collapsed" : "";
  host.style.marginLeft = collapsed ? "48px" : "";
  host.style.width = collapsed ? "calc(100% - 48px)" : "";
  host.style.setProperty("--tl-safe-left",collapsed ? "128px" : "");
  window.opened = window.task = null;
  flushSync(()=>root.render(h(ToastProvider,null,h(Stage,{key:theme+partners+many,partners,many,tucked:theme==="dark"}))));
};
window.banner = (exclusive,active) => {
  const host = document.getElementById("test");
  host.className = "v3";
  host.style.setProperty("--v3-sidebar-effective","0px");
  document.documentElement.dataset.asstDrawer = "card";
  flushSync(()=>{
    topBannerVisibilityStore.set({active, assistantMode:true});
    root.render(h(ToastProvider,null,h(Stage,{exclusive}),active && h("div",{className:"pk-quota-alert-dock is-assistant"},
      h("div",{className:"pk-quota-alert-card"},h("button",null,"查看额度提醒")))));
  });
  const rect = s=>document.querySelector(s).getBoundingClientRect();
  if (!active) return !host.dataset.stageBanner && !host.style.getPropertyValue("--asst-banner-origin");
  const box=rect(".pk-quota-alert-card");
  const above=rect(exclusive?".v3-asst-topbar":".asst-stage-caption");
  const below=rect(exclusive?".v3-dot-card":".asst-stage-lower");
  return {above:above.bottom,top:box.top,bottom:box.bottom,below:below.top,hit:center(document.querySelector(".pk-quota-alert-card button")).ok};
};
window.center = el => {
  const r = el.getBoundingClientRect();
  const x = (r.left+r.right)/2, y = (r.top+r.bottom)/2;
  return {x,y,ok:r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight &&
    r.width>0 && r.height>0 && el.contains(document.elementFromPoint(x,y))};
};
// Rasterize computed colours to sRGB, including colour-mixed CSS surfaces.
// Compare the actual rendered pairs against the WCAG normal text threshold.
const pixel = new OffscreenCanvas(1,1).getContext("2d",{willReadFrequently:true});
function luminance(css) {
  pixel.fillStyle=css;
  pixel.fillRect(0,0,1,1);
  const [r,g,b]=[...pixel.getImageData(0,0,1,1).data].map(v=>{
    const s=v/255;
    return s<=0.04045 ? s/12.92 : ((s+0.055)/1.055)**2.4;
  });
  return 0.2126*r + 0.7152*g + 0.0722*b;
}
function ratio(text, surface=text) {
  const a=luminance(getComputedStyle(text).color);
  const b=luminance(getComputedStyle(surface).backgroundColor);
  return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
}
window.inspect = async () => {
  const one = s=>document.querySelector(s);
  const all = s=>Array.from(document.querySelectorAll(s));
  const nav = one(".v3-asst-switcher");
  const slot = one(".asst-party-slot[aria-current]");
  const seat = one(".asst-party-rail");
  const restore = one(".v3-asst-pip-restore");
  const panel = one(".v3-assistant-stage");
  const selected = nav.querySelector("[aria-pressed=true]");
  const indicator = one(".v3-asst-switcher-droplet");
  await Promise.all([indicator,seat].flatMap(el=>el.getAnimations().map(a=>a.finished.catch(()=>{}))));
  const chip = all(".asst-inline-anchor");
  const header = one(".v3-asst-topbar");
  const bar = header.getBoundingClientRect(), nr = nav.getBoundingClientRect();
  const tools = one(".v3-asst-topbar-right").getBoundingClientRect();
  const divider = one(".v3-asst-tool-divider").getBoundingClientRect();
  const groups = all(".v3-asst-tools").map(g=>Array.from(g.querySelectorAll("button")).map(b=>b.dataset.testid || b.ariaLabel));
  const frame=one(".asst-bighead-frame");
  const badge = one(".asst-party-more .asst-party-count");
  let overflow;
  if (badge) {
    const range = document.createRange();
    range.selectNodeContents(badge.parentElement);
    range.setEndBefore(badge);
    const count = range.getBoundingClientRect(), marker = badge.getBoundingClientRect();
    overflow = [range.toString().trim(), badge.textContent, count.top >= marker.bottom, center(badge.parentElement).ok];
  }
  const sample = document.createElement("span");
  sample.style.backgroundColor = "var(--page)";
  panel.appendChild(sample);
  const pageColor = getComputedStyle(sample).backgroundColor;
  sample.remove();
  return {
    label:selected.getAttribute("aria-label"), overflow,
    readout:!!one(".radio-hud-readout,.v3-asst-topbar-sep"), groups, divider:[divider.width,divider.height],
    titled:all(".v3-asst-switcher button").every(el=>el.title && el.title===el.ariaLabel),
    labeled:all(".v3-asst-tab-label").filter(el=>el.offsetWidth).map(el=>el.textContent),
    track:getComputedStyle(nav).backgroundColor, pageColor, barColor:getComputedStyle(header).backgroundColor,
    nativeFrame:getComputedStyle(frame).boxShadow==="none" && getComputedStyle(frame).borderWidth==="0px",
    leaks:[document.documentElement,panel,header,nav,seat,...chip].some(el=>
      Array.from(getComputedStyle(el)).some(k=>k.startsWith("--radio-") || k.startsWith("--ap-"))),
    offset:Math.max(Math.abs(center(selected).x-center(indicator).x),
      Math.abs(selected.offsetWidth-indicator.offsetWidth), Math.abs(selected.offsetHeight-indicator.offsetHeight)),
    contrast:[ratio(selected,indicator),ratio(one(".asst-stage-caption"),panel),
      ...all(".asst-party-count, .tea-tab-dot, .asst-inline-anchor").map(el=>ratio(el))],
    pip:!restore || (restore.querySelector("svg")?.getBoundingClientRect().width>0 && center(restore).ok),
    safe:nav.matches(".v3-asst-topbar-left > nav") && nr.left>=(bar.left ? 128+26 : 88) && tools.left>nr.right &&
      Math.abs(nr.left-bar.left-parseFloat(getComputedStyle(header).paddingLeft))<1 &&
      Math.abs(tools.right-bar.right+parseFloat(getComputedStyle(header).paddingRight))<1,
    overrun:tools.right-innerWidth,
    seats:[seat.offsetWidth,seat.offsetHeight,slot.offsetWidth,slot.offsetHeight,one(".asst-party-portrait").offsetWidth],
    solo:seat.dataset.solo==="1" && slot.dataset.testid==="assistant-phone-ear" && Boolean(one(".asst-party-portrait svg")),
    earBadge:one('[data-testid="assistant-phone-ear-badge"]')?.textContent ?? null,
    frame:[nav.offsetWidth,nav.offsetHeight,selected.offsetWidth,selected.offsetHeight],
    active:getComputedStyle(indicator).backgroundColor, stage:getComputedStyle(panel).backgroundColor,
    lights:chip.map(el=>getComputedStyle(el.querySelector(".asst-inline-dot")).backgroundColor),
    surfaces:chip.map(el=>getComputedStyle(el).backgroundColor), borders:chip.map(el=>getComputedStyle(el).borderWidth),
    missed:all("button").filter(el=>el.offsetWidth && !center(el).ok).map(el=>el.ariaLabel || el.className),
    scaled:all(".asst-inline-anchor-label").every(el=>el.scrollWidth<=el.clientWidth),
  };
};
`;

test("radio HUD: true tab registration, portrait seats, reachable labels and state lamps in both themes", async t => {
  await runRendererProbe(t, {entry, entries:["src/components/PureAssistantStage.tsx"]}, async page => {
    const click = async (testId:string) => {
      const selector = testId.startsWith(".") ? testId : `[data-testid="${testId}"]`;
      const {x,y,ok} = await page.evalJson(`center(document.querySelector('${selector}'))`);
      assert.ok(ok, testId);
      for (const type of ["mousePressed","mouseReleased"])
        await page.send("Input.dispatchMouseEvent", {type,x,y,button:"left",clickCount:1});
    };
    const backgrounds = new Set();
    // The active key changes width, but the hit height and 4px optical inset are invariant.
    for (const [width,height,scale] of [[360,640,1.6],[1440,900,1]]) {
      await page.setViewport(width,height);
      for (const theme of ["light","dark"]) for (const partners of [false,true]) {
        await page.evalJson(`run("${theme}",${partners},${scale})`);
        const cases = [["memories","记忆"],["abilities","能力"], ["chat","对话"]];
        for (const [id,label] of cases) {
          await click("assistant-"+id+"-btn");
          const state = await page.evalJson("inspect()");
          assert.equal(state.label,label);
          assert.equal(state.readout,false);
          assert.equal(state.titled,true);
          assert.equal(state.leaks,false);
          assert.equal(state.nativeFrame,true);
          assert.equal(state.stage,state.pageColor);
          assert.equal(state.barColor,state.stage);
          assert.deepEqual(state.groups,[["发起通话","assistant-open-tasks-btn","assistant-profile-toggle"],["assistant-inline-config-btn","更多"]]);
          assert.deepEqual(state.divider,[1,14]);
          assert.deepEqual(state.labeled,width<780 ? [] : ["对话","记忆","能力"]);
          assert.ok(state.offset<1, "moving insert must match selected key: "+[width,theme,label,state.offset]);
          const key = width<780 ? 28 : 76;
          assert.deepEqual(state.frame,[3*(key+4)+4,36,key,28]);
          assert.deepEqual(state.seats.slice(2),[40,40,32]);
          assert.equal(state.seats[0],44);
          assert.equal(state.seats[1],44);
          assert.equal(state.solo,true);
          assert.equal(state.scaled,true);
          assert.equal(state.surfaces[0],state.surfaces[1]);
          assert.deepEqual(state.borders,["0px","0px"]);
          assert.notEqual(state.lights[0],state.lights[1]);
          assert.notEqual(state.active,state.track);
          assert.deepEqual(state.missed,[],[width,state.label,JSON.stringify(state.missed)].join(" "));
          assert.ok(state.pip,"tucked browser needs a visible restore glyph when its text is folded");
          assert.ok(Math.min(...state.contrast)>=4.5, "AA: "+state.contrast);
          assert.ok(state.safe && state.overrun<=0,"preserve window control clearance");
          backgrounds.add(state.stage);
        }
        if (theme==="dark") {
          await click("assistant-pip-restore-btn");
          await page.waitFor('!document.querySelector(".v3-asst-pip-restore")');
        }
        await click(".v3-asst-call");
        assert.equal(await page.evalJson("window.action"),"call");
        if (width>=780) {
          await click("assistant-open-tasks-btn");
          assert.equal(await page.evalJson("window.action"),"calendar");
          await click("assistant-inline-config-btn");
          await page.waitFor('document.querySelector(".v3-asst-tools [aria-expanded=true]")');
          await click("assistant-chat-btn");
        }
        await click("assistant-stage-profile");
        await page.waitFor('document.querySelector(".v3-dot-identity").getAttribute("aria-expanded")==="true"');
        await click("assistant-profile-toggle");
        await page.waitFor('document.querySelector(".v3-dot-identity").getAttribute("aria-expanded")==="false"');
        await click("assistant-phone-ear");
        assert.equal(await page.evalJson("window.opened"),"main");
        await click("inline-prose-anchor");
        assert.equal(await page.evalJson("window.task"),"urgent");
      }
    }
    assert.equal(backgrounds.size,2);
    for (const width of [320,360,420,779,780]) {
      await page.setViewport(width,640);
      await page.evalJson(`run("dark",true,1.6,true,${width===420})`);
      assert.equal(await page.evalJson('document.querySelectorAll(".v3-asst-switcher button").length'),3);
      await click("assistant-abilities-btn");
      await click("assistant-phone-ear");
      assert.equal(await page.evalJson("window.opened"),"main");
      const state = await page.evalJson("inspect()");
      assert.equal(state.solo,true);
      assert.equal(state.labeled.length,width<780 ? 0 : 3);
      assert.ok(state.safe && state.overrun<=0 && state.offset<1,"overlay clearance and tab registration at "+width);
      assert.deepEqual(state.missed,[],[width,state.label,JSON.stringify(state.missed)].join(" "));
    }
    const motionIsOff = `[...document.querySelectorAll(".asst-party-rail,.asst-party-count,.asst-party-latch,.v3-asst-switcher-droplet,.asst-inline-anchor")]
      .every(el => getComputedStyle(el).animationName==="none" && getComputedStyle(el).transitionDuration==="0s")`;
    for (const attr of ["data-app-focused","data-blurred","data-calm","data-idle","data-user-idle"]) {
      await page.evalJson(`document.documentElement.setAttribute("${attr}","false")`);
      assert.ok(await page.evalJson(motionIsOff),attr);
      await page.evalJson(`document.documentElement.removeAttribute("${attr}")`);
    }
    await page.send("Emulation.setEmulatedMedia", {features:[{name:"prefers-reduced-motion",value:"reduce"}]});
    assert.ok(await page.evalJson(motionIsOff),"reduced motion");
    await click("assistant-memories-btn");
    const reduced = await page.evalJson("inspect()");
    assert.equal(reduced.label,"记忆");
    assert.ok(reduced.offset<1);
    for (const [width,exclusive] of [[1440,false],[960,false],[768,true]] as const) {
      await page.setViewport(width,768);
      const notice=await page.evalJson(`banner(${exclusive},true)`);
      assert.ok(notice.top>=notice.above && notice.bottom<=notice.below && notice.hit,"quota between portrait and chat or above exclusive panel at "+width+": "+JSON.stringify(notice));
      assert.ok(await page.evalJson(`banner(${exclusive},false)`),"dismissal releases the slot");
    }
  });
});

test("split topbar rejects docking, divider-side count, portrait clearance and registration mutations", async () => {
  const {auditGeometry,auditAssistantNavigation}=await import("../../../scripts/verify/ui-qa-clickthrough.mjs");
  const rect=(left:number,width:number,top=8,height=28)=>({left,right:left+width,top,bottom:top+height,hit:true});
  for (const width of [1024,1280,1440]) for (const count of [3,4]) {
    const bar=rect(0,width,0,44);
    const tabs=Array.from({length:count},(_,i)=>rect(18+80*i,76));
    const center=rect(14,count*80+4,4,36);
    const tools=rect(width-14-168,168);
    const items=[...tabs,...Array.from({length:5},(_,i)=>rect(tools.left+i*32+(i>=3?12:0),28))];
    const docking={tools,start:center.left,end:tools.right,safeLeft:0,actionCount:5,restored:false};
    const data={width,height:768,bar,center,items,docking,tabs,activeKey:tabs[1],indicator:tabs[1]};
    assert.equal(auditGeometry(data).offset,0);
    if (count === 4) {
      assert.throws(()=>auditAssistantNavigation(data),/three assistant/);
      continue;
    }
    assert.equal(auditAssistantNavigation(data).indicatorError,0);
    assert.throws(()=>auditGeometry({...data,docking:{...docking,safeLeft:center.left+0.25}}),/unsafe/);
    assert.throws(()=>auditGeometry({...data,docking:{...docking,start:center.left+1}}),/offset/);
    assert.throws(()=>auditGeometry({...data,docking:{...docking,end:tools.right-1}}),/offset/);
    assert.throws(()=>auditGeometry({...data,docking:{...docking,actionCount:4}}),/count/);
    assert.throws(()=>auditGeometry({...data,docking:{...docking,tools:rect(center.right-0.25,tools.right-center.right)}}),/unsafe/);
    const caption={...rect(width/2-24,48,115,23),name:"caption"};
    const notice={box:rect(width/2-120,240,caption.bottom-0.25,36),buttons:[],avoid:[caption]};
    assert.throws(()=>auditGeometry({...data,docking:{...docking,notice}}),/overlaps caption/);
    assert.throws(()=>auditAssistantNavigation({...data,indicator:rect(tabs[1].left+1,74)}),/indicator/);
  }
});
