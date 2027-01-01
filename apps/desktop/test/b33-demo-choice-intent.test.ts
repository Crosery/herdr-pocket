import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { applyDemoTerminalKeys } from "../src/lib/mockDemoReplies.ts";

// The demo's first option rejects stale tokens, not the proposed policy.
const strategies = [
  "严格校验 state 并拒绝旧令牌 (Recommended)",
  "Validate state and reject obsolete tokens",
];
const grace = "开启 7 天兼容过渡期";
const refusal = "否，先保留现状";

function choose(labels: string[], keys: string[], guided = false) {
  const agent: Agent = {
    key: "demo/hc:callback", deviceId: "demo", localId: "callback", source: "hc",
    harness: "claude-code", title: "登录回调", isShell: false, sessionKey: "demo:callback",
    status: "blocked", statusKind: "question", statusSince: 0, updatedAt: 0,
    interaction: {
      kind: "question", source: "terminal", prompt: "请选择 OAuth state 校验策略", multiSelect: false,
      choices: labels.map((label, index) => ({ key: String(index + 1), label, selected: index === 0 })),
    },
  };
  const executed: string[] = [];
  const result = applyDemoTerminalKeys({
    agent, keys, nowTs: agent.updatedAt + 1,
    events: [{
      kind: "tool_call", id: "callback-question", call_id: "callback", name: "ask_question",
      session: agent.sessionKey!, ts: agent.updatedAt, input: { options: labels },
    }],
    choiceReply: (_, key) => {
      executed.push(key);
      return guided ? "已启用严格校验" : undefined;
    },
  });
  assert.ok(result);
  assert.equal(result.nextAgent.interaction, undefined);
  const note = result.nextAgent.statusNote;
  assert.ok(note);
  const reply = result.appendedEvents.at(-1);
  assert.ok(reply?.kind === "assistant_message");
  assert.equal(reply.text, note);
  assert.equal(reply.session, agent.sessionKey);
  assert.ok(result.terminalLines.includes(note));
  assert.ok(result.rawOutput.includes(note));
  return { result, note, executed };
}

test("演示选择：方案中的「拒绝旧令牌」和 reject 不是用户拒绝，数字键与回车均确认执行", () => {
  for (const label of strategies) {
    for (const keys of [["1"], ["enter"]]) {
      const { result, note, executed } = choose([label, grace], keys, keys.includes("enter"));
      assert.equal(result.nextAgent.status, "done", label);
      assert.deepEqual(executed, ["1"]);
      assert.doesNotMatch(note, /保留现状|未执行|未改动/);
      if (keys.includes("enter")) assert.equal(note, "已启用严格校验");
      else assert.ok(note.includes(label.split(" (Recommended)")[0]!));
      const answer = result.appendedEvents[0];
      assert.ok(answer?.kind === "tool_result");
      assert.equal(answer.call_id, "callback");
      assert.equal(answer.output, note);
    }
  }
});

test("演示选择：显式拒绝和 n 命中真正的否定选项，不能把正文带拒绝的方案当作否定项", () => {
  const denied = choose(["拒绝", grace], ["enter"], true);
  assert.equal(denied.result.nextAgent.status, "idle");
  assert.deepEqual(denied.executed, []);
  assert.match(denied.note, /未执行|未改动|保留现状/);
  for (const label of strategies) {
    for (const keys of [["2"], ["down", "enter"], ["n"], ["reject"]]) {
      const { result, note, executed } = choose([label, refusal], keys, true);
      assert.equal(result.nextAgent.status, "idle");
      assert.deepEqual(executed, []);
      assert.ok(note.includes(refusal));
      assert.doesNotMatch(note, /旧令牌|obsolete tokens/);
    }
  }
});

test("演示选择：没有否定选项时 n 仍表示不执行，不得冒充选择了任何迁移策略", () => {
  for (const label of strategies) {
    const { result, note, executed } = choose([label, grace], ["n"], true);
    assert.equal(result.nextAgent.status, "idle");
    assert.deepEqual(executed, []);
    assert.match(note, /未执行|未改动|保留现状/);
    assert.doesNotMatch(note, /旧令牌|obsolete tokens|兼容过渡期/);
  }
});
