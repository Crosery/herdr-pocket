import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSISTANT_PHONE_MODAL_BREAKPOINT } from "../src/lib/assistantPhoneTypes.ts";
import { checkStage } from "./_phoneSourceRuntime.mjs";

const ear = "assistant-phone-ear";
const collapse = "assistant-phone-collapse-btn";
// Reproduce the first two rendered frames of a 60Hz display. Advance the
// actual animation clock, not wall-clock sleeps that vary under CI load.
const initialFrame = 2;
const heldFrames = 2;

test("early phone collapse stays under the pointer through dispatch and release, and Escape reverses too", async t => {
  await checkStage(t, async ({ page, click, wait }) => {
    const samples: unknown[] = [];
    await page.send("Emulation.setEmulatedMedia", {features: [{name:"prefers-reduced-motion",value:"no-preference"}]});
    await page.evalJson(`(()=>{
      delete document.documentElement.dataset.calm;
      const tid=id=>document.querySelector('[data-testid="'+id+'"]');
      window.phoneEvents=[];
      for (const kind of ["pointerdown","pointerup","click","keydown"]) {
        window.addEventListener(kind,e=>{
          if(!e.isTrusted)return;
          if(kind==="click"||e.key==="Escape")window.invoked=performance.now();
          if(kind!=="keydown")phoneEvents.push([kind,e.target.closest("button")?.dataset.testid]);
        },true);
      }
      window.trackEntrance=()=>{
        window.flight=null;
        window.returnTrace={insertions:0,removed:false,finished:false,dress:false};
        let casing;
        const observer=new MutationObserver(records=>{
          for(const change of records){
            for(const node of change.addedNodes){
              if(node.nodeType!==Node.ELEMENT_NODE)continue;
              if(node.matches('[data-testid="phone-dressup-studio"]')||node.querySelector('[data-testid="phone-dressup-studio"]'))returnTrace.dress=true;
              if(!node.matches(".ap-return-surface"))continue;
              casing=node;
              returnTrace.insertions++;
              returnTrace.latency=performance.now()-invoked;
              returnTrace.inert=node.inert&&getComputedStyle(node).pointerEvents==="none";
              const exit=node.getAnimations().find(a=>a.effect.getKeyframes().some(k=>k.transform&&k.transform!=="none"));
              returnTrace.duration=exit?.effect.getTiming().duration;
              returnTrace.running=exit?.playState==="running";
              exit?.finished.then(()=>{returnTrace.finished=true},()=>{returnTrace.finished=false});
            }
            if(casing&&Array.from(change.removedNodes).includes(casing)){
              returnTrace.removed=true;
              observer.disconnect();
            }
          }
          if(window.flight)return;
          const shell=tid("assistant-phone-shell");
          if(!shell)return;
          const motion=shell.getAnimations().find(a=>a.effect.getKeyframes().some(k=>k.transform));
          if(!motion)return;
          motion.pause();
          window.flight=motion;
          window.phoneEvents=[];
        });
        observer.observe(document.body,{childList:true,subtree:true});
      };
      window.sampleFrame=(frame,point)=>{
        if(flight.playState!=="idle")flight.currentTime=frame*1000/60;
        const button=tid("${collapse}");
        const box=button?.getBoundingClientRect();
        const x=point?.x??(box.x+box.width/2),y=point?.y??(box.y+box.height/2);
        const hit=document.elementFromPoint(x,y);
        return {x,y,width:box.width,height:box.height,ms:flight.currentTime,target:hit?.closest("button")?.dataset.testid,
          inFlight:flight.currentTime>0&&flight.currentTime<flight.effect.getTiming().duration};
      };
    })()`);
    const begin = async () => {
      await page.evalJson("trackEntrance()");
      await click(ear);
      await wait(collapse);
      assert.equal(await page.evalJson("!!window.flight"),true,"real entrance animation must start");
      const point = await page.evalJson(`sampleFrame(${initialFrame})`);
      assert.equal(point.target,collapse);
      assert.ok(point.inFlight);
      return {x:point.x,y:point.y};
    };
    const closed = async (label: string) => {
      // Inspect the live insertion, not an arbitrarily late CDP round-trip.
      // On a busy renderer the next response can arrive after the flight ends.
      await page.waitFor('returnTrace.removed && !document.querySelector(".ap-return-surface,.ap-modal-overlay,.ap-modal-sheet,.ap-shell")');
      const state = await page.evalJson("returnTrace");
      samples.push({label,...state});
      assert.equal(state.insertions,1,label);
      assert.equal(state.running,true,label);
      assert.equal(state.inert,true,label);
      assert.ok(state.duration>0,label);
      assert.equal(state.finished,true,label);
      assert.equal(state.dress,false,label);
      assert.equal(await page.evalJson("document.activeElement.dataset.testid"),ear,label);
    };
    for (const width of [1440,ASSISTANT_PHONE_MODAL_BREAKPOINT,780,390]) {
      await page.setViewport(width,844);
      for (const dispatchLag of [0,2]) {
        const point = await begin();
        const frame = initialFrame + dispatchLag;
        const at = (n: number) => page.evalJson(`sampleFrame(${n},${JSON.stringify(point)})`);
        const before = await at(frame);
        const label = JSON.stringify({width,dispatchLag,point,before});
        assert.equal(before.target,collapse,label);
        const send = (type: string) => page.send("Input.dispatchMouseEvent",{type,...point,button:"left",clickCount:1});
        await send("mousePressed");
        const release = await at(frame+heldFrames);
        assert.ok(release.inFlight,label);
        assert.equal(release.target,collapse,label);
        await send("mouseReleased");
        assert.deepEqual(await page.evalJson("phoneEvents"),[
          ["pointerdown",collapse],["pointerup",collapse],["click",collapse],
        ],label);
        await closed(label);
      }
      await begin();
      for(const type of ["keyDown","keyUp"]) {
        await page.send("Input.dispatchKeyEvent",{type,key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      }
      await closed("Escape at "+width);
    }
    t.diagnostic(JSON.stringify(samples));
  });
});
