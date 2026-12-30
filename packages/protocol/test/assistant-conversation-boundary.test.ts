import { test } from "node:test";
import assert from "node:assert/strict";
import { isAssistantChatItem, projectAssistantChat, type AssistantItem } from "../src/index.ts";

const u: AssistantItem = { id: "local", role: "user", ts: 300, text: "你好" };
const a: AssistantItem = { ...u, id: "answer", role: "assistant", via: "voice", text: "好" };
const app = { ...u, id: "app", origin: { channel: "app", chatType: "dm" } } as AssistantItem;

test("only the owner's turns reach chat; same sentences or channel words do not determine origin", () => {
  const intact = [u, a, app, { ...a, text: "群里发的你好，我知道了" }];
  assert.equal(projectAssistantChat(intact), intact);
  const other = ["wechat", "feishu", "telegram", "wecom", "qq", "dingtalk", "slack", "discord", "email",
    "webhook", "tea", "terminal", "calendar", "agent", "system", "new-channel"].flatMap(channel =>
      [u, a].map(item => ({ ...item, id: item.id + channel, origin: { channel, chatType: "group" } }) as AssistantItem));
  const all = [u, ...other, ...intact.slice(1)];
  const projected = projectAssistantChat(all);
  assert.deepEqual(projected, intact);
  assert.equal(projected[0], u);
  assert.equal(projected[1], a);
  assert.equal(all.length, intact.length + other.length);
});

test("a background notice or legacy channel receipt cannot turn into a visible assistant message", () => {
  const incident = { id: "ask", title: "处理提醒", kind: "blocked", ts: 1, body: "待处理",
    origin: { channel: "feishu", chatType: "group" } } as const;
  assert.equal(isAssistantChatItem({ ...u, role: "notice" }), false);
  assert.equal(isAssistantChatItem({ ...app, role: "assistant", notice: incident }), false);
  assert.equal(isAssistantChatItem({ ...a, origin: { channel: "app", direction: "outbound_reachout", chatType: "dm" } }), false);
  assert.equal(isAssistantChatItem({ ...a, origin: { channel: "app", chatType: "dm", direction: "outbound_reply" } }), true);
  assert.equal(isAssistantChatItem({ ...a, text: "", streaming: true }), true);
});
