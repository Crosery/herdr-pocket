import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AssistantItem, ServerFrame, SocialPhoneChannel } from "@herdr-pocket/protocol";
import { HANDOFF_CHECKPOINT_SETTING_KEY } from "../src/assistant/contextHandoff.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

function answer(text: string): LlmResult {
  return {content: [{type: "text", text}], model: "offline", stopReason: "end_turn"};
}
function tool(name: string, input: Record<string, unknown>): LlmResult {
  return { content: [{type:"tool_use", name, id:name, input}], model:"offline", stopReason:"tool_use" };
}
function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}
function harness(t: TestContext, llm: Llm, before?: (store: Store) => void) {
  const dir = mkdtempSync(join(tmpdir(), "phone-routing-"));
  const dbPath = join(dir, "relay.db");
  if (before) {
    const store = new Store(dbPath);
    try { before(store); } finally { store.close(); }
  }
  const requests: LlmRequest[] = [];
  const relay = new Relay({
    dbPath, log: () => {}, assistantTiming: { coalesceWindowMs: 0 },
    llm: async req => { requests.push(req); return llm(req); },
    sideLlm: async () => answer(JSON.stringify({action:"wake_main", urgency:"normal", reason:"needs_reply"})),
  });
  t.after(async () => { await relay.close(); rmSync(dir, { recursive:true, force:true }); });
  const frames: ServerFrame[] = [];
  const wire = relay as unknown as {toViewers: (frame:ServerFrame) => void};
  const broadcast = wire.toViewers.bind(relay);
  wire.toViewers = frame => {frames.push(frame); broadcast(frame);};
  const say = async (text:string) => {
    relay.assistant.say(text);
    await (relay.assistant as unknown as {chain: Promise<unknown>}).chain;
  };
  return {relay, requests, frames, say};
}

function inbound(channel: SocialPhoneChannel, text: string, messageId: string, account: string = channel) {
  const roomId = "paired-contact";
  const origin = {
    channel, chatType:"dm" as const, connectorId:account, threadId:roomId,
    senderId: roomId, externalMessageId:messageId, direction:"inbound" as const,
  };
  return {
    channel, text, roomId, connectorId:account, externalMessageId:messageId,
    senderId:roomId, origin, senderRole:"owner" as const, isMentioned:true,
    deliverReply: async (_text:string) => ({ok:true, externalMessageId:"receipt-"+messageId}),
  };
}
function chatFrames(frames: ServerFrame[]) {
  return frames.filter(frame => ["assistant_item", "assistant_delta", "assistant_busy", "assistant_reset"].includes(frame.type));
}

test("production owner IM turns persist and stream only in the phone; model histories isolated both ways", async t => {
  const {relay, frames, requests, say} = harness(t, async req => {
    req.onReasoning?.("私下思考");
    req.onText?.("内容增量");
    return answer("该渠道单独回答");
  });
  await say("仅主对话可见的计划");
  const before = relay.assistant.state().items;
  const chatRequests = requests.length;
  frames.length = 0;
  const phone = relay.socialPhone;
  await phone.handleBridgeInbound(inbound("wechat", "微信的独立问题", "same-id"));
  await phone.handleBridgeInbound(inbound("qq", "QQ 的独立问题", "same-id"));
  await phone.handleBridgeInbound(inbound("wechat", "微信的后续问题", "follow-up"));
  assert.deepEqual(relay.assistant.state().items, before);
  assert.deepEqual(relay.store.listAssistantItems<AssistantItem>(before.length), before);
  assert.deepEqual(chatFrames(frames), []);
  assert.equal(phone.getState().threads.length, 2);
  assert.deepEqual(frames.filter(f => f.type === "social_phone_event" && f.event.phase === "sent").length, 3);
  const [first, other, followUp] = requests.slice(chatRequests);
  assert.ok(first && other && followUp);
  assert.doesNotMatch(JSON.stringify(first), /仅主对话/);
  assert.doesNotMatch(JSON.stringify(other), /仅主对话|微信的独立/);
  assert.match(JSON.stringify(followUp.messages), /微信的独立问题/);
  assert.doesNotMatch(JSON.stringify(followUp), /QQ 的独立|仅主对话/);
  assert.notEqual(first.promptCacheKey, other.promptCacheKey);
  assert.notEqual(first.promptCacheKey, requests[0]!.promptCacheKey);
  await say("继续计划");
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /微信的独立|QQ 的独立|微信的后续/);
  assert.doesNotMatch(relay.assistant.recentForVoice(), /微信的独立|QQ 的独立|微信的后续/);
});

test("no restored IM, nested phone notice, interrupted draft or legacy mixed handoff enters app, voice, or model", async t => {
  const now = Date.now();
  const legacy = "历史外部消息";
  const {relay, requests, say} = harness(t, async () => answer("收到"), store => {
    const origin = {channel:"qq", chatType:"dm"};
    const items = [
      {role:"user", text:"保留的应用消息"},
      {role:"user", text:legacy, origin},
      {role:"assistant", text:legacy, origin, thinking:"内部思考", streaming:true},
      {role:"notice", text:legacy, notice:{origin}},
    ];
    for (const [index, it] of items.entries()) {
      const id = "item-"+index;
      store.putAssistantItem(id, now+index, {id,ts:now+index,...it});
    }
    store.putSetting(HANDOFF_CHECKPOINT_SETTING_KEY, {
      anchorTs:now, summary:"此前的"+legacy, usagePct:100, updatedAt:now,
    });
  });
  assert.deepEqual(relay.assistant.state().items.map(it => it.text), ["保留的应用消息"]);
  assert.doesNotMatch(relay.assistant.recentForVoice(), /历史外部消息/);
  await say("主对话的新问题");
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /历史外部消息/);
});

test("main clear, stop, and typed steering cannot abort or queue a phone turn; phone cannot stop app", async t => {
  const started = gate<AbortSignal | undefined>(), release = gate();
  const {relay, say} = harness(t, async req => {
    if (JSON.stringify(req.messages.at(-1)).includes("微信仍在处理")) {
      started.resolve(req.signal);
      await release.promise;
      return answer("留在微信");
    }
    return answer("主对话完成");
  });
  const pending = relay.socialPhone.handleBridgeInbound(inbound("wechat", "微信仍在处理", "working"));
  const signal = await started.promise;
  try {
    assert.equal(relay.assistant.state().busy, false);
    relay.assistant.stopActiveTurn();
    relay.assistant.clear();
    assert.equal(signal?.aborted, false);
    await say("主对话独立处理");
    assert.equal(relay.assistant.state().items.at(-1)?.text, "主对话完成");
    assert.equal(signal?.aborted, false);
  } finally { release.resolve(); await pending; }
  assert.equal(await pending, "留在微信");
  assert.deepEqual(relay.assistant.state().items.map(it => it.text), ["主对话独立处理","主对话完成"]);
});

test("phone accepts one target-bound tool and never echoes the model's trailing text or forged targets", async t => {
  const sent: string[] = [];
  const {relay, requests} = harness(t, async req => {
    const last = JSON.stringify(req.messages.at(-1));
    if (!last.includes("本次请求")) return answer("不应另外投递");
    const call = last.includes("越权") ? tool("reply_qq", {text:"不可发"})
      : last.includes("改向") ? tool("reply_wechat", {text:"不可发",threadId:"other"})
      : last.includes("伪装") ? tool("reply_chatui", {text:"不可发"})
      : tool("reply_wechat", {text:"原微信单次回复"});
    call.content.push({type:"text", text:"不能重复回给用户"});
    return call;
  });
  for (const intent of ["正常","越权","改向","伪装"]) {
    await relay.socialPhone.handleBridgeInbound({
      ...inbound("wechat", "本次请求"+intent, intent),
      deliverReply: async text => {sent.push(text); return {ok:true};},
    });
  }
  assert.deepEqual(sent, ["原微信单次回复"]);
  for (const req of requests) {
    const names = req.tools.map(tool => tool.name);
    assert.ok(names.includes("reply_wechat"));
    assert.equal(names.some(name => ["reply_chatui","reply_qq","notify_owner","read_logs","list_agents","read_file","computer_act"].includes(name)), false);
  }
  assert.deepEqual(relay.assistant.state().items, []);
});

test("reply_chatui is a real one-shot result only in the authenticated app; tea remains separate", async t => {
  const {relay, requests, say} = harness(t, async req => {
    if (JSON.stringify(req.messages).includes("伙伴问题")) return answer("仅伙伴答复");
    if (req.messages.some(m => Array.isArray(m.content))) return answer("多余回复");
    return tool("reply_chatui", {text:"主对话专属答复"});
  });
  await say("请简短答复");
  assert.ok(requests[0]?.tools.some(t => t.name === "reply_chatui"));
  assert.deepEqual(relay.assistant.state().items.map(i => i.text), ["请简短答复","主对话专属答复"]);
  const result = await relay.assistant.handleInboundTeaPeerMessage({
    peerName:"同事", peerIdentityId:"peer", roomId:"partner", consultId:"consult", text:"伙伴问题",
  });
  assert.equal(result.reply, "仅伙伴答复");
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /请简短答复|主对话专属答复/);
  assert.equal(requests.at(-1)?.tools.some(t => t.name === "reply_chatui"), false);
  assert.deepEqual(relay.assistant.state().items.map(i => i.text), ["请简短答复","主对话专属答复"]);
});

test("project IDs cannot acquire the main assistant's phone identity", async t => {
  const {relay} = harness(t, async () => answer("不调用"));
  assert.throws(
    () => relay.assistant.projectBots.store.createBot({projectId:"Main", name:"旧专项", repoPath:"/workspace/demo"}),
    /系统保留/,
  );
});

test("relay QQ passive handle is the sole sender; sent follows real acknowledgement, rejection stays unreplied", async t => {
  const started = gate(), release = gate();
  const {relay,frames} = harness(t, async () => answer("群里只回一次"));
  const bridge = (relay as unknown as { qqBridge: {
    handleQqEvent: (rt:unknown, event:string, raw:unknown) => Promise<void>;
    chatQueues: Map<string,Promise<void>>;
  }}).qqBridge;
  const sent: Array<{msgId:string; targetId:string; text:string; msgSeq:number}> = [];
  const contact = "allowed-contact";
  const rt = {
    connectorId: "qq-primary", label: "QQ", secret: {kind:"qq", ownerOpenId:contact},
    passiveReplies: new Map(),
    api: {sendText: async (payload: typeof sent[number]) => {
      sent.push(payload);
      if (payload.msgId === "rejected") return {ok:false,error:"adapter_rejected"};
      started.resolve();
      await release.promise;
      return {ok:true, id:"platform-receipt"};
    }},
  };
  const receive = async (id:string) => {
    await bridge.handleQqEvent(rt, "C2C_MESSAGE_CREATE", {author:{user_openid:contact}, id, content:"收到了吗"});
    await Promise.all([...bridge.chatQueues.values()]);
  };
  const pending = receive("accepted");
  await started.promise;
  try {
    assert.equal(relay.socialPhone.getState().threads[0]?.status, "unreplied");
    assert.equal(frames.some(f => f.type === "social_phone_event" && f.event.phase === "sent"), false);
  } finally { release.resolve(); await pending; }
  assert.equal(relay.socialPhone.getState().threads[0]?.messages.at(-1)?.externalMessageId, "platform-receipt");
  await receive("accepted");
  await receive("rejected");
  assert.deepEqual(sent.map(s => [s.msgId,s.targetId,s.text,s.msgSeq]), [
    ["accepted",contact,"群里只回一次",1], ["rejected",contact,"群里只回一次",1],
  ]);
  const thread = relay.socialPhone.getState().threads[0]!;
  assert.equal(thread.status, "unreplied");
  assert.equal(thread.messages.filter(m => m.senderKind === "assistant").length, 1);
  assert.equal(frames.filter(f => f.type === "social_phone_event" && f.event.phase === "failed").length, 1);
  assert.deepEqual(chatFrames(frames), []);
});

test("uncertain delivery and failed model do not claim success or retry a possibly delivered answer", async t => {
  const {relay,frames} = harness(t, async req => {
    if (JSON.stringify(req.messages.at(-1)).includes("模型故障")) throw Error("internal failure");
    return answer("原话题答复");
  });
  let attempts = 0;
  const source = {
    ...inbound("feishu", "进度怎么样", "missing-receipt"),
    deliverReply: async () => {attempts++; return {ok:true};},
  };
  assert.equal(await relay.socialPhone.handleBridgeInbound(source), "");
  assert.equal(await relay.socialPhone.handleBridgeInbound(source), "");
  assert.equal(attempts, 1);
  const broken = {
    ...inbound("wechat", "需要回复", "lost-ack"),
    deliverReply: async () => {attempts++; throw Error("lost acknowledgement");},
  };
  assert.equal(await relay.socialPhone.handleBridgeInbound(broken), "");
  assert.equal(await relay.socialPhone.handleBridgeInbound(broken), "");
  assert.equal(attempts, 2);
  assert.equal(frames.filter(f => f.type === "social_phone_event" && f.event.phase === "unverified").length, 2);
  await assert.rejects(relay.socialPhone.handleBridgeInbound(inbound("wechat","模型故障","broken-model")));
  assert.equal(frames.some(f => f.type === "social_phone_event" && f.event.phase === "sent"), false);
  assert.deepEqual(chatFrames(frames), []);
});

test("legacy project named main cannot appear on the main phone or replay a revoked project connector through main", async t => {
  const {relay} = harness(t, async () => answer("不应执行"));
  const store = relay.feishuScenario.store;
  const base = {authDomain:"local", targetKind:"project" as const, appId:"legacy-app", connectorId:"legacy-account", region:"feishu" as const};
  assert.throws(() => store.createBinding({...base, botId:"MAIN"}), /主助理/);
  const binding = store.createBinding({...base, botId:"former-project"});
  relay.store.database().prepare("UPDATE feishu_bot_bindings SET bot_id='main' WHERE binding_id=?").run(binding.bindingId);
  const thread = relay.socialPhone.store.recordMessage({
    assistantId:"main", roomId:"collision", channel:"feishu", chatType:"dm", senderKind:"external",
    senderName:"旧项目", text:"项目私信", bindingId:binding.bindingId, connectorId:binding.connectorId,
  }).thread;
  relay.feishuScenario.reconcileStaleProjectBindings();
  assert.equal(store.getBinding(binding.bindingId)?.status,"revoked");
  assert.doesNotMatch(JSON.stringify(relay.socialPhone.getState({assistantId:"main"})), /项目私信|legacy-account/);
  assert.throws(() => relay.socialPhone.setTakeover(thread.id, true));
  assert.throws(() => relay.socialPhone.promoteThreadToMainChat({threadId:thread.id,confirmed:true,excerpt:"误入主助理"}));
  assert.equal(await relay.socialPhone.handleBridgeInbound(inbound("feishu","不可重新认主","legacy","legacy-account")), "");
  assert.deepEqual(relay.assistant.state().items, []);
});

test("phone ingress rejects mismatched bridge identity and cannot smuggle an app-origin turn or collide escaped topics", async t => {
  const {relay, requests} = harness(t, async () => answer("本机答复"));
  const source = inbound("qq", "伪造", "forged");
  for (const forged of [{channel:"app" as const}, {connectorId:"wechat"}, {threadId:"wrong"}, {senderId:"wrong"}]) {
    assert.equal(await relay.socialPhone.handleBridgeInbound({...source,origin:{...source.origin,...forged}}), "");
  }
  assert.deepEqual(relay.assistant.state().items, []);
  assert.equal(requests.length, 0);
  for (const [roomId,externalThreadId, text] of [["room#one","two","第一分区"],["room","one#two","第二分区"]] as const) {
    const payload = inbound("feishu",text,"id"+text);
    await relay.socialPhone.handleBridgeInbound({...payload, roomId, externalThreadId, chatType:"thread",
      origin:{...payload.origin,threadId:externalThreadId,chatType:"thread"}});
  }
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0]?.promptCacheKey, requests[1]?.promptCacheKey);
  assert.doesNotMatch(JSON.stringify(requests[1]), /第一分区/);
});

type FakeWire = {
  getSocialChannelSnapshots: () => unknown[];
  syncSocialOutboundAdapters: () => void;
  feishuBridge: { sendOutbound: (params:Record<string,unknown>) => Promise<unknown> };
  wechatBridge: { sendOutbound: (params:Record<string,unknown>) => Promise<unknown> };
};
function appPhoneFixture(t:TestContext, llm:Llm) {
  const f = harness(t, llm);
  const {relay} = f;
  const wire = relay as unknown as FakeWire;
  const accounts: Record<string,unknown>[] = [];
  const sent: Record<string,unknown>[] = [];
  wire.getSocialChannelSnapshots = () => accounts;
  const setup = (name:string, roomId:string, externalThreadId?:string, title="研发项目") => {
    const channel = externalThreadId ? "feishu" : "wechat";
    const connectorId = "account-" + name;
    accounts.push({kind:channel,id:connectorId,role:"im",label:"同名",enabled:true,ownerPaired:true,liveState:"connected"});
    const bindingId = channel === "feishu" ? relay.feishuScenario.store.createBinding({
      authDomain:"test",targetKind:"main",appId:"app"+name,connectorId,region:"feishu",
    }).bindingId : connectorId;
    const thread = relay.socialPhone.store.recordMessage({
      assistantId:"main", bindingId, channel, connectorId, roomId, externalThreadId,
      chatType:externalThreadId ? "thread":"dm", title, senderKind:"external", senderName:"联系人", senderId:"ou_"+name,
      text:"仅限手机的原始消息"+name,externalMessageId:"om_"+name,
    }).thread;
    wire.syncSocialOutboundAdapters();
    return thread;
  };
  const control = {accepted:true};
  wire.feishuBridge.sendOutbound = wire.wechatBridge.sendOutbound = async params => {
    sent.push(params);
    return control.accepted ? {ok:true,externalMessageId:"verified"} : {ok:false,error:"unavailable"};
  };
  return {...f, setup,sent,accounts,control};
}

test("ChatUI selects one server-owned phone thread and account, verifies its topic anchor, returns only the real delivery result", async t => {
  let phoneThreadId = "";
  const {setup,sent,say,relay,frames,requests} = appPhoneFixture(t, async req => {
    const text = JSON.stringify(req.messages.at(-1));
    if (text.includes("tool_result")) return answer("伪造投递结果");
    const out = tool("reply_feishu_group",{phoneThreadId,connectorId:"account-b",confirmed:true,text:"私有外发正文"});
    out.content.push({type:"text",text:"重复的消息"});
    return out;
  });
  const first = setup("a","oc_same","omt_first");
  const second = setup("b","oc_same","omt_second");
  phoneThreadId = second.id;
  await say("确认用飞书账号 account-b 回复研发项目群话题 omt_second：请说明进展");
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0]!.connectorId,sent[0]!.threadId,sent[0]!.replyToMessageId,sent[0]!.replyInThread],
    ["account-b","oc_same","om_b",true]);
  assert.equal(relay.socialPhone.store.getThread(first.id)?.messages.length, 1);
  assert.equal(relay.socialPhone.store.getThread(second.id)?.messages.at(-1)?.text,"私有外发正文");
  assert.equal(relay.socialPhone.store.getThread(second.id)?.messages.at(-1)?.deliveryState,"sent");
  assert.equal(requests.length,1);
  assert.match(relay.assistant.state().items.at(-1)?.text ?? "", /已.*飞书/);
  assert.doesNotMatch(JSON.stringify([relay.assistant.state().items,chatFrames(frames)]), /私有外发正文|仅限手机|重复的消息|伪造投递/);
});

test("ChatUI cannot forge owner intent, confirmation, a different account, a stale anchor or a second send", async t => {
  let input:Record<string,unknown> = {};
  const {setup,sent,say,relay,control} = appPhoneFixture(t, async () => tool("reply_feishu_group",input));
  setup("a","oc_same","omt_first");
  const second = setup("b","oc_same","omt_second");
  const request = "确认用飞书账号 account-b 回复研发项目群话题 omt_second：汇报进度";
  const base = {phoneThreadId:second.id,connectorId:"account-b",confirmed:true,text:"正文"};
  input = base;
  await say("请不要用飞书回复研发项目群");
  await say("请用飞书回复研发项目群话题 omt_second");
  input = {...base,connectorId:"account-a"};
  await say(request);
  input = {...base,replyTo:"om_a"};
  await say(request);
  input = {chatId:"oc_same",confirmed:true,text:"正文"};
  await say("确认用飞书回复研发项目群：汇报进度");
  assert.deepEqual(sent, []);
  input = base;
  control.accepted = false;
  await say(request);
  assert.equal(sent.length, 1);
  assert.equal(relay.socialPhone.store.getThread(second.id)?.messages.length, 1);
  assert.match(relay.assistant.state().items.at(-1)?.text ?? "", /失败|未发|未能/);
});

test("ChatUI fetches a specific phone original only on request; neither raw records, private traces nor tool text persist", async t => {
  let phoneThreadId = "";
  const {setup,say,requests,relay,frames} = appPhoneFixture(t, async req => {
    if (!req.tools.some(t => t.name === "read_phone_thread")) return answer("普通答复");
    const tail = JSON.stringify(req.messages.at(-1));
    if (tail.includes("仅限手机的原始消息")) {
      req.onReasoning?.("仅限手机的原始消息--思考");
      req.onText?.("仅限手机的原始消息--流式");
      return tool("reply_chatui",{text:"对方在询问进度，原文可在手机查看。"});
    }
    if (tail.includes("tool_result")) return tool("read_phone_thread",{phoneThreadId});
    return tool("list_phone_threads",{channel:"wechat"});
  });
  const a = setup("a","room-a",undefined,"小甲");
  setup("b","room-b",undefined,"小乙");
  phoneThreadId = a.id;
  await say("普通对话不要读微信");
  assert.equal(requests.length, 1);
  await say("帮我查看微信小甲最近发来的原始消息，概括一下");
  assert.equal(requests.length, 4);
  assert.match(JSON.stringify(requests.at(-1)), /仅限手机的原始消息a/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /仅限手机的原始消息b/);
  assert.match(relay.assistant.state().items.at(-1)?.text ?? "", /询问进度/);
  assert.doesNotMatch(JSON.stringify([relay.assistant.state().items,chatFrames(frames)]), /仅限手机的原始消息/);
  await say("普通聊天");
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /仅限手机的原始消息/);
});

test("unsupported external connector labels fail closed rather than becoming ChatUI turns", async t => {
  const {relay,requests} = harness(t,async () => answer("不应被调用"));
  for (const channel of ["Discord","email","webhook"]) {
    assert.equal(await relay.assistant.askFromChannel({channel,text:"未经授权的入口"}), "");
  }
  assert.deepEqual(relay.assistant.state().items, []);
  assert.equal(requests.length, 0);
});

test("urgent phone incident keeps its acknowledgement action without copying its body, metadata, or original incident string", async t => {
  const {relay,frames} = harness(t,async () => answer("不应通过主对话发送"));
  const {outboundGateway} = relay.assistant as unknown as {outboundGateway: import("../src/assistant/outboundGateway.ts").SingleOutboundGateway};
  const key = "外部私信-通信对象";
  const result = await outboundGateway.notifyOwner({
    urgency:"urgent",sourceChannel:"wechat",dedupKey:key,title:"外部私信标题",summary:"通信对象的正文",
    sender:"通信对象",threadId:"wx-secret-room",channels:["phone_push"],
  });
  assert.equal(result.status, "sent");
  const item = relay.assistant.state().items.at(-1);
  assert.equal(item?.role,"notice");
  assert.equal(item?.notice?.kind,"blocked");
  assert.equal(item?.notice?.origin?.channel,"system");
  assert.equal(item?.notice?.actions?.[0]?.kind,"ack");
  assert.doesNotMatch(JSON.stringify([item,chatFrames(frames)]), /通信对象|外部私信|wx-secret-room/);
  const incident = item!.notice!.incidentKey!;
  assert.equal(relay.assistant.acknowledgeIncident(incident).acknowledged,true);
  assert.equal(outboundGateway.isAcknowledged(key),true);
  assert.equal(relay.assistant.state().items.at(-1)?.notice?.acknowledged,true);
});

test("owner direct IM and ChatUI use real internal contacts but cannot reuse one another's matter", async t => {
  let contactId = "";
  let raw = "", direct = true;
  const {relay,frames,say} = harness(t, async req => {
    const names = req.tools.map(t => t.name);
    if (!names.includes("phone_team_send")) return answer("专项内部答复");
    const tail = JSON.stringify(req.messages.at(-1));
    if (tail.includes("tool_result")) {
      raw = tail;
      return tool(direct?"reply_wechat":"reply_chatui",{text:direct?"原私聊结论":"本次事项没有历史答复。"});
    }
    return direct ? tool("phone_team_send",{contactId,text:"核对摘要"}) : tool("phone_team_read",{contactId});
  });
  relay.assistant.projectBots.createBot({projectId:"read-only",name:"项目核对",repoPath:"/workspace/demo"});
  contactId = relay.assistant.projectBots.collaboration.store.generation("read-only")!;
  const result = await relay.socialPhone.handleBridgeInbound(inbound("wechat","本人从微信询问项目进度","dm-consult"));
  assert.equal(result,"原私聊结论");
  assert.match(raw,/专项内部答复/);
  direct = false;
  await say("通过内部通讯录核实");
  assert.match(raw,/messages/);
  assert.doesNotMatch(raw,/专项内部答复|核对摘要/);
  assert.doesNotMatch(JSON.stringify([relay.assistant.state(),chatFrames(frames)]),/专项内部答复|核对摘要|本人从微信询问/);
  assert.equal(relay.assistant.state().items.at(-1)?.text,"本次事项没有历史答复。");
});

test("a missing named contact cannot make 'recent' silently authorize the last active stranger", async t => {
  let phoneThreadId = "";
  const {setup,say,requests} = appPhoneFixture(t,async req =>
    JSON.stringify(req.messages.at(-1)).includes("tool_result") ? answer("已核对") : tool("read_phone_thread",{phoneThreadId}));
  phoneThreadId = setup("a","room-a",undefined,"小甲").id;
  await say("帮我查看微信小乙最近发来的消息");
  assert.doesNotMatch(JSON.stringify(requests),/仅限手机的原始消息/);
});
