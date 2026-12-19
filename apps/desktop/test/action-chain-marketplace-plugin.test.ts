import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ACTION_CHAIN_DESKTOP_BENCHMARK,
  ACTION_CHAIN_PLUGIN_ID,
  ACTION_CHAIN_PLUGIN_PACK,
  actionChainBenchmarkMetrics,
  resolveActionChainPluginState,
  runActionChainBuiltInSelfCheck,
  validateActionChainBackendDraft,
  validatePluginPack,
} from "@herdr-pocket/protocol";
import {
  buildActionChainMarketplaceItem,
  installBuiltInPluginPack,
  isActionChainPlugin,
  pluginStore,
  resolvePluginCardStatusBadge,
  setInstalledPluginEnabled,
  uninstallPlugin,
} from "../src/lib/extensions.ts";
import { runActionChainLiveSelfTest } from "../src/lib/actionChainSelfTest.ts";

describe("Action-Chain Marketplace Plugin Lifecycle, Validation & Self-Test", () => {
  test("built-in pack is schema-valid, optional, and NOT installed by default", () => {
    const v = validatePluginPack(ACTION_CHAIN_PLUGIN_PACK);
    assert.equal(v.ok, true);
    assert.equal(ACTION_CHAIN_PLUGIN_PACK.id, ACTION_CHAIN_PLUGIN_ID);
    assert.equal(ACTION_CHAIN_PLUGIN_PACK.category, "capability");
    assert.equal(ACTION_CHAIN_PLUGIN_PACK.optional, true);

    const defState = resolveActionChainPluginState({
      localInstalled: false,
      enabled: undefined,
      backend: null,
    });
    assert.deepEqual(defState, {
      status: "not_installed",
      installed: false,
      enabled: false,
      label: "未安装",
    });

    const card = buildActionChainMarketplaceItem({ installed: false, enabled: false });
    assert.equal(isActionChainPlugin(card), true);
    assert.deepEqual(resolvePluginCardStatusBadge(card), { tone: "neutral", label: "未安装" });
  });

  test("install -> disable -> enable -> uninstall transitions keep pluginStore and card badge in sync", () => {
    try {
      uninstallPlugin(ACTION_CHAIN_PLUGIN_ID);
      assert.equal(pluginStore.get().installed.some((p) => p.pack.id === ACTION_CHAIN_PLUGIN_ID), false);

      installBuiltInPluginPack(ACTION_CHAIN_PLUGIN_PACK, true);
      assert.equal(pluginStore.get().installed.some((p) => p.pack.id === ACTION_CHAIN_PLUGIN_ID), true);
      assert.deepEqual(
        resolvePluginCardStatusBadge(buildActionChainMarketplaceItem({ installed: true, enabled: true })),
        { tone: "mint", label: "已安装 · 已启用" },
      );

      setInstalledPluginEnabled(ACTION_CHAIN_PLUGIN_ID, false);
      assert.equal(pluginStore.get().installed.find((p) => p.pack.id === ACTION_CHAIN_PLUGIN_ID)?.enabled, false);
      assert.deepEqual(
        resolvePluginCardStatusBadge(buildActionChainMarketplaceItem({ installed: true, enabled: false })),
        { tone: "neutral", label: "已停用" },
      );

      uninstallPlugin(ACTION_CHAIN_PLUGIN_ID);
      assert.equal(pluginStore.get().installed.some((p) => p.pack.id === ACTION_CHAIN_PLUGIN_ID), false);
      assert.equal(
        resolveActionChainPluginState({ localInstalled: false, enabled: false, backend: null }).status,
        "not_installed",
      );
    } finally {
      uninstallPlugin(ACTION_CHAIN_PLUGIN_ID);
    }
  });

  test("model & protocol draft validator rejects embedded credentials, bad schemes, and raw secrets", () => {
    const badCreds = validateActionChainBackendDraft({
      provider: "systemone",
      model: "ui-4b",
      baseUrl: "https://alice:topsecret@decision.example.com/v1",
      apiKeyEnv: "DECISION_API_KEY",
    });
    assert.equal(badCreds.ok, false);
    if (!badCreds.ok) assert.equal(badCreds.field, "baseUrl");

    const badScheme = validateActionChainBackendDraft({
      provider: "openai_json",
      model: "gpt-4.1-mini",
      baseUrl: "file:///etc/passwd",
      apiKeyEnv: "",
    });
    assert.equal(badScheme.ok, false);
    if (!badScheme.ok) assert.equal(badScheme.field, "baseUrl");

    const rawSecret = validateActionChainBackendDraft({
      provider: "gemini_decisions",
      model: "gemini-2.5-flash",
      baseUrl: "https://decision.example.com",
      apiKeyEnv: "sk-live-secret-token",
    });
    assert.equal(rawSecret.ok, false);
    if (!rawSecret.ok) assert.equal(rawSecret.field, "apiKeyEnv");

    const valid = validateActionChainBackendDraft(
      {
        provider: "openai_json",
        model: "  ui-decision-4b  ",
        baseUrl: "https://decision.example.com/v1/",
        apiKeyEnv: "DECISION_API_KEY",
      },
      { provider: "systemone", bypassProxy: true },
    );
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.backend.provider, "openai_json");
      assert.equal(valid.backend.model, "ui-decision-4b");
      assert.equal(valid.backend.baseUrl, "https://decision.example.com/v1");
      assert.equal(valid.backend.apiKeyEnv, "DECISION_API_KEY");
      assert.equal(valid.backend.bypassProxy, true);
    }
  });

  test("built-in D01-D12 benchmark catalog & live self-test run safely without hijacking input", async () => {
    assert.equal(ACTION_CHAIN_DESKTOP_BENCHMARK.length, 12);
    assert.equal(ACTION_CHAIN_DESKTOP_BENCHMARK[0]?.id, "D01");
    assert.equal(ACTION_CHAIN_DESKTOP_BENCHMARK[11]?.id, "D12");

    const metrics = actionChainBenchmarkMetrics();
    assert.equal(metrics.length, 4);
    assert.equal(metrics[0]?.value, "12/12");

    const builtIn = runActionChainBuiltInSelfCheck();
    assert.equal(builtIn.length, 5);
    assert.equal(builtIn.every((c) => c.ok), true);

    const report = await runActionChainLiveSelfTest(
      {
        provider: "systemone",
        model: "decision-4b",
        baseUrl: "https://decision.example.com/v1",
        apiKeyEnv: "DECISION_API_KEY",
      },
      null,
      {
        server: "https://pocket.example.com",
        link: "online",
        host: { id: "host-1", name: "demo-mac", online: true },
        probeHostInfo: async () => ({ name: "demo-mac", platform: "darwin", version: "0.3.42" }),
        probeEndpoint: async () => ({ reachable: true, status: 200, note: "服务地址可达（HTTP 200，12ms）" }),
      },
    );
    assert.equal(report.items.length, 4);
    assert.equal(report.items.every((it) => it.tone === "pass"), true);

    const invalidReport = await runActionChainLiveSelfTest(
      {
        provider: "systemone",
        model: "",
        baseUrl: "https://user:pass@decision.example.com",
        apiKeyEnv: "",
      },
      null,
      { server: "", link: "idle", host: null },
    );
    assert.equal(invalidReport.items.find((it) => it.id === "backend-schema")?.tone, "fail");
    assert.equal(invalidReport.items.find((it) => it.id === "builtin-safety-schema")?.tone, "pass");
  });
});
