import assert from "node:assert/strict";
import { test } from "node:test";
import { checkStage } from "./_phoneSourceRuntime.mjs";

test("receiver can reverse on the same frame, navigate in both directions, and drop all layers on reduced motion",async t=>{
  await checkStage(t,async ({page,click,wait})=>{
    await page.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"no-preference"}]});
    await page.evalJson(`(()=>{
      delete document.documentElement.dataset.calm;
      window.press=id=>document.querySelector('[data-testid="'+id+'"]').click();
      window.framesOf=el=>el.getAnimations().flatMap(a=>a.effect.getKeyframes().map(frame=>frame.transform));
      window.__atmamisApplyPhonePreview({open:false,assistants:[{id:"main",name:"小羊",roleLabel:"助理",connectedChannels:[]}],
        threads:[{id:"room",title:"群聊",assistantId:"main",messages:[],status:"replied",channel:"wechat",
          channelLabel:"协作",timeLabel:"现在",snippet:"待确认",chatType:"group",unreadCount:1}]});
    })()`);
    await click("assistant-phone-ear");
    await wait("assistant-phone-row-room");
    await click("assistant-phone-row-room");
    const forward=await page.evalJson('framesOf(document.querySelector(".ap-body"))');
    assert.ok(forward.some((key:string)=>/^translate3d\([1-9]/.test(key)),JSON.stringify(forward));
    await click("assistant-phone-back-btn");
    const back=await page.evalJson('framesOf(document.querySelector(".ap-body"))');
    assert.ok(back.some((key:string)=>/^translate3d\(-/.test(key)),JSON.stringify(back));
    const reverse=await page.evalJson(`(async()=>{
      press("assistant-phone-collapse-btn");
      await Promise.resolve();
      const surface=document.querySelector(".ap-return-surface"),ear=document.querySelector(".asst-party-slot");
      const flight=surface.getAnimations()[0];
      flight.pause();
      flight.currentTime=flight.effect.getTiming().duration/2;
      const rect=surface.getBoundingClientRect(),slot=ear.getBoundingClientRect();
      const hit=ear.contains(document.elementFromPoint(slot.x+slot.width/2,slot.y+slot.height/2));
      press("assistant-phone-ear");
      await Promise.resolve();
      const phone=document.querySelector(".ap-shell");
      const enter=phone.getAnimations()[0];
      enter.pause();
      enter.currentTime=0;
      const current=phone.getBoundingClientRect();
      return {hit,inert:surface.inert,disposed:!surface.isConnected,
        error:Math.max(...["x","y","width","height"].map(k=>Math.abs(rect[k]-current[k])))};
    })()`);
    assert.ok(reverse.hit && reverse.inert && reverse.disposed && reverse.error<1,JSON.stringify(reverse));
    await page.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
    await page.waitFor('!document.querySelector(".ap-shell").getAnimations().length');
    await click("assistant-phone-collapse-btn");
    await wait("assistant-phone-ear");
    assert.equal(await page.evalJson('!!document.querySelector(".ap-return-surface,.ap-modal-overlay,.ap-shell")'),false);
    await click("assistant-phone-ear");
    await wait("assistant-phone-row-room");
    assert.deepEqual(await page.evalJson('framesOf(document.querySelector(".ap-shell"))'),[]);
    await click("assistant-phone-row-room");
    assert.deepEqual(await page.evalJson('framesOf(document.querySelector(".ap-body"))'),[]);
    assert.deepEqual(page.pageErrors,[]);
  });
});
