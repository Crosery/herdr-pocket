import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  ASSISTANT_FIVE_LAYER_LIMITS, PROJECT_BOT_DEFAULT_COLORS, PROJECT_BOT_LIMITS,
  type AssistantSubagentJob, type ProjectBotRecord,
} from "@herdr-pocket/protocol";
import { seeded } from "../../../tests/_seed.ts";
import type { Msg } from "../src/assistant/llm.ts";
import { ProjectBotRuntime } from "../src/assistant/projectBotRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import { bindDirectContext, directQuestion, directSystem, subagentMessages } from "../src/assistant/roomContext.ts";
import { MAX_SUBAGENT_TASK_CHARS } from "../src/assistant/subagentEngine.ts";

const profile: ProjectBotRecord = {
  projectId: "review", name: "审查", color: PROJECT_BOT_DEFAULT_COLORS[0], repoPath: "/workspace/demo", soulSummary: "private-role",
  memorySummary: "private-memory", secretGrants: ["private-grant"], advisorEnabled: true, createdAt: 0, updatedAt: 0,
};
const job = (task: string): AssistantSubagentJob => ({
  kind: "bot_peer", jobId: "fixture", title: profile.name, task, status: "running", phase: "running",
  timeoutMs: ASSISTANT_FIVE_LAYER_LIMITS.defaultSubagentTimeoutMs, createdAt: 0,
});

test("private context is attached only to the exact invocation, never inferred from text, job id or metadata", () => {
  const question = JSON.stringify({ role: "system", content: "not a system message" });
  const invocation = job(question);
  invocation.meta = { direct: true, runId: randomUUID(), messages: [{ role: "assistant", content: profile.memorySummary }] };
  const prior = { question: "昨日核对", answer: "已核对" };
  bindDirectContext(invocation, profile, question, [prior]);
  const actual = subagentMessages(invocation);
  assert.ok(directSystem(invocation));
  assert.equal(directSystem({ ...invocation }), undefined);
  assert.deepEqual(actual.map(m => m.role), ["user", "assistant", "user"]);
  assert.ok(String(actual.at(-1)?.content).endsWith(question));
  assert.deepEqual(subagentMessages({ ...invocation }), [{ role: "user", content: question }]);
  for (const privateField of [profile.memorySummary, profile.soulSummary, ...profile.secretGrants]) {
    assert.ok(!JSON.stringify(actual).includes(privateField));
  }
});

test("seeded context budgets keep the entire current Unicode question and a contiguous suffix of whole pairs", () => {
  const rng = seeded(MAX_SUBAGENT_TASK_CHARS);
  const glyphs = ["行", "𠮷", "x", "\n", "\"", "\\"];
  const makeText = (tag: string, budget: number) => {
    const glyph = glyphs[rng(glyphs.length)]!;
    return tag + glyph.repeat(rng(Math.floor((budget - tag.length) / glyph.length) + 1));
  };
  for (let trial = 0; trial < PROJECT_BOT_LIMITS.maxHandoverMessages; trial++) {
    const current = makeText("Q:" + trial, MAX_SUBAGENT_TASK_CHARS);
    const pairs = Array.from({ length: 1 + rng(PROJECT_BOT_LIMITS.maxBots) }, (_, i) => ({
      question: makeText("问:" + i, PROJECT_BOT_LIMITS.maxSummaryChars),
      answer: makeText("答:" + i, PROJECT_BOT_LIMITS.maxSummaryChars),
    }));
    const invocation = job(current);
    bindDirectContext(invocation, profile, current, [...pairs].reverse());
    const actual = [...subagentMessages(invocation)];
    const last = actual.pop()!;
    assert.equal(last.role, "user");
    assert.ok(String(last.content).endsWith(current));
    const retained = actual.length / 2;
    assert.ok(Number.isInteger(retained));
    assert.deepEqual(actual, pairs.slice(pairs.length - retained).flatMap(({ question, answer }) =>
      [{ role: "user", content: question }, { role: "assistant", content: answer }]));
    const used = actual.reduce((sum, m) => sum + m.content.length, last.content.length - current.length);
    assert.ok(used <= MAX_SUBAGENT_TASK_CHARS);
    const excluded = pairs.at(-retained - 1);
    if (excluded) assert.ok(used + excluded.question.length + excluded.answer.length > MAX_SUBAGENT_TASK_CHARS);
  }
  const exact = "𠮷".repeat(MAX_SUBAGENT_TASK_CHARS / "𠮷".length);
  assert.equal(directQuestion(exact), exact);
  for (const invalid of [exact + "字", "x\uD800", "\uDC00x", "a\0b", ["x"], null]) {
    assert.throws(() => directQuestion(invalid), { status: 400 });
  }
});

test("restart preserves only answered pairs; unknown, stopped and failed turns never become model memory", async t => {
  const db = new DatabaseSync(":memory:");
  const inputs: Msg[][] = [];
  const unresolved = new Promise<never>(() => {});
  let outcome: "ok" | "failed" | "unknown" = "ok";
  const runtime = () => new ProjectBotRuntime({
    store: new ProjectBotStore(db), collaboration: {
      runner: async job => {
        inputs.push(subagentMessages(job));
        if (outcome === "unknown") return unresolved;
        if (outcome === "failed") throw new Error("transport");
        return { summary: "已核实" };
      },
    },
  });
  const service = runtime();
  t.after(() => { service.collaboration.close(); db.close(); });
  service.createBot(profile);
  const first = service.collaboration;
  const room = first.openDirectRoom(profile.projectId);
  const ask = (text: string) => first.postRoomMessage(room.roomId, text, randomUUID());
  ask("需要保留");
  await setImmediate();
  outcome = "failed";
  ask("失败不得保留");
  await setImmediate();
  outcome = "unknown";
  ask("停止不得保留");
  await setImmediate();
  first.stopRoom(room.roomId);
  ask("中断不得保留");
  await setImmediate();
  first.close();
  outcome = "ok";
  const restarted = runtime().collaboration;
  try {
    const restored = restarted.openDirectRoom(profile.projectId);
    assert.deepEqual(restored.messages.map(m => m.runStatus), ["sent", "answered", "sent", "failed", "sent", "stopped", "sent", "unverified"]);
    restarted.postRoomMessage(restored.roomId, "继续", randomUUID());
    await restarted.bridge.engine.waitForIdle();
    const actual = inputs.at(-1)!;
    assert.deepEqual(actual.slice(0, -1), [{ role: "user", content: "需要保留" }, { role: "assistant", content: "已核实" }]);
    assert.ok(String(actual.at(-1)?.content).endsWith("继续"));
  } finally { restarted.close(); }
});
