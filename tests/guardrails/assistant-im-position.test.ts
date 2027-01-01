import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { checkTurn } from "../../scripts/verify/assistant-im-live.mjs";

test("实发私聊：CLI 消息位置是十进制字符串，按数值严格有序，不宽松转换", () => {
  const target = { chat:randomUUID(), app:randomUUID(), bot:randomUUID() };
  const user = randomUUID(), prompt = randomUUID(), answer = randomUUID();
  const sent = { chat_id:target.chat, message_id:randomUUID(), msg_type:"text", content:prompt,
    sender:{sender_type:"user",id:user} };
  const reply = { chat_id:target.chat, message_id:randomUUID(), msg_type:"text", content:answer,
    reply_to:sent.message_id, sender:{sender_type:"app",id:target.app,open_bot_id:target.bot} };
  const check = (a:unknown,b:unknown) => checkTurn(
    [{...sent,message_position:a},{...reply,message_position:b}],target,user,sent.message_id,prompt,answer.replaceAll("-",""),
  );
  // Cross a decimal digit boundary so a lexicographic comparison fails.
  assert.equal(check("9","10"),"verified");
  assert.equal(check(9,"10"),"verified");
  assert.equal(check("10","9"),"wrong_reply");
  assert.equal(check("10",10),"wrong_reply");
  for (const bad of [null,undefined,false,[],{},-1,"-1","010","1e3","10.0","+10"," 10","10\n","0xa",
    Number.MAX_SAFE_INTEGER+1,String(Number.MAX_SAFE_INTEGER+1)]) {
    assert.equal(check(bad,"10"),"wrong_reply");
    assert.equal(check("9",bad),"wrong_reply");
  }
});
