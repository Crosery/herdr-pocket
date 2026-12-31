/**
 * Permanent deterministic regression tests for v0.3.46-beta.31 P0 ChatUI underfill & H5 preview fixes:
 * 1. `underfilled_with_more` (1,500+ tool events collapsed into 1 row, 514px bottom blank void):
 *    - Sparse views (`visibleRowCount <= 3`) keep auto-filling across extended rounds (`CHAT_AUTO_FILL_MAX_ROUNDS`)
 *      until viewport fills, while enforcing deterministic termination via `CHAT_AUTO_FILL_HARD_EVENT_CAP`,
 *      max rounds, and stagnant-cursor guard.
 *    - In-flight lock (`inFlight: true`) blocks ResizeObserver / useLayoutEffect races from burning
 *      autoFill budget on no-op bailouts (the `eventCount=44` zero-fetch stall).
 * 2. H5 `buildWebSessionRowMeta` & `buildSessionRowSubtitle`: completed/normal sessions with JSON/brace
 *    previews NEVER surface `"会话遇到问题，请打开查看详情"` after `已完成`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents } from "../src/lib/chatFold.ts";
import {
  CHAT_AUTO_FILL_BUFFER_PX,
  CHAT_AUTO_FILL_BURST_PAGES,
  CHAT_AUTO_FILL_HARD_EVENT_CAP,
  CHAT_AUTO_FILL_MAX_ROUNDS,
  CHAT_AUTO_FILL_NORMAL_ROUNDS,
  evaluateChatLayoutGap,
  shouldAutoFillOlderHistory,
  shouldContinueAutoFillBurst,
} from "../src/lib/chatLayoutTelemetry.ts";
import { buildWebSessionRowMeta } from "../src/mobile/experimentalSessionsTriage.ts";
import { buildSessionRowSubtitle } from "../src/mobile/mobileSessionFilters.ts";

function makeToolEvents(count: number, startId = 1): ConvEvent[] {
  const out: ConvEvent[] = [];
  for (let i = 0; i < count; i += 1) {
    const seq = startId + i;
    out.push({
      id: `tool-${seq}`,
      pos: String(seq),
      ts: 1_770_000_000_000 + seq * 100,
      kind: "tool_call",
      tool: "read_file",
      title: `read file #${seq}`,
      detail: `src/mod-${seq}.ts`,
      status: "ok",
    } as ConvEvent);
  }
  return out;
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-1:a1",
    deviceId: "host-1",
    localId: "a1",
    harness: "claude",
    title: "Release audit",
    cwd: "/workspace/demo",
    status: "done",
    updatedAt: 1_770_000_000_000,
    ...overrides,
  } as Agent;
}

test("sparse 1,500-event 1-row collapsed session keeps auto-filling past 3 rounds until viewport fills and terminates safely", () => {
  // 1,500 consecutive tool events collapse into 1 single activity_group row
  const events = makeToolEvents(1500);
  const folded = foldConvEvents(events, "compact");
  assert.equal(folded.length, 1, "1,500 consecutive tool events fold into 1 compact row");

  const gap = evaluateChatLayoutGap({
    clientHeight: 850,
    scrollHeight: 850,
    scrollTop: 0,
    viewportBottom: 850,
    contentBottom: 336,
    hasMore: true,
    loadingOlder: false,
    stickToBottom: true,
    rowCount: folded.length,
    eventCount: events.length,
  });
  assert.equal(gap?.anomaly, "underfilled_with_more");
  assert.equal(gap?.bottomGapPx, 514);

  // Rounds 3..9 MUST remain eligible when visibleRowCount === 1 (previously stopped dead at round 3!)
  for (let round = 0; round < CHAT_AUTO_FILL_MAX_ROUNDS; round += 1) {
    assert.equal(
      shouldAutoFillOlderHistory({
        visible: true,
        activeMode: "chat",
        hasActiveSub: false,
        isPlainShellChat: false,
        initialPositioned: true,
        olderCursor: `cursor-${round}`,
        loadingOlder: false,
        inFlight: false,
        loadOlderError: false,
        clientHeight: 850,
        scrollHeight: 850,
        autoFillCount: round,
        loadedEventCount: 1500 + round * 300,
        visibleRowCount: 1,
      }),
      true,
      `sparse 1-row viewport must remain auto-fill eligible on round ${round}`,
    );
  }

  // Deterministic safety cap 1: stops at CHAT_AUTO_FILL_MAX_ROUNDS (zero infinite loop!)
  assert.equal(
    shouldAutoFillOlderHistory({
      visible: true,
      activeMode: "chat",
      hasActiveSub: false,
      isPlainShellChat: false,
      initialPositioned: true,
      olderCursor: "cursor-next",
      loadingOlder: false,
      inFlight: false,
      loadOlderError: false,
      clientHeight: 850,
      scrollHeight: 850,
      autoFillCount: CHAT_AUTO_FILL_MAX_ROUNDS,
      loadedEventCount: 3000,
      visibleRowCount: 1,
    }),
    false,
  );

  // Deterministic safety cap 2: stops at CHAT_AUTO_FILL_HARD_EVENT_CAP
  assert.equal(
    shouldAutoFillOlderHistory({
      visible: true,
      activeMode: "chat",
      hasActiveSub: false,
      isPlainShellChat: false,
      initialPositioned: true,
      olderCursor: "cursor-next",
      loadingOlder: false,
      inFlight: false,
      loadOlderError: false,
      clientHeight: 850,
      scrollHeight: 850,
      autoFillCount: 1,
      loadedEventCount: CHAT_AUTO_FILL_HARD_EVENT_CAP,
      visibleRowCount: 1,
    }),
    false,
  );

  // Normal non-sparse sessions (>= 4 rows) keep bounded CHAT_AUTO_FILL_NORMAL_ROUNDS
  assert.equal(
    shouldAutoFillOlderHistory({
      visible: true,
      activeMode: "chat",
      hasActiveSub: false,
      isPlainShellChat: false,
      initialPositioned: true,
      olderCursor: "cursor-next",
      loadingOlder: false,
      inFlight: false,
      loadOlderError: false,
      clientHeight: 850,
      scrollHeight: 850,
      autoFillCount: CHAT_AUTO_FILL_NORMAL_ROUNDS,
      loadedEventCount: 400,
      visibleRowCount: 6,
    }),
    false,
  );
});

test("inFlight lock blocks budget-burn races (44-event stall) and burst stepper stops on stagnant cursor or filled viewport", () => {
  // Exact 44-event race repro: ResizeObserver fires while fetch holds inFlight lock before React updates loadingOlder
  assert.equal(
    shouldAutoFillOlderHistory({
      visible: true,
      activeMode: "chat",
      hasActiveSub: false,
      isPlainShellChat: false,
      initialPositioned: true,
      olderCursor: "pos-44",
      loadingOlder: false,
      inFlight: true,
      loadOlderError: false,
      clientHeight: 850,
      scrollHeight: 850,
      autoFillCount: 0,
      loadedEventCount: 44,
      visibleRowCount: 1,
    }),
    false,
  );

  // Burst stepper continues when cursor advances, sparse rows < 10, and viewport is still underfilled
  assert.equal(
    shouldContinueAutoFillBurst({
      isAutoFill: true,
      nextCursor: "pos-900",
      prevCursor: "pos-1200",
      loadedPages: 2,
      maxBurstPages: CHAT_AUTO_FILL_BURST_PAGES,
      accumulatedFoldedRows: 1,
      totalEventCount: 1500,
      viewportFilled: false,
    }),
    true,
  );

  // Stops immediately on stagnant cursor (infinite-loop guard!)
  assert.equal(
    shouldContinueAutoFillBurst({
      isAutoFill: true,
      nextCursor: "pos-1200",
      prevCursor: "pos-1200",
      loadedPages: 1,
      maxBurstPages: CHAT_AUTO_FILL_BURST_PAGES,
      accumulatedFoldedRows: 1,
      totalEventCount: 300,
      viewportFilled: false,
    }),
    false,
  );

  // Stops immediately once DOM viewport is filled beyond CHAT_AUTO_FILL_BUFFER_PX
  assert.equal(
    shouldContinueAutoFillBurst({
      isAutoFill: true,
      nextCursor: "pos-900",
      prevCursor: "pos-1200",
      loadedPages: 1,
      maxBurstPages: CHAT_AUTO_FILL_BURST_PAGES,
      accumulatedFoldedRows: 2,
      totalEventCount: 600,
      viewportFilled: 850 + CHAT_AUTO_FILL_BUFFER_PX + 10 > 850 + CHAT_AUTO_FILL_BUFFER_PX,
    }),
    false,
  );
});

test("H5 session rows never splice spurious error copy onto completed or working sessions with JSON previews", () => {
  const jsonPreviews = [
    '{"status":"ok","items":12}',
    '["alpha","beta"]',
    "Result payload: {",
  ];
  for (const preview of jsonPreviews) {
    const doneAgent = makeAgent({ status: "done", errored: false, preview });
    const meta = buildWebSessionRowMeta(doneAgent, {
      online: true,
      hostName: "MacBook",
      inNeedsYouSection: false,
    });
    assert.equal(meta.statusKey, "done");
    assert.equal(meta.plainSub.includes("会话遇到问题"), false, `plainSub leaked error on done preview=${preview}`);
    assert.equal(meta.statusTrailingOrigin.includes("会话遇到问题"), false);
    assert.equal(meta.ariaLabel.includes("会话遇到问题"), false);

    const subtitle = buildSessionRowSubtitle(doneAgent, {
      showSpace: true,
      hostName: "MacBook",
      statusWord: "已完成",
      includePreview: true,
    });
    assert.equal(subtitle.includes("会话遇到问题"), false, `subtitle leaked error on done preview=${preview}`);
  }

  // Repro #144 P1 #2: completed JSON previews containing network/timeout/rate-limit keywords
  // must NEVER display any synthesized transport-error copy on H5/HarmonyOS.
  const doneNetworkJson = makeAgent({
    status: "done",
    errored: false,
    preview: '{"summary": "fixed network timeout retry"}',
  });
  const netMeta = buildWebSessionRowMeta(doneNetworkJson, {
    online: true,
    hostName: "Mac",
    inNeedsYouSection: false,
  });
  assert.equal(netMeta.statusWord, "已完成");
  assert.equal(netMeta.plainSub.includes("连接失败"), false);
  assert.equal(netMeta.plainSub.includes("服务暂时不可用"), false);
  assert.equal(netMeta.plainSub.includes("请求过于频繁"), false);
  const netSub = buildSessionRowSubtitle(doneNetworkJson, {
    showSpace: true,
    hostName: "Mac",
    statusWord: "已完成",
    includePreview: true,
  });
  assert.equal(netSub.includes("连接失败"), false);
  assert.equal(netSub.includes("会话遇到问题"), false);

  const doneTruncated429 = makeAgent({
    status: "done",
    errored: false,
    preview: '{"note": "verified 429 rate_limit backoff',
  });
  const rlMeta = buildWebSessionRowMeta(doneTruncated429, {
    online: true,
    hostName: "Mac",
    inNeedsYouSection: false,
  });
  assert.equal(rlMeta.plainSub.includes("请求过于频繁"), false);
  assert.equal(rlMeta.plainSub.includes("会话遇到问题"), false);

  // Genuine errored session keeps clear error semantics
  const errAgent = makeAgent({
    status: "idle",
    errored: true,
    preview: '{"error":"rate_limit_exceeded"}',
  });
  const errMeta = buildWebSessionRowMeta(errAgent, {
    online: true,
    hostName: "MacBook",
    inNeedsYouSection: false,
  });
  assert.equal(errMeta.statusKey, "error");
  assert.equal(errMeta.semanticHead, "出错了");
});
