import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, AgentModelsResult } from "@herdr-pocket/protocol";
import {
  computeAutoAgentModelMeta,
  getInitialAgentModelsSeed,
  patchCachedAgentModelMeta,
  seedModelCatalogCacheForTest,
} from "../src/lib/modelCatalogClient.ts";

const model = "demo/gpt-6.3-astra";
const levels = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const agent = { key: "demo/hc:t1", model, harness: "codex", source: "hc", thinkingLevel: "persistent" } as Agent;
const fetched: AgentModelsResult = {
  harness: "codex",
  canSwitch: true,
  currentModel: model,
  currentThinking: "persistent",
  thinkingLevels: levels,
  models: [
    { id: model, label: model, source: "current", thinkingLevels: levels },
    { id: `${model}-fast`, label: "Fast", source: "catalog", thinkingLevels: levels.slice(0, 5) },
  ],
};

test("a confirmed Codex switch never lends the old model’s capability to an unknown sibling in cache", () => {
  seedModelCatalogCacheForTest(agent, fetched);
  patchCachedAgentModelMeta(agent.key, { currentModel: "gpt-6.2-sol" });
  const next = getInitialAgentModelsSeed(agent);
  assert.equal(next.currentThinking, undefined);
  assert.ok(!next.thinkingLevels?.includes("persistent"));
  patchCachedAgentModelMeta(agent.key, { currentModel: model, currentThinking: "ultra" });
  assert.equal(getInitialAgentModelsSeed(agent).currentThinking, "ultra");
});

test("the composer and model list preserve active persistent but never carry it into fast", () => {
  const active = computeAutoAgentModelMeta(agent, {
    fetched: { ...fetched, models: [], thinkingLevels: undefined },
  });
  assert.equal(active.currentThinking, "persistent");
  const next = computeAutoAgentModelMeta(agent, { fetched, override: { currentModel: `${model}-fast` } });
  assert.equal(next.currentThinking, undefined);
  assert.ok(!next.thinkingLevels?.includes("persistent"));
});

test("a queued persistent choice is not transferred to another model", async () => {
  const { schedulePendingModelSwitch, cancelPendingModelSwitch } = await import("../src/lib/chatQueue.ts");
  try {
    schedulePendingModelSwitch(agent, { thinkingLevel: "persistent" });
    const next = schedulePendingModelSwitch(agent, { modelId: "gpt-6.2-astra" });
    assert.equal(next?.thinkingLevel, undefined);
    assert.doesNotMatch(next!.label, /persistent|持续/);
    schedulePendingModelSwitch(agent, { modelId: model });
    const back = schedulePendingModelSwitch(agent, { thinkingLevel: "persistent" });
    assert.equal(back?.modelId, model);
    assert.match(back!.label, /持续模式/);
  } finally {
    cancelPendingModelSwitch(agent.key);
  }
});

test("queueing Fast first rejects a later persistent click without losing Fast", async () => {
  const { schedulePendingModelSwitch, cancelPendingModelSwitch, chatQueueStore } = await import(
    "../src/lib/chatQueue.ts"
  );
  try {
    const pending = schedulePendingModelSwitch(agent, { modelId: `${model}-fast` });
    assert.equal(schedulePendingModelSwitch(agent, { thinkingLevel: "persistent" }), null);
    assert.deepEqual(chatQueueStore.get().pendingSwitchByAgent[agent.key], pending);
    assert.equal(schedulePendingModelSwitch(agent, { thinkingLevel: "high" })?.modelId, `${model}-fast`);
  } finally {
    cancelPendingModelSwitch(agent.key);
  }
});

test("switching between two persistent-capable providers clears the old active mark in every cache path", () => {
  const other = `second/${model.split("/")[1]}`;
  const models = [
    ...fetched.models,
    { id: other, label: other, source: "catalog" as const, thinkingLevels: levels },
  ];
  seedModelCatalogCacheForTest(agent, { ...fetched, models });
  patchCachedAgentModelMeta(agent.key, { currentModel: other });
  const next = getInitialAgentModelsSeed(agent);
  assert.deepEqual(next.thinkingLevels, levels);
  assert.equal(next.currentThinking, undefined);
  const pending = computeAutoAgentModelMeta(agent, { override: { currentModel: other } });
  assert.ok(!pending.thinkingLevels?.includes("persistent"));
});
