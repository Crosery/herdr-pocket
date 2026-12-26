import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { runQueuedHarnessSwitch, type Agent, type ConvEvent, type ModelSwitchVerificationStatus } from "@herdr-pocket/protocol";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_chatui_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_chatui_radix_dialog.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@xterm/xterm" || specifier.startsWith("@xterm/addon-")) {
      return { url: `xterm-stub:${specifier}`, shortCircuit: true };
    }
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `monaco-stub:${specifier}`, shortCircuit: true };
    }
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-dialog") {
      return { url: VIRTUAL_RADIX_DIALOG_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        source:
          'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (node) => node; export default { ...RD, createPortal };',
        shortCircuit: true,
      };
    }
    if (url === VIRTUAL_RADIX_DIALOG_URL) {
      return {
        format: "module",
        source: `
          import React from "react";
          const Ctx = React.createContext(false);
          export const Root = ({ open, children }) => React.createElement(Ctx.Provider, { value: Boolean(open) }, children);
          export const Portal = ({ children }) => React.useContext(Ctx) ? React.createElement(React.Fragment, null, children) : null;
          export const Overlay = ({ children, ...p }) => React.createElement("div", { "data-radix-overlay": "true", ...p }, children);
          export const Content = ({ children, onOpenAutoFocus, onPointerDownOutside, onInteractOutside, onFocusOutside, ...p }) => React.createElement("div", { role: "dialog", ...p }, children);
          export const Title = ({ children, ...p }) => React.createElement("h2", p, children);
          export const Description = ({ children, ...p }) => React.createElement("p", p, children);
          export const Close = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
          export const Trigger = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
        `,
        shortCircuit: true,
      };
    }
    if (url.startsWith("xterm-stub:")) {
      return {
        format: "module",
        source: "export class Terminal {}; export class FitAddon {}; export class ImageAddon {}; export class Unicode11Addon {}; export class WebglAddon {};",
        shortCircuit: true,
      };
    }
    if (url.startsWith("monaco-stub:")) {
      return { format: "module", source: "export default {}; export const editor = {};", shortCircuit: true };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", source: "export default '';", shortCircuit: true };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: url,
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

import { closeStreamingMarkdown } from "../src/lib/streamingMarkdownHelper.ts";
import {
  adaptSetModelResponseForQueue,
  areEquivalentModelIds,
  formatModelSwitchReason,
  getRememberedEffortValuesByModel,
  getRememberedModelEffort,
  rememberModelEffort,
  resetRememberedModelEffortsForTest,
  resolveModelSwitchOutcome,
} from "../src/lib/modelSwitchStatus.ts";
import { createBufferedEventMerger, foldConvEvents, type ChatRow, type ToolStep } from "../src/lib/chatFold.ts";
import {
  CHAT_SUBPIXEL_SCROLL_EPSILON_PX,
  reconcilePinnedChatScroll,
} from "../src/lib/chatLayoutTelemetry.ts";
import {
  computeAutoAgentModelMeta,
  fetchAgentModelsWithFallback,
  invalidateModelCatalogCache,
  MODEL_OVERRIDE_TTL_MS,
  seedModelCatalogCacheForTest,
} from "../src/lib/modelCatalogClient.ts";
import { extractT3FileDiffPills } from "../src/lib/compactTraceMode.ts";
import { chatQueueStore, resetChatQueueForTest } from "../src/lib/chatQueue.ts";
import { interleaveOptimisticSends, reconcileOutgoingGated } from "../src/lib/chatQueueLogic.ts";
import { readCoalescer } from "../src/lib/relay.ts";
import { invalidateCachedSession, setCachedSessionEvents } from "../src/lib/sessionEventsCache.ts";

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const {
  ChatRuntimePinBar,
  computePinDrawerMaxHeightPx,
  computePinDrawerPortalPlacement,
  shouldFetchPinBarRuntime,
  writePinBarExpanded,
} = await import("../src/components/ChatRuntimePinBar.tsx");
const { ChatTimelineRows } = await import("../src/components/ChatTimeline.tsx");
const { ChatTurnRail, extractChatTurnRailItems } = await import("../src/components/ChatTurnRail.tsx");
const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport.tsx");
const { EffortSliderControl, ModelSwitchDropdown } = await import("../src/components/ModelSwitchDropdown.tsx");
const { AgentDetailPanel } = await import("../src/views/AgentsView.tsx");
const {
  hasXtermRendererDims,
  isBenignCanceledRejection,
  safeFitTerminal,
  safeProposeDimensions,
  safeResizeTerminal,
} = await import("../src/components/TerminalSurface.tsx");

const DESKTOP_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function readAsset(rel: string): string {
  return readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-1/hc:t1",
    deviceId: "host-1",
    localId: "t1",
    source: "hc",
    harness: "codex",
    status: "idle",
    sessionKey: "sess-1",
    model: "openai/gpt-6.2-astra",
    thinkingLevel: "high",
    updatedAt: 1_700_000_000_000,
    isShell: false,
    ...overrides,
  };
}

describe("v0.3.47b1 streamingMarkdownHelper: closeStreamingMarkdown", () => {
  test("auto-closes unclosed triple-backtick and tilde code fences without mutating inside code", () => {
    assert.equal(
      closeStreamingMarkdown("```ts\nconst x = '**not bold';"),
      "```ts\nconst x = '**not bold';\n```",
    );
    assert.equal(
      closeStreamingMarkdown("~~~python\nprint('[link](url')\n"),
      "~~~python\nprint('[link](url')\n~~~",
    );
  });

  test("strips incomplete trailing [text](url link syntax and closes dangling inline markers in trailing paragraph only", () => {
    assert.equal(closeStreamingMarkdown("See [Pocket docs](https://pocket.example.com/gu"), "See Pocket docs");
    assert.equal(closeStreamingMarkdown("Hello **streaming bold"), "Hello **streaming bold**");
    assert.equal(closeStreamingMarkdown("Hello *italic"), "Hello *italic*");
    assert.equal(closeStreamingMarkdown("Hello ~~strike"), "Hello ~~strike~~");
    assert.equal(closeStreamingMarkdown("Run `pnpm typecheck"), "Run `pnpm typecheck`");
    // Complete code block MUST stay 100% untouched even if it contains raw markdown markers
    const withCompletedCode = "```js\nconst a = '**keep [raw](https://ex';\n```\nNow **active";
    assert.equal(
      closeStreamingMarkdown(withCompletedCode),
      "```js\nconst a = '**keep [raw](https://ex';\n```\nNow **active**",
    );
    // List bullets and standalone arithmetic stars stay untouched
    assert.equal(closeStreamingMarkdown("* item one\n* item two"), "* item one\n* item two");
    assert.equal(closeStreamingMarkdown("2 * 3 = 6"), "2 * 3 = 6");
  });
});

describe("v0.3.47b1 modelSwitchStatus: honest 5-state verification, modelErrorText, and valuesByModel", () => {
  test("maps all 5 top-level status values and legacy application fallback honestly", () => {
    const confirmed = resolveModelSwitchOutcome(
      { modelId: "gpt-6.2-astra", thinkingLevel: "xhigh" },
      { ok: true, status: "confirmed", appliedModel: "gpt-6.2-astra", appliedEffort: "xhigh" },
      "gpt-6.2-astra · 极高",
    );
    assert.equal(confirmed.status, "confirmed");
    assert.equal(confirmed.badgeLabel, "已确认");
    assert.equal(confirmed.isError, false);
    assert.equal(confirmed.shouldApplyOverride, true);
    assert.equal(confirmed.appliedModel, "gpt-6.2-astra");
    assert.equal(confirmed.appliedEffort, "xhigh");

    const fallback = resolveModelSwitchOutcome(
      { modelId: "gpt-6.3-pro" },
      {
        ok: true,
        status: "fallback",
        appliedModel: "gpt-6.2-astra",
        appliedEffort: "medium",
        fallbackFrom: "gpt-6.3-pro",
        reason: "HTTP 404 model_not_found",
      },
    );
    assert.equal(fallback.status, "fallback");
    assert.equal(fallback.badgeLabel, "已回退");
    assert.equal(fallback.isError, true);
    assert.equal(fallback.shouldApplyOverride, true);
    assert.match(fallback.toastText, /已回退/);
    assert.match(fallback.toastText, /gpt-6\.3-pro/);
    assert.match(fallback.toastText, /gpt-6\.2-astra/);
    assert.match(fallback.toastText, /找不到/);

    const dispatched = resolveModelSwitchOutcome(
      { modelId: "gpt-6.2-astra" },
      { ok: true, status: "dispatched_unconfirmed" },
    );
    assert.equal(dispatched.status, "dispatched_unconfirmed");
    assert.equal(dispatched.badgeLabel, "已发送 · 待终端确认");
    assert.equal(dispatched.isError, false);
    assert.equal(dispatched.shouldScheduleRefresh, true);
    assert.equal(dispatched.shouldApplyOverride, false);

    const rejected = resolveModelSwitchOutcome(
      { modelId: "restricted-model" },
      { ok: false, status: "rejected", reason: "HTTP 403 forbidden" },
    );
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.badgeLabel, "切换被拒绝");
    assert.equal(rejected.isError, true);
    assert.match(rejected.toastText, /密钥不对|权限/);

    const failed = resolveModelSwitchOutcome(
      { modelId: "gpt-6.2-astra" },
      { ok: false, status: "failed", reason: "Error: ETIMEDOUT\n    at Socket.connect (net.js:42:1)" },
    );
    assert.equal(failed.status, "failed");
    assert.equal(failed.badgeLabel, "切换失败");
    assert.equal(failed.isError, true);
    assert.equal(failed.toastText.includes("Socket.connect"), false, "raw stack traces must not leak");

    // Legacy `application` compatibility
    const legacyObserved = resolveModelSwitchOutcome(
      { modelId: "gpt-6.2-astra", thinkingLevel: "high" },
      { ok: true, application: "observed", currentModel: "gpt-6.2-astra", currentThinking: "high" },
    );
    assert.equal(legacyObserved.status, "confirmed");
    const legacySubmitted = resolveModelSwitchOutcome(
      { modelId: "gpt-6.2-astra" },
      { ok: true, application: "submitted" },
    );
    assert.equal(legacySubmitted.status, "dispatched_unconfirmed");
    const legacyConfigured = resolveModelSwitchOutcome(
      { modelId: "gpt-6.2-astra" },
      { ok: true, application: "configured", currentModel: "gpt-6.2-astra" },
    );
    assert.equal(legacyConfigured.status, "confirmed");

    // Queue response adapter normalizes top-level fields and throws on rejected/failed
    const adapted = adaptSetModelResponseForQueue({
      ok: true,
      status: "confirmed",
      appliedModel: "gpt-6.2-astra",
      appliedEffort: "xhigh",
    });
    assert.equal(adapted.application, "observed");
    assert.equal(adapted.currentModel, "gpt-6.2-astra");
    assert.equal(adapted.currentThinking, "xhigh");
    assert.throws(
      () => adaptSetModelResponseForQueue({ ok: false, status: "rejected", reason: "HTTP 429 rate_limit" }),
      (err: unknown) => err instanceof Error && /切换被拒绝/.test(err.message) && (err as { code?: string }).code === "bad_request",
    );
    assert.equal(formatModelSwitchReason("HTTP 429 rate_limit"), "被限流了，或额度用完了");
  });

  test("runQueuedHarnessSwitch with adaptSetModelResponseForQueue NEVER flips rejected/failed into confirmed on same-model readback", async () => {
    for (const status of ["rejected", "failed"] as const) {
      let reads = 0;
      const statuses: ModelSwitchVerificationStatus[] = [];
      const failure = await runQueuedHarnessSwitch(
        { agentKey: "dev1/hc:omp-1", modelId: "chat", harness: "omp" },
        async () => adaptSetModelResponseForQueue({ ok: true, status, reason: "denied" }) as never,
        async () => { assert.fail("must not send legacy slash fallback"); },
        async () => {
          reads += 1;
          return { currentModel: "chat" };
        },
        (s) => { statuses.push(s); },
      );
      assert.ok(failure, `${status} receipt must block dependent prompts`);
      assert.equal(reads, 0, `${status} receipt must perform 0 readback calls`);
      assert.equal(statuses.includes("confirmed"), false, `${status} receipt must never emit confirmed`);
    }
  });

  test("persists per-model remembered effort (valuesByModel) and matches equivalent model IDs", () => {
    resetRememberedModelEffortsForTest();
    rememberModelEffort("openai/gpt-6.2-astra", "xhigh");
    rememberModelEffort("anthropic/claude-opus-4-6", "medium");

    const map = getRememberedEffortValuesByModel();
    assert.equal(map["openai/gpt-6.2-astra"], "xhigh");
    assert.equal(map["anthropic/claude-opus-4-6"], "medium");
    assert.equal(getRememberedModelEffort("gpt-6.2-astra", ["low", "medium", "high", "xhigh"]), "xhigh");
    assert.equal(getRememberedModelEffort("claude-opus-4-6", ["low", "high"]), "high");

    assert.equal(areEquivalentModelIds("openai/gpt-6.2-astra", "gpt-6.2-astra"), true);
    assert.equal(areEquivalentModelIds("gpt-6.2-astra-xhigh", "openai/gpt-6.2-astra"), true);
    assert.equal(areEquivalentModelIds("openai/gpt-6.2-astra", "azure/gpt-6.2-astra"), false);
    resetRememberedModelEffortsForTest();
  });
});

describe("v0.3.47b1 chatFold: deterministic partial->finalized dedup, onInitialPage sessionKey, and unfoldable cards", () => {
  test("deduplicates partial -> finalized assistant_message and reasoning across different IDs even > 60s apart", () => {
    const events: ConvEvent[] = [
      { id: "u1", session: "s1", ts: 1_000, kind: "user_message", text: "Explain" },
      { id: "r-part", session: "s1", ts: 2_000, kind: "reasoning", text: "Step 1: inspect", partial: true },
      { id: "r-final", session: "s1", ts: 75_000, kind: "reasoning", text: "Step 1: inspect and verify.", partial: false },
      { id: "a-part", session: "s1", ts: 80_000, kind: "assistant_message", text: "Hello wor", partial: true },
      { id: "a-final", session: "s1", ts: 150_000, kind: "assistant_message", text: "Hello world!", partial: false, model: "gpt-6.2-astra" },
    ];
    const rows = foldConvEvents(events, "standard");
    assert.deepEqual(rows.map((r) => r.kind), ["user", "thinking", "assistant"]);
    const thinkRow = rows[1]!;
    const asstRow = rows[2]!;
    assert.equal(thinkRow.kind === "thinking" ? thinkRow.text : "", "Step 1: inspect and verify.");
    assert.equal(thinkRow.kind === "thinking" ? Boolean(thinkRow.streaming) : true, false);
    assert.equal(asstRow.kind === "assistant" ? asstRow.text : "", "Hello world!");
    assert.equal(asstRow.kind === "assistant" ? asstRow.partial : true, false);
    assert.equal(asstRow.kind === "assistant" ? asstRow.model : "", "gpt-6.2-astra");
  });

  test("onInitialPage preserves same-session live SSE frames on empty first page when sessionKey & clearBoundaryTs are passed", () => {
    const batches: Array<{ events: ConvEvent[]; replace?: boolean }> = [];
    const merger = createBufferedEventMerger((evs, opts) => {
      batches.push({ events: evs, replace: opts?.replace });
    }, 5_000);

    const staleBeforeClear: ConvEvent = { id: "old-1", session: "s-new", ts: 900, kind: "assistant_message", text: "old" };
    const otherSession: ConvEvent = { id: "other-1", session: "s-other", ts: 1_500, kind: "assistant_message", text: "other" };
    const liveFresh: ConvEvent = { id: "live-1", session: "s-new", ts: 2_000, kind: "assistant_message", text: "fresh live" };

    merger.onStreamEvent(staleBeforeClear);
    merger.onStreamEvent(otherSession);
    merger.onStreamEvent(liveFresh);
    merger.onInitialPage([], { replace: true, sessionKey: "s-new", clearBoundaryTs: 1_000 });
    merger.dispose();

    assert.equal(batches.length, 1);
    assert.equal(batches[0]!.replace, true);
    assert.deepEqual(batches[0]!.events.map((e) => e.id), ["live-1"]);
  });

  test("uses stable group:<firstId> keys and NEVER folds ask_question or approval tool calls", () => {
    const events: ConvEvent[] = [
      { id: "c1", session: "s1", ts: 1, kind: "tool_call", call_id: "k1", name: "read_file", input: { path: "a.ts" } },
      { id: "r1", session: "s1", ts: 2, kind: "tool_result", call_id: "k1", name: "read_file", output: "ok" },
      { id: "c2", session: "s1", ts: 3, kind: "tool_call", call_id: "k2", name: "grep", input: { q: "foo" } },
      { id: "r2", session: "s1", ts: 4, kind: "tool_result", call_id: "k2", name: "grep", output: "ok" },
      { id: "q1", session: "s1", ts: 5, kind: "tool_call", call_id: "kq", name: "ask_question", input: { question: "Proceed?" } },
      { id: "c3", session: "s1", ts: 6, kind: "tool_call", call_id: "k3", name: "request_approval", input: { action: "deploy" } },
    ];
    const rows = foldConvEvents(events, "standard");
    assert.equal(rows[0]?.kind, "activity_group");
    assert.equal(rows[0]?.id, "group:c1");
    assert.equal(rows[1]?.kind, "tool");
    assert.equal(rows[1]?.kind === "tool" ? rows[1].step.name : "", "ask_question");
    assert.equal(rows[2]?.kind, "tool");
    assert.equal(rows[2]?.kind === "tool" ? rows[2].step.name : "", "request_approval");
  });
});

describe("v0.3.47b1 ChatTimeline, CompactTraceViewport, ChatRuntimePinBar, and ChatTurnRail", () => {
  test("P0-2: aborted/errored turns settle spinners, streaming thinking, elapsed timers, and assistant cursors", () => {
    const rows: ChatRow[] = [
      {
        kind: "thinking",
        id: "th-1",
        text: "still thinking when error hit",
        ts: 1000,
        streaming: true,
      },
      {
        kind: "tool",
        id: "tl-1",
        ts: 1100,
        step: {
          id: "tl-1",
          callId: "c1",
          name: "run_command",
          category: "run",
          input: { CommandLine: "pnpm test" },
          summary: "pnpm test",
          ts: 1100,
          running: true,
          isError: false,
        },
      },
      {
        kind: "assistant",
        id: "as-1",
        text: "Partial answer",
        ts: 1200,
        partial: true,
        streaming: true,
      },
    ];

    const settledHtml = renderToStaticMarkup(
      createElement(ChatTimelineRows, {
        rows,
        subs: [],
        isWorking: false,
        agentErrored: true,
      }),
    );
    assert.doesNotMatch(settledHtml, /act-spin/, "aborted/errored turn must not render running spinner");
    assert.doesNotMatch(settledHtml, /chat-stream-caret/, "aborted/errored turn must not render trailing caret");
    assert.doesNotMatch(settledHtml, /chat-stream-dot/, "aborted/errored turn must not render streaming thinking dot");
    assert.doesNotMatch(settledHtml, /data-thinking-streaming="true"/, "aborted/errored turn must settle thinking");
  });

  test("ChatRuntimePinBar unmounts drawer when visible=false, AgentDetailPanel gates visibility on activeMode === 'chat', and short-split portal geometry clamps cleanly below .slash-pop", () => {
    const todoList = {
      items: [{ id: "1", content: "Ship fix", status: "in_progress" as const }],
      summary: { total: 1, completed: 0, inProgress: 1, pending: 0, cancelled: 0 },
      updatedAt: 1000,
    };
    const shownHtml = renderToStaticMarkup(
      createElement(ChatRuntimePinBar, {
        agent: makeAgent(),
        fallbackTodoList: todoList,
        defaultExpanded: true,
        visible: true,
      }),
    );
    assert.match(shownHtml, /data-testid="chat-runtime-pin-bar"/);
    assert.match(shownHtml, /data-testid="chat-runtime-pin-drawer"/);
    assert.match(shownHtml, /Ship fix/);
    assert.match(shownHtml, /0\/1/);

    const hiddenHtml = renderToStaticMarkup(
      createElement(ChatRuntimePinBar, {
        agent: makeAgent(),
        fallbackTodoList: todoList,
        defaultExpanded: true,
        visible: false,
      }),
    );
    assert.doesNotMatch(hiddenHtml, /data-testid="chat-runtime-pin-drawer"/, "hidden pin bar must not mount drawer/portal");

    // Verify real compiled AgentDetailPanel wires visible={visible && activeMode === "chat"} into ChatRuntimePinBar
    const prevSessionStorage = (globalThis as Record<string, unknown>).sessionStorage;
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevDocument = (globalThis as Record<string, unknown>).document;
    const store = new Map<string, string>();
    try {
      (globalThis as Record<string, unknown>).sessionStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
        removeItem: (k: string) => { store.delete(k); },
      };
      const agentWithTodo = makeAgent({
        key: "host-1/hc:pin-check",
        runtime: { todoList, processes: [], ports: [], updatedAt: 1000 },
      } as Partial<Agent>);
      writePinBarExpanded(agentWithTodo.key, true);

      const chatVisibleHtml = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AgentDetailPanel, { agent: agentWithTodo, mode: "chat", visible: true })),
      );
      assert.match(chatVisibleHtml, /data-testid="chat-runtime-pin-bar"/);
      assert.match(chatVisibleHtml, /data-testid="chat-runtime-pin-drawer"/, "visible chat mode must mount expanded pin drawer");

      const termVisibleHtml = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AgentDetailPanel, { agent: agentWithTodo, mode: "term", visible: true })),
      );
      assert.doesNotMatch(termVisibleHtml, /data-testid="chat-runtime-pin-drawer"/, "term mode must pass visible=false to ChatRuntimePinBar");

      const chatHiddenHtml = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AgentDetailPanel, { agent: agentWithTodo, mode: "chat", visible: false })),
      );
      assert.doesNotMatch(chatHiddenHtml, /data-testid="chat-runtime-pin-drawer"/, "hidden chat tab must unmount pin drawer");

      // Verify short-split portal geometry helper & background-fetch guard
      (globalThis as Record<string, unknown>).window = { innerWidth: 900, innerHeight: 600 };
      (globalThis as Record<string, unknown>).document = { body: {} };
      const makeWrapEl = (paneTop: number, paneHeight: number, wrapTop: number, wrapLeft: number, wrapWidth: number) =>
        ({
          getBoundingClientRect: () => ({ left: wrapLeft, top: wrapTop, width: wrapWidth, height: 28 }),
          closest: (sel: string) =>
            sel === ".v3-pane-body"
              ? { getBoundingClientRect: () => ({ top: paneTop, height: paneHeight }) }
              : null,
        }) as unknown as HTMLElement;

      const shortSplitPortal = computePinDrawerPortalPlacement(makeWrapEl(40, 220, 210, 760, 320));
      assert.ok(shortSplitPortal, "short split pane (availPane < 260) must activate viewport-clamped portal placement");
      assert.ok(shortSplitPortal.left >= 12 && shortSplitPortal.left + shortSplitPortal.width <= 900 - 12);
      assert.ok(shortSplitPortal.maxHeight >= 80 && shortSplitPortal.maxHeight <= 480);

      const tallSplitPortal = computePinDrawerPortalPlacement(makeWrapEl(40, 560, 500, 40, 420));
      assert.equal(tallSplitPortal, null, "tall pane (availPane >= 260) must keep in-place CSS positioning");

      const tallMaxHeight = computePinDrawerMaxHeightPx(makeWrapEl(40, 560, 500, 40, 420));
      assert.ok(tallMaxHeight !== null && tallMaxHeight >= 120 && tallMaxHeight <= 480);

      assert.equal(
        shouldFetchPinBarRuntime({
          visible: false,
          hostOnline: true,
          hasSnapshotRuntime: false,
          hasSnapshotTodoList: false,
          runtimeRevision: 2,
          sessionKey: "s1",
          isShell: false,
          bootstrappedTodoScope: null,
          currentScope: "a\u0000s1",
        }),
        null,
        "hidden pin bar must never issue agent.runtime RPC",
      );
      assert.equal(
        shouldFetchPinBarRuntime({
          visible: true,
          hostOnline: true,
          hasSnapshotRuntime: false,
          hasSnapshotTodoList: false,
          runtimeRevision: 2,
          sessionKey: "s1",
          isShell: false,
          bootstrappedTodoScope: null,
          currentScope: "a\u0000s1",
        }),
        "revision",
      );
    } finally {
      if (prevSessionStorage === undefined) delete (globalThis as Record<string, unknown>).sessionStorage;
      else (globalThis as Record<string, unknown>).sessionStorage = prevSessionStorage;
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
    }

    // Verify CSS layering: .rt-pin-drawer stays strictly below .composer-card:has(.slash-pop) (z-index: 40)
    const dockCss = readAsset("src/styles/runtime-dock.css");
    const appCss = readAsset("src/styles/app.css");
    const pinZ = /\.rt-pin-drawer\s*\{[^}]*z-index:\s*(\d+)/s.exec(dockCss);
    const slashZ = /\.composer-card:has\(\.slash-pop\)\s*\{[^}]*z-index:\s*(\d+)/s.exec(appCss);
    assert.ok(pinZ && slashZ && Number(pinZ[1]) < Number(slashZ[1]), "pin drawer z-index must stay strictly below .slash-pop");
  });

  test("CompactTraceViewport avoids false <1 秒 on single ts === endTs rows, counts full edit/write/patch diffs, and ChatTurnRail renders clickable turn scrubber from >=2 turns", () => {
    const singleRow: Extract<ChatRow, { kind: "activity_group" }> = {
      kind: "activity_group",
      id: "group:th-single",
      ts: 5000,
      endTs: 5000,
      pos: "12",
      tools: [],
      thoughts: ["Deep thought without separate end timestamp"],
      notes: [],
      entries: [{ kind: "thinking", id: "th-single", text: "Deep thought without separate end timestamp", ts: 5000 }],
      latestThought: "Deep thought without separate end timestamp",
      running: false,
      failedCount: 0,
      headline: "思考过程",
      detailLine: "",
      series: [],
    };
    const html = renderToStaticMarkup(
      createElement(CompactTraceViewport, { mode: "deepseek", row: singleRow, groupActive: false }),
    );
    assert.equal(html.includes("用时 &lt;1 秒") || html.includes("用时 <1 秒"), false, "single ts===endTs ChatUI row must not fabricate <1 秒");

    const bigOld = Array.from({ length: 18 }, (_, i) => `old_${i}`).join("\n");
    const bigNew = Array.from({ length: 24 }, (_, i) => `new_${i}`).join("\n");
    const tools: ToolStep[] = [
      {
        id: "e1",
        callId: "c1",
        name: "edit_file",
        category: "edit",
        input: { path: "src/app.ts", old_string: bigOld, new_string: bigNew },
        summary: "src/app.ts",
        ts: 1,
        running: false,
        isError: false,
      },
      {
        id: "w1",
        callId: "c2",
        name: "write_file",
        category: "edit",
        input: { Path: "src/new.ts", Content: Array.from({ length: 30 }, (_, i) => `line_${i}`).join("\n") },
        summary: "src/new.ts",
        ts: 2,
        running: false,
        isError: false,
      },
      {
        id: "p1",
        callId: "c3",
        name: "apply_patch",
        category: "edit",
        input: {
          patch: [
            "*** Begin Patch",
            "*** Update File: src/patched.ts",
            "@@",
            "-old1",
            "-old2",
            "+new1",
            "+new2",
            "+new3",
            "*** End Patch",
          ].join("\n"),
        },
        summary: "src/patched.ts",
        ts: 3,
        running: false,
        isError: false,
      },
    ];
    const pills = extractT3FileDiffPills(tools);
    const byName = new Map(pills.map((p) => [p.fileName, p]));
    assert.equal(byName.get("app.ts")?.removed, 18);
    assert.equal(byName.get("app.ts")?.added, 24);
    assert.equal(byName.get("new.ts")?.added, 30);
    assert.equal(byName.get("patched.ts")?.removed, 2);
    assert.equal(byName.get("patched.ts")?.added, 3);

    // Real compiled ChatTurnRail & extractChatTurnRailItems verification
    const multiRows: ChatRow[] = [
      { kind: "user", id: "u-1", text: "## Inspect `foo.ts`", ts: 1_000 },
      { kind: "assistant", id: "a-1", text: "Checked `foo.ts` cleanly.", ts: 1_200, partial: false },
      {
        kind: "peer",
        id: "p-1",
        ts: 1_400,
        peer: { alias: "审查员", raw: "peer-rev", direction: "from" },
        messages: [{ id: "pm-1", text: "请确认边界条件", ts: 1_400 }],
      },
      { kind: "user", id: "u-2", text: "Run full checks", ts: 2_000 },
    ];
    const railItems = extractChatTurnRailItems(multiRows);
    assert.equal(railItems.length, 3);
    assert.equal(railItems[0]?.label, "第 1 轮");
    assert.equal(railItems[0]?.preview, "Inspect foo.ts");
    assert.equal(railItems[0]?.responsePreview, "Checked foo.ts cleanly.");
    assert.equal(railItems[1]?.label, "协作 · 审查员");

    const singleTurnRailHtml = renderToStaticMarkup(
      createElement(ChatTurnRail, { rows: multiRows.slice(0, 2), scrollRef: { current: null } }),
    );
    assert.equal(singleTurnRailHtml, "", "ChatTurnRail must stay hidden for < 2 turns");

    const multiTurnRailHtml = renderToStaticMarkup(
      createElement(ChatTurnRail, { rows: multiRows, scrollRef: { current: null } }),
    );
    assert.match(multiTurnRailHtml, /data-testid="chat-turn-rail"/);
    assert.match(multiTurnRailHtml, /aria-label="对话轮次导航"/);
    assert.match(multiTurnRailHtml, /chat-turn-tick kind-user/);
    assert.match(multiTurnRailHtml, /chat-turn-tick kind-peer/);
    assert.match(multiTurnRailHtml, /aria-label="跳转到第 1 轮：Inspect foo\.ts"/);

    // Verify AgentDetailPanel mounts ChatTurnRail and sets has-turn-rail when cached session has >=2 user turns
    const railAgent = makeAgent({ key: "host-1/hc:rail-check", sessionKey: "sess-rail" });
    setCachedSessionEvents(
      railAgent.key,
      railAgent.sessionKey!,
      [
        { id: "ev-u1", session: "sess-rail", ts: 1_000, kind: "user_message", text: "First prompt" },
        { id: "ev-a1", session: "sess-rail", ts: 1_100, kind: "assistant_message", text: "First answer", partial: false },
        { id: "ev-u2", session: "sess-rail", ts: 2_000, kind: "user_message", text: "Second prompt" },
      ],
      null,
    );
    try {
      const detailHtml = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AgentDetailPanel, { agent: railAgent, mode: "chat", visible: true })),
      );
      assert.match(detailHtml, /chat-scroll-wrap has-turn-rail/);
      assert.match(detailHtml, /data-testid="chat-turn-rail"/);
    } finally {
      invalidateCachedSession(railAgent.key, railAgent.sessionKey!);
    }
  });
});

describe("v0.3.47b1 chatLayoutTelemetry, ModelSwitchDropdown, modelCatalogClient, chatQueue, CSS, and TerminalSurface", () => {
  test("chatLayoutTelemetry absorbs HiDPI subpixel jitter and programmatic scroll while keeping >=1px upward unpin", () => {
    assert.equal(CHAT_SUBPIXEL_SCROLL_EPSILON_PX, 0.5);

    // 0.5px DPR rounding noise does NOT falsely unstick
    const jitter = reconcilePinnedChatScroll({
      prevStickToBottom: true,
      prevScrollTop: 1000,
      scrollTop: 999.5,
      scrollHeight: 1600,
      clientHeight: 600,
      hasPrependAnchor: false,
      hasSelectionInside: false,
      source: "scroll",
    });
    assert.equal(jitter.nextStickToBottom, true);

    // Programmatic layout write never falsely triggers user upward scroll
    const prog = reconcilePinnedChatScroll({
      prevStickToBottom: true,
      prevScrollTop: 1000,
      scrollTop: 990,
      scrollHeight: 1600,
      clientHeight: 600,
      hasPrependAnchor: false,
      hasSelectionInside: false,
      programmaticScroll: true,
      source: "scroll",
    });
    assert.equal(prog.nextStickToBottom, true);

    // Real 1px integer upward scroll still unpins immediately
    const realUp = reconcilePinnedChatScroll({
      prevStickToBottom: true,
      prevScrollTop: 1000,
      scrollTop: 999,
      scrollHeight: 1600,
      clientHeight: 600,
      hasPrependAnchor: false,
      hasSelectionInside: false,
      source: "scroll",
    });
    assert.equal(realUp.nextStickToBottom, false);
  });

  test("modelCatalogClient TTL expires stale override and onRpcError reports real catalog errors", async () => {
    const agent = makeAgent({ model: "gpt-6.2-astra" });
    const now = 2_000_000;
    const active = computeAutoAgentModelMeta(agent, {
      override: { currentModel: "gpt-6.3-pro", expiresAt: now + MODEL_OVERRIDE_TTL_MS },
      now,
    });
    assert.equal(active.currentModel, "gpt-6.3-pro");

    const expired = computeAutoAgentModelMeta(agent, {
      override: { currentModel: "gpt-6.3-pro", expiresAt: now },
      now: now + 1,
    });
    assert.equal(expired.currentModel, "gpt-6.2-astra");

    const seenErrors: unknown[] = [];
    await fetchAgentModelsWithFallback(agent, [], {
      force: true,
      onRpcError: (err) => seenErrors.push(err),
      deps: {
        rpcCall: async () => { throw new Error("HTTP 503 Service Unavailable"); },
        isTauri: () => false,
      },
    });
    assert.equal(seenErrors.length, 1);
  });

  test("ModelSwitchDropdown, AgentDetailPanel, chatQueue, and chat-tools.css enforce all wiring, dedup, switch-target guard, and token guardrails", async () => {
    const prevDocument = (globalThis as Record<string, unknown>).document;
    const codexAgent = makeAgent({ key: "host-1/hc:dropdown-codex", sessionKey: "sess-dd", harness: "codex", model: "openai/gpt-6.2-astra", thinkingLevel: "high" });
    const ompAgent = makeAgent({ key: "host-1/hc:dropdown-omp", sessionKey: "sess-omp", harness: "omp", model: "openai/gpt-6.2-astra" });
    try {
      (globalThis as Record<string, unknown>).document = { body: {} };
      seedModelCatalogCacheForTest(codexAgent, {
        ok: true,
        harness: "codex",
        canSwitch: true,
        currentModel: "openai/gpt-6.2-astra",
        currentThinking: "high",
        thinkingLevels: ["low", "medium", "high", "xhigh"],
        models: [
          {
            id: "openai/gpt-6.2-astra",
            label: "GPT 6.2 Astra",
            provider: "openai",
            contextWindow: 1_000_000,
            reasoning: true,
            effortModelMap: { low: "openai/gpt-6.2-astra:low", high: "openai/gpt-6.2-astra:high", xhigh: "openai/gpt-6.2-astra:xhigh" },
          },
          { id: "openai/gpt-6.2-astra:xhigh", label: "GPT 6.2 Astra XHigh", provider: "openai", reasoning: true },
          { id: "anthropic/claude-opus-4-6", label: "Claude Opus 4.6", provider: "anthropic", contextWindow: 200_000, reasoning: true },
        ],
      });
      seedModelCatalogCacheForTest(ompAgent, {
        ok: true,
        harness: "omp",
        canSwitch: true,
        currentModel: "openai/gpt-6.2-astra",
        modelRoles: { default: "openai/gpt-6.2-astra", smol: "anthropic/claude-haiku" },
        models: [{ id: "openai/gpt-6.2-astra", label: "GPT 6.2 Astra", provider: "openai" }],
      });

      // Closed dropdown renders nothing
      const closedHtml = renderToStaticMarkup(
        createElement(ModelSwitchDropdown, {
          open: false,
          onOpenChange: () => {},
          agent: codexAgent,
          anchorRef: { current: null },
          onSelectModel: () => {},
        }),
      );
      assert.equal(closedHtml, "");

      // Model mode: matches equivalent unprefixed model ID via areEquivalentModelIds, deduplicates -xhigh variant, renders compact effort bar
      const modelHtml = renderToStaticMarkup(
        createElement(ModelSwitchDropdown, {
          open: true,
          mode: "model",
          onOpenChange: () => {},
          agent: codexAgent,
          anchorRef: { current: null },
          currentModelHint: "gpt-6.2-astra",
          currentThinkingHint: "high",
          onSelectModel: () => {},
          onSelectThinking: () => {},
        }),
      );
      assert.match(modelHtml, /class="model-pop" role="dialog" aria-label="切换模型"/);
      assert.match(modelHtml, /class="model-pop-item on current"[^>]*>[\s\S]*?openai\/gpt-6\.2-astra/);
      assert.equal(modelHtml.includes("openai/gpt-6.2-astra:xhigh"), false, "effort-suffixed duplicate must be deduplicated when slider handles effort");
      assert.match(modelHtml, /data-testid="model-pop-effort-bar"/);
      assert.match(modelHtml, /1M/);

      // Thinking mode: renders is-effort-slider dialog with EffortSliderControl
      const thinkingHtml = renderToStaticMarkup(
        createElement(ModelSwitchDropdown, {
          open: true,
          mode: "thinking",
          onOpenChange: () => {},
          agent: codexAgent,
          anchorRef: { current: null },
          currentModelHint: "openai/gpt-6.2-astra",
          currentThinkingHint: "high",
          onSelectModel: () => {},
          onSelectThinking: () => {},
        }),
      );
      assert.match(thinkingHtml, /class="model-pop is-effort-slider" role="dialog" aria-label="切换思考等级"/);
      assert.match(thinkingHtml, /data-testid="effort-slider-track"/);
      assert.match(thinkingHtml, /data-testid="effort-slider-model-switch"/);

      // OMP roles mode renders session/roles tablist + all OMP role slots
      const ompRolesHtml = renderToStaticMarkup(
        createElement(ModelSwitchDropdown, {
          open: true,
          mode: "model",
          initialOmpTab: "roles",
          onOpenChange: () => {},
          agent: ompAgent,
          anchorRef: { current: null },
          onSelectModel: () => {},
        }),
      );
      assert.match(ompRolesHtml, /会话模型 \(\/switch\)/);
      assert.match(ompRolesHtml, /角色模型 \(\/model\)/);
      assert.match(ompRolesHtml, /default \(主模型\)/);
      assert.match(ompRolesHtml, /smol \(轻量快速\)/);
      assert.match(ompRolesHtml, /anthropic\/claude-haiku/);

      // EffortSliderControl renders cosmic track for persistent and orb toggle for stepped levels
      const cosmicHtml = renderToStaticMarkup(
        createElement(EffortSliderControl, { levels: ["low", "medium", "high", "persistent"], currentLevel: "persistent", onSelect: () => {} }),
      );
      assert.match(cosmicHtml, /effort-slider-track is-cosmic/);
      const steppedHtml = renderToStaticMarkup(
        createElement(EffortSliderControl, { levels: ["low", "medium", "high", "persistent"], currentLevel: "medium", onSelect: () => {} }),
      );
      assert.match(steppedHtml, /data-testid="effort-persistent-orb"/);

      // AgentDetailPanel enforces !pendingSwitch.target || matchesSwitchTarget(pendingSwitch.target, agent) on real rendered retry button
      resetChatQueueForTest();
      chatQueueStore.set((prev) => ({
        ...prev,
        pendingSwitchByAgent: {
          ...prev.pendingSwitchByAgent,
          [codexAgent.key]: {
            agentKey: codexAgent.key,
            deviceId: codexAgent.deviceId,
            harness: "codex",
            modelId: "gpt-6.3-pro",
            label: "gpt-6.3-pro",
            createdAt: 1_000,
            failure: "找不到这个模型",
            target: { sessionKey: "sess-dd" },
          },
        },
      }));
      const matchedSwitchHtml = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AgentDetailPanel, { agent: codexAgent, mode: "chat", visible: true })),
      );
      assert.match(matchedSwitchHtml, /composer-switch-banner/);
      assert.match(matchedSwitchHtml, /未切换/);
      assert.match(matchedSwitchHtml, /aria-label="重试切换为gpt-6\.3-pro"/);

      const mismatchedAgent = makeAgent({ ...codexAgent, sessionKey: "sess-other" });
      const mismatchedSwitchHtml = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AgentDetailPanel, { agent: mismatchedAgent, mode: "chat", visible: true })),
      );
      assert.doesNotMatch(mismatchedSwitchHtml, /aria-label="重试切换为gpt-6\.3-pro"/, "mismatched session target must hide retry switch button");

      // Reconcile + interleave with hostClockOffsetMs & claimedRowIds deduplicates optimistic send across clock skew
      const skewedRow: ChatRow = { kind: "user", id: "u-skew", text: "Deploy check", ts: 100_000 };
      const outgoing = [{ id: "out-1", text: "Deploy check", attachedCount: 0, ts: 190_000, state: "sent" as const }];
      const reconciled = reconcileOutgoingGated(outgoing, [skewedRow], "idle", 192_000, false, -90_000);
      assert.equal(reconciled.matchedIds.includes("out-1"), true);
      assert.equal(reconciled.claimedRowIds.includes("u-skew"), true);
      const interleaved = interleaveOptimisticSends([skewedRow], reconciled.unmatched, reconciled.claimedRowIds, -90_000);
      assert.equal(interleaved.length, 1);

      // readCoalescer.clearMethod clears cached cooldown so immediate retry executes cleanly
      let calls = 0;
      const timeoutErr = Object.assign(new Error("timeout"), { code: "timeout" });
      await assert.rejects(() => readCoalescer.run("host-1", "agent.models", { agent: codexAgent.key }, async () => { calls += 1; throw timeoutErr; }));
      readCoalescer.clearMethod("host-1", "agent.models");
      const fresh = await readCoalescer.run("host-1", "agent.models", { agent: codexAgent.key }, async () => { calls += 1; return { ok: true }; });
      assert.equal(calls, 2);
      assert.deepEqual(fresh, { ok: true });
    } finally {
      invalidateModelCatalogCache(codexAgent.key);
      invalidateModelCatalogCache(ompAgent.key);
      resetChatQueueForTest();
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
    }

    const queueSrc = readAsset("src/lib/chatQueue.ts");
    assert.match(queueSrc, /rpcCall\(sw\.deviceId,\s*"agent\.setModel",\s*params,\s*30_000\)/);
    assert.match(queueSrc, /readCoalescer\.clearMethod\(sw\.deviceId,\s*"agent\.models"\)/);

    const css = readAsset("src/styles/chat-tools.css");
    assert.match(css, /\.peer-body \.md-root\s*\{[^}]*white-space:\s*normal/s);
    const effortSlice = css.slice(css.indexOf(".model-pop.is-effort-slider"), css.indexOf(".t3-work-block,"));
    assert.match(effortSlice, /overflow-y:\s*auto/);
    for (const rawHex of ["#0070f3", "#38bdf8", "#0a84ff", "#2563eb", "#6d28d9", "#5b21b6", "#ffffff"]) {
      assert.equal(effortSlice.toLowerCase().includes(rawHex), false, `.effort-slider must not hardcode ${rawHex}`);
    }
  });

  test("TerminalSurface guards xterm _renderer.value.dimensions null access and suppresses benign Canceled rejections", () => {
    const brokenTerm = { _core: { _renderService: { _renderer: { value: undefined } } } };
    const readyTerm = { _core: { _renderService: { _renderer: { value: { dimensions: { css: {} } } } } } };

    assert.equal(hasXtermRendererDims(brokenTerm), false);
    assert.equal(hasXtermRendererDims(readyTerm), true);

    let fitCalled = 0;
    let proposeCalled = 0;
    let resizeCalled = 0;
    const mockFit = {
      fit: () => { fitCalled += 1; },
      proposeDimensions: () => { proposeCalled += 1; return { cols: 80, rows: 24 }; },
    };
    const mockTerm = { ...brokenTerm, resize: () => { resizeCalled += 1; } };

    assert.equal(safeFitTerminal(mockFit, mockTerm), false);
    assert.equal(safeProposeDimensions(mockFit, mockTerm), undefined);
    assert.equal(safeResizeTerminal(mockTerm, 80, 24), false);
    assert.equal(fitCalled + proposeCalled + resizeCalled, 0);

    const readyMockTerm = { ...readyTerm, resize: () => { resizeCalled += 1; } };
    assert.equal(safeFitTerminal(mockFit, readyMockTerm), true);
    assert.deepEqual(safeProposeDimensions(mockFit, readyMockTerm), { cols: 80, rows: 24 });
    assert.equal(safeResizeTerminal(readyMockTerm, 80, 24), true);
    assert.equal(fitCalled, 1);
    assert.equal(proposeCalled, 1);
    assert.equal(resizeCalled, 1);

    assert.equal(isBenignCanceledRejection("Canceled"), true);
    assert.equal(isBenignCanceledRejection(Object.assign(new Error("Canceled"), { name: "Canceled" })), true);
    assert.equal(isBenignCanceledRejection(new Error("Real network error")), false);
  });
});
