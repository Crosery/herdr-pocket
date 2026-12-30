/**
 * T-087 Mobile Feishu Binding Card honesty & room-policy persistence regression test.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import type { FeishuBotIdentityView } from "../src/lib/feishuBotBindings.ts";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_T087_MOBILE_FEISHU_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

installMobileTsxHooks({
  namespace: "hp-t087-mobile-feishu-readback",
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export const Image = makeHost("Image");
      export const StyleSheet = { hairlineWidth: 1, create: (s) => s };
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const Linking = { openURL: async () => {} };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "react-native-reanimated": `export default {}; export const Easing = { bezier: () => (t) => t, linear: (t) => t };`,
    "../lib/auth": `export async function loadToken() { return "tok_test"; }`,
    "./pocket": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
      export function PocketDialog(props) { return props?.visible ? createElement("PocketDialog", props) : null; }
      export function PocketActionSheet(props) { return props?.visible ? createElement("PocketActionSheet", props) : null; }
    `,
  },
});

const CARD_SOURCE = readFileSync(new URL("../src/components/MobileFeishuBotCard.tsx", import.meta.url), "utf8");

describe("T-087 Mobile <MobileFeishuBotCard /> read-back honesty and room policy wiring", () => {
  test("source enforces live read-back verification, explicit room enable/disable/reset, and plain-language copy", () => {
    assert.match(CARD_SOURCE, /listMobileFeishuGroups/);
    assert.match(CARD_SOURCE, /upsertMobileFeishuRoomPolicy/);
    assert.match(CARD_SOURCE, /deleteMobileFeishuRoomPolicy/);
    assert.match(CARD_SOURCE, /开启本群/);
    assert.match(CARD_SOURCE, /停用本群/);
    assert.match(CARD_SOURCE, /恢复默认/);
    assert.match(CARD_SOURCE, /回读绑定状态失败/);
    assert.match(CARD_SOURCE, /回读校验未通过/);
    assert.match(CARD_SOURCE, /回读校验未一致/);
    assert.doesNotMatch(CARD_SOURCE, /零信任隔离/);
    assert.doesNotMatch(CARD_SOURCE, /\/v1\/assistant\//);
  });

  test("reports honest error on binding & partial room read-back mismatch, refreshes policies on group load, and supports disable/reset", async () => {
    const { MobileFeishuBotCard } = await import("../src/components/MobileFeishuBotCard.tsx");
    const binding: FeishuBotIdentityView = {
      connectorId: "conn_mob_1",
      bindingId: "fb_mob_1",
      bindingVersion: 1,
      targetKind: "main",
      region: "feishu",
      botOpenId: "ou_mob_bot",
      feishuName: "手机测试助理",
      assistantName: "手机测试助理",
      syncStates: ["in_sync"],
      groupMsgCapability: "unknown",
      defaultScenario: "work_group_oncall",
      pureLlmReplyEnabled: false,
      botToBotThreadEnabled: false,
      maxBotChainDepth: 4,
      status: "active",
    };

    const calls: string[] = [];
    let readBackPolicies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      if (method === "PATCH") {
        return new Response(JSON.stringify({ ok: true, binding: { ...binding, pureLlmReplyEnabled: true } }), { status: 200 });
      }
      if (method === "GET" && path.endsWith("/bindings")) {
        return new Response(JSON.stringify({ ok: true, bindings: [binding], roomPolicies: readBackPolicies }), { status: 200 });
      }
      if (method === "GET" && path.endsWith("/groups")) {
        return new Response(JSON.stringify({ ok: true, groups: [{ chatId: "oc_mob_1", name: "手机研发群" }] }), { status: 200 });
      }
      if (method === "PUT" && path.includes("/rooms/")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const saved = {
          bindingId: binding.bindingId, roomId: "oc_mob_1", roomName: "手机研发群",
          scenario: body.scenario, pureLlmEnabled: body.pureLlmEnabled,
          allowBotToBotInThread: body.allowBotToBotInThread, allowInternalConsult: true,
          maxBotChainDepth: body.maxBotChainDepth, cooldownMs: 3000, hourlyMax: 60,
          enabled: body.enabled, updatedAt: Date.now(),
        };
        // First PUT ("enable"): simulate partial read-back mismatch (pureLlmEnabled flipped to true!)
        readBackPolicies = body.enabled === true ? [{ ...saved, pureLlmEnabled: true }] : [saved];
        return new Response(JSON.stringify({ ok: true, policy: saved }), { status: 200 });
      }
      if (method === "DELETE" && path.includes("/rooms/")) {
        readBackPolicies = [];
        return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };

    host.reset();
    const cardProps = {
      targetKind: "main" as const,
      assistantName: "手机测试助理",
      initialBinding: binding,
      apiOptions: { demoMode: false, serverOverride: "https://pocket.example.com", tokenOverride: "tok_test", fetchImpl },
    };
    let tree = host.render(MobileFeishuBotCard, cardProps);

    // 1) Binding PATCH mismatch -> honest error, no success notice.
    const sw = findNodes(tree, (n) => n.props?.testID === "mobile-feishu-pure-llm-switch")[0]!;
    (sw.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 20));
    tree = host.render(MobileFeishuBotCard, cardProps);
    const textAfterMismatch = collectText(tree);
    assert.ok(textAfterMismatch.includes("回读校验未通过"));
    assert.ok(!textAfterMismatch.includes("已保存并核实"));

    // 2) Load groups -> click 开启本群 -> partial read-back mismatch MUST show error, NOT success!
    const loadBtn = findNodes(tree, (n) => n.tag === "PocketButton" && n.props?.a11y === "加载已加群聊")[0]!;
    (loadBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 20));
    tree = host.render(MobileFeishuBotCard, cardProps);

    const enableBtn = findNodes(tree, (n) => n.tag === "PocketButton" && n.props?.a11y === "开启本群:手机研发群")[0]!;
    (enableBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 20));
    tree = host.render(MobileFeishuBotCard, cardProps);
    const textAfterPartial = collectText(tree);
    assert.ok(textAfterPartial.includes("回读校验未一致"), `expected partial mismatch error, got: ${textAfterPartial}`);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-notice").length, 0, "must not show success notice on partial read-back mismatch");

    // 3) Click 停用本群 -> sends enabled:false owner_dm and displays disabled label honestly!
    const disableBtn = findNodes(tree, (n) => n.tag === "PocketButton" && n.props?.a11y === "停用本群:手机研发群")[0]!;
    (disableBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 20));
    tree = host.render(MobileFeishuBotCard, cardProps);
    const textAfterDisable = collectText(tree);
    assert.ok(textAfterDisable.includes("已单独停用（仅主人私聊）"), `expected disabled label, got: ${textAfterDisable}`);

    // 4) Click 恢复默认 -> sends DELETE /rooms/oc_mob_1/policy!
    const resetBtn = findNodes(tree, (n) => n.tag === "PocketButton" && n.props?.a11y === "恢复默认:手机研发群")[0]!;
    assert.ok(resetBtn);
    (resetBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 20));
    tree = host.render(MobileFeishuBotCard, cardProps);
    assert.ok(calls.some((c) => c.startsWith("DELETE ") && c.includes("/rooms/oc_mob_1/policy")));
  });

  test("surfaces bindings refresh failure, clears stale disable notice on recovered refresh, and rejects missing-policies/revoked/negative read-back", async () => {
    const { MobileFeishuBotCard } = await import("../src/components/MobileFeishuBotCard.tsx");
    const binding = {
      connectorId: "conn_mob_2", bindingId: "fb_mob_2", bindingVersion: 1, targetKind: "main" as const,
      region: "feishu" as const, feishuName: "手机助理", assistantName: "手机助理", syncStates: ["in_sync" as const],
      groupMsgCapability: "full" as const, defaultScenario: "owner_dm" as const, pureLlmReplyEnabled: false,
      botToBotThreadEnabled: false, maxBotChainDepth: 4, status: "active" as const,
    };
    let fault: "" | "offline" | "missing-policies" | "negative" | "revoke" = "";
    let serverPolicies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/groups")) return new Response(JSON.stringify({ ok: true, groups: [{ chatId: "oc_a", name: "甲组" }] }), { status: 200 });
      if (method === "PUT" && url.includes("/rooms/oc_a/policy")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        serverPolicies = [{ ...body, roomId: "oc_a", updatedAt: 1 }];
        return new Response(JSON.stringify({ ok: true, policy: serverPolicies[0] }), { status: 200 });
      }
      if (method === "DELETE" && url.includes("/rooms/oc_a/policy")) {
        return new Response(JSON.stringify({ ok: true, deleted: false }), { status: 200 });
      }
      if (url.endsWith("/bindings")) {
        if (fault === "offline") throw new Error("样例读取中断");
        if (fault === "negative") return new Response(JSON.stringify({ ok: false, error: "读取未完成" }), { status: 200 });
        if (fault === "missing-policies") return new Response(JSON.stringify({ ok: true, bindings: [binding] }), { status: 200 });
        if (fault === "revoke") return new Response(JSON.stringify({ ok: true, bindings: [{ ...binding, status: "revoked" }], roomPolicies: serverPolicies }), { status: 200 });
        return new Response(JSON.stringify({ ok: true, bindings: [binding], roomPolicies: serverPolicies }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    host.reset();
    const cardProps = {
      targetKind: "main" as const, assistantName: "手机助理", initialBinding: binding,
      apiOptions: { demoMode: false, serverOverride: "https://pocket.example.com", tokenOverride: "tok", fetchImpl },
    };
    const wait = () => new Promise((r) => setTimeout(r, 20));
    let tree = host.render(MobileFeishuBotCard, cardProps);
    (findNodes(tree, (n) => n.tag === "PocketButton" && n.props?.a11y === "加载已加群聊")[0]!.props.onPress as () => void)();
    await wait(); tree = host.render(MobileFeishuBotCard, cardProps);

    // Disable room A -> notice shows disabled.
    (findNodes(tree, (n) => n.tag === "PocketButton" && n.props?.a11y === "停用本群:甲组")[0]!.props.onPress as () => void)();
    await wait(); tree = host.render(MobileFeishuBotCard, cardProps);
    assert.ok(collectText(tree).includes("已停用「甲组」的群聊响应"));

    // Another client enables room A remotely, then refresh fails on GET /bindings -> MUST show error & clear stale disable notice!
    serverPolicies = [{ bindingId: binding.bindingId, roomId: "oc_a", roomName: "甲组", scenario: "work_group_oncall", pureLlmEnabled: true, allowBotToBotInThread: false, allowInternalConsult: true, maxBotChainDepth: 4, cooldownMs: 3000, hourlyMax: 60, enabled: true, updatedAt: 2 }];
    fault = "offline";
    (findNodes(tree, (n) => n.tag === "PocketButton" && n.props?.a11y === "加载已加群聊")[0]!.props.onPress as () => void)();
    await wait(); tree = host.render(MobileFeishuBotCard, cardProps);
    assert.ok(collectText(tree).includes("刷新最新策略失败"));
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-notice").length, 0);

    // Next refresh succeeds -> updates to 已单独开启 with ZERO stale disable notice!
    fault = "";
    (findNodes(tree, (n) => n.tag === "PocketButton" && n.props?.a11y === "加载已加群聊")[0]!.props.onPress as () => void)();
    await wait(); tree = host.render(MobileFeishuBotCard, cardProps);
    const recoveredText = collectText(tree);
    assert.ok(recoveredText.includes("已单独开启"));
    assert.ok(!recoveredText.includes("已停用「甲组」"));
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-error").length, 0);

    // Reset with missing roomPolicies or ok:false MUST NOT claim reset success or wipe room A!
    for (const f of ["missing-policies", "negative"] as const) {
      fault = f;
      (findNodes(tree, (n) => n.tag === "PocketButton" && n.props?.a11y === "恢复默认:甲组")[0]!.props.onPress as () => void)();
      await wait(); tree = host.render(MobileFeishuBotCard, cardProps);
      assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-notice").length, 0, `${f} must not show success notice`);
      assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-error").length, 1, `${f} must show honest error`);
      assert.ok(collectText(tree).includes("已单独开启"), `${f} must preserve existing room policy row`);
    }

    // Enable with revoked binding read-back MUST fail closed!
    fault = "revoke";
    (findNodes(tree, (n) => n.tag === "PocketButton" && n.props?.a11y === "开启本群:甲组")[0]!.props.onPress as () => void)();
    await wait(); tree = host.render(MobileFeishuBotCard, cardProps);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-notice").length, 0);
    assert.ok(collectText(tree).includes("已解除"));
  });
});
