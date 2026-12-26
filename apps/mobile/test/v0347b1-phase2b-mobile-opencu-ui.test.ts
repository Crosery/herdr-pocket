/**
 * Permanent deterministic regression suite for Phase 2B Mobile OpenCU Zero-Burden UI:
 *   - Pure helpers (`mobileOpenCuUiHelper.ts`): primary CTA state machine, engine/OCR/virtual-desktop
 *     readiness without faking absent versions, tri-state `windowMoveConsentAlways` (`undefined` = unknown,
 *     never rejected), exact `{ actor: "user", windowMoveConsentAlways }` RPC, graceful unsupported fallback,
 *     and single-flight `forceRefresh: true` coalescer
 *   - Interactive `<MobileOpenCuRuntimePanel />` across Light & Dark:
 *     - `一键开启并就绪` (not installed / disabled), `一键修复` (degraded), calm `已就绪`
 *     - `refreshing: true` -> gentle `刷新中…` + single-flight `{ includeDevices: false, forceRefresh: true }` follow-up
 *     - `Toggle` wiring for `自动记住允许窗口移入助理桌面` with mandatory scope & revocability subtitle
 *     - Collapsed-by-default `高级命令行` disclosure hiding raw `hrp cu ...` commands until expanded
 *   - Static guardrails: zero hardcoded hexes, zero emojis, zero retired wording
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  MOBILE_ROOT,
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
  nodeFs,
  nodePath,
} from "./_tsxRenderHelper.mjs";
import type { MobileOpenCuStatusLike } from "../src/lib/mobileOpenCuUiHelper.ts";

const HOST_KEY = "__HP_V0347B1_MOBILE_OPENCU_HOST__";
const STORE_KEY = "__HP_V0347B1_MOBILE_OPENCU_STORE__";
const RELAY_KEY = "__HP_V0347B1_MOBILE_OPENCU_RELAY__";

const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

type StoreListener = (state: { devices: Record<string, { id: string; kind: string; online: boolean }> }) => void;
const storeState = {
  devices: {} as Record<string, { id: string; kind: string; online: boolean }>,
  listeners: new Set<StoreListener>(),
};
(globalThis as Record<string, unknown>)[STORE_KEY] = storeState;

const relayHarness = {
  calls: [] as Array<{ to: string; method: string; params: Record<string, unknown> }>,
  onCall: null as null | ((to: string, method: string, params: Record<string, unknown>) => Promise<unknown>),
};
(globalThis as Record<string, unknown>)[RELAY_KEY] = relayHarness;

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_RETIRED_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/;
const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/;

installMobileTsxHooks({
  namespace: "hp-v0347b1-mobile-opencu",
  transpileTs: true,
  stripBinaryRequires: true,
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export default { Platform, View, Pressable };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "./rows": `
      import { createElement } from "react";
      export function Toggle({ value, onChange, disabled, label }) {
        return createElement("Pressable", {
          testID: "mobile-rows-toggle-primitive",
          accessibilityRole: "switch",
          accessibilityLabel: label,
          accessibilityState: { checked: value, disabled: !!disabled },
          disabled,
          onPress: () => onChange(!value),
        });
      }
    `,
    "../lib/store": `
      const S = () => globalThis[${JSON.stringify(STORE_KEY)}];
      export const useLive = {
        getState: () => ({ devices: S().devices }),
        subscribe: (fn) => {
          S().listeners.add(fn);
          return () => S().listeners.delete(fn);
        },
      };
    `,
    "../lib/relay": `
      const R = () => globalThis[${JSON.stringify(RELAY_KEY)}];
      export async function call(to, method, params) {
        R().calls.push({ to, method, params });
        if (R().onCall) return await R().onCall(to, method, params);
        return { ok: true };
      }
    `,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const {
  MOBILE_WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE,
  MOBILE_WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE,
  createMobileCuStatusRefreshCoalescer,
  dispatchMobileSetWindowMoveConsent,
  formatMobileOpenCuEngineLabel,
  resolveMobileOpenCuCapabilities,
  resolveMobileOpenCuPrimaryAction,
  resolveMobileWindowMoveConsentState,
} = await import("../src/lib/mobileOpenCuUiHelper.ts");
const { MobileOpenCuRuntimePanel } = await import("../src/components/MobileOpenCuRuntimePanel.tsx");

function makeStatus(overrides: Partial<MobileOpenCuStatusLike> = {}): MobileOpenCuStatusLike {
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
    sessions: [],
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 25));
}

test("Mobile OpenCU pure helpers: CTA state machine, capabilities, consent unknown/RPC fallback, and single-flight coalescer", async () => {
  assert.equal(resolveMobileOpenCuPrimaryAction(makeStatus({ installed: false, enabled: false })).ctaLabel, "一键开启并就绪");
  assert.equal(resolveMobileOpenCuPrimaryAction(makeStatus({ desktopReady: false })).ctaLabel, "一键修复");
  assert.equal(resolveMobileOpenCuPrimaryAction(makeStatus({ updateAvailable: true, latestVersion: "0.9.6" })).ctaLabel, "一键修复");
  assert.equal(resolveMobileOpenCuPrimaryAction(makeStatus()).ctaLabel, "已就绪");
  assert.equal(resolveMobileOpenCuPrimaryAction(makeStatus({ repairAction: "enable_opencu" })).ctaLabel, "一键开启并就绪");
  const mobileInstallHint = resolveMobileOpenCuPrimaryAction(makeStatus({ repairAction: "install_opencu" }));
  assert.equal(mobileInstallHint.ctaLabel, "一键修复");
  assert.equal(mobileInstallHint.repairIntent, "install");

  const caps = resolveMobileOpenCuCapabilities(makeStatus({ refreshing: true }));
  assert.equal(caps.engineLabel, "v0.9.5 原生引擎");
  assert.equal(caps.visionOcrLabel, "文字识别就绪");
  assert.equal(caps.virtualDesktopLabel, "虚拟桌面就绪");
  assert.equal(caps.refreshing, true);

  const noVerLabel = formatMobileOpenCuEngineLabel({
    installed: true,
    runtimeMode: "pure-swift",
    version: undefined,
    upstream: { name: "Daily-AC/opencu", author: "", repoUrl: "", license: "MIT", version: "" },
  });
  assert.equal(noVerLabel, "原生引擎（版本检测中）");
  assert.equal(noVerLabel.includes("0.9.5"), false);

  const unknownConsent = resolveMobileWindowMoveConsentState(makeStatus({ windowMoveConsentAlways: undefined }));
  assert.equal(unknownConsent.state, "unknown");
  assert.equal(unknownConsent.statusLabel, "未上报");
  assert.equal(unknownConsent.statusLabel.includes("拒绝"), false);
  assert.match(MOBILE_WINDOW_MOVE_CONSENT_SCOPE_SUBTITLE, /本机当前用户.*所有应用.*会话与助理.*随时关闭撤销/);

  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const ok = await dispatchMobileSetWindowMoveConsent({
    hostId: "host-mac",
    windowMoveConsentAlways: true,
    callRpc: async (_to, method, params) => {
      sent.push({ method, params });
      return { ok: true, windowMoveConsentAlways: true };
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.windowMoveConsentAlways, true);
  assert.deepEqual(sent[0], {
    method: "cu.setWindowMoveConsent",
    params: { actor: "user", windowMoveConsentAlways: true },
  });

  const unsupported = await dispatchMobileSetWindowMoveConsent({
    hostId: "host-mac",
    windowMoveConsentAlways: true,
    callRpc: async () => {
      throw new Error("method not found");
    },
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.notice, MOBILE_WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE);

  const coalescer = createMobileCuStatusRefreshCoalescer<MobileOpenCuStatusLike>();
  let calls = 0;
  let release!: (v: MobileOpenCuStatusLike) => void;
  const gate = new Promise<MobileOpenCuStatusLike>((r) => {
    release = r;
  });
  const p1 = coalescer.runForceRefresh("h1", async () => {
    calls += 1;
    return await gate;
  });
  const p2 = coalescer.runForceRefresh("h1", async () => {
    calls += 1;
    return makeStatus({ version: "0.9.9" });
  });
  assert.equal(calls, 1);
  release(makeStatus({ version: "0.9.5", refreshing: false }));
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a?.version, "0.9.5");
  assert.equal(b?.version, "0.9.5");
  assert.equal(coalescer.hasInFlight("h1"), false);
});

test("MobileOpenCuRuntimePanel renders Toggle, scope subtitle, collapsed 高级命令行, and exact RPC / fallback behavior across Light & Dark", async () => {
  for (const dark of [false, true]) {
    host.reset();
    relayHarness.calls = [];
    const toasts: string[] = [];
    const palette = makePalette(dark);

    // 1) Not installed -> `一键开启并就绪`, `等待开启`, `等待就绪`, collapsed CLI
    const notReadyTree = host.render(MobileOpenCuRuntimePanel, {
      palette,
      cuStatusOverride: makeStatus({ installed: false, enabled: false, agentDesktopSupported: false }),
      hostIdOverride: "host-m1",
      onToast: (m: string) => toasts.push(m),
    });
    const notReadyText = collectText(notReadyTree);
    assert.ok(notReadyText.includes("一键开启并就绪"));
    assert.ok(notReadyText.includes("等待开启"));
    assert.ok(notReadyText.includes("等待就绪"));
    assert.ok(notReadyText.includes("自动记住允许窗口移入助理桌面"));
    assert.ok(notReadyText.includes("作用于本机当前用户的所有应用、会话与助理，可随时关闭撤销"));
    assert.ok(notReadyText.includes("未上报"));
    assert.ok(notReadyText.includes("高级命令行"));
    assert.equal(notReadyText.includes("hrp cu status"), false, "raw CLI MUST stay collapsed by default");

    // 2) Mount effects -> lazy-loads Toggle from ./rows and supports expanding 高级命令行
    host.flushEffects();
    await flushMicrotasks();
    const afterToggleLoad = host.render(MobileOpenCuRuntimePanel, {
      palette,
      cuStatusOverride: makeStatus({ windowMoveConsentAlways: undefined }),
      hostIdOverride: "host-m1",
      onToast: (m: string) => toasts.push(m),
    });
    const rowsToggle = findNodes(afterToggleLoad, (n) => n.props?.testID === "mobile-rows-toggle-primitive");
    assert.equal(rowsToggle.length, 1, "MobileOpenCuRuntimePanel MUST wire ./rows Toggle primitive");

    // 3) Toggle switch -> dispatches exact `{ actor: "user", windowMoveConsentAlways: true }`, handles unsupported gracefully
    relayHarness.onCall = async (_to, method) => {
      if (method === "cu.setWindowMoveConsent") throw new Error("method not found");
      return makeStatus();
    };
    await (rowsToggle[0]!.props?.onPress as () => Promise<void>)();
    await flushMicrotasks();
    const consentCall = relayHarness.calls.find((c) => c.method === "cu.setWindowMoveConsent");
    assert.deepEqual(consentCall, {
      to: "host-m1",
      method: "cu.setWindowMoveConsent",
      params: { actor: "user", windowMoveConsentAlways: true },
    });
    assert.ok(toasts.includes(MOBILE_WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE));

    // 4) Expand `高级命令行` -> reveals `hrp cu status`
    const cliToggle = findNodes(afterToggleLoad, (n) => n.props?.testID === "mobile-opencu-advanced-cli-toggle");
    assert.equal(cliToggle.length, 1);
    (cliToggle[0]!.props?.onPress as () => void)();
    const expandedTree = host.render(MobileOpenCuRuntimePanel, {
      palette,
      cuStatusOverride: makeStatus({ windowMoveConsentAlways: undefined }),
      hostIdOverride: "host-m1",
      onToast: (m: string) => toasts.push(m),
    });
    const expandedText = collectText(expandedTree);
    assert.ok(expandedText.includes("hrp cu status"));
    assert.ok(expandedText.includes(MOBILE_WINDOW_MOVE_CONSENT_UNSUPPORTED_NOTICE));
  }
});

test("MobileOpenCuRuntimePanel issues single-flight { forceRefresh: true } follow-up when fast cu.status returns refreshing: true", async () => {
  host.reset();
  storeState.devices = { "host-refresh-1": { id: "host-refresh-1", kind: "host", online: true } };
  storeState.listeners.clear();
  relayHarness.calls = [];

  let releaseFollowUp!: (v: MobileOpenCuStatusLike) => void;
  const followUpGate = new Promise<MobileOpenCuStatusLike>((r) => {
    releaseFollowUp = r;
  });

  relayHarness.onCall = async (_to, method, params) => {
    if (method === "cu.status" && params.forceRefresh === true) {
      return await followUpGate;
    }
    return makeStatus({ refreshing: true, windowMoveConsentAlways: undefined });
  };

  const palette = makePalette(false);
  host.render(MobileOpenCuRuntimePanel, { palette });
  host.flushEffects();
  await flushMicrotasks();

  const refreshingTree = host.render(MobileOpenCuRuntimePanel, { palette });
  const refreshingText = collectText(refreshingTree);
  assert.ok(refreshingText.includes("刷新中…"), `expected gentle 刷新中… indicator, got: ${refreshingText}`);
  assert.equal(refreshingText.includes("错误"), false);

  const forceRefreshCalls = relayHarness.calls.filter((c) => c.method === "cu.status" && c.params.forceRefresh === true);
  assert.equal(forceRefreshCalls.length, 1, "must dispatch exactly 1 single-flight forceRefresh follow-up");
  assert.deepEqual(forceRefreshCalls[0]!.params, { includeDevices: false, forceRefresh: true });

  releaseFollowUp(makeStatus({ refreshing: false, windowMoveConsentAlways: true }));
  await flushMicrotasks();

  const settledTree = host.render(MobileOpenCuRuntimePanel, { palette });
  const settledText = collectText(settledTree);
  assert.equal(settledText.includes("刷新中…"), false, "刷新中… must clear after forceRefresh resolves");
  assert.ok(settledText.includes("已就绪"));
  assert.ok(settledText.includes("已开启"));
});

test("Mobile OpenCU source files contain zero hardcoded hex colors, zero emojis, and zero retired wording", () => {
  for (const rel of ["src/lib/mobileOpenCuUiHelper.ts", "src/components/MobileOpenCuRuntimePanel.tsx"]) {
    const src = nodeFs.readFileSync(nodePath.resolve(MOBILE_ROOT, rel), "utf8");
    assert.equal(HEX_COLOR_RE.test(src), false, `${rel}: found hardcoded hex color`);
    assert.equal(EMOJI_RE.test(src), false, `${rel}: found emoji`);
    assert.equal(FORBIDDEN_RETIRED_RE.test(src), false, `${rel}: found retired wording`);
  }
});
