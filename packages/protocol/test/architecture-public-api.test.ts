import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as protocol from "@herdr-pocket/protocol";
import { firstReplyFrame, canShowPendingResponse } from "@herdr-pocket/protocol/conversation";
import { defineAssistantPlugin } from "@herdr-pocket/protocol/plugin-sdk";
import { resolvePluginReadinessModel } from "@herdr-pocket/protocol/plugin-readiness";
import { hasDemoReminderIntent } from "@herdr-pocket/protocol/demo";
import { AGENT_ICON_GLYPHS } from "@herdr-pocket/protocol/appearance";
import { createFileFullLoader } from "@herdr-pocket/protocol/viewer";
import { phoneEngineChoices } from "@herdr-pocket/protocol/phone-assistant";
import { PhoneHistoryPager } from "@herdr-pocket/protocol/phone-activity";
import { phoneTheme } from "@herdr-pocket/protocol/phone-shell";
import * as trace from "../src/traceStage.ts";
import * as demo from "../src/demoAssistantIntent.ts";
import { MODEL_PRICING_CACHE_TTL_MS } from "../src/modelPricing.ts";

test("package self-resolution retains actual shared implementations, not client copies", () => {
  assert.equal(firstReplyFrame, trace.firstReplyFrame);
  assert.equal(hasDemoReminderIntent, demo.hasDemoReminderIntent);
  for (const item of [defineAssistantPlugin, resolvePluginReadinessModel, createFileFullLoader,
    phoneEngineChoices, PhoneHistoryPager, phoneTheme]) {
    assert.equal(typeof item, "function");
    assert.equal(item, protocol[item.name as keyof typeof protocol]);
  }
  assert.equal(AGENT_ICON_GLYPHS, protocol.AGENT_ICON_GLYPHS);
  assert.equal(MODEL_PRICING_CACHE_TTL_MS, protocol.MODEL_PRICING_CACHE_TTL_MS);
  assert.equal(canShowPendingResponse("blocked", true), false);
  assert.equal(firstReplyFrame("", "  𝒜 second"), "  𝒜");
});

test("facades explicitly name their exports; neither a source file nor a whole private directory is public", async () => {
  const { exports } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const [name, file] of Object.entries(exports) as [string, string][]) {
    if (name === ".") continue;
    assert.match(name, /^\.\/[a-z-]+$/);
    assert.equal(file, "./src/public/" + name.slice(2) + ".ts");
    assert.doesNotMatch(readFileSync(new URL("../" + file, import.meta.url), "utf8"), /export\s+(?:type\s+)?\*/);
    const ns = await import("@herdr-pocket/protocol/" + name.slice(2));
    assert.ok(Object.keys(ns).length, "empty runtime API " + name);
  }
  await assert.rejects(import("@herdr-pocket/protocol/src/traceStage.ts"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
});
