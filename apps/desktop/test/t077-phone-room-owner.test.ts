import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  applyAssistantPhonePreviewSeed, assistantPhoneStore, hydrateSocialPhoneSnapshot, openAssistantPhoneThread, makePhoneIsolationKey,
  resetAssistantPhoneSession, resolveAssistantPhoneApproval, selectAssistantPhoneIdentity,
  sendOwnerTakeoverMessage, toggleAssistantPhoneTakeover, upsertSocialPhoneThread, type AssistantPhoneThread,
} from "../src/lib/assistantPhoneState.ts";
import { loadSocialPhoneState, markSocialPhoneThreadReadRemote, sendSocialPhoneReplyRemote, toggleSocialPhoneTakeoverRemote } from "../src/lib/assistantPhoneClient.ts";
import { phoneSyncStore } from "../src/lib/phoneSyncState.ts";
import { settingsStore } from "../src/lib/store.ts";
import { startRelayLink, stopRelayLink } from "../src/lib/relay.ts";

function room(assistantId:string, bindingId=assistantId):AssistantPhoneThread {
  return {
    id:"room", assistantId,bindingId, channel:"wechat",channelLabel:"工作",title:"展览协作",
    chatType:"group",avatarInitial:"展",timeLabel:"现在",senderSummary:"主办方",snippet:"是否延期？",
    unreadCount:1,status:"pending_approval",takenOver:false,messages:[],
    pendingApproval:{approvalId:"review",version:1,expiresAtLabel:"待确认",identityLine:"当前身份",
      draftText:"周六照常",reason:"确认日期"},
  };
}
const snapshot=(threads:AssistantPhoneThread[])=>({
  threads,accounts:threads.map(({assistantId,channel,bindingId})=>({
    assistantId, channel, id:assistantId, connectorId:assistantId, bindingId,
    enabled:true, liveState:"connected" as const, displayName:"展览", channelLabel:"工作", unreadCount:0,pendingCount:0,
  })),onlineChannelCount:0,assistants:threads.map(({assistantId:id})=>({
    id,name:id,roleLabel:"助理",connectedChannels:[],
  })),
});

test("reading, takeover, local reply and approval are scoped to the active assistant even with identical room ids",t=>{
  t.after(resetAssistantPhoneSession);
  const peer=room("peer");
  applyAssistantPhonePreviewSeed({...snapshot([peer,room("main")]),open:true,activeAssistantId:"main"});
  openAssistantPhoneThread("room");
  toggleAssistantPhoneTakeover("room");
  assert.ok(sendOwnerTakeoverMessage("room","本周"));
  assert.ok(resolveAssistantPhoneApproval("room","review","approved"));
  const [unchanged,edited]=assistantPhoneStore.get().threads;
  assert.equal(unchanged,peer);
  assert.equal(edited!.unreadCount,0);
  assert.equal(edited!.messages.length,2);
  selectAssistantPhoneIdentity("peer");
  assert.equal(assistantPhoneStore.get().activeThreadId,null);
  assert.ok(resolveAssistantPhoneApproval("room","review","rejected"));
  assert.equal(assistantPhoneStore.get().threads[1],edited);
  assert.equal(sendOwnerTakeoverMessage("missing","不可发送"),false);
});

test("old read receipts cannot overwrite a rebound thread or reactivate deleted rooms",t=>{
  t.after(resetAssistantPhoneSession);
  const first=room("main"),second=room("main","later");
  hydrateSocialPhoneSnapshot(snapshot([first]));
  openAssistantPhoneThread(first.id);
  hydrateSocialPhoneSnapshot(snapshot([second]));
  assert.equal(assistantPhoneStore.get().activeThreadId,null);
  upsertSocialPhoneThread({...first,unreadCount:0});
  upsertSocialPhoneThread(room("other"));
  assert.deepEqual(assistantPhoneStore.get().threads,[second]);
  upsertSocialPhoneThread({...second,unreadCount:0});
  assert.equal(assistantPhoneStore.get().threads[0]!.unreadCount,0);
});

test("room transport refuses cached/ambiguous ids before POST and rejects a mismatched receipt",async t=>{
  const saved=settingsStore.get(), socket=globalThis.WebSocket;
  const server="https://pocket.example.com";
  let writes=0;
  const payloads:unknown[]=[];
  let response:unknown={ok:true};
  let pendingRead: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
  class LocalSocket {static OPEN=1; readyState=0; close(){this.readyState=3;}}
  globalThis.WebSocket=LocalSocket as unknown as typeof WebSocket;
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    if(url.endsWith("/reply")) payloads.push(JSON.parse(String(init.body)));
    if (/\/threads\/room\/(reply|read)$/.test(url)) writes++;
    if (pendingRead && url.endsWith("/read")) return pendingRead.promise;
    return Response.json(response);
  });
  t.after(()=>{
    stopRelayLink();
    globalThis.WebSocket=socket;
    settingsStore.set(saved);
    resetAssistantPhoneSession();
  });
  settingsStore.set({server,deviceId:randomUUID(),notifications:false});
  startRelayLink(server,randomUUID());
  const main=room("main"), peer=room("peer");
  hydrateSocialPhoneSnapshot(snapshot([main,peer]));
  openAssistantPhoneThread(main.id);
  const attempt=async()=>{
    await markSocialPhoneThreadReadRemote(main.id);
    assert.equal((await sendSocialPhoneReplyRemote(main.id,"日期")).ok,false);
    assert.equal(writes,0);
  };
  phoneSyncStore.set({phase:"ready"});
  await attempt();
  hydrateSocialPhoneSnapshot(snapshot([main]));
  for (const phase of ["idle","loading","error"] as const) {
    phoneSyncStore.set({phase});
    await attempt();
  }
  phoneSyncStore.set({phase:"ready"});
  response={ok:true,deliveryState:"sent",thread:peer};
  const result=await sendSocialPhoneReplyRemote(main.id,"日期");
  assert.equal(writes,1);
  assert.equal(result.deliveryState,"unverified");
  assert.equal(result.ok,false);
  assert.deepEqual(assistantPhoneStore.get().threads.map(t=>t.assistantId),["main"]);

  const base=snapshot([main]);
  for(const accounts of [[],base.accounts.map(a=>({...a,enabled:false})),
    base.accounts.map(a=>({...a,bindingId:"replaced"})),base.accounts.map(a=>({...a,liveState:"paused" as const}))]){
    hydrateSocialPhoneSnapshot({...base,accounts});
    await sendSocialPhoneReplyRemote(main.id,"过期");
    assert.equal(writes,1);
  }
  const topic={...main,chatType:"thread",roomId:"group",externalThreadId:"topic",connectorId:"main"};
  const event={...topic,id:"question",threadId:topic.id,externalMessageId:"origin",
    senderKind:"external",senderName:"来信",text:"问题",createdAt:Date.now()};
  for(const messages of [[],[{...event,threadId:"foreign"}],[{...event,bindingId:"replaced"}],
    [{...event,roomId:"other"}],[{...event,assistantId:"other"}],
    [{...event,deliveryState:"failed"}],[{...event,deliveryState:"unverified"}],
    [{...event,senderKind:"assistant"}],[{...event,externalMessageId:" "}],[event]]){
    response={ok:true,...base,threads:[{...topic,messages}]};
    assert.ok(await loadSocialPhoneState());
    openAssistantPhoneThread(main.id);
    response={ok:true,deliveryState:"sent"};
    const result=await sendSocialPhoneReplyRemote(main.id,"话题内回复");
    assert.equal(result.ok,messages[0]===event);
  }
  assert.deepEqual(payloads,[{text:"日期"},{text:"话题内回复",replyToMessageId:"origin"}]);

  // A stale read receipt can have the exact timestamp of a later handoff.
  const original={...topic,takenOver:true,lastMessageAt:event.createdAt,messages:[event]};
  response={ok:true,...base,threads:[original]};
  assert.ok(await loadSocialPhoneState());
  openAssistantPhoneThread(main.id);
  pendingRead=Promise.withResolvers<Response>();
  const read=markSocialPhoneThreadReadRemote(main.id);
  response={ok:true,thread:{...original,takenOver:false}};
  assert.equal(await toggleSocialPhoneTakeoverRemote(main.id,false),true);
  pendingRead.resolve(Response.json({ok:true,thread:original}));
  await read;
  assert.equal(assistantPhoneStore.get().threads[0]!.takenOver,false);
});

test("draft identity distinguishes connectors and real ids from missing fields", () => {
  const target = { assistantId:"main", threadId:"room" };
  const ids = [
    target, {...target, bindingId:"default"}, {...target, connectorId:"default"},
    {...target, bindingId:"same", connectorId:"first"},
    {...target, bindingId:"same", connectorId:"second"},
  ];
  assert.equal(new Set(ids.map(makePhoneIsolationKey)).size, ids.length);
});
