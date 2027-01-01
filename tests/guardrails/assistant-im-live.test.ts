import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { checkPreview, checkTurn, pairedTargets } from "../../scripts/verify/assistant-im-live.mjs";

function fixture() {
  const target = { chat:randomUUID(), link:randomUUID(), app:randomUUID(), bot:randomUUID() };
  const name = randomUUID(), user = randomUUID(), answer = randomUUID().replaceAll("-","");
  const chat = { name, chat_id:target.chat, chat_mode:"p2p", p2p_target_type:"bot", p2p_target_id:target.bot,
    external:false, chat_status:"normal" };
  const sent = { chat_id:target.chat, message_id:randomUUID(), msg_type:"text", message_position:1,
    sender:{sender_type:"user",id:user}, content:"上一条编号是什么？" };
  const reply = { chat_id:target.chat, message_id:randomUUID(), msg_type:"text", message_position:sent.message_position+1,
    reply_to:sent.message_id, sender:{sender_type:"app",id:target.app,open_bot_id:target.bot}, content:answer };
  const events = [{ msg:"feishu turn replied", data:{chatId:target.chat, connectorId:target.link} },
    { msg:"feishu ws connected", ts:Date.now(), data:{connectorId:target.link, appId:target.app} }];
  return { chat,target,user,sent,reply,events,name,answer };
}

test("只有内部联系人中的已配对机器人私聊才能入选，拒绝重名、过期及身份漂移", () => {
  const { chat, target, reply, events, name } = fixture();
  const choose = (c = chat, rows = events, m = reply) => pairedTargets([c],rows,name,()=>[m]);
  assert.deepEqual(choose(),[target]);
  for (const patch of [{external:true},{chat_mode:"group"},{chat_status:"deleted"},{p2p_target_type:"user"},
    {name:randomUUID()},{chat_id:randomUUID()},{p2p_target_id:randomUUID()}]) {
    assert.deepEqual(choose({...chat,...patch}),[]);
  }
  assert.deepEqual(choose(chat,events,{...reply,sender:{...reply.sender,id:randomUUID()}}),[]);
  assert.deepEqual(choose(chat,[...events,{...events.at(-1)!,msg:"feishu ws failed",ts:Date.now()+1}]),[]);
  assert.deepEqual(choose(chat,[]),[]);
});

test("预检拒绝切换操作者、改收件人、变动内容、批量发送", () => {
  const {target,user,sent} = fixture();
  const request = { method:"POST", params:{ receive_id_type:"chat_id" }, body:{
    receive_id:target.chat,msg_type:"text",content:JSON.stringify({text:sent.content}),
  }};
  const preview = {identity:"user",dry_run:true,data:{api:[request],context:{user_open_id:user}}};
  assert.ok(checkPreview(preview,target,user,sent.content));
  assert.ok(!checkPreview(preview,target,randomUUID(),sent.content));
  assert.ok(!checkPreview(preview,target,user,randomUUID()));
  assert.ok(!checkPreview(preview,{...target,chat:randomUUID()},user,sent.content));
  assert.ok(!checkPreview({...preview,identity:"bot"},target,user,sent.content));
  preview.data.api.push(request);
  assert.ok(!checkPreview(preview,target,user,sent.content));
});

test("相同关键词不构成回执：必须是本人原消息、正确机器人、原会话、先后顺序、直接回复、单次正确答案", () => {
  const { target,user,sent,reply,answer } = fixture();
  const check = (...rows: unknown[]) => checkTurn(rows,target,user,sent.message_id,sent.content,answer);
  assert.equal(check(sent,reply),"verified");
  assert.equal(check(sent),"pending_reply");
  assert.notEqual(check(reply),"verified");
  assert.notEqual(check(sent,reply,{...reply,message_id:randomUUID()}),"verified");
  assert.notEqual(check({...sent,sender:{...sent.sender,id:randomUUID()}},reply),"verified");
  for (const patch of [{chat_id:randomUUID()},{deleted:true},{updated:true},{message_id:sent.message_id},
    {message_position:sent.message_position},{reply_to:randomUUID()},{content:sent.content},{content:"抱歉"+answer},
    {sender:sent.sender},{sender:{...reply.sender,id:randomUUID()}},{sender:{...reply.sender,open_bot_id:randomUUID()}}]) {
    assert.notEqual(check(sent,{...reply,...patch}),"verified");
  }
});
