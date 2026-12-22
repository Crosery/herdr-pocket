import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import {
  isSafeIdempotentReadRpc,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  SAFE_IDEMPOTENT_READ_RPCS,
  type AssistantAction,
  type LaunchOption,
  type RpcMethods,
} from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

test("protocol contract: agent.create params/result, LaunchOption, harness.models, and AssistantAction support model & effort", () => {
  // Compile-time + runtime shape verification for agent.create model & effort telemetry
  const createParams: RpcMethods["agent.create"]["params"] = {
    launcher: "antigravity",
    folder: "/workspace/demo",
    task: "Run smoke checks",
    model: "Gemini Helium",
    effort: "high",
  };
  assert.equal(createParams.model, "Gemini Helium");
  assert.equal(createParams.effort, "high");

  const createResults: Array<RpcMethods["agent.create"]["result"]> = [
    {
      agent: "dev-1/hc:t1",
      space: "sp1",
      tab: "tb1",
      terminal: "t1",
      task: "typed",
      requestedModel: "Gemini Helium",
      resolvedModel: "gemini-helium",
      requestedEffort: "high",
      resolvedEffort: "high",
      modelApplied: "argv",
    },
    {
      agent: "dev-1/hc:t2",
      space: "sp1",
      terminal: "t2",
      requestedModel: "deepseek-reasoner",
      resolvedModel: "deepseek-reasoner",
      modelApplied: "switched",
      modelNote: "已通过终端模型选择器提交",
    },
    {
      agent: "dev-1/hc:t3",
      space: "sp1",
      terminal: "t3",
      requestedModel: "gemini-helium",
      modelApplied: "unsupported",
      modelNote: "普通终端不支持指定模型或思考等级",
    },
    {
      agent: "dev-1/hc:t4",
      space: "sp1",
      terminal: "t4",
      requestedModel: "gemini-helium",
      modelApplied: "failed",
      modelNote: "程序启动后停在登录提示",
    },
  ];
  assert.deepEqual(
    createResults.map((r) => r.modelApplied),
    ["argv", "switched", "unsupported", "failed"],
  );

  // LaunchOption optional cached discovery fields
  const opt: LaunchOption = {
    id: "antigravity",
    label: "Antigravity",
    takesTask: false,
    supportsLaunchModel: true,
    supportsLaunchEffort: true,
    models: [
      { id: "gemini-helium", label: "Gemini Helium", thinkingLevels: ["low", "medium", "high", "xhigh"] },
    ],
  };
  assert.equal(opt.supportsLaunchModel, true);
  assert.equal(opt.supportsLaunchEffort, true);
  assert.equal(opt.models?.[0]?.id, "gemini-helium");

  // harness.models RPC contract + SAFE_IDEMPOTENT_READ_RPCS parity
  const hmParams: RpcMethods["harness.models"]["params"] = { launcher: "antigravity", refresh: false };
  const hmResult: RpcMethods["harness.models"]["result"] = {
    launcher: "antigravity",
    supportsLaunchModel: true,
    supportsLaunchEffort: true,
    models: [{ id: "gemini-helium", label: "Gemini Helium", thinkingLevels: ["low", "medium", "high", "xhigh"] }],
  };
  assert.equal(hmParams.launcher, "antigravity");
  assert.equal(hmResult.models.length, 1);
  assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has("harness.models"), true);
  assert.equal(isSafeIdempotentReadRpc("harness.models"), true);

  // AssistantAction supports set_model kind plus model/effort fields
  const switchAction: AssistantAction = {
    id: "act_001",
    kind: "set_model",
    agent: "dev-1/hc:t1",
    device: "dev-1",
    model: "gemini-4-carbon",
    effort: "medium",
    summary: "将「调研任务」切换到 gemini-4-carbon（medium）",
    state: "pending",
    createdAt: 1_700_000_000_000,
  };
  assert.equal(switchAction.kind, "set_model");
  assert.equal(switchAction.model, "gemini-4-carbon");
  assert.equal(switchAction.effort, "medium");
});

test("protocol contract: OFFICIAL_ASSISTANT_PLUGIN_CATALOG herdr tools match manifest.json, herdr/index.ts, and plugins/registry.ts", async () => {
  const catalogHerdr = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((p) => p.id === "herdr");
  assert.ok(catalogHerdr, "expected herdr entry in OFFICIAL_ASSISTANT_PLUGIN_CATALOG");
  assert.ok(catalogHerdr.tools.includes("list_agent_models"), "herdr catalog must expose list_agent_models");
  assert.ok(catalogHerdr.tools.includes("set_agent_model"), "herdr catalog must expose set_agent_model");

  const manifestJson = JSON.parse(
    readFileSync(join(repoRoot, "plugins/assistant/herdr/manifest.json"), "utf8"),
  ) as { tools: string[] };
  const herdrIndex = (await import(pathToFileURL(join(repoRoot, "plugins/assistant/herdr/index.ts")).href)) as {
    manifest: { tools: string[] };
    default: { tools: string[] };
  };
  const registry = (await import(pathToFileURL(join(repoRoot, "plugins/registry.ts")).href)) as {
    HERDR_PLUGIN_TOOLS: Set<string>;
  };

  assert.deepEqual([...catalogHerdr.tools], manifestJson.tools);
  assert.deepEqual(herdrIndex.manifest.tools, manifestJson.tools);
  assert.deepEqual(herdrIndex.default.tools, manifestJson.tools);
  assert.deepEqual([...registry.HERDR_PLUGIN_TOOLS], manifestJson.tools);
});
