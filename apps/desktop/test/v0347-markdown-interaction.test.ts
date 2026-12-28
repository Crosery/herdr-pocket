import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import React from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {shellStore} from "/src/shell/shellStore.ts";
import {RichMarkdown} from "/src/lib/markdown.tsx";
import {parseFileTarget} from "/src/lib/openFileTarget.ts";
import {parseMessageImageSegments} from "/src/lib/chatImages.ts";
import {AssistantInlineProseNotice} from "/src/components/AssistantInlineProseNotice.tsx";
import {StatusIndicatorGlyph} from "/src/components/StatusIndicator.tsx";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/assistant-call.css";

const h = React.createElement;
const container = document.getElementById("test");
const root = createRoot(container);
const external = [], files = [], copied = [];
window.__TAURI_INTERNALS__ = { invoke: async () => { throw new Error("stub"); } };
window.open = (url, target, opts) => { external.push({url,target,opts}); return null; };
Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>copied.push(text)}});
const address = "https://pocket.example.com/check";
const tick = String.fromCharCode(96);
const md = "预览 "+tick+address+tick+"\n\n~~~text\n"+address+"\n~~~";
const source = "/workspace/demo/preview.png\n    - [summary.png](file:///workspace/demo/summary.png)";
const parsed = parseMessageImageSegments(source, {respectCodeFences:true, ignoreInlineCode:true, relativeMarkdownOnly:true});
const onOpenFile = file => files.push(parseFileTarget(file)?.path);
const onOpenAgent = () => {};
const scrollClass = "glyph-list";
window.run = async (theme,scale) => {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.setProperty("--ts",scale);
  Object.assign(container.style,{display:"block",height:"auto",width:"100%",padding:"12px"});
  external.length = files.length = copied.length = 0;
  const notices = ["Refactor mobile app", "Run Phase 1 UI audit"].map(label => ({
    id:label,kind:"done",title:label+" · 停止",body:label+"停了。",verdict:"stopped",agent:"host/hc:end",
    presentation:"inline_prose", triageTier:1, ts: Date.now(),
    anchors: [{id:"lead",label,channel:"terminal",targetKind:"agent",targetId:"host/hc:end"}],
  }));
  flushSync(()=>root.render(h("div",{className:"v3",key:theme+scale,style:{display:"block",height:"auto",width:"100%"}},
    h(RichMarkdown,{text:md}), h(RichMarkdown,{text:parsed.segments.find(s=>s.kind==="text").text,onOpenFile}),
    ...notices.map(notice=>h(AssistantInlineProseNotice,{key:notice.id,notice,onOpenAgent,onOpenTask:onOpenAgent})),
    h("div",{className:scrollClass,style:{overflow:"auto",height:"3em"}},
      ...["first","last"].map(label=>h("div",{key:label,style:{height:"6em"}},h(StatusIndicatorGlyph,{kind:"working", label}))))
  )));
  await document.fonts.ready;
  return {
    text:Array.from(document.querySelectorAll(".asst-inline-prose-text"),el=>el.textContent.trim()),
    width:document.querySelector(".md-pre-head").scrollWidth - document.querySelector(".md-pre-head").clientWidth,
    code:document.querySelectorAll(".md-pre-wrap").length,
  };
};
// The fence must stay mounted across a closing delimiter, its newline
// (promotion), a new tail and the final non-streaming snapshot. Reparenting
// loses focus and also tears down stateful diagrams or image decoders.
window.promote = () => {
  const paint = (text, streaming) => {
    flushSync(()=>root.render(h(RichMarkdown,{text,streaming,settleTail:true})));
    return container.querySelector(".md-pre-copy");
  };
  let text = "前言\n\n~~~text\n重点";
  const original = paint(text,true);
  original.focus();
  const stable = (value,live) => paint(value,live)===original && original === document.activeElement;
  const steps = ["内容", "\n~~~", "\n", "\n开始", "下一段。\n\n", "尾声"].map(delta=>stable(text+=delta,true));
  return [...steps,stable(text,false)];
};
window.result = () => ({external,files,copied,internal:shellStore.get().tabs.filter(t=>t.kind==="web"&&t.url===address).length});
window.point = sel => {
  const el = document.querySelector(sel);
  el.scrollIntoView({block:"nearest"});
  const {top,left,right,bottom,width,height}=el.getClientRects()[0];
  const x=left+width/2,y=top+height/2;
  return {x,y,hit:el.contains(document.elementFromPoint(x,y)),inside:left>=0 && top>=0 && right<=innerWidth && bottom<=innerHeight};
};
`;

// Stub only the clipboard and external opener. The internal action writes a
// real workspace tab; no active desktop, OS clipboard or network is needed.
test("real pointer: Markdown links, code action/copy, file link, stop labels and visible motion", async t => {
  await runRendererProbe(t, {
    entry, entries:["src/lib/markdown.tsx","src/components/AssistantInlineProseNotice.tsx","src/components/StatusIndicator.tsx"]
  }, async page => {
    const promoted = await page.evalJson("promote()");
    assert.ok(promoted.length && promoted.every(Boolean), "promotion remounted the focused fence: " + JSON.stringify(promoted));
    let internal = 0;
    for (const theme of ["light", "dark"]) for (const [width, height, scale] of [[420,640,1.6],[1280,800,1]]) {
      await page.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
      const layout = await page.evalJson(`run("${theme}", ${scale})`);
      assert.equal(layout.width, 0);
      assert.equal(layout.code, 1, "only the intentional fenced block is code");
      assert.deepEqual(layout.text, ["停了。","停了。"]);

      const click = async (selector: string, alt=false) => {
        const p = await page.evalJson(`point("${selector}")`);
        assert.ok(p.hit && p.inside, selector + " " + JSON.stringify(p));
        for (const type of ["mousePressed","mouseReleased"]) {
          await page.send("Input.dispatchMouseEvent", {type,x:p.x,y:p.y,button:"left",clickCount:1,modifiers:alt?1:0});
        }
      };
      await click(".md-code-link");
      await click(".md-pre-open");
      await click(".md-pre-copy");
      await click(".md-file-link");
      await click(".md-code-link", true);
      await click(".md-pre-open", true);
      internal += 2;
      await page.waitFor("result().internal === " + internal + " && result().external.length === 2");
      const result = await page.evalJson("result()");
      const url = "https://pocket.example.com/check";
      const open = {url,target:"_blank",opts:"noopener,noreferrer"};
      assert.deepEqual(result.external,[open, open]);
      assert.deepEqual(result.copied.map((s:string)=>s.trim()),[url]);
      assert.deepEqual(result.files,["/workspace/demo/summary.png"]);

      await page.evalJson('document.querySelector(".glyph-list").scrollIntoView({block:"center"}) || true');
      const first = 'document.querySelector(".glyph-list .si-work")';
      const last = 'document.querySelector(".glyph-list :last-child > .si-work")';
      await page.waitFor(`!${first}.hasAttribute("data-motion-clipped") && ${last}.hasAttribute("data-motion-clipped")`);
      await page.evalJson('document.querySelector(".glyph-list").scrollTop=document.querySelector(".glyph-list").scrollHeight/2');
      await page.waitFor(`${first}.hasAttribute("data-motion-clipped") && !${last}.hasAttribute("data-motion-clipped")`);
    }
  });
});
