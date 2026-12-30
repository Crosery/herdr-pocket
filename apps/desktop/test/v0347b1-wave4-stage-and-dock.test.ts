/**
 * Wave 4 Track W4-A verification suite:
 * 1. Pure 6-state assistant stage state machine (`resolveAssistantStageState`) & visible-message predicate
 *    (`hasVisibleAssistantMessages` / `isVisibleAssistantItem`).
 * 2. Start guidance (`resolveStartGuidance`), non-overwriting suggestion draft helper (`applyStartSuggestionDraft`),
 *    and one-shot first-send FLIP guard (`shouldAnimateFirstSendTransition`).
 * 3. Top identity anchor collision guard (`computeStageAnchorFit`) across 320px–2200px & all rail modes.
 * 4. Companion team preview priority sorting (`needs_you` > `working` > `idle`) & 3-member slice (`selectCompanionTeamPreview`).
 * 5. Real compiled SSR renders of `AssistantView`, `AssistantDotCompanionCard`, `BotTeamRosterSection`,
 *    and `PureAssistantStage` across empty/connecting/error/no-model/ready/active states and empty/5-bot dock states.
 *
 * Strictly zero `.tsx` source-grep: every UI assertion verifies real compiled component output & runtime state.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { AssistantItem } from "@herdr-pocket/protocol";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_w4_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_w4_radix_dialog.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-w4-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `virtual-w4-monaco:${specifier}`, shortCircuit: true };
    }
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-dialog") {
      return { url: VIRTUAL_RADIX_DIALOG_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-portal") {
      return { url: "virtual-w4-radix-portal:", shortCircuit: true };
    }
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
    if (url === "virtual-w4-radix-portal:") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const Portal = ({ children }) => children; export const Root = Portal; export default { Portal, Root };",
      };
    }
    if (url.startsWith("virtual-w4-xterm:")) {
      return { format: "module", shortCircuit: true, source: "export class Terminal {} export default {};" };
    }
    if (url.startsWith("virtual-w4-monaco:")) {
      return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const {
  COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT,
  applyStartSuggestionDraft,
  computeStageAnchorFit,
  hasVisibleAssistantMessages,
  isVisibleAssistantItem,
  resolveAssistantStageState,
  resolveStageRailReservedPx,
  resolveStartGuidance,
  selectCompanionTeamPreview,
  shouldAnimateFirstSendTransition,
} = await import("../src/lib/assistantStageState.ts");
const { assistantConfigStore, assistantStore } = await import("../src/lib/assistant.ts");
const { assistantDriverStore, setAssistantDriverMode } = await import("../src/lib/assistantDriver.ts");
const { botCollaborationStore } = await import("../src/lib/botCollaborationClient.ts");
const { resetBotSideSurface } = await import("../src/lib/botLifecycle.ts");
const { projectBotStore } = await import("../src/lib/projectBotClient.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { taskBoardStore } = await import("../src/lib/taskBoardStore.ts");
const { setTeaSideTab } = await import("../src/lib/teaHouse.ts");
const { AssistantView } = await import("../src/views/AssistantView.tsx");
const { AssistantDotCompanionCard } = await import("../src/components/AssistantInlineWorkspace.tsx");
const { BotTeamRosterSection } = await import("../src/components/BotTeamRosterSection.tsx");

const FORBIDDEN_UI_WORDING_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌|\/v1\/|not found/iu;
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const NATIVE_FORM_CONTROL_RE = /<(?:select|option)\b|<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i;

function makeBaseInput(overrides: Partial<Parameters<typeof resolveAssistantStageState>[0]> = {}) {
  return {
    items: [] as AssistantItem[],
    busy: false,
    loaded: true,
    ready: true,
    error: null as string | null,
    link: "online",
    server: "https://pocket.example.com",
    isMock: false,
    driverMode: "model" as const,
    hasEffectiveDriverAgent: false,
    hasPrimaryModel: true,
    isAcpExecution: false,
    hasReadyLocalHarness: false,
    ...overrides,
  };
}

describe("Wave 4 Track W4-A: 6-state Assistant Stage, Centered Composer & Right Companion Dock", () => {
  test("1. Visible-message predicate separates blank/placeholder projections from real messages, cards, tools, errors & pending turns", () => {
    assert.equal(hasVisibleAssistantMessages([]), false);
    assert.equal(isVisibleAssistantItem({ id: "p1", ts: 1, role: "assistant", text: "" }), false);
    assert.equal(isVisibleAssistantItem({ id: "p2", ts: 1, role: "assistant", text: "   \n\t " }), false);
    assert.equal(isVisibleAssistantItem({ id: "p3", ts: 1, role: "assistant", text: "…" }), false);
    assert.equal(isVisibleAssistantItem({ id: "p4", ts: 1, role: "assistant", text: "..." }), false);
    assert.equal(
      hasVisibleAssistantMessages([
        { id: "p1", ts: 1, role: "assistant", text: "" },
        { id: "p2", ts: 2, role: "assistant", text: "…" },
      ]),
      false,
    );

    const visibleCases: Array<[string, AssistantItem]> = [
      ["plain user message", { id: "u1", ts: 1, role: "user", text: "你好" }],
      ["user ellipsis text", { id: "u2", ts: 1, role: "user", text: "..." }],
      ["assistant reply text", { id: "a1", ts: 1, role: "assistant", text: "好的，我来看一下" }],
      ["streaming pending turn", { id: "a2", ts: 1, role: "assistant", text: "", streaming: true }],
      ["thinkingStreaming turn", { id: "a3", ts: 1, role: "assistant", text: "", thinkingStreaming: true }],
      ["error item", { id: "a4", ts: 1, role: "assistant", text: "", error: true }],
      ["image attachment only", { id: "a5", ts: 1, role: "user", text: "", attachments: [{ id: "att-1", kind: "image", name: "a.png", mime: "image/png", size: 120 }] }],
      ["action card", { id: "a6", ts: 1, role: "assistant", text: "", action: { id: "act-1", kind: "send", summary: "发送", state: "pending" } as never }],
      ["notice card", { id: "a7", ts: 1, role: "notice", text: "", notice: { id: "n-1", kind: "done", title: "完成", body: "已构建", ts: 1 } as never }],
      ["connectorSetupCard", { id: "a8", ts: 1, role: "assistant", text: "", connectorSetupCard: { connectorKind: "feishu" } as never }],
      ["plugin setupCard", { id: "a9", ts: 1, role: "assistant", text: "", setupCard: { kind: "plugin_setup", pluginId: "image-gen", title: "生图", summary: "配置", action: "enable" } as never }],
      ["tool traceSteps", { id: "a10", ts: 1, role: "assistant", text: "", traceSteps: [{ id: "s1", label: "读取文件", status: "done" }] as never }],
      ["legacy steps", { id: "a11", ts: 1, role: "assistant", text: "", steps: ["检查进度"] }],
      ["thinking text", { id: "a12", ts: 1, role: "assistant", text: "", thinking: "正在排查" }],
    ];

    for (const [label, item] of visibleCases) {
      assert.equal(isVisibleAssistantItem(item), true, `expected visible for ${label}`);
      assert.equal(hasVisibleAssistantMessages([item]), true, `expected visible thread for ${label}`);
    }
  });

  test("2. Full 6-state truth table for resolveAssistantStageState (never leaves 1440x900 blank desert or masks errors)", () => {
    // ① connecting_empty (unconnected / offline / handshaking / history not loaded yet)
    for (const tc of [
      { label: "no server", patch: { server: "", link: "idle", loaded: false } },
      { label: "connecting link", patch: { link: "connecting", loaded: false } },
      { label: "offline link", patch: { link: "offline", loaded: true } },
      { label: "online but not loaded yet", patch: { link: "online", loaded: false } },
    ]) {
      const state = resolveAssistantStageState(makeBaseInput(tc.patch));
      assert.equal(state.kind, "connecting_empty", tc.label);
      assert.equal(state.isStartLayout, true, tc.label);
      assert.equal(state.canSend, false, `${tc.label}: must forbid sending before deliverable`);
      assert.ok(state.statusLine && state.statusLine.length > 0, `${tc.label}: must provide truthful status line`);
    }

    // ② load_error_empty (history load failed and no visible messages)
    const errEmpty = resolveAssistantStageState(makeBaseInput({ error: "gateway timeout", loaded: true }));
    assert.equal(errEmpty.kind, "load_error_empty");
    assert.equal(errEmpty.isStartLayout, true);
    assert.equal(errEmpty.canSend, false);
    assert.equal(errEmpty.canRetryLoad, true);
    assert.equal(errEmpty.statusLine, "gateway timeout");

    // ③ ready_empty (connected, loaded, usable engine, truly empty)
    for (const patch of [
      { hasPrimaryModel: true, ready: true },
      { hasPrimaryModel: false, ready: false, isAcpExecution: true },
      { hasPrimaryModel: false, ready: false, hasReadyLocalHarness: true },
      { hasPrimaryModel: false, ready: false, isMock: true, link: "idle" },
      { driverMode: "agent" as const, hasEffectiveDriverAgent: true, hasPrimaryModel: false, ready: false },
    ]) {
      const readyState = resolveAssistantStageState(makeBaseInput(patch));
      assert.equal(readyState.kind, "ready_empty");
      assert.equal(readyState.isStartLayout, true);
      assert.equal(readyState.canSend, true);
    }

    // ④ no_model_empty (connected & loaded, no available model/harness/agent)
    const noModel = resolveAssistantStageState(
      makeBaseInput({ ready: false, hasPrimaryModel: false, isAcpExecution: false, hasReadyLocalHarness: false }),
    );
    assert.equal(noModel.kind, "no_model_empty");
    assert.equal(noModel.isStartLayout, true);
    assert.equal(noModel.canSend, false);
    assert.ok(noModel.statusLine && !noModel.statusLine.includes("已能聊"));

    const noAgent = resolveAssistantStageState(
      makeBaseInput({ driverMode: "agent", hasEffectiveDriverAgent: false }),
    );
    assert.equal(noAgent.kind, "no_model_empty");
    assert.equal(noAgent.canSend, false);

    // ⑤ active_thread (visible messages OR busy; load error while thread exists NEVER clears thread!)
    const activeWithError = resolveAssistantStageState(
      makeBaseInput({
        items: [{ id: "m1", ts: 1, role: "user", text: "帮我检查构建" }],
        error: "older page fetch failed",
      }),
    );
    assert.equal(activeWithError.kind, "active_thread");
    assert.equal(activeWithError.isStartLayout, false);
    assert.equal(activeWithError.canRetryLoad, true);
    assert.equal(activeWithError.canSend, true);

    const activeBusy = resolveAssistantStageState(makeBaseInput({ items: [], busy: true }));
    assert.equal(activeBusy.kind, "active_thread");
    assert.equal(activeBusy.isStartLayout, false);

    // Placeholder-only item does NOT flip ready_empty to active_thread
    const placeholderOnly = resolveAssistantStageState(
      makeBaseInput({ items: [{ id: "ph", ts: 1, role: "assistant", text: "…" }] }),
    );
    assert.equal(placeholderOnly.kind, "ready_empty");
    assert.equal(placeholderOnly.hasVisibleMessages, false);
  });

  test("3. Start suggestions, needs-you replacement, non-overwriting draft rule & one-shot FLIP transition guard", () => {
    const noCtx = resolveStartGuidance({ hasPriorContext: false, needsYouItem: null });
    assert.equal(noCtx.kind, "suggestions");
    assert.deepEqual(
      noCtx.items.map((x) => x.label),
      ["看看待办", "整理文件"],
      "must omit「接着上次」when no real prior context exists",
    );

    const withCtx = resolveStartGuidance({ hasPriorContext: true, needsYouItem: null });
    assert.equal(withCtx.kind, "suggestions");
    assert.deepEqual(withCtx.items.map((x) => x.label), ["看看待办", "接着上次", "整理文件"]);
    assert.ok(withCtx.items.length <= 3);

    // Real needs-you item replaces the entire suggestion set (never stacked)
    const withNeeds = resolveStartGuidance({
      hasPriorContext: true,
      needsYouItem: {
        id: "ny-1",
        source: "bot_decision",
        sourceLabel: "助理请示",
        title: "确认发布分支",
        actionLabel: "去决定",
        botId: "bot-pm",
      },
    });
    assert.equal(withNeeds.kind, "needs_you");
    assert.equal(withNeeds.item.title, "确认发布分支");

    // Draft fill rule: fills empty draft, NEVER overwrites existing user draft
    assert.deepEqual(applyStartSuggestionDraft("", "帮我看看今天有哪些待办需要跟进"), {
      nextDraft: "帮我看看今天有哪些待办需要跟进",
      applied: true,
    });
    assert.deepEqual(applyStartSuggestionDraft("   ", "整理文件"), {
      nextDraft: "整理文件",
      applied: true,
    });
    assert.deepEqual(applyStartSuggestionDraft("我已经写了一半的内容", "看看待办"), {
      nextDraft: "我已经写了一半的内容",
      applied: false,
    });

    // FLIP transition plays ONLY on accepted user send from start -> thread in active foreground
    const baseEnv = {
      fromStart: true,
      toStart: false,
      userInitiatedSend: true,
      reducedMotion: false,
      documentVisible: true,
      appFocused: true,
      calmOrLowPower: false,
    };
    assert.equal(shouldAnimateFirstSendTransition(baseEnv), true);
    for (const override of [
      { fromStart: false },
      { toStart: true },
      { userInitiatedSend: false },
      { reducedMotion: true },
      { documentVisible: false },
      { appFocused: false },
      { calmOrLowPower: true },
    ]) {
      assert.equal(shouldAnimateFirstSendTransition({ ...baseEnv, ...override }), false);
    }
  });

  test("4. Identity anchor collision guard never allows right rail to overlap the top anchor button across 320px–2200px", () => {
    assert.equal(computeStageAnchorFit(1172, "none"), "full");
    assert.equal(computeStageAnchorFit(1172, "card"), "full");
    assert.equal(computeStageAnchorFit(760, "card"), "compact");
    assert.equal(computeStageAnchorFit(864, "bot-side"), "compact-safe");
    assert.equal(computeStageAnchorFit(956, "drawer"), "compact-safe");
    assert.equal(computeStageAnchorFit(1036, "bot-side-wide"), "compact-safe");

    const modes = ["none", "card", "bot-side", "bot-side-wide", "drawer", "browser"] as const;
    for (let width = 320; width <= 2200; width += 8) {
      for (const mode of modes) {
        const fit = computeStageAnchorFit(width, mode);
        const reserved = resolveStageRailReservedPx(width, mode);
        const railLeft = width - reserved;
        const centerX = width / 2;
        if (fit === "full" && reserved > 0) {
          assert.ok(centerX + 128 <= railLeft - 12, `full anchor collision at width=${width}, mode=${mode}`);
        }
        if (fit === "compact" && reserved > 0) {
          assert.ok(centerX + 20 <= railLeft - 8, `compact anchor collision at width=${width}, mode=${mode}`);
        }
      }
    }
  });

  test("5. Companion team preview sorts needs_you > working > idle and slices at 3 with accurate overflowCount", () => {
    const sorted = selectCompanionTeamPreview([
      { projectId: "b-idle-old", name: "闲置旧", needsCount: 0, workingCount: 0, directBusy: false, latestUpdatedAt: 10, taskLine: "空闲" },
      { projectId: "b-work", name: "处理中", needsCount: 0, workingCount: 1, directBusy: false, latestUpdatedAt: 20, taskLine: "跑回归" },
      { projectId: "b-idle-new", name: "闲置新", needsCount: 0, workingCount: 0, directBusy: false, latestUpdatedAt: 90, taskLine: "待命" },
      { projectId: "b-needs", name: "待确认", needsCount: 2, workingCount: 0, directBusy: false, latestUpdatedAt: 5, taskLine: "确认发布" },
      { projectId: "b-direct", name: "直聊忙", needsCount: 0, workingCount: 0, directBusy: true, latestUpdatedAt: 50, taskLine: "整理文档" },
    ]);

    assert.equal(COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT, 3);
    assert.equal(sorted.totalCount, 5);
    assert.equal(sorted.overflowCount, 2);
    assert.deepEqual(
      sorted.visible.map((x) => [x.entry.projectId, x.status, x.statusLabel]),
      [
        ["b-needs", "needs_you", "需回复"],
        ["b-direct", "working", "进行中"],
        ["b-work", "working", "进行中"],
      ],
    );
    assert.deepEqual(
      sorted.all.map((x) => x.entry.projectId),
      ["b-needs", "b-direct", "b-work", "b-idle-new", "b-idle-old"],
    );
  });

  test("6. Real compiled SSR renders of AssistantView across all stage states and AssistantDotCompanionCard across empty & 5-bot dock states", () => {
    const prevAsst = assistantStore.get();
    const prevCfg = assistantConfigStore.get();
    const prevDriver = assistantDriverStore.get();
    const prevLive = liveStore.get();
    const prevSettings = settingsStore.get();
    const prevCollab = botCollaborationStore.get();
    const prevBot = projectBotStore.get();

    try {
      setTeaSideTab("assistant");
      resetBotSideSurface();
      taskBoardStore.resetForTest();
      setAssistantDriverMode("model", null);
      settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", notifications: true });
      assistantConfigStore.set({
        ...prevCfg,
        loaded: true,
        config: {
          rev: 1,
          executionMode: "model",
          providers: [{ id: "openai", label: "OpenAI", protocol: "openai", hasKey: true }],
          models: [{ provider: "openai", model: "gpt-5.4" }],
          connectors: [{ id: "c1", kind: "rss", label: "工程周报", enabled: true }],
        } as never,
      });

      const renderStage = () =>
        renderToStaticMarkup(
          React.createElement(
            ToastProvider,
            null,
            React.createElement(AssistantView, {
              fullStage: true,
              onOpenAgent: () => {},
              onToggleProfile: () => {},
              profileOpen: false,
            }),
          ),
        );

      // (a) connecting_empty: handshake not finished yet -> NEVER blank desert!
      liveStore.set({ ...prevLive, link: "connecting", devices: {}, agents: {} });
      assistantStore.set({ ...prevAsst, loaded: false, ready: false, busy: false, error: null, items: [], reminders: [], memorySummary: null });
      botCollaborationStore.set({ ...prevCollab, needsYou: null, rooms: [] });
      projectBotStore.set({ ...prevBot, overview: null });
      const connectingHtml = renderStage();
      assert.ok(connectingHtml.includes('data-stage-layout="start"'));
      assert.ok(connectingHtml.includes('data-stage-state="connecting_empty"'));
      assert.ok(connectingHtml.includes('data-composer-layout="start"'));
      assert.ok(connectingHtml.includes("可以先写下来"));
      assert.ok(connectingHtml.includes('data-testid="assistant-stage-status-line"'));
      assert.match(connectingHtml, /data-testid="assistant-send-btn"[^>]*disabled/);

      // (b) load_error_empty: real failure -> specific error + in-place retry, NOT disguised as welcome
      liveStore.set({ ...prevLive, link: "online", devices: {}, agents: {} });
      assistantStore.set({ ...prevAsst, loaded: true, ready: true, busy: false, error: "HTTP 503", items: [], reminders: [], memorySummary: null });
      const errorEmptyHtml = renderStage();
      assert.ok(errorEmptyHtml.includes('data-stage-state="load_error_empty"'));
      assert.ok(errorEmptyHtml.includes("暂时没能读取对话"));
      assert.ok(errorEmptyHtml.includes('data-testid="assistant-stage-retry-btn"'));
      assert.equal(errorEmptyHtml.includes("今天想一起做什么？"), false);

      // (c) no_model_empty: connected & loaded, zero models/harnesses -> guides capability choice, never promises ready
      assistantConfigStore.set({ ...prevCfg, loaded: true, config: { rev: 1, executionMode: "model", providers: [], models: [], connectors: [] } as never });
      assistantStore.set({ ...prevAsst, loaded: true, ready: false, busy: false, error: null, items: [], reminders: [], memorySummary: null });
      const noModelHtml = renderStage();
      assert.ok(noModelHtml.includes('data-stage-state="no_model_empty"'));
      assert.ok(noModelHtml.includes("连上模型，我就能回复你了") || noModelHtml.includes("先选一个模型") || noModelHtml.includes("先选一个可用能力"));
      assert.ok(noModelHtml.includes('data-testid="assistant-stage-pick-engine-btn"'));
      assert.ok(noModelHtml.includes('data-testid="assistant-stage-open-settings-btn"'));
      assert.match(noModelHtml, /data-testid="assistant-send-btn"[^>]*disabled/);

      // (d) ready_empty without prior context -> 2 lightweight suggestions (omits「接着上次」)
      assistantConfigStore.set({
        ...prevCfg,
        loaded: true,
        config: {
          rev: 1,
          executionMode: "model",
          providers: [{ id: "openai", label: "OpenAI", protocol: "openai", hasKey: true }],
          models: [{ provider: "openai", model: "gpt-5.4" }],
          connectors: [{ id: "c1", kind: "rss", label: "工程周报", enabled: true }],
        } as never,
      });
      assistantStore.set({
        ...prevAsst,
        loaded: true,
        ready: true,
        busy: false,
        error: null,
        items: [{ id: "ph-1", ts: 1, role: "assistant", text: "…" }], // placeholder-only stays start layout!
        reminders: [],
        memorySummary: null,
      });
      const readyNoCtxHtml = renderStage();
      assert.ok(readyNoCtxHtml.includes('data-stage-state="ready_empty"'));
      assert.ok(readyNoCtxHtml.includes("今天想一起做什么？"));
      assert.ok(readyNoCtxHtml.includes("说说想做的事，或把文件拖到这里。"));
      assert.ok(readyNoCtxHtml.includes('data-testid="assistant-start-suggestion-todos"'));
      assert.ok(readyNoCtxHtml.includes('data-testid="assistant-start-suggestion-files"'));
      assert.equal(readyNoCtxHtml.includes('data-testid="assistant-start-suggestion-resume"'), false);

      // (e) ready_empty with real needs-you -> replaces suggestion set completely (never stacked)
      botCollaborationStore.set({
        ...prevCollab,
        needsYou: {
          generatedAt: 100,
          nowCount: 1,
          todayCount: 0,
          items: [
            {
              id: "ny-stage-1",
              source: "bot_decision",
              urgency: "now",
              title: "确认生产回滚策略",
              summary: "等待拍板",
              botId: "bot-pm",
              actionLabel: "去决定",
              createdAt: 100,
              updatedAt: 100,
            },
          ],
        },
        rooms: [],
      });
      const readyNeedsHtml = renderStage();
      assert.ok(readyNeedsHtml.includes('data-testid="assistant-start-needs-you-row"'));
      assert.ok(readyNeedsHtml.includes("确认生产回滚策略"));
      assert.equal(readyNeedsHtml.includes('data-testid="assistant-start-suggestions"'), false, "needs-you row must replace suggestions, never stack");

      // (f) active_thread with visible message + background history error -> preserves thread + in-place retry
      assistantStore.set({
        ...prevAsst,
        loaded: true,
        ready: true,
        busy: false,
        error: "older history timeout",
        items: [{ id: "u-real", ts: 10, role: "user", text: "先帮我检查 CI 门禁" }],
        reminders: [],
        memorySummary: { totalNodes: 42 } as never,
      });
      const activeThreadHtml = renderStage();
      assert.ok(activeThreadHtml.includes('data-stage-layout="thread"'));
      assert.ok(activeThreadHtml.includes('data-stage-state="active_thread"'));
      assert.ok(activeThreadHtml.includes('data-composer-layout="thread"'));
      assert.ok(activeThreadHtml.includes("先帮我检查 CI 门禁"));
      assert.ok(activeThreadHtml.includes('data-testid="assistant-thread-load-error-retry"'));

      // (g) Right companion card: empty team state
      assistantStore.set({
        ...assistantStore.get(),
        settings: { ...assistantStore.get().settings, teaHouseEnabled: true },
        memorySummary: { totalNodes: 42 } as never,
      });
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 1, llmCalls: 0, activeProjectId: null, totalProjects: 0,
          totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [],
        },
      });
      const emptyDockHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(AssistantDotCompanionCard, {
            visible: true,
            stageWidth: 1172,
            onSelectSpace: () => {},
            onOpenBrowserHub: () => {},
            onClose: () => {},
            onCall: () => {},
          }),
        ),
      );
      assert.ok(emptyDockHtml.includes('data-testid="bot-team-empty-add-btn"'));
      assert.ok(emptyDockHtml.includes('data-testid="dot-card-close-btn"'));
      assert.ok(emptyDockHtml.includes('data-testid="dot-edit-profile-btn"'));
      assert.equal(emptyDockHtml.includes('data-testid="dot-profile-editor"'), false, "avatar chooser must only mount after clicking edit profile");
      assert.equal(emptyDockHtml.includes('data-testid="bot-team-add-toggle-btn"'), false);
      assert.equal(emptyDockHtml.includes("+ 添加协作助理"), false);
      assert.equal(emptyDockHtml.includes("v3-dot-quick-grid"), false);
      assert.ok(emptyDockHtml.includes('data-testid="dot-browser-row"'));
      assert.ok(emptyDockHtml.includes('data-testid="dot-plugins-row"'));
      assert.ok(emptyDockHtml.includes('data-testid="dot-device-section"') || emptyDockHtml.includes('data-testid="dot-device-summary"'));

      // (h) Right companion card: 5-bot team -> priority sorted, max 3 previewed +「查看全部（5）」
      const makeBot = (id: string, name: string, needs: number, working: number, updatedAt: number) => ({
        bot: {
          projectId: id,
          name,
          repoPath: `/workspace/${id}`,
          avatarId: "bunny-pm",
          roleKind: "project" as const,
          color: "#E11D48",
          soulSummary: `负责${name}`,
          memorySummary: "",
          secretGrants: [],
          advisorEnabled: true,
          createdAt: 1,
          updatedAt,
        },
        counts: { needs_you: needs, working, waiting: 0, planned: 0, done: 0, canceled: 0 },
        totalItems: needs + working,
        latestUpdatedAt: updatedAt,
      });
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 100, llmCalls: 0, activeProjectId: "b-1", totalProjects: 5,
          totals: { needs_you: 1, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [
            makeBot("b-idle-1", "空闲一号", 0, 0, 10),
            makeBot("b-work-1", "进行中一号", 0, 1, 20),
            makeBot("b-idle-2", "空闲二号", 0, 0, 30),
            makeBot("b-needs-1", "需回复一号", 1, 0, 5),
            makeBot("b-idle-3", "空闲三号", 0, 0, 40),
          ],
        },
      });
      const fiveBotRosterHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(BotTeamRosterSection, { onCloseCard: () => {}, onManageTeam: () => {} })),
      );
      assert.ok(fiveBotRosterHtml.includes('data-testid="bot-team-add-toggle-btn"'));
      assert.ok(fiveBotRosterHtml.includes('data-testid="bot-team-manage-btn"'));
      assert.ok(fiveBotRosterHtml.includes('data-testid="bot-team-show-all-btn"'));
      assert.ok(fiveBotRosterHtml.includes("查看全部（5）"));
      assert.equal(fiveBotRosterHtml.match(/data-testid="bot-team-item-/g)?.length, 3, "default preview must show at most 3 members");
      const needsPos = fiveBotRosterHtml.indexOf('data-testid="bot-team-item-b-needs-1"');
      const workPos = fiveBotRosterHtml.indexOf('data-testid="bot-team-item-b-work-1"');
      const idle3Pos = fiveBotRosterHtml.indexOf('data-testid="bot-team-item-b-idle-3"');
      assert.ok(needsPos > 0 && workPos > needsPos && idle3Pos > workPos, "needs_you must sort before working, before newest idle");

      // Guardrails across all rendered HTML outputs
      for (const [label, html] of [
        ["connecting_empty", connectingHtml],
        ["load_error_empty", errorEmptyHtml],
        ["no_model_empty", noModelHtml],
        ["ready_empty", readyNoCtxHtml],
        ["ready_needs", readyNeedsHtml],
        ["active_thread", activeThreadHtml],
        ["empty_dock", emptyDockHtml],
        ["five_bot_roster", fiveBotRosterHtml],
      ] as const) {
        assert.equal(FORBIDDEN_UI_WORDING_RE.test(html), false, `${label}: forbidden wording/URL leaked`);
        assert.equal(EMOJI_RE.test(html), false, `${label}: emoji found`);
        assert.equal(NATIVE_FORM_CONTROL_RE.test(html), false, `${label}: native OS form control found`);
      }
    } finally {
      resetBotSideSurface();
      assistantStore.set(prevAsst);
      assistantConfigStore.set(prevCfg);
      setAssistantDriverMode(prevDriver.mode, prevDriver.agentKey);
      liveStore.set(prevLive);
      settingsStore.set(prevSettings);
      botCollaborationStore.set(prevCollab);
      projectBotStore.set(prevBot);
      taskBoardStore.resetForTest();
    }
  });

  test("7. AssistantProjectProxyCard shows honest 补充要点 + single-line summary for 0/6 incomplete items and full 6-field grid + 全采纳 for complete items", async () => {
    const { AssistantProjectProxyCard } = await import("../src/components/AssistantProjectProxyCard.tsx");
    const { ProjectOverviewStrip } = await import("../src/components/ProjectBotDrawer.tsx");
    const { ToastProvider } = await import("../src/components/PocketUI.tsx");
    const { projectBotStore } = await import("../src/lib/projectBotClient.ts");
    const prevBot = projectBotStore.get();
    try {
      const bot = {
        projectId: "bot-pm",
        name: "糯米",
        repoPath: "/workspace/pocket",
        color: "#ec4899",
        soulSummary: "负责需求收敛",
        memorySummary: "",
        secretGrants: [],
        advisorEnabled: true,
        createdAt: 1,
        updatedAt: 2,
      };
      const emptyItem = {
        itemId: "item-empty-0",
        projectId: "bot-pm",
        title: "等你确认发布清单第 3 项",
        summary: "核对双主题与设置外框对齐结果",
        status: "needs_you" as const,
        cardKind: "pm_alignment" as const,
        alignment: {},
        replies: [],
        premiseAttackCount: 0,
        sameErrorFailureCount: 0,
        reviewRounds: 1,
        createdAt: 1,
        updatedAt: 2,
      };
      const completeItem = {
        ...emptyItem,
        itemId: "item-complete-6",
        alignment: {
          goal: "完成双主题设置窗 0 跳变交付",
          users: "桌面与鸿蒙用户",
          happyPath: "切换 15 个设置页保持外框稳定并可一键返回",
          constraints: "零改受保护旧测且单文件不超棘轮上限",
          acceptance: "12 组视口明暗实拍 0 跳变 0 遮挡",
          outOfScope: "不改动后端中继存储格式",
        },
      };

      const htmlEmpty = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantProjectProxyCard, { bot, item: emptyItem })),
      );
      assert.ok(htmlEmpty.includes('data-alignment-complete="false"'));
      assert.ok(htmlEmpty.includes('data-testid="proxy-alignment-compact-summary"'));
      assert.ok(htmlEmpty.includes("方案确认进度：0/6"));
      assert.ok(htmlEmpty.includes("不做范围（必填边界）"));
      assert.equal(htmlEmpty.includes("待补充明确边界"), false, "0/6 card must collapse empty 6-box placeholders");
      assert.ok(htmlEmpty.includes('data-action-mode="fill_alignment"'));
      assert.ok(htmlEmpty.includes("补充要点"));
      assert.equal(htmlEmpty.includes("全采纳"), false, "0/6 card must not mislead user with 全采纳");

      const htmlComplete = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantProjectProxyCard, { bot, item: completeItem })),
      );
      assert.ok(htmlComplete.includes('data-alignment-complete="true"'));
      assert.equal(htmlComplete.includes('data-testid="proxy-alignment-compact-summary"'), false);
      assert.ok(htmlComplete.includes("方案确认进度：6/6"));
      assert.ok(htmlComplete.includes("不改动后端中继存储格式"));
      assert.ok(htmlComplete.includes('data-action-mode="accept_all"'));
      assert.ok(htmlComplete.includes("全采纳"));
      assert.ok(htmlComplete.includes("自定义回复"));

      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 100,
          llmCalls: 0,
          activeProjectId: "bot-pm",
          totalProjects: 1,
          totals: { needs_you: 1, working: 2, waiting: 0, planned: 0, done: 3, canceled: 0 },
          projects: [{
            bot,
            counts: { needs_you: 1, working: 2, waiting: 0, planned: 0, done: 3, canceled: 0 },
            totalItems: 6,
            latestNeedsYouItem: emptyItem,
            latestUpdatedAt: 2,
          }],
        },
      });
      const stripHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(ProjectOverviewStrip)));
      assert.ok(stripHtml.includes('data-testid="project-overview-strip"'));
      assert.ok(stripHtml.includes("需要你 1"));
      assert.ok(stripHtml.includes("工作中 2"));
      assert.ok(stripHtml.includes("已完成 3"));
      assert.ok(stripHtml.includes('data-testid="overview-manage-project-bots-btn"'));
      assert.ok(stripHtml.includes('data-active-project="true"'));
      assert.equal(stripHtml.includes("待补充明确边界"), false);
    } finally {
      projectBotStore.set(prevBot);
    }
  });
});
