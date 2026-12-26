/**
 * Permanent deterministic regression suite for Phase 2B Desktop OpenCU Zero-Burden UI:
 *   - Primary CTA state machine (`一键开启并就绪` / `一键修复` / `已就绪`)
 *   - Plain-language engine version (never faking absent version), Vision OCR & virtual desktop pills
 *   - Exact `cu.setWindowMoveConsent` contract (`{ actor: "user", windowMoveConsentAlways }`),
 *     `undefined` unknown state (never rejected), scope disclosure & graceful unsupported fallback
 *   - Single-flight coalescing when fast `cu.status` returns `refreshing: true`
 *   - SSR verification of `OpenCuZeroBurdenPanel` (collapsed `高级命令行`, `PocketSwitch`, diagnosis 1-tap recovery)
 *   - Static UI/brand/native-primitive guardrails across all Desktop OpenCU files
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as Tooltip from "@radix-ui/react-tooltip";
import ts from "typescript";
import {
  WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE,
  WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE,
  createCuStatusRefreshCoalescer,
  dispatchSetWindowMoveConsent,
  formatOpenCuDiagnosisItem,
  formatOpenCuEngineLabel,
  resolveOpenCuCapabilities,
  resolveOpenCuPrimaryAction,
  resolveWindowMoveConsentState,
  type OpenCuStatusLike,
} from "../src/views/settings/openCuUiHelper.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default {};", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = resolve(HERE, "..");
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_RETIRED_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/;

function makeStatus(overrides: Partial<OpenCuStatusLike> = {}): OpenCuStatusLike {
  return {
    enabled: true,
    installed: true,
    desktopReady: true,
    androidReady: true,
    runtimeMode: "pure-swift",
    platform: "macos",
    arch: "arm64",
    supported: true,
    backgroundControlSupported: true,
    agentDesktopSupported: true,
    androidAdbAvailable: true,
    version: "0.9.5",
    latestVersion: "0.9.5",
    updateAvailable: false,
    autoUpdateEnabled: true,
    source: "managed",
    upstream: {
      name: "Daily-AC/opencu",
      author: "OpenCU contributors (Daily-AC)",
      repoUrl: "https://github.com/Daily-AC/opencu",
      license: "MIT",
      version: "0.9.5",
    },
    ...overrides,
  };
}

describe("Phase 2B Desktop OpenCU pure helpers", () => {
  test("resolveOpenCuPrimaryAction transitions cleanly across offline, not_ready, needs_repair, and ready", () => {
    const offline = resolveOpenCuPrimaryAction({ hostOnline: false, enabled: false, cuStatus: null });
    assert.equal(offline.state, "offline");
    assert.equal(offline.ctaKind, "none");

    const notInstalled = resolveOpenCuPrimaryAction({
      hostOnline: true,
      enabled: false,
      cuStatus: makeStatus({ installed: false, enabled: false }),
    });
    assert.equal(notInstalled.ctaKind, "enable_and_ready");
    assert.equal(notInstalled.ctaLabel, "一键开启并就绪");

    const installedDisabled = resolveOpenCuPrimaryAction({
      hostOnline: true,
      enabled: false,
      cuStatus: makeStatus({ installed: true, enabled: false }),
    });
    assert.equal(installedDisabled.ctaKind, "enable_and_ready");
    assert.equal(installedDisabled.ctaLabel, "一键开启并就绪");

    const missingPerms = resolveOpenCuPrimaryAction({
      hostOnline: true,
      enabled: true,
      cuStatus: makeStatus(),
      needsSetup: true,
    });
    assert.equal(missingPerms.ctaKind, "repair");
    assert.equal(missingPerms.ctaLabel, "一键修复");
    assert.equal(missingPerms.repairIntent, "setup");

    const degraded = resolveOpenCuPrimaryAction({
      hostOnline: true,
      enabled: true,
      cuStatus: makeStatus({ desktopReady: false }),
    });
    assert.equal(degraded.ctaKind, "repair");
    assert.equal(degraded.ctaLabel, "一键修复");
    assert.equal(degraded.repairIntent, "install");

    const needsUpdate = resolveOpenCuPrimaryAction({
      hostOnline: true,
      enabled: true,
      cuStatus: makeStatus({ updateAvailable: true, latestVersion: "0.9.6" }),
    });
    assert.equal(needsUpdate.ctaKind, "repair");
    assert.equal(needsUpdate.ctaLabel, "一键修复");
    assert.equal(needsUpdate.repairIntent, "update");

    const ready = resolveOpenCuPrimaryAction({
      hostOnline: true,
      enabled: true,
      cuStatus: makeStatus(),
      cuDoctor: { ok: true, enabled: true, installed: true, platform: "macos", arch: "arm64", checks: [] },
    });
    assert.equal(ready.state, "ready");
    assert.equal(ready.ctaKind, "ready");
    assert.equal(ready.ctaLabel, "已就绪");

    // Additive host repairAction hints take priority without breaking backward compatibility
    const hostEnableHint = resolveOpenCuPrimaryAction({
      hostOnline: true,
      enabled: true,
      cuStatus: makeStatus({ repairAction: "enable_opencu" }),
    });
    assert.equal(hostEnableHint.ctaKind, "enable_and_ready");
    assert.equal(hostEnableHint.ctaLabel, "一键开启并就绪");

    const hostInstallHint = resolveOpenCuPrimaryAction({
      hostOnline: true,
      enabled: true,
      cuStatus: makeStatus({ installed: true, enabled: true, repairAction: "install_opencu" }),
    });
    assert.equal(hostInstallHint.ctaKind, "repair");
    assert.equal(hostInstallHint.ctaLabel, "一键修复");
    assert.equal(hostInstallHint.repairIntent, "install");
  });

  test("capabilities & engine version show plain Chinese, never fake absent version, and reflect OCR/virtual desktop/refreshing", () => {
    const readyCaps = resolveOpenCuCapabilities({
      enabled: true,
      cuStatus: makeStatus({ version: "0.9.5", refreshing: true }),
    });
    assert.equal(readyCaps.engineLabel, "v0.9.5 原生引擎");
    assert.equal(readyCaps.visionOcrReady, true);
    assert.equal(readyCaps.visionOcrLabel, "文字识别就绪");
    assert.equal(readyCaps.virtualDesktopReady, true);
    assert.equal(readyCaps.virtualDesktopLabel, "虚拟桌面就绪");
    assert.equal(readyCaps.refreshing, true);

    const noVersion = formatOpenCuEngineLabel({
      installed: true,
      runtimeMode: "pure-swift",
      version: undefined,
      upstream: { name: "Daily-AC/opencu", author: "", repoUrl: "", license: "MIT", version: "" },
    });
    assert.equal(noVersion, "原生引擎（版本检测中）");
    assert.equal(noVersion.includes("0.9.5"), false);
    assert.equal(noVersion.includes("0.9.2"), false);

    const notReadyCaps = resolveOpenCuCapabilities({
      enabled: false,
      cuStatus: makeStatus({ installed: false, enabled: false, agentDesktopSupported: false }),
    });
    assert.equal(notReadyCaps.engineLabel, "尚未安装引擎");
    assert.equal(notReadyCaps.visionOcrLabel, "等待开启");
    assert.equal(notReadyCaps.virtualDesktopLabel, "等待就绪");
  });

  test("windowMoveConsentAlways preserves undefined unknown state, sends exact { actor: 'user', windowMoveConsentAlways } RPC, and degrades gracefully", async () => {
    const unknownState = resolveWindowMoveConsentState(makeStatus({ windowMoveConsentAlways: undefined }));
    assert.equal(unknownState.state, "unknown");
    assert.equal(unknownState.checked, false);
    assert.equal(unknownState.statusLabel, "未上报");
    assert.equal(unknownState.statusLabel.includes("拒绝"), false);

    assert.equal(resolveWindowMoveConsentState(makeStatus({ windowMoveConsentAlways: true })).state, "enabled");
    assert.equal(resolveWindowMoveConsentState(makeStatus({ windowMoveConsentAlways: false })).state, "disabled");
    assert.equal(resolveWindowMoveConsentState(makeStatus({ windowMoveConsentAlways: undefined }), true).checked, true);

    assert.match(WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE, /本机当前用户/);
    assert.match(WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE, /所有应用/);
    assert.match(WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE, /会话与助理/);
    assert.match(WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE, /随时关闭撤销/);

    const calls: Array<{ to: string; method: string; params: Record<string, unknown> }> = [];
    const okRes = await dispatchSetWindowMoveConsent({
      hostId: "host-1",
      hostOnline: true,
      windowMoveConsentAlways: true,
      callRpc: async (to, method, params) => {
        calls.push({ to, method, params });
        return { ok: true, windowMoveConsentAlways: true };
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.windowMoveConsentAlways, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      to: "host-1",
      method: "cu.setWindowMoveConsent",
      params: { actor: "user", windowMoveConsentAlways: true },
    });
    assert.equal("alwaysAllow" in calls[0]!.params, false, "MUST NOT send legacy alwaysAllow key");

    const unsupportedRes = await dispatchSetWindowMoveConsent({
      hostId: "host-1",
      hostOnline: true,
      windowMoveConsentAlways: true,
      callRpc: async () => {
        const err = new Error("unknown method: cu.setWindowMoveConsent") as Error & { code?: string };
        err.code = "unknown_method";
        throw err;
      },
    });
    assert.equal(unsupportedRes.ok, false);
    assert.equal(unsupportedRes.supported, false);
    assert.equal(unsupportedRes.notice, WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE);
    assert.equal(/unknown method|unsupported/i.test(unsupportedRes.notice), false);

    const offlineRes = await dispatchSetWindowMoveConsent({
      hostId: "host-1",
      hostOnline: false,
      windowMoveConsentAlways: true,
      callRpc: async () => {
        throw new Error("should not call when offline");
      },
    });
    assert.equal(offlineRes.ok, false);
    assert.equal(offlineRes.notice, WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE);
  });

  test("createCuStatusRefreshCoalescer single-flights concurrent forceRefresh follow-ups per host", async () => {
    const coalescer = createCuStatusRefreshCoalescer<OpenCuStatusLike>();
    let fetchCount = 0;
    let release!: (v: OpenCuStatusLike) => void;
    const gate = new Promise<OpenCuStatusLike>((resolveGate) => {
      release = resolveGate;
    });

    const p1 = coalescer.runForceRefresh("host-a", async () => {
      fetchCount += 1;
      return await gate;
    });
    const p2 = coalescer.runForceRefresh("host-a", async () => {
      fetchCount += 1;
      return makeStatus({ version: "0.9.9" });
    });
    const p3 = coalescer.runForceRefresh("host-a", async () => {
      fetchCount += 1;
      return makeStatus({ version: "0.9.9" });
    });

    assert.equal(coalescer.hasInFlight("host-a"), true);
    assert.equal(fetchCount, 1, "concurrent forceRefresh calls for same host MUST coalesce to 1 RPC");
    release(makeStatus({ version: "0.9.5", refreshing: false }));

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1?.version, "0.9.5");
    assert.equal(r2?.version, "0.9.5");
    assert.equal(r3?.version, "0.9.5");
    assert.equal(coalescer.hasInFlight("host-a"), false);
  });

  test("formatOpenCuDiagnosisItem converts failing checks into plain Chinese + 1-tap recovery and isolates raw fix commands", () => {
    const perm = formatOpenCuDiagnosisItem(
      { id: "macos_permissions", label: "macOS 权限", status: "error", detail: "TCC missing", fix: "hrp cu setup --all" },
      "macos",
    );
    assert.equal(perm.recoveryLabel, "一键去授权");
    assert.equal(perm.recoveryAction, "setup_all");
    assert.equal(perm.fixCommand, "hrp cu setup --all");
    assert.equal(perm.plainDetail.includes("hrp "), false);
  });
});

describe("Phase 2B Desktop OpenCuZeroBurdenPanel SSR & static guardrails", () => {
  test("OpenCuZeroBurdenPanel renders zero-burden CTA, readiness pills, consent switch with scope copy, and collapsed 高级命令行", async () => {
    const { OpenCuZeroBurdenPanel } = await import("../src/components/OpenCuZeroBurdenPanel.tsx");
    const baseProps = {
      hostDevices: [{ id: "host-1", name: "Mac Studio", online: true, isLocal: true }],
      targetHostId: "host-1",
      targetHostName: "Mac Studio",
      targetHostOnline: true,
      checked: true,
      toggleDisabled: false,
      cuStatus: makeStatus({ refreshing: true, windowMoveConsentAlways: undefined, installPath: "/opt/demo/opencu" }),
      cuStatusError: null,
      cuDoctor: {
        ok: false,
        enabled: true,
        installed: true,
        platform: "macos" as const,
        arch: "arm64",
        checks: [
          { id: "macos_permissions", label: "macOS 辅助功能与录屏权限", status: "error" as const, detail: "缺少权限", fix: "hrp cu setup" },
        ],
      },
      doctorChecks: [
        { id: "macos_permissions", label: "macOS 辅助功能与录屏权限", status: "error" as const, detail: "缺少权限", fix: "hrp cu setup" },
      ],
      activeSessionCount: 0,
      cuNeedsSetup: true,
      cuSetupNote: null,
      cuBusy: null,
      windowMoveConsentNotice: null,
      copiedSnippetId: null,
      onSelectHost: () => {},
      onToggleEnabled: () => {},
      onEnableAndReady: () => {},
      onRepair: () => {},
      onInstallOrUpdate: () => {},
      onSetup: () => {},
      onDoctor: () => {},
      onRefreshStatus: () => {},
      onToggleWindowMoveConsent: () => {},
      onCopySnippet: () => {},
      onBack: () => {},
    };

    const repairHtml = renderToStaticMarkup(createElement(Tooltip.Provider, null, createElement(OpenCuZeroBurdenPanel, baseProps)));
    assert.match(repairHtml, /data-testid="opencu-primary-cta"[^>]*>[\s\S]*?一键修复/);
    assert.match(repairHtml, /data-testid="opencu-refreshing-badge"[^>]*>[\s\S]*?刷新中…/);
    assert.match(repairHtml, /data-testid="opencu-engine-pill"[^>]*>[\s\S]*?v0\.9\.5 原生引擎/);
    assert.match(repairHtml, /data-testid="opencu-vision-ocr-pill"[^>]*>[\s\S]*?等待开启/);
    assert.match(repairHtml, /data-testid="opencu-virtual-desktop-pill"[^>]*>[\s\S]*?等待就绪/);
    assert.match(repairHtml, /自动记住允许窗口移入助理桌面/);
    assert.match(repairHtml, /作用于本机当前用户的所有应用、会话与助理，可随时关闭撤销/);
    assert.match(repairHtml, /data-testid="opencu-window-move-consent-state"[^>]*>[\s\S]*?未上报/);
    assert.match(repairHtml, /data-testid="opencu-window-move-consent-switch"/);
    assert.match(repairHtml, /data-testid="opencu-diag-recover-macos_permissions"[^>]*>一键去授权/);

    // Collapsed <details> with summary `高级命令行`, ZERO raw `hrp ` command outside <details>!
    const detailsIdx = repairHtml.indexOf('data-testid="opencu-cli-snippets-details"');
    assert.ok(detailsIdx > 0);
    const detailsTagEnd = repairHtml.indexOf(">", detailsIdx);
    const detailsOpeningTag = repairHtml.slice(repairHtml.lastIndexOf("<details", detailsIdx), detailsTagEnd + 1);
    assert.equal(/\bopen\b/.test(detailsOpeningTag), false, "高级命令行 <details> MUST be collapsed by default");
    assert.match(repairHtml, /<summary[^>]*>高级命令行<\/summary>/);
    const mainBodyBeforeDetails = repairHtml.slice(0, detailsIdx);
    assert.equal(/\bhrp\s+(?:cu|config|plugin)\b/.test(mainBodyBeforeDetails), false, "main body MUST NOT display raw hrp CLI commands");

    // Ready state: calm `已就绪`, `文字识别就绪`, `虚拟桌面就绪`, no primary CTA button
    const readyHtml = renderToStaticMarkup(
      createElement(
        Tooltip.Provider,
        null,
        createElement(OpenCuZeroBurdenPanel, {
          ...baseProps,
          cuStatus: makeStatus({ refreshing: false, windowMoveConsentAlways: true }),
          cuDoctor: { ok: true, enabled: true, installed: true, platform: "macos", arch: "arm64", checks: [] },
          doctorChecks: [],
          cuNeedsSetup: false,
        }),
      ),
    );
    assert.match(readyHtml, /data-testid="opencu-ready-badge"[^>]*>[\s\S]*?已就绪/);
    assert.equal(readyHtml.includes('data-testid="opencu-primary-cta"'), false);
    assert.match(readyHtml, /文字识别就绪/);
    assert.match(readyHtml, /虚拟桌面就绪/);

    // Not installed state: `一键开启并就绪`
    const notInstalledHtml = renderToStaticMarkup(
      createElement(
        Tooltip.Provider,
        null,
        createElement(OpenCuZeroBurdenPanel, {
          ...baseProps,
          checked: false,
          cuStatus: makeStatus({ installed: false, enabled: false }),
          cuDoctor: null,
          doctorChecks: [],
          cuNeedsSetup: false,
        }),
      ),
    );
    assert.match(notInstalledHtml, /data-testid="opencu-primary-cta"[^>]*>[\s\S]*?一键开启并就绪/);
  });

  test("Desktop OpenCU files pass zero-retired-words, zero-emoji, zero-native-controls, and forceRefresh coalescing checks", () => {
    const files = [
      "src/views/settings/openCuUiHelper.ts",
      "src/components/OpenCuZeroBurdenPanel.tsx",
      "src/views/settings/PluginsPane.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");
      assert.equal(FORBIDDEN_RETIRED_RE.test(src), false, `${rel}: found retired copy`);
      assert.equal(EMOJI_RE.test(src), false, `${rel}: found emoji`);
      assert.equal(/<(?:select|option)\b/i.test(src), false, `${rel}: found native select`);
      assert.equal(/<input[^>]+type=["']checkbox["']/i.test(src), false, `${rel}: found native checkbox`);
      assert.equal(/\bwindow\.confirm\b/.test(src), false, `${rel}: found window.confirm`);
      assert.equal(/:has\(/.test(src), false, `${rel}: found :has()`);
    }
    const pluginsPaneSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/PluginsPane.tsx"), "utf8");
    assert.match(pluginsPaneSrc, /desktopCuFollowUpCoalescer\s*\.runForceRefresh/);
    assert.match(pluginsPaneSrc, /forceRefresh:\s*true/);
  });
});
