/**
 * T-072 Mobile Per-Assistant Feishu Bot & Scenario UI Real-Component Render Suite.
 *
 * Renders `<MobileFeishuBotCard />` in BOTH Light and Dark palettes using `_tsxRenderHelper.mjs` and verifies:
 * 1. Unbound state: 1-click provision CTA (`为该助理申请飞书 Bot`) pre-fills assistant `name` & `desc` and renders QR stage.
 * 2. Bound state: displays synced identity, honest drift banner (`名称有差异`), 1-click `同步飞书资料` (`pull_to_assistant`
 *    -> `已同步` + `onAssistantNameSynced`), `飞书后台修改头像` (copy name + open consoleUrl), scenario picker
 *    (`PocketActionSheet` with all 4 modes), pure-LLM reply switch, Bot-to-Bot thread switch + chain depth stepper (`1..8`),
 *    and reversible `解除绑定` via `PocketDialog`.
 * 3. Zero Emoji across both Light and Dark themes + distinct Light/Dark surface tokens + all 8 mobile client endpoints.
 */
import assert from "node:assert/strict";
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
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_T072_MOBILE_FEISHU_HOST__";
const OPENED_KEY = "__HP_T072_MOBILE_OPENED_URLS__";
const COPIED_KEY = "__HP_T072_MOBILE_COPIED_TEXT__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[OPENED_KEY] = [] as string[];
(globalThis as Record<string, unknown>)[COPIED_KEY] = [] as string[];

installMobileTsxHooks({
  namespace: "hp-t072-mobile-feishu",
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
      export const Linking = { openURL: async (url) => { globalThis.${OPENED_KEY}.push(url); } };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "react-native-qrcode-svg": `
      import { createElement } from "react";
      export default function QRCode(props) { return createElement("QRCodeSvg", { ...props, testID: "mobile-feishu-qr-svg" }); }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "expo-clipboard": `export async function setStringAsync(text) { globalThis.${COPIED_KEY}.push(text); }`,
    "../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "./pocket": `
      import { createElement } from "react";
      export function PocketButton({ children, onPress, disabled, a11y }) {
        return createElement("PocketButton", { onPress, disabled, accessibilityLabel: a11y, testID: a11y ? "btn-" + a11y : undefined }, children);
      }
      export function PocketActionSheet({ visible, title, actions, onDismiss }) {
        if (!visible) return null;
        return createElement("PocketActionSheet", { testID: "sheet-" + title, title, onDismiss },
          (actions || []).map((a) => createElement("SheetAction", { key: a.key, testID: "action-" + a.key, onPress: () => { onDismiss(); a.onPress(); } }, a.label)));
      }
      export function PocketDialog({ visible, title, body, actions, onDismiss }) {
        if (!visible) return null;
        return createElement("PocketDialog", { testID: "dialog-" + title, title, onDismiss },
          createElement("Text", null, body),
          (actions || []).map((a) => createElement("DialogAction", { key: a.label, testID: "dialog-action-" + a.label, onPress: a.onPress }, a.label)));
      }
    `,
    "./auth": `export async function loadToken() { return "mobile-t072-token"; }`,
    "./mock": `export function isMockServer(s) { return s === "mock://demo"; }`,
    "./store": `
      export const useSettings = Object.assign(
        (sel) => { const s = { server: "mock://demo" }; return sel ? sel(s) : s; },
        { getState: () => ({ server: "mock://demo" }) },
      );
    `,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { default: MockQrComp } = await import("react-native-qrcode-svg");
const { MobileFeishuBotCard } = await import("../src/components/MobileFeishuBotCard.tsx");
const {
  FEISHU_BOT_CHAIN_DEPTH_MAX,
  FEISHU_BOT_CHAIN_DEPTH_MIN,
  beginMobileFeishuBotProvision,
  clampFeishuBotChainDepth,
  fetchMobileFeishuBindings,
  inviteMobileFeishuBotsToGroup,
  listMobileFeishuGroups,
  pollMobileFeishuBotProvision,
  resetMobileDemoFeishuBindingsState,
  revokeMobileFeishuBotBinding,
  seedMobileDemoFeishuBindings,
  syncMobileFeishuBotIdentity,
  updateMobileFeishuBotBinding,
  upsertMobileFeishuRoomPolicy,
} = await import("../src/lib/feishuBotBindings.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

const flushAsync = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function makeBoundFixture(): FeishuBotIdentityView {
  return {
    connectorId: "conn_mob_1",
    bindingId: "fb_mob_1",
    bindingVersion: 1,
    targetKind: "project",
    botId: "bot_qa",
    region: "feishu",
    appIdHint: "cli_mob_001",
    feishuName: "质检员小羊（飞书）",
    assistantName: "质检员小羊",
    syncStates: ["name_drift"],
    consoleUrl: "https://open.feishu.cn/app/cli_mob_001/baseinfo",
    groupMsgCapability: "include_bot",
    defaultScenario: "multi_bot_war_room",
    pureLlmReplyEnabled: true,
    botToBotThreadEnabled: true,
    maxBotChainDepth: 4,
    status: "active",
  };
}

describe("T-072 Mobile <MobileFeishuBotCard /> Light + Dark render & interactive flows", () => {
  test("renders unbound provision CTA & launches QR stage in both Light and Dark themes with zero emoji", async () => {
    const surfaceBgByMode: Record<string, unknown> = {};

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      resetMobileDemoFeishuBindingsState();
      const palette = makePalette(dark);
      const props = {
        targetKind: "project" as const,
        botId: "bot_qa",
        assistantName: "质检员小羊",
        assistantDesc: "负责移动端回归验证",
        palette,
        initialBinding: null,
        apiOptions: { demoMode: true },
        QrComponent: MockQrComp,
      };

      let tree = host.render(MobileFeishuBotCard, props);
      const cardNode = findNodes(tree, (n) => n.props?.testID === "mobile-feishu-bot-card")[0]!;
      assert.ok(cardNode, "must render MobileFeishuBotCard root");
      surfaceBgByMode[String(dark)] = flattenStyle(cardNode.props.style).backgroundColor;

      const text = collectText(tree);
      assert.match(text, /飞书接入与群聊协作/);
      assert.match(text, /未绑定/);
      assert.match(text, /为该助理申请飞书 Bot/);
      assert.equal(EMOJI_RE.test(text), false, `dark=${dark}: must contain zero emoji`);

      const provisionBtn = findNodes(tree, (n) => n.props?.testID === "btn-为该助理申请飞书 Bot")[0]!;
      assert.ok(provisionBtn, "must render 1-click provision CTA");
      (provisionBtn.props.onPress as () => void)();
      await flushAsync();

      tree = host.render(MobileFeishuBotCard, props);
      assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-qr-stage").length, 1);
      const qrSvg = findNodes(tree, (n) => n.props?.testID === "mobile-feishu-qr-svg")[0]!;
      assert.ok(qrSvg, "must render QRCode component after clicking provision CTA");
      assert.match(String(qrSvg.props.value), /^https:\/\/open\.feishu\.cn\//);
    }

    assert.notEqual(surfaceBgByMode.false, surfaceBgByMode.true, "Light and Dark themes must resolve distinct card surfaces");
  });

  test("bound state supports drift sync, console open+copy, scenario picker, pure-LLM & Bot-to-Bot switches, stepper, and reversible revoke", async () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      resetMobileDemoFeishuBindingsState();
      const fixture = makeBoundFixture();
      seedMobileDemoFeishuBindings([fixture]);
      const openedUrls: string[] = [];
      const copiedTexts: string[] = [];
      const syncedNames: string[] = [];

      const props = {
        targetKind: "project" as const,
        botId: "bot_qa",
        assistantName: "质检员小羊",
        palette: makePalette(dark),
        initialBinding: fixture,
        apiOptions: { demoMode: true },
        QrComponent: MockQrComp,
        onOpenExternalUrl: (u: string) => { openedUrls.push(u); },
        onCopyText: (t: string) => { copiedTexts.push(t); },
        onAssistantNameSynced: (name: string) => { syncedNames.push(name); },
      };

      let tree = host.render(MobileFeishuBotCard, props);
      const initialText = collectText(tree);
      assert.match(initialText, /质检员小羊（飞书）/);
      assert.match(initialText, /含 Bot 接力/);
      assert.match(initialText, /名称有差异/);
      assert.match(initialText, /多助理项目群/);
      assert.match(initialText, /群消息由模型结合上下文自主判断是否回复，不依赖死板关键词/);
      assert.match(initialText, /多助理在项目群话题内接力讨论，防止循环刷屏/);
      assert.equal(EMOJI_RE.test(initialText), false);

      // 1-click sync pulls Feishu name -> clears drift -> calls onAssistantNameSynced
      const syncBtn = findNodes(tree, (n) => n.props?.testID === "btn-同步飞书资料")[0]!;
      (syncBtn.props.onPress as () => void)();
      await flushAsync();
      tree = host.render(MobileFeishuBotCard, props);
      assert.deepEqual(syncedNames, ["质检员小羊（飞书）"]);
      assert.match(collectText(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-drift-banner")), /已同步/);

      // Console button copies assistant name and opens official consoleUrl
      const consoleBtn = findNodes(tree, (n) => n.props?.testID === "btn-飞书后台修改头像")[0]!;
      (consoleBtn.props.onPress as () => void)();
      await flushAsync();
      assert.deepEqual(copiedTexts, ["质检员小羊"]);
      assert.deepEqual(openedUrls, ["https://open.feishu.cn/app/cli_mob_001/baseinfo"]);

      // Scenario picker opens PocketActionSheet -> selecting work_group_oncall updates scenario
      const scenarioBtn = findNodes(tree, (n) => n.props?.testID === "mobile-feishu-scenario-picker")[0]!;
      (scenarioBtn.props.onPress as () => void)();
      tree = host.render(MobileFeishuBotCard, props);
      const workGroupAction = findNodes(tree, (n) => n.props?.testID === "action-work_group_oncall")[0]!;
      assert.ok(workGroupAction, "PocketActionSheet must expose work_group_oncall option");
      (workGroupAction.props.onPress as () => void)();
      await flushAsync();
      tree = host.render(MobileFeishuBotCard, props);
      assert.match(collectText(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-scenario-picker")), /工作群值守/);

      // Pure-LLM switch + Bot-to-Bot switch + chain depth stepper
      const readChecked = (node: { props?: Record<string, unknown> } | undefined) =>
        (node?.props?.accessibilityState as { checked?: boolean } | undefined)?.checked;
      const pureSwitch = findNodes(tree, (n) => n.props?.testID === "mobile-feishu-pure-llm-switch")[0]!;
      assert.equal(readChecked(pureSwitch), true);
      (pureSwitch.props.onPress as () => void)();
      await flushAsync();
      tree = host.render(MobileFeishuBotCard, props);
      assert.equal(readChecked(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-pure-llm-switch")[0]), false);

      const plusBtn = findNodes(tree, (n) => n.props?.testID === "btn-增加最大接力轮数")[0]!;
      (plusBtn.props.onPress as () => void)();
      await flushAsync();
      tree = host.render(MobileFeishuBotCard, props);
      assert.equal(collectText(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-chain-depth-value")), "5");

      const b2bSwitch = findNodes(tree, (n) => n.props?.testID === "mobile-feishu-b2b-switch")[0]!;
      (b2bSwitch.props.onPress as () => void)();
      await flushAsync();
      tree = host.render(MobileFeishuBotCard, props);
      assert.equal(readChecked(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-b2b-switch")[0]), false);

      // Reversible revoke via PocketDialog
      const revokeBtn = findNodes(tree, (n) => n.props?.testID === "btn-解除绑定")[0]!;
      (revokeBtn.props.onPress as () => void)();
      tree = host.render(MobileFeishuBotCard, props);
      const confirmBtn = findNodes(tree, (n) => n.props?.testID === "dialog-action-确认解除绑定")[0]!;
      assert.ok(confirmBtn, "PocketDialog must ask for explicit revoke confirmation");
      (confirmBtn.props.onPress as () => void)();
      await flushAsync();
      tree = host.render(MobileFeishuBotCard, props);
      assert.match(collectText(tree), /为该助理申请飞书 Bot/);
    }
  });

  test("mobile client helpers support all 8 endpoints in demo mode and clamp chain depth", async () => {
    resetMobileDemoFeishuBindingsState();
    const demo = { demoMode: true } as const;
    assert.equal(clampFeishuBotChainDepth(0), FEISHU_BOT_CHAIN_DEPTH_MIN);
    assert.equal(clampFeishuBotChainDepth(99), FEISHU_BOT_CHAIN_DEPTH_MAX);

    const begun = await beginMobileFeishuBotProvision({ targetKind: "main", region: "lark", name: "小羊", desc: "主助理" }, demo);
    const done = await pollMobileFeishuBotProvision(begun.attempt.id, demo);
    assert.equal(done.status, "connected");
    const listed = await fetchMobileFeishuBindings(demo);
    const binding = listed.bindings[0]!;
    assert.equal(binding.region, "lark");

    const synced = await syncMobileFeishuBotIdentity(binding.bindingId, "pull_to_assistant", demo);
    assert.deepEqual(synced.binding.syncStates, ["in_sync"]);
    const updated = await updateMobileFeishuBotBinding(binding.bindingId, { defaultScenario: "owner_dm", maxBotChainDepth: 12 }, demo);
    assert.equal(updated.binding.maxBotChainDepth, FEISHU_BOT_CHAIN_DEPTH_MAX);

    const pol = await upsertMobileFeishuRoomPolicy("oc_mob_1", { bindingId: binding.bindingId, scenario: "multi_bot_war_room", pureLlmEnabled: true, allowBotToBotInThread: true }, demo);
    assert.equal(pol.policy.roomId, "oc_mob_1");
    assert.ok((await listMobileFeishuGroups(binding.bindingId, demo)).groups.length >= 1);
    const inv = await inviteMobileFeishuBotsToGroup("oc_mob_1", [binding.bindingId], demo);
    assert.deepEqual(inv.invited, [binding.bindingId]);
    assert.deepEqual(await revokeMobileFeishuBotBinding(binding.bindingId, demo), { ok: true, revoked: true });
  });
});
