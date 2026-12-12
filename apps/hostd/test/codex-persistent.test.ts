import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentModels, setAgentModelAndThinking } from "../src/models.ts";
import type { Agent } from "@herdr-pocket/protocol";

const id = "gpt-6.3-astra";
const scoped = `demo/${id}`;
const six = ["low", "medium", "high", "xhigh", "max", "ultra"];
const seven = [...six, "persistent"];
const agent = {
  key: "demo/hc:t1",
  localId: "t1",
  deviceId: "demo",
  source: "hc",
  harness: "codex",
  model: scoped,
  status: "idle",
} as Agent;
function fixture(t: test.TestContext) {
  const homeDir = mkdtempSync(join(tmpdir(), "pocket-effort-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const dir = join(homeDir, ".codex");
  mkdirSync(dir);
  const entry = (slug: string, levels: string[]) => ({
    slug,
    display_name: "GPT-6.3 Astra",
    supported_reasoning_levels: levels.map((effort) => ({ effort })),
  });
  writeFileSync(join(dir, "config.toml"), `model = "${scoped}"\nmodel_catalog_json = "~/.codex/fixture.json"\n`);
  writeFileSync(
    join(dir, "fixture.json"),
    JSON.stringify({
      models: [
        entry(id, seven),
        entry(scoped, seven),
        entry(`${scoped}-fast`, six.slice(0, 5)),
        entry("gpt-6.2-astra", six),
      ],
    }),
  );
  writeFileSync(
    join(dir, "models_cache.json"),
    JSON.stringify({ models: [entry(scoped, six), entry(`${scoped}-fast`, seven)] }),
  );
  return homeDir;
}

test("configured Codex variants win over stale cache and inferred lists, even if config.model came first", async (t) => {
  const homeDir = fixture(t);
  const opts = {
    homeDir,
    readCatalog: async () => [{ id: scoped, label: scoped, source: "catalog" as const, thinkingLevels: six }],
  };
  const result = await getAgentModels({ ...agent, thinkingLevel: "persistent" }, opts);
  assert.deepEqual(result.thinkingLevels, seven);
  assert.deepEqual(result.models[0]?.thinkingLevels, seven);
  assert.equal(result.currentThinking, "persistent");
  const fast = await getAgentModels({ ...agent, model: `${scoped}-fast` }, opts);
  assert.deepEqual(fast.thinkingLevels, six.slice(0, 5));
  const other = await getAgentModels({ ...agent, model: `new/${id}` }, opts);
  assert.equal(other.currentModel, `new/${id}`);
  assert.ok(!other.thinkingLevels?.includes("persistent"));
  const live = await getAgentModels({ ...agent, model: `new/${id}`, thinkingLevel: "persistent" }, opts);
  assert.equal(live.currentThinking, "persistent");
});

function picker(homeDir: string, session = true) {
  let page = 0,
    cursor = 0;
  const keys: string[] = [];
  const screens = [
    ["Select Model and Effort", id, scoped, `${scoped}-fast`],
    ["Select Reasoning Level for GPT-6.3 Astra", "High", "More reasoning…"],
    ["More reasoning", "Max", "Ultra", "Persistent"],
  ];
  return {
    keys,
    transport: {
      homeDir,
      hc: {
        send: async (_addr: string, text: string) => {
          keys.push(text);
        },
        input: async () => assert.fail("no input"),
        snapshotText: async () => {
          const [title, ...rows] = screens[page]!;
          return [
            title,
            ...rows.map((item, i) => `${i === cursor ? "›" : " "} ${i + 1}. ${item}`),
            session ? "enter default · s session · esc back" : "enter default · esc back",
          ].join("\n");
        },
        keys: async (_addr: string, actions: string[]) => {
          for (const key of actions) {
            keys.push(key);
            if (key === "down") cursor++;
            if (key === "enter") {
              page++;
              cursor = 0;
            }
          }
        },
      },
    },
  };
}
test("mock Codex picker selects exact qualified row then Persistent via More and session-only s", async (t) => {
  const { keys, transport } = picker(fixture(t));
  await setAgentModelAndThinking(agent, { thinkingLevel: "persistent" }, transport);
  assert.deepEqual(keys, ["/model", "down", "enter", "down", "enter", "down", "down", "s"]);
});

test("a known unsupported variant is refused before typing and no session shortcut means no global write", async (t) => {
  const { keys, transport } = picker(fixture(t), false);
  await assert.rejects(
    setAgentModelAndThinking({ ...agent, model: `${scoped}-fast` }, { thinkingLevel: "persistent" }, transport),
    /持续模式/,
  );
  assert.deepEqual(keys, []);
  await assert.rejects(setAgentModelAndThinking(agent, { thinkingLevel: "persistent" }, transport), /仅当前会话/);
  assert.deepEqual(keys.slice(-2), ["esc", "esc"]);
  assert.equal(keys.filter((k) => k === "enter").length, 2);
});

test("an absent or ambiguous same-leaf footer is not a provider confirmation", async () => {
  const { reconcilePostSwitchObservedModel } = await import("../src/observedModels.ts");
  const request = {
    requestedModel: scoped,
    previousModel: `other/${id}`,
    requestedThinking: "persistent",
    previousThinking: "ultra",
    exactProvider: true,
  };
  assert.deepEqual(reconcilePostSwitchObservedModel({ ...request, observed: {} }), {});
  assert.deepEqual(
    reconcilePostSwitchObservedModel({
      ...request,
      observed: { currentModel: id, currentThinking: "persistent" },
    }),
    {},
  );
  assert.deepEqual(
    reconcilePostSwitchObservedModel({
      ...request,
      observed: { currentModel: scoped, currentThinking: "persistent" },
    }),
    { currentModel: scoped, currentThinking: "persistent" },
  );
});

test("a model-only override ignores old agent and terminal efforts, even for a supported sibling", async (t) => {
  const homeDir = fixture(t);
  const previous = { ...agent, thinkingLevel: "persistent" };
  for (const currentModelOverride of [`${scoped}-fast`, id, `other/${id}`]) {
    const options = {
      homeDir,
      currentModelOverride,
      readCatalog: async () => [],
      readTerminalTail: async () => `• Model changed to ${scoped} persistent`,
    };
    const result = await getAgentModels(previous, options);
    assert.equal(result.currentModel, currentModelOverride);
    assert.equal(result.currentThinking, undefined);
    assert.equal(result.thinkingLevels?.includes("persistent"), currentModelOverride === id);
    if (currentModelOverride.endsWith("-fast")) assert.deepEqual(result.thinkingLevels, six.slice(0, 5));
    const explicit = await getAgentModels(previous, { ...options, currentThinkingOverride: "high" });
    assert.equal(explicit.currentThinking, "high");
  }
});

test("published Codex snapshots do not combine a fresh model with the old raw effort", async () => {
  const { ObservedModels } = await import("../src/observedModels.ts");
  const raw = { ...agent, thinkingLevel: "persistent" };
  const models = new ObservedModels();
  models.project(raw);
  const fast = `${scoped}-fast`;
  models.observe(raw, { currentModel: fast });
  assert.equal(models.project(raw).model, fast);
  assert.equal(models.project(raw).thinkingLevel, undefined);
  models.observe(raw, { currentModel: fast, currentThinking: "high" });
  assert.equal(models.project(raw).thinkingLevel, "high");
});
