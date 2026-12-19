import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default {};", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

const {
  isModalSuspended,
  isTopModalId,
  modalStackStore,
  registerOpenModal,
  unregisterOpenModal,
} = await import("../src/components/PocketUI.tsx");

const {
  QUOTA_BANNER_AUTO_DISMISS_MS,
  QuotaAlertDock,
  buildCoalescedQuotaAlertSummary,
} = await import("../src/components/QuotaAlertDock.tsx");

const {
  clearHostQuotasStoreForTest,
  quotaAlertCenterStore,
  setHostQuotasSnapshot,
} = await import("../src/lib/hostQuotasStore.ts");

const { clearSyncedUiStateForTest } = await import("../src/lib/uiStateSync.ts");
const { shellStore } = await import("../src/shell/shellStore.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

afterEach(() => {
  modalStackStore.set({ stack: [] });
  clearHostQuotasStoreForTest();
  clearSyncedUiStateForTest();
  shellStore.set({ workbenchMode: "work", settings: null });
});

describe("Global Single-Modal Coordinator (ZERO modal-on-modal stacking)", () => {
  test("modalStackStore maintains strictly 1 top active modal when pushing 2 or 3 modals and restores exact parent on pop", () => {
    registerOpenModal("settings-frame:1");
    assert.deepEqual(modalStackStore.get().stack, ["settings-frame:1"]);
    assert.equal(isTopModalId(modalStackStore.get().stack, "settings-frame:1"), true);
    assert.equal(isModalSuspended("settings-frame:1"), false);

    // Push 2nd modal: ONLY 2nd modal is top; 1st modal is suspended
    registerOpenModal("pk-modal:live-avatar");
    assert.deepEqual(modalStackStore.get().stack, ["settings-frame:1", "pk-modal:live-avatar"]);
    const stack2 = modalStackStore.get().stack;
    assert.equal(stack2.filter((id) => isTopModalId(stack2, id)).length, 1);
    assert.equal(isTopModalId(stack2, "settings-frame:1"), false);
    assert.equal(isTopModalId(stack2, "pk-modal:live-avatar"), true);
    assert.equal(isModalSuspended("settings-frame:1"), true);
    assert.equal(isModalSuspended("pk-modal:live-avatar"), false);

    // Push 3rd modal: ONLY 3rd modal is top; both lower modals suspended
    registerOpenModal("pk-modal:confirm");
    const stack3 = modalStackStore.get().stack;
    assert.equal(stack3.length, 3);
    assert.equal(stack3.filter((id) => isTopModalId(stack3, id)).length, 1);
    assert.equal(isTopModalId(stack3, "pk-modal:confirm"), true);
    assert.equal(isModalSuspended("settings-frame:1"), true);
    assert.equal(isModalSuspended("pk-modal:live-avatar"), true);
    assert.equal(isModalSuspended("pk-modal:confirm"), false);

    // Pop 3rd -> restores exact parent (2nd) cleanly
    unregisterOpenModal("pk-modal:confirm");
    assert.deepEqual(modalStackStore.get().stack, ["settings-frame:1", "pk-modal:live-avatar"]);
    assert.equal(isTopModalId(modalStackStore.get().stack, "pk-modal:live-avatar"), true);
    assert.equal(isModalSuspended("pk-modal:live-avatar"), false);
    assert.equal(isModalSuspended("settings-frame:1"), true);

    // Pop 2nd -> restores 1st cleanly
    unregisterOpenModal("pk-modal:live-avatar");
    assert.deepEqual(modalStackStore.get().stack, ["settings-frame:1"]);
    assert.equal(isTopModalId(modalStackStore.get().stack, "settings-frame:1"), true);
    assert.equal(isModalSuspended("settings-frame:1"), false);

    // Pop 1st -> stack empty
    unregisterOpenModal("settings-frame:1");
    assert.deepEqual(modalStackStore.get().stack, []);
  });

  test("PocketModal, SettingsFrame & app.css enforce .pk-modal-suspended / data-modal-suspended='true'", () => {
    const pocketUiSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/PocketUI.tsx"), "utf8");
    const settingsFrameSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/SettingsFrame.tsx"), "utf8");
    const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");

    assert.match(pocketUiSrc, /registerOpenModal\(modalId\)/);
    assert.match(pocketUiSrc, /unregisterOpenModal\(modalId\)/);
    assert.match(pocketUiSrc, /useIsTopModal\(modalId\)/);
    assert.match(pocketUiSrc, /pk-modal-suspended/);
    assert.match(pocketUiSrc, /data-modal-suspended=\{suspended \? "true" : undefined\}/);

    assert.match(settingsFrameSrc, /registerOpenModal\(modalId\)/);
    assert.match(settingsFrameSrc, /unregisterOpenModal\(modalId\)/);
    assert.match(settingsFrameSrc, /pk-modal-suspended/);
    assert.match(settingsFrameSrc, /data-modal-suspended=\{suspended \? "true" : undefined\}/);

    assert.match(
      appCss,
      /\.pk-modal-suspended,\s*\[data-modal-suspended="true"\]\s*\{[^}]*display:\s*none\s*!important;[^}]*visibility:\s*hidden\s*!important;[^}]*pointer-events:\s*none\s*!important;/,
    );
  });

  test("PluginsPane & QuotasPane render sub-flows inline (ZERO nested PocketModal), clean headers, SWR cache & scrollbar-gutter", () => {
    const pluginsSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/PluginsPane.tsx"), "utf8");
    const quotasSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/QuotasPane.tsx"), "utf8");
    const settingsFrameSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/SettingsFrame.tsx"), "utf8");
    const expSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/ExperimentalPane.tsx"), "utf8");
    const acModalSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/ActionChainPluginModal.tsx"), "utf8");
    const sfCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/settings-frame.css"), "utf8");

    // Zero <PocketModal inside PluginsPane or QuotasPane
    assert.equal(pluginsSrc.includes("<PocketModal"), false, "PluginsPane must never nest a <PocketModal>");
    assert.match(pluginsSrc, /activeDetail === "action-chain"/, "PluginsPane must render Action-Chain inline via activeDetail");
    assert.match(pluginsSrc, /<ActionChainPluginModal[\s\S]*?inline/, "PluginsPane must pass inline prop to ActionChainPluginModal");
    assert.match(pluginsSrc, /cachedCefStatus/, "PluginsPane must cache cefStatus at module level to avoid mount twitch");
    assert.match(pluginsSrc, /cachedCuStatusByHost/, "PluginsPane must cache cuStatus per host to avoid mount twitch");

    assert.equal(quotasSrc.includes("<PocketModal"), false, "QuotasPane must never nest a <PocketModal>");
    assert.match(quotasSrc, /data-testid="quotas-inline-remove-confirm"/, "QuotasPane must use inline row remove confirmation");
    assert.equal(quotasSrc.includes("sf-quotas-alert-stack"), false, "QuotasPane must not render screaming red/yellow alert-stack banners");
    assert.equal(quotasSrc.includes('about="OAuth 订阅剩余与 API 花费"'), false, "QuotasPane must not render duplicate orphan PaneTitle about");

    // Clean Settings headers & human Action-Chain copy
    assert.equal(settingsFrameSrc.includes("sf-main-head-sub"), false, "SettingsFrame header must omit noisy subtitle");
    assert.equal(settingsFrameSrc.includes('about="全局快捷键'), false, "Voice pane must omit duplicate orphan PaneTitle about");
    assert.equal(expSrc.includes('about="正在快速迭代'), false, "ExperimentalPane must omit duplicate orphan PaneTitle about");
    assert.equal(acModalSrc.includes("原生桌面 4 级定位"), false, "ActionChainPluginModal must not expose engineer jargon in subtitle");
    assert.equal(acModalSrc.includes("桌面辅助树"), false, "ActionChainPluginModal must not expose AX tree jargon");
    assert.equal(acModalSrc.includes("bench-action-chain.mjs"), false, "ActionChainPluginModal must not leak internal repo script path");
    assert.match(acModalSrc, /结合屏幕识别快速执行桌面多步操作，移动鼠标即可随时接管。/);

    // Scrollbar gutter stability
    assert.match(sfCss, /\.settings-frame\s+\.sf-body\s*\{[^}]*scrollbar-gutter:\s*stable;/);
    // QuotasPane ordering: OAuth subscription cards before API spend
    assert.ok(
      quotasSrc.indexOf("OAuth 订阅") < quotasSrc.indexOf("API 花费与分布"),
      "OAuth subscription cards must appear before API 花费与分布 on Screen 1",
    );
  });

  test("Palette and AssistantAvatarChooser register in modalStackStore with suspension & 0ms DIY handoff", () => {
    const paletteSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/Palette.tsx"), "utf8");
    const shellCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");
    const avatarChooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
    const pickerSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AcpHarnessGridPicker.tsx"), "utf8");

    // Palette participates in modalStackStore + renders cleanly above SettingsFrame (z-index >= 170)
    assert.match(paletteSrc, /registerOpenModal\(modalId\)/);
    assert.match(paletteSrc, /unregisterOpenModal\(modalId\)/);
    assert.match(paletteSrc, /useIsTopModal\(modalId\)/);
    assert.match(paletteSrc, /pk-modal-suspended/);
    assert.match(paletteSrc, /data-modal-suspended=\{suspended \? "true" : undefined\}/);
    const backdropZ = shellCss.match(/\.v3-palette-backdrop\s*\{[^}]*z-index:\s*(\d+)/);
    const paletteZ = shellCss.match(/\.v3-palette\s*\{[^}]*z-index:\s*(\d+)/);
    assert.ok(backdropZ && Number(backdropZ[1]) >= 170, "v3-palette-backdrop z-index must sit above SettingsFrame (>= 170)");
    assert.ok(paletteZ && Number(paletteZ[1]) >= 171, "v3-palette z-index must sit above backdrop (>= 171)");

    // AssistantAvatarChooser participates in modalStackStore & unmounts synchronously (0ms) on DIY handoff
    assert.match(avatarChooserSrc, /registerOpenModal\(pickerModalId\)/);
    assert.match(avatarChooserSrc, /unregisterOpenModal\(pickerModalId\)/);
    assert.match(avatarChooserSrc, /pk-modal-suspended/);
    assert.match(avatarChooserSrc, /data-modal-suspended=\{pickerSuspended \? "true" : undefined\}/);
    assert.match(avatarChooserSrc, /isModalSuspended\(pickerModalId\)/);
    assert.match(
      avatarChooserSrc,
      /const openLiveAvatarDiy = useCallback\(\(\) => \{\s*pickerMountedRef\.current = false;\s*setPickerMounted\(false\);\s*setOpen\(false\);\s*setDiyOpen\(true\);/,
      "DIY handoff must synchronously unmount the Avatar Picker with 0ms exit delay",
    );

    // AcpHarnessGridPicker guards rapid switches with saveSeqRef and uses saveAssistantConfigWithRevRetry for HTTP models
    assert.match(pickerSrc, /saveSeqRef/);
    assert.match(pickerSrc, /pendingSaveSeqRef/);
    assert.equal(pickerSrc.includes("saveAssistantConfig("), false, "AcpHarnessGridPicker must route all config saves via saveAssistantConfigWithRevRetry");
  });
});

describe("Top-Center Auto-Dismiss Quota Banner & Single-Toast Cap", () => {
  test("QuotaAlertDock is strictly TOP-CENTER (zero bottom positioning), zero 知道了 button, and auto-acknowledges passively", () => {
    assert.equal(QUOTA_BANNER_AUTO_DISMISS_MS, 4_500);

    const dockSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/QuotaAlertDock.tsx"), "utf8");
    const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
    const pocketUiSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/PocketUI.tsx"), "utf8");

    assert.equal(dockSrc.includes("知道了"), false, "QuotaAlertDock must contain ZERO 知道了 button or copy");
    assert.match(dockSrc, /QUOTA_BANNER_AUTO_DISMISS_MS/, "QuotaAlertDock must use centralized QUOTA_BANNER_AUTO_DISMISS_MS");
    assert.match(dockSrc, /acknowledgeVisibleQuotaAlerts\(\{\s*flush:\s*true\s*\}\)/, "auto-dismiss must passively acknowledge visible alerts");
    assert.match(dockSrc, /onMouseEnter=\{\(\) => setPaused\(true\)\}/, "hover must pause auto-dismiss");
    assert.match(dockSrc, /onMouseLeave=\{\(\) => setPaused\(false\)\}/, "mouse leave must resume auto-dismiss");

    const dockStart = appCss.indexOf(".pk-quota-alert-dock");
    const dockEnd = appCss.indexOf(".empty-state", dockStart);
    assert.ok(dockStart > 0 && dockEnd > dockStart);
    const dockCss = appCss.slice(dockStart, dockEnd);
    assert.match(
      dockCss,
      /left:\s*calc\(var\(--v3-sidebar-effective,\s*248px\)\s*\+\s*\(100vw\s*-\s*var\(--v3-sidebar-effective,\s*248px\)\)\s*\/\s*2\);/,
      "desktop quota dock must center over the main stage canvas (accounting for --v3-sidebar-effective)",
    );
    assert.match(dockCss, /\.pk-quota-alert-dock\.is-work\s*\{[^}]*top:\s*48px;/, "Work mode quota dock must clear .v3-tabs (top: 48px)");
    assert.match(dockCss, /\.pk-quota-alert-dock\.is-assistant\s*\{[^}]*top:\s*156px;/, "Assistant mode quota dock must clear Xiaoyang face & caption (top: 156px)");
    assert.match(dockCss, /\.toast-viewport\.is-assistant-banner\s*\{/, "app.css must define .toast-viewport.is-assistant-banner to avoid grazing the quota pill");
    assert.match(dockCss, /transform:\s*translateX\(-50%\);/, "quota dock must center via translateX(-50%)");
    assert.equal(/\bbottom\s*:/.test(dockCss), false, "quota alert dock CSS must contain ZERO bottom: rules");
    assert.equal(dockCss.includes(":has("), false, "quota alert dock CSS must contain ZERO :has(");

    // ToastProvider strictly caps visible toasts to 1 (never stacks multiple toast cards)
    assert.match(pocketUiSrc, /setList\(\[\{\s*id,\s*message,\s*tone\s*\}\]\)/, "ToastProvider must cap visible toasts to 1");
    assert.equal(pocketUiSrc.includes("prev.slice(-1)"), false, "ToastProvider must not retain previous toasts when pushing a new one");
  });

  test("QuotaAlertDock coalesces 1 or N alerts into ONE sleek pill with zero 知道了 and zero emojis", () => {
    const baseNow = Date.UTC(2026, 11, 19, 10, 0, 0);
    setHostQuotasSnapshot(
      "mac-1",
      {
        updatedAt: baseNow,
        sources: ["codex"],
        quotas: [
          {
            provider: "openai",
            source: "codex",
            label: "5h窗口",
            usedPct: 84,
            windowMinutes: 300,
            resetAt: baseNow + 2 * 3_600_000,
          },
        ],
      },
      "Workstation",
    );

    const singleSummary = buildCoalescedQuotaAlertSummary(quotaAlertCenterStore.get().alerts)!;
    assert.equal(singleSummary.severity, "warn");
    assert.match(singleSummary.line, /16%/);

    const singleHtml = renderToStaticMarkup(createElement(QuotaAlertDock, { variant: "desktop" }));
    assert.equal((singleHtml.match(/data-testid="quota-alert-card"/g) ?? []).length, 1);
    assert.equal(singleHtml.includes("知道了"), false);
    assert.equal(EMOJI_RE.test(singleHtml), false);
    assert.ok(singleHtml.includes("查看"));

    // Add a second exhausted provider -> still renders ONE coalesced pill
    setHostQuotasSnapshot(
      "mac-1",
      {
        updatedAt: baseNow + 5_000,
        sources: ["codex", "claude"],
        quotas: [
          {
            provider: "openai",
            source: "codex",
            label: "5h窗口",
            usedPct: 84,
            windowMinutes: 300,
            resetAt: baseNow + 2 * 3_600_000,
          },
          {
            provider: "anthropic",
            source: "claude",
            label: "周额度",
            usedPct: 100,
            windowMinutes: 10_080,
            resetAt: baseNow + 48 * 3_600_000,
          },
        ],
      },
      "Workstation",
    );

    const multiHtml = renderToStaticMarkup(createElement(QuotaAlertDock, { variant: "desktop" }));
    assert.equal((multiHtml.match(/data-testid="quota-alert-card"/g) ?? []).length, 1);
    assert.ok(multiHtml.includes("2 项额度预警"));
    assert.equal(multiHtml.includes("知道了"), false);
    assert.equal(EMOJI_RE.test(multiHtml), false);

    // When any modal is open on desktop, QuotaAlertDock yields cleanly (never floats over Palette/Settings/DIY)
    registerOpenModal("v3-palette:test");
    const modalOpenHtml = renderToStaticMarkup(createElement(QuotaAlertDock, { variant: "desktop" }));
    assert.equal(modalOpenHtml, "", "QuotaAlertDock must yield while a desktop modal is open");
    unregisterOpenModal("v3-palette:test");
  });
});
