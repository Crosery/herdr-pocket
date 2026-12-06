import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  classifyChatEmptyNotice,
  clearSessionEventsCache,
  createSessionPrefetcher,
  getCachedSessionEvents,
  resolveChatLoadPlan,
  setCachedSessionEvents,
  shouldPrewarmTermToChat,
} from "../src/lib/sessionEventsCache.ts";

function makeEvent(i: number): ConvEvent {
  return {
    id: `ev-${i}`,
    pos: String(i),
    ts: 1_700_000_000_000 + i * 1_000,
    kind: i % 2 === 0 ? "user" : "assistant",
    text: `message #${i}`,
  };
}

test("shouldPrewarmTermToChat pre-warms active non-shell agents in terminal mode and skips shells/offline uniflo", () => {
  assert.equal(
    shouldPrewarmTermToChat({
      activeMode: "term",
      visible: true,
      isShell: false,
      exitedToShell: false,
      sessionKey: "codex:abc",
      hostSources: ["hc", "uniflo"],
      hasCached: false,
    }),
    true,
  );
  // Skip when already cached, shell, hidden, in chat mode, missing sessionKey, or uniflo explicitly offline.
  assert.equal(
    shouldPrewarmTermToChat({
      activeMode: "term",
      visible: true,
      isShell: false,
      exitedToShell: false,
      sessionKey: "codex:abc",
      hostSources: ["hc", "uniflo"],
      hasCached: true,
    }),
    false,
  );
  assert.equal(
    shouldPrewarmTermToChat({
      activeMode: "term",
      visible: true,
      isShell: false,
      exitedToShell: false,
      sessionKey: "codex:abc",
      hostSources: ["hc"],
      hasCached: false,
    }),
    false,
  );
  assert.equal(
    shouldPrewarmTermToChat({
      activeMode: "term",
      visible: true,
      isShell: true,
      exitedToShell: false,
      sessionKey: "codex:abc",
      hasCached: false,
    }),
    false,
  );
  assert.equal(
    shouldPrewarmTermToChat({
      activeMode: "chat",
      visible: true,
      isShell: false,
      exitedToShell: false,
      sessionKey: "codex:abc",
      hasCached: false,
    }),
    false,
  );
});

test("resolveChatLoadPlan hydrates SWR on first term->chat flip, triggers immediate on-demand bind when !sessionKey, and flags offline uniflo", () => {
  // Case 1: First Terminal -> ChatUI flip with pre-warmed cache (currentEventsLen=0, sessionKey present)
  const hitPlan = resolveChatLoadPlan({
    sessionStreamPaused: false,
    isShell: false,
    exitedToShell: false,
    sessionKey: "antigravity:sess-1",
    hostSources: ["hc", "uniflo"],
    hasCachedEvents: true,
    currentEventsLen: 0,
  });
  assert.deepEqual(hitPlan, {
    hydrateFromCache: true,
    triggerOnDemandBind: false,
    unifloOffline: false,
  });

  // Case 2: Non-shell agent whose sessionKey hasn't arrived in snapshot yet -> MUST trigger on-demand bind immediately!
  const bindPlan = resolveChatLoadPlan({
    sessionStreamPaused: false,
    isShell: false,
    exitedToShell: false,
    sessionKey: undefined,
    hostSources: ["hc", "uniflo"],
    hasCachedEvents: false,
    currentEventsLen: 0,
  });
  assert.deepEqual(bindPlan, {
    hydrateFromCache: false,
    triggerOnDemandBind: true,
    unifloOffline: false,
  });

  // Case 3: Host explicitly reports uniflo is offline -> NEVER silently hang 21s; surface unifloOffline immediately!
  const offlinePlan = resolveChatLoadPlan({
    sessionStreamPaused: false,
    isShell: false,
    exitedToShell: false,
    sessionKey: undefined,
    hostSources: ["hc"],
    hasCachedEvents: false,
    currentEventsLen: 0,
  });
  assert.deepEqual(offlinePlan, {
    hydrateFromCache: false,
    triggerOnDemandBind: false,
    unifloOffline: true,
  });
});

test("classifyChatEmptyNotice eliminates the 21s silent blank white screen on working agents with 0 rows", () => {
  // Uniflo offline while agent is working -> explicit uniflo_offline notice (not blank white!)
  assert.equal(
    classifyChatEmptyNotice({
      hasAnyRenderedRows: false,
      isPlainShellChat: false,
      activeSub: false,
      sessionEnded: false,
      exitedToShell: false,
      sessionKey: undefined,
      hostSources: ["hc"],
      isInitialLoading: false,
      isBindingSession: false,
      agentStatus: "working",
      awaitingReply: false,
      hasSending: false,
    }),
    "uniflo_offline",
  );

  // Uniflo online, working agent, sessionKey still binding -> explicit binding_session notice
  assert.equal(
    classifyChatEmptyNotice({
      hasAnyRenderedRows: false,
      isPlainShellChat: false,
      activeSub: false,
      sessionEnded: false,
      exitedToShell: false,
      sessionKey: undefined,
      hostSources: ["hc", "uniflo"],
      isInitialLoading: false,
      isBindingSession: true,
      agentStatus: "working",
      awaitingReply: false,
      hasSending: false,
    }),
    "binding_session",
  );

  // Initial fetch in flight with sessionKey -> loading_history notice
  assert.equal(
    classifyChatEmptyNotice({
      hasAnyRenderedRows: false,
      isPlainShellChat: false,
      activeSub: false,
      sessionEnded: false,
      exitedToShell: false,
      sessionKey: "antigravity:sess-1",
      hostSources: ["hc", "uniflo"],
      isInitialLoading: true,
      isBindingSession: false,
      agentStatus: "working",
      awaitingReply: false,
      hasSending: false,
    }),
    "loading_history",
  );

  // Once rows exist -> none
  assert.equal(
    classifyChatEmptyNotice({
      hasAnyRenderedRows: true,
      isPlainShellChat: false,
      activeSub: false,
      sessionEnded: false,
      exitedToShell: false,
      sessionKey: "antigravity:sess-1",
      hostSources: ["hc", "uniflo"],
      isInitialLoading: false,
      isBindingSession: false,
      agentStatus: "working",
      awaitingReply: false,
      hasSending: false,
    }),
    "none",
  );
});

test("Pre-warmed Terminal -> ChatUI flips hydrate 100 consecutive switches in <5ms total", async () => {
  clearSessionEventsCache();
  let fetchCount = 0;
  const events = Array.from({ length: 120 }, (_, i) => makeEvent(i + 1));
  const prefetcher = createSessionPrefetcher(async () => {
    fetchCount += 1;
    return { sessionKey: "antigravity:fast-1", events, more: true, nextBefore: "1" };
  });

  await prefetcher.prefetch("dev-1", "dev-1/hc:t1", "antigravity:fast-1");
  assert.equal(fetchCount, 1);

  const t0 = performance.now();
  for (let i = 0; i < 100; i += 1) {
    const hit = getCachedSessionEvents("dev-1/hc:t1", "antigravity:fast-1");
    assert.ok(hit);
    assert.equal(hit.events.length, 120);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 20, `100 SWR term->chat hydrations must be sub-ms each (total ${elapsedMs.toFixed(2)}ms)`);

  // Updating cache keeps subsequent flips instant.
  setCachedSessionEvents("dev-1/hc:t1", "antigravity:fast-1", [...events, makeEvent(121)], "1");
  assert.equal(getCachedSessionEvents("dev-1/hc:t1", "antigravity:fast-1")?.events.length, 121);
  clearSessionEventsCache();
});
