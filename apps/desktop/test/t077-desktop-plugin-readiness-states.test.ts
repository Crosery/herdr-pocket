import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { getOfficialAssistantPluginMeta } from "@herdr-pocket/protocol";
import {
  collectText,
  createDesktopInteractiveHost,
  createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource,
  createVirtualDesktopUiStubs,
  findNodes,
  installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const INTERACTIVE_HOST_KEY = "__T077_DESKTOP_PLUGIN_READINESS_HOST__";
const interactiveHost = createDesktopInteractiveHost();
(globalThis as Record<string, unknown>)[INTERACTIVE_HOST_KEY] = interactiveHost;

const toastCalls: Array<{ text: string; isError: boolean }> = [];
const mockApiState: {
  model: string | null;
  config: unknown;
  testHandler: (pluginId: string, draft?: unknown) => Promise<{ ok: boolean; state: string; message: string; verificationLevel?: string }>;
  saveHandler?: (pluginId: string, patch: { values?: Record<string, unknown>; secrets?: Record<string, unknown> }) => Promise<{ config: { values: Record<string, unknown>; secrets: Record<string, unknown> }; health: { ok: boolean; state: string; message: string; verificationLevel?: string } }>;
} = {
  model: null,
  config: { rev: 1, models: [], providers: [] },
  testHandler: async () => ({ ok: false, state: "needs_config", message: "待填写服务地址与 API 密钥" }),
};
(globalThis as Record<string, unknown>).__T077_DESKTOP_PLUGIN_TOASTS__ = toastCalls;
(globalThis as Record<string, unknown>).__T077_DESKTOP_PLUGIN_API__ = mockApiState;

installDesktopTsxHooks({
  namespace: "t077-desktop-plugin-readiness",
  resolveOverride(specifier: string, context: { parentURL?: string }) {
    if (specifier === "./PluginDynamicModelField") {
      return { url: "virtual-t077-desktop-plugin-readiness:__dyn_model__", shortCircuit: true };
    }
    if (specifier === "./PluginAutoSetupPanel") {
      return { url: "virtual-t077-desktop-plugin-readiness:__auto_setup__", shortCircuit: true };
    }
    if (specifier === "./PluginCoverArt") {
      return { url: "virtual-t077-desktop-plugin-readiness:__cover_art__", shortCircuit: true };
    }
    if (specifier === "./PocketUI") {
      return { url: "virtual-t077-desktop-plugin-readiness:__pocket_ui__", shortCircuit: true };
    }
    if (specifier === "../lib/assistant" && context.parentURL?.includes("/apps/desktop/src/components/")) {
      return { url: "virtual-t077-desktop-plugin-readiness:__assistant_lib__", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualDesktopReactSource(INTERACTIVE_HOST_KEY),
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
    __dyn_model__: `
      import { createElement } from "react";
      export function PluginDynamicModelField(props) {
        return createElement("div", { "data-testid": "stub-dyn-model-" + props.entry.id, "data-auto-reusing": String(props.autoReusing) });
      }
    `,
    __auto_setup__: `export function PluginAutoSetupPanel() { return null; }`,
    __cover_art__: `export function PluginCoverArt() { return null; }`,
    __pocket_ui__: `
      import { createElement } from "react";
      export function PocketBadge(props) { return createElement("span", { "data-badge": props.tone }, props.children); }
      export function PocketButton(props) { return createElement("button", { type: "button", ...props }, props.children); }
      export function PocketInput(props) { return createElement("input", props); }
      export function PocketSelect(props) { return createElement("div", { "data-select": props.value }); }
      export function PocketSwitch(props) { return createElement("button", { type: "button", role: "switch", "aria-checked": String(Boolean(props.checked)), onClick: () => props.onCheckedChange?.(!props.checked) }); }
      export function useToast() {
        return (text, isError = false) => globalThis.__T077_DESKTOP_PLUGIN_TOASTS__.push({ text: String(text), isError: Boolean(isError) });
      }
    `,
    __assistant_lib__: `
      export const assistantStore = {
        use: (sel) => sel({ model: globalThis.__T077_DESKTOP_PLUGIN_API__.model }),
      };
      export const assistantConfigStore = {
        use: (sel) => sel({ config: globalThis.__T077_DESKTOP_PLUGIN_API__.config }),
      };
      export async function loadAssistantPluginConfigs() { return { configs: {}, health: {} }; }
      export async function loadAssistantSettings() {}
      export async function saveAssistantPluginConfig(id, patch) {
        if (typeof globalThis.__T077_DESKTOP_PLUGIN_API__.saveHandler === "function") return globalThis.__T077_DESKTOP_PLUGIN_API__.saveHandler(id, patch);
        return { config: { values: patch.values || {}, secrets: {} }, health: { ok: true, state: "ready", message: "已保存", verificationLevel: "static_config" } };
      }
      export async function testAssistantPluginConfig(id, draft) {
        return globalThis.__T077_DESKTOP_PLUGIN_API__.testHandler(id, draft);
      }
    `,
    "lucide-react": `
      import { createElement } from "react";
      const mk = (name) => function Icon(props) { return createElement("svg", { "data-icon": name, ...props }); };
      export const AlertCircle = mk("AlertCircle");
      export const ArrowLeft = mk("ArrowLeft");
      export const ArrowRight = mk("ArrowRight");
      export const BadgeCheck = mk("BadgeCheck");
      export const Blocks = mk("Blocks");
      export const BookOpen = mk("BookOpen");
      export const CalendarClock = mk("CalendarClock");
      export const CheckCircle2 = mk("CheckCircle2");
      export const ChevronRight = mk("ChevronRight");
      export const Database = mk("Database");
      export const FileText = mk("FileText");
      export const Film = mk("Film");
      export const FolderSearch = mk("FolderSearch");
      export const GitFork = mk("GitFork");
      export const Globe = mk("Globe");
      export const Image = mk("Image");
      export const Languages = mk("Languages");
      export const Layers = mk("Layers");
      export const Link2 = mk("Link2");
      export const Rss = mk("Rss");
      export const Smile = mk("Smile");
      export const Sparkles = mk("Sparkles");
      export const Terminal = mk("Terminal");
      export const Volume2 = mk("Volume2");
      export const Webhook = mk("Webhook");
      export const Wrench = mk("Wrench");
      export const Zap = mk("Zap");
    `,
  },
});

const {
  resolvePluginAutoReuseState,
  resolvePluginReadinessModel,
  summarizeExperimentalPluginsReadiness,
} = await import("../src/lib/pluginZeroBurdenHelper.ts");
const { SdkPluginSettingsForm } = await import("../src/components/SdkPluginSettingsForm.tsx");
const { SdkPluginGalleryCard } = await import("../src/components/SdkPluginCardView.tsx");
const { useSdkPluginConfigsController } = await import("../src/components/SdkPluginCenterSection.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const RETIRED_RE = /配置|工具箱|连接器|茶话会|社交账号|茶友|茶桌/u;

describe("T-39 Desktop Plugin 5-State Readiness & Anti-Stale Probe Fencing", () => {
  test("1. SdkPluginSettingsForm & SdkPluginGalleryCard accurately render all 5 states with zero contradictions or retired copy", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;

    // (1) unconfigured: empty relay -> 待设置, ZERO 已自动复用, ZERO 默认复用中
    interactiveHost.reset();
    const unconfForm = interactiveHost.render(SdkPluginSettingsForm, {
      entry: imageGen,
      savedCfg: {
        values: {},
        secrets: {},
        health: { ok: false, state: "needs_config", message: "待填写服务地址与 API 密钥", repairAction: "configure_plugin" },
      },
      draft: { values: {}, secrets: {}, clearSecrets: {} },
      busy: false,
      testing: false,
      serverConnected: true,
      assistantContext: { activeModel: null, config: { models: [], providers: [] } },
      onUpdateField: () => {},
      onUpdateSecret: () => {},
      onClearSecret: () => {},
      onSave: () => {},
      onTest: () => {},
    });
    const unconfText = collectText(unconfForm);
    assert.match(unconfText, /待设置/);
    assert.match(unconfText, /待填写服务地址与 API 密钥/);
    assert.equal(unconfText.includes("已自动复用"), false, "unconfigured form must NEVER claim 已自动复用");
    assert.equal(unconfText.includes("默认复用中"), false, "unconfigured disclosure must NEVER say 默认复用中");
    assert.equal(EMOJI_RE.test(unconfText), false);
    assert.equal(RETIRED_RE.test(unconfText), false);

    // Gallery card on empty relay also says 待设置 (NEVER 已自动复用)
    interactiveHost.reset();
    const unconfCard = interactiveHost.render(SdkPluginGalleryCard, {
      entry: imageGen,
      plugins: {},
      savedCfg: { values: {}, secrets: {} },
      assistantContext: { activeModel: null, config: { models: [], providers: [] } },
      showCategoryChip: false,
      onSelect: () => {},
    });
    assert.match(collectText(unconfCard), /待设置/);
    assert.equal(collectText(unconfCard).includes("已自动复用"), false);

    // (2) inheritable: real compatible OpenAI provider with key set -> displays real provider + model name
    interactiveHost.reset();
    const inheritableForm = interactiveHost.render(SdkPluginSettingsForm, {
      entry: imageGen,
      savedCfg: { values: {}, secrets: {} },
      draft: { values: {}, secrets: {}, clearSecrets: {} },
      busy: false,
      testing: false,
      serverConnected: true,
      assistantContext: {
        activeModel: "gpt-4.1",
        config: {
          models: [{ provider: "openai", model: "gpt-4.1" }],
          providers: [{ id: "openai", label: "OpenAI", protocol: "openai", key: { set: true } }],
        },
      },
      onUpdateField: () => {},
      onUpdateSecret: () => {},
      onClearSecret: () => {},
      onSave: () => {},
      onTest: () => {},
    });
    const inheritableText = collectText(inheritableForm);
    assert.match(inheritableText, /可复用 · OpenAI · gpt-4\.1/);
    assert.equal(RETIRED_RE.test(inheritableText), false);

    // (3) inherited_unverified: server inherited, not live_verified yet
    interactiveHost.reset();
    const inhUnv = resolvePluginAutoReuseState(
      { values: {}, secrets: {}, inheritedFromAssistant: true, effectiveProviderLabel: "Gemini" },
      imageGen.configFields,
    );
    assert.equal(inhUnv.readinessState, "inherited_unverified");
    assert.equal(inhUnv.autoReusing, true);
    assert.match(inhUnv.badgeLabel, /待联网测试/);

    // (4) incomplete_config: partial custom URL without API key
    interactiveHost.reset();
    const incompleteForm = interactiveHost.render(SdkPluginSettingsForm, {
      entry: imageGen,
      savedCfg: { values: {}, secrets: {} },
      draft: { values: { baseUrl: "https://api.example.com/v1" }, secrets: {}, clearSecrets: {} },
      busy: false,
      testing: false,
      serverConnected: true,
      onUpdateField: () => {},
      onUpdateSecret: () => {},
      onClearSecret: () => {},
      onSave: () => {},
      onTest: () => {},
    });
    const incText = collectText(incompleteForm);
    assert.match(incText, /参数不足/);
    assert.match(incText, /API 密钥/);

    // (5) verified -> immediately revoked when dirtySinceVerification=true
    const verModel = resolvePluginReadinessModel(
      {
        values: { baseUrl: "https://api.example.com/v1" },
        secrets: { apiKey: { set: true, hint: "9999" } },
        health: { ok: true, state: "ready", message: "连通成功", verificationLevel: "live_verified" },
      },
      imageGen.configFields,
    );
    assert.equal(verModel.state, "verified");
    assert.equal(verModel.isVerified, true);

    const revokedModel = resolvePluginReadinessModel(
      {
        values: { baseUrl: "https://api.example.com/v1" },
        secrets: { apiKey: { set: true, hint: "9999" } },
        dirtySinceVerification: true,
        health: { ok: true, state: "ready", message: "连通成功", verificationLevel: "live_verified" },
      },
      imageGen.configFields,
    );
    assert.equal(revokedModel.isVerified, false);
    assert.notEqual(revokedModel.state, "verified");
  });

  test("2. useSdkPluginConfigsController fences late test-connection responses after field/model edits and marks needs_config toast as error", async () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    toastCalls.length = 0;
    mockApiState.model = "gpt-4.1";
    mockApiState.config = {
      rev: 1,
      models: [{ provider: "openai", model: "gpt-4.1" }],
      providers: [{ id: "openai", label: "OpenAI", protocol: "openai", key: { set: true } }],
    };

    let resolveSlowProbe!: (v: { ok: boolean; state: string; message: string; verificationLevel: string }) => void;
    let callIdx = 0;
    mockApiState.testHandler = async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return { ok: false, state: "needs_config", message: "待填写服务地址与 API 密钥" };
      }
      return new Promise((r) => {
        resolveSlowProbe = r;
      });
    };

    let ctrl!: ReturnType<typeof useSdkPluginConfigsController>;
    function Harness() {
      ctrl = useSdkPluginConfigsController(false);
      return null;
    }

    interactiveHost.reset();
    interactiveHost.render(Harness, {});

    // 1) needs_config probe -> error toast (isError === true)
    await ctrl.handleTestConnection(imageGen);
    interactiveHost.render(Harness, {});
    assert.equal(toastCalls.length, 1);
    assert.equal(toastCalls[0]!.isError, true, "needs_config probe must emit error toast");
    assert.match(toastCalls[0]!.text, /待填写服务地址与 API 密钥/);

    // 2) Slow probe #2 starts -> user edits baseUrl before probe #2 resolves -> late live_verified MUST be ignored!
    const slowPromise = ctrl.handleTestConnection(imageGen);
    ctrl.updateFieldValue("image-gen", "baseUrl", "https://new-endpoint.example.com/v1");
    interactiveHost.render(Harness, {});

    const toastCountBeforeLate = toastCalls.length;
    resolveSlowProbe({ ok: true, state: "ready", message: "旧配置连通成功", verificationLevel: "live_verified" });
    await slowPromise;
    interactiveHost.render(Harness, {});

    assert.equal(toastCalls.length, toastCountBeforeLate, "late probe after edit must not fire stale toast");
    assert.equal(ctrl.testResults["image-gen"], undefined, "late live_verified must not pollute edited config");
    assert.equal(ctrl.dirtyByPlugin?.["image-gen"], true);

    // 3) Changing assistant primary model also invalidates previous test results
    mockApiState.testHandler = async () => ({
      ok: true,
      state: "ready",
      message: "新配置测通",
      verificationLevel: "live_verified",
    });
    await ctrl.handleTestConnection(imageGen);
    interactiveHost.render(Harness, {});
    assert.equal(ctrl.testResults["image-gen"]?.ok, true);

    mockApiState.model = "gemini-2.5-pro";
    mockApiState.config = {
      rev: 2,
      models: [{ provider: "gemini", model: "gemini-2.5-pro" }],
      providers: [{ id: "gemini", label: "Gemini", protocol: "gemini", key: { set: true } }],
    };
    interactiveHost.render(Harness, {});
    interactiveHost.flushEffects();
    interactiveHost.render(Harness, {});
    assert.equal(ctrl.testResults["image-gen"], undefined, "switching primary model must invalidate prior verified state");
    assert.equal(ctrl.modelSwitchDirty, true, "modelSwitchDirty must stay true until fresh server refresh or re-probe");
  });

  test("3. Switching primary model immediately strips stale live_verified from prop pluginConfigs before refresh returns (including offline & list cards), and ExperimentalSettingsWeb summary reflects truthful 5 states", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    mockApiState.model = "gpt-4.1";
    mockApiState.config = {
      rev: 1,
      models: [{ provider: "openai", model: "gpt-4.1" }],
      providers: [{ id: "openai", label: "OpenAI", protocol: "openai", key: { set: true } }],
    };

    const staleVerifiedPropConfigs = {
      "image-gen": {
        values: {},
        secrets: {},
        inheritedFromAssistant: true,
        effectiveProviderLabel: "OpenAI",
        health: {
          ok: true,
          state: "ready" as const,
          message: "旧模型测通",
          inheritedFromAssistant: true,
          effectiveProviderLabel: "OpenAI",
          verificationLevel: "live_verified" as const,
        },
      },
    };

    let ctrl!: ReturnType<typeof useSdkPluginConfigsController>;
    function Harness() {
      ctrl = useSdkPluginConfigsController(false, staleVerifiedPropConfigs);
      return null;
    }

    interactiveHost.reset();
    interactiveHost.render(Harness, {});
    // Before model switch: live_verified is valid
    const beforeCard = interactiveHost.render(SdkPluginGalleryCard, {
      entry: imageGen,
      plugins: { "image-gen": true },
      savedCfg: ctrl.effectiveConfigs["image-gen"],
      assistantContext: ctrl.assistantContext,
      dirtySinceVerification: ctrl.modelSwitchDirty,
      showCategoryChip: false,
      onSelect: () => {},
    });
    assert.match(collectText(beforeCard), /已联网验证/);

    // Switch primary model while offline (no refresh response arrives) -> stale live_verified MUST vanish IMMEDIATELY on both controller & card!
    mockApiState.model = "gemini-2.5-pro";
    mockApiState.config = {
      rev: 2,
      models: [{ provider: "gemini", model: "gemini-2.5-pro" }],
      providers: [{ id: "gemini", label: "Gemini", protocol: "gemini", key: { set: true } }],
    };
    interactiveHost.reset();
    // Re-run stateful render sequence on the same hook instance
    let switchedCtrl!: ReturnType<typeof useSdkPluginConfigsController>;
    function StatefulHarness() {
      switchedCtrl = useSdkPluginConfigsController(false, staleVerifiedPropConfigs);
      return null;
    }
    mockApiState.model = "gpt-4.1";
    mockApiState.config = {
      rev: 1,
      models: [{ provider: "openai", model: "gpt-4.1" }],
      providers: [{ id: "openai", label: "OpenAI", protocol: "openai", key: { set: true } }],
    };
    interactiveHost.render(StatefulHarness, {});
    interactiveHost.flushEffects();
    assert.equal(
      (switchedCtrl.effectiveConfigs["image-gen"]?.health as { verificationLevel?: string } | undefined)?.verificationLevel,
      "live_verified",
    );

    mockApiState.model = "gemini-2.5-pro";
    mockApiState.config = {
      rev: 2,
      models: [{ provider: "gemini", model: "gemini-2.5-pro" }],
      providers: [{ id: "gemini", label: "Gemini", protocol: "gemini", key: { set: true } }],
    };
    // Even BEFORE flushEffects / before refreshConfigs resolves, stale live_verified is stripped immediately
    interactiveHost.render(StatefulHarness, {});
    assert.equal(switchedCtrl.modelSwitchDirty, true);
    assert.notEqual(
      (switchedCtrl.effectiveConfigs["image-gen"]?.health as { verificationLevel?: string } | undefined)?.verificationLevel,
      "live_verified",
      "stale prop live_verified must be stripped immediately during primary-model switch window",
    );
    const afterCard = interactiveHost.render(SdkPluginGalleryCard, {
      entry: imageGen,
      plugins: { "image-gen": true },
      savedCfg: switchedCtrl.effectiveConfigs["image-gen"],
      assistantContext: switchedCtrl.assistantContext,
      dirtySinceVerification: switchedCtrl.modelSwitchDirty,
      showCategoryChip: false,
      onSelect: () => {},
    });
    assert.equal(collectText(afterCard).includes("已联网验证"), false, "gallery card must not keep stale 已联网验证 after model switch");
    assert.match(collectText(afterCard), /待联网测试/);

    // ExperimentalSettingsWeb summary: zero fake 开箱即用 / 自动复用模型 when unconfigured
    const unconfSummary = summarizeExperimentalPluginsReadiness({
      enabledPluginCount: 0,
      pluginConfigs: {},
      assistantContext: { activeModel: null, config: { models: [], providers: [] } },
    });
    assert.equal(unconfSummary.badgeLabel, "待设置");
    assert.equal(unconfSummary.badgeTone, "warn");
    assert.equal(unconfSummary.subtitle.includes("开箱即用"), false);
    assert.equal(unconfSummary.subtitle.includes("已自动复用"), false);
    assert.equal(RETIRED_RE.test(unconfSummary.badgeLabel + unconfSummary.subtitle), false);

    const inheritableSummary = summarizeExperimentalPluginsReadiness({
      enabledPluginCount: 2,
      pluginConfigs: {},
      assistantContext: {
        activeModel: "gpt-4.1",
        config: {
          models: [{ provider: "openai", model: "gpt-4.1" }],
          providers: [{ id: "openai", label: "OpenAI", protocol: "openai", key: { set: true } }],
        },
      },
    });
    assert.equal(inheritableSummary.badgeLabel, "可复用 · OpenAI");
    assert.match(inheritableSummary.subtitle, /OpenAI · gpt-4\.1/);

    const verifiedSummary = summarizeExperimentalPluginsReadiness({
      enabledPluginCount: 2,
      pluginConfigs: staleVerifiedPropConfigs,
    });
    assert.equal(verifiedSummary.badgeLabel, "已验证");
    assert.equal(verifiedSummary.badgeTone, "mint");
  });

  test("4. Desktop single-flight probe/save, interrupted probe never sticks disabled, and in-flight save never clobbers newer draft B", async () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const baseUrlA = "https://alpha.example.com/v1";
    const baseUrlB = "https://beta.example.com/v1";
    const flush = async (renderFn: () => void) => {
      await new Promise((r) => setImmediate(r));
      renderFn();
      await new Promise((r) => setImmediate(r));
      renderFn();
    };

    try {
      // (a) Interrupted probe (edit / round-trip edit / model switch / save) MUST immediately clear testingId & unlock button
      for (const interrupt of ["edit", "editRound", "model", "save"] as const) {
        interactiveHost.reset();
        toastCalls.length = 0;
        const probes: Array<{ resolve: (v: { ok: boolean; state: string; message: string; verificationLevel?: string }) => void; reject: (e: Error) => void }> = [];
        const saves: Array<{ payload: { values?: Record<string, unknown> }; resolve: (v: { config: { values: Record<string, unknown>; secrets: Record<string, unknown> }; health: { ok: boolean; state: string; message: string; verificationLevel?: string } }) => void }> = [];
        mockApiState.model = "model-a";
        mockApiState.config = { rev: 1, models: [{ provider: "p", model: "model-a" }], providers: [] };
        mockApiState.testHandler = () => new Promise((resolve, reject) => probes.push({ resolve, reject }));
        mockApiState.saveHandler = (_id, patch) => new Promise((resolve) => saves.push({ payload: patch, resolve }));

        let ctrl!: ReturnType<typeof useSdkPluginConfigsController>;
        const Harness = () => {
          ctrl = useSdkPluginConfigsController(false);
          return null;
        };
        const render = () => {
          interactiveHost.render(Harness, {});
          interactiveHost.flushEffects();
        };
        render();
        ctrl.updateFieldValue(imageGen.id, "baseUrl", baseUrlA);
        await flush(render);
        void ctrl.handleTestConnection(imageGen);
        await flush(render);
        assert.equal(probes.length, 1);
        assert.equal(ctrl.testingId, imageGen.id);

        if (interrupt === "edit" || interrupt === "editRound") {
          ctrl.updateFieldValue(imageGen.id, "baseUrl", baseUrlB);
          await flush(render);
          if (interrupt === "editRound") {
            ctrl.updateFieldValue(imageGen.id, "baseUrl", baseUrlA);
            await flush(render);
          }
        } else if (interrupt === "model") {
          mockApiState.model = "model-b";
          await flush(render);
        } else {
          void ctrl.handleSaveForm(imageGen);
          await flush(render);
          saves[0]!.resolve({
            config: { values: { baseUrl: baseUrlA }, secrets: {} },
            health: { ok: true, state: "ready", message: "保存确认", verificationLevel: "static_config" },
          });
          await flush(render);
        }

        // Testing state must already be cleared before the superseded probe settles!
        assert.equal(ctrl.testingId, null, `testingId must clear immediately on ${interrupt}`);
        probes[0]!.resolve({ ok: true, state: "ready", message: "过期探测通过", verificationLevel: "live_verified" });
        await flush(render);
        assert.equal(ctrl.testingId, null, `testingId must stay cleared after late probe settles (${interrupt})`);
        assert.equal(ctrl.testResults[imageGen.id]?.message === "过期探测通过", false, `stale probe must not commit (${interrupt})`);
        if (interrupt !== "save") {
          assert.equal(toastCalls.length, 0, `superseded probe must emit 0 toasts (${interrupt})`);
        }
      }

      // (b) Same-frame double-click on save and test emits strictly 1 RPC & 1 toast
      for (const op of ["save", "test"] as const) {
        interactiveHost.reset();
        toastCalls.length = 0;
        const probes: Array<{ resolve: (v: { ok: boolean; state: string; message: string; verificationLevel?: string }) => void }> = [];
        const saves: Array<{ resolve: (v: { config: { values: Record<string, unknown>; secrets: Record<string, unknown> }; health: { ok: boolean; state: string; message: string; verificationLevel?: string } }) => void }> = [];
        mockApiState.model = "model-a";
        mockApiState.testHandler = () => new Promise((resolve) => probes.push({ resolve }));
        mockApiState.saveHandler = () => new Promise((resolve) => saves.push({ resolve }));

        let ctrl!: ReturnType<typeof useSdkPluginConfigsController>;
        const Harness = () => {
          ctrl = useSdkPluginConfigsController(false);
          return null;
        };
        const render = () => {
          interactiveHost.render(Harness, {});
          interactiveHost.flushEffects();
        };
        render();
        ctrl.updateFieldValue(imageGen.id, "baseUrl", baseUrlA);
        await flush(render);

        if (op === "save") {
          void ctrl.handleSaveForm(imageGen);
          void ctrl.handleSaveForm(imageGen);
          await flush(render);
          assert.equal(saves.length, 1, "same-frame double save must fire strictly 1 RPC");
          saves[0]!.resolve({
            config: { values: { baseUrl: baseUrlA }, secrets: {} },
            health: { ok: true, state: "ready", message: "已保存", verificationLevel: "static_config" },
          });
        } else {
          void ctrl.handleTestConnection(imageGen);
          void ctrl.handleTestConnection(imageGen);
          await flush(render);
          assert.equal(probes.length, 1, "same-frame double test must fire strictly 1 RPC");
          probes[0]!.resolve({ ok: true, state: "ready", message: "测试通过", verificationLevel: "live_verified" });
        }
        await flush(render);
        assert.equal(toastCalls.length, 1, `same-frame double ${op} must emit strictly 1 toast`);
        assert.equal(ctrl.busyPluginId, null);
        assert.equal(ctrl.testingId, null);
      }

      // (c) Edit draft B (and even probe B) while Save A is in flight -> Save A NEVER overwrites B or B's probe health, and never lies B is saved
      interactiveHost.reset();
      toastCalls.length = 0;
      const probes: Array<{ resolve: (v: { ok: boolean; state: string; message: string; verificationLevel?: string }) => void }> = [];
      const saves: Array<{ resolve: (v: { config: { values: Record<string, unknown>; secrets: Record<string, unknown> }; health: { ok: boolean; state: string; message: string; verificationLevel?: string } }) => void }> = [];
      mockApiState.model = "model-a";
      mockApiState.testHandler = () => new Promise((resolve) => probes.push({ resolve }));
      mockApiState.saveHandler = () => new Promise((resolve) => saves.push({ resolve }));

      let ctrl!: ReturnType<typeof useSdkPluginConfigsController>;
      const Harness = () => {
        ctrl = useSdkPluginConfigsController(false);
        return null;
      };
      const render = () => {
        interactiveHost.render(Harness, {});
        interactiveHost.flushEffects();
      };
      render();
      ctrl.updateFieldValue(imageGen.id, "baseUrl", baseUrlA);
      await flush(render);
      void ctrl.handleSaveForm(imageGen);
      await flush(render);
      assert.equal(saves.length, 1);

      // Edit to B while Save A is still pending, then probe B and let probe B pass
      ctrl.updateFieldValue(imageGen.id, "baseUrl", baseUrlB);
      await flush(render);
      void ctrl.handleTestConnection(imageGen);
      await flush(render);
      assert.equal(probes.length, 1);
      probes[0]!.resolve({ ok: true, state: "ready", message: "草稿 B 探测通过", verificationLevel: "live_verified" });
      await flush(render);

      // Now old Save A resolves with baseUrlA
      saves[0]!.resolve({
        config: { values: { baseUrl: baseUrlA }, secrets: {} },
        health: { ok: true, state: "ready", message: "旧保存静态检查", verificationLevel: "static_config" },
      });
      await flush(render);

      assert.equal(ctrl.busyPluginId, null);
      assert.equal(ctrl.drafts[imageGen.id]?.values.baseUrl, baseUrlB, "Save A must NOT overwrite newer draft B");
      assert.equal(ctrl.testResults[imageGen.id]?.message, "草稿 B 探测通过", "Save A must NOT clobber draft B's newer probe health");
      const lastToast = toastCalls[toastCalls.length - 1]?.text ?? "";
      assert.ok(lastToast.includes("尚未保存"), `stale draft save toast must clarify current draft is unsaved (got: ${lastToast})`);
    } finally {
      mockApiState.saveHandler = undefined;
    }
  });
});
