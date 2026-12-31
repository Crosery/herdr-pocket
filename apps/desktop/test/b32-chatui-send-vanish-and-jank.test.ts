/**
 * Permanent deterministic regression & Real Headless Chromium stress suite for
 * ChatUI send vanishing & send-path jank fixes:
 *
 * 1. Sticky Optimistic Handover:
 *    - Slash prompt/skill turns (`/lead ...`, `/swarm ...`, `/review ...`, file paths,
 *      attachments) NEVER get evicted at 8s during slow/timing-out `session.events` polls.
 *    - Pure TUI control slash commands (`/cost`, `/help`) measure 8s expiry from `sentAt`
 *      (post-delivery) so slow 3-8s `terminal.send` RPCs never burn the TTL before delivery.
 *    - `queued_terminal` & active-turn `sent` bubbles stay sticky; `failed` sends stay
 *      permanently with 1-click retry.
 * 2. Zero-Jank Send Hot Path:
 *    - Typing & Enter (`composerDrafts` + `composerHistory`) perform 0 synchronous
 *      `localStorage.setItem` writes on the hot path and flush reliably on debounce/unload.
 *    - WeakMap baseline caching + `stabilizeReconcileResult` prevent 1Hz full-timeline
 *      re-segmentation on 1,500-row sessions.
 * 3. Real Headless Chromium 520-message stress E2E:
 *    - `<50ms` send-to-optimistic-bubble + cleared composer;
 *    - 5 consecutive non-echoing `session.events` refreshes with 0 vanish;
 *    - 1:1 echo convergence with 0 duplicates;
 *    - Failed RPC preserves bubble + clickable retry button that recovers cleanly.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, type ChatRow } from "../src/lib/chatFold.ts";
import {
  chatQueueStore,
  resetChatQueueForTest,
  retryFailedSend,
  sendPromptNow,
} from "../src/lib/chatQueue.ts";
import {
  reconcileOutgoingGated,
  type OutgoingSendLike,
} from "../src/lib/chatQueueLogic.ts";
import {
  CONTROL_SLASH_SENT_TTL_MS,
  STICKY_SENT_IDLE_TTL_MS,
  captureFoldedBaselineSnapshot,
  getCachedStringSet,
  hasActiveOutgoingTickerNeed,
  isEphemeralControlSlashSend,
  shouldExpireOutgoingSend,
  stabilizeReconcileResult,
} from "../src/lib/chatSendStability.ts";
import {
  clearComposerDraft,
  flushComposerDraftsPersist,
  getComposerDraft,
  resetComposerDraftsForTest,
  setComposerDraftText,
} from "../src/lib/composerDrafts.ts";
import {
  flushComposerHistoryPersist,
  readComposerHistory,
  recordComposerHistory,
  resetComposerHistoryForTest,
} from "../src/lib/composerHistory.ts";
import { DEMO_URL, mockApi } from "../src/lib/mock.ts";
import { settingsStore } from "../src/lib/store.ts";
import { resetWorkspacePersistForTest } from "../src/lib/workspacePersist.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

function makeLongHistoryEvents(turnPairs: number, baseTs = 1_780_000_000_000): ConvEvent[] {
  const events: ConvEvent[] = [];
  for (let i = 0; i < turnPairs; i += 1) {
    const posUser = i * 2 + 1;
    const posAsst = i * 2 + 2;
    events.push({
      id: `u-${posUser}`,
      pos: String(posUser),
      ts: baseTs + posUser * 1000,
      kind: "user_message",
      text: `历史用户消息 #${i + 1}：请核对模块 ${i % 12} 的状态转换与边界条件。`,
    } as ConvEvent);
    events.push({
      id: `a-${posAsst}`,
      pos: String(posAsst),
      ts: baseTs + posAsst * 1000,
      kind: "assistant_message",
      text: `历史回复 #${i + 1}：已检查模块 ${i % 12}，所有状态转换均满足不变量。`,
    } as ConvEvent);
  }
  return events;
}

describe("ChatUI sticky optimistic handover (zero vanish on slow RPC / slow poll / slash prompts)", () => {
  test("slash prompt turns (/lead, /swarm, /review, file paths, attachments) NEVER expire at 8s during slow polls", () => {
    const baseTs = 1_780_100_000_000;
    const rows = foldConvEvents(makeLongHistoryEvents(40, baseTs - 200_000), "compact");
    const snap = captureFoldedBaselineSnapshot(rows);
    const longSlashPrompt =
      "/lead 请对当前工作区全部改动执行端到端排查，重点核对发送路径是否存在乐观消息被过早回收、历史列表重复全量扫描、本地存储同步阻塞主线程以及慢网轮询超时的回归问题，并给出逐项验证指标与修复方案。";
    assert.ok(longSlashPrompt.length >= 90);

    const cases: Array<{ label: string; send: OutgoingSendLike }> = [
      {
        label: "long /lead slash skill prompt",
        send: {
          id: "out-lead-1",
          text: longSlashPrompt,
          harness: "claude",
          ts: baseTs,
          sentAt: baseTs + 120,
          state: "sent",
          attachedCount: 0,
          baselineRowIds: snap.baselineRowIds,
          seenUserRowIds: snap.seenUserRowIds,
          baselinePos: 80,
        },
      },
      {
        label: "/swarm prompt turn",
        send: {
          id: "out-swarm-1",
          text: "/swarm 并行验证桌面与移动端构建并汇总报告",
          harness: "claude",
          ts: baseTs,
          sentAt: baseTs + 200,
          state: "sent",
          attachedCount: 0,
          baselineRowIds: snap.baselineRowIds,
          seenUserRowIds: snap.seenUserRowIds,
          baselinePos: 80,
        },
      },
      {
        label: "leading absolute file path",
        send: {
          id: "out-path-1",
          text: "/workspace/demo/src/app.ts 请排查第 42 行竞态",
          harness: "codex",
          ts: baseTs,
          sentAt: baseTs + 150,
          state: "sent",
          attachedCount: 0,
          baselineRowIds: snap.baselineRowIds,
          seenUserRowIds: snap.seenUserRowIds,
          baselinePos: 80,
        },
      },
      {
        label: "slash text with attached file",
        send: {
          id: "out-att-1",
          text: "/cost",
          harness: "claude",
          ts: baseTs,
          sentAt: baseTs + 100,
          state: "sent",
          attachedCount: 1,
          baselineRowIds: snap.baselineRowIds,
          seenUserRowIds: snap.seenUserRowIds,
          baselinePos: 80,
        },
      },
    ];

    // Simulate 5 consecutive slow/non-echoing polls across 2s -> 300s after send.
    const pollOffsetsMs = [2_000, 6_000, 9_500, 20_000, 60_000, 300_000];
    for (const c of cases) {
      assert.equal(isEphemeralControlSlashSend(c.send), false, `${c.label} must not be classified as ephemeral control slash`);
      for (const dt of pollOffsetsMs) {
        const res = reconcileOutgoingGated([c.send], rows, "idle", baseTs + dt, false);
        assert.equal(res.unmatched.length, 1, `${c.label} vanished at +${dt}ms`);
        assert.deepEqual(res.expiredIds, [], `${c.label} expired prematurely at +${dt}ms`);
      }
    }

    // Once host user_message finally arrives, it converges 1:1 with zero duplicates.
    const echoedRows: ChatRow[] = [
      ...rows,
      {
        id: "u-81",
        kind: "user",
        text: longSlashPrompt,
        ts: baseTs + 22_000,
        pos: "81",
        images: [],
        attachedLines: [],
      },
    ];
    const converged = reconcileOutgoingGated([cases[0]!.send], echoedRows, "working", baseTs + 23_000, true);
    assert.deepEqual(converged.matchedIds, ["out-lead-1"]);
    assert.equal(converged.unmatched.length, 0);
    assert.deepEqual(converged.expiredIds, []);
  });

  test("slow 8.1s terminal.send RPC does NOT burn control-slash TTL before sentAt", () => {
    const t0 = 1_780_200_000_000;
    const rpcLatencyMs = CONTROL_SLASH_SENT_TTL_MS + 117; // 8,117ms slow RPC
    const controlSlash: OutgoingSendLike = {
      id: "out-cost-1",
      text: "/cost",
      harness: "claude",
      ts: t0,
      sentAt: t0 + rpcLatencyMs,
      state: "sent",
      attachedCount: 0,
    };

    assert.equal(isEphemeralControlSlashSend(controlSlash), true);

    // Immediately after slow RPC resolves (now - ts = 8,200ms > 8,000ms, but now - sentAt = 83ms):
    // MUST stay visible so the next poll can match command_result!
    assert.equal(
      shouldExpireOutgoingSend(controlSlash, { agentStatus: "idle", busyNow: false, now: t0 + rpcLatencyMs + 83 }),
      false,
    );
    assert.equal(
      shouldExpireOutgoingSend(controlSlash, { agentStatus: "idle", busyNow: false, now: t0 + rpcLatencyMs + CONTROL_SLASH_SENT_TTL_MS - 1 }),
      false,
    );

    // After full CONTROL_SLASH_SENT_TTL_MS past sentAt, control slash expires cleanly.
    assert.equal(
      shouldExpireOutgoingSend(controlSlash, { agentStatus: "idle", busyNow: false, now: t0 + rpcLatencyMs + CONTROL_SLASH_SENT_TTL_MS + 50 }),
      true,
    );
  });

  test("queued_terminal, active working sent, sending, and failed sends never expire prematurely", () => {
    const t0 = 1_780_300_000_000;
    const thirtyMinLater = t0 + 30 * 60_000;
    const oneDayLater = t0 + 24 * 3_600_000;

    const queuedSlash: OutgoingSendLike = {
      id: "out-q-1",
      text: "/cost",
      harness: "claude",
      ts: t0,
      sentAt: t0 + 500,
      state: "queued_terminal",
      attachedCount: 0,
    };
    assert.equal(shouldExpireOutgoingSend(queuedSlash, { agentStatus: "working", busyNow: true, now: thirtyMinLater }), false);

    const activePrompt: OutgoingSendLike = {
      id: "out-act-1",
      text: "请持续跑完回归并总结",
      harness: "claude",
      ts: t0,
      sentAt: t0 + 300,
      state: "sent",
      attachedCount: 0,
    };
    assert.equal(shouldExpireOutgoingSend(activePrompt, { agentStatus: "working", busyNow: true, now: thirtyMinLater }), false);
    assert.equal(shouldExpireOutgoingSend(activePrompt, { agentStatus: "idle", busyNow: false, now: t0 + STICKY_SENT_IDLE_TTL_MS - 1000 }), false);

    const sending: OutgoingSendLike = { ...activePrompt, id: "out-ing", state: "sending", sentAt: undefined };
    const failed: OutgoingSendLike = { ...activePrompt, id: "out-fail", state: "failed", sentAt: undefined };
    assert.equal(shouldExpireOutgoingSend(sending, { agentStatus: "idle", busyNow: false, now: oneDayLater }), false);
    assert.equal(shouldExpireOutgoingSend(failed, { agentStatus: "idle", busyNow: false, now: oneDayLater }), false);

    assert.equal(hasActiveOutgoingTickerNeed([failed], false), false);
    assert.equal(hasActiveOutgoingTickerNeed([failed, activePrompt], false), true);
    assert.equal(hasActiveOutgoingTickerNeed([], true), true);
  });

  test("sendPromptNow stamps sentAt after slow RPC and retryFailedSend preserves bubble & recovers", async () => {
    const prevServer = settingsStore.get().server;
    const origCall = mockApi.call;
    resetChatQueueForTest();
    let attempt = 0;
    settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });
    mockApi.call = (async (_to: string, method: string) => {
      if (method === "terminal.send") {
        attempt += 1;
        if (attempt === 1) throw new Error("hostd transport timeout");
        return { ok: true, hostTs: Date.now() };
      }
      return { ok: true };
    }) as typeof mockApi.call;

    try {
      const agent = { key: "host-demo/hc:r1", deviceId: "host-demo", harness: "claude" };
      const ok1 = await sendPromptNow(agent, "/lead 检查失败重试稳定性", []);
      assert.equal(ok1, false);

      const failedList = chatQueueStore.get().outgoingByAgent[agent.key] ?? [];
      assert.equal(failedList.length, 1);
      assert.equal(failedList[0]!.state, "failed");
      assert.match(failedList[0]!.error ?? "", /timeout/);

      const ok2 = await retryFailedSend(failedList[0]!.id, agent.key);
      assert.equal(ok2, true);
      const sentList = chatQueueStore.get().outgoingByAgent[agent.key] ?? [];
      assert.equal(sentList.length, 1);
      assert.equal(sentList[0]!.state, "sent");
      assert.equal(typeof sentList[0]!.sentAt, "number");
      assert.ok((sentList[0]!.sentAt ?? 0) >= sentList[0]!.ts);
    } finally {
      mockApi.call = origCall;
      settingsStore.set({ ...settingsStore.get(), server: prevServer });
      resetChatQueueForTest();
      resetWorkspacePersistForTest();
    }
  });
});

describe("ChatUI zero-jank hot path (debounced storage + O(1) baseline cache + reconcile stability)", () => {
  const bag = new Map<string, string>();
  let setItemCount = 0;
  let prevStorageDesc: PropertyDescriptor | undefined;

  beforeEach(() => {
    bag.clear();
    setItemCount = 0;
    prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => bag.get(k) ?? null,
        setItem: (k: string, v: string) => {
          setItemCount += 1;
          bag.set(k, String(v));
        },
        removeItem: (k: string) => {
          bag.delete(k);
        },
      },
    });
    resetComposerDraftsForTest();
    resetComposerHistoryForTest(true);
  });

  afterEach(() => {
    resetComposerDraftsForTest();
    resetComposerHistoryForTest(true);
    if (prevStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", prevStorageDesc);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  test("100 rapid typing keystrokes + Enter history/draft clear trigger ZERO sync localStorage writes", () => {
    // Seed heavy workspace state across 24 agents to simulate real desktop usage
    for (let i = 0; i < 24; i += 1) {
      setComposerDraftText(`agent-bg-${i}`, `长草稿内容-${i}-` + "x".repeat(4000));
      recordComposerHistory(`agent-bg-${i}`, `历史指令-${i}-` + "y".repeat(2000), 10_000 + i);
    }
    flushComposerDraftsPersist();
    flushComposerHistoryPersist();
    setItemCount = 0;

    const activeAgent = "agent-active";
    const tStart = performance.now();
    let typed = "";
    for (let i = 0; i < 100; i += 1) {
      typed += "字";
      setComposerDraftText(activeAgent, typed);
    }
    recordComposerHistory(activeAgent, typed, 20_000);
    clearComposerDraft(activeAgent);
    const hotPathMs = performance.now() - tStart;

    assert.equal(setItemCount, 0, "typing + Enter hot path must NEVER block main thread on sync localStorage.setItem");
    assert.ok(hotPathMs < 25, `expected 100 keystrokes + send draft/history hot path < 25ms, got ${hotPathMs.toFixed(2)}ms`);
    assert.equal(getComposerDraft(activeAgent).text, "");
    assert.equal(readComposerHistory(activeAgent).at(-1), typed);

    // Explicit flush persists cleanly and survives reload
    flushComposerDraftsPersist();
    flushComposerHistoryPersist();
    assert.equal(setItemCount, 2, "flushing drafts + history writes once each");

    resetComposerHistoryForTest(false);
    assert.equal(readComposerHistory(activeAgent).at(-1), typed);
  });

  test("1,500-row baseline cache + stabilizeReconcileResult keep strict === identity across 60x 1Hz ticks", () => {
    const baseTs = 1_780_400_000_000;
    const rows = foldConvEvents(makeLongHistoryEvents(750, baseTs - 2_000_000), "compact");
    assert.equal(rows.length, 1500);

    const tSnap = performance.now();
    const firstSnap = captureFoldedBaselineSnapshot(rows);
    for (let i = 0; i < 100; i += 1) {
      assert.equal(captureFoldedBaselineSnapshot(rows), firstSnap);
    }
    assert.ok(performance.now() - tSnap < 15);
    assert.equal(firstSnap.baselineRowIds.length, 1500);
    assert.equal(firstSnap.seenUserRowIds.length, 750);
    assert.equal(getCachedStringSet(firstSnap.baselineRowIds), getCachedStringSet(firstSnap.baselineRowIds));

    const pending: OutgoingSendLike = {
      id: "out-stable-1",
      text: "/lead 请完整校验 1500 条长会话的发送稳定性和零卡顿表现",
      harness: "claude",
      ts: baseTs,
      sentAt: baseTs + 80,
      state: "sent",
      attachedCount: 0,
      baselineRowIds: firstSnap.baselineRowIds,
      seenUserRowIds: firstSnap.seenUserRowIds,
      baselinePos: 1500,
    };

    let prev = stabilizeReconcileResult(
      null,
      reconcileOutgoingGated([pending], rows, "working", baseTs + 1_000, true),
    );
    let reusedCount = 0;
    const tLoop = performance.now();
    for (let sec = 2; sec <= 60; sec += 1) {
      const raw = reconcileOutgoingGated([pending], rows, "working", baseTs + sec * 1_000, true);
      const stable = stabilizeReconcileResult(prev, raw);
      if (stable === prev) reusedCount += 1;
      prev = stable;
    }
    const loopMs = performance.now() - tLoop;

    assert.equal(reusedCount, 59, "all 59 unchanged 1Hz ticks must reuse exact previous reconcile object");
    assert.equal(prev.unmatched.length, 1);
    assert.deepEqual(prev.expiredIds, []);
    assert.ok(loopMs < 60, `expected 60x 1Hz ticks on 1,500 rows < 60ms, got ${loopMs.toFixed(2)}ms`);
  });
});

// Real Headless Chromium stress E2E test with 520 historical messages.
const browserHarnessEntry = String.raw`
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { foldConvEvents } from "/src/lib/chatFold.ts";
import { reconcileOutgoingGated } from "/src/lib/chatQueueLogic.ts";
import { advanceSendKeys, segmentThread } from "/src/lib/chatThreadLedger.ts";
import {
  captureFoldedBaselineSnapshot,
  stabilizeReconcileResult,
} from "/src/lib/chatSendStability.ts";
import {
  chatQueueStore,
  pruneOutgoingSends,
  resetChatQueueForTest,
  retryFailedSend,
  sendPromptNow,
} from "/src/lib/chatQueue.ts";
import {
  clearComposerDraft,
  resetComposerDraftsForTest,
  setComposerDraftText,
} from "/src/lib/composerDrafts.ts";
import {
  recordComposerHistory,
  resetComposerHistoryForTest,
} from "/src/lib/composerHistory.ts";
import { useChatWindow } from "/src/lib/useChatWindow.ts";
import { DEMO_URL, mockApi } from "/src/lib/mock.ts";
import { settingsStore } from "/src/lib/store.ts";

const h = React.createElement;
const EMPTY_OUTGOING = [];
const EMPTY_CAPTURES = [];
const AGENT = { key: "host-e2e/hc:t1", deviceId: "host-e2e", harness: "claude", status: "idle" };
const BASE_TS = Date.now();

function buildHistoryEvents(turnPairs) {
  const out = [];
  for (let i = 0; i < turnPairs; i += 1) {
    const p1 = i * 2 + 1;
    const p2 = i * 2 + 2;
    out.push({
      id: "hist-u-" + p1,
      pos: String(p1),
      ts: BASE_TS - (turnPairs * 2 - p1) * 1000,
      kind: "user_message",
      text: "历史消息 #" + (i + 1) + "：请继续核对主路径逻辑。",
    });
    out.push({
      id: "hist-a-" + p2,
      pos: String(p2),
      ts: BASE_TS - (turnPairs * 2 - p2) * 1000,
      kind: "assistant_message",
      text: "历史回复 #" + (i + 1) + "：已完成校验。",
    });
  }
  return out;
}

const ctrl = {};

function ChatSendStressHarness() {
  const [events, setEvents] = useState(() => buildHistoryEvents(260)); // 520 historical messages
  const [draft, setDraft] = useState("");
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [agentStatus, setAgentStatus] = useState("idle");
  const outgoing = chatQueueStore.use((s) => s.outgoingByAgent[AGENT.key] ?? EMPTY_OUTGOING);
  const scrollRef = useRef(null);
  const prevReconciledRef = useRef(null);
  const sendKeysRef = useRef(null);
  const reconcileRefChanges = useRef(0);
  const segmentComputeCount = useRef(0);

  const foldedRows = useMemo(() => foldConvEvents(events, "compact"), [events]);
  const reconciled = useMemo(() => {
    const next = reconcileOutgoingGated(outgoing, foldedRows, agentStatus, nowTick, agentStatus === "working");
    const stable = stabilizeReconcileResult(prevReconciledRef.current, next);
    if (stable !== prevReconciledRef.current) {
      reconcileRefChanges.current += 1;
      prevReconciledRef.current = stable;
    }
    return stable;
  }, [outgoing, foldedRows, agentStatus, nowTick]);

  const sendKeys = useMemo(() => {
    const next = advanceSendKeys(sendKeysRef.current, "stress-thread", foldedRows, reconciled.matchedRowIdx);
    sendKeysRef.current = next;
    return next;
  }, [foldedRows, reconciled.matchedRowIdx]);

  useEffect(() => {
    const toDrop = [...reconciled.matchedIds, ...reconciled.expiredIds];
    if (toDrop.length > 0) pruneOutgoingSends(AGENT.key, toDrop, reconciled.claimedRowIds);
  }, [reconciled.matchedIds, reconciled.expiredIds, reconciled.claimedRowIds]);

  const segments = useMemo(() => {
    segmentComputeCount.current += 1;
    return segmentThread(foldedRows, reconciled, EMPTY_CAPTURES, undefined, sendKeys);
  }, [foldedRows, reconciled, sendKeys]);

  const { page, before, after } = useChatWindow(segments, "stress-thread", true, undefined, true, scrollRef);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  });

  const handleSubmit = (overrideText) => {
    const text = (overrideText ?? draft).trim();
    if (!text) return null;
    const snap = captureFoldedBaselineSnapshot(foldedRows);
    const lastEv = events[events.length - 1];
    const p = sendPromptNow(AGENT, text, [], "auto", {
      harness: AGENT.harness,
      baselineRowIds: snap.baselineRowIds,
      seenUserRowIds: snap.seenUserRowIds,
      baselineEventId: lastEv?.id,
      baselinePos: lastEv?.pos ? Number(lastEv.pos) : undefined,
    });
    recordComposerHistory(AGENT.key, text);
    clearComposerDraft(AGENT.key);
    setDraft("");
    return p;
  };

  Object.assign(ctrl, {
    setEvents,
    setDraft: (v) => { setComposerDraftText(AGENT.key, v); setDraft(v); },
    setNowTick,
    setAgentStatus,
    handleSubmit,
    getReconcileRefChanges: () => reconcileRefChanges.current,
    getOutgoingCount: () => (chatQueueStore.get().outgoingByAgent[AGENT.key] ?? []).length,
  });

  return h("div", { style: { display: "flex", flexDirection: "column", height: "100%", width: "100%" } },
    h("div", {
      ref: scrollRef,
      "data-testid": "chat-scroll",
      style: { flex: 1, overflow: "auto", padding: "12px" },
    },
      h("div", { className: "t3-chat-column" },
        page.before > 0 ? h("div", { ref: before, style: { height: page.before } }) : null,
        page.segments.map((seg) =>
          seg.kind === "rows"
            ? seg.rows.map((r) =>
                h("div", {
                  key: r.id,
                  "data-row-kind": r.kind,
                  "data-row-id": r.id,
                  style: { padding: "6px 8px", minHeight: "28px" },
                }, r.kind === "user" || r.kind === "assistant" ? r.text : r.id),
              )
            : seg.kind === "receipt"
              ? h("div", {
                  key: seg.sendKey,
                  "data-row-kind": "user",
                  "data-row-id": seg.row.id,
                  "data-receipt-key": seg.sendKey,
                  style: { padding: "6px 8px", minHeight: "28px" },
                }, seg.row.text)
              : h("div", {
                  key: seg.send.id,
                  "data-send-key": seg.send.id,
                  "data-send-state": seg.send.state,
                  className: "bubble-row user",
                  style: { padding: "8px 10px", border: "1px solid #e11d48", marginTop: "6px" },
                },
                h("div", { className: "bubble user" }, seg.send.text),
                h("div", { className: "bubble-send-meta" },
                  h("span", null, seg.send.state === "failed" ? ("发送失败：" + (seg.send.error || "")) : seg.send.state),
                  seg.send.state === "failed"
                    ? h("button", {
                        type: "button",
                        "data-retry-send": seg.send.id,
                        onClick: () => { void retryFailedSend(seg.send.id, AGENT.key); },
                      }, "重发")
                    : null,
                ),
              ),
        ),
        page.after > 0 ? h("div", { ref: after, style: { height: page.after } }) : null,
      ),
    ),
    h("div", { style: { display: "flex", gap: "8px", padding: "8px", borderTop: "1px solid #ddd" } },
      h("textarea", {
        "data-testid": "chat-composer",
        value: draft,
        onChange: (e) => { setComposerDraftText(AGENT.key, e.target.value); setDraft(e.target.value); },
      }),
      h("button", {
        type: "button",
        "data-testid": "chat-send-btn",
        onClick: () => { void handleSubmit(); },
      }, "发送"),
    ),
  );
}

const frame = () => new Promise((r) => requestAnimationFrame(r));
const paint = async () => { await frame(); await frame(); };

window.run = async () => {
  resetChatQueueForTest();
  resetComposerDraftsForTest();
  resetComposerHistoryForTest(true);
  settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });

  // Seed 20 background tabs with heavy drafts & history so any sync localStorage write would be measurable
  for (let i = 0; i < 20; i += 1) {
    setComposerDraftText("bg-tab-" + i, "background-draft-" + i + "-" + "A".repeat(4000));
    recordComposerHistory("bg-tab-" + i, "background-hist-" + i + "-" + "B".repeat(2000));
  }

  let syncStorageWritesDuringSend = 0;
  let countingStorage = false;
  const origSetItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function(k, v) {
    if (countingStorage) syncStorageWritesDuringSend += 1;
    return origSetItem.call(this, k, v);
  };

  let failNextSend = false;
  let sendRpcCalls = 0;
  let resolveSlowRpc = null;
  mockApi.call = async (_to, method) => {
    if (method === "terminal.send") {
      sendRpcCalls += 1;
      if (failNextSend) {
        failNextSend = false;
        throw new Error("hostd rpc timeout");
      }
      if (resolveSlowRpc === "HOLD") {
        return await new Promise((resolve) => {
          resolveSlowRpc = () => resolve({ ok: true, hostTs: Date.now() });
        });
      }
      return { ok: true, hostTs: Date.now() };
    }
    return { ok: true };
  };

  const root = createRoot(document.getElementById("test"));
  flushSync(() => root.render(h(ChatSendStressHarness)));
  await paint();

  const prompt1 = "/lead 请对 520 条长历史会话执行端到端排查：确认发送路径不卡顿、慢轮询阶段乐观气泡绝不消失、服务端回声后精确收敛为单条记录，并验证失败态保留重发按钮且点击重发可完整恢复正常对话链路。";
  flushSync(() => ctrl.setDraft(prompt1));
  await paint();

  // 1. Measure send hot-path latency (<50ms) while terminal.send is slow/in-flight
  resolveSlowRpc = "HOLD";
  countingStorage = true;
  const t0 = performance.now();
  let send1Promise;
  flushSync(() => {
    send1Promise = ctrl.handleSubmit();
  });
  const sendCommitMs = performance.now() - t0;
  countingStorage = false;

  const composerValAfterSend = document.querySelector('[data-testid="chat-composer"]').value;
  const bubbleAfterSend = document.querySelector("[data-send-key]");
  const bubbleRect = bubbleAfterSend ? bubbleAfterSend.getBoundingClientRect() : null;
  const bubbleVisibleImmediately = Boolean(
    bubbleAfterSend &&
    bubbleRect &&
    bubbleAfterSend.textContent.includes(prompt1) &&
    bubbleRect.height > 0 &&
    bubbleRect.top >= 0 &&
    bubbleRect.bottom <= window.innerHeight,
  );

  // Resolve slow terminal.send RPC -> transitions to state="sent"
  resolveSlowRpc();
  await send1Promise;
  await paint();

  // 2. Simulate 5 consecutive session.events refreshes across +2s..+45s WITHOUT user_message echo
  const refreshVisible = [];
  const baseRefreshNow = Date.now();
  const refChangesBeforeTicks = ctrl.getReconcileRefChanges();
  const refreshDelays = [2_000, 6_000, 10_500, 18_000, 45_000];
  for (let r = 0; r < refreshDelays.length; r += 1) {
    flushSync(() => {
      // Simulate fresh array reference from session.events poll with no new user_message yet
      ctrl.setEvents((prev) => prev.slice());
      ctrl.setNowTick(baseRefreshNow + refreshDelays[r]);
    });
    await frame();
    const el = document.querySelector("[data-send-key]");
    refreshVisible.push(Boolean(el && el.textContent.includes(prompt1)));
  }
  const refChangesDuringUnchangedTicks = ctrl.getReconcileRefChanges() - refChangesBeforeTicks;

  // 3. Deliver real host user_message echo -> seamless 1:1 convergence (exactly 1 bubble, 0 duplicate)
  flushSync(() => {
    ctrl.setEvents((prev) => [
      ...prev,
      {
        id: "echo-u-521",
        pos: "521",
        ts: Date.now(),
        kind: "user_message",
        text: prompt1,
      },
    ]);
    ctrl.setAgentStatus("working");
  });
  await paint();

  const matchingUserRowsAfterEcho = Array.from(document.querySelectorAll('[data-row-kind="user"]'))
    .filter((el) => el.textContent === prompt1).length;
  const remainingOutgoingAfterEcho = document.querySelectorAll("[data-send-key]").length;
  const storeOutgoingAfterEcho = ctrl.getOutgoingCount();

  // 4. Send second prompt with failing terminal.send RPC -> bubble stays with clickable retry button
  const prompt2 = "验证失败重发路径：切勿吞掉用户消息";
  failNextSend = true;
  resolveSlowRpc = null;
  flushSync(() => {
    ctrl.setAgentStatus("idle");
    ctrl.setDraft(prompt2);
  });
  let send2Promise;
  flushSync(() => {
    send2Promise = ctrl.handleSubmit();
  });
  await send2Promise;
  await paint();

  const failedBubble = document.querySelector('[data-send-state="failed"]');
  const retryBtn = document.querySelector("[data-retry-send]");
  const failedStatePreserved = Boolean(failedBubble && failedBubble.textContent.includes(prompt2) && retryBtn);
  const retryRect = retryBtn.getBoundingClientRect();
  const retryHitSelf = retryBtn.contains(
    document.elementFromPoint(retryRect.left + retryRect.width / 2, retryRect.top + retryRect.height / 2),
  );

  // Click retry -> recovers cleanly and converges on host echo
  retryBtn.click();
  await paint();
  const afterRetryState = document.querySelector("[data-send-key]")?.getAttribute("data-send-state");

  flushSync(() => {
    ctrl.setEvents((prev) => [
      ...prev,
      {
        id: "echo-u-522",
        pos: "522",
        ts: Date.now(),
        kind: "user_message",
        text: prompt2,
      },
    ]);
  });
  await paint();

  const matchingPrompt2AfterRetryEcho = Array.from(document.querySelectorAll('[data-row-kind="user"]'))
    .filter((el) => el.textContent === prompt2).length;
  const remainingOutgoingAfterRetryEcho = document.querySelectorAll("[data-send-key]").length;

  Storage.prototype.setItem = origSetItem;

  return {
    sendCommitMs,
    syncStorageWritesDuringSend,
    composerValAfterSend,
    bubbleVisibleImmediately,
    refreshVisible,
    refChangesDuringUnchangedTicks,
    matchingUserRowsAfterEcho,
    remainingOutgoingAfterEcho,
    storeOutgoingAfterEcho,
    failedStatePreserved,
    retryHitSelf,
    afterRetryState,
    matchingPrompt2AfterRetryEcho,
    remainingOutgoingAfterRetryEcho,
    sendRpcCalls,
  };
};
`;

test("Real Headless Chromium 520-message stress E2E: <50ms send, 5-refresh zero-vanish, 1:1 echo convergence & failed retry recovery", async (t) => {
  await runRendererProbe(
    t,
    {
      entry: browserHarnessEntry,
      entries: [
        "src/lib/chatFold.ts",
        "src/lib/chatQueue.ts",
        "src/lib/chatQueueLogic.ts",
        "src/lib/chatThreadLedger.ts",
        "src/lib/chatSendStability.ts",
        "src/lib/composerDrafts.ts",
        "src/lib/composerHistory.ts",
        "src/lib/useChatWindow.ts",
      ],
    },
    async (page) => {
      const res = await page.evalJson("window.run()");
      t.diagnostic(
        `Headless Chromium 520-msg stress: sendCommitMs=${res.sendCommitMs.toFixed(2)}ms, syncStorageWrites=${res.syncStorageWritesDuringSend}, unchangedTickChurns=${res.refChangesDuringUnchangedTicks}, refreshes=${JSON.stringify(res.refreshVisible)}`,
      );
      assert.equal(res.syncStorageWritesDuringSend, 0, "send hot path must do 0 sync localStorage writes");
      assert.ok(
        res.sendCommitMs < 50,
        `expected send-to-DOM commit < 50ms on 520-message history, got ${res.sendCommitMs.toFixed(2)}ms`,
      );
      assert.equal(res.composerValAfterSend, "", "composer must clear immediately on send");
      assert.equal(res.bubbleVisibleImmediately, true, "optimistic bubble must render immediately on send");
      assert.deepEqual(
        res.refreshVisible,
        [true, true, true, true, true],
        `optimistic bubble vanished during 5 non-echoing session.events refreshes: ${JSON.stringify(res.refreshVisible)}`,
      );
      assert.equal(
        res.refChangesDuringUnchangedTicks,
        0,
        `reconcile must preserve === identity across unchanged poll ticks, got ${res.refChangesDuringUnchangedTicks} churns`,
      );
      assert.equal(res.matchingUserRowsAfterEcho, 1, "host echo must converge to exactly 1 user row");
      assert.equal(res.remainingOutgoingAfterEcho, 0, "optimistic bubble must be pruned on echo (0 duplicate)");
      assert.equal(res.storeOutgoingAfterEcho, 0, "chatQueueStore outgoing list must clear on echo");
      assert.equal(res.failedStatePreserved, true, "failed send must stay visible with retry button");
      assert.equal(res.retryHitSelf, true, "retry button must pass elementFromPoint hit-test without occlusion");
      assert.equal(res.afterRetryState, "sent", "clicking retry must transition send back to sent");
      assert.equal(res.matchingPrompt2AfterRetryEcho, 1, "retried prompt must converge to exactly 1 user row");
      assert.equal(res.remainingOutgoingAfterRetryEcho, 0, "retried optimistic bubble must prune cleanly");
      assert.equal(res.sendRpcCalls, 3, "1 initial + 1 failed + 1 retry = 3 terminal.send calls");
      // The injected failure test intentionally triggers logger.error("[chat] deliver.failed: hostd rpc timeout").
      // Verify it is the ONLY console error (zero unexpected errors), then acknowledge it for runRendererProbe's strict check.
      assert.deepEqual(page.consoleErrors, ["[chat] deliver.failed: hostd rpc timeout"]);
      page.consoleErrors.length = 0;
    },
  );
});
