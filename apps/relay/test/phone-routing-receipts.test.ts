import test from "node:test";
import assert from "node:assert/strict";
import { awaitBridgeReceipt, serveBridgeTurn, type BridgeReceipt } from "../src/assistant/bridgeReplySemantics.ts";
import { DingtalkBridgeManager } from "../src/assistant/dingtalkBridge.ts";
import { WechatBridgeManager } from "../src/assistant/wechatBridge.ts";
import { QqBridgeManager } from "../src/assistant/qqBridge.ts";

test("provider-level negative and missing receipts are never accepted as successful delivery on HTTP 200", async t => {
  const payloads: unknown[] = [{errcode:1001}, {}, {}, {errcode:0}];
  let calls = 0;
  const deps = {
    getSecret:() => null, saveSecret:() => {}, askAssistant:async () => "",
    fetchImpl:async () => new Response(JSON.stringify(payloads[calls++]),{status:200}),
  };
  const ding = new DingtalkBridgeManager(deps);
  const wx = new WechatBridgeManager(deps);
  const qq = new QqBridgeManager(deps);
  t.after(() => {ding.close();wx.close();qq.close();});
  const hook = (ding as unknown as {
    postSessionWebhook:(rt:object,url:string,text:string)=>Promise<BridgeReceipt>;
  }).postSessionWebhook.bind(ding);
  const sendHook = () => hook({},"http://127.0.0.1/placeholder","回复");
  const sendWechat = () => (wx as unknown as {
    sendTextChunks:(rt:object,id:string,text:string,context:string)=>Promise<BridgeReceipt>;
  }).sendTextChunks({baseUrl:"http://127.0.0.1",secret:{botToken:"test"}},"peer","正文","context");
  const sendQQ = () => (qq as unknown as {
    sendChunks:(rt:object,scope:string,target:string,text:string)=>Promise<BridgeReceipt>;
  }).sendChunks({api:{sendText:async()=>({ok:true})}},"c2c","test","正文");
  assert.equal((await awaitBridgeReceipt("dingtalk",1000,sendHook)).ok,false);
  assert.equal((await awaitBridgeReceipt("dingtalk",1000,sendHook)).unverified,true);
  assert.equal((await awaitBridgeReceipt("wechat",1000,sendWechat)).unverified,true);
  assert.equal((await awaitBridgeReceipt("qq",1000,sendQQ)).unverified,true);
  assert.equal((await awaitBridgeReceipt("wechat",1000,sendWechat)).ok,true);
  assert.equal(calls,4);
});

test("an expired or absent DingTalk peer webhook cannot silently redirect to the owner", async t => {
  let outbound = 0;
  const bridge = new DingtalkBridgeManager({
    getSecret:()=>null,saveSecret:()=>{},askAssistant:async()=>"",
    fetchImpl:async()=>{outbound++;return new Response(JSON.stringify({accessToken:"fixture",processQueryKey:"test"}));},
  });
  t.after(()=>bridge.close());
  const {runtimes} = bridge as unknown as {runtimes:Map<string,unknown>};
  runtimes.set("conn",{ownerConversationId:"owner-room",secret:{ownerStaffId:"owner"},sessionWebhooks:new Map()});
  try {
    const result = await bridge.sendOutbound({text:"不能跨发",threadId:"someone-else",chatType:"dm",connectorId:"conn"});
    assert.equal(result.ok,false);
    assert.equal(outbound,0);
  } finally {runtimes.delete("conn");}
});

test("a passive handle can be borrowed only once; socket writes without an acknowledgement and partial replies remain unverified", async () => {
  const sent: string[] = [];
  await serveBridgeTurn("qq",undefined,{},async deliver => {
    await Promise.all([deliver("第一份"),deliver("第二份")]);
    return "末尾文本";
  },async text => { sent.push(text); return {ok:true, externalMessageId:"verified"}; });
  assert.deepEqual(sent,["第一份"]);
  for (const [channel,receipt] of [["wecom",{ok:true}],["feishu",{ok:false,sentChunks:1,totalChunks:2}],
    ["qq",{ok:true,sentChunks:1,totalChunks:2}]] as const) {
    assert.equal((await awaitBridgeReceipt(channel,1000,async()=>receipt)).unverified,true);
  }
});

test("a timed-out phone send is not awaited again by the bridge or reported as successful later", async () => {
  const events: string[] = [];
  let release!: () => void;
  const wire = new Promise<BridgeReceipt>(resolve => {
    release = () => resolve({ok:true,externalMessageId:"late"});
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const turn = serveBridgeTurn("qq",(_l,event) => events.push(event),{},async deliver => {
    const receipt = await awaitBridgeReceipt("qq",5,active => deliver("消息",active));
    assert.equal(receipt.unverified,true);
    return "";
  },async () => wire);
  try {
    const outcome = await Promise.race([turn.then(() => "settled"),
      new Promise(resolve => {timer=setTimeout(() => resolve("stuck"),120);})]);
    assert.equal(outcome,"settled");
  } finally {
    clearTimeout(timer);
    release();
    await turn;
  }
  assert.deepEqual(events,["qq turn unverified"]);
});
