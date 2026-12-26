import test from "node:test";
import assert from "node:assert/strict";
import {
  BOT_MENTION_CONTEXT_BEFORE, BOT_MENTION_CONTEXT_AFTER, BOT_PRESET_TEMPLATES,
  BOT_ROLE_KINDS, BOT_SPECIALTY_MAX_CHARS, extractMentionedBotIds, extractBotMentions, sliceMentionContext,
} from "../src/index.ts";

const bots = [{ projectId: "review", name: "审查" }, { projectId: "review-app", name: "审查前端" }];
test("mentions are exact, bounded, unambiguous, case insensitive and ordered by first occurrence", () => {
  const text = "someone@review.dev 请@审查前端：检查。@review-app @REVIEW @reviewer ＠审查。";
  for (const input of [bots, bots.slice().reverse()]) {
    assert.deepEqual(extractMentionedBotIds(text, input), ["review-app", "review"]);
    assert.equal(extractBotMentions(text, input)[0]?.index, text.indexOf("@审查前端"));
  }
  assert.deepEqual(extractMentionedBotIds("@审查", [...bots, { projectId: "second", name: "审查" }]), []);
  assert.deepEqual(extractMentionedBotIds("@review-app-cli \\@review @审查前端专员", bots), []);
});

test("excerpt budgets exclude distant context, never split pairs, and reject missing mentions", () => {
  const text = "😀" + "a".repeat(BOT_MENTION_CONTEXT_BEFORE - 1) + "@review" +
    "b".repeat(BOT_MENTION_CONTEXT_AFTER - "@review".length - 1) + "😀";
  const snippet = sliceMentionContext(text, "@review");
  assert.ok(snippet.includes("@review"));
  assert.equal(snippet, sliceMentionContext(text, text.indexOf("@review")));
  assert.equal(snippet, text.slice("😀".length, -"😀".length));
  for (const key of ["@missing", -1, text.length, NaN]) assert.equal(sliceMentionContext(text, key), "");
});

test("presets are unique and span each supported role without granting extra authority", () => {
  assert.equal(new Set(BOT_PRESET_TEMPLATES.map(t => t.id)).size, BOT_PRESET_TEMPLATES.length);
  assert.deepEqual(new Set(BOT_PRESET_TEMPLATES.map(t => t.roleKind)), new Set(BOT_ROLE_KINDS));
  for (const template of BOT_PRESET_TEMPLATES) {
    assert.ok(template.specialty.length <= BOT_SPECIALTY_MAX_CHARS);
    assert.equal("handoffGrants" in template, false);
  }
});
