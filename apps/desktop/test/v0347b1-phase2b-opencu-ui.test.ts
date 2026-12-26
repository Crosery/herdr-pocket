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
import { describe, test } from "node:test";
import React, { createElement } from "react";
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
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "@radix-ui/react-portal") return { url: "virtual-radix-portal:", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return { format: "module", source: "export class Terminal {} export default {};", shortCircuit: true };
    }
    if (url === "virtual-radix-portal:") {
      return {
        format: "module",
        source: "export const Portal = ({ children }) => children; export const Root = Portal; export default { Portal, Root };",
        shortCircuit: true,
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", source: "export default '';", shortCircuit: true };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_RETIRED_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
const NATIVE_CONTROL_RE = /<(?:select|option)\b|<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i;

interface ReactDispatcherLike {
  useState<S>(init: S | (() => S)): [S, (next: S | ((prev: S) => S)) => void];
  useReducer<S, A>(reducer: (s: S, a: A) => S, init: S, initAction?: (arg: S) => S): [S, (a: A) => void];
  useRef<T>(init: T): { current: T };
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T;
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T;
  useEffect(fn: () => void | (() => void), deps?: readonly unknown[]): void;
  useLayoutEffect(fn: () => void | (() => void), deps?: readonly unknown[]): void;
  useContext<T>(ctx: { _currentValue: T }): T;
  useId(): string;
  useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T;
  useTransition(): [boolean, (fn: () => void) => void];
  useDeferredValue<T>(v: T): T;
  useDebugValue(): void;
  useImperativeHandle(): void;
  useInsertionEffect(): void;
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function findReactElement(
  node: unknown,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
): React.ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findReactElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<Record<string, unknown>>;
    if (predicate(el)) return el;
    const props = el.props ?? {};
    for (const key of ["children", "leadingCards", "trailingCards"]) {
      if (props[key]) {
        const hit = findReactElement(props[key], predicate);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function mountStatefulComponent<P>(Comp: (props: P) => React.ReactNode, initialProps: P) {
  const internals = (React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
  }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const hooks: unknown[] = [];
  const cleanups = new Map<number, () => void>();
  const storeUnsubs = new Map<number, () => void>();
  let currentProps = initialProps;
  let tree: React.ReactNode = null;
  let idSeq = 0;

  const render = (nextProps: P = currentProps) => {
    currentProps = nextProps;
    let cursor = 0;
    const pendingEffects: Array<{ idx: number; fn: () => void | (() => void) }> = [];
    const dispatcher: ReactDispatcherLike = {
      useState(init) {
        const idx = cursor++;
        if (idx >= hooks.length) hooks.push(typeof init === "function" ? (init as () => unknown)() : init);
        const setState = (next: unknown) => {
          hooks[idx] = typeof next === "function" ? (next as (p: unknown) => unknown)(hooks[idx]) : next;
        };
        return [hooks[idx] as never, setState as never];
      },
      useReducer(reducer, init, initAction) {
        const idx = cursor++;
        if (idx >= hooks.length) hooks.push(initAction ? initAction(init) : init);
        const dispatch = (action: never) => {
          hooks[idx] = reducer(hooks[idx] as never, action);
        };
        return [hooks[idx] as never, dispatch];
      },
      useRef(init) {
        const idx = cursor++;
        if (idx >= hooks.length) hooks.push({ current: init });
        return hooks[idx] as { current: never };
      },
      useMemo(factory, deps) {
        const idx = cursor++;
        const prev = hooks[idx] as { value: unknown; deps?: readonly unknown[] } | undefined;
        if (idx >= hooks.length || depsChanged(prev?.deps, deps)) {
          hooks[idx] = { value: factory(), deps };
        }
        return (hooks[idx] as { value: never }).value;
      },
      useCallback(fn, deps) {
        const idx = cursor++;
        const prev = hooks[idx] as { value: unknown; deps?: readonly unknown[] } | undefined;
        if (idx >= hooks.length || depsChanged(prev?.deps, deps)) {
          hooks[idx] = { value: fn, deps };
        }
        return (hooks[idx] as { value: never }).value;
      },
      useEffect(fn, deps) {
        const idx = cursor++;
        const prev = hooks[idx] as { deps?: readonly unknown[] } | undefined;
        if (idx >= hooks.length || !deps || depsChanged(prev?.deps, deps)) {
          hooks[idx] = { deps };
          pendingEffects.push({ idx, fn });
        }
      },
      useLayoutEffect(fn, deps) {
        dispatcher.useEffect(fn, deps);
      },
      useContext(ctx) {
        return ctx._currentValue;
      },
      useId() {
        const idx = cursor++;
        if (idx >= hooks.length) hooks.push(`:opencu-${idSeq++}:`);
        return hooks[idx] as string;
      },
      useSyncExternalStore(subscribe, getSnapshot) {
        const idx = cursor++;
        if (!storeUnsubs.has(idx)) storeUnsubs.set(idx, subscribe(() => {}));
        hooks[idx] = getSnapshot();
        return hooks[idx] as never;
      },
      useTransition() {
        return [false, (fn) => fn()];
      },
      useDeferredValue(v) {
        return v;
      },
      useDebugValue() {},
      useImperativeHandle() {},
      useInsertionEffect() {},
    };
    const prevH = internals.H;
    internals.H = dispatcher;
    try {
      tree = Comp(currentProps);
    } finally {
      internals.H = prevH;
    }
    for (const eff of pendingEffects) {
      const prevClean = cleanups.get(eff.idx);
      if (typeof prevClean === "function") prevClean();
      const res = eff.fn();
      if (typeof res === "function") cleanups.set(eff.idx, res);
      else cleanups.delete(eff.idx);
    }
    return tree;
  };

  const unmount = () => {
    for (const c of cleanups.values()) if (typeof c === "function") c();
    cleanups.clear();
    for (const u of storeUnsubs.values()) if (typeof u === "function") u();
    storeUnsubs.clear();
  };

  render();
  return {
    render,
    getTree: () => tree,
    find: (pred: (el: React.ReactElement<Record<string, unknown>>) => boolean) => findReactElement(tree, pred),
    unmount,
  };
}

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

  test("PluginsPane integrates OpenCuZeroBurdenPanel end-to-end: refreshing follow-up forceRefresh, consent RPC, collapsed CLI, and zero forbidden wording", async () => {
    const { ToastProvider } = await import("../src/components/PocketUI.tsx");
    const { PluginsPane } = await import("../src/views/settings/PluginsPane.tsx");
    const { DEMO_URL, mockApi } = await import("../src/lib/mock.ts");
    const { liveStore, settingsStore } = await import("../src/lib/store.ts");
    const { localHostIdStore } = await import("../src/lib/fonts.ts");
    const { clientConfigStore } = await import("../src/lib/config.ts");

    const prevSettings = settingsStore.get();
    const prevLive = liveStore.get();
    const prevLocalHostId = localHostIdStore.get();
    const prevClientConfig = clientConfigStore.get();
    const origMockCall = mockApi.call;
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;

    const statusCalls: Array<{ to: string; params: Record<string, unknown> }> = [];
    const consentCalls: Array<{ to: string; params: Record<string, unknown> }> = [];
    let consentSaved = false;
    let releaseForceRefresh!: () => void;
    let forceRefreshStarted!: () => void;
    const forceRefreshGate = new Promise<void>((res) => { releaseForceRefresh = res; });
    const forceRefreshEntered = new Promise<void>((res) => { forceRefreshStarted = res; });

    (globalThis as Record<string, unknown>).window = {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
      setInterval: () => 0,
      clearInterval() {},
    };
    (globalThis as Record<string, unknown>).requestAnimationFrame = () => 0;

    mockApi.call = (async (to: string, method: string, params: Record<string, unknown>) => {
      if (method === "cu.status") {
        statusCalls.push({ to, params: { ...(params ?? {}) } });
        if (params?.forceRefresh === true) {
          forceRefreshStarted();
          await forceRefreshGate;
          return {
            ...makeStatus({ refreshing: false, version: "0.9.5", windowMoveConsentAlways: consentSaved, installPath: "/opt/demo/opencu" }),
            sessions: [],
          };
        }
        return {
          ...makeStatus({ refreshing: true, version: "0.9.5", windowMoveConsentAlways: undefined, installPath: "/opt/demo/opencu" }),
          sessions: [],
        };
      }
      if (method === "cu.doctor") {
        return {
          ok: false,
          enabled: true,
          installed: true,
          platform: "macos" as const,
          arch: "arm64",
          checks: [
            { id: "macos_permissions", label: "macOS 辅助功能与录屏权限", status: "error" as const, detail: "缺少权限", fix: "hrp cu setup" },
          ],
        };
      }
      if (method === "cu.setWindowMoveConsent") {
        consentCalls.push({ to, params: { ...(params ?? {}) } });
        consentSaved = Boolean(params?.windowMoveConsentAlways);
        return { ok: true, windowMoveConsentAlways: consentSaved };
      }
      return origMockCall.call(mockApi, to, method as never, params as never);
    }) as typeof mockApi.call;

    let mounted: ReturnType<typeof mountStatefulComponent<{ initialTab: "all" }>> | null = null;
    try {
      settingsStore.set({ ...prevSettings, server: DEMO_URL });
      localHostIdStore.set("host-1");
      clientConfigStore.set({
        ...prevClientConfig,
        config: {
          ...prevClientConfig.config,
          plugins: { ...prevClientConfig.config.plugins, computerUse: true },
        },
      });
      liveStore.set({
        ...prevLive,
        devices: {
          "host-1": {
            id: "host-1",
            name: "Mac Studio",
            kind: "host",
            platform: "darwin",
            online: true,
            lastSeenAt: Date.now(),
          },
        },
      });

      mounted = mountStatefulComponent(PluginsPane, { initialTab: "all" });
      await forceRefreshEntered;
      // Initial mount effect fetches cu.status and, seeing refreshing: true, dispatches coalesced forceRefresh: true
      assert.equal(statusCalls.some((c) => c.to === "host-1" && c.params.forceRefresh !== true), true);
      assert.equal(
        statusCalls.filter((c) => c.to === "host-1" && c.params.forceRefresh === true).length,
        1,
        "PluginsPane MUST dispatch a single coalesced cu.status({ includeDevices: true, forceRefresh: true }) when refreshing: true",
      );

      // Render marketplace gallery while refreshing: true
      mounted.render();
      const galleryHtml = renderToStaticMarkup(createElement(ToastProvider, null, mounted.getTree()));
      assert.ok(galleryHtml.includes('data-testid="ext-plugin-card-computer-use"'));
      assert.ok(galleryHtml.includes("跨端桌面操控 (OpenCU)"));

      // Click the real OpenCU card trigger inside PluginsPane to open the integrated OpenCuZeroBurdenPanel
      const openCuTrigger = mounted.find((el) => el.props["data-card-trigger"] === "ext:computer-use");
      assert.ok(openCuTrigger, "OpenCU card trigger button must be present in PluginsPane");
      (openCuTrigger.props.onClick as () => void)();
      mounted.render();
      // Let cu.doctor effect settle + complete coalesced forceRefresh
      releaseForceRefresh();
      await new Promise((r) => setTimeout(r, 20));
      mounted.render();

      const detailHtml = renderToStaticMarkup(createElement(ToastProvider, null, mounted.getTree()));
      assert.ok(detailHtml.includes('data-testid="ext-detail-computer-use"'));
      assert.match(detailHtml, /data-testid="opencu-detail-upstream"[^>]*>[\s\S]*?Daily-AC\/opencu[\s\S]*?v0\.9\.5/);
      assert.ok(detailHtml.includes('data-testid="opencu-zero-burden-hero"'));
      assert.match(detailHtml, /data-testid="opencu-primary-cta"[^>]*>[\s\S]*?一键修复/);
      assert.ok(detailHtml.includes('data-testid="opencu-window-move-consent-switch"'));
      assert.match(detailHtml, /作用于本机当前用户的所有应用、会话与助理，可随时关闭撤销/);

      // Collapsed 高级命令行 with zero raw hrp command outside <details>
      const detailsIdx = detailHtml.indexOf('data-testid="opencu-cli-snippets-details"');
      assert.ok(detailsIdx > 0, "Integrated PluginsPane OpenCU detail must render collapsed 高级命令行");
      const detailsOpeningTag = detailHtml.slice(detailHtml.lastIndexOf("<details", detailsIdx), detailHtml.indexOf(">", detailsIdx) + 1);
      assert.equal(/\bopen\b/.test(detailsOpeningTag), false, "高级命令行 MUST be collapsed by default");
      assert.match(detailHtml, /<summary[^>]*>高级命令行<\/summary>/);
      assert.equal(/\bhrp\s+(?:cu|config|plugin)\b/.test(detailHtml.slice(0, detailsIdx)), false);

      // Trigger real onToggleWindowMoveConsent(true) wired by PluginsPane to OpenCuZeroBurdenPanel
      const panelEl = mounted.find((el) => typeof el.props.onToggleWindowMoveConsent === "function");
      assert.ok(panelEl, "PluginsPane must render OpenCuZeroBurdenPanel with onToggleWindowMoveConsent handler");
      await (panelEl.props.onToggleWindowMoveConsent as (next: boolean) => Promise<void> | void)(true);
      await new Promise((r) => setTimeout(r, 20));
      mounted.render();
      assert.equal(consentCalls.length, 1);
      assert.deepEqual(consentCalls[0], {
        to: "host-1",
        params: { actor: "user", windowMoveConsentAlways: true },
      });
      const afterConsentHtml = renderToStaticMarkup(createElement(ToastProvider, null, mounted.getTree()));
      assert.match(afterConsentHtml, /data-testid="opencu-window-move-consent-state"[^>]*>[\s\S]*?已开启/);

      // Bidirectional reversibility: click back button to return to marketplace gallery
      const backBtn = mounted.find((el) => el.props["data-testid"] === "ext-detail-back-btn");
      assert.ok(backBtn, "Detail view must provide 1-click back button");
      (backBtn.props.onClick as () => void)();
      mounted.render();
      const returnedHtml = renderToStaticMarkup(createElement(ToastProvider, null, mounted.getTree()));
      assert.equal(returnedHtml.includes('data-testid="ext-detail-computer-use"'), false);
      assert.ok(returnedHtml.includes('data-testid="ext-plugin-card-computer-use"'));

      // Real rendered HTML guardrails across gallery & OpenCU detail views
      for (const [label, html] of [
        ["PluginsPane(gallery)", galleryHtml],
        ["PluginsPane(opencu-detail)", detailHtml],
        ["PluginsPane(after-consent)", afterConsentHtml],
      ] as const) {
        assert.equal(FORBIDDEN_RETIRED_RE.test(html), false, `${label}: found retired copy`);
        assert.equal(EMOJI_RE.test(html), false, `${label}: found emoji`);
        assert.equal(NATIVE_CONTROL_RE.test(html), false, `${label}: found native OS control`);
        assert.equal(html.includes("/v1/assistant/"), false, `${label}: leaked raw /v1/assistant/ path`);
      }
    } finally {
      mounted?.unmount();
      mockApi.call = origMockCall;
      settingsStore.set(prevSettings);
      liveStore.set(prevLive);
      localHostIdStore.set(prevLocalHostId);
      clientConfigStore.set(prevClientConfig);
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
      if (prevRaf === undefined) delete (globalThis as Record<string, unknown>).requestAnimationFrame;
      else (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf;
    }
  });
});
