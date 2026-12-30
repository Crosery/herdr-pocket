import assert from "node:assert/strict";
import {test} from "node:test";
import {checkStage} from "./_phoneSourceRuntime.mjs";

function seed(count: number) {
  const assistants = Array.from({length:count+1},(_,i)=>({
    id:i?"member-"+i:"main", name:i?"协作助理 "+i:"小羊", roleLabel:i?"项目":"主助理", connectedChannels:[],
  }));
  const accounts = assistants.map(({id,name})=>({
    assistantId:id,id:"account-"+id,channel:"wechat",channelLabel:"测试",displayName:name,liveState:"connected",enabled:true,
  }));
  const threads = accounts.map(({assistantId,id,displayName},index)=>({
    assistantId,id:"room-"+assistantId,bindingId:id,title:displayName+" 群聊",chatType:"group",
    channel:"wechat",channelLabel:"测试",unreadCount:index+1,status:"unreplied",takenOver:false,
    avatarInitial:"群",senderSummary:displayName,snippet:"待回复",timeLabel:"14:00",
    messages:Array.from({length:40},(_,i)=>({
      id:"message-"+i,senderKind:"external",senderName:displayName,text:"第 "+i+" 条消息",timeLabel:"14:00",
    })),
  }));
  return {assistants,accounts,threads,open:false,activeAssistantId:assistants.at(-1)!.id};
}

test("single phone key resumes the selected assistant and thread without dropping draft or reading position",async t=>{
  await checkStage(t,async ({page,click,wait})=>{
    for(const [width,theme] of [[1440,"light"],[780,"dark"]] as const) {
      await page.setViewport(width,800);
      for (const count of [0,1,9]) {
        const data=seed(count);
        await page.evalJson("document.documentElement.dataset.theme="+JSON.stringify(theme));
        await page.evalJson("window.__atmamisApplyPhonePreview("+JSON.stringify(data)+")");
        await wait("assistant-phone-ear");
        const rail=await page.evalJson(`(()=>{
          const bar=document.querySelector(".asst-party-rail"),r=bar.getBoundingClientRect();
          return [bar.querySelectorAll("button,[role=button],a,input").length,r.width,r.height,bar.querySelector("button").title];
        })()`);
        assert.deepEqual(rail.slice(0,3),[1,44,44]);
        assert.ok(rail[3].includes(data.assistants.at(-1)!.name));
        await click("assistant-phone-ear");
        const row = "assistant-phone-row-room-"+data.activeAssistantId;
        await click(row);
        const field="assistant-phone-reply-input";
        await click(field);
        const draft="未发送 "+width+" "+data.activeAssistantId;
        await page.evalJson('document.querySelector("[data-testid=assistant-phone-reply-input]").select()');
        await page.send("Input.insertText",{text:draft});
        const pos=await page.evalJson(`(async()=>{
          const feed=document.querySelector(".ap-messages");
          feed.scrollTop=feed.scrollHeight/3;
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          return feed.scrollTop;
        })()`);
        assert.ok(pos>0);
        await click("assistant-phone-collapse-btn");
        await click("assistant-phone-ear");
        await wait("assistant-phone-shell");
        const inspect=async()=>page.evalJson(`[
          document.querySelector("[data-testid=assistant-phone-reply-input]")?.value,
          document.querySelector(".ap-messages")?.scrollTop,
          !!document.querySelector(".asst-party-picker,[data-testid=phone-switch-page]"),
          document.querySelectorAll(".ap-shell").length
        ]`);
        assert.deepEqual(await inspect(),[draft,pos,false,1]);
        if(count) {
          await click("phone-switch-trigger");
          await click("phone-switch-to-main");
          await wait("assistant-phone-row-room-main");
          await click("phone-switch-trigger");
          await click("phone-switch-to-"+data.activeAssistantId);
          await wait(field);
          assert.deepEqual(await inspect(),[draft,pos,false,1]);
        }
        await click("assistant-phone-collapse-btn");
      }
    }
  });
});
