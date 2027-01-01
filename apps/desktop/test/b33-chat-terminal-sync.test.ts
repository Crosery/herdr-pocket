import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { advanceChatThread, seedChatThread } from "../src/lib/chatThreadLedger";
import { createSessionStreamHealthState, runSessionStreamHealthStep } from "../src/lib/sessionStreamHealth";
import { SessionStreamCursorTracker } from "../src/lib/sessionSyncRouting";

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

test("b33: AgentsView reads boundaryTs on session_cleared, evicts SWR ghosts safely, skips duplicate unbound catchup, and relay clears streamCursors", () => {
  const agentsSrc = readFileSync(resolve(import.meta.dirname, "../src/views/AgentsView.tsx"), "utf8");
  const relaySrc = readFileSync(resolve(import.meta.dirname, "../src/lib/relay.ts"), "utf8");
  assert.match(agentsSrc, /ev\.boundaryTs/, "AgentsView must read authoritative ev.boundaryTs on session_cleared");
  assert.match(agentsSrc, /chatVisited:\s*chatVisited\s*&&\s*Boolean\(agent\.sessionKey\)/, "AgentsView must not fire duplicate return catchup for unbound agents");
  assert.match(agentsSrc, /wasHydratedFromSwr\s*&&\s*!responseCooldown/, "AgentsView must guard SWR replacement against cooldown errors");
  assert.match(relaySrc, /this\.subs\.delete\(f\.id\);\s*this\.streamCursors\.delete\(f\.id\);/, "relay must clean streamCursors on permanent stream_open errors");
});

test("b33-r2: TerminalSurface guards trackTerminalReveal against hidden/inactive stale timestamps and AgentsView backfills compact underfill", () => {
  const termSrc = readFileSync(resolve(import.meta.dirname, "../src/components/TerminalSurface.tsx"), "utf8");
  const agentsSrc = readFileSync(resolve(import.meta.dirname, "../src/views/AgentsView.tsx"), "utf8");
  assert.match(
    termSrc,
    /if\s*\(activeRef\.current\s*&&\s*\(typeof document === "undefined" \|\| !document\.hidden\)\)\s*trackTerminalReveal/,
    "TerminalSurface must not emit stale reveal warnings for hidden/inactive terminals",
  );
  assert.match(
    agentsSrc,
    /foldedRowsLenRef\.current\s*<=\s*6\s*&&\s*eventsLenRef\.current\s*<\s*400/,
    "AgentsView underfilled_with_more must allow compact-mode backfill when <=6 rows & <400 events",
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
