/**
 * T-087 Desktop Feishu Binding Card honesty & room-policy persistence regression test.
 * Verifies:
 * 1. Saving binding settings in live mode performs read-back verification and reports honest error on read-back failure/mismatch.
 * 2. Room policy controls wire `listFeishuGroups` + `upsertFeishuRoomPolicy` with read-back confirmation (zero emoji, zero native controls).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  buildFeishuGroupPermissionSummary,
  buildFeishuRoomPolicyPayload,
  deleteFeishuRoomPolicy,
  fetchFeishuBindings,
  formatFeishuRoomStatusLabel,
  listFeishuGroups,
  resetDemoFeishuBindingsState,
  seedDemoFeishuBindings,
  upsertFeishuRoomPolicy,
  validateFeishuBindingReadBack,
  type FeishuBotIdentityView,
} from "../src/lib/feishuBotBindings.ts";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});

const CARD_SOURCE = readFileSync(resolve(import.meta.dirname, "../src/components/FeishuBotBindingCard.tsx"), "utf8");

describe("T-087 Desktop FeishuBotBindingCard read-back honesty and room policy wiring", () => {
  test("source enforces read-back verification, explicit enable/disable/reset controls, and plain-language copy without jargon", () => {
    assert.match(CARD_SOURCE, /listFeishuGroups/);
    assert.match(CARD_SOURCE, /upsertFeishuRoomPolicy/);
    assert.match(CARD_SOURCE, /deleteFeishuRoomPolicy/);
    assert.match(CARD_SOURCE, /开启本群/);
    assert.match(CARD_SOURCE, /停用本群/);
    assert.match(CARD_SOURCE, /恢复默认/);
    assert.match(CARD_SOURCE, /回读绑定状态失败/);
    assert.match(CARD_SOURCE, /回读校验未通过/);
    assert.match(CARD_SOURCE, /回读校验未一致/);
    assert.doesNotMatch(CARD_SOURCE, /零信任隔离/);
    assert.doesNotMatch(CARD_SOURCE, /<select\b|<input\b[^>]*type=["']checkbox["']|window\.confirm/);
    assert.doesNotMatch(CARD_SOURCE, /\/v1\/assistant\//);
  });

  test("never coerces owner_dm apply into enabled work_group_oncall, renders disabled rooms honestly, and supports room policy reset", async () => {
    const { ToastProvider } = await import("../src/components/PocketUI.tsx");
    const { FeishuBotBindingCard } = await import("../src/components/FeishuBotBindingCard.tsx");
    resetDemoFeishuBindingsState();
    const binding: FeishuBotIdentityView = {
      connectorId: "conn_desk_1",
      bindingId: "fb_desk_1",
      bindingVersion: 1,
      targetKind: "main",
      region: "feishu",
      appIdHint: "cli_1234...0001",
      botOpenId: "ou_desk_bot",
      feishuName: "测试助理",
      assistantName: "测试助理",
      syncStates: ["in_sync"],
      groupMsgCapability: "unknown",
      defaultScenario: "owner_dm",
      pureLlmReplyEnabled: false,
      botToBotThreadEnabled: false,
      maxBotChainDepth: 4,
      status: "active",
    };
    const disabledPol = {
      bindingId: binding.bindingId, roomId: "oc_disabled", roomName: "甲组", scenario: "work_group_oncall" as const,
      pureLlmEnabled: false, allowBotToBotInThread: false, allowInternalConsult: true,
      maxBotChainDepth: 4, cooldownMs: 3000, hourlyMax: 60, enabled: false, updatedAt: Date.now(),
    };
    seedDemoFeishuBindings([binding], [disabledPol]);

    // 1) Pure contract: owner_dm apply_current & disable NEVER produce enabled:true work_group_oncall.
    const applyPriv = buildFeishuRoomPolicyPayload(binding, "apply_current", "甲组");
    assert.equal(applyPriv.enabled, false);
    assert.equal(applyPriv.scenario, "owner_dm");
    assert.equal(formatFeishuRoomStatusLabel(binding, disabledPol), "已单独停用（仅主人私聊）");
    const summary = buildFeishuGroupPermissionSummary(binding, [disabledPol]);
    assert.ok(!summary.detail.includes("零信任隔离"));
    assert.ok(summary.title.includes("仅响应你的私聊"));

    const html = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(FeishuBotBindingCard, {
          targetKind: "main",
          assistantName: "测试助理",
          initialBinding: binding,
          initialRoomPolicies: [disabledPol],
          apiOptions: { demoMode: true },
        }),
      ),
    );
    assert.ok(html.includes('data-testid="feishu-bot-room-policies"'));
    assert.ok(html.includes("已单独停用（仅主人私聊）"));
    assert.ok(html.includes("恢复默认"));
    assert.ok(!html.includes("零信任隔离"));

    const groups = await listFeishuGroups(binding.bindingId, { demoMode: true });
    assert.ok(groups.groups.length > 0);
    const targetRoom = groups.groups[0]!;
    await upsertFeishuRoomPolicy(targetRoom.chatId, buildFeishuRoomPolicyPayload(binding, "enable", targetRoom.name), { demoMode: true });
    const afterEnable = await fetchFeishuBindings({ demoMode: true });
    assert.equal(afterEnable.roomPolicies.some((p) => p.roomId === targetRoom.chatId && p.enabled), true);

    await deleteFeishuRoomPolicy(targetRoom.chatId, binding.bindingId, { demoMode: true });
    const afterReset = await fetchFeishuBindings({ demoMode: true });
    assert.equal(afterReset.roomPolicies.some((p) => p.roomId === targetRoom.chatId), false);
  });

  test("rejects ok:false responses, missing roomPolicies/bindings, revoked binding read-back, and surfaces group policy refresh errors", async () => {
    const binding: FeishuBotIdentityView = {
      connectorId: "conn_desk_2", bindingId: "fb_desk_2", bindingVersion: 1, targetKind: "main",
      region: "feishu", feishuName: "主助理", assistantName: "主助理", syncStates: ["in_sync"],
      groupMsgCapability: "full", defaultScenario: "owner_dm", pureLlmReplyEnabled: false,
      botToBotThreadEnabled: false, maxBotChainDepth: 4, status: "active",
    };

    // 1) HTTP 200 with ok:false MUST throw rather than returning malformed payload.
    await assert.rejects(
      () => fetchFeishuBindings({
        demoMode: false,
        serverOverride: "https://pocket.example.com",
        tokenOverride: "tok",
        fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: "读取未完成" }), { status: 200 }),
      }),
      /读取未完成/,
    );

    // 2) Missing roomPolicies MUST NOT be treated as empty array [].
    const missingPol = validateFeishuBindingReadBack({ ok: true, bindings: [binding] }, binding.bindingId);
    assert.equal(missingPol.ok, false);
    if (!missingPol.ok) assert.match(missingPol.error, /数据不完整/);

    // 3) Missing or revoked binding MUST fail closed.
    const missingBind = validateFeishuBindingReadBack({ ok: true, bindings: [], roomPolicies: [] }, binding.bindingId);
    assert.equal(missingBind.ok, false);
    const revokedBind = validateFeishuBindingReadBack({ ok: true, bindings: [{ ...binding, status: "revoked" }], roomPolicies: [] }, binding.bindingId);
    assert.equal(revokedBind.ok, false);
    if (!revokedBind.ok) assert.equal(revokedBind.revoked, true);

    // 4) Card refresh path MUST NOT silently swallow GET /bindings failures (`Promise.allSettled`, no `.catch(() => null)`).
    assert.doesNotMatch(CARD_SOURCE, /fetchFeishuBindings\(apiOptions\)\.catch\(\(\)\s*=>\s*null\)/);
    assert.match(CARD_SOURCE, /刷新最新策略失败/);
  });
});
