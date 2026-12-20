import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AcpHarnessInfoView, AcpModelOptionView, AssistantConfigView } from "@herdr-pocket/protocol";
import { createAcpBackedLlm } from "../../relay/src/assistant/acpLlmBridge.ts";
import { ConfigStore, Sealer } from "../../relay/src/assistant/configstore.ts";
import { Store } from "../../relay/src/store.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const WORKBUDDY_MODELS: AcpModelOptionView[] = [
  { id: "hy4std", label: "Hy4", description: "x0.29 credits", thinkingLevels: ["high"] },
  { id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", description: "x0.11 credits", thinkingLevels: ["low", "high", "max"] },
  { id: "minimax-m4", label: "MiniMax-M4", description: "x0.35 credits", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "custom-local:mox/codex-auto-review", label: "codex-auto-review", thinkingLevels: [] },
];

const ANTIGRAVITY_MODELS: AcpModelOptionView[] = [
  { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", thinkingLevels: [] },
];

const HARNESSES: AcpHarnessInfoView[] = [
  {
    id: "workbuddy",
    label: "WorkBuddy",
    command: "codebuddy",
    args: ["--acp"],
    available: true,
    probeStatus: "installed",
    supportsModelSelect: true,
    supportsSessionResume: true,
    models: WORKBUDDY_MODELS,
  },
  {
    id: "antigravity",
    label: "Antigravity",
    command: "agy",
    args: ["acp"],
    available: true,
    probeStatus: "installed",
    supportsModelSelect: true,
    supportsSessionResume: true,
    models: ANTIGRAVITY_MODELS,
  },
  {
    id: "kimi",
    label: "Kimi CLI",
    command: "kimi",
    args: ["acp"],
    available: true,
    probeStatus: "installed",
    supportsModelSelect: true,
    supportsSessionResume: true,
    models: [{ id: "kimi-k2.5", label: "Kimi K2.5", thinkingLevels: [] }],
  },
  {
    id: "claude",
    label: "Claude Code",
    command: "claude",
    args: ["(builtin-acp)"],
    available: true,
    probeStatus: "installed",
    supportsModelSelect: true,
    supportsSessionResume: true,
    models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] }],
  },
];

describe("AssistantUnifiedModelPopover thinking-level slider accuracy (image-27 regression)", () => {
  test("WorkBuddy DeepSeek-V4.1-Flash renders exact [low, high, max] stops instead of fake [low, medium, high]", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");
    const html = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: true,
        acpOnly: true,
        cfg: null,
        harnesses: HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        selectedAcp: { harness: "workbuddy", model: "deepseek-v4.1-flash", effort: "high" },
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
      }),
    );

    assert.ok(html.includes('data-testid="effort-slider-track"'), "multi-level model must render effort slider");
    assert.ok(html.includes('data-testid="ump-effort-low"'));
    assert.ok(html.includes('data-testid="ump-effort-high"'));
    assert.ok(html.includes('data-testid="ump-effort-max"'));
    assert.equal(html.includes('data-testid="ump-effort-medium"'), false, "WorkBuddy DeepSeek-V4.1-Flash must NOT render fake medium stop");
  });

  test("single-level model (WorkBuddy Hy4) renders fixed-depth hint instead of a misleading draggable slider", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");
    const html = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: true,
        acpOnly: true,
        cfg: null,
        harnesses: HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        selectedAcp: { harness: "workbuddy", model: "hy4std", effort: "high" },
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
      }),
    );

    assert.equal(html.includes('data-testid="effort-slider-track"'), false, "1-level model must not show draggable slider");
    assert.ok(html.includes("思考强度固定：高"));
  });

  test("non-reasoning models (WorkBuddy codex-auto-review, Antigravity Orchestrator) and non-effort harnesses (Kimi) hide slider with accurate copy", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");

    for (const sel of [
      { harness: "workbuddy", model: "custom-local:mox/codex-auto-review", effort: "high" },
      { harness: "antigravity", model: "gemini-pro-orchestrator", effort: "high" },
      { harness: "kimi", model: "kimi-k2.5", effort: "high" },
    ]) {
      const html = renderToStaticMarkup(
        createElement(AssistantUnifiedModelPopover, {
          embedded: true,
          acpOnly: true,
          cfg: null,
          harnesses: HARNESSES,
          driverMode: "model",
          activeAgentKey: null,
          selectedAcp: sel,
          onSelectAcp: () => {},
          onSelectEffort: () => {},
          onSelectHttpModel: () => {},
        }),
      );
      assert.equal(
        html.includes('data-testid="effort-slider-track"'),
        false,
        `${sel.harness}/${sel.model} must hide effort slider`,
      );
      assert.ok(html.includes("当前模型不支持调节思考强度"), `${sel.harness}/${sel.model} must explain unsupported effort`);
      assert.equal(html.includes("直接转发到选定终端会话"), false, "ACP pane must never display live-sessions footer copy");
    }
  });

  test("Antigravity Claude Opus 5.5 renders 3 stops while Claude Code Claude Opus 5.5 renders all 5 stops", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");

    const agyHtml = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: true,
        acpOnly: true,
        cfg: null,
        harnesses: HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        selectedAcp: { harness: "antigravity", model: "claude-opus-5-5", effort: "high" },
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
      }),
    );
    assert.ok(agyHtml.includes('data-testid="ump-effort-low"'));
    assert.ok(agyHtml.includes('data-testid="ump-effort-medium"'));
    assert.ok(agyHtml.includes('data-testid="ump-effort-high"'));
    assert.equal(agyHtml.includes('data-testid="ump-effort-xhigh"'), false);
    assert.equal(agyHtml.includes('data-testid="ump-effort-max"'), false);

    const claudeHtml = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: true,
        acpOnly: true,
        cfg: null,
        harnesses: HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        selectedAcp: { harness: "claude", model: "claude-opus-5-5", effort: "max" },
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
      }),
    );
    for (const lvl of ["low", "medium", "high", "xhigh", "max"]) {
      assert.ok(claudeHtml.includes(`data-testid="ump-effort-${lvl}"`), `Claude Opus 5.5 must expose ${lvl}`);
    }
  });

  test("HTTP API model pane hides ACP effort slider and mergeAcpHarnessCatalog preserves live supportsEffort", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");
    const { mergeAcpHarnessCatalog } = await import("../src/components/AcpHarnessGridPicker");

    const merged = mergeAcpHarnessCatalog([
      {
        id: "workbuddy",
        label: "WorkBuddy",
        command: "codebuddy",
        args: ["--acp"],
        available: true,
        supportsModelSelect: true,
        supportsSessionResume: true,
        supportsEffort: false,
        models: [],
      },
    ]);
    assert.equal(merged.find((h) => h.id === "workbuddy")?.supportsEffort, false);

    const apiCfg: AssistantConfigView = {
      rev: 1,
      providers: [{ id: "p1", label: "Provider 1", protocol: "openai", baseUrl: "https://api.example.com/v1", hasKey: true, models: ["deepseek-chat"] }],
      models: [{ provider: "p1", model: "deepseek-chat" }],
      executionMode: "model",
      acp: { harness: "workbuddy", model: "deepseek-v4.1-flash", effort: "high", fallbacks: [], fallbackToModel: true, permissionMode: "auto" },
      subAssistant: { enabled: false, model: null, autoMemory: false, autoCalendar: false, autoWake: false, debounceMs: 2500 },
      voice: { enabled: false, provider: "openai", model: "gpt-4o-realtime-preview", voice: "alloy", hasKey: false },
      webSearch: { order: [], keys: {} },
      connectors: [],
      promptOverrides: [],
      onboardingCompleted: true,
      teaHouseEnabled: false,
      actionChainEnabled: false,
      actionChainInstalled: false,
      actionChainHasApiKey: false,
      agentIconTheme: "default",
    };

    const apiHtml = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: false,
        acpOnly: false,
        cfg: apiCfg,
        harnesses: HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
      }),
    );
    assert.equal(apiHtml.includes('data-testid="effort-slider-track"'), false, "HTTP API model pane must hide ACP effort slider");
    assert.ok(apiHtml.includes("按顺序自动故障切换"));
  });

  test("Relay ConfigStore strips invalid effort on non-effort harnesses & non-reasoning models; acpLlmBridge surfaces visible fallback notice and forwards explicit empty resets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-relay-acp-thinking-"));
    const store = new Store(join(dir, "relay.sqlite"));
    try {
      const cfgStore = new ConfigStore(store, new Sealer(null), { targets: [] });
      cfgStore.apply(
        {
          rev: cfgStore.rev(),
          executionMode: "acp",
          acp: { harness: "kimi", model: "kimi-k2.5", effort: "high" },
        },
        "test",
      );
      assert.equal(cfgStore.effective().view.acp.effort, undefined, "kimi must never persist effort");

      cfgStore.apply(
        {
          rev: cfgStore.rev(),
          executionMode: "acp",
          acp: { harness: "gemini", model: "gemini-2.5-pro", effort: "xhigh" },
        },
        "test",
      );
      assert.equal(cfgStore.effective().view.acp.effort, undefined, "gemini must never persist effort");

      cfgStore.apply(
        {
          rev: cfgStore.rev(),
          executionMode: "acp",
          acp: { harness: "workbuddy", model: "custom-local:gpt-4.1", effort: "high" },
        },
        "test",
      );
      assert.equal(cfgStore.effective().view.acp.effort, undefined, "non-reasoning model must never persist effort");

      const sentParams: Array<Record<string, unknown>> = [];
      const surfacedSteps: string[][] = [];
      const surfacedToolSteps: Array<{ id: string; kind: string; title: string; detail?: string; status?: string }> = [];
      const bridge = createAcpBackedLlm({
        getAcpConfig: () => ({ harness: "workbuddy", model: "", effort: "", fallbacks: [], fallbackToModel: true, permissionMode: "auto" }),
        resolveHostDevice: () => ({ id: "host-1", name: "Mac", kind: "host", online: true, lastSeen: Date.now() }),
        callAcpPrompt: async (_deviceId, params) => {
          sentParams.push(params as unknown as Record<string, unknown>);
          return {
            ok: false,
            error: "harness_unavailable",
            text: "",
            steps: [],
            attempted: [],
            fellBack: false,
            fallbackToModelMode: true,
          };
        },
        fallbackLlm: async () => ({
          model: "google/gemini-4-hydrogen",
          stopReason: "end_turn",
          content: [{ type: "text", text: "fallback-reply" }],
        }),
        onAcpSteps: (steps) => surfacedSteps.push(steps),
        onAcpToolStep: (step) => surfacedToolSteps.push(step),
        sessionKey: "s-fallback-test",
        timeoutMs: 5_000,
      });

      const res = await bridge({
        system: "sys",
        messages: [{ role: "user", content: "hello" }],
        tools: [],
      });
      assert.equal(res.model, "google/gemini-4-hydrogen");
      assert.equal(sentParams[0]?.model, "", "explicit empty model must be forwarded to reset warm sessions");
      assert.equal(sentParams[0]?.effort, "", "explicit empty effort must be forwarded to reset warm sessions");
      assert.ok(
        surfacedSteps.some((list) =>
          list.some((s) => s.includes("workbuddy") && s.includes("备用模型") && s.includes("Gemini 4 Hydrogen")),
        ),
        "falling back from ACP to HTTP fallbackLlm must surface an explicit visible step notice naming the actual fallback model",
      );
      assert.ok(
        surfacedToolSteps.some(
          (step) => step.kind === "note" && step.title.includes("Gemini 4 Hydrogen") && step.status === "done",
        ),
        "ACP fallback must also emit a structured onAcpToolStep so traceSteps from the fallback model never swallow the fallback notice",
      );

      // Offline host fallback path must also emit both step notice and structured toolStep with actual fallback model name
      const offlineToolSteps: Array<{ id: string; kind: string; title: string; detail?: string }> = [];
      const offlineBridge = createAcpBackedLlm({
        getAcpConfig: () => ({ harness: "workbuddy", model: "deepseek-v4.1-flash", effort: "high", fallbacks: [], fallbackToModel: true, permissionMode: "auto" }),
        resolveHostDevice: () => undefined,
        callAcpPrompt: async () => {
          throw new Error("should not call host when offline");
        },
        fallbackLlm: async () => ({
          model: "google/gemini-4-hydrogen",
          stopReason: "end_turn",
          content: [{ type: "text", text: "offline-fallback-reply" }],
        }),
        onAcpToolStep: (step) => offlineToolSteps.push(step),
        sessionKey: "s-offline-fallback-test",
        timeoutMs: 5_000,
      });
      const offlineRes = await offlineBridge({
        system: "sys",
        messages: [{ role: "user", content: "hello offline" }],
        tools: [],
      });
      assert.equal(offlineRes.model, "google/gemini-4-hydrogen");
      assert.ok(
        offlineToolSteps.some((s) => s.kind === "note" && s.title.includes("Gemini 4 Hydrogen") && (s.detail ?? "").includes("离线")),
        "offline host fallback must surface structured trace step with fallback model name and offline reason",
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P0-3 & P0-4: inactive harness pane guard (API mode / selectedAcp mismatch / CodeBuddy hy4std) and reactive acpModelsCache subscription", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");
    const { clearAcpDiscoveryCache, subscribeAcpModelsCache } = await import("../src/lib/assistant");

    // 1. Embedded/selectedAcp mode: when selectedAcp is Claude, viewing WorkBuddy (or CodeBuddy) must NOT expose mutating slider
    const codebuddyHarnesses: AcpHarnessInfoView[] = [
      ...HARNESSES,
      {
        id: "codebuddy",
        label: "CodeBuddy",
        command: "codebuddy",
        args: ["--acp"],
        available: true,
        supportsModelSelect: true,
        supportsSessionResume: true,
        supportsEffort: true,
        models: [{ id: "hy4std", label: "Hy4", isDefault: true, thinkingLevels: ["high"] }],
      },
    ];
    // API mode with cfg.acp.harness = "codebuddy" (not active because executionMode === "model")
    const apiCfg: AssistantConfigView = {
      rev: 1,
      providers: [{ id: "p1", label: "P1", protocol: "openai", baseUrl: "https://api.example.com/v1", hasKey: true, models: ["deepseek-chat"] }],
      models: [{ provider: "p1", model: "deepseek-chat" }],
      executionMode: "model",
      acp: { harness: "codebuddy", model: "hy4std", effort: "high", fallbacks: [], fallbackToModel: true, permissionMode: "auto" },
      subAssistant: { enabled: false, model: null, autoMemory: false, autoCalendar: false, autoWake: false, debounceMs: 2500 },
      voice: { enabled: false, provider: "openai", model: "gpt-4o-realtime-preview", voice: "alloy", hasKey: false },
      webSearch: { order: [], keys: {} },
      connectors: [],
      promptOverrides: [],
      onboardingCompleted: true,
      teaHouseEnabled: false,
      actionChainEnabled: false,
      actionChainInstalled: false,
      actionChainHasApiKey: false,
      agentIconTheme: "default",
    };
    const inactiveCodebuddyHtml = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: true,
        acpOnly: true,
        cfg: apiCfg,
        harnesses: codebuddyHarnesses,
        driverMode: "model",
        activeAgentKey: null,
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
      }),
    );
    assert.equal(inactiveCodebuddyHtml.includes('data-testid="effort-slider-track"'), false);
    assert.equal(
      inactiveCodebuddyHtml.includes("思考强度固定：高"),
      false,
      "inactive CodeBuddy pane must show switch-first prompt instead of falsely claiming fixed-high on the active harness",
    );
    assert.ok(inactiveCodebuddyHtml.includes("点选上方模型切至"));

    // 2. Reactive acpModelsCache notifies subscribers on mutation/clear
    let notifications = 0;
    const unsub = subscribeAcpModelsCache(() => {
      notifications += 1;
    });
    try {
      clearAcpDiscoveryCache();
      assert.ok(notifications >= 1, "acpModelsCache mutations must notify subscribed React views");
    } finally {
      unsub();
    }
  });
});
