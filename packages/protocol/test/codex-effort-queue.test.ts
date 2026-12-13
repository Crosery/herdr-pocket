import test from "node:test";
import assert from "node:assert/strict";
import {
  codexSwitchTarget,
  matchesSwitchTarget,
  runQueuedCodexSwitch,
  type Agent,
  type RpcResult,
} from "../src/index.ts";

const model = "demo/gpt-6.3-astra";
const agent = {
  key: "host/hc:pane",
  deviceId: "host",
  harness: "codex",
  programPid: 17,
  sessionKey: "codex:one",
  model,
  thinkingLevel: "xhigh",
} as Agent;
const target = codexSwitchTarget(agent);
const request = { agentKey: agent.key, target, thinkingLevel: "persistent" };
const observed: RpcResult<"agent.setModel"> = {
  ok: true,
  application: "observed",
  currentModel: model,
  currentThinking: "persistent",
};

test("queued Codex effort remains tied to the original process, thread, reset boundary and provider", () => {
  assert.ok(target);
  assert.equal(matchesSwitchTarget(target, agent), true);
  for (const patch of [
    { programPid: 99 },
    { sessionKey: "codex:two" },
    { sessionClearedAt: 200 },
    { model: model.slice(5) },
    { model: model + "-fast" },
  ]) {
    assert.equal(matchesSwitchTarget(target, { ...agent, ...patch }), false);
  }
  assert.equal(codexSwitchTarget({ ...agent, harness: "claude" }), undefined);
});

test("only exact acknowledgement may release a dependent prompt, never an echoed request, refusal or disconnect", async () => {
  for (const result of [
    observed,
    { ...observed, application: "submitted" as const },
    { ...observed, currentThinking: "xhigh" },
    { ...observed, currentModel: model.slice(5) },
    undefined,
  ]) {
    let reads = 0;
    const error = await runQueuedCodexSwitch(
      request,
      async (p) => {
        assert.equal(p.modelId, undefined);
        assert.deepEqual(p.target, target);
        assert.equal(p.thinkingLevel, "persistent");
        if (!result) throw Error("offline");
        return result;
      },
      async () => {
        reads++;
      },
    );
    assert.equal(Boolean(error), result !== observed);
    assert.equal(reads, result === observed ? 0 : 1);
  }
});

test("ordinary submissions wait during an idle switch and after failure", async () => {
  const { shouldQueueChatPrompt } = await import("../src/index.ts");
  for (const patch of [{}, { applying: true }, { failure: "offline" }])
    assert.ok(shouldQueueChatPrompt(false, { target, ...patch }));
  assert.equal(shouldQueueChatPrompt(false, undefined), false);
  assert.ok(shouldQueueChatPrompt(true, undefined));
});
