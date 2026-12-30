import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { UNBOUND_BOT_REPO, type ServerFrame } from "@herdr-pocket/protocol";
import type { FeishuApiClient, FeishuBridgeManager } from "../src/assistant/feishuBridge.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { Relay } from "../src/server.ts";

function answer(input: string | object): LlmResult {
  const text = typeof input === "string" ? input : JSON.stringify(input);
  return {content:[{type:"text", text}], model:"offline", stopReason:"end_turn"};
}

const secret = "群里独有的原始提问";
const roomId = "oc_external_room";
const helperNotes = ["内部核查需要批次", "内部记录仅确认第七批完成校对"];

function fixture(t: TestContext, notes = helperNotes) {
  const dir = mkdtempSync(join(tmpdir(), "phone-feishu-"));
  const specialistCalls: LlmRequest[] = [];
  const stages: LlmRequest[] = [];
  const frames: ServerFrame[] = [];
  const sent: Array<{messageId:string; text:string; replyInThread?:boolean}> = [];
  const control = {
    onStage: (_req: LlmRequest, _index: number): object => ({outcome:"silent"}),
    onSpecialist: () => {},
    receipt: true,
  };
  const relay = new Relay({
    dbPath: join(dir, "relay.db"), log: () => {},
    llm: async req => {
      specialistCalls.push(req);
      control.onSpecialist();
      return answer(notes[specialistCalls.length - 1] ?? "私聊核对完毕");
    },
    feishuArbiterLlm: async () => answer({action:"reply", speakerCandidateId:"cand_1", confidence:1}),
    feishuExecutorLlm: async req => {
      stages.push(req);
      return answer(control.onStage(req, stages.length));
    },
    feishuArbiterCoalesceMs: 0,
  });
  t.after(async () => { await relay.close(); rmSync(dir, {recursive:true, force:true}); });
  const wire = relay as unknown as {toViewers: (frame: ServerFrame) => void; feishuBridge: FeishuBridgeManager};
  const broadcast = wire.toViewers.bind(relay);
  wire.toViewers = f => { frames.push(f); broadcast(f); };
  const api = {
    replyTextMessage: async (messageId:string, text:string, opts:{replyInThread?:boolean}) => {
      sent.push({messageId, text, replyInThread:opts.replyInThread});
      return {messageId:control.receipt ? "remote-" + messageId : ""};
    },
  } as unknown as FeishuApiClient;
  wire.feishuBridge.getApiClient = () => api;
  relay.assistant.projectBots.createBot({
    projectId:"review", name:"核对助理", roleKind:"specialist", specialty:"核对验收", repoPath:UNBOUND_BOT_REPO,
    memorySummary:"私人项目备忘",
  });
  const c = relay.assistant.projectBots.collaboration;
  const contactId = c.store.generation("review")!;
  const coordinator = relay.feishuScenario;
  function bind(name: string) {
    const binding = coordinator.store.createBinding({
      appId:"app_" + name, authDomain:"local", targetKind:"main", connectorId:"conn_" + name, region:"feishu",
      feishuName:"同名账号", botOpenId:"ou_bot_" + name, defaultScenario:"work_group_oncall", pureLlmReplyEnabled:true,
    });
    function policy(allowInternalConsult: boolean) {
      coordinator.store.upsertRoomPolicy({
        bindingId:binding.bindingId, roomId, roomName:"主线项目群", scenario:"work_group_oncall", pureLlmEnabled:true,
        allowBotToBotInThread:false, allowInternalConsult, cooldownMs:0,
      });
    }
    policy(true);
    async function send(messageId: string, threadId="omt_alpha", text=secret) {
      const payload = {
        sender:{ sender_type:"user", sender_id:{open_id:"ou_external_sender"} },
        message:{
          message_type:"text", chat_id:roomId, chat_type:"group", message_id:messageId,
          thread_id:threadId, root_id:"om_root_" + threadId,
          mentions:[{id:{open_id:binding.botOpenId}, key:"@_user_1", name:"同名账号"}],
          content:JSON.stringify({text:"@_user_1 "+text}),
        },
      };
      assert.ok(coordinator.handleBridgeInbound({
        connectorId:binding.connectorId, region:"feishu", appId:binding.appId, botName:"同名账号",
        botOpenId:binding.botOpenId!, ownerOpenId:"ou_owner", eventType:"im.message.receive_v1",
        payload, api, markInbound:()=>{}, markOutbound:()=>{},
      }));
      await new Promise<void>(done => setImmediate(done));
      await coordinator.waitIdle();
    }
    return {binding, policy, send};
  }
  function consult(text:string) {
    return {outcome:"consult", tool:"phone_team_send", input:{contactId,text}};
  }
  return {relay, bind, control, specialistCalls, stages, sent, frames, contactId, team:c.store.phoneTeam, consult};
}

test("a configured work group can consult an unbound specialist twice and publish one reviewed reply only to the original account/topic", async t => {
  const {relay, bind, sent, frames, control, stages, specialistCalls, team, contactId, consult} = fixture(t);
  const {send, binding} = bind("first");
  control.onStage = (_req, n) => n === 1 ? consult("请核对当前进度") : n === 2 ? consult("请核对第七批")
    : {outcome:"draft",text:"第七批的校对已完成，请以验收单为准。"};
  await send("om_source");
  await send("om_source");
  assert.equal(stages.length, 3);
  assert.match(JSON.stringify(stages[0]), new RegExp(contactId));
  assert.match(JSON.stringify(stages[1]), new RegExp(helperNotes[0]!));
  assert.match(JSON.stringify(stages[2]), new RegExp(helperNotes[1]!));
  assert.ok(stages.every(r => r.tools.length === 0 && r.toolChoice === "none" && r.forceNewSession));
  assert.equal(specialistCalls.length, 2);
  assert.match(JSON.stringify(specialistCalls[1]), new RegExp(helperNotes[0]!));
  assert.doesNotMatch(JSON.stringify(specialistCalls), /群里独有|ou_external_sender|om_source|oc_external_room|omt_alpha|私人项目备忘/);
  assert.deepEqual(sent, [{messageId:"om_source", text:"第七批的校对已完成，请以验收单为准。",replyInThread:true}]);
  const state = relay.socialPhone.getState();
  assert.equal(state.threads.length, 1);
  assert.equal(state.threads[0]?.bindingId, binding.bindingId);
  assert.equal(state.threads[0]?.title,"主线项目群");
  assert.equal(state.threads[0]?.externalThreadId, "omt_alpha");
  assert.doesNotMatch(JSON.stringify(state), /内部核查|内部记录|请核对/);
  assert.equal(team.overview({id:"main"}).rooms.length, 1);
  const page = team.page({id:"main"}, team.overview({id:"main"}).rooms[0]!.roomId);
  assert.equal(page.messages.length, 4);
  assert.doesNotMatch(JSON.stringify(page), /群里独有|ou_external_sender|om_source|oc_external_room|omt_alpha|请以验收单/);
  assert.ok(page.messages.every(m => m.matterId === page.messages[0]?.matterId));
  assert.deepEqual(relay.assistant.state().items, []);
  assert.ok(!frames.some(f => /^assistant_(item|busy|delta|reset)$/.test(f.type)));
  assert.equal(frames.filter(f => f.type==="social_phone_event" && f.event.phase==="sent").length, 1);
});

test("private answers are not forwardable, even as a draft, and consultation is disabled live by room policy or takeover", async t => {
  const {relay, bind, sent, stages, control, specialistCalls, contactId, consult} = fixture(t);
  const {send, policy} = bind("first");
  control.onStage = (_req, n) => n === 1 ? consult("核对日期") : {outcome:"draft", text:"转告："+helperNotes[0]};
  await send("om_copy");
  assert.equal(specialistCalls.length, 1);
  assert.deepEqual(sent, []);
  policy(false);
  control.onStage = () => consult("另一个问题");
  await send("om_denied");
  assert.doesNotMatch(JSON.stringify(stages.at(-1)), new RegExp(contactId));
  assert.equal(specialistCalls.length, 1);
  policy(true);
  control.onSpecialist = () => { relay.socialPhone.setTakeover(relay.socialPhone.getState().threads[0]!.id, true); };
  await send("om_takeover");
  assert.equal(specialistCalls.length, 2);
  assert.deepEqual(sent, []);
});

test("topic and account boundaries apply to both restored private evidence and external history; missing reply id is not sent", async t => {
  const {relay, bind, stages, sent, control, contactId, consult, frames} = fixture(t);
  const first = bind("first");
  control.onStage = (_req,n) => n === 1 ? consult("核对版本") : {outcome:"silent"};
  await first.send("om_original");
  const second = bind("second");
  for (const [account, topic, tag] of [[first,"omt_alpha","same"],[first,"omt_beta","topic"],[second,"omt_alpha","account"]] as const) {
    const start = stages.length;
    control.onStage = (_req,n) => n === start+1 ? {outcome:"consult", tool:"phone_team_read", input:{contactId}}
      : {outcome:"silent"};
    await account.send("om_" + tag, topic, "本次仅核验已知信息");
    assert.equal(stages.length, start + 2);
    const dump = JSON.stringify(stages.at(-1));
    if (tag === "same") assert.match(dump, new RegExp(helperNotes[0]!));
    else assert.doesNotMatch(dump, /群里独有|内部核查|核对版本/);
  }
  control.receipt = false;
  control.onStage = () => ({outcome:"draft",text:"不确定投递的内容"});
  await first.send("om_missing");
  assert.equal(sent.length, 1);
  assert.equal(relay.socialPhone.getState().threads.length, 3);
  assert.ok(frames.some(f => f.type==="social_phone_event" && f.event.phase==="unverified"));
  assert.ok(!frames.some(f => f.type==="social_phone_event" && f.event.phase==="sent"));
});

test("approval is attached to the exact original topic; takeover or an arbitrary anchor cannot redirect it to the parent or a sibling", async t => {
  const {relay,bind,control} = fixture(t);
  const {send,binding} = bind("only");
  control.onStage = () => ({outcome:"needs_approval",text:"审批后才能发送",approvalReason:"需核实"});
  await send("om_needs_ok");
  const phone = relay.socialPhone;
  const state = phone.getState();
  const thread = state.threads.find(t => t.externalThreadId === "omt_alpha")!;
  const approval = state.approvals[0]!;
  assert.equal(approval.threadId,thread.id);
  assert.equal(thread.pendingApproval?.approvalId,approval.approvalId);
  const parent = phone.store.recordMessage({
    assistantId:"main",bindingId:binding.bindingId,connectorId:binding.connectorId,channel:"feishu", roomId,
    senderKind:"external", senderName:"联系人", chatType:"group",text:"父群", externalMessageId:"om_parent",
  }).thread;
  const calls: Record<string,unknown>[] = [];
  const wire = relay as unknown as {feishuBridge:{sendOutbound:(params:Record<string,unknown>)=>Promise<unknown>}};
  wire.feishuBridge.sendOutbound = async params => {
    calls.push(params);
    return {ok:true,externalMessageId:"approval-receipt"};
  };
  await assert.rejects(phone.replyToThread({threadId:parent.id,text:"错误目标",replyToMessageId:"om_needs_ok"}));
  await assert.rejects(phone.replyToThread({threadId:thread.id,text:"错误目标",replyToMessageId:"om_parent"}));
  assert.equal(calls.length,0);
  const result = await phone.resolveApproval({approvalId:approval.approvalId,action:"approve"});
  assert.equal(result.deliveryState,"sent");
  assert.deepEqual(calls.map(p => [p.connectorId,p.replyToMessageId,p.replyInThread]),[[binding.connectorId,"om_needs_ok",true]]);
  assert.equal(result.thread.id,thread.id);
  assert.equal(phone.store.getThread(parent.id)?.messages.length,1);
  assert.equal(relay.assistant.state().items.length,0);
});

test("a clipped, quoted line of a private diagnostic is not a public reply", async t => {
  const detail = '内部明细 "check-17" 未复核';
  const {bind, sent, control, consult, specialistCalls} = fixture(t,["仅作内部核对\n"+detail+"\n联系同事确认"]);
  const {send} = bind("first");
  control.onStage = (_req,n) => n === 1 ? consult("核对第七批") : {outcome:"draft",text:"核查情况："+detail};
  await send("om_clipped");
  assert.equal(specialistCalls.length,1);
  assert.deepEqual(sent,[]);
});
