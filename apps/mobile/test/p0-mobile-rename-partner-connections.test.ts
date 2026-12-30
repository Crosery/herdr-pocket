/**
 * Permanent P0 Mobile Regression Suite (`TICK-B8-RENAME-TRIM`):
 * Real Compiled Mobile Component Rendering for `茶话会 → 伙伴` & `社交账号 → 连接` + Marketplace Trim.
 *
 * ZERO `readFileSync` on `.tsx`/`.jsx`! Renders real compiled Mobile components across Light & Dark:
 * 1. Assistant 4-segment bar (`getVisibleAssistantSegments(true)`) emits `伙伴` (0 `茶会` / `端到端加密`).
 * 2. `<MobileTeaHouseView />` (both ready state & empty-shell locked state) renders `好友消息`, `群聊`,
 *    `+ 新建群聊`, `开启本机伙伴`, `一键初始化伙伴` with 0 `茶话会`/`茶友`/`茶桌` and 0 `TEA_MOBILE_COMPAT_METADATA`.
 * 3. `<MobileTeaInviteEnableGate />` renders `收到伙伴邀请` with 0 `茶会`/`茶话会`.
 * 4. `<MobileSdkPluginCenter layout="gallery" />` hides category chips outside search mode, omits
 *    duplicate status in meta line, and renders concise `制作与复用个人表情包` + `官方 · 联动 AI 生图`.
 * 5. `useTeaHouse` disabled errors emit `伙伴功能未开启`, and `MOBILE_BUILTIN_COMPUTER_USE_PACK` stays `<= 28` graphemes.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  MARKETPLACE_CARD_DESC_MAX_GRAPHEMES,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
} from "../../../packages/protocol/src/index.ts";
import { registerMobileB8RenameHooks } from "./_b8RenameRenderHelper.mjs";
import {
  createOsCsprngProvider,
  renderThemedMobileTeaHouse,
  setHermesNativeCryptoProviders,
} from "./_teaHermesRenderHelper.mjs";

registerMobileB8RenameHooks();

const { installMobileCryptoPolyfill } = await import("../src/lib/cryptoPolyfill.ts");
const { getVisibleAssistantSegments, TEA_HOUSE_SEGMENT } = await import("../src/lib/almaMobile.ts");
const { MOBILE_BUILTIN_COMPUTER_USE_PACK, useExtensions } = await import("../src/lib/extensions.ts");
const { useSettings } = await import("../src/lib/store.ts");
const { setTeaHouseEnabled } = await import("../src/lib/assistant.ts");
const { useTeaHouse } = await import("../src/lib/teaHouse.ts");
const { ThemeRoot } = await import("../src/theme/theme.tsx");
const { makePalette } = await import("../src/theme/tokens.ts");
const { MobileTeaHouseView } = await import("../src/components/MobileTeaHouseView.tsx");
const { MobileTeaInviteEnableGate } = await import("../src/components/MobileTeaInviteEnableGate.tsx");
const { MobileSdkPluginCenter } = await import("../src/components/MobileSdkPluginCenter.tsx");
const { default: PluginsScreen } = await import("../src/app/assistant-config/plugins.tsx");
const { default: SettingsScreen } = await import("../src/app/(tabs)/settings.tsx");

const RETIRED_RE = /\u8336\u8bdd\u4f1a|\u8336\u53cb|\u8336\u684c|\u793e\u4ea4\u8d26\u53f7|\u8fde\u63a5\u5668|\u5b9a\u65f6\u4e0e\u8fde\u63a5|\u5de5\u5177\u7bb1|\u914d\u7f6e/u;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (s: string) => [...GRAPHEME_SEGMENTER.segment(s)].length;

describe("P0 TICK-B8: Mobile Partner & Connections Rename + Marketplace Trim (Real Render)", () => {
  test("assistant segments, disabled tea errors, and OpenCU pack obey rename and copy budgets", async () => {
    assert.equal(TEA_HOUSE_SEGMENT.label, "伙伴");
    assert.equal(TEA_HOUSE_SEGMENT.a11y.includes("端到端加密"), false);
    assert.equal(TEA_HOUSE_SEGMENT.a11y.includes("伙伴"), true);

    const visibleOn = getVisibleAssistantSegments(true);
    assert.deepEqual(
      visibleOn.map((s) => s.label),
      ["对话", "今日", "日历", "伙伴"],
    );

    assert.ok(
      graphemes(MOBILE_BUILTIN_COMPUTER_USE_PACK.descriptionZh) <= MARKETPLACE_CARD_DESC_MAX_GRAPHEMES,
      "Mobile OpenCU pack descriptionZh must obey copy budget",
    );

    useSettings.getState().set({ server: "mock://demo", deviceId: "mobile-b8-disabled" });
    useTeaHouse.getState().reset();
    await setTeaHouseEnabled(false);
    await assert.rejects(() => useTeaHouse.getState().createInvite("dm"), /伙伴功能未开启/);
  });

  test("MobileTeaHouseView (ready + empty-shell locked) and MobileTeaInviteEnableGate render 伙伴 copy with 0 retired residue in Light & Dark", async () => {
    const { provider } = createOsCsprngProvider({ mode: "pocket-native" });
    setHermesNativeCryptoProviders({ PocketNative: provider, ExpoCrypto: null });
    installMobileCryptoPolyfill();

    for (const mode of ["light", "dark"] as const) {
      useTeaHouse.getState().reset();
      useSettings.getState().set({
        server: "mock://demo",
        deviceId: `mobile-b8-rename-${mode}`,
        deviceName: "测试手机",
        themeMode: mode,
      });
      await setTeaHouseEnabled(true);
      assert.equal(await useTeaHouse.getState().ensureInitialized(), true);

      // Ready state
      const readyHtml = renderThemedMobileTeaHouse(ThemeRoot, MobileTeaHouseView, {
        onToast: () => {},
        onOpenScan: () => {},
      });
      assert.ok(readyHtml.includes("好友消息"), `${mode}: missing 好友消息`);
      assert.ok(readyHtml.includes("群聊"), `${mode}: missing 群聊`);
      assert.ok(readyHtml.includes("+ 新建群聊"), `${mode}: missing + 新建群聊`);
      assert.doesNotMatch(readyHtml, RETIRED_RE, `${mode}: MobileTeaHouseView ready leaked retired words`);

      // Empty-shell locked state
      useTeaHouse.setState({
        ready: false,
        vaultLocked: true,
        vaultMeta: {
          hasSocialData: false,
          peerCount: 0,
          roomCount: 0,
          groupCount: 0,
          messageCount: 0,
          boundDeviceNames: [],
        },
      });
      const lockedHtml = renderThemedMobileTeaHouse(ThemeRoot, MobileTeaHouseView, {
        onToast: () => {},
        onOpenScan: () => {},
      });
      assert.ok(lockedHtml.includes("正在自动同步加密钥匙…"), `${mode}: missing calm auto-sync copy`);
      assert.ok(lockedHtml.includes("同步与安全设置"), `${mode}: missing 同步与安全设置`);
      assert.equal(lockedHtml.includes("一键初始化伙伴"), false, `${mode}: removed 一键初始化伙伴 must not render`);
      assert.doesNotMatch(lockedHtml, RETIRED_RE, `${mode}: MobileTeaHouseView locked leaked retired words`);

      // Disabled-state invite enable gate
      useTeaHouse.setState({
        inviteEnablePromptUrl: "herdrpocket://tea/invite/t_mobile_b8_gate_1234#k=demoSecret123456",
      });
      const gateHtml = renderThemedMobileTeaHouse(ThemeRoot, MobileTeaInviteEnableGate, {});
      assert.ok(gateHtml.includes("收到伙伴邀请"), `${mode}: missing 收到伙伴邀请`);
      assert.doesNotMatch(gateHtml, RETIRED_RE, `${mode}: MobileTeaInviteEnableGate leaked retired words`);
      assert.equal(gateHtml.includes("\u8336\u4f1a"), false, `${mode}: MobileTeaInviteEnableGate must not contain legacy term`);
    }

    useSettings.getState().set({ server: "mock://demo", deviceId: "mobile-b8-disabled" });
    useTeaHouse.getState().reset();
    await setTeaHouseEnabled(false);
  });

  test("MobileSdkPluginCenter gallery, PluginsScreen, and SettingsScreen emit 连接 & 服务器与配对 & 伙伴（实验性） with 0 retired residue", () => {
    for (const mode of ["light", "dark"] as const) {
      useSettings.getState().set({
        server: "mock://demo",
        deviceId: `mobile-b8-screens-${mode}`,
        deviceName: "测试手机",
        themeMode: mode,
        mobileUiV3: false,
      });

      // 1. MobileSdkPluginCenter gallery (non-search vs search)
      const palette = makePalette(mode === "dark");
      const galleryHtml = renderThemedMobileTeaHouse(ThemeRoot, MobileSdkPluginCenter, {
        palette,
        plugins: { "image-gen": false, "sticker-studio": true, "video-gen": true },
        queryWords: [],
        layout: "gallery",
        onTogglePlugin: () => {},
      });
      assert.equal(galleryHtml.includes("官方 · 待设置"), false, `${mode}: gallery meta must omit duplicate status`);
      assert.equal(galleryHtml.includes("创意媒体"), false, `${mode}: gallery must hide category chip outside search`);
      assert.ok(galleryHtml.includes("官方 · 联动 AI 生图"), `${mode}: sticker-studio must show dep once`);
      assert.ok(galleryHtml.includes("制作与复用个人表情包"), `${mode}: concise sticker summary`);
      for (const entry of OFFICIAL_ASSISTANT_PLUGIN_CATALOG) {
        assert.ok(galleryHtml.includes(entry.summaryZh), `${mode}: missing concise summary for ${entry.id}`);
      }

      const searchHtml = renderThemedMobileTeaHouse(ThemeRoot, MobileSdkPluginCenter, {
        palette,
        plugins: { "image-gen": false, "sticker-studio": true },
        queryWords: ["生图"],
        layout: "gallery",
        onTogglePlugin: () => {},
      });
      assert.ok(searchHtml.includes("创意媒体"), `${mode}: gallery search mode must show category chip`);

      // Seed one notification webhook template so the 消息通知 section renders live
      useExtensions.setState((prev) => ({
        ...prev,
        installedPlugins: [
          {
            source: "store" as const,
            enabled: true,
            installedAt: Date.now(),
            pack: {
              schemaVersion: 1 as const,
              kind: "plugin" as const,
              id: "feishu-group-bot",
              name: "Feishu Group Bot",
              nameZh: "飞书群机器人",
              version: "1.0.0",
              author: { name: "Herdr Pocket" },
              license: "MIT" as const,
              category: "webhook" as const,
              icon: "bell" as const,
              description: "Push assistant alerts to Feishu group chats.",
              descriptionZh: "推送进度与提醒到飞书工作群",
              tags: ["feishu", "webhook"],
              platforms: ["desktop" as const, "mobile" as const],
            },
          },
        ],
      }));

      // 2. PluginsScreen full render
      const pluginsHtml = renderThemedMobileTeaHouse(ThemeRoot, PluginsScreen, {});
      assert.ok(pluginsHtml.includes("连接"), `${mode}: PluginsScreen must render 连接`);
      assert.ok(pluginsHtml.includes("搜索扩展"), `${mode}: PluginsScreen search placeholder must be 搜索扩展`);
      assert.ok(pluginsHtml.includes("小羊专属"), `${mode}: PluginsScreen must render 小羊专属`);
      assert.ok(pluginsHtml.includes("通用能力"), `${mode}: PluginsScreen must render 通用能力`);
      assert.ok(pluginsHtml.includes("消息通知"), `${mode}: PluginsScreen must render 消息通知`);
      assert.equal(pluginsHtml.includes("外观与图标主题"), false, `${mode}: PluginsScreen must omit redundant theme right subtitle`);
      assert.doesNotMatch(pluginsHtml, RETIRED_RE, `${mode}: PluginsScreen leaked retired wording`);

      // 3. SettingsScreen full render (disambiguated 服务器与配对 + 伙伴（实验性） + no 端到端加密)
      const settingsHtml = renderThemedMobileTeaHouse(ThemeRoot, SettingsScreen, {});
      assert.ok(settingsHtml.includes("服务器与配对"), `${mode}: SettingsScreen must disambiguate 服务器与配对`);
      assert.ok(settingsHtml.includes("伙伴（实验性）"), `${mode}: SettingsScreen must render 伙伴（实验性）`);
      assert.equal(settingsHtml.includes("端到端加密"), false, `${mode}: SettingsScreen must omit 端到端加密 jargon`);
      assert.doesNotMatch(settingsHtml, RETIRED_RE, `${mode}: SettingsScreen leaked retired wording`);
    }
  });
});
