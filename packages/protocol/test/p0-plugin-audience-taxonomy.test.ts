/**
 * Permanent P0 Protocol regression suite for v0.3.46-beta.5 Extension Marketplace
 * & Assistant Plugin Audience Taxonomy SSOT (`assistant` | `shared` | `agent`).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ALL_ASSISTANT_PLUGIN_IDS,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  PLUGIN_AUDIENCE_META,
  resolveAssistantPluginAudience,
  resolveMarketplaceItemAudience,
} from "../src/index.ts";

describe("Protocol SSOT: Assistant & Marketplace Plugin Audience Taxonomy", () => {
  test("all 15 official plugins declare canonical audience (10 assistant + 5 shared)", () => {
    assert.equal(OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length, ALL_ASSISTANT_PLUGIN_IDS.length);
    assert.equal(OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length, 15);

    const assistantIds = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((p) => p.audience === "assistant")
      .map((p) => p.id)
      .sort();
    const sharedIds = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((p) => p.audience === "shared")
      .map((p) => p.id)
      .sort();

    assert.deepEqual(assistantIds, [
      "audio-tts",
      "diagram-craft",
      "doc-digest",
      "image-gen",
      "rss-radar",
      "schedule-brief",
      "sticker-studio",
      "translate-pro",
      "video-gen",
      "webhooks",
    ]);
    assert.deepEqual(sharedIds, [
      "browser",
      "herdr",
      "uniflo",
      "webfetch",
      "workspace",
    ]);

    for (const entry of OFFICIAL_ASSISTANT_PLUGIN_CATALOG) {
      assert.equal(resolveAssistantPluginAudience(entry.id), entry.audience);
    }
  });

  test("PLUGIN_AUDIENCE_META defines human-friendly Chinese metadata without retired wording", () => {
    for (const id of ["assistant", "shared", "agent"] as const) {
      const meta = PLUGIN_AUDIENCE_META[id];
      assert.equal(meta.id, id);
      assert.ok(meta.labelZh.trim().length > 0);
      assert.ok(meta.shortLabelZh.trim().length > 0);
      assert.ok(meta.descriptionZh.trim().length > 0);
      assert.equal(/配置|工具箱|连接器/.test(`${meta.labelZh}${meta.shortLabelZh}${meta.descriptionZh}`), false);
    }
  });

  test("resolveMarketplaceItemAudience separates host capabilities, notification webhooks, and agent workflows", () => {
    // Shared host capability packs usable by both coding agents and the assistant
    assert.equal(resolveMarketplaceItemAudience({ id: "ai-browser", category: "capability" }), "shared");
    assert.equal(resolveMarketplaceItemAudience({ id: "computer-use", category: "capability" }), "shared");
    assert.equal(resolveMarketplaceItemAudience({ id: "action-chain", category: "capability" }), "shared");
    assert.equal(resolveMarketplaceItemAudience({ id: "herdr-ai-browser", category: "tools" }), "shared");

    // Notification / webhook packs belong strictly to assistant push notifications (never mixed into shared)
    assert.equal(resolveMarketplaceItemAudience({ id: "feishu-group-bot", category: "webhook" }), "assistant");
    assert.equal(resolveMarketplaceItemAudience({ id: "dingtalk-group-bot", category: "webhook" }), "assistant");
    assert.equal(resolveMarketplaceItemAudience({ id: "bark-ios-push", category: "webhook" }), "assistant");

    // Official assistant catalog entries match SSOT
    assert.equal(resolveMarketplaceItemAudience({ id: "image-gen" }), "assistant");
    assert.equal(resolveMarketplaceItemAudience({ id: "sticker-studio" }), "assistant");
    assert.equal(resolveMarketplaceItemAudience({ id: "workspace" }), "shared");

    // Agent-only commands / workflow packs
    assert.equal(resolveMarketplaceItemAudience({ id: "custom-agent-linter", category: "commands" }), "agent");
    assert.equal(resolveMarketplaceItemAudience({ id: "quota-watchdog", category: "workflow" }), "agent");
  });
});
