import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { createAnsweredPromptFence, hasPromptEvidence, promptStatus } from "../src/lib/agentPromptEvidence.ts";
import { currentPromptDeck, inspectAgentPrompt, sendVerifiedMenuAction } from "../src/lib/agentPromptGuard.ts";
import { buildChoiceSelectKeys, findOpenQuestionToolCallWithId } from "../src/lib/askQuestion.ts";

const agent: Agent = {
  key:"host/hc:review", deviceId:"host", localId:"review", source:"hc", harness:"example", isShell:false,
  status:"blocked", statusKind:"permission", updatedAt:1, sessionKey:"review", programPid:1, statusSince:1, turn:1,
  interaction:{kind:"permission", source:"terminal", prompt:"允许写入文档？", choices:[
    {key:"1",label:"允许",selected:true}, {key:"2",label:"拒绝",selected:false},
  ]},
};
const screen = ["允许写入文档？","› 1. 允许","  2. 拒绝"];
const moved = ["允许写入文档？","  1. 允许","› 2. 拒绝"];
const ask: ConvEvent = {
  id:"call", kind:"tool_call", name:"request_user_input_async", call_id:"current", session:"review", ts:1,
  input:{questions:[{question:"选择要同步的记录", options:[{label:"全部"},{label:"仅当前"}]}]},
};
const answer: ConvEvent = {id:"reply", kind:"user_message", text:"仅当前", ts:2, session:"review"};
const turn: ConvEvent = {id:"next", kind:"turn_start", ts:3, session:"review"};
const result: ConvEvent = {id:"result",kind:"tool_result",name:ask.name,call_id:ask.call_id,
  output:"已答复",is_error:false,ts:2,session:"review"};

test("ambiguous snapshots cannot authorize a menu; a real error remains visible", () => {
  for (const change of [
    { interaction:undefined }, {interaction:{...agent.interaction!,choices:[],prompt:" "}},
    { interaction:{...agent.interaction!,choices:[null]} }, { isShell:true }, {exitedToShell:true},
    {dormant:true}, {subscreen:"pager"}, {status:"done"}, {status:"idle"}, {errored:true},
  ]) {
    const next = {...agent,...change, statusNote:"等待确认"} as Agent;
    assert.equal(hasPromptEvidence(next),false);
    assert.equal(inspectAgentPrompt(next,[]).prompt,null);
    if (!next.errored) assert.notEqual(promptStatus(next),"blocked");
  }
  assert.equal(promptStatus({...agent,errored:true}),"blocked");
  assert.equal(promptStatus(agent),"blocked");
});

test("only current, same-session questions survive; unrelated responses, partial and synthetic records cannot answer", () => {
  const question: Agent = {...agent,statusKind:"question",interaction:{kind:"question",source:"structured_tool",prompt:"选择要同步的记录"}};
  const stream: ConvEvent[] = [ask, {...result,call_id:"other"}, {...result,partial:true}, {...answer,synthetic:true}];
  const current = inspectAgentPrompt(question,stream,question.sessionKey).prompt!;
  assert.equal(current.call?.callId,ask.call_id);
  assert.equal(currentPromptDeck(current,stream,screen,"blocked")?.asyncMessageReply,true);
  assert.equal(inspectAgentPrompt(question,stream,"another").prompt,null);
  for (const last of [answer,turn,result]) {
    const events = [...stream,last];
    assert.equal(findOpenQuestionToolCallWithId(events),null);
    assert.deepEqual(inspectAgentPrompt(question,events,question.sessionKey),{prompt:null,answered:true});
  }
  assert.equal(inspectAgentPrompt(agent,[turn],agent.sessionKey).answered,true);
  assert.equal(inspectAgentPrompt({...agent,statusSince:turn.ts+1},[turn],agent.sessionKey).answered,false);
  assert.equal(inspectAgentPrompt(agent,[answer],"another").answered,false);
});

test("answers survive stale replays but do not mute new instances, requests or turns", () => {
  for (const change of [{turn:2},{programPid:2},{sessionClearedAt:2},{sessionKey:"new"},
    {interaction:{...agent.interaction!,prompt:"允许创建文档？"}}]) {
    const fence = createAnsweredPromptFence();
    fence.settle(agent);
    const replay = {host:[{...agent,updatedAt:2}]};
    for (const snapshot of [replay, replay, fence.project(replay)]) {
      const projected = fence.project(snapshot).host![0]!;
      assert.equal(projected.status,agent.status);
      assert.equal(promptStatus(projected),"idle");
      assert.ok(agent.interaction);
    }
    const fresh = {...agent,...change};
    assert.equal(fence.project({host:[fresh]}).host![0],fresh);
  }
});

test("each cursor step rechecks the current menu and instance, never replays a lost write",async () => {
  const prompt = inspectAgentPrompt(agent,[],agent.sessionKey).prompt!;
  const deck = currentPromptDeck(prompt,[],screen,agent.status)!;
  assert.equal(deck.interactionKind,"permission");
  const keys = buildChoiceSelectKeys({entries:deck.entries,targetKey:"2"});
  assert.deepEqual(keys,["down","enter"]);
  for (const bad of [[], ["已回复"], ["允许删除文档？",...screen.slice(1)], [screen[0]!,"› 1. 拒绝","  2. 允许"]]) {
    assert.equal(currentPromptDeck(prompt,[],bad,agent.status),null);
  }
  for (const scenario of ["valid","repaint","new-menu","new-process","new-session","no-input","lost-ack"]) {
    let latest = agent;
    const sent: string[] = [];
    const run = () => sendVerifiedMenuAction({
      current:()=>inspectAgentPrompt(latest,[],latest.sessionKey).prompt?.identity === prompt.identity,
      read:async()=>{
        if (scenario === "new-process") latest = {...agent,programPid:2};
        if (scenario === "no-input") latest = {...agent,interaction:undefined};
        if (!sent.length || scenario === "repaint") return screen;
        if (scenario === "new-session") latest = {...agent,sessionKey:"new"};
        return scenario === "new-menu" ? ["允许删除文档？",...moved.slice(1)] : moved;
      },
      key:async key=>{sent.push(key); if (scenario === "lost-ack") throw Error("offline");},
      input:async()=>assert.fail(), wait:async()=>{},
    },deck,screen,keys);
    if (scenario === "lost-ack") await assert.rejects(run,/offline/);
    else assert.equal(await run(),scenario==="valid",scenario);
    assert.deepEqual(sent,scenario==="valid" ? keys : ["new-process","no-input"].includes(scenario) ? [] : ["down"],scenario);
  }
});
