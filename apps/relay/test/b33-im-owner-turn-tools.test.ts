import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Relay } from "../src/server.ts";
import { CHANNEL_REPLY_TOOL_MAP } from "../src/assistant/channelTools.ts";
import { APP_CAPABILITY_TOOL_NAMES } from "../src/assistant/capabilities/index.ts";

test("飞书：机主寒暄仅提供原路答复，实际办事与同会话确认保留能力", async t => {
  const tools: string[][] = [];
  const replies: string[] = [];
  const relay = new Relay({
    dbPath: ":memory:", adminToken: randomUUID(), releasePollIntervalMs: 0,
    autoSyncUiBundles: false, pluginModelSyncIntervalMs: 0, log() {},
    llm: async req => {
      tools.push((req.tools ?? []).map(tool => tool.name));
      return { model: "fixture", stopReason: "end_turn", content: [{type:"text",text:"收到。"}] };
    },
  });
  t.after(() => relay.close());
  const senderId = "ou_" + randomUUID(), connectorId = randomUUID(), roomId = "oc_" + randomUUID();
  const ask = async (text: string) => {
    const previous = tools.length;
    await relay.socialPhone.handleBridgeInbound({
      channel:"feishu", senderId, connectorId, roomId, senderRole:"owner", chatType:"dm", text,
      externalMessageId:"om_" + randomUUID(), isMentioned:true,
      origin: { channel:"feishu", senderId, connectorId, threadId:roomId, chatType:"dm", direction:"inbound" },
      deliverReply: async msg => { replies.push(msg); return {ok:true,externalMessageId:"om_" + randomUUID()}; },
    });
    assert.equal(tools.length, previous + 1);
    assert.equal(replies.length, tools.length);
    return tools[previous]!;
  };
  for (const text of ["早上好！", "hello", "谢谢你"]) {
    assert.deepEqual(await ask(text), [CHANNEL_REPLY_TOOL_MAP.feishu_dm]);
  }
  for (const text of ["你好，帮我查下飞书的连接状态", "好的"]) {
    const offered = await ask(text);
    for (const tool of APP_CAPABILITY_TOOL_NAMES) assert.ok(offered.includes(tool), tool);
  }
});
