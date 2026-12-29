/**
 * Regression test: unifying pre-existing 「社交账号 → 飞书」 connectors with T-072 Feishu scenario
 * bindings (zero duplicate concept, zero forced re-scan for existing Feishu users).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { FeishuConnectorSecret } from "../src/assistant/configstore.ts";
import { FeishuBindingStore } from "../src/assistant/feishuBindingStore.ts";
import { FeishuBridgeManager } from "../src/assistant/feishuBridge.ts";
import { FeishuScenarioCoordinator } from "../src/assistant/feishuScenario.ts";
import { SocialProvisioner } from "../src/assistant/socialProvision.ts";

describe("T-072 existing Feishu social connector unification", () => {
  test("listBindingsAndPolicies automatically backfills existing enabled Feishu connectors as active main bindings without re-scanning", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-feishu-legacy-"));
    const dbPath = join(dir, "feishu.db");
    const store = new FeishuBindingStore(dbPath);
    const secrets = new Map<string, FeishuConnectorSecret>([
      [
        "feishu_existing_1",
        {
          kind: "feishu",
          region: "feishu",
          appId: "cli_legacy00000001",
          appSecret: "sec_legacy_1",
          botName: "我的原飞书助理",
          botOpenId: "ou_legacy_bot_1",
        },
      ],
      [
        "feishu_disabled_2",
        {
          kind: "feishu",
          region: "feishu",
          appId: "cli_legacy00000002",
          appSecret: "sec_legacy_2",
          botName: "停用的飞书助理",
        },
      ],
    ]);

    const bridge = new FeishuBridgeManager({
      getSecret: (id) => secrets.get(id) ?? null,
      saveSecret: (id, secret) => { secrets.set(id, secret); },
      askAssistant: async () => "ok",
    });
    const provisioner = new SocialProvisioner({
      onConnected: async (p) => ({
        id: "conn_saved", kind: p.kind, role: "im", label: p.label, enabled: true,
      }),
    });

    const coordinator = new FeishuScenarioCoordinator({
      store,
      feishuBridge: bridge,
      socialProvisioner: provisioner,
      getConnectorSecret: (id) => secrets.get(id) ?? null,
      saveConnectorSecret: () => {},
      listConfiguredFeishuConnectors: () => [
        { id: "feishu_existing_1", label: "我的原飞书助理", botName: "我的原飞书助理", region: "feishu", enabled: true },
        { id: "feishu_disabled_2", label: "停用的飞书助理", region: "feishu", enabled: false },
      ],
      getMainAssistantInfo: () => ({ name: "小羊" }),
      updateMainAssistantName: () => {},
      getProjectBot: () => null,
      getProjectBotGenerationUid: () => null,
      updateProjectBotName: () => {},
      resolveArbiterLlm: () => null,
    });

    try {
      // First read automatically backfills only enabled existing Feishu connector into active main binding.
      const first = coordinator.listBindingsAndPolicies();
      assert.equal(first.bindings.length, 1);
      assert.equal(first.bindings[0]!.connectorId, "feishu_existing_1");
      assert.equal(first.bindings[0]!.targetKind, "main");
      assert.equal(first.bindings[0]!.feishuName, "我的原飞书助理");
      assert.equal(first.bindings[0]!.defaultScenario, "owner_dm");
      assert.equal(first.bindings[0]!.pureLlmReplyEnabled, false);
      assert.equal(first.bindings[0]!.botToBotThreadEnabled, false);
      assert.equal(first.bindings[0]!.status, "active");

      // Idempotent on subsequent reads (zero duplicate rows).
      const second = coordinator.listBindingsAndPolicies();
      assert.equal(second.bindings.length, 1);
      assert.equal(second.bindings[0]!.bindingId, first.bindings[0]!.bindingId);
    } finally {
      coordinator.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
