/**
 * Deterministic H5 / HarmonyOS parity regression suite for v0.3.46-beta.30 Mobile Polish Wave:
 * 1. `mobileUiDefaultPolicy` (minimal default + reversible Classic lock), `settingsDisclosure` & `quickEditPrompt`.
 * 2. `PocketMobileComposerShellWeb` keyboard sync + seeded PBT rect-collision avoidance.
 * 3. `MobileQuotaQuickSwitchWeb` standby selection + quota-stuck agent counting.
 * 4. `mobileHostConnectionModel` 3-hop diagnosis + redacted summary + `直连`/`中继` labels.
 * 5. Real SSR render of `ExperimentalSettingsWeb`, `MobileDevicesTab`, `ExperimentalAssistantHubWeb`,
 *    and `ExperimentalSessionsHubWeb` (zero emojis, zero native OS controls, zero retired terms, zero `/v1/assistant/`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Agent, Device, RegisteredAccountView } from "@herdr-pocket/protocol";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_b30_h5_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_b30_h5_radix_dialog.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `virtual-monaco:${specifier}`, shortCircuit: true };
    }
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-dialog") return { url: VIRTUAL_RADIX_DIALOG_URL, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (node) => node; export default { ...RD, createPortal };',
      };
    }
    if (url === VIRTUAL_RADIX_DIALOG_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import React from "react";
          const Ctx = React.createContext(false);
          export const Root = ({ open, children }) => React.createElement(Ctx.Provider, { value: Boolean(open) }, children);
          export const Portal = ({ children }) => React.useContext(Ctx) ? React.createElement(React.Fragment, null, children) : null;
          export const Overlay = ({ children, ...p }) => React.createElement("div", p, children);
          export const Content = ({ children, onOpenAutoFocus, onPointerDownOutside, onInteractOutside, onFocusOutside, ...p }) => React.createElement("div", { role: "dialog", ...p }, children);
          export const Title = ({ children, ...p }) => React.createElement("h2", p, children);
          export const Description = ({ children, ...p }) => React.createElement("p", p, children);
          export const Close = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
          export const Trigger = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
        `,
      };
    }
    if (url.startsWith("virtual-xterm:")) {
      return { format: "module", shortCircuit: true, source: "export class Terminal {} export class FitAddon {} export class ImageAddon {} export class Unicode11Addon {} export class WebglAddon {} export default {};" };
    }
    if (url.startsWith("virtual-monaco:")) {
      return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = (await import("react")).default;
const { renderToStaticMarkup } = await import("react-dom/server");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { liveStore, settingsStore, updateSettings } = await import("../src/lib/store.ts");
const {
  DEFAULT_MOBILE_UI_V3,
  MOBILE_UI_DEFAULT_POLICY_VERSION,
  buildMobileUiTogglePatch,
  resolveMobileUiDefaultPolicy,
} = await import("../src/mobile/mobileUiDefaultPolicy.ts");
const {
  SETTINGS_CORE_SECTIONS,
  resolveSettingsDisclosure,
} = await import("../src/mobile/settingsDisclosure.ts");
const {
  QUICK_EDIT_BUTTON_LABEL,
  buildQuickEditPrompt,
} = await import("../src/mobile/quickEditPrompt.ts");
const {
  WEB_COMPOSER_COLLISION_CLEARANCE_PX,
  computeWebComposerKeyboardSync,
  solveWebFloatingRectAvoidance,
} = await import("../src/mobile/PocketMobileComposerShellWeb.tsx");
const {
  countWebQuotaStuckAgents,
  pickBestWebStandbyAccount,
  resolveWebHarnessManagedProvider,
} = await import("../src/mobile/MobileQuotaQuickSwitchWeb.tsx");
const {
  buildWebHostConnectionDiagnosis,
  formatWebHostDiagnosticSummary,
  formatWebHostRouteBadge,
} = await import("../src/mobile/mobileHostConnectionModel.ts");
const { ExperimentalSettingsWeb } = await import("../src/mobile/ExperimentalSettingsWeb.tsx");
const { MobileDevicesTab } = await import("../src/mobile/MobileDevicesTab.tsx");
const { ExperimentalAssistantHubWeb } = await import("../src/mobile/ExperimentalAssistantHubWeb.tsx");
const { ExperimentalSessionsHubWeb } = await import("../src/mobile/ExperimentalSessionsHubWeb.tsx");

const __dir = dirname(fileURLToPath(import.meta.url));
const DESKTOP_MOBILE_SRC = resolve(__dir, "../src/mobile");

function renderWithToast(node: React.ReactElement): string {
  return renderToStaticMarkup(React.createElement(ToastProvider, null, node));
}

describe("H5 / HarmonyOS v0.3.46-beta.30 parity suite", () => {
  test("1. mobileUiDefaultPolicy, settingsDisclosure & quickEditPrompt match Native contract", () => {
    assert.equal(DEFAULT_MOBILE_UI_V3, true);
    assert.equal(resolveMobileUiDefaultPolicy({ savedMobileUiV3: false }).mobileUiV3, true);
    assert.equal(
      resolveMobileUiDefaultPolicy({
        savedMobileUiV3: false,
        explicitClassicLocked: true,
        policyVersion: MOBILE_UI_DEFAULT_POLICY_VERSION,
      }).mobileUiV3,
      false,
    );
    assert.equal(buildMobileUiTogglePatch(false).mobileUiClassicLocked, true);
    assert.equal(buildMobileUiTogglePatch(true).mobileUiV3, true);

    assert.deepEqual(
      SETTINGS_CORE_SECTIONS.map((s) => s.title),
      ["电脑与连接", "外观与提醒", "对话与助理", "关于与诊断"],
    );
    const closed = resolveSettingsDisclosure({
      alertsSupported: true,
      alertsEnabled: false,
      alertPermissionStatus: "granted",
      voiceSupported: true,
      voiceMasterEnabled: false,
      updatesSupported: true,
      isDemoMode: false,
      isH5Web: true,
      onlineHostCount: 1,
      totalHostCount: 1,
      directLinkCount: 1,
    });
    assert.equal(closed.showAlertSubControls, false);
    assert.equal(closed.showVoiceSubControls, false);
    assert.equal(closed.hostsValueLabel, "1 台在线 · 已直连");

    assert.equal(QUICK_EDIT_BUTTON_LABEL, "在对话里修改");
    const prompt = buildQuickEditPrompt({ kind: "schedule", title: "每日早报", whenText: "08:30" });
    assert.ok(prompt.includes("每日早报") && prompt.includes("08:30"));
  });

  test("2. PocketMobileComposerShellWeb keyboard sync & seeded PBT rect avoidance", () => {
    const open = computeWebComposerKeyboardSync({ layoutHeight: 844, visualHeight: 520 });
    assert.equal(open.keyboardOpen, true);
    assert.equal(open.hideBottomNav, true);
    assert.equal(open.auxiliaryCollapsed, true);

    const closed = computeWebComposerKeyboardSync({ layoutHeight: 844, visualHeight: 844 });
    assert.equal(closed.keyboardOpen, false);
    assert.equal(closed.companionProgress, 1);

    let seed = 4630;
    const rand = (m: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % m;
    };
    for (let i = 0; i < 150; i += 1) {
      const vh = 640 + rand(300);
      const h = 30 + rand(18);
      const composer = { x: 10, y: vh - 76, width: 360, height: 64 };
      const res = solveWebFloatingRectAvoidance({
        viewportHeight: vh,
        overlayHeight: h,
        preferredAnchor: "bottom",
        safeTop: 52,
        safeBottom: 16,
        reservedRects: [composer],
      });
      assert.equal(res.fitsViewport, true);
      assert.ok(res.top + h + WEB_COMPOSER_COLLISION_CLEARANCE_PX <= composer.y + 1);
    }
  });

  test("3. MobileQuotaQuickSwitchWeb & mobileHostConnectionModel pure logic", () => {
    assert.equal(resolveWebHarnessManagedProvider("antigravity"), "google");
    const accounts: RegisteredAccountView[] = [
      { id: "c1", accountKey: "k1", provider: "codex", label: "主号", hostId: "h1", isActive: true, switchable: true, status: "ok", primaryRemainPct: 0, lastSeenAt: 2 },
      { id: "c2", accountKey: "k2", provider: "codex", label: "高额号", hostId: "h1", isActive: false, switchable: true, status: "ok", primaryRemainPct: 88, lastSeenAt: 2 },
    ];
    assert.equal(pickBestWebStandbyAccount(accounts, "codex", "h1")?.id, "c2");

    const devices: Record<string, Device> = {
      h1: { id: "h1", name: "Studio", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 2 },
    };
    const agents: Record<string, Agent[]> = {
      h1: [
        { id: "1", key: "h1/1", deviceId: "h1", name: "a1", harness: "codex", status: "error", errored: true, statusNote: "429 quota exceeded", cwd: "/workspace/demo", updatedAt: 2 } as Agent,
        { id: "2", key: "h1/2", deviceId: "h1", name: "a2", harness: "codex", status: "working", errored: false, cwd: "/workspace/demo", updatedAt: 2 } as Agent,
      ],
    };
    assert.equal(countWebQuotaStuckAgents(agents, devices, "h1", "codex"), 1);

    const diag = buildWebHostConnectionDiagnosis({
      device: devices.h1!,
      relayLink: "online",
      relayRttMs: 38,
      directKind: "lan",
      directRttMs: 5,
    });
    assert.equal(diag.activeRouteLabel, "局域网直连");
    assert.equal(formatWebHostRouteBadge({ hostOnline: true, relayLink: "online", hasDirect: true }), "直连");
    assert.equal(formatWebHostRouteBadge({ hostOnline: true, relayLink: "online", hasDirect: false }), "中继");
    assert.equal(formatWebHostDiagnosticSummary(diag).includes("https://"), false);
  });

  test("4. Real SSR render of ExperimentalSettingsWeb, MobileDevicesTab & H5 Hubs enforces zero emojis, zero native controls & explicit 直连/中继", () => {
    const prevSettings = settingsStore.get();
    const prevLive = liveStore.get();
    try {
      updateSettings({
        server: "mock://demo",
        deviceId: "h5-b30-viewer",
        mobileUiV3: true,
        alerts: false,
      });
      liveStore.set({
        ...prevLive,
        link: "online",
        devices: {
          "h-direct": { id: "h-direct", name: "Mac-Direct", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 2 },
          "h-relay": { id: "h-relay", name: "Mac-Relay", kind: "host", platform: "linux", online: true, createdAt: 1, lastSeenAt: 2 },
          "h-off": { id: "h-off", name: "Mac-Off", kind: "host", platform: "win32", online: false, createdAt: 1, lastSeenAt: 2 },
        },
        direct: { "h-direct": "lan" },
        agents: { "h-direct": [], "h-relay": [], "h-off": [] },
      });

      const settingsHtml = renderWithToast(
        React.createElement(ExperimentalSettingsWeb, { onOpenDevices: () => {}, onOpenPair: () => {} }),
      );
      assert.ok(settingsHtml.includes("默认会话视图"));
      assert.ok(settingsHtml.includes("电脑与连接") && settingsHtml.includes("外观与提醒"));
      assert.ok(settingsHtml.includes('data-testid="setting-mobile-ui-v3"'));
      assert.equal(settingsHtml.includes("提醒声音"), false);

      const devicesHtml = renderWithToast(
        React.createElement(MobileDevicesTab, { onShowHostAgents: () => {}, onPairPhone: () => {} }),
      );
      assert.ok(devicesHtml.includes("直连"), "online direct host must show 直连");
      assert.ok(devicesHtml.includes("中继"), "online relay host must show 中继");
      assert.ok(devicesHtml.includes('data-tour="mp-devices-actions"'));

      const asstHtml = renderWithToast(
        React.createElement(ExperimentalAssistantHubWeb, { onOpenAgent: () => {} }),
      );
      assert.ok(asstHtml.includes('data-testid="experimental-web-assistant-quota-dot"'));
      assert.equal(asstHtml.includes("/v1/assistant/"), false);

      const sessHtml = renderWithToast(
        React.createElement(ExperimentalSessionsHubWeb, { onSelectAgent: () => {}, onOpenDevices: () => {} }),
      );
      assert.ok(sessHtml.includes('data-testid="experimental-web-sessions-quota-dot"'));
      assert.equal(sessHtml.includes("/v1/assistant/"), false);

      const emojiRe = /\p{Extended_Pictographic}/u;
      for (const [name, html] of [
        ["ExperimentalSettingsWeb", settingsHtml],
        ["MobileDevicesTab", devicesHtml],
        ["ExperimentalAssistantHubWeb", asstHtml],
        ["ExperimentalSessionsHubWeb", sessHtml],
      ] as const) {
        assert.equal(emojiRe.test(html), false, `${name} rendered an emoji`);
        assert.equal(/<select[\s>]/i.test(html), false, `${name} rendered native <select>`);
        assert.equal(/<input[^>]+type=["']checkbox["']/i.test(html), false, `${name} rendered native checkbox`);
      }
    } finally {
      settingsStore.set(prevSettings);
      liveStore.set(prevLive);
    }
  });

  test("5. All newly added H5 mobile modules stay <=400 lines and pass brand/emoji hygiene", () => {
    const newFiles = [
      "mobileUiDefaultPolicy.ts",
      "settingsDisclosure.ts",
      "quickEditPrompt.ts",
      "PocketMobileComposerShellWeb.tsx",
      "MobileQuotaQuickSwitchWeb.tsx",
      "mobileHostConnectionModel.ts",
      "MobileHostConnectionDrawer.tsx",
    ];
    const emojiRe = /\p{Extended_Pictographic}/u;
    const retiredRe = /(连接器|定时与连接|工具箱|茶话会|社交账号|茶友|茶桌|配置)/;
    for (const rel of newFiles) {
      const content = readFileSync(resolve(DESKTOP_MOBILE_SRC, rel), "utf8");
      const lines = content.split("\n").length;
      assert.ok(lines <= 400, `${rel} is ${lines} lines (> 400 cap)`);
      assert.equal(emojiRe.test(content), false, `${rel} contains emoji`);
      assert.equal(retiredRe.test(content), false, `${rel} contains retired wording: ${content.match(retiredRe)?.[0]}`);
    }
  });
});
