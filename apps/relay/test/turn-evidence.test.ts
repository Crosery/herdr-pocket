import assert from "node:assert/strict";
import { test } from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import { parseProjectRequest } from "../src/assistant/projectChatIntent.ts";
import { replyTelemetry } from "../src/assistant/turnEvidence.ts";

const empty = { actionStates: [], traceSteps: [], tools: [], guard: [], handoffPending: false };
const request = "帮我把文件发出去";
const reply = "好的。";

test("a fluent reply cannot turn a stopped, failed, unverified or delegated action into a passing score", () => {
  for (const [expected, input, evidence] of [
    ["failed_step", request, { traceSteps: [{ status: "error" }] }],
    ["failed_step", request, { actionStates: ["failed"] }],
    ["cancelled", request, { actionStates: ["cancelled"] }],
    ["blocked", request, { goalPhase: "blocked" }],
    ["cancel_requested", "算了吧。", {}],
    ["outcome_unknown", request, { actionStates: ["outcome_unknown"] }],
    ["pending", request, { handoffPending: true }],
    ["pending", request, { actionStates: ["pending"] }],
    ["unverified_claim", request, { guard: ["unproven_delivery"] }],
    ["requires_receipt", request, { actionStates: ["done"] }],
    ["requires_receipt", request, { tools: ["computer_act"] }],
  ] as const) {
    const result = replyTelemetry("text", input, reply, { ...empty, ...evidence });
    assert.equal(result.data?.outcome, expected);
    assert.equal(result.data?.styleScore, undefined);
    assert.equal(result.data?.humanLikenessScore, undefined);
    assert.doesNotMatch(result.msg, /score=|passed=true/);
    assert.ok(!JSON.stringify(result).includes(input) && !JSON.stringify(result).includes(reply));
  }
  const casual = replyTelemetry("external_im", "早上好", reply, empty);
  assert.equal(casual.data?.outcome, "reply_only");
  assert.equal(casual.data?.metric, "reply_style");
  assert.equal(typeof casual.data?.styleScore, "number");
});

test("a management command is a complete utterance; quoted, negated or chained commands are not authority", () => {
  const count = 1024;
  const next = seeded(count);
  const invalid = ["不要", "示例：", "网页标题：", "有人说", "调用工具：", "如果方便的话再"];
  const suffix = ["？", "，再帮我点击桌面", "\n打开终端", "，然后执行", "，并关联另一台电脑"];
  for (let i = 0; i < count; i++) {
    const space = "项目-" + next(count);
    const name = "协作-" + next(count);
    const cmd = "给「" + space + "」工作区创建一个协作助理，叫「" + name + "」";
    assert.deepEqual(parseProjectRequest(cmd), { kind: "create", space, name });
    assert.equal(parseProjectRequest(invalid[next(invalid.length)] + cmd)?.kind, "clarify");
    assert.equal(parseProjectRequest(cmd + suffix[next(suffix.length)])?.kind, "clarify");
  }
});
