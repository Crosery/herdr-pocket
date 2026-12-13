import test from "node:test";
import assert from "node:assert/strict";
import type { Agent } from "@herdr-pocket/protocol";
import {
  getInitialAgentModelsSeed,
  seedModelCatalogCacheForTest,
  computeAutoAgentModelMeta,
  fetchAgentModelsWithFallback,
} from "../src/lib/modelCatalogClient.ts";

const model = "demo/gpt-6.3-astra";
const agent = {
  key: "demo/hc:t1",
  localId: "t1",
  deviceId: "demo",
  harness: "codex",
  source: "hc",
  status: "working",
  sessionKey: "codex:demo",
  programPid: 10,
  model,
} as Agent;
test("first paint follows explicit live effort exactly and never reuses an old process or cleared conversation", () => {
  for (const lvl of ["max", "ultra", "persistent"]) {
    const meta = computeAutoAgentModelMeta({ ...agent, thinkingLevel: lvl }, {});
    assert.equal(meta.currentModel, model);
    assert.equal(meta.currentThinking, lvl);
  }
  for (const changed of [
    { programPid: 20 },
    { sessionClearedAt: 123 },
    { sessionKey: "codex:new" },
    { deviceId: "second" },
  ]) {
    seedModelCatalogCacheForTest(agent, {
      currentModel: model,
      currentThinking: "persistent",
      harness: "codex",
      models: [],
      canSwitch: true,
    });
    assert.equal(getInitialAgentModelsSeed({ ...agent, ...changed }, []).currentThinking, undefined);
  }
});

test("a legacy incomplete RPC selection can recover the split footer on readback", async () => {
  const res = await fetchAgentModelsWithFallback({ ...agent, model: "gpt-6.3" }, [], {
    deps: {
      isTauri: () => false,
      rpcCall: async () => ({ harness: "codex", models: [], currentModel: "gpt-6.3", canSwitch: true }),
      readTerminal: async () => "GPT-6.3 Astra · demo persistent · ~/work",
    },
  });
  assert.equal(res.currentModel, model);
  assert.equal(res.currentThinking, "persistent");
});

test("desktop readback uses the Fast variant instead of displaying Fast as the effort", async () => {
  for (const [name, slug] of [
    ["6.3 Astra", "6.3-astra"],
    ["6.2 Sol", "6.2-sol"],
  ]) {
    const family = `gpt-${slug.split("-")[0]}`;
    const result = await fetchAgentModelsWithFallback({ ...agent, model: family }, [], {
      deps: {
        isTauri: () => false,
        rpcCall: async () => ({ harness: "codex", models: [], currentModel: family, canSwitch: true }),
        readTerminal: async () => `GPT-${name} (Fast) · demo max · ~/work · title`,
      },
    });
    assert.equal(result.currentModel, `demo/gpt-${slug}-fast`);
    assert.equal(result.currentThinking, "max");
  }
});
