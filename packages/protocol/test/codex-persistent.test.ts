import assert from "node:assert/strict";
import test from "node:test";
import * as protocol from "../src/index.ts";

const id = "gpt-6.3-astra";
const levels = ["low", "medium", "high", "xhigh", "max", "ultra"];
const full = [...levels, "persistent"];
const model = (id: string, thinkingLevels?: string[]) => ({
  id,
  label: id,
  source: "catalog" as const,
  thinkingLevels,
});

test("Codex persistent is an explicit effort in commands, suffixes and localized summaries", () => {
  for (const cmd of ["/model persistent", "/effort PERSISTENT", "/reasoning-effort persistent"]) {
    assert.deepEqual(protocol.parseModelSwitchText(cmd), { thinking: "persistent" });
  }
  assert.equal(protocol.stripModelEffortSuffix(`${id}:persistent`), id);
  assert.equal(protocol.formatModelSwitchSummary({ thinking: "persistent" }), "已切换思考等级为 持续模式");
  assert.equal(protocol.formatEffortLabel("persistent", true), "持续");
  assert.equal(protocol.formatEffortLabel("persistent"), "持续模式");
  assert.equal(protocol.formatEffortLabel("ultra"), "极致");
  assert.equal(protocol.formatEffortLabel("max"), "最大");
});

test("Codex never interpolates into or out of persistent as a neighbouring rank", () => {
  assert.equal(protocol.clampThinkingLevel(levels, "persistent"), undefined);
  assert.equal(protocol.clampThinkingLevel(["max", "persistent"], "ultra"), "max");
  assert.equal(protocol.clampThinkingLevel(["persistent"], "xhigh"), undefined);
  assert.equal(protocol.clampThinkingLevel(["persistent"]), undefined);
  assert.equal(protocol.clampThinkingLevel(full, "persistent"), "persistent");
  assert.equal(protocol.clampThinkingLevel(levels, "high", `${id}:persistent`), undefined);
});

test("only an exact Codex GPT catalog entry or its current list offers persistent", () => {
  const catalog = {
    harness: "codex",
    currentModel: id,
    thinkingLevels: full,
    models: [
      model(id),
      model(`one/${id}`, full),
      model(`two/${id}`, levels),
      model(`${id}-fast`, levels.slice(0, 5)),
    ],
  };
  assert.deepEqual(protocol.resolveThinkingLevelsForModel(catalog), full);
  assert.deepEqual(protocol.resolveThinkingLevelsForModel(catalog, `one/${id}`), full);
  for (const target of [`two/${id}`, `${id}-fast`, "gpt-6.2-astra", `other/${id}`, "gpt-6.2-sol"]) {
    assert.ok(!protocol.resolveThinkingLevelsForModel(catalog, target).includes("persistent"));
  }
  const single = { harness: "codex", models: [model(`one/${id}`, full)] };
  assert.ok(!protocol.resolveThinkingLevelsForModel(single, id).includes("persistent"));
  assert.ok(
    !protocol.resolveThinkingLevelsForModel({ ...single, harness: "omp" }, `one/${id}`).includes("persistent"),
  );
  assert.ok(
    !protocol
      .resolveThinkingLevelsForModel({ harness: "codex", models: [model("other", full)] }, "other")
      .includes("persistent"),
  );
  assert.ok(!protocol.inferModelThinkingLevels("codex", id).includes("persistent"));
});

test("an actual active Codex effort survives missing capability metadata without inventing a model", () => {
  for (const currentModel of [id, `one/${id}`, undefined]) {
    const active = protocol.inferAgentModelAndThinking("codex", currentModel, { thinkingLevel: "persistent" });
    assert.equal(active.currentThinking, "persistent");
    assert.equal(active.currentModel, currentModel);
  }
  const fallback = protocol.applyTerminalModelFallback(
    { harness: "codex", canSwitch: true, models: [] },
    "codex",
    "GPT-6.3 Astra persistent · ~/work",
  );
  assert.equal(fallback.currentThinking, "persistent");
  assert.equal(
    protocol.parseTerminalModelAndThinking("codex", "• Model changed to one/gpt-6.3-astra persistent")
      .currentThinking,
    "persistent",
  );
});

test("only the matching observed Codex selection confirms the switch", () => {
  const target = { modelId: `one/${id}`, thinkingLevel: "persistent" };
  const ok = { application: "observed" as const, currentModel: target.modelId, currentThinking: "persistent" };
  assert.equal(protocol.isModelSwitchConfirmed(target, ok), true);
  for (const patch of [
    { application: "submitted" as const },
    { application: undefined },
    { currentThinking: "ultra" },
    { currentThinking: undefined },
    { currentModel: id },
    { currentModel: `two/${id}` },
    { currentModel: `one/${id}-fast` },
  ]) {
    assert.equal(protocol.isModelSwitchConfirmed(target, { ...ok, ...patch }), false);
  }
});

test("Codex terminal fallback does not apply a previous provider effort to a different active model", () => {
  const currentModel = `two/${id}`;
  const base = { harness: "codex", canSwitch: true, currentModel, models: [model(currentModel, full)] };
  for (const previous of [id, `one/${id}`, `${currentModel}-fast`]) {
    const next = protocol.applyTerminalModelFallback(base, "codex", `• Model changed to ${previous} persistent`);
    assert.equal(next.currentThinking, undefined);
  }
});

test("queue merge validates the exact target, in both orders and across providers", () => {
  const catalog = {
    harness: "codex",
    currentModel: id,
    models: [
      model(id, full),
      model(`one/${id}`, full),
      model(`two/${id}`, levels),
      model(`${id}-fast`, levels.slice(0, 5)),
    ],
  };
  for (const modelId of [`two/${id}`, `${id}-fast`, `unknown/${id}`]) {
    assert.equal(protocol.mergeQueuedModelSwitch({ modelId }, { thinkingLevel: "persistent" }, catalog), null);
    assert.equal(
      protocol.mergeQueuedModelSwitch({ thinkingLevel: "persistent" }, { modelId }, catalog)?.thinkingLevel,
      undefined,
    );
    assert.equal(
      protocol.mergeQueuedModelSwitch({ modelId }, { thinkingLevel: "high" }, catalog)?.thinkingLevel,
      "high",
    );
  }
  assert.equal(
    protocol.mergeQueuedModelSwitch({ modelId: `one/${id}` }, { thinkingLevel: "persistent" }, catalog)
      ?.thinkingLevel,
    "persistent",
  );
});
