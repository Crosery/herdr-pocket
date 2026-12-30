/**
 * T-29 Mobile Feishu Identity Sync, Single-Session Entry, Honest Error Handling &
 * Active Collaboration Assistant Target Switcher Real-Component Render Regression Suite.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ProjectBotRecord } from "@herdr-pocket/protocol";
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

const HOST_KEY = "__HP_T077_MOBILE_FEISHU_ID_HOST__";
const SETTINGS_KEY = "__HP_T077_MOBILE_FEISHU_SETTINGS__";
const PROJECT_BOTS_KEY = "__HP_T077_MOBILE_FEISHU_PROJECT_BOTS__";
const LOAD_OVERVIEW_CALLS_KEY = "__HP_T077_MOBILE_FEISHU_OVERVIEW_CALLS__";

const host = createInteractiveReactHost();
const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[SETTINGS_KEY] = { server: "https://pocket.example.com", assistantCustomName: "主助理星云" };
g[PROJECT_BOTS_KEY] = { overview: null as { projects: Array<{ bot: ProjectBotRecord }> } | null };
g[LOAD_OVERVIEW_CALLS_KEY] = 0;

installMobileTsxHooks({
  namespace: "hp-t077-mobile-feishu-identity",
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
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
    "react-native-qrcode-svg": `
      import { createElement } from "react";
      export default function QRCode(props) { return createElement("QRCodeSvg", { ...props, testID: "mobile-feishu-qr-svg" }); }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "./pocket": `
      import { createElement } from "react";
      export function PocketButton({ children, onPress, disabled, a11y }) {
        return createElement("PocketButton", { onPress, disabled, accessibilityLabel: a11y, testID: a11y ? "btn-" + a11y : undefined }, children);
      }
      export function PocketChip({ label, on, onPress }) {
        return createElement("PocketChip", { label, on, onPress, testID: "chip-" + label }, label);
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
    "./auth": `export async function loadToken() { return "tok-t077-feishu"; }`,
    "./mock": `export function isMockServer(s) { return s === "mock://demo"; }`,
    "./store": `
      export const useSettings = Object.assign(
        (sel) => { const s = globalThis.${SETTINGS_KEY}; return sel ? sel(s) : s; },
        { getState: () => globalThis.${SETTINGS_KEY} },
      );
    `,
    "../lib/store": `
      export const useSettings = Object.assign(
        (sel) => { const s = globalThis.${SETTINGS_KEY}; return sel ? sel(s) : s; },
        { getState: () => globalThis.${SETTINGS_KEY} },
      );
    `,
    "../lib/mobileProjectBotClient": `
      export const useMobileProjectBots = (sel) => {
        const s = globalThis.${PROJECT_BOTS_KEY};
        return sel ? sel(s) : s;
      };
      export async function loadMobileProjectBotOverview() {
        globalThis.${LOAD_OVERVIEW_CALLS_KEY} += 1;
        return globalThis.${PROJECT_BOTS_KEY}.overview;
      }
    `,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { default: MockQrComp } = await import("react-native-qrcode-svg");
const { MobileFeishuBotCard } = await import("../src/components/MobileFeishuBotCard.tsx");
const {
  MOBILE_FEISHU_MAIN_TARGET,
  MobileFeishuTargetBar,
  resolveMobileFeishuTargetList,
} = await import("../src/components/MobileFeishuTargetBar.tsx");
const { buildManualSocialConnectPayload } = await import("../src/lib/mobileMarketHelpers.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

async function flushAsync() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function makeBinding(overrides: Partial<FeishuBotIdentityView> = {}): FeishuBotIdentityView {
  return {
    connectorId: "conn_live_1",
    bindingId: "fb_live_1",
    bindingVersion: 1,
    targetKind: "project",
    botId: "alpha",
    region: "feishu",
    appIdHint: "cli_live_001",
    feishuName: "伙伴alpha",
    assistantName: "本地新名字",
    syncStates: ["name_drift"],
    consoleUrl: "https://open.feishu.cn/app/cli_live_001/baseinfo",
    groupMsgCapability: "include_bot",
    defaultScenario: "multi_bot_war_room",
    pureLlmReplyEnabled: true,
    botToBotThreadEnabled: true,
    maxBotChainDepth: 4,
    status: "active",
    ...overrides,
  };
}

function makeOverview(): { projects: Array<{ bot: ProjectBotRecord }> } {
  const mkBot = (projectId: string, name: string, specialty: string): ProjectBotRecord => ({
    projectId,
    name,
    avatarId: "xiaoyang-color",
    color: "#3B82F6",
    specialty,
    soulSummary: `${name}简介`,
    memorySummary: "",
    secretGrants: [],
    advisorEnabled: true,
    repoPath: `/workspace/${projectId}`,
    createdAt: 1_790_000_000_000,
    updatedAt: 1_790_000_000_000,
  });
  return {
    projects: [
      { bot: mkBot("alpha", "伙伴alpha", "代码审查") },
      { bot: mkBot("beta", "伙伴beta", "发布验证") },
    ],
  };
}

describe("t077 T-29 mobile Feishu identity sync, error honesty, and active collab entry", () => {
  test("1. main live provision omits stale client name so relay resolves authoritative settings.customName, and calls onProvisionStart", async () => {
    host.reset();
    const sentBodies: Array<Record<string, unknown>> = [];
    let provisionStartNotified = 0;

    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      sentBodies.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          attempt: {
            id: "sp_live_main_1",
            platform: "feishu",
            status: "pending",
            qrUrl: "https://open.feishu.cn/page/launcher?name=%E4%B8%BB%E5%8A%A9%E7%90%86%E6%98%9F%E4%BA%91",
            instruction: "请用飞书扫码",
            statusText: "等待扫码",
            createdAt: 1_790_000_000_000,
            expiresAt: 1_790_000_300_000,
          },
        }),
      } as Response;
    };

    const mainProps = {
      targetKind: "main" as const,
      assistantName: "默认名称",
      palette: makePalette(false),
      initialBinding: null,
      apiOptions: { serverOverride: "https://pocket.example.com", tokenOverride: "tok", demoMode: false, fetchImpl },
      QrComponent: MockQrComp,
      onProvisionStart: () => { provisionStartNotified += 1; },
    };

    const tree = host.render(MobileFeishuBotCard, mainProps);
    const btn = findNodes(tree, (n) => n.props?.testID === "btn-为该助理申请飞书 Bot")[0]!;
    (btn.props.onPress as () => void)();
    await flushAsync();

    assert.equal(provisionStartNotified, 1, "starting dedicated provision must notify parent to cancel any generic QR");
    assert.equal(sentBodies.length, 1);
    assert.equal(sentBodies[0]?.targetKind, "main");
    assert.equal(sentBodies[0]?.name, undefined, "main live provision must NOT override relay settings.customName with stale default name");

    // Contrast: project bot provision MUST send botId and explicit project bot name.
    host.reset();
    sentBodies.length = 0;
    const projectProps = {
      ...mainProps,
      targetKind: "project" as const,
      botId: "alpha",
      assistantName: "伙伴alpha",
    };
    const pTree = host.render(MobileFeishuBotCard, projectProps);
    const pBtn = findNodes(pTree, (n) => n.props?.testID === "btn-为该助理申请飞书 Bot")[0]!;
    (pBtn.props.onPress as () => void)();
    await flushAsync();

    assert.equal(sentBodies[0]?.targetKind, "project");
    assert.equal(sentBodies[0]?.botId, "alpha");
    assert.equal(sentBodies[0]?.name, "伙伴alpha");
  });

  test("2. separates read-only probe from explicit pull_to_assistant and never falsely claims success when remote app_name is absent", async () => {
    host.reset();
    const syncDirs: string[] = [];
    const syncedNames: string[] = [];
    let nextBinding: FeishuBotIdentityView = makeBinding();

    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as { direction?: string }) : {};
      if (body.direction) syncDirs.push(body.direction);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          binding: nextBinding,
          ...(body.direction === "pull_to_assistant" && nextBinding.feishuName
            ? { updatedAssistant: { name: nextBinding.feishuName } }
            : {}),
        }),
      } as Response;
    };

    const props = {
      targetKind: "project" as const,
      botId: "alpha",
      assistantName: "本地新名字",
      palette: makePalette(true),
      initialBinding: makeBinding(),
      apiOptions: { serverOverride: "https://pocket.example.com", tokenOverride: "tok", demoMode: false, fetchImpl },
      onAssistantNameSynced: (name: string) => { syncedNames.push(name); },
    };

    let tree = host.render(MobileFeishuBotCard, props);
    const refreshBtn = findNodes(tree, (n) => n.props?.testID === "btn-刷新飞书资料")[0]!;
    const pullBtn = findNodes(tree, (n) => n.props?.testID === "btn-同步飞书资料")[0]!;
    assert.ok(refreshBtn, "must render primary read-only 刷新飞书资料 button");
    assert.ok(pullBtn, "must render explicit pull button when name_drift has remote feishuName");

    // Primary button runs probe only -> preserves local rename
    (refreshBtn.props.onPress as () => void)();
    await flushAsync();
    tree = host.render(MobileFeishuBotCard, props);
    assert.deepEqual(syncDirs, ["probe"]);
    assert.deepEqual(syncedNames, [], "read-only refresh must NEVER overwrite local assistant name");
    assert.match(collectText(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-notice")), /已保留本地名称/);

    // Remote app_name absent -> probe reports honest error, clears success notice, and hides pull button
    nextBinding = makeBinding({ feishuName: undefined, syncStates: ["unknown"] });
    const refreshBtn2 = findNodes(tree, (n) => n.props?.testID === "btn-刷新飞书资料")[0]!;
    (refreshBtn2.props.onPress as () => void)();
    await flushAsync();
    tree = host.render(MobileFeishuBotCard, props);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-notice").length, 0, "must clear inline success notice when remote name is absent");
    assert.match(collectText(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-error")), /未返回机器人名称/);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "btn-同步飞书资料").length, 0, "must hide explicit pull button when remote feishuName is absent");
  });

  test("3. console open/copy failures report honestly without unhandled rejections and probe errors clear stale inline notices", async () => {
    // 3a. error-console (both copy & open fail) -> no rejection, error shown, notice null
    host.reset();
    const binding = makeBinding({ targetKind: "main", botId: undefined, assistantName: "主助理星云", syncStates: ["in_sync"] });
    const badProps = {
      targetKind: "main" as const,
      assistantName: "默认名称",
      palette: makePalette(false),
      initialBinding: binding,
      apiOptions: { serverOverride: "https://pocket.example.com", tokenOverride: "tok", demoMode: false },
      onCopyText: async () => { throw new Error("clipboard unavailable"); },
      onOpenExternalUrl: async () => { throw new Error("cannot open console"); },
    };
    let tree = host.render(MobileFeishuBotCard, badProps);
    const consoleBtn = findNodes(tree, (n) => n.props?.testID === "btn-飞书后台修改头像")[0]!;
    (consoleBtn.props.onPress as () => void)();
    await flushAsync();
    tree = host.render(MobileFeishuBotCard, badProps);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-notice").length, 0);
    assert.match(collectText(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-error")), /cannot open console/);

    // 3b. error-copy (copy fails, open succeeds) -> notice NEVER claims 已复制
    host.reset();
    const noCopyProps = {
      ...badProps,
      onOpenExternalUrl: async () => {},
    };
    tree = host.render(MobileFeishuBotCard, noCopyProps);
    (findNodes(tree, (n) => n.props?.testID === "btn-飞书后台修改头像")[0]!.props.onPress as () => void)();
    await flushAsync();
    tree = host.render(MobileFeishuBotCard, noCopyProps);
    const noCopyNotice = collectText(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-notice"));
    assert.equal(/已复制/.test(noCopyNotice), false, `must not claim 已复制 when clipboard failed: ${noCopyNotice}`);
    assert.match(noCopyNotice, /正在打开飞书后台/);

    // 3c. console-ok on main copies binding.assistantName (主助理星云), never stale 默认名称
    host.reset();
    const copied: string[] = [];
    const okProps = {
      ...badProps,
      onCopyText: async (text: string) => { copied.push(text); return true; },
      onOpenExternalUrl: async () => {},
    };
    tree = host.render(MobileFeishuBotCard, okProps);
    (findNodes(tree, (n) => n.props?.testID === "btn-飞书后台修改头像")[0]!.props.onPress as () => void)();
    await flushAsync();
    assert.deepEqual(copied, ["主助理星云"]);

    // 3d. probe-error clears prior inline success notice immediately
    host.reset();
    let failSync = false;
    const syncFetch: typeof fetch = async () => {
      if (failSync) {
        return { ok: false, status: 502, json: async () => ({ error: { message: "资料读取暂不可用" } }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, binding }) } as Response;
    };
    const probeProps = {
      ...okProps,
      apiOptions: { serverOverride: "https://pocket.example.com", tokenOverride: "tok", demoMode: false, fetchImpl: syncFetch },
    };
    tree = host.render(MobileFeishuBotCard, probeProps);
    (findNodes(tree, (n) => n.props?.testID === "btn-刷新飞书资料")[0]!.props.onPress as () => void)();
    await flushAsync();
    tree = host.render(MobileFeishuBotCard, probeProps);
    assert.match(collectText(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-notice")), /已刷新飞书机器人资料/);

    failSync = true;
    (findNodes(tree, (n) => n.props?.testID === "btn-刷新飞书资料")[0]!.props.onPress as () => void)();
    await flushAsync();
    tree = host.render(MobileFeishuBotCard, probeProps);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-notice").length, 0, "probe error must clear stale inline success notice");
    assert.match(collectText(findNodes(tree, (n) => n.props?.testID === "mobile-feishu-error")), /资料读取暂不可用/);
  });

  test("4. active collaboration assistant Feishu target bar renders main + all project bots and switches cleanly in Light + Dark", () => {
    const overview = makeOverview();
    g[PROJECT_BOTS_KEY] = { overview };
    g[SETTINGS_KEY] = { server: "https://pocket.example.com", assistantCustomName: "主助理星云" };

    const list = resolveMobileFeishuTargetList("主助理星云", overview);
    assert.equal(list.mainName, "主助理星云");
    assert.deepEqual(list.options.map((o) => o.value), [MOBILE_FEISHU_MAIN_TARGET, "project:alpha", "project:beta"]);

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      let selected = MOBILE_FEISHU_MAIN_TARGET;
      let latestMainName = "";
      let latestBot: ProjectBotRecord | null = null;

      const renderBar = () => {
        const t = host.render(MobileFeishuTargetBar, {
          palette: makePalette(dark),
          selectedTarget: selected,
          onSelectTarget: (v: string) => { selected = v; },
          onMainNameChange: (n: string) => { latestMainName = n; },
          onActiveBotChange: (b: ProjectBotRecord | null) => { latestBot = b; },
        });
        host.flushEffects();
        return t;
      };

      let tree = renderBar();
      const text = collectText(tree);
      assert.match(text, /主助理星云（主助理）/);
      assert.match(text, /伙伴alpha/);
      assert.match(text, /伙伴beta/);
      assert.equal(EMOJI_RE.test(text), false, "zero emojis allowed in Feishu target bar");
      assert.equal(latestMainName, "主助理星云");
      assert.equal(latestBot, null);

      const alphaChip = findNodes(tree, (n) => n.props?.testID === "chip-伙伴alpha")[0]!;
      assert.ok(alphaChip);
      (alphaChip.props.onPress as () => void)();
      tree = renderBar();
      assert.equal(selected, "project:alpha");
      assert.equal((latestBot as ProjectBotRecord | null)?.projectId, "alpha");
    }

    // Also verify extracted manual social payload helper across platforms
    assert.deepEqual(
      buildManualSocialConnectPayload({
        platform: "feishu",
        primary: "cli_123",
        secretVal: "sec_456",
        extra: "",
        region: "lark",
        label: "飞书测试",
      }),
      { platform: "feishu", appId: "cli_123", appSecret: "sec_456", region: "lark", label: "飞书测试" },
    );
  });
});
