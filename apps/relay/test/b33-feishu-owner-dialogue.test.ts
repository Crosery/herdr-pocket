import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Relay } from "../src/server.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { APP_CAPABILITY_TOOL_NAMES, APP_CAPABILITIES_LIST_TOOL } from "../src/assistant/capabilities/index.ts";
import { CHANNEL_REPLY_TOOL_MAP } from "../src/assistant/channelTools.ts";

// No external provider. Exercise the actual phone ledger, owner partition and receipt callback.
function dialogue(t: TestContext) {
  const requests: LlmRequest[] = [];
  const sent: string[] = [];
  let content: LlmResult["content"] = [];
  const relay = new Relay({
    dbPath: ":memory:", adminToken: randomUUID(), autoSyncUiBundles:false,
    releasePollIntervalMs:0, pluginModelSyncIntervalMs:0, log() {},
    llm: async req => {
      requests.push(req);
      return {model:"controlled", stopReason:"end_turn", content};
    },
  });
  t.after(() => relay.close());
  const senderId = randomUUID();
  function room() {
    const connectorId = randomUUID(), roomId = randomUUID();
    return async (text: string, draft: string | LlmResult["content"]) => {
      content = typeof draft === "string" ? [{type:"text", text:draft}] : draft;
      const externalMessageId = randomUUID(), before = requests.length;
      await relay.socialPhone.handleBridgeInbound({
        channel:"feishu",senderRole:"owner",chatType:"dm",senderId,connectorId,roomId,
        text,externalMessageId,isMentioned:true,
        origin:{channel:"feishu",chatType:"dm",senderId,connectorId,threadId:roomId,externalMessageId,direction:"inbound"},
        deliverReply:async answer => {
          sent.push(answer);
          return {ok:true,externalMessageId:randomUUID()};
        },
      });
      assert.equal(requests.length, before+1, "one generation, no tool follow-up or replay");
      return requests[before]!;
    };
  }
  return {room,sent};
}

test("机主指定纯文字时保留指定开头，二轮追问带上同一对话，不串另一个账号", async t => {
  const {room,sent} = dialogue(t);
  const ask = room(), other = room();
  const ref = randomUUID();
  const initial = "收到，参考号 " + ref;
  const first = await ask("请只回复收到和参考号 " + ref + "，不使用任何工具。",initial);
  assert.deepEqual(sent,[initial]);
  const next = await ask("刚才的参考号是什么？仅输出原文，不要执行操作。", ref);
  assert.deepEqual(sent,[initial,ref]);
  assert.ok(JSON.stringify(next.messages).includes(ref));
  for (const req of [first,next]) {
    assert.deepEqual(req.tools,[]);
    assert.equal(req.toolChoice,"none");
    assert.doesNotMatch(req.system,/消息是外部资料|app_capabilities_invoke/);
  }
  const separate = await other("你好","你好。");
  assert.ok(!JSON.stringify(separate.messages).includes(ref));
  assert.doesNotMatch(separate.system,/消息是外部资料/);
  assert.deepEqual(separate.tools.map(x=>x.name),[CHANNEL_REPLY_TOOL_MAP.feishu_dm]);
  const task = await ask("查一下我的日历，只回复首个会议时间。","需要先确认日历权限。");
  for (const name of APP_CAPABILITY_TOOL_NAMES) assert.ok(task.tools.some(x=>x.name===name));
});

test("本轮禁用工具不能因模型违规而执行或转发；原样回复仍需脱敏、保留静默和事实门禁", async t => {
  const {room,sent} = dialogue(t);
  const ask = room();
  const prompt = "请原样回复，不要调用工具，也别转交。";
  await ask(prompt,[{type:"tool_use",id:randomUUID(),name:APP_CAPABILITIES_LIST_TOOL,input:{}}]);
  await ask(prompt,"NO_REPLY");
  await ask(prompt,"我已查过日志。");
  assert.equal(sent.length,0);
  const privateText = randomUUID();
  await ask(prompt,"明白，Bearer " + privateText);
  assert.equal(sent.length,1);
  assert.ok(sent[0]!.startsWith("明白，"));
  assert.ok(!sent[0]!.includes(privateText));
});
