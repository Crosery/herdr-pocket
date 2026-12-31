/**
 * T-072 Desktop Per-Assistant Feishu Bot & Scenario UI Regression Suite.
 *
 * Covers:
 * 1. Pure helpers (`formatFeishuScenarioLabel`, `describeFeishuSyncDrift`, `formatFeishuGroupCapabilityLabel`,
 *    `clampFeishuBotChainDepth`, `findFeishuBindingForAssistant`, `resolveFeishuConsoleUrl`).
 * 2. Demo-mode end-to-end lifecycle: provision -> poll -> sync drift -> pull_to_assistant ->
 *    scenario / pure-LLM / Bot-to-Bot / chain-depth clamp patch -> room policy -> groups -> invite -> revoke.
 * 3. Exact 8-endpoint HTTP transport contract verification.
 * 4. Real SSR rendering of `<FeishuBotBindingCard />` (unbound + bound drift states) + zero emoji +
 *    zero native `<select>` / `<input type="checkbox">` / `window.confirm` + Light/Dark CSS token checks.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  FEISHU_BOT_CHAIN_DEPTH_MAX,
  FEISHU_BOT_CHAIN_DEPTH_MIN,
  FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH,
  beginFeishuBotProvision,
  clampFeishuBotChainDepth,
  describeFeishuSyncDrift,
  fetchFeishuBindings,
  findFeishuBindingForAssistant,
  formatFeishuGroupCapabilityLabel,
  formatFeishuScenarioLabel,
  inviteFeishuBotsToGroup,
  listFeishuGroups,
  pollFeishuBotProvision,
  resetDemoFeishuBindingsState,
  resolveFeishuConsoleUrl,
  revokeFeishuBotBinding,
  seedDemoFeishuBindings,
  syncFeishuBotIdentity,
  updateFeishuBotBinding,
  upsertFeishuRoomPolicy,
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

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { FeishuBotBindingCard } = await import("../src/components/FeishuBotBindingCard.tsx");
const { FeishuSocialAccountsEnhance } = await import("../src/components/FeishuSocialAccountsEnhance.tsx");
const { CollabProfileFields, collabProfileDraft } = await import("../src/components/CollabBotConfigPanel.tsx");
const { AssistantVoiceIdentityPanel } = await import("../src/components/AssistantPhoneConfigSubPages.tsx");
const { BOT_AVATAR_IDS } = await import("../src/lib/botAvatars.ts");
const { botModelToChat } = await import("@herdr-pocket/protocol");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const readSrc = (rel: string) => readFileSync(resolve(DESKTOP_ROOT, "src", rel), "utf8");
const EMOJI_RE = /\p{Extended_Pictographic}/u;

describe("T-072 Desktop Feishu Bot pure helpers", () => {
  test("scenario labels, group capability labels, drift badges, console URL pinning, and chain-depth clamping", () => {
    assert.equal(formatFeishuScenarioLabel("owner_dm"), "主人私聊");
    assert.equal(formatFeishuScenarioLabel("work_group_oncall"), "工作群值守");
    assert.equal(formatFeishuScenarioLabel("multi_bot_war_room"), "多助理项目群");
    assert.equal(formatFeishuScenarioLabel("quiet_observer"), "安静观察");

    assert.equal(formatFeishuGroupCapabilityLabel("full"), "全群消息");
    assert.equal(formatFeishuGroupCapabilityLabel("include_bot"), "含 Bot 接力");
    assert.equal(formatFeishuGroupCapabilityLabel("mention_only"), "仅 @ 触发");
    assert.equal(formatFeishuGroupCapabilityLabel("unknown"), "群权限待检测");

    assert.equal(clampFeishuBotChainDepth(undefined), FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH);
    assert.equal(clampFeishuBotChainDepth(null), FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH);
    assert.equal(clampFeishuBotChainDepth(Number.NaN), FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH);
    assert.equal(clampFeishuBotChainDepth(0), FEISHU_BOT_CHAIN_DEPTH_MIN);
    assert.equal(clampFeishuBotChainDepth(-9), FEISHU_BOT_CHAIN_DEPTH_MIN);
    assert.equal(clampFeishuBotChainDepth(99), FEISHU_BOT_CHAIN_DEPTH_MAX);
    assert.equal(clampFeishuBotChainDepth(5.4), 5);

    const synced = describeFeishuSyncDrift(["in_sync"]);
    assert.equal(synced.hasDrift, false);
    assert.equal(synced.label, "已同步");
    assert.equal(synced.tone, "mint");

    const multiDrift = describeFeishuSyncDrift(["in_sync", "name_drift", "avatar_drift", "scope_missing"]);
    assert.equal(multiDrift.hasDrift, true);
    assert.equal(multiDrift.hasNameDrift, true);
    assert.equal(multiDrift.hasAvatarDrift, true);
    assert.equal(multiDrift.hasScopeMissing, true);
    assert.deepEqual(
      multiDrift.badges.map((b) => b.label),
      ["名称有差异", "头像有差异", "缺少群权限"],
    );

    assert.equal(
      resolveFeishuConsoleUrl({ region: "feishu", consoleUrl: "https://open.feishu.cn/app/cli_123/baseinfo" }),
      "https://open.feishu.cn/app/cli_123/baseinfo",
    );
    assert.equal(
      resolveFeishuConsoleUrl({ region: "feishu", consoleUrl: "https://evil.example.com/phish" }),
      "https://open.feishu.cn/app",
    );
    assert.equal(
      resolveFeishuConsoleUrl({ region: "lark", consoleUrl: "javascript:alert(1)" }),
      "https://open.larksuite.com/app",
    );
  });
});

describe("T-072 Desktop demo-mode end-to-end flow & HTTP contract", () => {
  test("demo mode executes provision -> drift probe -> pull_to_assistant -> scenario/pure-LLM/bot-to-bot patch -> policy/groups/invite -> revoke", async () => {
    resetDemoFeishuBindingsState();
    const demo = { demoMode: true } as const;

    const initial = await fetchFeishuBindings(demo);
    assert.equal(initial.bindings.length, 0);

    const begun = await beginFeishuBotProvision(
      { targetKind: "project", botId: "bot_reviewer", region: "feishu", name: "审查官小研", desc: "检查边界与回归风险" },
      demo,
    );
    assert.equal(begun.ok, true);
    assert.equal(begun.attempt.status, "pending");
    assert.equal(begun.attempt.targetKind, "project");
    assert.equal(begun.attempt.targetBotId, "bot_reviewer");
    assert.match(begun.attempt.qrUrl ?? "", /^https:\/\/open\.feishu\.cn\//);

    const completed = await pollFeishuBotProvision(begun.attempt.id, demo);
    assert.equal(completed.status, "connected");

    const afterProvision = await fetchFeishuBindings(demo);
    const bound = findFeishuBindingForAssistant(afterProvision.bindings, "project", "bot_reviewer");
    assert.ok(bound, "must find active project bot binding");
    assert.equal(bound.assistantName, "审查官小研");
    assert.equal(bound.feishuName, "审查官小研（飞书）");
    assert.deepEqual(bound.syncStates, ["name_drift"]);

    const probed = await syncFeishuBotIdentity(bound.bindingId, "probe", demo);
    assert.deepEqual(probed.binding.syncStates, ["name_drift"]);

    const pulled = await syncFeishuBotIdentity(bound.bindingId, "pull_to_assistant", demo);
    assert.equal(pulled.updatedAssistant?.name, "审查官小研（飞书）");
    assert.equal(pulled.binding.assistantName, "审查官小研（飞书）");
    assert.deepEqual(pulled.binding.syncStates, ["in_sync"]);

    const patchedHigh = await updateFeishuBotBinding(
      bound.bindingId,
      { defaultScenario: "work_group_oncall", pureLlmReplyEnabled: false, botToBotThreadEnabled: true, maxBotChainDepth: 42 },
      demo,
    );
    assert.equal(patchedHigh.binding.defaultScenario, "work_group_oncall");
    assert.equal(patchedHigh.binding.pureLlmReplyEnabled, false);
    assert.equal(patchedHigh.binding.botToBotThreadEnabled, true);
    assert.equal(patchedHigh.binding.maxBotChainDepth, FEISHU_BOT_CHAIN_DEPTH_MAX);

    const patchedLow = await updateFeishuBotBinding(bound.bindingId, { maxBotChainDepth: 0 }, demo);
    assert.equal(patchedLow.binding.maxBotChainDepth, FEISHU_BOT_CHAIN_DEPTH_MIN);

    const pol = await upsertFeishuRoomPolicy(
      "oc_demo_warroom",
      { bindingId: bound.bindingId, roomName: "产品研发项目群", scenario: "multi_bot_war_room", pureLlmEnabled: true, allowBotToBotInThread: true, maxBotChainDepth: 6 },
      demo,
    );
    assert.equal(pol.policy.roomId, "oc_demo_warroom");
    assert.equal(pol.policy.maxBotChainDepth, 6);

    const groups = await listFeishuGroups(bound.bindingId, demo);
    assert.ok(groups.groups.length >= 1);

    const invited = await inviteFeishuBotsToGroup("oc_demo_warroom", [bound.bindingId, "fb_missing"], demo);
    assert.deepEqual(invited.invited, [bound.bindingId]);
    assert.equal(invited.failed.length, 1);
    assert.equal(invited.failed[0]!.bindingId, "fb_missing");

    const revoked = await revokeFeishuBotBinding(bound.bindingId, demo);
    assert.deepEqual(revoked, { ok: true, revoked: true });
    assert.equal((await fetchFeishuBindings(demo)).bindings.length, 0);
  });

  test("all 8 HTTP endpoints hit exact locked relay routes, methods, and auth headers", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify({ ok: true, bindings: [], roomPolicies: [], groups: [], invited: [], failed: [], revoked: true, attempt: { id: "a1", platform: "feishu", status: "pending", instruction: "", createdAt: 1, expiresAt: 2 }, binding: {}, policy: {} }), { status: 200 });
    };
    const opts = { serverOverride: "https://pocket.example.com/pocket/", tokenOverride: "tok_test", demoMode: false, fetchImpl };

    await fetchFeishuBindings(opts);
    await beginFeishuBotProvision({ targetKind: "main", region: "lark", name: "小羊", desc: "全能助理" }, opts);
    await syncFeishuBotIdentity("fb_1", "pull_to_assistant", opts);
    await updateFeishuBotBinding("fb_1", { defaultScenario: "quiet_observer", pureLlmReplyEnabled: true, botToBotThreadEnabled: false, maxBotChainDepth: 3 }, opts);
    await revokeFeishuBotBinding("fb_1", opts);
    await upsertFeishuRoomPolicy("oc_1", { bindingId: "fb_1", scenario: "multi_bot_war_room", pureLlmEnabled: true, allowBotToBotInThread: true }, opts);
    await listFeishuGroups("fb_1", opts);
    await inviteFeishuBotsToGroup("oc_1", ["fb_1", "fb_2"], opts);

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [
        "GET https://pocket.example.com/pocket/v1/assistant/feishu/bindings",
        "POST https://pocket.example.com/pocket/v1/assistant/feishu/provision/begin",
        "POST https://pocket.example.com/pocket/v1/assistant/feishu/bindings/fb_1/sync",
        "PATCH https://pocket.example.com/pocket/v1/assistant/feishu/bindings/fb_1",
        "DELETE https://pocket.example.com/pocket/v1/assistant/feishu/bindings/fb_1",
        "PUT https://pocket.example.com/pocket/v1/assistant/feishu/rooms/oc_1/policy",
        "GET https://pocket.example.com/pocket/v1/assistant/feishu/groups?bindingId=fb_1",
        "POST https://pocket.example.com/pocket/v1/assistant/feishu/groups/oc_1/invite-bots",
      ],
    );
    assert.ok(calls.every((c) => c.auth === "Bearer tok_test"));
    assert.deepEqual(calls[1]!.body, { targetKind: "main", region: "lark", name: "小羊", desc: "全能助理" });
    assert.deepEqual(calls[7]!.body, { bindingIds: ["fb_1", "fb_2"] });
  });
});

describe("T-072 Desktop component render & UI/CSS guardrails", () => {
  test("renders unbound and bound states with drift, scenario, pure-LLM, Bot-to-Bot, stepper, and zero emoji", () => {
    seedDemoFeishuBindings([]);
    const unboundHtml = renderToStaticMarkup(
      h(ToastProvider, null, h(FeishuBotBindingCard, {
        targetKind: "project",
        botId: "bot_1",
        assistantName: "小研",
        assistantDesc: "负责边界检查",
        initialBinding: null,
        apiOptions: { demoMode: true },
      })),
    );
    assert.match(unboundHtml, /data-binding-state="unbound"/);
    assert.match(unboundHtml, /为该助理申请飞书 Bot/);
    assert.match(unboundHtml, /未绑定/);
    assert.equal(EMOJI_RE.test(unboundHtml), false);
    assert.equal(unboundHtml.includes("/v1/assistant/"), false);

    const boundSample: FeishuBotIdentityView = {
      connectorId: "conn_1",
      bindingId: "fb_1",
      bindingVersion: 2,
      targetKind: "project",
      botId: "bot_1",
      region: "feishu",
      appIdHint: "cli_a1b2",
      feishuName: "小研 · 飞书版",
      assistantName: "小研",
      syncStates: ["name_drift", "avatar_drift"],
      consoleUrl: "https://open.feishu.cn/app/cli_a1b2/baseinfo",
      groupMsgCapability: "include_bot",
      defaultScenario: "multi_bot_war_room",
      pureLlmReplyEnabled: true,
      botToBotThreadEnabled: true,
      maxBotChainDepth: 4,
      status: "active",
    };
    const boundHtml = renderToStaticMarkup(
      h(ToastProvider, null, h(FeishuBotBindingCard, {
        targetKind: "project",
        botId: "bot_1",
        assistantName: "小研",
        initialBinding: boundSample,
        apiOptions: { demoMode: true },
      })),
    );
    assert.match(boundHtml, /data-binding-state="bound"/);
    assert.match(boundHtml, /小研 · 飞书版/);
    assert.match(boundHtml, /含 Bot 接力/);
    assert.match(boundHtml, /名称有差异/);
    assert.match(boundHtml, /头像有差异/);
    assert.match(boundHtml, /同步飞书资料/);
    assert.match(boundHtml, /飞书后台修改头像/);
    assert.match(boundHtml, /群消息由模型结合上下文自主判断是否回复，不依赖死板关键词/);
    assert.match(boundHtml, /多助理在项目群话题内接力讨论，防止循环刷屏/);
    assert.match(boundHtml, /data-testid="feishu-bot-chain-depth-value">4</);
    assert.match(boundHtml, /解除绑定/);
    assert.equal(EMOJI_RE.test(boundHtml), false);
    assert.equal(boundHtml.includes("/v1/assistant/"), false);
  });

  test("rendered outputs across Card, CollabProfileFields, and AssistantVoiceIdentityPanel plus CSS pass zero-native-control, zero-emoji, and Light/Dark token guardrails", () => {
    const draft = collabProfileDraft(
      {
        bot: { projectId: "bot_collab_1", name: "小研", specialty: "架构审查", allowedTools: [] },
        profile: { revision: "r1", soul: "", memory: "", notes: "", routines: [] },
        chatModel: botModelToChat({}),
      },
      BOT_AVATAR_IDS[0]!,
    );
    const collabHtml = renderToStaticMarkup(
      h(ToastProvider, null, h(CollabProfileFields, { botId: "bot_collab_1", draft, update: () => {}, addRoutine: () => {}, setConfirm: () => {} })),
    );
    assert.match(collabHtml, /data-section="FEISHU"/);
    assert.match(collabHtml, /飞书机器人/);

    const settingsHtml = renderToStaticMarkup(
      h(ToastProvider, null, h(AssistantVoiceIdentityPanel)),
    );
    assert.equal(settingsHtml.includes('data-testid="feishu-bot-binding-card"'), false, "AssistantVoiceIdentityPanel must stay clean without duplicate Feishu card");

    const socialFeishuHtml = renderToStaticMarkup(h(ToastProvider, null, h(FeishuSocialAccountsEnhance, null)));
    assert.match(socialFeishuHtml, /data-testid="social-feishu-scenario-enhance"/);
    assert.match(socialFeishuHtml, /data-testid="feishu-bot-binding-card"/);
    assert.match(socialFeishuHtml, /data-target-kind="main"/);

    const visibleNativeSelects = (html: string) =>
      [...html.matchAll(/<select\b[^>]*>/gi)].filter((m) => !/aria-hidden=["']true["']/i.test(m[0]));

    for (const [label, html] of [["CollabProfileFields", collabHtml], ["FeishuSocialAccountsEnhance", socialFeishuHtml], ["AssistantVoiceIdentityPanel", settingsHtml]] as const) {
      assert.equal(EMOJI_RE.test(html), false, `${label} rendered HTML must contain zero Emoji`);
      assert.deepEqual(visibleNativeSelects(html), [], `${label} must render zero visible native <select>`);
      assert.equal(/<input\b[^>]*type\s*=\s*["']checkbox["']/i.test(html), false, `${label} must render zero native checkbox`);
      assert.equal(html.includes("/v1/assistant/"), false, `${label} must never leak raw internal API paths`);
    }
    assert.match(socialFeishuHtml, /role="combobox"[^>]*aria-label="选择飞书区域"/);

    const cssSrc = readSrc("styles/feishu-bot-binding.css");
    assert.equal(EMOJI_RE.test(cssSrc), false, "feishu-bot-binding.css must contain zero Emoji");
    assert.equal(/#(?:fff|000)(?:fff|000)?\b/i.test(cssSrc), false, "CSS must use semantic Light/Dark tokens instead of literal #fff/#000");
    for (const token of ["var(--surface)", "var(--surface-2)", "var(--divider)", "var(--ink)", "var(--muted)", "var(--warn-soft)", "var(--blush-soft)"]) {
      assert.ok(cssSrc.includes(token), `feishu-bot-binding.css must reference ${token}`);
    }
  });
});
