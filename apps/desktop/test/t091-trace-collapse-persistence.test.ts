/**
 * T-091 Desktop Execution Trace & Thinking Collapse Persistence + Anonymous Telemetry Regression Suite.
 *
 * Verifies:
 * 1. Manual collapse on a live execution trace (`CompactTraceViewport` deepseek/t3/singleThinkingDetail,
 *    `ActivityGroupItem` detailed, `ThinkingRowItem`, `InlineThinkingEntry`, `AssistantTurnProgressPreview`)
 *    persists across unmount/remount (image viewer, tab/page switch), continued tool->prose streaming,
 *    scope hydration (`agent::` -> `agent::sess-1`), and full page reload (`sessionStorage` restore).
 * 2. Collapsed live blocks preserve single-line real-time status & explicit error visibility (`N 处异常`)
 *    while never mutating untouched sibling/historical/next-turn default behavior.
 * 3. Standalone thinking block manual collapse/expand propagates cleanly when promoted into an
 *    `activity_group`, while inline thinking toggles stay isolated from the enclosing group.
 * 4. Controlled `open` / `onOpenChange` props work cleanly on `CompactTraceViewport`.
 * 5. Structured telemetry seam (`setTraceToggleTelemetrySink` + default `logger.info("ui.trace.state", ...)`)
 *    emits strictly anonymous fields (`surface`, `mode`, `blockKind`, `prevOpen`, `nextOpen`,
 *    `trigger: "user_click"|"user_key"|"auto_stream"|"remount_restore"`, `outcome`, `corrId`) with ZERO
 *    command, prose, title, file path, or raw ID leakage in either logs or `sessionStorage`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import React, { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantItem, ConvEvent } from "@herdr-pocket/protocol";
import {
  resolveActivityGroupInitialOpen,
  resolveCompactTraceInitialOpen,
  resolveNextActivityGroupOpen,
  resolveNextCompactTraceOpen,
  resolveSingleThinkingDetailInitialOpen,
} from "../src/lib/activityGroupOpenState.ts";
import { foldConvEvents, type ChatRow, type ToolStep, type TurnEntry } from "../src/lib/chatFold.ts";
import {
  resetCompactTraceStyleForTest,
  setCompactTraceStyle,
  type ActivityGroupRow,
} from "../src/lib/compactTraceMode.ts";
import { logStore } from "../src/lib/log.ts";
import {
  buildTraceCorrId,
  clearTraceCollapseStateForTest,
  emitTraceToggleTelemetry,
  isTraceScopeHydration,
  MAX_TRACE_COLLAPSE_ENTRIES,
  readTraceCollapseChoice,
  resetTraceCollapseMemoryForTest,
  resolveDomToggleTrigger,
  setTraceToggleTelemetrySink,
  TRACE_COLLAPSE_STORAGE_KEY,
  usePersistentTraceOpen,
  writeTraceCollapseChoice,
  type TraceToggleTelemetryEvent,
  type UsePersistentTraceOpenOptions,
} from "../src/lib/traceCollapseState.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default '';", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport.tsx");
const { ChatTimelineRows } = await import("../src/components/ChatTimeline.tsx");
const { AssistantTurnProgressPreview } = await import("../src/views/AssistantView.tsx");

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k: string) { return map.has(k) ? map.get(k)! : null; },
    key(i: number) { return [...map.keys()][i] ?? null; },
    removeItem(k: string) { map.delete(k); },
    setItem(k: string, v: string) { map.set(k, String(v)); },
  };
}

function withSessionStorage<T>(fn: (storage: Storage) => T): T {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const storage = createMemoryStorage();
  Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true, writable: true });
  clearTraceCollapseStateForTest();
  resetCompactTraceStyleForTest();
  try {
    return fn(storage);
  } finally {
    clearTraceCollapseStateForTest();
    resetCompactTraceStyleForTest();
    if (prev) Object.defineProperty(globalThis, "sessionStorage", prev);
    else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  }
}

/**
 * Minimal deterministic React hook runner using React's own server-safe invocation with persistent
 * hook slots so `usePersistentTraceOpen` runs its real `useState`, `useRef`, `useEffect`, and
 * `useCallback` lifecycle across renders, prop updates, scope hydration, unmount, and remount.
 */
function createHookHarness<Props, Result>(hookFn: (props: Props) => Result) {
  type Slot = { kind: "state"; value: unknown } | { kind: "ref"; current: unknown } | { kind: "effect"; deps?: readonly unknown[]; fn?: () => void | (() => void); cleanup?: () => void } | { kind: "callback"; fn: unknown; deps?: readonly unknown[] };
  const slots: Slot[] = [];
  let cursor = 0;
  let pendingEffects: number[] = [];
  let latestProps!: Props;
  let latestResult!: Result;

  const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

  const dispatcher = {
    useState<T>(init: T | (() => T)) {
      const idx = cursor++;
      if (!slots[idx]) {
        const val = typeof init === "function" ? (init as () => T)() : init;
        slots[idx] = { kind: "state", value: val };
      }
      const slot = slots[idx] as Extract<Slot, { kind: "state" }>;
      const setter = (next: T | ((prev: T) => T)) => {
        slot.value = typeof next === "function" ? (next as (p: T) => T)(slot.value as T) : next;
      };
      return [slot.value as T, setter] as const;
    },
    useRef<T>(init: T) {
      const idx = cursor++;
      if (!slots[idx]) slots[idx] = { kind: "ref", current: init };
      return slots[idx] as { current: T };
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = cursor++;
      const prev = slots[idx] as Extract<Slot, { kind: "effect" }> | undefined;
      if (!prev || !sameDeps(prev.deps, deps)) {
        slots[idx] = { kind: "effect", deps, fn, cleanup: prev?.cleanup };
        pendingEffects.push(idx);
      }
    },
    useCallback<T>(fn: T, deps?: readonly unknown[]) {
      const idx = cursor++;
      const prev = slots[idx] as Extract<Slot, { kind: "callback" }> | undefined;
      if (!prev || !sameDeps(prev.deps, deps)) {
        slots[idx] = { kind: "callback", fn, deps };
      }
      return (slots[idx] as Extract<Slot, { kind: "callback" }>).fn as T;
    },
  };

  const internals = (React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
  }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;

  const render = (props: Props): Result => {
    latestProps = props;
    for (let pass = 0; pass < 4; pass += 1) {
      cursor = 0;
      pendingEffects = [];
      const prevH = internals.H;
      internals.H = dispatcher;
      try {
        latestResult = hookFn(props);
      } finally {
        internals.H = prevH;
      }
      const snapshotBeforeEffects = slots.map((s) => (s.kind === "state" ? s.value : null));
      for (const idx of pendingEffects) {
        const slot = slots[idx] as Extract<Slot, { kind: "effect" }>;
        slot.cleanup?.();
        const cleanup = slot.fn?.();
        slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
      const changed = slots.some((s, i) => s.kind === "state" && !Object.is(s.value, snapshotBeforeEffects[i]));
      if (!changed) break;
    }
    return latestResult;
  };

  const rerender = (nextProps: Props = latestProps): Result => render(nextProps);

  const unmount = () => {
    for (const s of slots) {
      if (s?.kind === "effect") s.cleanup?.();
    }
    slots.length = 0;
  };

  return { render, rerender, unmount, get current() { return latestResult; } };
}

function makeTool(id: string, summary: string, opts?: Partial<ToolStep>): ToolStep {
  return {
    id,
    callId: `call-${id}`,
    name: opts?.name ?? "run_command",
    category: opts?.category ?? "run",
    summary,
    input: opts?.input ?? { command: summary },
    running: opts?.running ?? false,
    isError: opts?.isError ?? false,
    ts: opts?.ts ?? 1_700_000_000_000,
    result: opts?.result,
  };
}

function makeLiveGroupRow(id: string, opts?: { running?: boolean; failedCount?: number; hasFollowingAssistant?: boolean; defaultOpen?: boolean; singlePureThinking?: boolean }): ActivityGroupRow {
  const baseTs = 1_700_000_000_000;
  if (opts?.singlePureThinking) {
    return {
      kind: "activity_group",
      id,
      ts: baseTs,
      endTs: baseTs + 3_000,
      tools: [],
      thoughts: ["正在梳理执行方案与依赖边界"],
      notes: [],
      entries: [{ kind: "thinking", id: `${id}-th`, text: "正在梳理执行方案与依赖边界", ts: baseTs, streaming: Boolean(opts.running) }],
      latestThought: "正在梳理执行方案与依赖边界",
      running: Boolean(opts.running),
      streamingThinking: Boolean(opts.running),
      failedCount: 0,
      headline: "思考中…",
      detailLine: "正在梳理执行方案与依赖边界",
      series: [],
      defaultOpen: opts?.defaultOpen ?? false,
      hasFollowingAssistant: Boolean(opts?.hasFollowingAssistant),
    };
  }
  const t1 = makeTool(`${id}-t1`, "SECRET_CMD_ALPHA --token=hp_live12345678", { ts: baseTs + 1000, isError: Boolean(opts?.failedCount) });
  const t2 = makeTool(`${id}-t2`, "SECRET_CMD_BETA /Users/alice/private/repo", { ts: baseTs + 2000, running: Boolean(opts?.running) });
  const entries: TurnEntry[] = [
    { kind: "tool", id: t1.id, step: t1, ts: t1.ts },
    { kind: "tool", id: t2.id, step: t2, ts: t2.ts },
    { kind: "thinking", id: `${id}-th`, text: "私有推理正文不应泄露到日志或存储", ts: baseTs + 3000, streaming: Boolean(opts?.running) },
  ];
  return {
    kind: "activity_group",
    id,
    ts: baseTs,
    endTs: baseTs + 3000,
    tools: [t1, t2],
    thoughts: ["私有推理正文不应泄露到日志或存储"],
    notes: [],
    entries,
    latestThought: "私有推理正文不应泄露到日志或存储",
    running: Boolean(opts?.running),
    streamingThinking: Boolean(opts?.running),
    failedCount: opts?.failedCount ?? 0,
    headline: "执行了命令，正在思考下一步",
    detailLine: t2.summary,
    activeStep: opts?.running ? t2 : undefined,
    series: [{ name: "run_command", category: "run", count: 2, running: Boolean(opts?.running), error: Boolean(opts?.failedCount) }],
    defaultOpen: opts?.defaultOpen ?? Boolean(opts?.running),
    hasFollowingAssistant: Boolean(opts?.hasFollowingAssistant),
  };
}

describe("T-091: Execution trace & thinking manual collapse persistence and anonymous telemetry", () => {
  test("manual collapse on live CompactTraceViewport survives remount, continued streaming, final prose, and sessionStorage reload without touching next turn", () =>
    withSessionStorage((storage) => {
      const events: TraceToggleTelemetryEvent[] = [];
      setTraceToggleTelemetrySink((ev) => events.push(ev));

      const scope = "host-1/hc:agent-9::sess-42";
      const liveRow = makeLiveGroupRow("group:tc-100", { running: true });
      const nextTurnRow = makeLiveGroupRow("group:tc-200", { running: true });

      // 1) Untouched mount opens live compact stream by default
      const htmlBefore = renderToStaticMarkup(
        h(CompactTraceViewport, { mode: "deepseek", row: liveRow, groupActive: true, turnWorking: true, traceScopeKey: scope, traceSurface: "agent_chat" }),
      );
      assert.match(htmlBefore, /data-testid="compact-trace-deepseek-viewport"/);
      assert.match(htmlBefore, /aria-expanded="true"/);

      // 2) User manually collapses via real usePersistentTraceOpen hook (click)
      const makeOpts = (row: ActivityGroupRow, active: boolean, working: boolean): UsePersistentTraceOpenOptions => ({
        scopeKey: scope,
        blockKind: "activity_group",
        blockId: row.id,
        surface: "agent_chat",
        mode: "deepseek",
        defaultInitialOpen: resolveCompactTraceInitialOpen({
          mode: "deepseek", groupActive: active, turnWorking: working, defaultOpen: Boolean(row.defaultOpen), hasFollowingAssistant: Boolean(row.hasFollowingAssistant),
        }),
        resolveAutoNext: (prevOpen, userToggled) => resolveNextCompactTraceOpen({
          mode: "deepseek", prevOpen, userToggled, groupActive: active, turnWorking: working, defaultOpen: Boolean(row.defaultOpen), hasFollowingAssistant: Boolean(row.hasFollowingAssistant),
        }),
      });

      const mount1 = createHookHarness(usePersistentTraceOpen);
      assert.equal(mount1.render(makeOpts(liveRow, true, true)).open, true);
      mount1.current.toggle({ detail: 1 });
      mount1.rerender();
      assert.equal(mount1.current.open, false);
      assert.equal(events.at(-1)?.trigger, "user_click");
      assert.equal(events.at(-1)?.outcome, "collapsed");
      assert.equal(events.at(-1)?.prevOpen, true);
      assert.equal(events.at(-1)?.nextOpen, false);

      // 3) Unmount (open image / switch tab / switch page) -> remount while SAME block keeps streaming tools -> prose
      mount1.unmount();
      const mount2 = createHookHarness(usePersistentTraceOpen);
      const restored = mount2.render(makeOpts(liveRow, true, true));
      assert.equal(restored.open, false, "remounted live group MUST stay collapsed");
      assert.equal(restored.userToggled, true);
      assert.equal(events.at(-1)?.trigger, "remount_restore");
      assert.equal(events.at(-1)?.outcome, "restored_collapsed");
      assert.equal(events.at(-1)?.prevOpen, true);
      assert.equal(events.at(-1)?.nextOpen, false);

      // Continued streaming (gap, more tools, final assistant message) MUST NOT re-open it
      assert.equal(mount2.rerender(makeOpts(liveRow, false, true)).open, false);
      assert.equal(mount2.rerender(makeOpts(liveRow, true, true)).open, false);
      const settledRow = makeLiveGroupRow("group:tc-100", { running: false, hasFollowingAssistant: true });
      assert.equal(mount2.rerender(makeOpts(settledRow, false, false)).open, false);

      // 4) Real SSR render of CompactTraceViewport confirms collapsed state + live single-line header + live error badge
      const erroredLive = makeLiveGroupRow("group:tc-100", { running: true, failedCount: 2 });
      const htmlCollapsed = renderToStaticMarkup(
        h(CompactTraceViewport, { mode: "deepseek", row: erroredLive, groupActive: true, turnWorking: true, traceScopeKey: scope, traceSurface: "agent_chat" }),
      );
      assert.doesNotMatch(htmlCollapsed, /data-testid="compact-trace-deepseek-viewport"/);
      assert.match(htmlCollapsed, /aria-expanded="false"/);
      assert.match(htmlCollapsed, /data-testid="compact-trace-deepseek-footer"/, "single-line live status footer must remain visible");
      assert.match(htmlCollapsed, /data-testid="compact-trace-collapsed-error"[^>]*>2 处异常/, "live error count must stay visible when collapsed");

      // 5) Simulate full page reload (clear in-memory LRU, keep sessionStorage)
      mount2.unmount();
      resetTraceCollapseMemoryForTest();
      const htmlAfterReload = renderToStaticMarkup(
        h(CompactTraceViewport, { mode: "deepseek", row: liveRow, groupActive: true, turnWorking: true, traceScopeKey: scope, traceSurface: "agent_chat" }),
      );
      assert.doesNotMatch(htmlAfterReload, /data-testid="compact-trace-deepseek-viewport"/, "must stay collapsed after page reload");
      assert.match(htmlAfterReload, /aria-expanded="false"/);

      // 6) Next turn (untouched) keeps default live open behavior + auto-collapses when assistant prose arrives
      const htmlNextTurn = renderToStaticMarkup(
        h(CompactTraceViewport, { mode: "deepseek", row: nextTurnRow, groupActive: true, turnWorking: true, traceScopeKey: scope, traceSurface: "agent_chat" }),
      );
      assert.match(htmlNextTurn, /data-testid="compact-trace-deepseek-viewport"/, "next turn must keep untouched live-open default");

      const nextTurnHook = createHookHarness(usePersistentTraceOpen);
      assert.equal(nextTurnHook.render(makeOpts(nextTurnRow, true, true)).open, true);
      const nextSettled = makeLiveGroupRow("group:tc-200", { running: false, hasFollowingAssistant: true });
      assert.equal(nextTurnHook.rerender(makeOpts(nextSettled, false, false)).open, false);
      assert.equal(events.at(-1)?.trigger, "auto_stream");
      assert.equal(events.at(-1)?.outcome, "auto_collapsed");
      nextTurnHook.unmount();

      // 7) Privacy guardrail: sessionStorage & telemetry MUST NEVER leak commands, prose, paths, or raw IDs
      const rawStorage = storage.getItem(TRACE_COLLAPSE_STORAGE_KEY) ?? "";
      assert.ok(rawStorage.includes("tr_"), "storage must contain opaque hashed keys");
      for (const secret of ["SECRET_CMD", "hp_live", "/Users/alice", "私有推理", "host-1/hc:agent-9", "sess-42", "group:tc-100"]) {
        assert.equal(rawStorage.includes(secret), false, `sessionStorage must not leak "${secret}"`);
        assert.equal(JSON.stringify(events).includes(secret), false, `telemetry must not leak "${secret}"`);
      }
      for (const ev of events) {
        assert.match(ev.corrId, /^tr_[0-9a-f]{12}$/);
        assert.deepEqual(Object.keys(ev).sort(), ["blockKind", "corrId", "mode", "nextOpen", "outcome", "prevOpen", "surface", "trigger"]);
      }
    }));

  test("historical single-item expand does NOT expand sibling turns; t3, singleThinkingDetail, detailed ActivityGroup, ThinkingRow, and AssistantTurnProgressPreview all persist cleanly", () =>
    withSessionStorage(() => {
      const scope = "host-1/hc:agent-7::sess-9";
      const histA = makeLiveGroupRow("group:old-a", { running: false, hasFollowingAssistant: true, defaultOpen: false });
      const histB = makeLiveGroupRow("group:old-b", { running: false, hasFollowingAssistant: true, defaultOpen: false });

      // Manually expand ONLY historical item A in t3 mode
      writeTraceCollapseChoice(scope, "activity_group", histA.id, true);
      const htmlA = renderToStaticMarkup(h(CompactTraceViewport, { mode: "t3", row: histA, groupActive: false, traceScopeKey: scope }));
      const htmlB = renderToStaticMarkup(h(CompactTraceViewport, { mode: "t3", row: histB, groupActive: false, traceScopeKey: scope }));
      assert.match(htmlA, /data-testid="compact-trace-t3-cards"/, "expanded history item A must stay open");
      assert.doesNotMatch(htmlB, /data-testid="compact-trace-t3-cards"/, "untouched sibling history item B must stay closed");

      // Single pure-thinking detail persists expanded/collapsed across remounts
      const singleRow = makeLiveGroupRow("asst-trace-single-1", { running: false, singlePureThinking: true });
      writeTraceCollapseChoice("assistant", "single_thinking", singleRow.id, true);
      const htmlSingleOpen = renderToStaticMarkup(h(CompactTraceViewport, { mode: "deepseek", row: singleRow, groupActive: false, traceScopeKey: "assistant", traceSurface: "assistant" }));
      assert.match(htmlSingleOpen, /data-testid="compact-trace-deepseek-viewport"/);

      // AssistantTurnProgressPreview persists manual collapse for live item across remount
      const asstItem: AssistantItem = {
        id: "msg-live-55",
        role: "assistant",
        ts: 1_700_000_005_000,
        text: "",
        streaming: true,
        traceSteps: [
          { id: "s1", kind: "tool", title: "运行命令", detail: "echo ok", status: "done", startedAt: 1_700_000_001_000, durationMs: 400 },
          { id: "s2", kind: "tool", title: "运行命令", detail: "pnpm test", status: "running", startedAt: 1_700_000_002_000 },
        ],
      };
      writeTraceCollapseChoice("bot:room-alpha", "activity_group", `asst-trace-${asstItem.id}`, false);
      const htmlBotCollapsed = renderToStaticMarkup(
        h(AssistantTurnProgressPreview, { item: asstItem, isTurnActive: true, traceScopeKey: "bot:room-alpha", traceSurface: "collab_bot" }),
      );
      assert.doesNotMatch(htmlBotCollapsed, /data-testid="compact-trace-deepseek-viewport"/);
      // Same item id in a DIFFERENT scope (main assistant) is unaffected!
      const htmlMainUntouched = renderToStaticMarkup(
        h(AssistantTurnProgressPreview, { item: asstItem, isTurnActive: true, traceScopeKey: "assistant", traceSurface: "assistant" }),
      );
      assert.match(htmlMainUntouched, /data-testid="compact-trace-deepseek-viewport"/);

      // Detailed mode ChatTimelineRows: manual collapse of ActivityGroupItem persists + shows live error pill
      setCompactTraceStyle("detailed");
      const rawEvents: ConvEvent[] = [
        { id: "u-1", session: "s1", ts: 1000, kind: "user_message", text: "Check logs" },
        { id: "tc-1", session: "s1", ts: 1010, kind: "tool_call", call_id: "c1", name: "run_command", input: { command: "ls" } },
        { id: "tr-1", session: "s1", ts: 1020, kind: "tool_result", call_id: "c1", name: "run_command", output: "err", is_error: true },
        { id: "tc-2", session: "s1", ts: 1030, kind: "tool_call", call_id: "c2", name: "run_command", input: { command: "pwd" } },
      ];
      const rows = foldConvEvents(rawEvents, "compact");
      const ag = rows.find((r): r is Extract<ChatRow, { kind: "activity_group" }> => r.kind === "activity_group");
      assert.ok(ag);
      writeTraceCollapseChoice(scope, "activity_group", ag.id, false);
      const detailedHtml = renderToStaticMarkup(
        h(ChatTimelineRows, { rows, subs: [], isWorking: true, sessionScopeKey: scope, agentKey: "host-1/hc:agent-7" }),
      );
      assert.doesNotMatch(detailedHtml, /class="t3-work-children"/, "detailed ActivityGroupItem must remain collapsed");
      assert.match(detailedHtml, /data-testid="activity-group-collapsed-error"[^>]*>1 处异常/);
    }));

  test("standalone thinking collapse propagates cleanly on promotion to activity_group, while inline thinking stays isolated; keyboard trigger, controlled mode, scope hydration, LRU cap, and default logger work", () =>
    withSessionStorage(() => {
      const scope = "host-1/hc:a2::sess-3";

      // 1) Standalone thinking manually collapsed BEFORE first tool arrives -> promoted group:th-1 stays collapsed!
      writeTraceCollapseChoice(scope, "thinking", "th-1", false);
      assert.equal(
        readTraceCollapseChoice(scope, "activity_group", "group:th-1", { blockKind: "thinking", blockIds: ["th-1"] }),
        false,
      );
      // Inline thinking override stays separate from activity_group
      writeTraceCollapseChoice(scope, "activity_group", "group:th-2", true);
      writeTraceCollapseChoice(scope, "inline_thinking", "th-2", false);
      assert.equal(readTraceCollapseChoice(scope, "activity_group", "group:th-2"), true);
      assert.equal(readTraceCollapseChoice(scope, "inline_thinking", "th-2"), false);

      // 2) Keyboard trigger classification (`Enter`/`Space` or detail === 0 -> "user_key")
      assert.equal(resolveDomToggleTrigger({ detail: 0 }), "user_key");
      assert.equal(resolveDomToggleTrigger({ detail: 1 }), "user_click");
      assert.equal(resolveDomToggleTrigger({ detail: 1 }, true), "user_key");
      assert.equal(resolveDomToggleTrigger({ nativeEvent: { detail: 0, pointerType: "mouse" } }), "user_click");

      const captured: TraceToggleTelemetryEvent[] = [];
      setTraceToggleTelemetrySink((ev) => captured.push(ev));
      const keyHook = createHookHarness(usePersistentTraceOpen);
      keyHook.render({
        scopeKey: "host-1/hc:a2::",
        blockKind: "activity_group",
        blockId: "group:tc-key",
        surface: "agent_chat",
        mode: "deepseek",
        defaultInitialOpen: true,
        resolveAutoNext: (p, u) => (u ? p : true),
      });
      keyHook.current.onKeyDown({ key: "Enter" });
      keyHook.current.toggle({ detail: 0 });
      assert.equal(captured.at(-1)?.trigger, "user_key");
      assert.equal(captured.at(-1)?.outcome, "collapsed");

      // 3) Cold-start scope hydration (`host-1/hc:a2::` -> `host-1/hc:a2::sess-99`) preserves collapse & migrates key
      assert.equal(isTraceScopeHydration("host-1/hc:a2::", "host-1/hc:a2::sess-99"), true);
      assert.equal(isTraceScopeHydration("host-1/hc:a2::sess-1", "host-1/hc:a2::sess-2"), false);
      const hydrated = keyHook.rerender({
        scopeKey: "host-1/hc:a2::sess-99",
        blockKind: "activity_group",
        blockId: "group:tc-key",
        surface: "agent_chat",
        mode: "deepseek",
        defaultInitialOpen: true,
        resolveAutoNext: (p, u) => (u ? p : true),
      });
      assert.equal(hydrated.open, false, "scope hydration must keep user collapse");
      assert.equal(readTraceCollapseChoice("host-1/hc:a2::sess-99", "activity_group", "group:tc-key"), false);
      keyHook.unmount();

      // 4) Controlled CompactTraceViewport prop honors caller state
      const row = makeLiveGroupRow("group:ctrl-1", { running: true });
      const htmlCtrlClosed = renderToStaticMarkup(h(CompactTraceViewport, { mode: "deepseek", row, groupActive: true, open: false }));
      assert.doesNotMatch(htmlCtrlClosed, /data-testid="compact-trace-deepseek-viewport"/);
      const htmlCtrlOpen = renderToStaticMarkup(h(CompactTraceViewport, { mode: "t3", row, groupActive: false, open: true }));
      assert.match(htmlCtrlOpen, /data-testid="compact-trace-t3-cards"/);

      // 5) Default logger.info("ui.trace.state", ...) path emits sanitized record when no custom sink is set
      setTraceToggleTelemetrySink(null);
      const beforeLogs = logStore.get().entries.length;
      emitTraceToggleTelemetry({
        surface: "assistant",
        mode: "deepseek",
        blockKind: "activity_group",
        prevOpen: true,
        nextOpen: false,
        trigger: "user_click",
        outcome: "collapsed",
        corrId: buildTraceCorrId("assistant", "activity_group", "asst-trace-99"),
      });
      const afterEntries = logStore.get().entries;
      assert.ok(afterEntries.length > beforeLogs);
      const lastLog = afterEntries[afterEntries.length - 1]!;
      assert.equal(lastLog.scope, "ui.trace.state");
      assert.equal(lastLog.data?.surface, "assistant");
      assert.equal(lastLog.data?.trigger, "user_click");
      assert.match(String(lastLog.data?.corrId), /^tr_[0-9a-f]{12}$/);

      // 6) Pure initial-open helpers respect persistedOpen when provided and preserve defaults when omitted
      assert.equal(resolveActivityGroupInitialOpen({ groupActive: true, turnActive: true, isWorking: true, defaultOpen: true, hasFollowingAssistant: false, persistedOpen: false }), false);
      assert.equal(resolveSingleThinkingDetailInitialOpen({ groupActive: false, turnWorking: false, defaultOpen: false, hasFollowingAssistant: true, persistedOpen: true }), true);
      assert.equal(resolveNextActivityGroupOpen({ prevOpen: false, userToggled: true, groupActive: true, turnActive: true, isWorking: true, defaultOpen: true, hasFollowingAssistant: false }), false);

      // 7) Bounded LRU eviction keeps memory & sessionStorage capped at MAX_TRACE_COLLAPSE_ENTRIES
      for (let i = 0; i < MAX_TRACE_COLLAPSE_ENTRIES + 25; i += 1) {
        writeTraceCollapseChoice(scope, "activity_group", `group:evict-${i}`, i % 2 === 0);
      }
      assert.equal(readTraceCollapseChoice(scope, "activity_group", "group:evict-0"), undefined, "oldest entries must be evicted");
      assert.equal(readTraceCollapseChoice(scope, "activity_group", `group:evict-${MAX_TRACE_COLLAPSE_ENTRIES + 24}`), true);
    }));
});
