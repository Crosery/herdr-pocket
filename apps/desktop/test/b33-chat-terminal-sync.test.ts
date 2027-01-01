import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  CHAT_AUTO_FILL_HARD_EVENT_CAP,
  CHAT_AUTO_FILL_MAX_ROUNDS,
  CHAT_AUTO_FILL_NORMAL_ROUNDS,
  computeOverscrollPastBottomPx,
  shouldAutoFillOlderHistory,
} from "../src/lib/chatLayoutTelemetry";
import { advanceChatThread, seedChatThread } from "../src/lib/chatThreadLedger";
import { createSessionStreamHealthState, runSessionStreamHealthStep } from "../src/lib/sessionStreamHealth";
import { SessionStreamCursorTracker } from "../src/lib/sessionSyncRouting";
import {
  resetUiTelemetryForTest,
  shouldReportTerminalLayoutJump,
  trackTerminalReveal,
} from "../src/lib/uiTelemetry";

// Isolate the actual non-exported view closures during TSX compilation. Supply their
// surrounding refs explicitly so transitions are observable without mounting native xterm.
const probes = new Map<string, string>();
function collectViewClosures(file: ts.SourceFile) {
  const names = new Set(["evBoundaryTs", "shouldCatchup", "applySessionEventsResponse", "markHostReady", "measureAndReportChatLayoutGap"]);
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && names.has(node.name.text)) {
      const init = node.initializer;
      const expr = ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "useCallback"
        ? init.arguments[0]! : init;
      const source = ts.createPrinter().printNode(ts.EmitHint.Expression, expr, file);
      const { outputText } = ts.transpileModule("const probe = (" + source + ");", {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      });
      probes.set(node.name.text, outputText);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return file;
}
function bindView(name: string, scope: Record<string, unknown>) {
  const js = probes.get(name);
  assert.ok(js, "missing view closure: " + name);
  return new Function(...Object.keys(scope), js + ";return probe;")(...Object.values(scope));
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("stub:@xterm/")) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class Terminal {} export class FitAddon {} export class ImageAddon {} export class Unicode11Addon {} export class WebglAddon {} export default {};",
      };
    }
    if (url.endsWith(".css") || /\.(?:png|webp|svg|jpg|jpeg|gif|ico|woff2?|ttf)$/.test(url)) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url.endsWith(".tsx") && !url.includes("/node_modules/")) {
      const filePath = fileURLToPath(url);
      const { outputText } = ts.transpileModule(readFileSync(filePath, "utf8"), {
        fileName: filePath,
        transformers: url.endsWith("/AgentsView.tsx") || url.endsWith("/TerminalSurface.tsx")
          ? { before: [() => collectViewClosures] } : undefined,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: outputText };
    }
    return nextLoad(url, context);
  },
});

const { reconcileSessionEventsBatch } = await import("../src/lib/chatFold.ts");
const { extractResponseCooldownFailure } = await import("../src/lib/chatEmptyNotice.ts");
const { logStore, flushLogsNow } = await import("../src/lib/log.ts");
const { settingsStore } = await import("../src/lib/store.ts");
const { startRelayLink, stopRelayLink, subscribeStream } = await import("../src/lib/relay.ts");
const { shouldTriggerChatReturnCatchup, CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS } = await import("../src/views/AgentsView.tsx");

await import("../src/components/TerminalSurface.tsx");

function ev(id: string, pos: string | undefined, opts?: { session?: string; partial?: boolean; ts?: number; text?: string }): ConvEvent {
  return {
    id,
    session: opts?.session ?? "pi:s1",
    kind: "assistant_message",
    ts: opts?.ts ?? 1000,
    ...(pos !== undefined ? { pos } : {}),
    ...(opts?.partial ? { partial: true } : {}),
    text: opts?.text ?? id,
  };
}

test("b33: earliestPartialOf prefers lowest numeric pos even when first open partial lacks pos", () => {
  const tracker = new SessionStreamCursorTracker(() => 1000);
  tracker.setSession("sub1", "pi:s1");
  tracker.observe("sub1", { kind: "session", event: ev("p-nopos", undefined, { partial: true, ts: 10 }) });
  tracker.observe("sub1", { kind: "session", event: ev("p-50", "50", { partial: true, ts: 20 }) });
  tracker.observe("sub1", { kind: "session", event: ev("p-12", "12", { partial: true, ts: 30 }) });

  const params = tracker.buildSubscribeParams("sub1", { agent: "h/hc:1" }, true) as {
    afterId?: string;
    afterPos?: string;
    resync?: boolean;
    pendingPartialIds?: string[];
  };
  assert.equal(params.resync, true);
  assert.equal(params.afterId, "p-12", "must pick the lowest numeric pos partial over an earlier null-pos partial");
  assert.equal(params.afterPos, "12", "afterPos must come from the exact same anchor event as afterId");
});

test("b33: buildSubscribeParams never pairs a null-pos partial afterId with tail lastPos", () => {
  const tracker = new SessionStreamCursorTracker(() => 1000);
  tracker.setSession("sub1", "pi:s1");
  tracker.observe("sub1", { kind: "session", event: ev("p-nopos", undefined, { partial: true, ts: 10 }) });
  tracker.observe("sub1", { kind: "session", event: ev("final-99", "99", { partial: false, ts: 20 }) });

  const params = tracker.buildSubscribeParams("sub1", { agent: "h/hc:1" }, true) as {
    afterId?: string;
    afterPos?: string;
  };
  assert.equal(params.afterId, "p-nopos");
  assert.equal(params.afterPos, undefined, "must not attach tail lastPos='99' to null-pos anchor 'p-nopos'");
});

test("b33: observe keeps (lastEventId, lastPos) bound to the same winTail event on pos-less events", () => {
  const tracker = new SessionStreamCursorTracker(() => 1000);
  tracker.setSession("sub1", "pi:s1");
  tracker.observe("sub1", { kind: "session", event: ev("e1", "10", { ts: 10 }) });
  tracker.observe("sub1", { kind: "session", event: ev("e2", undefined, { ts: 20 }) });

  const cur = tracker.get("sub1");
  assert.equal(cur?.lastEventId, "e2");
  assert.equal(cur?.lastPos, null, "pos-less tail event must not inherit previous event's pos='10'");
});

test("b33: advanceChatThread mode='page' evicts stale provisional SWR rows while preserving observed live events", () => {
  const seeded = seedChatThread("pi:s1", [ev("e1", "1"), ev("e_stale_deleted", "2")]);
  const withLive = advanceChatThread(seeded, "pi:s1", [ev("e3_live", "3", { text: "live" })], "merge");
  const reconciled = advanceChatThread(withLive, "pi:s1", [ev("e1", "1")], "page");
  assert.deepEqual(
    reconciled.events.map((x) => x.id),
    ["e1", "e3_live"],
    "authoritative non-delta initial page must drop stale provisional cache-only row while keeping live event",
  );
});

test("b33: session_cleared preserves boundaryTs, unbound agents skip duplicate catchup", () => {
  // 1. session_cleared delivers authoritative boundaryTs through stream health transition
  let health = createSessionStreamHealthState();
  let seenBoundaryTs: unknown = null;
  health = runSessionStreamHealthStep({
    state: health,
    frame: { kind: "stale", message: "syncing" },
    nowMs: 1_000,
    renderedEventsCount: 1,
    onEnterStale: () => {},
    onRecoverAlive: () => {},
    onCleared: () => {},
    onReplace: () => {},
    onEvent: () => {},
  });
  health = runSessionStreamHealthStep({
    state: health,
    frame: { kind: "session_cleared", boundaryTs: 1_750_000_000_000, command: "/clear" },
    nowMs: 2_000,
    renderedEventsCount: 1,
    onEnterStale: () => {},
    onRecoverAlive: () => {},
    onCleared: (f) => {
      seenBoundaryTs = f.boundaryTs;
    },
    onReplace: () => {},
    onEvent: () => {},
  });
  assert.equal(seenBoundaryTs, 1_750_000_000_000, "session_cleared must forward authoritative boundaryTs");
  assert.equal(health.stale, false, "session_cleared must exit stale state");
  assert.equal(health.lastStreamEventAt, 2_000);


  assert.equal(bindView("evBoundaryTs", { ev: { boundaryTs: seenBoundaryTs, at: 2, ts: 1 } }), seenBoundaryTs);
  assert.equal(bindView("evBoundaryTs", { ev: { boundaryTs: 0, at: 2, ts: 1 } }), 2);
  const catchup = (sessionKey: string | undefined, chatVisited: boolean) => bindView("shouldCatchup", {
    shouldTriggerChatReturnCatchup, CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS,
    agent: { sessionKey }, chatVisited, prev: { mode: "term", visible: true }, activeMode: "chat", visible: true,
    streamHibernated: false, agentChanged: false, lastCatchupAt: 0, nowMs: CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS + 1,
  });
  assert.equal(catchup(undefined, true), false);
  assert.equal(catchup("pi:s1", false), false);
  assert.equal(catchup("pi:s1", true), true);
});

test("b33: AgentsView keeps SWR rows through cooldown and delta but evicts them on authoritative empty pages", () => {
  const owner = { agentKey: "h/agent", sessionKey: "pi:s1" };
  const apply = (response: object) => {
    let thread = seedChatThread(owner.sessionKey, [ev("cached", "1")]);
    const invalidations: string[][] = [];
    const receive = bindView("applySessionEventsResponse", {
      reconcileSessionEventsBatch, extractResponseCooldownFailure, advanceChatThread,
      eventsOwnerRef: { current: owner }, sessionTrackRef: { current: owner }, goneSessionRef: { current: null },
      eventsLenRef: { current: thread.events.length }, hydratedFromSwrRef: { current: true },
      filterByClearBoundary: (events: ConvEvent[]) => events, setSessionEventsError: () => {}, setOlderCursor: () => {},
      invalidateCachedSession: (...keys: string[]) => invalidations.push(keys),
      setEventsState: (update: (prev: typeof thread) => typeof thread) => { thread = update(thread); },
    });
    receive("initial", owner.agentKey, owner.sessionKey, { sessionKey: owner.sessionKey, events: [], ...response });
    return { ids: thread.events.map(e => e.id), invalidations };
  };
  for (const res of [{ cooldown: true }, { code: "uniflo_cooldown" }, { delta: true, unchanged: true }]) {
    assert.deepEqual(apply(res), { ids: ["cached"], invalidations: [] });
  }
  assert.deepEqual(apply({}), { ids: [], invalidations: [[owner.agentKey, owner.sessionKey]] });
});

test("b33: permanent stream_open failure drops relay subscription and cursor, transient errors retain both", (t) => {
  let relay!: Socket;
  let id = "";
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    bufferedAmount = 0;
    onmessage?: (ev: { data: string }) => void;
    onopen?: () => void;
    constructor() { relay = this; }
    receive(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
    send(raw: string) {
      const f = JSON.parse(raw);
      if (f.type === "stream_subscribe" && f.stream === "session") id = f.id;
      if (f.type === "ping") queueMicrotask(() => this.receive({ type: "pong", t: f.t }));
      if (f.type === "rpc") queueMicrotask(() => this.receive({ type: "rpc_result", id: f.id, result: { agents: [], spaces: [] } }));
    }
    close() { this.readyState = 3; }
  }
  const { server, notifications } = settingsStore.get();
  const ws = globalThis.WebSocket;
  t.after(() => {
    stopRelayLink();
    globalThis.WebSocket = ws;
    settingsStore.set({ server, notifications });
  });
  const address = "https://pocket.example.com";
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  t.mock.method(globalThis, "fetch", async () => Response.json({ items: [], state: {} }));
  const observed = t.mock.method(SessionStreamCursorTracker.prototype, "observe");
  settingsStore.set({ server: address, notifications: false });
  startRelayLink(address, "fixture");
  relay.onopen?.();
  relay.receive({ type: "welcome", serverVersion: "0.0.1" });
  const events: unknown[] = [];
  const stop = subscribeStream("h", "session", { agent: "h/agent" }, (e) => events.push(e));
  assert.ok(id);
  relay.receive({ type: "stream_open", id, result: { sessionKey: "pi:s1" } });
  const frame = { type: "stream_event", id, event: { kind: "session", event: ev("e9", "9") } };
  relay.receive(frame);
  const tracker = observed.mock.calls.at(-1)!.this as SessionStreamCursorTracker;
  assert.equal(tracker.get(id)?.lastEventId, "e9");
  relay.receive({ type: "stream_open", id, error: { code: "unavailable", message: "busy" } });
  assert.equal(tracker.get(id)?.lastEventId, "e9");
  relay.receive({ type: "stream_open", id, error: { code: "forbidden", message: "denied" } });
  relay.receive(frame);
  assert.equal(events.length, 1);
  assert.equal(tracker.get(id), undefined);
  const params = tracker.buildSubscribeParams(id, { agent: "h/agent" }, false) as { afterId?: string; afterPos?: string };
  assert.equal(params.afterId, undefined);
  assert.equal(params.afterPos, undefined);
  stop();
});

test("b33-r2: compact underfill auto-fill backfill and terminal reveal/layout telemetry invariants", () => {
  const backfill = (rows: number, events: number) => {
    const ref = (current: unknown) => ({ current });
    const box = { clientHeight: 720, scrollHeight: 500, scrollTop: 0, getBoundingClientRect: () => ({ bottom: 500 }) };
    const calls: unknown[] = [];
    const measure = bindView("measureAndReportChatLayoutGap", {
      shouldAutoFillOlderHistory, CHAT_AUTO_FILL_MAX_ROUNDS, computeOverscrollPastBottomPx,
      visibleRef: ref(true), activeMode: "chat", initialPositionedRef: ref(true), activeSubRef: ref(false),
      isPlainShellChatRef: ref(false), chatScrollRef: ref(box), chatColumnRef: ref(box),
      hasChatSelectionInside: () => false, smoothScrollUntilRef: ref(0), stickRef: ref(false),
      activeAgentKeyRef: ref("h/agent"), eventsOwnerRef: ref({ sessionKey: "pi:s1" }),
      chatGapReporterRef: ref({ report: () => ({ anomaly: "underfilled_with_more" }) }),
      olderCursorRef: ref("cursor"), committedOlderCursorRef: ref("cursor"), loadingOlderRef: ref(false),
      inFlightCursorRef: ref(null), loadOlderErrorRef: ref(false), autoFillCountRef: ref(CHAT_AUTO_FILL_NORMAL_ROUNDS),
      eventsLenRef: ref(events), foldedRowsLenRef: ref(rows), loadOlderEventsRef: ref((opts: object) => calls.push(opts)),
    });
    measure();
    return calls;
  };
  // Compact-mode boundary: at most six folded rows and strictly fewer than 400 raw events.
  assert.deepEqual(backfill(6, 399), [{ autoFill: true }]);
  assert.deepEqual(backfill(6, 400), []);
  assert.deepEqual(backfill(7, 399), []);
  assert.deepEqual(backfill(2, CHAT_AUTO_FILL_HARD_EVENT_CAP), []);

  const reveal = (active: boolean, hidden: boolean, elapsed: number) => {
    resetUiTelemetryForTest();
    const hostEl = { dataset: {} as Record<string, string> };
    const markReady = bindView("markHostReady", {
      initialReadyDone: false, initialAttachPending: true, safetyRevealTimer: 0, window: { clearTimeout() {} },
      completeCmdTFirstPaint() {}, agent: { key: "h/agent" }, hostEl, webglRef: { current: null }, term: {},
      requestPromotion() {}, flushPtyResize() {}, performance: { now: () => elapsed }, mountStartedAt: 0,
      activeRef: { current: active }, document: { hidden }, trackTerminalReveal,
    });
    flushLogsNow();
    const before = logStore.get().entries.at(-1)?.id ?? -1;
    markReady("local");
    assert.equal(hostEl.dataset.ready, "true");
    flushLogsNow();
    return logStore.get().entries.filter(e => e.id > before && e.msg === "term.reveal.slow").map(e => ({ ms: e.data?.ms, mode: e.data?.mode }));
  };
  assert.deepEqual(reveal(true, false, 120), []);
  assert.deepEqual(reveal(true, true, 450), []);
  assert.deepEqual(reveal(false, false, 450), []);
  assert.deepEqual(reveal(true, false, 450), [{ ms: 450, mode: "local" }]);
  assert.equal(
    shouldReportTerminalLayoutJump({
      prevCols: 120,
      nextCols: 80,
      prevBoxW: 900,
      curBoxW: 900,
      wasExternalResize: true,
    }),
    false,
  );
  assert.equal(
    shouldReportTerminalLayoutJump({
      prevCols: 120,
      nextCols: 80,
      prevBoxW: 900,
      curBoxW: 900,
      wasExternalResize: false,
    }),
    true,
  );
});

test("b33-r3: controlled event-order stream health: live -> stale (fallback poll, preserve rows) -> duplicate stale -> alive -> session_replace(rotate)", () => {
  let health = createSessionStreamHealthState();
  let thread = seedChatThread("codex:s1", []);
  const calls: string[] = [];

  const step = (frame: Parameters<typeof runSessionStreamHealthStep>[0]["frame"], nowMs: number) => {
    health = runSessionStreamHealthStep({
      state: health,
      frame,
      nowMs,
      renderedEventsCount: thread.events.length,
      onEnterStale: (_msg, opts) => {
        calls.push(`stale:hint=${opts.showBindingHint}:catchup=${opts.triggerCatchup}`);
      },
      onRecoverAlive: (opts) => {
        calls.push(`alive:catchup=${opts.triggerCatchup}`);
      },
      onCleared: () => {
        calls.push("cleared");
      },
      onReplace: (f) => {
        calls.push(`replace:${String(f.sessionKey)}:${String(f.reason)}`);
        thread = advanceChatThread(thread, String(f.sessionKey), (f.events as ConvEvent[]) ?? [], "page");
      },
      onEvent: (f) => {
        calls.push(`event:${(f.event as ConvEvent).id}`);
        thread = advanceChatThread(thread, thread.sessionKey, [f.event as ConvEvent], "merge");
      },
    });
  };

  // 1. Live event establishes active stream & row e1.
  step({ kind: "session", event: ev("e1", "1", { session: "codex:s1", ts: 100 }) }, 1_000);
  assert.equal(health.live, true);
  assert.equal(health.stale, false);
  assert.equal(health.lastStreamEventAt, 1_000);
  assert.deepEqual(thread.events.map((x) => x.id), ["e1"]);

  // 2. Hostd enters 12s grace window and emits stale -> live drops to false so polling kicks in; rows preserved; event clock NOT bumped!
  step({ kind: "stale", message: "会话索引同步中，正在自动重连" }, 2_500);
  assert.equal(health.live, false);
  assert.equal(health.stale, true);
  assert.equal(health.lastStreamEventAt, 1_000, "stale must never advance lastStreamEventAt");
  assert.deepEqual(thread.events.map((x) => x.id), ["e1"], "stale must preserve all rendered rows");
  assert.equal(calls[calls.length - 1], "stale:hint=false:catchup=true");

  // 3. Repeated stale frame inside grace does not re-trigger catchup storm.
  step({ kind: "stale", message: "会话索引同步中，正在自动重连" }, 4_000);
  assert.equal(health.lastStreamEventAt, 1_000);
  assert.equal(calls[calls.length - 1], "stale:hint=false:catchup=false");

  // 4. Fallback RPC poll merges missed row e2 while stream is stale.
  thread = advanceChatThread(thread, "codex:s1", [ev("e2", "2", { session: "codex:s1", ts: 200 })], "merge");
  assert.deepEqual(thread.events.map((x) => x.id), ["e1", "e2"]);

  // 5. Hostd recovers within grace -> alive + session_replace(rotate) with zero phantom cleared notice!
  step({ kind: "alive" }, 5_000);
  assert.equal(health.live, true);
  assert.equal(health.stale, false);
  assert.equal(health.lastStreamEventAt, 5_000);
  assert.equal(calls[calls.length - 1], "alive:catchup=true");

  step({ kind: "session_replace", sessionKey: "codex:s2", reason: "rotate", events: [ev("s2-e1", "1", { session: "codex:s2", ts: 300 })] }, 5_010);
  assert.equal(health.live, true);
  assert.equal(health.stale, false);
  assert.deepEqual(thread.events.map((x) => x.id), ["s2-e1"]);
  assert.equal(calls.includes("cleared"), false, "grace recovery + rotate must never emit phantom cleared");
});

test("b33-r3: stale on empty chat timeline shows non-destructive binding hint without clearing", () => {
  let health = createSessionStreamHealthState();
  const seen: Array<{ hint: boolean; catchup: boolean }> = [];
  health = runSessionStreamHealthStep({
    state: health,
    frame: { kind: "stale" },
    nowMs: 1_000,
    renderedEventsCount: 0,
    onEnterStale: (_msg, opts) => { seen.push({ hint: opts.showBindingHint, catchup: opts.triggerCatchup }); },
    onRecoverAlive: () => {},
    onCleared: () => { throw new Error("must not clear"); },
    onReplace: () => {},
    onEvent: () => {},
  });
  assert.equal(health.live, false);
  assert.equal(health.stale, true);
  assert.deepEqual(seen, [{ hint: true, catchup: true }]);
});
