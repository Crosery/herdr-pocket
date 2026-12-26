/**
 * Permanent deterministic regression suite for v0.3.47-beta.1 Phase 3 (Track P3-2):
 * 1. Formal Settings Graduation:
 *    - LookGraduatedControls inside LookPane (`chatTurnRail`, `spaceGroups`, `closeIdleAgentWithoutConfirm`)
 *    - MachinesGraduatedSection inside MachinesPane (`hrpAutoCollab`, `swarmHiveView`, `dshTuiAdapter`,
 *      and `pocket:open-workspace-import` CustomEvent dispatch)
 *    - ExperimentalPane primary section strictly 2 real experimental cards (`exp-card-live-avatar-diy`,
 *      `exp-card-tea-house`) + default-collapsed compatibility disclosure preserving all 7 graduated testids
 *    - SettingsFrame search keyword routing & ExperimentalPane subtitle
 * 2. PluginsPane single-source-of-truth workflow bindings (ZERO fake localStorage switches, ZERO hardcoded 30,
 *    ZERO `.pk-badge` inside plugin cards, honest `builtin-readonly` state resolution)
 * 3. Honest Verification Tiers & Optional Enhancement Separation across Desktop & Mobile helpers + forms
 * 4. In-place `PluginAutoSetupPanel` + `pluginAutoSetupClient` against a real ephemeral HTTP server:
 *    - Strict `objectWithKeys` allowlist enforcement on `/setup/diagnose`, `/setup/prepare`, `/setup/apply`
 *    - `inherit_assistant` (`safeAuto: true`) pre-checked vs `enable_plugin` / `live_probe` (`requiresHuman: true`) unchecked by default
 *    - `request_secret` / `local_runtime` guidance-only (never submitted in `confirmStepIds`)
 *    - `planRev` / `expiresAt` expiration guard & HTTP 409 conflict prompting regeneration (never silent retry)
 *    - HTTP 404 legacy relay graceful local diagnosis fallback without crashing
 *    - Isolated sealed secret input saving via callback (zero chat mutation, zero plaintext DOM leak)
 *    - Honest `changed: false` & `live_verified` gating
 * 5. Brand purity, zero emojis, zero raw `/v1/assistant/` in rendered HTML, zero native OS controls.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import type net from "node:net";
import { describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { getOfficialAssistantPluginMeta } from "@herdr-pocket/protocol";
import {
  PLUGIN_AUTO_REUSE_BADGE_BASE,
  PLUGIN_LOCAL_READY_LABEL,
  PLUGIN_STATIC_UNVERIFIED_LABEL,
  PLUGIN_VERIFIED_LIVE_LABEL,
  resolvePluginHardBlockRepairCta,
  resolvePluginOptionalEnhancement,
  resolvePluginVerificationStatus,
} from "../src/lib/pluginZeroBurdenHelper.ts";
import {
  MOBILE_PLUGIN_AUTO_REUSE_UNVERIFIED_LABEL,
  MOBILE_PLUGIN_LOCAL_READY_LABEL,
  MOBILE_PLUGIN_STATIC_UNVERIFIED_LABEL,
  MOBILE_PLUGIN_VERIFIED_LIVE_LABEL,
  resolvePluginHardBlockRepairCta as resolveMobileHardBlockRepairCta,
  resolvePluginOptionalEnhancement as resolveMobileOptionalEnhancement,
  resolvePluginVerificationStatus as resolveMobileVerificationStatus,
} from "../../mobile/src/lib/mobilePluginZeroBurdenHelper.ts";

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

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { LookGraduatedControls } = await import("../src/views/settings/LookGraduatedControls.tsx");
const { MachinesGraduatedSection, OPEN_WORKSPACE_IMPORT_EVENT } = await import(
  "../src/views/settings/MachinesGraduatedSection.tsx"
);
const { ExperimentalPane } = await import("../src/views/settings/ExperimentalPane.tsx");
const { SETTINGS_ITEMS } = await import("../src/views/settings/SettingsFrame.tsx");
const { LookPane } = await import("../src/views/settings/FramePanes.tsx");
const {
  AGENT_WORKFLOW_PLUGINS,
  PluginsPane,
  resolveAgentWorkflowCardState,
} = await import("../src/views/settings/PluginsPane.tsx");
const { SdkPluginSettingsForm } = await import("../src/components/SdkPluginSettingsForm.tsx");
const { PluginAutoSetupPanel } = await import("../src/components/PluginAutoSetupPanel.tsx");
const {
  PLUGIN_SETUP_TOKEN_RE,
  PluginSetupConflictError,
  applyPluginSetup,
  createPluginSetupRequestId,
  diagnosePluginSetup,
  isPluginSetupPlanExpired,
  preparePluginSetup,
  sanitizeConfirmStepIds,
} = await import("../src/lib/pluginAutoSetupClient.ts");
const { assistantStore } = await import("../src/lib/assistant.ts");
const { autoResumeStore, setAutoWakeSleepingOnOpen, setDefaultAutoResumeEnabled } = await import(
  "../src/lib/autoResume.ts"
);
const { clientConfigStore, setConfig } = await import("../src/lib/config.ts");
const { quotaAlertPrefsStore, setQuotaAlertsEnabled } = await import("../src/lib/hostQuotasStore.ts");
const { settingsStore, updateSettings } = await import("../src/lib/store.ts");
const { shellStore } = await import("../src/shell/shellStore.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_WORDING_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
const VISIBLE_NATIVE_SELECT_RE = /<select(?![^>]*\baria-hidden="true")[^>]*>/i;
const NATIVE_INPUT_CONTROL_RE = /<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i;

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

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
        if (idx >= hooks.length) hooks.push(`:p3-${idSeq++}:`);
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
    toHtml: () => renderToStaticMarkup(React.createElement(ToastProvider, null, tree)),
    find: (pred: (el: React.ReactElement<Record<string, unknown>>) => boolean) => findReactElement(tree, pred),
    unmount,
  };
}

function assertCleanHtml(label: string, html: string): void {
  assert.ok(html.length > 0, `${label}: non-empty HTML expected`);
  assert.equal(EMOJI_RE.test(html), false, `${label}: must contain ZERO emojis`);
  assert.equal(FORBIDDEN_WORDING_RE.test(html), false, `${label}: must contain ZERO forbidden copy`);
  assert.equal(VISIBLE_NATIVE_SELECT_RE.test(html), false, `${label}: must contain ZERO visible native <select>`);
  assert.equal(NATIVE_INPUT_CONTROL_RE.test(html), false, `${label}: must contain ZERO native checkbox/radio/etc.`);
  assert.equal(html.includes("/v1/assistant/"), false, `${label}: must never leak raw /v1/assistant/ path`);
}

describe("v0.3.47-beta.1 Phase 3 (Track P3-2): Settings Graduation, Real Workflow Bindings & In-Place Plugin Auto-Setup", () => {
  test("1. LookGraduatedControls inside LookPane binds chatTurnRail, spaceGroups, and closeIdleAgentWithoutConfirm", async () => {
    const prevClient = clientConfigStore.get();
    const prevSettings = settingsStore.get();
    const m = mountStatefulComponent(LookGraduatedControls, {});
    try {
      const lookPaneHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(LookPane)));
      assert.ok(lookPaneHtml.includes('data-testid="look-graduated-controls"'));
      assert.ok(lookPaneHtml.includes('data-testid="look-chat-turn-rail-switch"'));
      assert.ok(lookPaneHtml.includes('data-testid="look-space-groups-switch"'));
      assert.ok(lookPaneHtml.includes('data-testid="look-idle-close-switch"'));
      assertCleanHtml("LookGraduatedControls", m.toHtml());

      // Defaults: chatTurnRail ON, spaceGroups ON, closeIdleAgentWithoutConfirm OFF
      const railSw = m.find((el) => el.props["data-testid"] === "look-chat-turn-rail-switch")!;
      const groupSw = m.find((el) => el.props["data-testid"] === "look-space-groups-switch")!;
      const idleSw = m.find((el) => el.props["data-testid"] === "look-idle-close-switch")!;
      assert.equal(railSw.props.checked, true);
      assert.equal(groupSw.props.checked, true);
      assert.equal(idleSw.props.checked, false);

      // Interactive toggles mutate real stores
      (railSw.props.onCheckedChange as (v: boolean) => void)(false);
      (groupSw.props.onCheckedChange as (v: boolean) => void)(false);
      (idleSw.props.onCheckedChange as (v: boolean) => void)(true);
      await waitUntil(() => clientConfigStore.get().config.experimental.chatTurnRail === false, "chatTurnRail false");
      assert.equal(clientConfigStore.get().config.experimental.spaceGroups, false);
      assert.equal(settingsStore.get().closeIdleAgentWithoutConfirm, true);
    } finally {
      m.unmount();
      clientConfigStore.set(prevClient);
      updateSettings({ closeIdleAgentWithoutConfirm: Boolean(prevSettings.closeIdleAgentWithoutConfirm) });
    }
  });

  test("2. MachinesGraduatedSection binds hrpAutoCollab, swarmHiveView, dshTuiAdapter and dispatches pocket:open-workspace-import", async () => {
    const prevClient = clientConfigStore.get();
    const dispatchedEvents: string[] = [];
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevCustomEvent = (globalThis as Record<string, unknown>).CustomEvent;
    if (typeof prevWindow === "undefined") {
      (globalThis as Record<string, unknown>).window = {
        dispatchEvent(ev: { type: string }) {
          dispatchedEvents.push(ev.type);
          return true;
        },
      };
    } else {
      const origDispatch = (prevWindow as EventTarget).dispatchEvent.bind(prevWindow);
      (prevWindow as { dispatchEvent: (e: Event) => boolean }).dispatchEvent = (ev: Event) => {
        dispatchedEvents.push(ev.type);
        return origDispatch(ev);
      };
    }
    if (typeof prevCustomEvent === "undefined") {
      (globalThis as Record<string, unknown>).CustomEvent = class {
        type: string;
        constructor(type: string) {
          this.type = type;
        }
      };
    }

    const m = mountStatefulComponent(MachinesGraduatedSection, {});
    try {
      const html = m.toHtml();
      assert.ok(html.includes('data-testid="machines-hrp-auto-collab-switch"'));
      assert.ok(html.includes('data-testid="machines-swarm-hive-switch"'));
      assert.ok(html.includes('data-testid="machines-dsh-tui-switch"'));
      assert.ok(html.includes('data-testid="machines-import-workspace-btn"'));
      assert.ok(html.includes("从本机已有工作区导入"));
      assertCleanHtml("MachinesGraduatedSection", html);

      const swarmSw = m.find((el) => el.props["data-testid"] === "machines-swarm-hive-switch")!;
      const dshSw = m.find((el) => el.props["data-testid"] === "machines-dsh-tui-switch")!;
      const importBtn = m.find((el) => el.props["data-testid"] === "machines-import-workspace-btn")!;

      (swarmSw.props.onCheckedChange as (v: boolean) => void)(false);
      (dshSw.props.onCheckedChange as (v: boolean) => void)(false);
      await waitUntil(() => clientConfigStore.get().config.experimental.swarmHiveView === false, "swarmHiveView false");
      assert.equal(clientConfigStore.get().config.experimental.dshTuiAdapter, false);

      (importBtn.props.onClick as () => void)();
      assert.ok(dispatchedEvents.includes(OPEN_WORKSPACE_IMPORT_EVENT));
    } finally {
      m.unmount();
      clientConfigStore.set(prevClient);
      if (typeof prevWindow === "undefined") delete (globalThis as Record<string, unknown>).window;
      if (typeof prevCustomEvent === "undefined") delete (globalThis as Record<string, unknown>).CustomEvent;
    }
  });

  test("3. ExperimentalPane shows strictly 2 primary cards + default-collapsed 7-switch compatibility fold, and SettingsFrame indexes graduated controls", async () => {
    const prevClient = clientConfigStore.get();
    try {
      await setConfig("experimental.swarmHiveView", false);
      const html = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ExperimentalPane)));
      assertCleanHtml("ExperimentalPane", html);

      // Primary section contains strictly ONLY 2 experimental cards
      const primaryStart = html.indexOf('data-testid="exp-primary-cards"');
      const foldStart = html.indexOf('<details class="exp-graduated-fold"');
      assert.ok(primaryStart > 0 && foldStart > primaryStart);
      const primarySlice = html.slice(primaryStart, foldStart);
      assert.equal((primarySlice.match(/class="sf-net-card"/g) ?? []).length, 2);
      assert.ok(primarySlice.includes('data-testid="exp-live-avatar-diy-switch"'));
      assert.ok(primarySlice.includes('data-testid="exp-tea-house-switch"'));
      assert.equal(primarySlice.includes("exp-ai-browser-switch"), false);
      assert.equal(primarySlice.includes("exp-opencu-switch"), false);

      // Collapsed compatibility disclosure preserves ALL 7 graduated switches sharing real keys
      const foldTag = html.match(/<details[^>]*class="exp-graduated-fold"[^>]*>/)?.[0] ?? "";
      assert.ok(foldTag.length > 0);
      assert.equal(/\bopen\b/.test(foldTag), false, "Graduated compatibility disclosure must default collapsed");
      const foldSlice = html.slice(foldStart);
      assert.ok(foldSlice.includes("已转正的内置能力 · 已迁至正式设置（兼容开关）"));
      for (const tid of [
        "exp-ai-browser-switch",
        "exp-chat-turn-rail-switch",
        "exp-opencu-switch",
        "exp-space-groups-switch",
        "exp-hrp-auto-collab-switch",
        "exp-swarm-hive-switch",
        "exp-dsh-tui-switch",
      ]) {
        assert.ok(foldSlice.includes(`data-testid="${tid}"`), `Expected compatibility switch ${tid}`);
      }
      // Single source of truth: swarmHiveView=false reflected in ExperimentalPane switch
      const swarmSwitchTag = foldSlice.match(/<button\b[^>]*data-testid="exp-swarm-hive-switch"[^>]*>/)?.[0] ?? "";
      assert.ok(swarmSwitchTag.includes('aria-checked="false"'));

      // SettingsFrame search keywords & subtitle updates
      const lookItem = SETTINGS_ITEMS.find((i) => i.id === "look")!;
      const machinesItem = SETTINGS_ITEMS.find((i) => i.id === "machines")!;
      const expItem = SETTINGS_ITEMS.find((i) => i.id === "experimental")!;
      for (const kw of ["轮次刻度", "空间组合", "免确认", "空闲关闭"]) {
        assert.ok(lookItem.keys.includes(kw), `look nav keys missing "${kw}"`);
      }
      for (const kw of ["工作区导入", "蜂群", "dsh"]) {
        assert.ok(machinesItem.keys.includes(kw), `machines nav keys missing "${kw}"`);
      }
      assert.equal(expItem.subtitle, "动态形象工坊与伙伴");
    } finally {
      clientConfigStore.set(prevClient);
    }
  });

  test("4. PluginsPane binds workflow switches to real runtime stores/configs, supports honest readonly built-in items, and has zero hardcoded 30 or card .pk-badge", async () => {
    const prevClient = clientConfigStore.get();
    const prevAutoResume = autoResumeStore.get();
    const prevQuota = quotaAlertPrefsStore.get();

    const readonlyRes = resolveAgentWorkflowCardState(
      { binding: { kind: "builtin-readonly", targetSection: "machines", actionLabel: "查看" } },
      {
        hrpAutoCollab: true,
        swarmHiveView: true,
        dshTuiAdapter: true,
        autoResumeDefault: true,
        autoWakeSleeping: true,
        quotaAlertsEnabled: true,
      },
    );
    assert.deepEqual(readonlyRes, { interactive: false, enabled: true, statusLabel: "内置能力" });
    assert.equal(AGENT_WORKFLOW_PLUGINS.length, 5);

    const m = mountStatefulComponent(PluginsPane, { initialTab: "plugins" });
    try {
      const html = m.toHtml();
      assertCleanHtml("PluginsPane", html);

      // Audience count is dynamically computed (clean offline count = 22 or 23, NEVER hardcoded 30)
      const allBtnText = html.match(/data-testid="marketplace-audience-all"[\s\S]*?<\/button>/)?.[0] ?? "";
      const countMatch = allBtnText.match(/mkt-audience-count">(\d+)</);
      assert.ok(countMatch, "Expected dynamic audience count in marketplace-audience-all");
      const renderedTotal = Number(countMatch[1]);
      assert.notEqual(renderedTotal, 30, "Clean offline marketplace count must NEVER be hardcoded 30");
      assert.ok(renderedTotal >= 20 && renderedTotal <= 25, `Expected realistic offline count around 22, got ${renderedTotal}`);

      // Toggle Swarm workflow switch -> mutates real experimental.swarmHiveView
      const swarmSwitch = m.find((el) => el.props["data-testid"] === "agent-workflow-switch-swarm-hive-orchestrator")!;
      assert.ok(swarmSwitch);
      (swarmSwitch.props.onCheckedChange as (v: boolean) => void)(false);
      await waitUntil(() => clientConfigStore.get().config.experimental.swarmHiveView === false, "swarm toggle -> config");

      // Toggle HRP workflow switch -> mutates real experimental.hrpAutoCollab
      const hrpSwitch = m.find((el) => el.props["data-testid"] === "agent-workflow-switch-hrp-task-bridge")!;
      (hrpSwitch.props.onCheckedChange as (v: boolean) => void)(false);
      await waitUntil(() => clientConfigStore.get().config.experimental.hrpAutoCollab === false, "hrp toggle -> config");

      // Toggle Auto-resume, Sleeping-wake, and Quota-sentinel -> mutate real stores
      const autoResumeSw = m.find((el) => el.props["data-testid"] === "agent-workflow-switch-auto-resume-guard")!;
      (autoResumeSw.props.onCheckedChange as (v: boolean) => void)(false);
      assert.equal(autoResumeStore.get().defaultEnabled, false);

      const wakeSw = m.find((el) => el.props["data-testid"] === "agent-workflow-switch-sleeping-click-to-resume")!;
      (wakeSw.props.onCheckedChange as (v: boolean) => void)(false);
      assert.equal(autoResumeStore.get().autoWakeSleepingOnOpen, false);

      const quotaSw = m.find((el) => el.props["data-testid"] === "agent-workflow-switch-quota-spend-sentinel")!;
      (quotaSw.props.onCheckedChange as (v: boolean) => void)(false);
      assert.equal(quotaAlertPrefsStore.get().alertsEnabled, false);

      // Zero .pk-badge inside any sdk-plugin-card-* or agent-workflow-card-*
      const cards = [...html.matchAll(/<article\b[^>]*data-testid="(?:sdk-plugin|agent-workflow)-card-[^"]+"[^>]*>[\s\S]*?<\/article>/g)];
      assert.ok(cards.length >= 15);
      for (const c of cards) {
        assert.equal(c[0].includes("pk-badge"), false, "Catalog cards must NEVER contain .pk-badge");
      }
    } finally {
      m.unmount();
      clientConfigStore.set(prevClient);
      setDefaultAutoResumeEnabled(prevAutoResume.defaultEnabled);
      setAutoWakeSleepingOnOpen(prevAutoResume.autoWakeSleepingOnOpen);
      setQuotaAlertsEnabled(prevQuota.alertsEnabled);
    }
  });

  test("5. Honest verification tiers & optional enhancement separation work identically on Desktop & Mobile helpers and SdkPluginSettingsForm", () => {
    const sticker = getOfficialAssistantPluginMeta("sticker-studio")!;
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;

    // Desktop + Mobile verification status parity
    assert.equal(
      resolvePluginVerificationStatus({ health: { ok: true, state: "ready", message: "ok", verificationLevel: "live_verified" } })?.label,
      PLUGIN_VERIFIED_LIVE_LABEL,
    );
    assert.equal(
      resolveMobileVerificationStatus({ health: { ok: true, state: "ready", message: "ok", verificationLevel: "live_verified" } })?.label,
      MOBILE_PLUGIN_VERIFIED_LIVE_LABEL,
    );

    assert.equal(
      resolvePluginVerificationStatus({ health: { ok: true, state: "ready", message: "ok", verificationLevel: "local_ready" } })?.label,
      PLUGIN_LOCAL_READY_LABEL,
    );
    assert.equal(
      resolveMobileVerificationStatus({ health: { ok: true, state: "ready", message: "ok", verificationLevel: "local_ready" } })?.label,
      MOBILE_PLUGIN_LOCAL_READY_LABEL,
    );

    assert.equal(
      resolvePluginVerificationStatus({
        health: { ok: true, state: "ready", message: "ok", inheritedFromAssistant: true, verificationLevel: "static_config" },
      })?.label,
      PLUGIN_AUTO_REUSE_BADGE_BASE,
    );
    assert.equal(
      resolveMobileVerificationStatus({
        health: { ok: true, state: "ready", message: "ok", inheritedFromAssistant: true, verificationLevel: "static_config" },
      })?.label,
      MOBILE_PLUGIN_AUTO_REUSE_UNVERIFIED_LABEL,
    );

    assert.equal(
      resolvePluginVerificationStatus({
        health: { ok: true, state: "ready", message: "ok", verificationLevel: "static_config" },
        hasExplicitConfig: true,
      })?.label,
      PLUGIN_STATIC_UNVERIFIED_LABEL,
    );
    assert.equal(
      resolveMobileVerificationStatus({
        health: { ok: true, state: "ready", message: "ok", verificationLevel: "unverified" },
        hasExplicitConfig: true,
      })?.label,
      MOBILE_PLUGIN_STATIC_UNVERIFIED_LABEL,
    );

    // Local-ready + optional paid enhancement -> stays 本地可用, NEVER hard block, NEVER auto-enables
    const optHealth = {
      ok: true,
      state: "ready" as const,
      message: "本地矢量贴纸已就绪",
      verificationLevel: "local_ready" as const,
      optionalEnhancement: { dependencyId: "image-gen", label: "AI 生图", mayIncurCost: true },
    };
    const deskOpt = resolvePluginOptionalEnhancement(optHealth);
    const mobOpt = resolveMobileOptionalEnhancement(optHealth);
    assert.ok(deskOpt && mobOpt);
    assert.equal(deskOpt.statusLabel, "本地可用");
    assert.equal(deskOpt.calloutText, "可按需开启「AI 生图」解锁进阶能力");
    assert.equal(deskOpt.mayIncurCost, true);
    assert.ok(deskOpt.costNotice?.includes("费用"));
    assert.equal(mobOpt.calloutText, deskOpt.calloutText);
    assert.equal(resolvePluginHardBlockRepairCta(optHealth), null);
    assert.equal(resolveMobileHardBlockRepairCta(optHealth), null);

    // Render SdkPluginSettingsForm with local_ready + optionalEnhancement: zero auto-toggle, soft opt-in only
    const toggled: Array<[string, boolean]> = [];
    const formHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(SdkPluginSettingsForm, {
          entry: imageGen,
          savedCfg: { values: {}, secrets: {}, health: optHealth },
          draft: { values: {}, secrets: {}, clearSecrets: {} },
          busy: false,
          testing: false,
          serverConnected: true,
          onUpdateField: () => {},
          onUpdateSecret: () => {},
          onClearSecret: () => {},
          onSave: () => {},
          onTest: () => {},
          onTogglePlugin: (id, next) => {
            toggled.push([id, next]);
          },
        }),
      ),
    );
    assertCleanHtml("SdkPluginSettingsForm(optionalEnhancement)", formHtml);
    assert.ok(formHtml.includes(`data-testid="sdk-plugin-optional-enhancement-${imageGen.id}"`));
    assert.ok(formHtml.includes("本地可用"));
    assert.ok(formHtml.includes("可按需开启「AI 生图」解锁进阶能力"));
    assert.equal(formHtml.includes(`data-testid="sdk-plugin-repair-bar-${imageGen.id}"`), false);
    assert.deepEqual(toggled, [], "Must NEVER auto-enable optional paid dependency on render");
    assert.ok(sticker.id === "sticker-studio");
  });

  test("6. PluginAutoSetupPanel + pluginAutoSetupClient enforce strict allowlist keys, step confirmations, planRev/expiresAt/409, 404 fallback, isolated secrets & in-place guarantees over real HTTP", async (t) => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const reqIdSample = createPluginSetupRequestId("image-gen", "plan-1", 2);
    assert.ok(PLUGIN_SETUP_TOKEN_RE.test(reqIdSample));
    assert.deepEqual(sanitizeConfirmStepIds(["s1", "s1", "s2", "s3", "s4", "bad id!"]), ["s1", "s2", "s3"]);

    type ServerMode = "normal" | "unchanged" | "conflict409" | "expired" | "legacy404" | "needsSecret";
    let mode: ServerMode = "normal";
    const recordedBodies: Array<{ route: string; body: Record<string, unknown> }> = [];

    const checkKeys = (body: Record<string, unknown>, allowed: readonly string[]) => {
      const allowedSet = new Set(allowed);
      for (const k of Object.keys(body)) {
        if (!allowedSet.has(k)) return k;
      }
      return null;
    };

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", Connection: "close" });
        res.end(JSON.stringify(payload));
      };
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      recordedBodies.push({ route: url.pathname, body });

      if (mode === "legacy404") {
        return send(404, { error: { code: "not_found", message: "Not found" } });
      }

      if (url.pathname.endsWith("/setup/diagnose")) {
        const extra = checkKeys(body, ["deviceId"]);
        if (extra) return send(400, { error: { code: "bad_request", message: `unexpected key ${extra}` } });
        return send(200, {
          pluginId: "image-gen",
          readiness: mode === "needsSecret" ? "needs_config" : "ready",
          verificationLevel: mode === "needsSecret" ? "unverified" : "static_config",
          checkedAt: Date.now(),
          enabled: false,
          deviceId: body.deviceId,
          configSource: mode === "needsSecret" ? "defaults" : "assistant",
          missingRequired: mode === "needsSecret" ? ["API Key"] : [],
          optionalEnhancements: [{ dependencyId: "video-gen", label: "AI 生视频", mayIncurCost: true }],
          canReuseAssistant: mode !== "needsSecret",
          needsHumanSecret: mode === "needsSecret",
          needsLocalRuntime: false,
          summary: mode === "needsSecret" ? "请先在密封密钥框填入独立密钥" : "可复用小羊当前模型，待勾选启用与探测",
        });
      }

      if (url.pathname.endsWith("/setup/prepare")) {
        const extra = checkKeys(body, ["goal", "deviceId", "includeLiveProbe"]);
        if (extra) return send(400, { error: { code: "bad_request", message: `unexpected key ${extra}` } });
        return send(200, {
          planId: "plan-img-01",
          planRev: 3,
          expiresAt: mode === "expired" ? Date.now() - 5_000 : Date.now() + 120_000,
          canAutoApply: mode !== "needsSecret",
          steps:
            mode === "needsSecret"
              ? [{ id: "step-secret", kind: "request_secret", title: "在下方密封框填写独立密钥", safeAuto: false, requiresHuman: true }]
              : [
                  { id: "step-inherit", kind: "inherit_assistant", title: "复用小羊当前模型", safeAuto: true, requiresHuman: false },
                  { id: "step-enable", kind: "enable_plugin", title: "启用 AI 生图扩展", safeAuto: false, requiresHuman: true },
                  { id: "step-probe", kind: "live_probe", title: "发起一次联网探测验证", safeAuto: false, requiresHuman: true, mayIncurCost: true },
                ],
        });
      }

      if (url.pathname.endsWith("/setup/apply")) {
        const extra = checkKeys(body, ["planId", "planRev", "requestId", "confirmStepIds", "deviceId"]);
        if (extra) return send(400, { error: { code: "bad_request", message: `unexpected key ${extra}` } });
        assert.equal(body.planId, "plan-img-01");
        assert.equal(body.planRev, 3);
        assert.ok(PLUGIN_SETUP_TOKEN_RE.test(String(body.requestId)));
        const confirmIds = body.confirmStepIds as string[];
        assert.ok(Array.isArray(confirmIds) && confirmIds.length <= 3);
        if (mode === "conflict409") {
          return send(409, { error: { code: "plan_conflict", message: "方案版本冲突，请重新生成" } });
        }
        const liveProbed = confirmIds.includes("step-probe");
        const changed = mode !== "unchanged";
        return send(200, {
          ok: true,
          changed,
          pluginId: "image-gen",
          enabled: confirmIds.includes("step-enable"),
          appliedStepIds: confirmIds,
          diagnosis: {
            pluginId: "image-gen",
            readiness: "ready",
            verificationLevel: liveProbed ? "live_verified" : "static_config",
            checkedAt: Date.now(),
            enabled: confirmIds.includes("step-enable"),
            configSource: "assistant",
            missingRequired: [],
            optionalEnhancements: [],
            canReuseAssistant: true,
            needsHumanSecret: false,
            needsLocalRuntime: false,
            summary: liveProbed ? "已完成联网验证并启用" : "已按所选步骤更新参数（尚未联网验证）",
          },
          summary: changed
            ? liveProbed
              ? "已启用并完成真实联网验证"
              : "已复用小羊模型并启用扩展"
            : "当前参数与方案一致，未产生变更",
        });
      }

      return send(404, { error: { code: "not_found", message: "unknown" } });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    const prevSettings = settingsStore.get();
    const prevAssistant = assistantStore.get();
    const prevShell = shellStore.get();

    const savedSecrets: Array<{ key: string; value: string }> = [];
    const appliedCalls: unknown[] = [];
    let panelMount: ReturnType<typeof mountStatefulComponent<React.ComponentProps<typeof PluginAutoSetupPanel>>> | null = null;

    t.after(async () => {
      panelMount?.unmount();
      settingsStore.set(prevSettings);
      assistantStore.set(prevAssistant);
      shellStore.set(prevShell);
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    settingsStore.set({ ...prevSettings, server: `http://127.0.0.1:${port}` });
    shellStore.set({ ...prevShell, settings: "plugins" });
    const initialAssistantItemsLen = assistantStore.get().items.length;

    panelMount = mountStatefulComponent(PluginAutoSetupPanel, {
      entry: imageGen,
      enabled: false,
      savedCfg: { values: {}, secrets: {} },
      serverConnected: true,
      deviceId: "host-dev-01",
      onSaveSecret: async (key, value) => {
        savedSecrets.push({ key, value });
      },
      onApplied: (res) => {
        appliedCalls.push(res);
      },
    });

    // (a) Normal flow: click 让小羊帮我配好 -> diagnose + prepare with deviceId; ONLY inherit_assistant pre-checked!
    const setupBtn = panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-btn")!;
    assert.ok(setupBtn);
    (setupBtn.props.onClick as () => void)();
    await waitUntil(() => recordedBodies.some((r) => r.route.endsWith("/setup/prepare")), "prepare completed");
    await new Promise((r) => setImmediate(r));
    panelMount.render();

    assert.deepEqual(recordedBodies[0]?.body, { deviceId: "host-dev-01" });
    assert.deepEqual(recordedBodies[1]?.body, { goal: "configure_and_enable", deviceId: "host-dev-01" });

    const planHtml = panelMount.toHtml();
    assertCleanHtml("PluginAutoSetupPanel(plan)", planHtml);
    assert.ok(planHtml.includes("可复用小羊当前模型"));
    assert.equal(planHtml.includes("已联网验证"), false, "Must NOT claim 已联网验证 before live probe");

    // Check default checkbox states: inherit_assistant checked=true; enable_plugin & live_probe checked=false!
    const stepInheritEl = panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-step-step-inherit")!;
    const stepEnableEl = panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-step-step-enable")!;
    const stepProbeEl = panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-step-step-probe")!;
    const cbInherit = findReactElement(stepInheritEl, (el) => typeof el.props.onCheckedChange === "function")!;
    const cbEnable = findReactElement(stepEnableEl, (el) => typeof el.props.onCheckedChange === "function")!;
    const cbProbe = findReactElement(stepProbeEl, (el) => typeof el.props.onCheckedChange === "function")!;
    assert.equal(cbInherit.props.checked, true);
    assert.equal(cbEnable.props.checked, false);
    assert.equal(cbProbe.props.checked, false);

    // User explicitly checks enable_plugin AND live_probe, then clicks 一键应用
    (cbEnable.props.onCheckedChange as (v: boolean) => void)(true);
    (cbProbe.props.onCheckedChange as (v: boolean) => void)(true);
    panelMount.render();

    const applyBtn = panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-apply-btn")!;
    (applyBtn.props.onClick as () => void)();
    await waitUntil(() => appliedCalls.length === 1, "apply completed");
    await new Promise((r) => setImmediate(r));
    panelMount.render();

    const applyBody = recordedBodies.find((r) => r.route.endsWith("/setup/apply"))!.body;
    assert.deepEqual(applyBody.confirmStepIds, ["step-inherit", "step-enable", "step-probe"]);
    assert.equal(applyBody.deviceId, "host-dev-01");

    const afterLiveHtml = panelMount.toHtml();
    assert.ok(afterLiveHtml.includes("已启用并完成真实联网验证"));
    assert.ok(afterLiveHtml.includes("已联网验证"), "live_verified badge MUST appear after confirmed live_verified result");
    // In-place guarantees: SettingsFrame stayed open & zero messages injected into assistantStore.items
    assert.equal(shellStore.get().settings, "plugins");
    assert.equal(assistantStore.get().items.length, initialAssistantItemsLen);

    // (b) changed=false honesty
    mode = "unchanged";
    (panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-btn")!.props.onClick as () => void)();
    await waitUntil(() => recordedBodies.filter((r) => r.route.endsWith("/setup/prepare")).length === 2, "prepare #2");
    await new Promise((r) => setImmediate(r));
    panelMount.render();
    (panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-apply-btn")!.props.onClick as () => void)();
    await waitUntil(() => appliedCalls.length === 2, "apply #2");
    await new Promise((r) => setImmediate(r));
    panelMount.render();
    const unchangedHtml = panelMount.toHtml();
    assert.ok(unchangedHtml.includes("未产生变更"));
    assert.equal(unchangedHtml.includes("已联网验证"), false);

    // (c) HTTP 409 conflict -> shows expired/conflict banner + 重新生成方案 (NO silent retry!)
    mode = "conflict409";
    const applyCountBefore409 = recordedBodies.filter((r) => r.route.endsWith("/setup/apply")).length;
    (panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-apply-btn")!.props.onClick as () => void)();
    await waitUntil(() => recordedBodies.filter((r) => r.route.endsWith("/setup/apply")).length === applyCountBefore409 + 1, "409 apply");
    await new Promise((r) => setImmediate(r));
    panelMount.render();
    assert.equal(
      recordedBodies.filter((r) => r.route.endsWith("/setup/apply")).length,
      applyCountBefore409 + 1,
      "Must NOT silently retry on 409 conflict",
    );
    const conflictHtml = panelMount.toHtml();
    assert.ok(conflictHtml.includes('data-testid="plugin-auto-setup-expired-banner"'));
    assert.ok(conflictHtml.includes('data-testid="plugin-auto-setup-regenerate-btn"'));

    // Direct client conflict error check & expiration helper
    await assert.rejects(
      () => applyPluginSetup("image-gen", { planId: "plan-img-01", planRev: 3, requestId: "req-409", confirmStepIds: ["step-inherit"] }),
      (err: unknown) => err instanceof PluginSetupConflictError && err.isExpiredOrConflict === true,
    );
    assert.equal(isPluginSetupPlanExpired({ expiresAt: Date.now() - 100 }), true);
    assert.equal(isPluginSetupPlanExpired({ expiresAt: Date.now() + 60_000 }), false);

    // (d) Expired expiresAt plan -> disables apply and guides regeneration without calling /apply
    mode = "expired";
    (panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-regenerate-btn")!.props.onClick as () => void)();
    await waitUntil(() => recordedBodies.filter((r) => r.route.endsWith("/setup/prepare")).length === 3, "expired prepare");
    await new Promise((r) => setImmediate(r));
    panelMount.render();
    assert.ok(panelMount.toHtml().includes('data-testid="plugin-auto-setup-expired-banner"'));

    // (e) needsHumanSecret -> isolated sealed secret input saves via callback without leaking plaintext to DOM or chat
    mode = "needsSecret";
    (panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-regenerate-btn")!.props.onClick as () => void)();
    await waitUntil(() => recordedBodies.filter((r) => r.route.endsWith("/setup/prepare")).length === 4, "secret prepare");
    await new Promise((r) => setImmediate(r));
    panelMount.render();
    assert.ok(panelMount.toHtml().includes('data-testid="plugin-auto-setup-secret-box"'));
    const secretSentinel = "test-isolated-secret-9911";
    const secretInp = panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-secret-input")!;
    assert.equal(secretInp.props.type, "password");
    (secretInp.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: secretSentinel } });
    panelMount.render();
    mode = "normal";
    const secretSaveBtn = panelMount.find((el) => el.props["data-testid"] === "plugin-auto-setup-secret-save-btn")!;
    (secretSaveBtn.props.onClick as () => void)();
    await waitUntil(() => savedSecrets.length === 1, "isolated secret saved");
    await new Promise((r) => setImmediate(r));
    panelMount.render();
    assert.deepEqual(savedSecrets, [{ key: "apiKey", value: secretSentinel }]);
    assert.equal(panelMount.toHtml().includes(secretSentinel), false, "Plaintext secret must NEVER remain in DOM");
    assert.equal(assistantStore.get().items.length, initialAssistantItemsLen, "Secret must NEVER touch assistant chat");

    // (f) Legacy relay HTTP 404 fallback -> synthesizes local diagnosis & plan gracefully without crashing
    mode = "legacy404";
    const fallbackDiag = await diagnosePluginSetup("image-gen", {
      entry: imageGen,
      fallbackHealth: { ok: true, state: "ready", message: "旧版中继兼容就绪", verificationLevel: "local_ready" },
    });
    assert.equal(fallbackDiag.legacyFallback, true);
    assert.equal(fallbackDiag.verificationLevel, "local_ready");
    const fallbackPlan = await preparePluginSetup("image-gen", {
      goal: "configure_and_enable",
      entry: imageGen,
      fallbackDiagnosis: fallbackDiag,
    });
    assert.equal(fallbackPlan.legacyFallback, true);
    assert.equal(fallbackPlan.canAutoApply, false);
  });
});
