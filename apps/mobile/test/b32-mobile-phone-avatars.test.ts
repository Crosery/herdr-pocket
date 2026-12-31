/**
 * B32 Permanent Mobile Companion Phone Avatar Regression Suite:
 * Verifies subpath Relay avatar URL resolution, monogram initial extraction,
 * and full thread/message avatar propagation from Relay SocialPhoneThread payloads.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { SocialPhoneThread } from "@herdr-pocket/protocol";
import { pickMobilePhoneAvatarInitial, resolveMobileSocialAvatarUrl } from "../src/lib/mobilePhoneAvatars.ts";
import { formatMobileMessageDeliveryBadge, upsertSocialPhoneThread } from "../src/lib/mobilePhoneDefaultTheme.ts";
import { mapSocialPhoneThreadsToMobileExternal } from "../src/lib/mobilePhoneSources.ts";

test("resolveMobileSocialAvatarUrl handles subpath relays, absolute URLs, and rejects unsafe schemes", () => {
  const keyPath = "/v1/assistant/social-phone/avatar/0123456789abcdef0123456789abcdef";
  assert.equal(
    resolveMobileSocialAvatarUrl(keyPath, "https://pocket.example.com/pocket/"),
    `https://pocket.example.com/pocket${keyPath}`,
  );
  assert.equal(
    resolveMobileSocialAvatarUrl(keyPath, "pocket.example.com/pocket"),
    `https://pocket.example.com/pocket${keyPath}`,
  );
  assert.equal(
    resolveMobileSocialAvatarUrl("https://pocket.example.com/a.png", "https://pocket.example.com"),
    "https://pocket.example.com/a.png",
  );
  assert.equal(resolveMobileSocialAvatarUrl("javascript:alert(1)", "https://pocket.example.com"), undefined);
  assert.equal(resolveMobileSocialAvatarUrl("//evil.example/x.png", "https://pocket.example.com"), undefined);
  assert.equal(resolveMobileSocialAvatarUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "https://pocket.example.com"), undefined);
});

test("pickMobilePhoneAvatarInitial extracts clean CJK/Latin initials with role defaults and zero emoji", () => {
  assert.equal(pickMobilePhoneAvatarInitial("主人", "owner"), "主");
  assert.equal(pickMobilePhoneAvatarInitial("林示例", "external"), "林");
  assert.equal(pickMobilePhoneAvatarInitial("Alpha 协作群", "group"), "A");
  assert.equal(pickMobilePhoneAvatarInitial("   ", "group"), "群");
  assert.equal(pickMobilePhoneAvatarInitial("...", "owner"), "主");
  assert.equal(pickMobilePhoneAvatarInitial(undefined, "assistant"), "助");
});

test("formatMobileMessageDeliveryBadge distinguishes inbound 生成失败 from outbound send failure (Desktop parity)", () => {
  assert.deepEqual(formatMobileMessageDeliveryBadge("failed", "生成失败"), { tone: "error", label: "生成失败" });
  assert.deepEqual(formatMobileMessageDeliveryBadge("failed"), { tone: "error", label: "未能送达 · 请稍后重试" });
  assert.deepEqual(formatMobileMessageDeliveryBadge("unverified"), { tone: "warn", label: "发送状态待核实 · 请核对原渠道" });
  assert.equal(formatMobileMessageDeliveryBadge("sent"), null);
});

test("mapSocialPhoneThreadsToMobileExternal maps group, account, and per-message sender avatars", () => {
  const raw: SocialPhoneThread = {
    id: "sp:main:fb_1:feishu:oc_collab",
    assistantId: "main",
    bindingId: "fb_1",
    connectorId: "conn_1",
    channel: "feishu",
    channelLabel: "飞书",
    roomId: "oc_collab",
    chatType: "group",
    title: "协作群",
    avatarInitial: "协",
    groupAvatarUrl: "/v1/assistant/social-phone/avatar/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    accountAvatarUrl: "/v1/assistant/social-phone/avatar/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    senderSummary: "主人",
    snippet: "测试",
    unreadCount: 1,
    status: "unreplied",
    takenOver: false,
    lastMessageAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    messages: [
      {
        id: "m1",
        threadId: "sp:main:fb_1:feishu:oc_collab",
        assistantId: "main",
        bindingId: "fb_1",
        channel: "feishu",
        roomId: "oc_collab",
        senderKind: "external",
        senderId: "ou_owner",
        senderName: "主人",
        senderAvatarUrl: "/v1/assistant/social-phone/avatar/cccccccccccccccccccccccccccccccc",
        text: "测试",
        createdAt: 1_700_000_000_000,
      },
    ],
  };

  const mapped = mapSocialPhoneThreadsToMobileExternal([raw], "main", "https://pocket.example.com/pocket");
  assert.equal(mapped.length, 1);
  assert.equal(
    mapped[0]!.groupAvatarUrl,
    "https://pocket.example.com/pocket/v1/assistant/social-phone/avatar/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  );
  assert.equal(
    mapped[0]!.accountAvatarUrl,
    "https://pocket.example.com/pocket/v1/assistant/social-phone/avatar/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  );
  assert.equal(
    mapped[0]!.messages[0]!.senderAvatarUrl,
    "https://pocket.example.com/pocket/v1/assistant/social-phone/avatar/cccccccccccccccccccccccccccccccc",
  );

  // Upserting a partial thread update preserves resolved group & account avatars.
  const merged = upsertSocialPhoneThread([raw], { ...raw, accountAvatarUrl: undefined, groupAvatarUrl: undefined, unreadCount: 0 });
  assert.equal(merged[0]!.accountAvatarUrl, raw.accountAvatarUrl);
  assert.equal(merged[0]!.groupAvatarUrl, raw.groupAvatarUrl);
});
