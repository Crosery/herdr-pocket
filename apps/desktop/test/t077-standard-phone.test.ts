import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkStage } from "./_phoneSourceRuntime.mjs";

test("clean phone: real direct setup, no redundant actions, failed channel recovery and explicit skins", async t => {
  await checkStage(t, async ({page,click,wait}) => {
    const folder = process.env.PHONE_SCREENSHOT_DIR;
    const shell = 'document.querySelector(".ap-shell")';
    const empty = 'document.querySelector(".ap-empty")';
    const avatars = await page.evalJson("phoneFixture.avatars");
    const assistants = ["小羊","展览导赏","现场统筹"].map((name,index)=>({
      id:index ? "team-"+index : "main",name,roleLabel:index?"协作助理":"主助理",
      avatarSrc:index ? avatars[index] : undefined,connectedChannels:[],
    }));
    const accounts = ["wechat","feishu","qq"].map((channel,index)=>({
      assistantId:"main",id:channel,channel,channelLabel:["协作","研发","活动"][index],displayName:"设计组",
      liveState:"connected",enabled:true,unreadCount:0,pendingCount:0,
    }));
    const room = {
      id:"planning",assistantId:"main",bindingId:accounts[0].id,title:"春季展览筹备组",
      channel:accounts[0].channel,channelLabel:"协作",chatType:"group",timeLabel:"14:08",
      unreadCount:0,takenOver:false,status:"replied",senderSummary:"策展组",snippet:"明天见。",
      messages:[
        ["external","策展组","入口海报的新版本收到了吗？"],
        ["assistant","小羊","收到了，导览时间已经改为上午十点。"],
        ["external","现场统筹","好的，我会提前十五分钟到场。"],
        ["assistant","小羊","明天见。"],
      ].map(([senderKind,senderName,text],i)=>({
        id:"turn-"+i,senderKind,senderName,text,timeLabel:"14:0"+(i+5),
        deliveryState:senderKind==="assistant"?"sent":undefined,
      })),
    };
    const seed = async (data: object) => {
      await page.evalJson("window.__atmamisApplyPhonePreview("+JSON.stringify({assistants:[assistants[0]],accounts:[],threads:[],open:true,...data})+")");
      await wait("assistant-phone-shell");
    };
    await page.evalJson("phoneFixture.clear()");
    for (const [width,height] of [[1440,900],[780,720]]) for (const theme of ["light","dark"]) {
      await page.send("Emulation.setDeviceMetricsOverride",{width,height,mobile:false,deviceScaleFactor:2});
      await page.evalJson("document.documentElement.dataset.theme="+JSON.stringify(theme));
      const capture = async (label: string) => {
        const audit = await page.evalJson(`(async()=>{
          await document.fonts.ready;
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          await Promise.allSettled(document.getAnimations().filter(a=>a.effect?.getTiming().iterations===1).map(a=>a.finished));
          const shell=${shell}, rect=shell.getBoundingClientRect();
          const misses=[];
          for(const el of shell.querySelectorAll("button:enabled,input,textarea")){
            const r=el.getBoundingClientRect();
            if(!r.width||!r.height)continue;
            const x=r.x+r.width/2,y=r.y+r.height/2;
            if(y<rect.top||y>rect.bottom)continue;
            if(!el.contains(document.elementFromPoint(x,y))||x<0||x>innerWidth||y<0||y>innerHeight)misses.push(el.dataset.testid);
          }
          return {standard:shell.dataset.standard,bg:getComputedStyle(shell.querySelector(".ap-screen")).backgroundColor,misses};
        })()`);
        assert.deepEqual(audit,{standard:"true",bg:theme==="light"?"rgb(255, 255, 255)":"rgb(16, 20, 26)",misses:[]},label);
        if(folder){
          const png=await page.send("Page.captureScreenshot",{format:"png",fromSurface:true});
          writeFileSync(join(folder,(width===1440?"":width+"-")+theme+"-"+label+".png"),Buffer.from(png.data,"base64"));
        }
      };
      await seed({});
      await wait("phone-inbox-connect");
      assert.equal(await page.evalJson(empty+'.querySelectorAll("button").length'),1);
      await capture("unconnected");
      await click("phone-inbox-connect");
      await wait("social-platform-list");
      assert.equal(await page.evalJson(shell+'.querySelector("[data-testid=social-platform-list]").closest(".ap-screen")!=null'),true);
      await click("phone-source-setup-back");
      await wait("phone-inbox-connect");
      await seed({accounts});
      await page.waitFor(empty+'?.dataset.state==="connected"');
      assert.deepEqual(await page.evalJson('['+empty+'.querySelectorAll("button").length,'+empty+'.querySelectorAll("[role=img]").length]'),[0,accounts.length]);
      await capture("connected-empty");
      await seed({accounts:[{...accounts[0],liveState:"error"}]});
      await wait("phone-resync");
      await capture("failed");
      await click("phone-resync");
      await seed({accounts,threads:[room]});
      await click("assistant-phone-row-planning");
      await wait("assistant-phone-reply-input");
      await capture("chat");
      await click("assistant-phone-back-btn");
      await seed({assistants,accounts});
      await click("phone-switch-trigger");
      await wait("phone-switch-to-team-1");
      await capture("multi-identity");
      await click("phone-switch-to-team-1");
      await click("phone-inbox-connect");
      await wait("assistant-phone-tab-contacts");
      await click("assistant-phone-tab-messages");
      await wait("phone-inbox-connect");
      assert.equal(await page.evalJson('document.querySelector(".ap-head-title").textContent'),assistants[1].name);
    }
    await page.evalJson('phoneFixture.fit("team-1",0)');
    await page.waitFor(shell+'.dataset.standard===undefined');
    await click("phone-switch-trigger");
    await click("phone-switch-to-main");
    await page.waitFor(shell+'.dataset.standard==="true"');
    const chosen=await page.evalJson('phoneFixture.fit(null,1)');
    await page.waitFor(shell+'.dataset.skin==='+JSON.stringify(chosen));
    await click("assistant-phone-collapse-btn");
    await click("assistant-phone-ear");
    await wait("assistant-phone-shell");
    assert.equal(await page.evalJson(shell+'.dataset.skin'),chosen);
    assert.deepEqual(page.pageErrors,[]);
    assert.deepEqual(page.consoleErrors,[]);
  });
});
