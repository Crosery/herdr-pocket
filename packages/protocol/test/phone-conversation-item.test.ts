import assert from "node:assert/strict";
import test from "node:test";
import {
  ASSISTANT_ORIGIN_CHANNELS, SOCIAL_PHONE_CHANNELS, isPhoneConversationItem,
} from "../src/index.ts";

test("cached phone conversations are identified by provenance, not text, role, or delivery destinations", () => {
  const phoneOrigins = new Set<string>([...SOCIAL_PHONE_CHANNELS, "tea", "telegram", "slack"]);
  for (const channel of ASSISTANT_ORIGIN_CHANNELS) {
    for (const direction of ["inbound", "outbound_reply", "outbound_reachout", undefined]) {
      const origin = { channel, direction, deliveredChannels: ["wechat"] };
      for (const item of [{ origin }, { notice: { origin } }, { origin: {channel: "app"}, notice: { origin } }]) {
        assert.equal(isPhoneConversationItem(item), phoneOrigins.has(channel), JSON.stringify(item));
      }
    }
  }
  for (const item of [null, undefined, [], 0, {}, { notice: null }, { origin: {} },
    { text: "[微信] 你好" }, { text: "[来自飞书 · 工作群]\n> 主人主动带入的摘录", via: "text" },
    { role: "notice", notice: { deliveredChannels: ["qq"] } },
    { role: "assistant", steps: ["已回复飞书"] },
  ]) assert.equal(isPhoneConversationItem(item), false);
});

test("legacy IM aliases and external connector provenance do not collapse to app", () => {
  for (const channel of ["Discord","email","电子邮件","webhook","Lark","飞书", "QQ", "企微", "Wechat", "TG", "伙伴"]) {
    assert.ok(isPhoneConversationItem({origin:{channel}}), channel);
  }
  for (const channel of ["agent", "calendar", "system", "app","terminal","rss","github","custom_api"]) {
    assert.ok(!isPhoneConversationItem({origin:{channel}}), channel);
  }
});
