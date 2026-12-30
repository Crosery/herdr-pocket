import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import type { ServerFrame } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

async function wait(check:() => boolean) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > 2500) throw new Error("local relay did not reach expected state");
    await new Promise<void>(done => setTimeout(done,10));
  }
}

test("local WS host: phone ACP uses only the configured device and a restricted fresh session; takeover cancels it without stopping ChatUI", {timeout:8000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "phone-host-"));
  const relay = new Relay({dbPath:join(dir,"relay.db"),log:()=>{},assistantTiming:{coalesceWindowMs:0}});
  const port = await relay.listen(0,"127.0.0.1");
  const sockets:WebSocket[] = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await relay.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const prompts: Array<{host:string; id:string; params:Record<string,unknown>}> = [];
  const cancellations: unknown[] = [];
  const frames: ServerFrame[] = [];
  async function connect(kind:"host"|"viewer") {
    const {token,device} = relay.store.createDevice({kind,name:"同名电脑"});
    const ws = new WebSocket("ws://127.0.0.1:"+port+"/v1/ws",{headers:{authorization:"Bearer "+token}});
    sockets.push(ws);
    ws.on("message",raw => {
      const msg = JSON.parse(raw.toString());
      if (kind==="viewer") { frames.push(msg); return; }
      if (msg.type !== "rpc") return;
      if (msg.method === "acp.prompt") {
        prompts.push({host:device.id,id:msg.id,params:msg.params});
        return;
      }
      if (msg.method === "acp.cancel") cancellations.push(msg.params.sessionKey);
      ws.send(JSON.stringify({type:"rpc_result",id:msg.id,result:{ok:true,harnesses:[]}}));
    });
    await new Promise<void>((resolve,reject) => { ws.once("open",resolve); ws.once("error",reject); });
    if (kind === "host") ws.send(JSON.stringify({type:"hello",version:1,platform:"darwin",sources:["hc"]}));
    return {token,device,ws};
  }
  await connect("host");
  const host = await connect("host");
  const viewer = await connect("viewer");
  async function api(path: string) {
    const r = await fetch("http://127.0.0.1:"+port+path,{headers:{authorization:"Bearer "+viewer.token}});
    assert.equal(r.status,200);
    return await r.json();
  }
  await wait(() => frames.length > 0);
  relay.assistant.useModels({name:"本地助手",voice:false,executionMode:"acp",autoFailover:true,
    acp:{harness:"codex",deviceId:host.device.id,permissionMode:"full",fallbackToModel:true}});
  relay.assistant.say("主对话正在等待");
  await wait(() => prompts.length===1);
  const app = prompts[0]!;
  const deliveries:string[] = [];
  const pending = relay.socialPhone.handleBridgeInbound({
    channel:"wechat",connectorId:"private-account",roomId:"peer",externalMessageId:"msg-1",senderId:"peer",
    senderRole:"owner",text:"仅在手机上的询问",isMentioned:true,
    origin:{channel:"wechat",chatType:"dm",threadId:"peer",connectorId:"private-account",externalMessageId:"msg-1"},
    deliverReply:async text => {deliveries.push(text);return {ok:true,externalMessageId:"receipt"};},
  });
  try {
    await wait(() => prompts.length===2);
    const phone = prompts[1]!;
    assert.equal(app.host,host.device.id);
    assert.equal(phone.host,host.device.id);
    assert.equal(app.params.sessionKey,"assistant:main");
    assert.equal(app.params.permissionMode,"full");
    assert.match(String(phone.params.sessionKey),/^assistant:phone:/);
    assert.equal(phone.params.permissionMode,"ask");
    assert.equal(phone.params.forceNewSession,true);
    assert.equal(phone.params.disableNativeTools,true);
    assert.equal(phone.params.fallbackToRelayModel,false);
    assert.doesNotMatch(String(phone.params.prompt), /主对话正在等待/);
    const state = await api("/v1/assistant/social-phone/state");
    const thread = state.threads[0];
    assert.equal(thread.messages[0].text,"仅在手机上的询问");
    const denied = await fetch("http://127.0.0.1:"+port+"/v1/assistant/social-phone/threads/"+encodeURIComponent(thread.id)+"/takeover",{
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({takenOver:true}),
    });
    assert.equal(denied.status,401);
    assert.ok(!relay.socialPhone.store.getThread(thread.id)?.takenOver);
    relay.socialPhone.setTakeover(thread.id,true);
    await wait(() => cancellations.includes(phone.params.sessionKey));
    assert.ok(!cancellations.includes(app.params.sessionKey));
    assert.equal(await pending,"");
    assert.ok(relay.assistant.state().busy);
    host.ws.send(JSON.stringify({type:"rpc_result",id:app.id,result:{ok:true,text:"主对话完成",usedHarness:"codex",steps:[]}}));
    await wait(() => !relay.assistant.state().busy);
    assert.equal(relay.assistant.state().items.at(-1)?.text,"主对话完成");
    assert.deepEqual(deliveries,[]);
    assert.ok(frames.some(f => f.type==="social_phone_event"));
    const chat = frames.filter(f => f.type.startsWith("assistant_"));
    assert.doesNotMatch(JSON.stringify([chat,await api("/v1/assistant")]),/仅在手机上的询问/);
  } finally {
    relay.assistant.close();
    await pending.catch(()=>{});
  }
});
