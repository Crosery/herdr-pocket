import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import {
  ACTION_CHAIN_PLUGIN_ID,
  ACTION_CHAIN_PLUGIN_PACK,
  resolveActionChainPluginState,
  validateActionChainBackendDraft,
  validatePluginPack,
} from "../../../packages/protocol/src/index.ts";

const SETTINGS_URL = new URL("../src/app/(tabs)/settings.tsx", import.meta.url);
const PLUGINS_SCREEN_URL = new URL("../src/app/assistant-config/plugins.tsx", import.meta.url);
const EXTENSIONS_LIB_URL = new URL("../src/lib/extensions.ts", import.meta.url);

describe("Mobile Action-Chain Marketplace Parity", () => {
  test("settings.tsx removes Action-Chain from 实验室 section", () => {
    const src = readFileSync(SETTINGS_URL, "utf8");
    assert.equal(src.includes("ActionChainExperimentalRow"), false, "实验室 must no longer render ActionChainExperimentalRow");
    assert.equal(src.includes("行动链快决策插件（实验性）"), false, "experimental Action-Chain copy must be removed from settings.tsx");
  });

  test("Mobile 扩展市场 exposes installable & model-configurable Action-Chain plugin", () => {
    const pluginsSrc = readFileSync(PLUGINS_SCREEN_URL, "utf8");
    const extSrc = readFileSync(EXTENSIONS_LIB_URL, "utf8");

    assert.match(extSrc, /MOBILE_BUILTIN_ACTION_CHAIN_PACK/);
    assert.match(extSrc, /export function isActionChainPlugin/);

    assert.match(pluginsSrc, /MOBILE_BUILTIN_ACTION_CHAIN_PACK/);
    assert.match(pluginsSrc, /updateActionChainSettings/);
    assert.match(pluginsSrc, /mobile-action-chain-settings-btn/);
    assert.match(pluginsSrc, /决策模型与协议设置/);
    assert.match(pluginsSrc, /桌面安全与自检/);
    assert.match(pluginsSrc, /保存模型参数/);
    assert.equal(/配置/.test(pluginsSrc), false, "Mobile plugins screen must avoid retired client wording");
    assert.match(pluginsSrc, /runActionChainBuiltInSelfCheck/);
    assert.match(pluginsSrc, /PocketSheet/);
  });

  test("shared protocol contract keeps Action-Chain NOT installed by default and validates backend drafts", () => {
    const packCheck = validatePluginPack(ACTION_CHAIN_PLUGIN_PACK);
    assert.equal(packCheck.ok, true);
    assert.equal(ACTION_CHAIN_PLUGIN_PACK.id, ACTION_CHAIN_PLUGIN_ID);

    const defState = resolveActionChainPluginState({
      localInstalled: false,
      enabled: false,
      backend: null,
    });
    assert.equal(defState.installed, false);
    assert.equal(defState.enabled, false);
    assert.equal(defState.label, "未安装");

    const rejected = validateActionChainBackendDraft({
      provider: "openai_json",
      model: "gpt-4.1-mini",
      baseUrl: "https://u:p@decision.example.com",
      apiKeyEnv: "",
    });
    assert.equal(rejected.ok, false);
  });
});
