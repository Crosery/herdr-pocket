import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Real layout, React commits, ResizeObserver, selection nodes and rail. Variable
// row heights deliberately differ from the unmapped spacer estimate.
const entry = String.raw`
import React, {useLayoutEffect,useMemo,useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {useChatWindow} from "/src/lib/useChatWindow.ts";
import {ChatTurnRail} from "/src/components/ChatTurnRail.tsx";
import {captureReadingAnchor,restoreReadingAnchor,CHAT_MEASURED_TAIL_ROWS as size} from "/src/lib/chatLayoutTelemetry.ts";
import "/src/styles/chat-tools.css";

const h = React.createElement;
const root = createRoot(document.getElementById("test"));
const rows = Array.from({length:size*10}, (_,i) => ({kind:"user",id:"turn"+i,ts:i,text:"turn"+i}));
const frame = () => new Promise(resolve=>requestAnimationFrame(resolve));
const paint = async () => { await frame(); await frame(); };
const input = {};
function Reader() {
  const [all, update] = useState(rows);
  const [query, find] = useState();
  const [bottom, pin] = useState(true);
  const ref = useRef(null), anchor = useRef(null);
  const segments = useMemo(()=>[{kind:"rows",id:"run",rows:all}],[all]);
  const {page,before,after,shift,reveal} = useChatWindow(segments, "thread", bottom, query, true, ref);
  const isJump = query && input.query !== query;
  useLayoutEffect(()=>{
    const el = ref.current, col = el.firstElementChild;
    if (bottom) el.scrollTop = el.scrollHeight;
    else if (isJump && page.match >= 0) col.querySelectorAll("[data-turn-row-id]")[page.match].scrollIntoView({block:"center"});
    else restoreReadingAnchor(el, col, anchor.current);
    anchor.current = captureReadingAnchor(el,col,anchor.current);
    Object.assign(input,{el,col,page,query,update,find,pin,scroll:()=>{
      pin(false);
      anchor.current = captureReadingAnchor(el,col,anchor.current);
      shift(el);
    }});
  });
  const spacer=(prop,ref)=>page[prop] ? h("div",{ref,"data-chat-spacer":prop,style:{height:page[prop]}}):null;
  return h(React.Fragment,null,
    h(ChatTurnRail,{rows:all,scrollRef:ref,preceding:page.preceding,onRevealTurn:reveal,onBeforeJump:()=>{pin(false);anchor.current=null;}}),
    h("div",{ref,style:{height:"100%",width:"90%",overflow:"auto",overflowAnchor:"none"}},
      h("div",{className:"t3-chat-column",style:{display:"block",padding:0}},
        spacer("before",before),
        page.segments[0].rows.map(row=>h("div",{key:row.id,"data-turn-row-id":row.id,style:{height:(row.ts%3+1)*36}},row.text)),
        spacer("after",after))));
}

window.run=async()=>{
  flushSync(()=>root.render(h(Reader)));
  await paint();
  const {el,col}=input;
  const node=id=>col.querySelector('[data-turn-row-id="'+id+'"]');
  const middle=()=>captureReadingAnchor(el,col)?.row;
  const first=rows[0].id;
  const max=rows.length;
  const missAtStart=!node(first)&&!!node(rows.at(-1).id);
  const y=()=>middle()?.getBoundingClientRect().top;
  const scroll=dy=>{el.scrollTop+=dy;flushSync(input.scroll);};
  scroll(-el.clientHeight);
  const sel=getSelection(), selected=middle();
  sel.selectAllChildren(selected);
  await paint();
  const gaps=[];
  // Cross the mounted page several times with an outstanding selection.
  for(let k=0;k<size/2;k++){
    scroll(-el.clientHeight/2);
    await paint();
    if(!middle()||sel.toString()!==selected.textContent)gaps.push(k);
  }
  const expanded=input.page.end-input.page.first>size;
  const row=middle(), before=y();
  sel.removeAllRanges();
  await paint();await paint();
  const released=input.page.end-input.page.first===size&&row===middle()&&Math.abs(y()-before)<=1;
  flushSync(()=>input.update([...rows,{...rows[0],id:"live",text:"latest"}]));
  const anchored=row===middle()&&Math.abs(y()-before)<=1;
  const wanted=rows[size*2].id;
  const notMounted=!node(wanted);
  flushSync(()=>input.find(wanted));
  const hit=node(wanted)===middle();
  flushSync(()=>input.find(undefined));
  const retained=node(wanted)===middle();
  const rail=document.querySelector(".chat-turn-rail-track");
  rail.scrollTop=0;
  await paint();await paint();
  return {missAtStart,gaps,expanded,released,anchored,notMounted,hit,retained,max,ticks:rail.querySelectorAll("button").length};
};
`;

test("reading through windows retains selected text and scroll anchors; find and rail jump outside the mounted page", async t => {
  await runRendererProbe(t, { entry, entries:["src/components/ChatTurnRail.tsx","src/lib/useChatWindow.ts"] }, async page => {
    const result = await page.evalJson("window.run()");
    assert.deepEqual(result.gaps, []);
    for (const key of ["missAtStart","expanded","released","anchored","notMounted","hit","retained"]) {
      assert.equal(result[key], true, key+" "+JSON.stringify(result));
    }
    assert.ok(result.ticks > 0 && result.ticks < result.max);
    const point = await page.evalJson(`(()=>{
      const tick=document.querySelector(".chat-turn-tick");
      const {left,top,width,height}=tick.getBoundingClientRect();
      const x=left+width/2,y=top+height/2;
      return { x,y,hit:tick.contains(document.elementFromPoint(x,y)),text:tick.ariaLabel };
    })()`);
    assert.ok(point.hit);
    assert.ok(point.text.includes("turn0"));
    for (const type of ["mousePressed","mouseReleased"]) {
      await page.send("Input.dispatchMouseEvent", { type, x: point.x,y: point.y,button:"left",clickCount:1 });
    }
    await page.waitFor('document.querySelector(\'[data-turn-row-id="turn0"]\')?.getBoundingClientRect().top < innerHeight');
  });
});
