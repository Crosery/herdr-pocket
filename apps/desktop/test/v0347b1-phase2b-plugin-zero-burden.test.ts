/**
 * Permanent deterministic regression suite for v0.3.47-beta.1 Phase 2B (Desktop & H5):
 * 1. `resolvePluginAutoReuseState`, `resolveActionChainAutoReuseState`, and `resolvePluginRepairActionCta`
 *    covering top-level + `health`-level `inheritedFromAssistant` / `effectiveProviderLabel`,
 *    all 4 `repairAction` values (`configure_plugin`, `enable_dependency`, `enable_opencu`, `install_opencu`),
 *    and `actionChainInheritedFromAssistant` / `actionChainEffectiveProviderLabel`.
 * 2. Real SSR rendering of `SdkPluginDetailView`, `SdkPluginCenterSection`, `PluginDynamicModelField`,
 *    and `ActionChainPluginPanel` verifying zero-burden badge, default-collapsed disclosure, auto-expand on override,
 *    and 1-click repair CTA.
 * 3. `ExperimentalSettingsWeb` strictly 4 top-level sections + `助理与团队` PocketModal `核心能力` 1-tap switches.
 * 4. Brand purity (zero forbidden words), zero emojis, zero native OS controls across all touched files.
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
  PLUGIN_CUSTOM_SECTION_TITLE,
  PLUGIN_DEFAULT_MODEL_HINT,
  buildPluginFetchModelsPayload,
  buildPluginTestDraftPayload,
  computeAssistantPrimaryModelSignature,
  findPendingPluginRepairCta,
  resolveActionChainAutoReuseState,
  resolvePluginAutoReuseState,
  resolvePluginRepairActionCta,
  type AssistantPluginConfigWithReuse,
} from "../src/lib/pluginZeroBurdenHelper.ts";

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
const {
  SdkPluginCenterSection,
  SdkPluginDetailView,
  useSdkPluginConfigsController,
} = await import("../src/components/SdkPluginCenterSection.tsx");
const { SdkPluginSettingsForm } = await import("../src/components/SdkPluginSettingsForm.tsx");
const { PluginDynamicModelField } = await import("../src/components/PluginDynamicModelField.tsx");
const { ActionChainPluginModal, ActionChainPluginPanel } = await import("../src/views/settings/ActionChainPluginModal.tsx");
const { assistantConfigStore, assistantStore, resolveAssistantPlugins } = await import("../src/lib/assistant.ts");
const { clientConfigStore } = await import("../src/lib/config.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const {
  EXPERIMENTAL_WEB_SETTINGS_SECTIONS,
  ExperimentalSettingsWeb,
} = await import("../src/mobile/ExperimentalSettingsWeb.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_WORDING_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
// Reject any native <select> (excluding Radix PocketSelect's visually-hidden aria-hidden bubble select)
// and any native checkbox/radio/range/color/date <input>.
const VISIBLE_NATIVE_SELECT_RE = /<select(?![^>]*\baria-hidden="true")[^>]*>/i;
const NATIVE_INPUT_CONTROL_RE = /<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i;

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for condition: ${label}`);
    }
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

function elementText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(elementText).join("");
  if (React.isValidElement(node)) {
    const props = (node.props ?? {}) as Record<string, unknown>;
    return elementText(props.children);
  }
  return "";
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
        if (idx >= hooks.length) hooks.push(`:zbp-${idSeq++}:`);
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

function makeDummyController(
  effectiveConfigs: Record<string, AssistantPluginConfigWithReuse> = {},
) {
  return {
    effectiveConfigs,
    drafts: {},
    busyPluginId: null,
    testingId: null,
    testResults: {},
    resetDraft: () => {},
    updateFieldValue: () => {},
    updateSecretValue: () => {},
    handleSaveForm: async () => {},
    handleClearSecret: async () => {},
    handleTestConnection: async () => {},
  };
}

describe("v0.3.47-beta.1 Phase 2B: Desktop Plugin Zero-Burden & Experimental Web Settings", () => {
  test("1. resolvePluginAutoReuseState detects default reuse, top/health provider labels, custom overrides, and non-engineering plugins", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const audioTts = getOfficialAssistantPluginMeta("audio-tts")!;
    const diagram = getOfficialAssistantPluginMeta("diagram-craft")!;

    // Empty custom fields with no compatible model context -> honestly unconfigured (never fabricates auto-reuse)
    const emptyRes = resolvePluginAutoReuseState(undefined, imageGen.configFields);
    assert.equal(emptyRes.autoReusing, false);
    assert.equal(emptyRes.readinessState, "unconfigured");
    assert.equal(emptyRes.hasCustomOverride, false);
    assert.equal(emptyRes.expanded, true);
    assert.deepEqual(emptyRes.advancedFieldKeys, ["provider", "baseUrl", "apiKey", "model"]);

    // Audio TTS keeps user-facing defaultVoice outside advancedFieldKeys
    const audioRes = resolvePluginAutoReuseState({}, audioTts.configFields);
    assert.equal(audioRes.autoReusing, false);
    assert.equal(audioRes.readinessState, "unconfigured");
    assert.equal(audioRes.advancedFieldKeys.includes("defaultVoice"), false);
    assert.equal(audioRes.advancedFieldKeys.includes("apiKey"), true);

    // Top-level inheritedFromAssistant + effectiveProviderLabel (honest unverified tier until live_verified)
    const topInherited = resolvePluginAutoReuseState(
      { values: {}, secrets: {}, inheritedFromAssistant: true, effectiveProviderLabel: "OpenAI" },
      imageGen.configFields,
    );
    assert.equal(topInherited.autoReusing, true);
    assert.equal(topInherited.expanded, false);
    assert.equal(topInherited.badgeLabel, "已自动复用小羊模型（OpenAI）· 待联网测试");

    // Health-level inheritedFromAssistant + effectiveProviderLabel + live_verified tier
    const healthInherited = resolvePluginAutoReuseState(
      {
        values: {},
        secrets: {},
        health: { ok: true, state: "ready", message: "ok", inheritedFromAssistant: true, effectiveProviderLabel: "Gemini" },
      },
      imageGen.configFields,
    );
    assert.equal(healthInherited.autoReusing, true);
    assert.equal(healthInherited.badgeLabel, "已自动复用小羊模型（Gemini）· 待联网测试");

    const healthLiveVerified = resolvePluginAutoReuseState(
      {
        values: {},
        secrets: {},
        health: {
          ok: true,
          state: "ready",
          message: "ok",
          inheritedFromAssistant: true,
          effectiveProviderLabel: "Gemini",
          verificationLevel: "live_verified",
        },
      },
      imageGen.configFields,
    );
    assert.equal(healthLiveVerified.badgeLabel, "已自动复用小羊模型（Gemini）· 已联网验证");

    // Custom baseUrl or sealed apiKey -> hasCustomOverride + auto-expanded
    const customUrl = resolvePluginAutoReuseState(
      { values: { baseUrl: "https://api.example.com/v1" }, secrets: {} },
      imageGen.configFields,
    );
    assert.equal(customUrl.hasCustomOverride, true);
    assert.equal(customUrl.autoReusing, false);
    assert.equal(customUrl.expanded, true);

    const customSecret = resolvePluginAutoReuseState(
      { values: {}, secrets: { apiKey: { set: true, hint: "1234" } } },
      imageGen.configFields,
    );
    assert.equal(customSecret.hasCustomOverride, true);
    assert.equal(customSecret.expanded, true);

    // Non-engineering plugin without inherited flag stays untouched
    const diagramRes = resolvePluginAutoReuseState({}, diagram.configFields);
    assert.equal(diagramRes.autoReusing, false);
    assert.deepEqual(diagramRes.advancedFieldKeys, []);

    // All 4 backend repairAction contracts
    assert.equal(resolvePluginRepairActionCta({ repairAction: "configure_plugin" })?.label, "展开自定义参数");
    assert.deepEqual(
      resolvePluginRepairActionCta(
        { repairAction: "enable_dependency", dependencyId: "image-gen" },
        (id) => getOfficialAssistantPluginMeta(id)?.nameZh,
      ),
      { action: "enable_dependency", label: "一键启用「AI 生图」", dependencyId: "image-gen" },
    );
    assert.equal(resolvePluginRepairActionCta({ repairAction: "enable_opencu" })?.label, "一键开启桌面操控");
    assert.equal(resolvePluginRepairActionCta({ repairAction: "install_opencu" })?.label, "前往安装桌面操控运行时");

    const pending = findPendingPluginRepairCta(
      {
        "sticker-studio": {
          values: {},
          secrets: {},
          health: { ok: false, state: "needs_config", message: "需启用生图", repairAction: "enable_dependency", dependencyId: "image-gen" },
        },
      },
      (id) => getOfficialAssistantPluginMeta(id)?.nameZh,
    );
    assert.equal(pending?.action, "enable_dependency");
    assert.equal(pending?.dependencyId, "image-gen");

    // Empty draft on test & fetch-models while auto-reusing with SDK defaults only
    const inheritedCfg: AssistantPluginConfigWithReuse = {
      values: { provider: "openai_compat", model: "gpt-image-1" },
      secrets: { apiKey: { set: false, hint: null } },
      inheritedFromAssistant: true,
      effectiveProviderLabel: "OpenAI",
    };
    const defaultDraft = {
      values: { provider: "openai_compat", baseUrl: "", model: "gpt-image-1" },
      secrets: {},
    };
    assert.equal(
      buildPluginTestDraftPayload(imageGen.configFields, inheritedCfg, defaultDraft),
      undefined,
      "Test plugin must omit draft when auto-reusing without explicit user edit",
    );
    assert.deepEqual(
      buildPluginFetchModelsPayload(imageGen.configFields, inheritedCfg, defaultDraft.values, defaultDraft.secrets),
      { force: true },
      "Refresh plugin models must send only { force: true } when auto-reusing without explicit user edit",
    );

    // Explicit user override sends draft values cleanly
    const editedDraft = {
      values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
      secrets: { apiKey: "sk-custom" },
    };
    assert.deepEqual(buildPluginTestDraftPayload(imageGen.configFields, inheritedCfg, editedDraft), {
      values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
      secrets: { apiKey: "sk-custom" },
    });
    assert.deepEqual(
      buildPluginFetchModelsPayload(imageGen.configFields, inheritedCfg, editedDraft.values, editedDraft.secrets),
      {
        values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
        secrets: { apiKey: "sk-custom" },
        force: true,
      },
    );

    // Primary model signature changes when models / acp.model / rev changes (triggers plugin reuse refresh)
    const sig1 = computeAssistantPrimaryModelSignature("gpt-4.1", {
      rev: 1,
      executionMode: "model",
      models: [{ provider: "openai", model: "gpt-4.1" }],
    });
    const sig2 = computeAssistantPrimaryModelSignature("claude-sonnet", {
      rev: 2,
      executionMode: "acp",
      models: [{ provider: "anthropic", model: "claude-sonnet" }],
      acp: { harness: "claude", model: "sonnet-4" },
    });
    assert.notEqual(sig1, sig2);
  });

  test("1b. Real compiled useSdkPluginConfigsController & PluginDynamicModelField execute primary-model refresh, empty test draft, and { force: true } model refresh over HTTP", async (t) => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const modelField = imageGen.configFields!.find((f) => f.dynamicModels)!;
    assert.ok(modelField, "image-gen must expose a dynamicModels field");

    let configFetchCount = 0;
    const testRequestBodies: Array<Record<string, unknown>> = [];
    const modelFetchBodies: Array<Record<string, unknown>> = [];

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status: number, body: unknown) => {
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
          Connection: "close",
        });
        res.end(JSON.stringify(body));
      };
      let body: Record<string, unknown> = {};
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (raw) body = JSON.parse(raw) as Record<string, unknown>;
      }
      if (url.pathname === "/v1/assistant/plugins/configs" && req.method === "GET") {
        configFetchCount += 1;
        return send(200, {
          configs: {
            "image-gen": {
              values: { provider: "openai_compat", model: "gpt-image-1" },
              secrets: { apiKey: { set: false, hint: null } },
              inheritedFromAssistant: true,
              effectiveProviderLabel: configFetchCount >= 2 ? "Anthropic" : "OpenAI",
            },
          },
          health: {
            "image-gen": {
              ok: true,
              state: "ready",
              message: "默认复用就绪",
              inheritedFromAssistant: true,
              effectiveProviderLabel: configFetchCount >= 2 ? "Anthropic" : "OpenAI",
            },
          },
        });
      }
      if (url.pathname === "/v1/assistant/plugins/image-gen/test" && req.method === "POST") {
        testRequestBodies.push(body);
        return send(200, { ok: true, state: "ready", message: "连通成功" });
      }
      if (url.pathname === "/v1/assistant/plugins/image-gen/models" && req.method === "GET") {
        return send(200, { pluginId: "image-gen", catalog: null, profiles: [], usage: [], stale: true, refreshing: false });
      }
      if (url.pathname === "/v1/assistant/plugins/image-gen/models" && req.method === "POST") {
        modelFetchBodies.push(body);
        return send(200, {
          pluginId: "image-gen",
          catalog: {
            pluginId: "image-gen",
            provider: "openai_compat",
            endpointFingerprint: "fp-live",
            models: [
              { id: "gpt-image-1", label: "gpt-image-1", modality: "image", modalityMatch: true, rankScore: 90, capabilities: [], strengthsZh: "通用生图", bestFor: ["生图"], source: "upstream", addedAt: 1 },
            ],
            fetchedAt: 1,
            nextRefreshAt: 2,
            addedIds: ["gpt-image-1"],
            removedIds: [],
          },
          profiles: [],
          usage: [],
          stale: false,
          refreshing: false,
        });
      }
      return send(404, { error: "not_found" });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    const prevSettings = settingsStore.get();
    const prevAssistant = assistantStore.get();
    const prevAssistantConfig = assistantConfigStore.get();

    let ctrlMount: ReturnType<typeof mountStatefulComponent<{ connected: boolean }>> | null = null;
    let dynMount: ReturnType<typeof mountStatefulComponent<React.ComponentProps<typeof PluginDynamicModelField>>> | null = null;
    t.after(async () => {
      ctrlMount?.unmount();
      dynMount?.unmount();
      settingsStore.set(prevSettings);
      assistantStore.set(prevAssistant);
      assistantConfigStore.set(prevAssistantConfig);
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    settingsStore.set({ ...prevSettings, server: `http://127.0.0.1:${port}` });
    assistantStore.set({ ...prevAssistant, model: "gpt-4.1" });
    assistantConfigStore.set({
      ...prevAssistantConfig,
      config: { rev: 1, executionMode: "model", models: [{ provider: "openai", model: "gpt-4.1" }] } as never,
    });

    // (a) Mount real useSdkPluginConfigsController -> fetches configs on mount AND when assistant primary model changes
    let latestCtrl: ReturnType<typeof useSdkPluginConfigsController> | null = null;
    const ControllerProbe = ({ connected }: { connected: boolean }) => {
      latestCtrl = useSdkPluginConfigsController(connected);
      return React.createElement("div", { "data-testid": "ctrl-probe" });
    };
    ctrlMount = mountStatefulComponent(ControllerProbe, { connected: true });
    await waitUntil(() => configFetchCount === 1, "initial plugin configs GET");
    // Allow .finally() on loadAssistantPluginConfigs to clear single-flight slot before model switch
    await new Promise((r) => setImmediate(r));
    ctrlMount.render();
    assert.equal(configFetchCount, 1, "useSdkPluginConfigsController must fetch plugin configs on mount");

    // Change primary model signature -> triggers fresh config refresh automatically
    assistantStore.set({ ...assistantStore.get(), model: "claude-sonnet" });
    assistantConfigStore.set({
      ...assistantConfigStore.get(),
      config: { rev: 2, executionMode: "model", models: [{ provider: "anthropic", model: "claude-sonnet" }] } as never,
    });
    ctrlMount.render();
    await waitUntil(() => configFetchCount === 2, "primary-model-change plugin configs GET");
    await new Promise((r) => setImmediate(r));
    ctrlMount.render();
    assert.equal(configFetchCount, 2, "Changing primary model signature must auto-refresh plugin configs");

    // Test connection while auto-reusing without user edit -> POST body MUST be empty {} (no draft)
    await latestCtrl!.handleTestConnection(imageGen);
    assert.deepEqual(testRequestBodies[0], {}, "Test connection while auto-reusing MUST omit draft values/secrets");

    // Edit custom baseUrl + apiKey -> POST body includes custom values & secrets
    latestCtrl!.updateFieldValue("image-gen", "baseUrl", "https://custom.example.com/v1");
    latestCtrl!.updateSecretValue("image-gen", "apiKey", "sk-custom");
    ctrlMount.render();
    await latestCtrl!.handleTestConnection(imageGen);
    assert.equal((testRequestBodies[1]?.values as Record<string, unknown>)?.baseUrl, "https://custom.example.com/v1");
    assert.equal((testRequestBodies[1]?.secrets as Record<string, unknown>)?.apiKey, "sk-custom");

    // (b) Mount real PluginDynamicModelField -> click "拉取模型" -> sends ONLY { force: true } without draft when auto-reusing
    const changedModels: string[] = [];
    const inheritedSaved: AssistantPluginConfigWithReuse = {
      values: { provider: "openai_compat", model: "gpt-image-1" },
      secrets: { apiKey: { set: false, hint: null } },
      inheritedFromAssistant: true,
      effectiveProviderLabel: "OpenAI",
    };
    dynMount = mountStatefulComponent(PluginDynamicModelField, {
      entry: imageGen,
      field: modelField,
      value: "gpt-image-1",
      draftValues: { provider: "openai_compat", baseUrl: "", model: "gpt-image-1" },
      draftSecrets: {},
      savedConfig: inheritedSaved,
      serverConnected: true,
      autoReusing: true,
      effectiveProviderLabel: "OpenAI",
      onChange: (next) => changedModels.push(next),
    });
    const dynDefaultHtml = dynMount.toHtml();
    assert.ok(dynDefaultHtml.includes('data-testid="plugin-dynamic-model-field-image-gen"'));
    assert.ok(dynDefaultHtml.includes(PLUGIN_DEFAULT_MODEL_HINT));
    assert.ok(dynDefaultHtml.includes("OpenAI"));

    const fetchBtn = dynMount.find((el) => el.props["data-testid"] === "plugin-fetch-models-btn");
    assert.ok(fetchBtn, "PluginDynamicModelField must render plugin-fetch-models-btn");
    (fetchBtn.props.onClick as () => void)();
    await waitUntil(() => modelFetchBodies.length === 1, "auto-reuse model fetch POST");
    await new Promise((r) => setImmediate(r));
    dynMount.render();
    assert.deepEqual(
      modelFetchBodies[0],
      { force: true },
      "Clicking 拉取模型 while auto-reusing MUST send strictly { force: true } without draft",
    );
    const dynSyncedHtml = dynMount.toHtml();
    assert.ok(dynSyncedHtml.includes('data-testid="plugin-models-freshness"'));

    // With explicit user custom override, clicking 拉取模型 sends values + secrets + force: true
    dynMount.render({
      entry: imageGen,
      field: modelField,
      value: "flux-1.1-pro",
      draftValues: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
      draftSecrets: { apiKey: "sk-custom" },
      savedConfig: inheritedSaved,
      serverConnected: true,
      autoReusing: false,
      effectiveProviderLabel: null,
      onChange: (next) => changedModels.push(next),
    });
    const dynCustomHtml = dynMount.toHtml();
    assert.ok(dynCustomHtml.includes("已指定自定义模型：flux-1.1-pro"));
    const fetchCustomBtn = dynMount.find((el) => el.props["data-testid"] === "plugin-fetch-models-btn");
    (fetchCustomBtn!.props.onClick as () => void)();
    await waitUntil(() => modelFetchBodies.length === 2, "custom-override model fetch POST");
    assert.deepEqual(modelFetchBodies[1], {
      values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
      secrets: { apiKey: "sk-custom" },
      force: true,
    });

    // Clicking "恢复默认复用" clears custom model via onChange("")
    const resetBtn = dynMount.find((el) => el.props["data-testid"] === "plugin-model-reset-default-image-gen");
    assert.ok(resetBtn, "Custom model state must offer 恢复默认复用 button");
    (resetBtn.props.onClick as () => void)();
    assert.deepEqual(changedModels, [""]);
  });

  test("2. SdkPluginDetailView, SdkPluginCenterSection (gallery/catalog/master-detail) & SdkPluginSettingsForm render zero .pk-badge on cards, default-collapsed disclosure, and 1-click repair", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const sticker = getOfficialAssistantPluginMeta("sticker-studio")!;
    const plugins = resolveAssistantPlugins({ "image-gen": true, "sticker-studio": true });

    // Default auto-reuse with health.effectiveProviderLabel + hard-block repair CTA
    let detailRefreshed = 0;
    const detailCtrl = {
      ...makeDummyController({
        "image-gen": {
          values: {},
          secrets: {},
          inheritedFromAssistant: true,
          effectiveProviderLabel: "Claude",
          health: {
            ok: true,
            state: "ready",
            message: "已复用主模型",
            inheritedFromAssistant: true,
            effectiveProviderLabel: "Claude",
            repairAction: "enable_dependency",
            dependencyId: "image-gen",
          },
        },
      }),
      refreshConfigs: async () => {
        detailRefreshed += 1;
      },
    };
    const detailMount = mountStatefulComponent(SdkPluginDetailView, {
      entry: imageGen,
      plugins,
      controller: detailCtrl,
      serverConnected: true,
      savingKey: null,
      onTogglePlugin: () => {},
    });
    const defaultHtml = detailMount.toHtml();
    detailMount.unmount();
    assert.equal(detailRefreshed, 1, "Opening SdkPluginDetailView with serverConnected must invoke refreshConfigs");

    assert.ok(defaultHtml.includes("已自动复用小羊模型（Claude）· 待联网测试"));
    assert.ok(defaultHtml.includes(PLUGIN_CUSTOM_SECTION_TITLE));
    assert.ok(defaultHtml.includes(PLUGIN_DEFAULT_MODEL_HINT));
    const closedDetails = defaultHtml.match(/<details[^>]*data-testid="sdk-plugin-advanced-disclosure-image-gen"[^>]*>/);
    assert.ok(closedDetails, "Expected collapsible advanced disclosure element");
    assert.equal(/\bopen\b/.test(closedDetails[0]!), false, "Advanced disclosure must default collapsed when auto-reusing");

    // Direct SdkPluginSettingsForm interaction: toggle disclosure + click 1-click repair CTA (hard block)
    const toggledPlugins: Array<[string, boolean]> = [];
    const formMount = mountStatefulComponent(SdkPluginSettingsForm, {
      entry: imageGen,
      savedCfg: {
        values: {},
        secrets: {},
        inheritedFromAssistant: true,
        effectiveProviderLabel: "OpenAI",
        health: {
          ok: false,
          state: "needs_config",
          message: "缺少必需联动能力",
          inheritedFromAssistant: true,
          effectiveProviderLabel: "OpenAI",
          repairAction: "enable_dependency",
          dependencyId: sticker.id,
        },
      },
      draft: { values: { provider: "openai_compat", baseUrl: "", model: "gpt-image-1" }, secrets: {}, clearSecrets: {} },
      busy: false,
      testing: false,
      serverConnected: true,
      onUpdateField: () => {},
      onUpdateSecret: () => {},
      onClearSecret: () => {},
      onSave: () => {},
      onTest: () => {},
      onTogglePlugin: (id, next) => {
        toggledPlugins.push([id, next]);
      },
    });
    const formInitialHtml = formMount.toHtml();
    assert.ok(formInitialHtml.includes('data-testid="sdk-plugin-readiness-banner-image-gen"'));
    assert.ok(formInitialHtml.includes('data-testid="sdk-plugin-repair-btn-image-gen"'));
    assert.ok(formInitialHtml.includes(`一键启用「${sticker.nameZh}」`));
    const summaryEl = formMount.find((el) => el.props["data-testid"] === "sdk-plugin-advanced-summary-image-gen");
    assert.ok(summaryEl, "SdkPluginSettingsForm must expose clickable advanced summary");
    const wasOpen = /\bopen\b/.test(formInitialHtml.match(/<details[^>]*data-testid="sdk-plugin-advanced-disclosure-image-gen"[^>]*>/)?.[0] ?? "");
    (summaryEl.props.onClick as (e: { preventDefault: () => void }) => void)({ preventDefault() {} });
    formMount.render();
    const formToggledHtml = formMount.toHtml();
    assert.equal(
      /\bopen\b/.test(formToggledHtml.match(/<details[^>]*data-testid="sdk-plugin-advanced-disclosure-image-gen"[^>]*>/)?.[0] ?? ""),
      !wasOpen,
      "Clicking disclosure summary must toggle advanced fields",
    );
    const repairBtn = formMount.find((el) => el.props["data-testid"] === "sdk-plugin-repair-btn-image-gen");
    assert.ok(repairBtn);
    (repairBtn.props.onClick as () => void)();
    assert.deepEqual(toggledPlugins, [[sticker.id, true]]);
    formMount.unmount();

    // Custom override auto-expands disclosure
    const customHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(SdkPluginDetailView, {
          entry: imageGen,
          plugins,
          controller: makeDummyController({
            "image-gen": {
              values: { baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
              secrets: { apiKey: { set: true, hint: "9090" } },
            },
          }),
          serverConnected: true,
          savingKey: null,
          onTogglePlugin: () => {},
        }),
      ),
    );
    const openDetails = customHtml.match(/<details[^>]*data-testid="sdk-plugin-advanced-disclosure-image-gen"[^>]*>/);
    assert.ok(openDetails && /\bopen\b/.test(openDetails[0]!), "Advanced disclosure must auto-expand when custom creds exist");
    assert.equal(customHtml.includes("已自动复用小羊模型"), false);
    assert.ok(customHtml.includes("参数已填"));

    // Gallery + catalog layouts render auto-reuse badge text AND ZERO `.pk-badge` inside `[data-testid^="sdk-plugin-card-"]`
    const galleryHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(SdkPluginCenterSection, {
          layout: "gallery",
          plugins,
          pluginConfigs: {
            "image-gen": {
              values: {},
              secrets: {},
              inheritedFromAssistant: true,
              effectiveProviderLabel: "OpenAI",
            } as never,
          },
          serverConnected: false,
          savingKey: null,
          queryWords: [],
          onTogglePlugin: () => {},
        }),
      ),
    );
    const catalogHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(SdkPluginCenterSection, {
          layout: "catalog",
          plugins,
          pluginConfigs: {
            "image-gen": {
              values: {},
              secrets: {},
              inheritedFromAssistant: true,
            } as never,
          },
          serverConnected: false,
          savingKey: null,
          queryWords: [],
          onTogglePlugin: () => {},
        }),
      ),
    );
    assert.ok(galleryHtml.includes('data-testid="sdk-plugin-auto-reuse-badge-image-gen"'));
    assert.ok(galleryHtml.includes("已自动复用小羊模型（OpenAI）· 待联网测试"));
    assert.ok(catalogHtml.includes('data-testid="sdk-plugin-auto-reuse-badge-image-gen"'));
    assert.ok(catalogHtml.includes(PLUGIN_AUTO_REUSE_BADGE_BASE));

    for (const [layoutLabel, html] of [
      ["gallery", galleryHtml],
      ["catalog", catalogHtml],
    ] as const) {
      const cardBlocks = [...html.matchAll(/<article\b[^>]*data-testid="sdk-plugin-card-[^"]+"[^>]*>[\s\S]*?<\/article>/g)];
      assert.ok(cardBlocks.length > 0, `${layoutLabel}: expected rendered [data-testid^="sdk-plugin-card-"] articles`);
      for (const match of cardBlocks) {
        assert.equal(
          match[0].includes("pk-badge"),
          false,
          `${layoutLabel}: [data-testid^="sdk-plugin-card-"] MUST NOT contain .pk-badge pills`,
        );
      }
    }
  });

  test("3. ActionChainPluginModal & ActionChainPluginPanel render auto-reuse banner, default-collapsed disclosure, and modal/inline modes", () => {
    const pureRes = resolveActionChainAutoReuseState({
      savedBackend: null,
      hasApiKey: false,
      actionChainInheritedFromAssistant: true,
      actionChainEffectiveProviderLabel: "Gemini",
    });
    assert.equal(pureRes.autoReusing, true);
    assert.equal(pureRes.expanded, false);
    assert.equal(pureRes.badgeLabel, "已自动复用小羊模型（Gemini）· 待联网测试");

    const prevSettings = assistantStore.get().settings;
    try {
      assistantStore.set({
        settings: {
          ...prevSettings,
          ...({
            actionChainInheritedFromAssistant: true,
            actionChainEffectiveProviderLabel: "OpenAI",
          } as Record<string, unknown>),
        },
      });
      const panelProps = {
        installed: true,
        enabled: true,
        busy: false,
        savedBackend: null,
        hasApiKey: false,
        onInstall: async () => {},
        onToggleEnabled: async () => {},
        onUninstall: async () => {},
        onSaveBackend: async () => {},
      };
      const autoHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(ActionChainPluginPanel, panelProps)),
      );
      assert.ok(autoHtml.includes('data-testid="action-chain-auto-reuse-banner"'));
      assert.ok(autoHtml.includes("已自动复用小羊模型（OpenAI）· 待联网测试"));
      assert.ok(autoHtml.includes(PLUGIN_CUSTOM_SECTION_TITLE));
      const fold = autoHtml.match(/<details[^>]*data-testid="action-chain-custom-disclosure"[^>]*>/);
      assert.ok(fold && !/\bopen\b/.test(fold[0]!), "ActionChain custom disclosure must default collapsed when auto-reusing");

      // Render ActionChainPluginModal inline + dialog + closed
      const inlineModalHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(ActionChainPluginModal, { ...panelProps, open: true, inline: true, onOpenChange: () => {} }),
        ),
      );
      assert.ok(inlineModalHtml.includes('data-testid="action-chain-inline-panel"'));
      assert.ok(inlineModalHtml.includes("行动链快决策"));
      assert.ok(inlineModalHtml.includes('data-testid="action-chain-auto-reuse-banner"'));

      const dialogModalHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(ActionChainPluginModal, { ...panelProps, open: true, inline: false, onOpenChange: () => {} }),
        ),
      );
      assert.ok(dialogModalHtml.includes("行动链快决策"));
      assert.ok(dialogModalHtml.includes('data-testid="action-chain-plugin-config-modal"'));

      const closedModalHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(ActionChainPluginModal, { ...panelProps, open: false, inline: false, onOpenChange: () => {} }),
        ),
      );
      assert.equal(closedModalHtml.includes('data-testid="action-chain-plugin-config-modal"'), false);
    } finally {
      assistantStore.set({ settings: prevSettings });
    }
  });

  test("4. ExperimentalSettingsWeb renders strictly 4 sections and opens 助理与团队 PocketModal with 1-tap 核心能力 controls", () => {
    assert.equal(EXPERIMENTAL_WEB_SETTINGS_SECTIONS.length, 4);
    assert.deepEqual(
      EXPERIMENTAL_WEB_SETTINGS_SECTIONS.map((s) => s.title),
      ["电脑与连接", "外观与提醒", "对话与助理", "关于与诊断"],
    );

    const prevClient = clientConfigStore.get();
    const prevAssistant = assistantStore.get();
    const prevLive = liveStore.get();
    let expMount: ReturnType<typeof mountStatefulComponent<React.ComponentProps<typeof ExperimentalSettingsWeb>>> | null = null;
    try {
      clientConfigStore.set({
        ...prevClient,
        config: {
          ...prevClient.config,
          plugins: { ...prevClient.config.plugins, computerUse: true, aiBrowser: false },
        },
      });
      assistantStore.set({
        ...prevAssistant,
        settings: {
          ...prevAssistant.settings,
          plugins: { ...prevAssistant.settings.plugins, "image-gen": true, browser: false },
        },
      });
      liveStore.set({ ...prevLive, link: "online", rttMs: 18 });

      const subPaneChanges: boolean[] = [];
      expMount = mountStatefulComponent(ExperimentalSettingsWeb, {
        onPairPhone: () => {},
        onConnectRelay: () => {},
        onSubPaneChange: (open) => subPaneChanges.push(open),
      });

      // Verify initial top-level render has strictly 4 sections matching EXPERIMENTAL_WEB_SETTINGS_SECTIONS
      const mainHtml = expMount.toHtml();
      assert.ok(mainHtml.includes('data-testid="experimental-settings-web"'));
      assert.ok(mainHtml.includes('data-testid="experimental-default-mode-hero"'));
      const renderedSectionTitles = [...mainHtml.matchAll(/<div class="mp-section-head"><span>([^<]+)<\/span><\/div>/g)].map(
        (m) => m[1],
      );
      assert.deepEqual(renderedSectionTitles, ["电脑与连接", "外观与提醒", "对话与助理", "关于与诊断"]);

      // Click the real "助理与团队" row to open the PocketModal
      const assistantRowBtn = expMount.find((el) => el.type === "button" && elementText(el).includes("助理与团队"));
      assert.ok(assistantRowBtn, "ExperimentalSettingsWeb must render clickable 助理与团队 row");
      (assistantRowBtn.props.onClick as () => void)();
      expMount.render();
      assert.deepEqual(subPaneChanges, [true]);

      const modalHtml = expMount.toHtml();
      assert.ok(modalHtml.includes("助理与团队"));
      assert.ok(modalHtml.includes('data-testid="experimental-web-assistant-modal"'));
      assert.ok(modalHtml.includes('data-testid="experimental-web-core-capabilities"'));
      assert.ok(modalHtml.includes("核心能力"));
      assert.ok(modalHtml.includes("桌面操控（OpenCU）"));
      assert.ok(modalHtml.includes("AI 浏览器"));
      assert.ok(modalHtml.includes("扩展能力"));
      assert.match(modalHtml, /data-testid="experimental-web-status-opencu"[^>]*>[\s\S]*?已就绪/);
      assert.match(modalHtml, /data-testid="experimental-web-status-plugins"[^>]*>[\s\S]*?(?:待设置|可复用|已验证|已自定义)/);
      const openCuSwitchTag = modalHtml.match(/<button\b[^>]*data-testid="experimental-web-toggle-opencu"[^>]*>/)?.[0] ?? "";
      const aiBrowserSwitchTag = modalHtml.match(/<button\b[^>]*data-testid="experimental-web-toggle-aibrowser"[^>]*>/)?.[0] ?? "";
      assert.ok(openCuSwitchTag.includes('role="switch"') && openCuSwitchTag.includes('aria-checked="true"'));
      assert.ok(aiBrowserSwitchTag.includes('role="switch"') && aiBrowserSwitchTag.includes('aria-checked="false"'));
      assert.ok(modalHtml.includes('data-testid="experimental-web-jump-plugins"'));

      // Clicking "扩展能力" transitions into assistant-detail -> PluginsPane
      const jumpBtn = expMount.find((el) => el.props["data-testid"] === "experimental-web-jump-plugins");
      assert.ok(jumpBtn);
      (jumpBtn.props.onClick as () => void)();
      expMount.render();
      const detailHtml = expMount.toHtml();
      assert.ok(detailHtml.includes("助理与团队"));
      assert.ok(detailHtml.includes('data-testid="sdk-plugin-center"'));
    } finally {
      expMount?.unmount();
      clientConfigStore.set(prevClient);
      assistantStore.set(prevAssistant);
      liveStore.set(prevLive);
    }
  });

  test("5. All rendered Desktop Phase 2B components obey brand purity, zero emojis, zero raw /v1/assistant/ URLs, and zero native controls", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const modelField = imageGen.configFields!.find((f) => f.dynamicModels)!;
    const plugins = resolveAssistantPlugins({ "image-gen": true });
    const prevClient = clientConfigStore.get();
    const expMount = mountStatefulComponent(ExperimentalSettingsWeb, {
      onPairPhone: () => {},
      onConnectRelay: () => {},
    });
    try {
      const expMainHtml = expMount.toHtml();
      const assistantBtn = expMount.find((el) => el.type === "button" && elementText(el).includes("助理与团队"));
      (assistantBtn!.props.onClick as () => void)();
      expMount.render();
      const expModalHtml = expMount.toHtml();

      const renderedViews: Array<[string, string]> = [
        [
          "SdkPluginCenterSection(gallery)",
          renderToStaticMarkup(
            React.createElement(
              ToastProvider,
              null,
              React.createElement(SdkPluginCenterSection, {
                layout: "gallery",
                plugins,
                serverConnected: false,
                savingKey: null,
                queryWords: [],
                onTogglePlugin: () => {},
              }),
            ),
          ),
        ],
        [
          "SdkPluginCenterSection(master-detail)",
          renderToStaticMarkup(
            React.createElement(
              ToastProvider,
              null,
              React.createElement(SdkPluginCenterSection, {
                layout: "master-detail",
                plugins,
                serverConnected: false,
                savingKey: null,
                queryWords: [],
                onTogglePlugin: () => {},
              }),
            ),
          ),
        ],
        [
          "SdkPluginDetailView",
          renderToStaticMarkup(
            React.createElement(
              ToastProvider,
              null,
              React.createElement(SdkPluginDetailView, {
                entry: imageGen,
                plugins,
                controller: makeDummyController(),
                serverConnected: true,
                savingKey: null,
                onTogglePlugin: () => {},
              }),
            ),
          ),
        ],
        [
          "PluginDynamicModelField",
          renderToStaticMarkup(
            React.createElement(
              ToastProvider,
              null,
              React.createElement(PluginDynamicModelField, {
                entry: imageGen,
                field: modelField,
                value: "",
                draftValues: { provider: "openai_compat", baseUrl: "", model: "" },
                draftSecrets: {},
                serverConnected: true,
                autoReusing: true,
                effectiveProviderLabel: "OpenAI",
                onChange: () => {},
              }),
            ),
          ),
        ],
        [
          "ActionChainPluginModal",
          renderToStaticMarkup(
            React.createElement(
              ToastProvider,
              null,
              React.createElement(ActionChainPluginModal, {
                open: true,
                inline: true,
                installed: true,
                enabled: true,
                busy: false,
                savedBackend: null,
                hasApiKey: false,
                onOpenChange: () => {},
                onInstall: async () => {},
                onToggleEnabled: async () => {},
                onUninstall: async () => {},
                onSaveBackend: async () => {},
              }),
            ),
          ),
        ],
        ["ExperimentalSettingsWeb(main)", expMainHtml],
        ["ExperimentalSettingsWeb(assistant-modal)", expModalHtml],
      ];

      for (const [label, html] of renderedViews) {
        assert.ok(html.length > 0, `${label} must render non-empty HTML`);
        assert.equal(EMOJI_RE.test(html), false, `${label} must contain ZERO emojis`);
        assert.equal(FORBIDDEN_WORDING_RE.test(html), false, `${label} must contain ZERO forbidden wording`);
        assert.equal(VISIBLE_NATIVE_SELECT_RE.test(html), false, `${label} must contain ZERO visible native <select> controls`);
        assert.equal(NATIVE_INPUT_CONTROL_RE.test(html), false, `${label} must contain ZERO native OS input controls`);
        assert.equal(html.includes("/v1/assistant/"), false, `${label} must never render raw /v1/assistant/ paths`);
      }
    } finally {
      expMount.unmount();
      clientConfigStore.set(prevClient);
    }
  });
});
