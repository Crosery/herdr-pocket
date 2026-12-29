import assert from "node:assert/strict";
import { test } from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import { ASSISTANT_PHONE_MODAL_BREAKPOINT, computeAssistantPhoneLayout } from "../src/lib/assistantPhoneTypes.ts";
import { fitPinnedPhone, resolveAssistantParty } from "../src/lib/assistantStageState.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

function roster(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: i ? "bot-" + i : "main",
    name: i ? "协作助理 " + i : "小羊",
    roleLabel: i ? "协作助理" : "主助理",
    connectedChannels: [],
  }));
}

test("party slots freeze by identity and preserve all real unread counts, including selected overflow members", () => {
  const random = seeded(0x50415254); // Reproducible party-order permutations.
  // Walk every active identity, including removal, across dimensions around and well beyond the five-slot boundary.
  for (const size of [0, 1, 2, 3, 4, 5, 6, 7, 12, 32]) {
    const list = roster(size);
    const unread = Object.fromEntries(list.map(({id}, index) => [id, index]));
    for (const active of [...list.map(a => a.id), "removed"]) {
      const snapshot = resolveAssistantParty(list, active, unread);
      const shuffled = list.map(a => ({ ...a, name: a.id }));
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = random(i+1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      const rotated = resolveAssistantParty(shuffled, active, {});
      const ids = snapshot.visible.map(m => m.assistant.id);
      assert.deepEqual(rotated.visible.map(m => m.assistant.id), ids, "name, unread and push order must not move slots");
      assert.equal(new Set(ids).size, size <= 5 ? size : 4);
      assert.equal(snapshot.hiddenCount, size - ids.length);
      assert.equal(snapshot.visible.reduce((n, m) => n + m.unread, snapshot.hiddenUnread),
        Object.values(unread).reduce((a,b) => a+b, 0));
      if (size) {
        assert.equal(ids[0], "main");
        assert.ok(ids.includes(active === "removed" ? "main" : active));
      }
    }
  }
  const duplicates = resolveAssistantParty([...roster(2), ...roster(2)], "main", {main: -1, "bot-1": NaN});
  assert.deepEqual(duplicates.visible.map(m => m.unread), [0, 0]);
});

test("a pinned phone yields an exclusive drawer without closing a live inline browser", () => {
  const breakpoint = ASSISTANT_PHONE_MODAL_BREAKPOINT;
  const closed = computeAssistantPhoneLayout(breakpoint, 0, false);
  const modal = computeAssistantPhoneLayout(breakpoint - 1, 0, true);
  const dock = computeAssistantPhoneLayout(breakpoint, 0, true);
  assert.equal(fitPinnedPhone(closed, true, true), closed);
  assert.equal(fitPinnedPhone(modal, true, false), modal);
  assert.equal(fitPinnedPhone(dock, false, false), dock);
  assert.equal(fitPinnedPhone(dock, true, false).shouldYieldRightRail, true);
  const fallback = fitPinnedPhone(dock, true, true);
  assert.equal(fallback.mode, "modal");
  assert.equal(fallback.shouldYieldRightRail, false);
  assert.equal(fallback.padLeft, 0);
});

const entry = String.raw`
import React from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {AssistantPartyRail} from "/src/components/AssistantPartyRail.tsx";
import {assistantPhoneStore, setAssistantPhoneOpen} from "/src/lib/assistantPhoneState.ts";
import {showAssistantPhone} from "/src/lib/phoneNavigation.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
const root = createRoot(document.getElementById("test"));
window.phoneState = () => assistantPhoneStore.get();
window.run = async (assistants,theme) => {
  document.documentElement.dataset.theme = theme;
  setAssistantPhoneOpen(false);
  const unreadById = Object.fromEntries(assistants.map((a,i)=>[a.id,i]));
  flushSync(()=>root.render(React.createElement(AssistantPartyRail, {
    assistants, unreadById, activeAssistantId:"main", liveAssistantId:assistants.at(-1)?.id, onSelect:showAssistantPhone,
  })));
  await new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  await Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})));
  const nav = document.querySelector(".asst-party-rail");
  const rect = nav.getBoundingClientRect();
  const buttons = [...nav.querySelectorAll("button")];
  const hit = buttons.every(el => {
    const {left, right, top, bottom, width, height} = el.getBoundingClientRect();
    return width===40 && height===40 && left>=0 && right<=innerWidth && top>=0 && bottom<=innerHeight &&
      el.contains(document.elementFromPoint((left+right)/2,(top+bottom)/2));
  });
  const photos = [...nav.querySelectorAll("img")];
  await Promise.all(photos.map(a=>a.decode()));
  return {width:rect.width,height:rect.height,hit, buttons:buttons.length,
    photos:photos.filter(el=>el.width===32 && el.height===32).length,
    counts:[...nav.querySelectorAll(".asst-party-count")].map(a=>Number(a.textContent))};
};`;

test("real rail: solo, full and overflow at both theme and viewport scales; search, click, keyboard and escape", async t => {
  await runRendererProbe(t, { entry, entries:["src/components/AssistantPartyRail.tsx","src/lib/phoneNavigation.ts"] }, async page => {
    const key = async (key: string, windowsVirtualKeyCode: number) => {
      for (const type of ["keyDown","keyUp"]) await page.send("Input.dispatchKeyEvent", {type,key,code:key,windowsVirtualKeyCode, text:key==="Enter" && type==="keyDown" ? "\r" : ""});
    };
    const click = async (selector: string) => {
      const point = await page.evalJson(`(()=>{
        const el=document.querySelector(${JSON.stringify(selector)});
        const r=el.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
        return {x,y,hit:el.contains(document.elementFromPoint(x,y))};
      })()`);
      assert.ok(point.hit, selector);
      for (const type of ["mousePressed","mouseReleased"]) await page.send("Input.dispatchMouseEvent",
        {type,x:point.x,y:point.y,button:"left",clickCount:1});
    };
    for (const [w,h] of [[360, 640], [1440, 900]]) for (const theme of ["light","dark"]) {
      await page.setViewport(w,h);
      for (const size of [1, 5, 7]) {
        const layout = await page.evalJson(`run(${JSON.stringify(roster(size))},"${theme}")`);
        assert.equal(layout.width,44);
        assert.equal(layout.hit,true);
        assert.equal(layout.buttons,Math.min(5, size));
        assert.equal(layout.photos,size > 5 ? 4 : size);
        if (size === 1) assert.equal(layout.height,44);
        assert.deepEqual(layout.counts,size === 1 ? [] : size === 5 ? [1,2,3,4] : [1,2,3,4+5+6]);
      }
      await click('[data-testid="assistant-party-more"]');
      await page.waitFor('document.activeElement.matches(".asst-party-search input")');
      await key("Escape",27);
      await page.waitFor('!document.querySelector(".asst-party-picker")');
      await click('[data-testid="assistant-party-more"]');
      await page.waitFor('document.activeElement.matches(".asst-party-search input")');
      await page.send("Input.insertText", {text:"协作助理 6"});
      await page.waitFor('document.querySelectorAll(".asst-party-result").length === 1');
      await key("ArrowDown",40);
      assert.equal(await page.evalJson("document.activeElement.dataset.partyItem"),"bot-6");
      await key("Enter",13);
      await page.waitFor('phoneState().open && phoneState().activeAssistantId === "bot-6" && !document.querySelector(".asst-party-picker")');
      await click('[data-testid="assistant-phone-ear"]');
      await page.waitFor('phoneState().activeAssistantId === "main"');
    }
  });
});
