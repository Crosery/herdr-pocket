import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import * as wire from "../src/index.ts";

const tool = "request_user_input_async";
const question = "要先校验哪一块？";
const labels = ["先验证交互", "先跑回归"];

test("the asynchronous tool has an exact final name and title/string options stay real questions", () => {
  for (const name of [tool, "functions." + tool, " mcp__tools__" + tool.toUpperCase() + " ", "tools/" + tool, "tools:" + tool]) {
    assert.ok(wire.isQuestionToolName(name), name);
    assert.ok(wire.isAsyncQuestionToolName(name), name);
  }
  for (const name of [null, undefined, "run " + tool, tool + "_result", "not_" + tool, "ask", "request_user_input"]) {
    assert.equal(wire.isAsyncQuestionToolName(name), false);
  }
  const payload = { questions: [{ title: question, options: labels }, { title: "还有其他建议吗？" }] };
  for (const raw of [payload, JSON.stringify(payload)]) {
    const parsed = wire.parseAskQuestionInput(raw).questions;
    assert.equal(parsed[0]?.question, question);
    assert.deepEqual(parsed[0]?.options.map(o => o.title), labels);
    assert.equal(parsed[1]?.options.length, 0);
  }
});

test("accepted means enqueued, not answered, including transport wrappers and extra receipt metadata", () => {
  const receipt = { accepted: true };
  for (const raw of [
    receipt, JSON.stringify(receipt), JSON.stringify(JSON.stringify(receipt)),
    ...["accepted", "queued", "pending"].map(status => ({ ...receipt, status, request_id: randomUUID() })),
    ...["accepted", "queued", "pending"].flatMap(status => [{ status }, JSON.stringify({ status, ok: true })]),
    "accepted: true", "accepted: true, status: pending", "accepted=true; request_id=req-42",
    { accepted: true, message: "Waiting for user response" },
    { output: JSON.stringify(receipt) }, { type: "function_call_output", call_id: randomUUID(), output: receipt },
    { result: { content: [{ type: "text", text: JSON.stringify(receipt) }] } },
    'Created At: 2026-01-01T00:00:00Z\n{"accepted":true}\nCompleted At: 2026-01-01T00:00:01Z',
    { accepted: true, error: null, ok: true, answers: [] },
  ]) assert.equal(wire.isAsyncQuestionAcceptedOutput(raw), true, JSON.stringify(raw));
});

test("an answer, denial or unrelated output cannot hide behind an accepted flag", () => {
  const receipt = { accepted: true };
  const cycle: Record<string, unknown> = {};
  cycle.output = cycle;
  const finals = [
    ...["answered", "completed", "rejected", "cancelled", "dismissed", "failed"].map(status => ({ status })),
    { answers: { [question]: [labels[0]] } }, { answer: "a" }, { selected: 0 }, { selected: false },
    { response: "a" }, { responses: ["b"] }, { cancelled: true }, { dismissed: true }, { ok: false },
    { error: "failed" }, { is_error: true }, { output: { answers: ["a"] } }, { result: { accepted: true, answer: "a" } },
  ];
  for (const final of finals) {
    for (const raw of [{ ...receipt, ...final }, { output: receipt, ...final }, { output: JSON.stringify({ ...receipt, ...final }) }]) {
      assert.equal(wire.isAsyncQuestionAcceptedOutput(raw), false, JSON.stringify(raw));
    }
  }
  for (const raw of [cycle, null, {}, false, { accepted: "true" }, { status: "pending", answer: "a" }, "accepted", '{"accepted":true}\nA1: 答案',
    "A1: accepted: true", "accepted: true, status: answered", "accepted=true; request_id=a; response=yes",
    { accepted: true, message: "I picked the first one" }, { status: "queued", accepted: false }, { state: "pending" },
    'log: {"accepted":true}', { content: [{ type: "text", text: '{"accepted":true}' }, { type: "text", text: "答案" }] }]) {
    assert.equal(wire.isAsyncQuestionAcceptedOutput(raw), false);
  }
});

const idleChrome = [
  "                                     New activity · ↓ Back to bottom · esc",
  "› Ask Codex to do anything",
  "  GPT-6.3 Astra persistent · ~/workspace/demo · 阅读阶段任务书",
  "  ↑ previous · ↓ next · enter collapse · esc back     Persistent (17m 15s)",
];

test("collapsed async question, input placeholders and keyboard help never become menu options", () => {
  for (const hint of ["⇧← to answer", "⇧↵ to answer"]) {
    const banner = ["• Working (17m 15s • esc to interrupt)", "• Queued follow-up inputs", "  ? 1 question", "    " + hint, ...idleChrome];
    for (const sample of [banner, banner.map(l => "\x1b[1m" + l + "\x1b[0m"),
      ["  ？ 2 questions", "    " + hint, "› Ask for help", "  ← for agents | ? for shortcuts"],
      ["❯ 1. old", "  2. old", ...banner], ["❯ ○ old", "  ○ old", ...banner]]) {
      assert.deepEqual(wire.parseTerminalChoices(sample), []);
    }
  }
  for (const prompt of ["› Ask Codex to do anything", "» Type a message…", "❯ Send a message", "›"]) {
    assert.deepEqual(wire.parseTerminalChoices(["? Unrelated log", "   History", prompt, "  Persistent (17m 15s)"]), []);
  }
  for (const footer of [...idleChrome.filter(l => !l.includes("Ask ")), "  ⇧← to answer", "  ⇧↵ to answer",
    "  ← for agents | ? for shortcuts", "  Persistent (17m 15s)"]) {
    assert.deepEqual(wire.parseTerminalChoices(["? Preview", "› Only item", footer]), [], footer);
  }
});

test("real numbered, radio and Inquirer menus survive footer filtering, including Ask options", () => {
  for (const menu of [
    ["? Which source?", "› Ask the reviewer", "  Keep working", "Enter to select"],
    ["Question 1/1", "› 1. Ask the reviewer", "  2. Keep working", "Enter to select"],
    ["? Which source?", "› ○ Ask the reviewer", "  ○ Keep working", "Enter to select"],
  ]) {
    assert.deepEqual(wire.parseTerminalChoices(menu).map(c => [c.label, c.selected]), [["Ask the reviewer", true], ["Keep working", false]]);
  }
});

test("a partially captured count and composer cannot borrow a draft or footer as their second menu item", () => {
  for (const composer of ["› Ask for help", "❯ Ask me", "› Ask a question…"]) {
    assert.deepEqual(wire.parseTerminalChoices(["? 1 question", composer, "   more draft text"]), []);
    assert.deepEqual(wire.parseTerminalChoices(["? printed log", "  previous frame", composer, ...idleChrome.slice(-2)]), []);
  }
  assert.deepEqual(wire.parseTerminalChoices(["? Which source?", "› Ask the reviewer", "  Wait"]).map(c => c.label),
    ["Ask the reviewer", "Wait"]);
});
