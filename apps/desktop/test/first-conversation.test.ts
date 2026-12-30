import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { FirstConversation, FIRST_CHECKLIST_EXAMPLE } from "@herdr-pocket/protocol";

const state={
  settings:{server:null,deviceId:null,lastServer:null,tutorialStatus:0,onboarding:"new"},
  assistant:{loaded:true,items:[],ready:false},
  config:{loaded:true,config:{firstConversation:"unnamed"}},
};
Object.assign(globalThis,{__firstDesktop:state});
const mock=`
 const state=globalThis.__firstDesktop;
 export const createStore=s=>({get:()=>s,use:f=>f(s)});
 export const settingsStore=createStore(state.settings);
 export const assistantStore=createStore(state.assistant);
 export const assistantConfigStore=createStore(state.config);
 export const assetUrl=src=>src;
 export const assistantAvatarStore=createStore({avatarId:"user"});
 export const resolveCompanionMoodAsset=()=>"portrait.webp";
 export const resolveCompanionMoodMotionVideo=()=>undefined;
 export const XiaoyangOrb=()=>null,recordControlChange=()=>{},logger={},logAction=()=>{},getCurrentPageContext=()=>({}),
  popL3Surface=()=>{},pushL3Surface=()=>{},overlayStore=createStore({open:0}),
  modalStackStore=createStore({stack:[]}),registerOpenModal=()=>{},unregisterOpenModal=()=>{},
  dismissTransientToasts=()=>{},subscribeTransientToastDismiss=()=>()=>{};
`;
const ports=new Set(["../lib/log","../lib/pageTelemetry","../lib/actionTelemetry","../lib/store","../lib/overlayStore",
  "./MascotAndVendor","../../lib/bridge","../../lib/assistantAvatarStore","../../lib/assistant","../../lib/store"]);
const mocks="data:text/javascript,"+encodeURIComponent(mock);
const css="data:text/javascript,export default null";
registerHooks({
  resolve(specifier,ctx,next) {
    if (ports.has(specifier)) return {url:mocks,shortCircuit:true};
    if (specifier.endsWith(".css")) return {url:css,shortCircuit:true};
    return next(specifier,ctx);
  },
  load(url,ctx,next) {
    if (!url.endsWith(".tsx")) return next(url,ctx);
    const source=ts.transpileModule(readFileSync(new URL(url),"utf8"),{
      compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,jsx:ts.JsxEmit.ReactJSX},
    }).outputText;
    return {format:"module",source,shortCircuit:true};
  },
});
const {FirstStage,followFirstPanel}=await import("../src/components/first/FirstStage.tsx");
const {rememberInferredRelay,useFirstChatAdmission}=await import("../src/components/first/useFirstChatAdmission.ts");

test("pairing, history and positive first install admission take precedence over an empty screen",()=>{
  function Decision({enabled}:{enabled:boolean}) { return useFirstChatAdmission(enabled)?"admitted":"original" }
  for (const anchored of [false,true]) for(const passkeyLinked of [false,true]){
    assert.equal(rememberInferredRelay(true,{anchored,passkeyLinked}),anchored || passkeyLinked);
    assert.equal(rememberInferredRelay(false,{anchored,passkeyLinked}),true);
  }
  assert.equal(rememberInferredRelay(true,null),false);
  const admitted=(enabled=true)=>renderToStaticMarkup(createElement(Decision,{enabled}))==="admitted";
  assert.ok(admitted());
  assert.equal(admitted(false),false);
  const server="https://pocket.example.com";
  Object.assign(state.settings,{lastServer:server});
  assert.equal(admitted(),false);
  Object.assign(state.settings,{server,deviceId:"viewer"});
  for(const loaded of [false,true])for(const eligible of [undefined,"unnamed","established"])for(const history of [false,true]){
    Object.assign(state.assistant,{loaded,items:history?[{role:"user"}]:[]});
    Object.assign(state.config.config,{firstConversation:eligible});
    assert.equal(admitted(),loaded && eligible==="unnamed" && !history);
    assert.equal(admitted(false),false);
  }
});

test("the compiled stage renders genuinely actionable checklist rows, note edit and undo, and a single connection action",async()=>{
  for (const paired of [false,true]){
    const conversation=new FirstConversation({current:()=>true,save:async()=>"saved"},null);
    const render=()=>renderToStaticMarkup(createElement(FirstStage,{conversation,paired,
      nextLabel:paired?"进入对话":"直接连接",onLeave:()=>{},connection:"当前连接"}));
    const act=conversation.dispatch;
    const initial=render();
    assert.ok(initial.includes("我还没有名字"));
    assert.ok(!initial.includes("当前连接"));
    assert.ok(initial.includes('data-testid="first-exit"'));
    await act({type:"sample"});
    assert.ok(render().includes(FIRST_CHECKLIST_EXAMPLE));
    await act({type:"submit"});
    const list=conversation.snapshot().log.at(-1);
    assert.ok(list?.kind==="list");
    assert.equal(render().match(/role="checkbox"/g)?.length,list.items.length);
    for (const [row,item] of list.items.entries()){
      assert.ok(render().includes(item.text));
      await act({type:"check",id:list.id,row});
      assert.equal(render().match(/aria-checked="true"/g)?.length,row+1);
    }
    await act({type:"type",value:"我叫星光，你叫阿澄。"});
    await act({type:"submit"});
    assert.match(render(),/这样记，好吗/);
    assert.ok(!render().includes('data-testid="first-input"'));
    await act({type:"save"});
    assert.match(render(),/修改.*撤销/);
    await act({type:"undo",revision:conversation.snapshot().profile.revision});
    assert.ok(!render().includes("撤销"));
    const draft="请帮我检查部署结果。";
    await act({type:"type",value:draft});await act({type:"submit"});
    const route=render();
    assert.ok(route.includes(draft));
    assert.equal(route.match(/data-testid="first-(connect|route)"/g)?.length,1);
    await act({type:"pair"});assert.ok(render().includes("当前连接"));
    await act({type:"back"});assert.ok(render().includes(draft));
    await act({type:"back"});assert.ok(render().includes('data-testid="first-exit"'));
  }
});

test("a slow connection form grows after entry: align once, then yield entirely to scrolling and edits",t=>{
  let react:(()=>void)|undefined;
  class Size {
    constructor(cb:()=>void){react=cb}
    observe(){}
    disconnect(){react=undefined}
  }
  const previous=Object.getOwnPropertyDescriptor(globalThis,"ResizeObserver");
  Object.defineProperty(globalThis,"ResizeObserver",{value:Size,configurable:true});
  t.after(()=>{
    if(previous)Object.defineProperty(globalThis,"ResizeObserver",previous);
    else Reflect.deleteProperty(globalThis,"ResizeObserver");
  });
  for(const gesture of ["pointerdown","wheel","keydown","touchstart"]){
    const area=Object.assign(new EventTarget(),{scrollTop:0,getBoundingClientRect:()=>({top:60})});
    const sheet={getBoundingClientRect:()=>({top:310-area.scrollTop})};
    const remove=followFirstPanel(area as unknown as HTMLElement,sheet as HTMLElement);
    react!();
    assert.equal(area.scrollTop,250);
    react!();
    assert.equal(area.scrollTop,250);
    area.dispatchEvent(new Event(gesture));
    area.scrollTop=0;
    react?.();
    assert.equal(area.scrollTop,0);
    remove();assert.equal(react,undefined);
  }
});
