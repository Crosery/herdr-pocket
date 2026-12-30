import test from "node:test";
import assert from "node:assert/strict";
import { firstReplyFrame, canShowPendingResponse } from "../../../packages/protocol/src/traceStage.ts";

test("the first commit already shows the first glyph, not a second waiting state", () => {
  assert.equal(firstReplyFrame("", "答复"), "答");
  assert.equal(firstReplyFrame("答复", "答复内容"), "答复");
  assert.equal(firstReplyFrame("", "🧪后续"), "🧪");
  assert.equal(firstReplyFrame("", ""), "");
  assert.equal(firstReplyFrame("", "  "), "");
  assert.equal(firstReplyFrame("", " \n 请确认"), " \n 请");
  assert.equal(firstReplyFrame("", "\ud83d"), "");
});

test("an authorization request outranks pending network or echo status", () => {
  assert.equal(canShowPendingResponse("blocked", true), false);
  assert.equal(canShowPendingResponse("working", false), false);
  assert.equal(canShowPendingResponse("idle", true), true);
});
