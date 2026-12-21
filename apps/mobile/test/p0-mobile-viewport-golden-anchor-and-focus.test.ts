/**
 * Permanent P0 regression & real-browser geometry suite for the Mobile Golden Reading Viewport:
 * 1. Pure state machine unit & boundary tests (`apps/mobile/src/lib/chatViewportAnchor.ts`).
 * 2. Extreme stress tests: 500-frame streaming growth (0px prompt drift), 1-msg short vs
 *    200-msg long history parity, 50 rapid consecutive sends, soft-keyboard dismissal resize,
 *    frozen-spacer manual-drag yield (0px finger-touch jump & 0 scroll hijack), Thinking -> Bubble
 *    0px transition rebound, pending -> canonical echo handoff to 0px spacer contraction, and
 *    200-trial seeded property-based fuzzing.
 * 3. Source wiring verification across `(tabs)/index.tsx`, `components/chat.tsx`, and
 *    protected `components/detail.tsx` compatibility.
 * 4. Real Headless Chrome `390x844` mobile viewport DOM geometry acceptance test loading the
 *    live `chatViewportAnchor.ts` module over localhost HTTP + CDP (with `--mute-audio`, full
 *    process exit wait, connection/pipe drain, and retried temp-profile cleanup).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";

import {
  GOLDEN_TOP_BREATHING_PX,
  MAX_TRACKED_TURN_HEIGHT_ENTRIES,
  VIEWPORT_HEIGHT_EPSILON_PX,
  activateViewportAnchorForTurn,
  clearViewportAnchor,
  computeMeasuredTurnHeight,
  computeViewportAnchorMetrics,
  createChatViewportAnchorState,
  createViewportDragReleaseProps,
  findEchoedCanonicalIdForPendingSend,
  markUserScrolledAway,
  recordBoundedItemHeight,
  resolveChronologicalActiveTurnKeys,
  resolveInvertedActiveTurnKeys,
  resolveInvertedTurnAnchorRow,
  updateActiveTurnHeight,
  updateViewportHeight,
} from "../src/lib/chatViewportAnchor.ts";

interface NodeFsApi {
  existsSync: (p: string) => boolean;
  mkdirSync: (p: string, opts?: { recursive?: boolean }) => void;
  mkdtempSync: (prefix: string) => string;
  readFileSync: (p: string | URL, enc: "utf8") => string;
  rmSync: (
    p: string,
    opts?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number },
  ) => void;
  writeFileSync: (p: string, data: Uint8Array | string) => void;
}
interface NodePathApi {
  dirname: (p: string) => string;
  join: (...parts: string[]) => string;
  resolve: (...parts: string[]) => string;
}
interface NodeOsApi {
  tmpdir: () => string;
}
interface NodeUrlApi {
  fileURLToPath: (u: string | URL) => string;
}
interface NodeModuleApi {
  stripTypeScriptTypes: (code: string, opts?: { mode?: "strip" | "transform" }) => string;
}
interface NodeStreamPipe {
  resume?: () => void;
  removeAllListeners?: () => void;
  destroy?: () => void;
  on?: (ev: "data", cb: (chunk: Uint8Array) => void) => void;
}
interface NodeChildProc {
  pid?: number;
  exitCode: number | null;
  signalCode: string | null;
  stdout: NodeStreamPipe | null;
  stderr: NodeStreamPipe | null;
  once: (ev: "exit", cb: (code: number | null) => void) => void;
  kill: (signal?: string) => boolean;
  unref?: () => void;
}
interface NodeChildProcessApi {
  spawn: (cmd: string, args: string[], opts: { stdio: [string, string, string] }) => NodeChildProc;
  spawnSync: (cmd: string, args: string[], opts?: { stdio?: string }) => { status: number | null };
}
interface NodeHttpReq {
  url?: string;
}
interface NodeHttpRes {
  writeHead: (status: number, headers?: Record<string, string>) => NodeHttpRes;
  end: (body?: string) => void;
}
interface NodeHttpServer {
  listen: (port: number, host: string, cb: () => void) => void;
  address: () => { port: number } | string | null;
  closeAllConnections?: () => void;
  close: () => void;
}
interface NodeHttpApi {
  createServer: (handler: (req: NodeHttpReq, res: NodeHttpRes) => void) => NodeHttpServer;
}

const childProcessSpec = "node:child_process";
const fsSpec = "node:fs";
const httpSpec = "node:http";
const modSpec = "node:module";
const osSpec = "node:os";
const pathSpec = "node:path";
const urlSpec = "node:url";

const { spawn, spawnSync } = (await import(childProcessSpec)) as NodeChildProcessApi;
const fs = (await import(fsSpec)) as NodeFsApi;
const { createServer } = (await import(httpSpec)) as NodeHttpApi;
const { stripTypeScriptTypes } = (await import(modSpec)) as NodeModuleApi;
const { tmpdir } = (await import(osSpec)) as NodeOsApi;
const path = (await import(pathSpec)) as NodePathApi;
const { fileURLToPath } = (await import(urlSpec)) as NodeUrlApi;

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const MOBILE_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const textDecoder = new TextDecoder();

function readMobileFile(relPath: string): string {
  return fs.readFileSync(path.join(MOBILE_ROOT, relPath), "utf8");
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function makeSeededPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function findSystemChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((x): x is string => Boolean(x));
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. Pure State Machine Unit, Edge-Case & QA Regression Invariants
// ---------------------------------------------------------------------------

describe("P0 Mobile Golden Reading Viewport: chatViewportAnchor pure state machine", () => {
  test("named constants are well-defined and idle/unmeasured states never create negative or frame-0 overshoot spacers", () => {
    assert.ok(GOLDEN_TOP_BREATHING_PX > 0 && Number.isFinite(GOLDEN_TOP_BREATHING_PX));
    assert.ok(VIEWPORT_HEIGHT_EPSILON_PX > 0 && VIEWPORT_HEIGHT_EPSILON_PX <= 1);
    assert.ok(MAX_TRACKED_TURN_HEIGHT_ENTRIES >= 32);

    // Idle state (cold open before user sends anything)
    const idle = createChatViewportAnchorState({ viewportHeight: 680, baseBottomInsetPx: 12 });
    const idleMetrics = computeViewportAnchorMetrics(idle);
    assert.equal(idleMetrics.activeAnchorActive, false);
    assert.equal(idleMetrics.shouldPinToAnchor, false);
    assert.equal(idleMetrics.bottomSpacerHeight, 0);
    assert.equal(idleMetrics.turnOverflowsViewport, false);
    assert.equal(idle.frozenSpacerHeight, null);

    // Adversarial inputs must sanitize cleanly without NaN / negative leaks
    const bad = createChatViewportAnchorState({
      viewportHeight: Number.NaN,
      topBreathingPx: -40,
      baseBottomInsetPx: Number.POSITIVE_INFINITY,
    });
    assert.equal(bad.viewportHeight, 0);
    assert.equal(bad.topBreathingPx, 0);
    assert.equal(bad.baseBottomInsetPx, 0);
    assert.equal(activateViewportAnchorForTurn(bad, "   "), bad, "blank turnId is a no-op");

    // Newly activated turn BEFORE first onLayout (`activeTurnHeight === 0`):
    // pins scroll to newest edge (`shouldPinToAnchor=true`) while waiting for real onLayout (`bottomSpacerHeight=0`)
    const activated = activateViewportAnchorForTurn(idle, "turn-1");
    assert.equal(activated.activeTurnId, "turn-1");
    assert.equal(activated.sendEpoch, 1);
    const frame0 = computeViewportAnchorMetrics(activated);
    assert.equal(frame0.shouldPinToAnchor, true);
    assert.equal(frame0.activeAnchorActive, false);
    assert.equal(frame0.bottomSpacerHeight, 0);

    // First real onLayout arrives (user bubble = 56px) -> exact golden formula
    const measured = updateActiveTurnHeight(activated, 56);
    const m1 = computeViewportAnchorMetrics(measured);
    assert.equal(m1.activeAnchorActive, true);
    assert.equal(m1.bottomSpacerHeight, 680 - 56 - GOLDEN_TOP_BREATHING_PX - 12);
    assert.equal(m1.projectedUserBubbleTopY, GOLDEN_TOP_BREATHING_PX);
    assert.equal(m1.turnOverflowsViewport, false);

    // Reference identity preserved across sub-epsilon DPR jitter
    assert.equal(
      updateActiveTurnHeight(measured, 56 + VIEWPORT_HEIGHT_EPSILON_PX * 0.4),
      measured,
      "sub-epsilon turn height jitter must not allocate a new state object",
    );
    assert.equal(
      updateViewportHeight(measured, 680 + VIEWPORT_HEIGHT_EPSILON_PX * 0.4, 12),
      measured,
      "sub-epsilon viewport jitter must not allocate a new state object",
    );

    // Clearing anchor collapses spacer & frozenSpacerHeight cleanly while preserving viewport dimensions
    const cleared = clearViewportAnchor(measured);
    assert.equal(cleared.activeTurnId, null);
    assert.equal(cleared.frozenSpacerHeight, null);
    assert.equal(cleared.viewportHeight, 680);
    assert.equal(computeViewportAnchorMetrics(cleared).bottomSpacerHeight, 0);
    assert.equal(clearViewportAnchor(cleared), cleared, "idempotent clear preserves reference");
  });

  test("500-frame progressive streaming growth maintains strictly 0px user-prompt top drift and smoothly clamps at 0 on overflow", () => {
    const viewportHeight = 680;
    const baseBottomInsetPx = 12;
    const availableHeight = viewportHeight - GOLDEN_TOP_BREATHING_PX - baseBottomInsetPx;
    const initialUserBubbleHeight = 56;

    let state = createChatViewportAnchorState({ viewportHeight, baseBottomInsetPx });
    state = activateViewportAnchorForTurn(state, "turn-stream-500", initialUserBubbleHeight);
    let prevMetrics = computeViewportAnchorMetrics(state);
    assert.equal(prevMetrics.projectedUserBubbleTopY, GOLDEN_TOP_BREATHING_PX);

    let fittingFrames = 0;
    let overflowFrames = 0;
    let currentHeight = initialUserBubbleHeight;
    const stepDelta = 2.4;

    for (let frame = 1; frame <= 500; frame += 1) {
      currentHeight += stepDelta;
      state = updateActiveTurnHeight(state, currentHeight);
      const metrics = computeViewportAnchorMetrics(state);

      assert.ok(metrics.bottomSpacerHeight >= 0, `frame ${frame}: bottomSpacerHeight must never be negative`);
      assert.ok(Number.isFinite(metrics.bottomSpacerHeight), `frame ${frame}: bottomSpacerHeight must be finite`);

      if (currentHeight <= availableHeight) {
        fittingFrames += 1;
        assert.equal(metrics.turnOverflowsViewport, false);
        assert.equal(
          Math.abs(metrics.projectedUserBubbleTopY - GOLDEN_TOP_BREATHING_PX),
          0,
          `frame ${frame}: user bubble top drifted from ${GOLDEN_TOP_BREATHING_PX} to ${metrics.projectedUserBubbleTopY}`,
        );
        const spacerShrink = prevMetrics.bottomSpacerHeight - metrics.bottomSpacerHeight;
        assert.ok(
          Math.abs(spacerShrink - stepDelta) < 1e-9,
          `frame ${frame}: expected spacer shrink ${stepDelta}, got ${spacerShrink}`,
        );
      } else {
        overflowFrames += 1;
        assert.equal(metrics.bottomSpacerHeight, 0, `frame ${frame}: overflow must clamp bottomSpacerHeight to 0`);
        assert.equal(metrics.turnOverflowsViewport, true);
        assert.ok(metrics.projectedUserBubbleTopY < GOLDEN_TOP_BREATHING_PX);
      }
      prevMetrics = metrics;
    }

    assert.ok(fittingFrames > 200, `expected >200 fitting streaming frames, got ${fittingFrames}`);
    assert.ok(overflowFrames > 200, `expected >200 overflow streaming frames, got ${overflowFrames}`);
  });

  test("1-message short history and 200-message long history both anchor at exact golden top reading position", () => {
    const viewportHeight = 660;
    const rowGapPx = 12;

    // Case A: Brand-new 1-message conversation (only the user bubble + thinking indicator)
    const shortKeys = ["u-1"];
    const shortHeights = new Map<string, number>();
    assert.equal(recordBoundedItemHeight(shortHeights, "u-1", 58), true);
    const shortTurnKeys = resolveChronologicalActiveTurnKeys(shortKeys, "u-1");
    assert.deepEqual(shortTurnKeys, ["u-1"]);
    const shortTurnHeight = computeMeasuredTurnHeight({
      activeTurnKeys: shortTurnKeys,
      heightsByKey: shortHeights,
      rowGapPx,
      trailingIndicatorHeight: 44,
    });
    assert.equal(shortTurnHeight, 102);

    const shortState = activateViewportAnchorForTurn(
      createChatViewportAnchorState({ viewportHeight, baseBottomInsetPx: 12 }),
      "u-1",
      shortTurnHeight,
    );
    const shortMetrics = computeViewportAnchorMetrics(shortState);
    assert.equal(shortMetrics.projectedUserBubbleTopY, GOLDEN_TOP_BREATHING_PX);
    assert.ok(shortMetrics.bottomSpacerHeight > 400);

    // Case B: 200-message long history (chronological AND inverted list resolution)
    const longChronoKeys: string[] = [];
    const longHeights = new Map<string, number>();
    for (let i = 1; i <= 200; i += 1) {
      const k = `hist-${i}`;
      longChronoKeys.push(k);
      recordBoundedItemHeight(longHeights, k, 64 + (i % 5) * 14);
    }
    assert.ok(
      longHeights.size <= MAX_TRACKED_TURN_HEIGHT_ENTRIES,
      `rolling height map must stay bounded at <= ${MAX_TRACKED_TURN_HEIGHT_ENTRIES}`,
    );

    longChronoKeys.push("u-201", "a-201");
    recordBoundedItemHeight(longHeights, "u-201", 58);
    recordBoundedItemHeight(longHeights, "a-201", 92);

    const chronoTurn = resolveChronologicalActiveTurnKeys(longChronoKeys, "u-201");
    assert.deepEqual(chronoTurn, ["u-201", "a-201"]);
    const invertedKeys = [...longChronoKeys].reverse();
    const invertedTurn = resolveInvertedActiveTurnKeys(invertedKeys, "u-201");
    assert.deepEqual(invertedTurn, ["a-201", "u-201"]);

    const longTurnHeight = computeMeasuredTurnHeight({
      activeTurnKeys: chronoTurn,
      heightsByKey: longHeights,
      rowGapPx,
    });
    assert.equal(longTurnHeight, 58 + 92 + rowGapPx);

    const longState = activateViewportAnchorForTurn(
      createChatViewportAnchorState({ viewportHeight, baseBottomInsetPx: 12 }),
      "u-201",
      longTurnHeight,
    );
    const longMetrics = computeViewportAnchorMetrics(longState);
    assert.equal(longMetrics.projectedUserBubbleTopY, GOLDEN_TOP_BREATHING_PX);
    assert.equal(longMetrics.projectedUserBubbleTopY, shortMetrics.projectedUserBubbleTopY);
  });

  test("[P1-1] manual drag freezes bottomSpacerHeight (0px touch-start jump) while yielding auto-pin, and resets on next send or clear", () => {
    // 1. Soft keyboard starts open (viewport=340px), then dismisses smoothly to 680px
    let state = createChatViewportAnchorState({ viewportHeight: 340, baseBottomInsetPx: 12 });
    state = activateViewportAnchorForTurn(state, "u-kb", 60);
    assert.equal(computeViewportAnchorMetrics(state).projectedUserBubbleTopY, GOLDEN_TOP_BREATHING_PX);
    assert.equal(computeViewportAnchorMetrics(state).bottomSpacerHeight, 340 - 60 - GOLDEN_TOP_BREATHING_PX - 12);

    for (const nextVp of [410, 500, 610, 680]) {
      state = updateViewportHeight(state, nextVp, 12);
      const m = computeViewportAnchorMetrics(state);
      assert.equal(m.projectedUserBubbleTopY, GOLDEN_TOP_BREATHING_PX);
      assert.equal(m.bottomSpacerHeight, nextVp - 60 - GOLDEN_TOP_BREATHING_PX - 12);
    }

    const preDragSpacer = computeViewportAnchorMetrics(state).bottomSpacerHeight;
    assert.equal(preDragSpacer, 680 - 60 - GOLDEN_TOP_BREATHING_PX - 12);
    assert.ok(preDragSpacer > 500, "expected substantial spacer before drag to verify 0px collapse");

    // 2. Manual user drag via `createViewportDragReleaseProps` yields auto-pin AND freezes spacer (0px jump under finger!)
    let released = false;
    const dragProps = createViewportDragReleaseProps(() => {
      released = true;
      state = markUserScrolledAway(state);
    });
    assert.equal(typeof dragProps.onScrollBeginDrag, "function");
    dragProps.onScrollBeginDrag();
    assert.equal(released, true);
    assert.equal(state.userScrolledAway, true);
    assert.equal(state.frozenSpacerHeight, preDragSpacer);

    const afterDragMetrics = computeViewportAnchorMetrics(state);
    assert.equal(afterDragMetrics.activeAnchorActive, false);
    assert.equal(afterDragMetrics.shouldPinToAnchor, false);
    assert.equal(
      afterDragMetrics.bottomSpacerHeight,
      preDragSpacer,
      "markUserScrolledAway must freeze bottomSpacerHeight so the inverted list has 0px jump under the finger",
    );

    // 100 more streaming growth updates & viewport resizes MUST keep frozen spacer & NEVER hijack scroll back!
    for (let i = 1; i <= 100; i += 1) {
      state = updateActiveTurnHeight(state, 60 + i * 5);
      state = updateViewportHeight(state, 680 + (i % 3) * 10);
      const m = computeViewportAnchorMetrics(state);
      assert.equal(state.userScrolledAway, true);
      assert.equal(m.activeAnchorActive, false);
      assert.equal(m.shouldPinToAnchor, false);
      assert.equal(m.bottomSpacerHeight, preDragSpacer, "frozen spacer must remain completely stable while user reads history");
    }

    // Clearing thread collapses frozen spacer back to 0 cleanly
    const clearedAfterDrag = clearViewportAnchor(state);
    assert.equal(clearedAfterDrag.frozenSpacerHeight, null);
    assert.equal(computeViewportAnchorMetrics(clearedAfterDrag).bottomSpacerHeight, 0);

    // 3. 50 rapid consecutive sends unfreeze & immediately switch anchor to the latest turn
    for (let k = 1; k <= 50; k += 1) {
      const prevEpoch = state.sendEpoch;
      state = activateViewportAnchorForTurn(state, `rapid-${k}`, 52 + (k % 4) * 8);
      assert.equal(state.activeTurnId, `rapid-${k}`);
      assert.equal(state.sendEpoch, prevEpoch + 1);
      assert.equal(state.userScrolledAway, false);
      assert.equal(state.frozenSpacerHeight, null);
      const m = computeViewportAnchorMetrics(state);
      assert.equal(m.activeAnchorActive, true);
      assert.equal(m.projectedUserBubbleTopY, GOLDEN_TOP_BREATHING_PX);
    }
  });

  test("[P1-2] chat.tsx pending -> echoed -> post-drop canonical user row handoff keeps shrinking spacer to 0 across streaming", () => {
    const viewportHeight = 720;
    const baseBottomInsetPx = 82;
    const baselineUserIds = new Set<string>(["ev-old-1", "ev-old-2"]);

    let anchorState = createChatViewportAnchorState({ viewportHeight, baseBottomInsetPx });
    anchorState = activateViewportAnchorForTurn(anchorState, "pending-send-1");
    let capturedCanonicalId: string | null = null;

    // Step 1: Optimistic pending row sits at inverted index 1 (index 0 is EndRow)
    const rowsPending = [
      { id: "\u0000end", type: "end" },
      { id: "pending-send-1", type: "pending" },
      { id: "ev-old-2", type: "user" },
      { id: "ev-old-1", type: "user" },
    ];
    const r1 = resolveInvertedTurnAnchorRow({
      rows: rowsPending,
      startIndex: 1,
      activeTurnId: anchorState.activeTurnId,
      resolvedCanonicalId: capturedCanonicalId,
      echoedCanonicalId: null,
      baselineUserIds,
    });
    assert.equal(r1.index, 1);
    anchorState = updateActiveTurnHeight(anchorState, 56);
    const initialSpacer = computeViewportAnchorMetrics(anchorState).bottomSpacerHeight;
    assert.equal(initialSpacer, viewportHeight - baseBottomInsetPx - GOLDEN_TOP_BREATHING_PX - 56);

    // Step 2: Host echoes canonical user event via `sends.echoes` (row carries `id: pending-send-1, eventId: ev-new-3`)
    const echoes = new Map<string, { id: string }>([["ev-new-3", { id: "pending-send-1" }]]);
    const echoedCanonical = findEchoedCanonicalIdForPendingSend(echoes, anchorState.activeTurnId);
    assert.equal(echoedCanonical, "ev-new-3");
    const rowsEchoed = [
      { id: "\u0000end", type: "end" },
      { id: "a-new-3", type: "assistant" },
      { id: "pending-send-1", type: "user", eventId: "ev-new-3" },
      { id: "ev-old-2", type: "user" },
    ];
    const r2 = resolveInvertedTurnAnchorRow({
      rows: rowsEchoed,
      startIndex: 1,
      activeTurnId: anchorState.activeTurnId,
      resolvedCanonicalId: capturedCanonicalId,
      echoedCanonicalId: echoedCanonical,
      baselineUserIds,
    });
    assert.equal(r2.index, 2);
    assert.equal(r2.canonicalId, "ev-new-3");
    capturedCanonicalId = r2.canonicalId;

    // Step 3: `sends.drop` deletes `pending-send-1` from `usePending` and `sends.echoes` becomes empty!
    // Row reverts to `{ id: "ev-new-3", type: "user" }` with NO `eventId` and NO `pending-send-1`!
    const rowsPostDrop = [
      { id: "\u0000end", type: "end" },
      { id: "a-new-3", type: "assistant" },
      { id: "ev-new-3", type: "user" },
      { id: "ev-old-2", type: "user" },
    ];
    for (let step = 1; step <= 20; step += 1) {
      const rStep = resolveInvertedTurnAnchorRow({
        rows: rowsPostDrop,
        startIndex: 1,
        activeTurnId: anchorState.activeTurnId,
        resolvedCanonicalId: capturedCanonicalId,
        echoedCanonicalId: null,
        baselineUserIds,
      });
      assert.equal(rStep.index, 2, `step ${step}: must remain locked onto canonical user row ev-new-3 after pending drop`);
      // Assistant reply grows 40px per step until full viewport exceeded
      anchorState = updateActiveTurnHeight(anchorState, 56 + 12 + step * 40);
    }
    const finalMetrics = computeViewportAnchorMetrics(anchorState);
    assert.equal(finalMetrics.bottomSpacerHeight, 0, "spacer must smoothly contract all the way to 0 after echo handoff");
    assert.equal(finalMetrics.turnOverflowsViewport, true);

    // Step 4: Fast-replace scenario where `pending` disappears & `echoes` is empty BEFORE any tick saw `eventId`:
    // Deterministic `baselineUserIds` watermark resolves the new canonical user row cleanly!
    const fastBaseline = new Set<string>(["ev-old-1", "ev-old-2", "ev-new-3"]);
    const rowsFastReplaced = [
      { id: "\u0000end", type: "end" },
      { id: "a-fast-4", type: "assistant" },
      { id: "ev-fast-4", type: "user" },
      { id: "ev-new-3", type: "user" },
      { id: "ev-old-2", type: "user" },
    ];
    const rFast = resolveInvertedTurnAnchorRow({
      rows: rowsFastReplaced,
      startIndex: 1,
      activeTurnId: "pending-send-2",
      resolvedCanonicalId: null,
      echoedCanonicalId: null,
      baselineUserIds: fastBaseline,
    });
    assert.equal(rFast.index, 2);
    assert.equal(rFast.canonicalId, "ev-fast-4");

    // Step 5: Failed send dropped with NO new canonical user row must return -1 (never false-match baseline rows!)
    const rFailed = resolveInvertedTurnAnchorRow({
      rows: [
        { id: "\u0000end", type: "end" },
        { id: "ev-new-3", type: "user" },
        { id: "ev-old-2", type: "user" },
      ],
      startIndex: 1,
      activeTurnId: "pending-failed-99",
      resolvedCanonicalId: null,
      echoedCanonicalId: null,
      baselineUserIds: fastBaseline,
    });
    assert.equal(rFailed.index, -1);
  });

  test("[P2-1] Thinking -> Bubble first-frame handoff preserves thinkingHeight floor (0px upward spacer bounce)", () => {
    const viewportHeight = 660;
    const baseBottomInsetPx = 12;
    const rowGapPx = 12;
    const heights = new Map<string, number>([["u-1", 56]]);
    const thinkingHeight = 44;

    // Frame N: standalone Thinking indicator visible (`activeTurnKeys = ["u-1"]`)
    const turnHeightFrameN = computeMeasuredTurnHeight({
      activeTurnKeys: ["u-1"],
      heightsByKey: heights,
      rowGapPx,
      trailingIndicatorHeight: thinkingHeight,
      pendingTransitionFloorHeight: thinkingHeight,
    });
    assert.equal(turnHeightFrameN, 100);
    let state = activateViewportAnchorForTurn(
      createChatViewportAnchorState({ viewportHeight, baseBottomInsetPx }),
      "u-1",
      turnHeightFrameN,
    );
    const spacerFrameN = computeViewportAnchorMetrics(state).bottomSpacerHeight;
    assert.equal(spacerFrameN, 660 - 100 - GOLDEN_TOP_BREATHING_PX - 12);

    // Frame N+1: assistant bubble "a-1" mounts (`showStandaloneThinking -> false`),
    // `a-1` has NOT fired `onLayout` yet -> transition floor preserves exact 100px -> 0px upward bounce!
    const turnHeightFrameN1 = computeMeasuredTurnHeight({
      activeTurnKeys: ["u-1", "a-1"],
      heightsByKey: heights,
      rowGapPx,
      trailingIndicatorHeight: 0,
      pendingTransitionFloorHeight: thinkingHeight,
    });
    assert.equal(turnHeightFrameN1, 100, "first-frame Thinking -> Bubble handoff must not drop below thinkingHeight");
    state = updateActiveTurnHeight(state, turnHeightFrameN1);
    const spacerFrameN1 = computeViewportAnchorMetrics(state).bottomSpacerHeight;
    assert.equal(spacerFrameN1, spacerFrameN, "bottomSpacerHeight must have 0px upward rebound on Thinking -> Bubble frame");

    // Frame N+2: "a-1" reports real onLayout height (52px) -> spacer contracts smoothly downward (never rebounds up)
    recordBoundedItemHeight(heights, "a-1", 52);
    const turnHeightFrameN2 = computeMeasuredTurnHeight({
      activeTurnKeys: ["u-1", "a-1"],
      heightsByKey: heights,
      rowGapPx,
      trailingIndicatorHeight: 0,
      pendingTransitionFloorHeight: thinkingHeight,
    });
    assert.equal(turnHeightFrameN2, 56 + 12 + 52);
    state = updateActiveTurnHeight(state, turnHeightFrameN2);
    const spacerFrameN2 = computeViewportAnchorMetrics(state).bottomSpacerHeight;
    assert.ok(spacerFrameN2 < spacerFrameN1, "spacer must contract monotonically once bubble measures");
    assert.equal(computeViewportAnchorMetrics(state).projectedUserBubbleTopY, GOLDEN_TOP_BREATHING_PX);
  });

  test("seeded 200-trial property-based fuzzing validates universal viewport anchor & frozen-spacer invariants", () => {
    const rand = makeSeededPrng(0x20260346);
    for (let trial = 0; trial < 200; trial += 1) {
      const vp = Math.round(240 + rand() * 960);
      const top = Math.round(rand() * 48);
      const inset = Math.round(rand() * 120);
      const turnH = Math.round(1 + rand() * 1600);
      const scrolledAway = rand() < 0.25;

      let s = createChatViewportAnchorState({
        viewportHeight: vp,
        topBreathingPx: top,
        baseBottomInsetPx: inset,
      });
      s = activateViewportAnchorForTurn(s, `pbt-${trial}`, turnH);
      const preDragSpacer = computeViewportAnchorMetrics(s).bottomSpacerHeight;
      if (scrolledAway) s = markUserScrolledAway(s);

      const m = computeViewportAnchorMetrics(s);
      assert.ok(m.bottomSpacerHeight >= 0 && Number.isFinite(m.bottomSpacerHeight));

      if (scrolledAway) {
        assert.equal(m.activeAnchorActive, false);
        assert.equal(m.shouldPinToAnchor, false);
        assert.equal(m.bottomSpacerHeight, preDragSpacer, "frozen spacer must match exact pre-drag height");
        assert.equal(computeViewportAnchorMetrics(clearViewportAnchor(s)).bottomSpacerHeight, 0);
      } else {
        assert.equal(m.activeAnchorActive, true);
        assert.equal(m.shouldPinToAnchor, true);
        const avail = Math.max(0, vp - top - inset);
        if (turnH <= avail) {
          assert.equal(m.turnOverflowsViewport, false);
          assert.equal(m.bottomSpacerHeight, avail - turnH);
          assert.equal(m.projectedUserBubbleTopY, vp - inset - m.bottomSpacerHeight - turnH);
          if (vp >= top + inset) {
            assert.equal(m.projectedUserBubbleTopY, top);
          }
        } else {
          assert.equal(m.turnOverflowsViewport, true);
          assert.equal(m.bottomSpacerHeight, 0);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Source Wiring & Protected-Constraint Contract Verification
// ---------------------------------------------------------------------------

describe("P0 Mobile Golden Reading Viewport: source wiring across index.tsx, chat.tsx, and detail.tsx", () => {
  test("(tabs)/index.tsx blurs input on send (dismissing soft keyboard), wires chatViewportAnchor + transition floor, and preserves protected contracts", () => {
    const indexSrc = readMobileFile("src/app/(tabs)/index.tsx");

    // Wires chatViewportAnchor state machine & real onLayout measurements
    assert.match(indexSrc, /from "\.\.\/\.\.\/lib\/chatViewportAnchor"/);
    assert.match(indexSrc, /createChatViewportAnchorState\(/);
    assert.match(indexSrc, /activateViewportAnchorForTurn\(/);
    assert.match(indexSrc, /computeViewportAnchorMetrics\(/);
    assert.match(indexSrc, /computeMeasuredTurnHeight\(/);
    assert.match(indexSrc, /pendingTransitionFloorHeight:\s*thinkingHeightRef\.current/);
    assert.match(indexSrc, /updateViewportHeight\(/);
    assert.match(indexSrc, /updateActiveTurnHeight\(/);
    assert.match(indexSrc, /markUserScrolledAway\(/);
    assert.match(indexSrc, /createViewportDragReleaseProps\(/);
    assert.match(indexSrc, /\{\.\.\.viewportDragProps\}/);
    assert.match(indexSrc, /onLayout=\{handleListLayout\}/);
    assert.match(indexSrc, /<AssistantMeasuredRow\b/);

    // Composer.handlePressSend removes forced re-focus and blurs input to smoothly dismiss keyboard
    const compStart = indexSrc.indexOf("function Composer(");
    assert.ok(compStart > 0);
    const compBody = indexSrc.slice(compStart);
    assert.match(compBody, /inputRef\.current\?\.blur\?\.\(\)/);
    assert.equal(
      compBody.includes("inputRef.current?.focus?.()"),
      false,
      "Assistant Composer must NOT force-refocus TextInput after send (keeps keyboard blocking reading viewport)",
    );
    assert.equal(compBody.includes("Keyboard.dismiss"), false, "Must keep protected test compatibility (use blur(), not Keyboard.dismiss)");
    assert.match(compBody, /blurOnSubmit=\{false\}/);
  });

  test("components/chat.tsx aligns SessionChatView with chatViewportAnchor, echo/baseline handoff, and drag release, while detail.tsx remains intact", () => {
    const chatSrc = readMobileFile("src/components/chat.tsx");
    assert.match(chatSrc, /from "\.\.\/lib\/chatViewportAnchor"/);
    assert.match(chatSrc, /createChatViewportAnchorState\(/);
    assert.match(chatSrc, /activateViewportAnchorForTurn\(/);
    assert.match(chatSrc, /computeViewportAnchorMetrics\(/);
    assert.match(chatSrc, /findEchoedCanonicalIdForPendingSend\(/);
    assert.match(chatSrc, /resolveInvertedTurnAnchorRow\(/);
    assert.match(chatSrc, /activeTurnBaselineUserIdsRef/);
    assert.match(chatSrc, /updateViewportHeight\(/);
    assert.match(chatSrc, /updateActiveTurnHeight\(/);
    assert.match(chatSrc, /markUserScrolledAway\(/);
    assert.match(chatSrc, /clearViewportAnchor\(/);
    assert.match(chatSrc, /anchorSpacerHeight:\s*viewportAnchorMetrics\.bottomSpacerHeight/);

    const dragIdx = chatSrc.indexOf("const onListScrollBeginDrag = useCallback(");
    assert.ok(dragIdx > 0);
    const dragBlock = chatSrc.slice(dragIdx, dragIdx + 260);
    assert.match(dragBlock, /markUserScrolledAway\(/, "SessionChatView onListScrollBeginDrag must release golden anchor immediately");

    // Protected detail.tsx V3 composer contract remains intact
    const detailSrc = readMobileFile("src/components/detail.tsx");
    assert.match(detailSrc, /v3InputRef\.current\?\.focus\?\.\(\)/);
  });
});

// ---------------------------------------------------------------------------
// 3. Real Headless Chrome 390x844 Mobile Viewport Geometry Acceptance Test
// ---------------------------------------------------------------------------

describe("P0 Mobile Golden Reading Viewport: Real Headless Chrome 390x844 DOM geometry verification", () => {
  test("verifies legacy bottom-jam vs golden top-anchor, <=1px drift across 20 streamed chunks, 0px drag-start jump, short+long history, and 0 errors", async (t) => {
    const chromeBin = findSystemChrome();
    if (!chromeBin) {
      t.skip("No system Chrome/Chromium binary found on this runner");
      return;
    }

    const shotDir = process.env.HERDR_VERIFY_SCREENSHOT_DIR?.trim() || "";
    if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

    const profileDir = fs.mkdtempSync(path.join(tmpdir(), "hp-mobile-viewport-anchor-"));
    t.after(() => {
      if (fs.existsSync(profileDir)) {
        fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
      }
    });

    // Serve the ACTUAL production chatViewportAnchor.ts stripped to browser-native ESM JS
    const anchorTsSource = readMobileFile("src/lib/chatViewportAnchor.ts");
    const anchorJsModule = stripTypeScriptTypes(anchorTsSource, { mode: "strip" });

    const harnessHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<title>Herdr Pocket Mobile Golden Reading Viewport Acceptance</title>
<style>
  :root {
    --page: #ffffff;
    --surface: #ffffff;
    --surface2: #f4f4f6;
    --ink: #111214;
    --muted: #686d78;
    --divider: #e4e5ea;
    --primary: #18181b;
    --on-primary: #ffffff;
  }
  html[data-theme="dark"] {
    --page: #0e0f12;
    --surface: #16171c;
    --surface2: #1f2027;
    --ink: #f4f5f8;
    --muted: #9a9fab;
    --divider: #2a2b34;
    --primary: #f4f5f8;
    --on-primary: #0e0f12;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 390px;
    height: 844px;
    overflow: hidden;
    background: var(--page);
    color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    font-size: 15px;
    line-height: 1.5;
  }
  #app {
    display: flex;
    flex-direction: column;
    width: 390px;
    height: 844px;
    overflow: hidden;
  }
  #header {
    flex: 0 0 auto;
    height: 92px;
    padding: 36px 16px 8px;
    border-bottom: 1px solid var(--divider);
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: var(--page);
  }
  #header-title { font-weight: 700; font-size: 16px; }
  #header-mode { font-size: 12px; color: var(--muted); }
  #chat-viewport {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
  }
  #messages {
    margin-top: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .row-user {
    align-self: flex-end;
    max-width: 85%;
    background: var(--surface2);
    border: 1px solid var(--divider);
    border-radius: 18px 18px 6px 18px;
    padding: 9px 14px;
    color: var(--ink);
    word-break: break-word;
  }
  .row-assistant {
    align-self: stretch;
    color: var(--ink);
    padding: 2px;
    word-break: break-word;
  }
  .row-assistant p { margin-bottom: 8px; }
  .row-assistant p:last-child { margin-bottom: 0; }
  .row-thinking {
    align-self: flex-start;
    color: var(--muted);
    font-size: 13.5px;
    padding: 6px 2px;
  }
  #bottom-spacer {
    flex: 0 0 auto;
    height: 0px;
    pointer-events: none;
  }
  #composer {
    flex: 0 0 auto;
    margin: 8px 14px 12px;
    padding: 6px 6px 6px 14px;
    border: 1px solid var(--divider);
    border-radius: 24px;
    background: var(--surface);
    display: flex;
    align-items: center;
    gap: 8px;
  }
  #composer-input {
    flex: 1 1 auto;
    min-width: 0;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--ink);
    font-size: 15px;
    padding: 8px 0;
  }
  #send-btn {
    flex: 0 0 auto;
    height: 36px;
    padding: 0 14px;
    border: 0;
    border-radius: 18px;
    background: var(--primary);
    color: var(--on-primary);
    font-weight: 600;
    font-size: 13.5px;
    cursor: pointer;
  }
  #soft-keyboard {
    flex: 0 0 auto;
    height: 0px;
    background: var(--surface2);
    border-top: 0px solid var(--divider);
    display: none;
    align-items: center;
    justify-content: center;
    color: var(--muted);
    font-size: 12px;
    overflow: hidden;
  }
</style>
</head>
<body>
<div id="app">
  <header id="header">
    <span id="header-title">助理</span>
    <span id="header-mode">golden-viewport</span>
  </header>
  <main id="chat-viewport">
    <div id="messages"></div>
    <div id="thinking-slot"></div>
    <div id="bottom-spacer"></div>
  </main>
  <div id="composer">
    <input id="composer-input" type="text" placeholder="和助理说点什么…" />
    <button id="send-btn" type="button">发送</button>
  </div>
  <div id="soft-keyboard"></div>
</div>
<script type="module">
  import {
    GOLDEN_TOP_BREATHING_PX,
    activateViewportAnchorForTurn,
    clearViewportAnchor,
    computeMeasuredTurnHeight,
    computeViewportAnchorMetrics,
    createChatViewportAnchorState,
    createViewportDragReleaseProps,
    markUserScrolledAway,
    recordBoundedItemHeight,
    resolveChronologicalActiveTurnKeys,
    updateActiveTurnHeight,
    updateViewportHeight,
  } from "/chatViewportAnchor.js";

  const BASE_BOTTOM_PADDING_PX = 12;
  const ROW_GAP_PX = 12;
  const KEYBOARD_OPEN_HEIGHT_PX = 290;

  const viewportEl = document.getElementById("chat-viewport");
  const messagesEl = document.getElementById("messages");
  const thinkingSlotEl = document.getElementById("thinking-slot");
  const spacerEl = document.getElementById("bottom-spacer");
  const inputEl = document.getElementById("composer-input");
  const sendBtn = document.getElementById("send-btn");
  const keyboardEl = document.getElementById("soft-keyboard");
  const modeLabelEl = document.getElementById("header-mode");

  let mode = "golden";
  let items = [];
  let showThinking = false;
  let thinkingEl = null;
  let lastThinkingHeight = 0;
  const heightsByKey = new Map();
  let anchorState = createChatViewportAnchorState({
    topBreathingPx: GOLDEN_TOP_BREATHING_PX,
    baseBottomInsetPx: BASE_BOTTOM_PADDING_PX,
  });

  const dragProps = createViewportDragReleaseProps(() => {
    anchorState = markUserScrolledAway(anchorState);
    applyLayout(false);
  });

  function setKeyboardOpen(open) {
    keyboardEl.style.display = open ? "flex" : "none";
    keyboardEl.style.borderTopWidth = open ? "1px" : "0px";
    keyboardEl.style.height = open ? KEYBOARD_OPEN_HEIGHT_PX + "px" : "0px";
    keyboardEl.textContent = open ? "软键盘展开中" : "";
    anchorState = updateViewportHeight(anchorState, viewportEl.getBoundingClientRect().height, BASE_BOTTOM_PADDING_PX);
  }

  function measureDOM() {
    const vpHeight = viewportEl.getBoundingClientRect().height;
    anchorState = updateViewportHeight(anchorState, vpHeight, BASE_BOTTOM_PADDING_PX);
    for (const child of messagesEl.children) {
      const key = child.getAttribute("data-key");
      if (key) {
        recordBoundedItemHeight(heightsByKey, key, child.getBoundingClientRect().height);
      }
    }
    const orderedKeys = items.map((x) => x.id);
    const activeTurnKeys = resolveChronologicalActiveTurnKeys(orderedKeys, anchorState.activeTurnId);
    const thinkingH = showThinking && thinkingEl ? thinkingEl.getBoundingClientRect().height : 0;
    if (thinkingH > 0) lastThinkingHeight = thinkingH;
    const measuredTurnH = computeMeasuredTurnHeight({
      activeTurnKeys,
      heightsByKey,
      rowGapPx: ROW_GAP_PX,
      trailingIndicatorHeight: thinkingH,
      pendingTransitionFloorHeight: lastThinkingHeight,
    });
    anchorState = updateActiveTurnHeight(anchorState, measuredTurnH);
  }

  function applyLayout(pinBottom) {
    measureDOM();
    if (mode === "legacy") {
      spacerEl.style.height = "0px";
      if (pinBottom) viewportEl.scrollTop = viewportEl.scrollHeight;
      return;
    }
    const metrics = computeViewportAnchorMetrics(anchorState);
    spacerEl.style.height = metrics.bottomSpacerHeight + "px";
    if (pinBottom && metrics.shouldPinToAnchor) {
      viewportEl.scrollTop = viewportEl.scrollHeight;
    }
  }

  function renderMessages() {
    messagesEl.innerHTML = "";
    thinkingSlotEl.innerHTML = "";
    thinkingEl = null;
    for (const it of items) {
      const div = document.createElement("div");
      div.setAttribute("data-key", it.id);
      div.className = it.role === "user" ? "row-user" : "row-assistant";
      if (it.role === "user") {
        div.textContent = it.text;
      } else {
        for (const para of it.paragraphs) {
          const p = document.createElement("p");
          p.textContent = para;
          div.appendChild(p);
        }
      }
      messagesEl.appendChild(div);
    }
    if (showThinking) {
      thinkingEl = document.createElement("div");
      thinkingEl.className = "row-thinking";
      thinkingEl.textContent = "正在思考…";
      thinkingSlotEl.appendChild(thinkingEl);
    }
  }

  function handleSend() {
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = "";
    if (mode === "golden") {
      inputEl.blur();
      setKeyboardOpen(false);
    } else {
      inputEl.focus();
      setKeyboardOpen(true);
    }
    const id = "u-" + (items.length + 1);
    items.push({ id, role: "user", text });
    showThinking = true;
    lastThinkingHeight = 0;
    renderMessages();
    if (mode === "golden") {
      anchorState = activateViewportAnchorForTurn(anchorState, id);
    }
    applyLayout(true);
  }

  sendBtn.addEventListener("click", handleSend);

  window.__harness = {
    setTheme(theme) {
      document.documentElement.dataset.theme = theme;
    },
    resetThread(nextMode, historyCount, keyboardInitiallyOpen) {
      mode = nextMode;
      modeLabelEl.textContent = nextMode;
      items = [];
      heightsByKey.clear();
      showThinking = false;
      lastThinkingHeight = 0;
      anchorState = clearViewportAnchor(anchorState);
      setKeyboardOpen(Boolean(keyboardInitiallyOpen));
      for (let i = 1; i <= historyCount; i += 1) {
        items.push({ id: "h-u-" + i, role: "user", text: "历史提问 #" + i + "：帮我看下构建状态。" });
        items.push({ id: "h-a-" + i, role: "assistant", paragraphs: ["历史回复 #" + i + "：全部检查已通过，可以继续下一步。"] });
      }
      renderMessages();
      applyLayout(true);
      viewportEl.scrollTop = viewportEl.scrollHeight;
    },
    sendPrompt(text) {
      inputEl.focus();
      inputEl.value = text;
      sendBtn.click();
    },
    appendAssistantParagraph(chunkText) {
      showThinking = false;
      let tail = items[items.length - 1];
      if (!tail || tail.role !== "assistant") {
        tail = { id: "a-" + (items.length + 1), role: "assistant", paragraphs: [] };
        items.push(tail);
      }
      tail.paragraphs.push(chunkText);
      renderMessages();
      applyLayout(true);
    },
    beginUserDragOnly() {
      dragProps.onScrollBeginDrag();
    },
    scrollUserBy(deltaUpPx) {
      viewportEl.scrollTop = Math.max(0, viewportEl.scrollTop - deltaUpPx);
      return viewportEl.scrollTop;
    },
    inspect() {
      const vpRect = viewportEl.getBoundingClientRect();
      let lastUserEl = null;
      for (let i = messagesEl.children.length - 1; i >= 0; i -= 1) {
        const el = messagesEl.children[i];
        if (el.classList.contains("row-user")) {
          lastUserEl = el;
          break;
        }
      }
      const userRect = lastUserEl ? lastUserEl.getBoundingClientRect() : null;
      const sendRect = sendBtn.getBoundingClientRect();
      const metrics = computeViewportAnchorMetrics(anchorState);
      return {
        mode,
        goldenTopBreathingPx: GOLDEN_TOP_BREATHING_PX,
        viewportTop: vpRect.top,
        viewportHeight: vpRect.height,
        scrollTop: viewportEl.scrollTop,
        scrollHeight: viewportEl.scrollHeight,
        keyboardHeight: keyboardEl.getBoundingClientRect().height,
        activeElementId: document.activeElement?.id || "",
        userBubbleTopRel: userRect ? userRect.top - vpRect.top : null,
        userBubbleBottomRel: userRect ? userRect.bottom - vpRect.top : null,
        userBubbleRect: userRect ? { left: userRect.left, right: userRect.right, top: userRect.top, bottom: userRect.bottom } : null,
        sendBtnRect: { left: sendRect.left, right: sendRect.right, top: sendRect.top, bottom: sendRect.bottom },
        spacerHeightDom: spacerEl.getBoundingClientRect().height,
        metrics,
        userScrolledAway: anchorState.userScrolledAway,
        frozenSpacerHeight: anchorState.frozenSpacerHeight,
        activeTurnId: anchorState.activeTurnId,
      };
    },
  };
</script>
</body>
</html>`;

    const server = createServer((req, res) => {
      const pathname = (req.url || "/").split("?")[0] || "/";
      if (pathname === "/chatViewportAnchor.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
        res.end(anchorJsModule);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(harnessHtml);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string", "HTTP server must bind an ephemeral TCP port");
    const baseUrl = `http://127.0.0.1:${addr.port}/`;

    const proc = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--mute-audio",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-timer-throttling",
        `--user-data-dir=${profileDir}`,
        "--remote-debugging-port=0",
        "--window-size=390,844",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    proc.stdout?.resume?.();

    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      proc.once("exit", () => resolve());
    });

    let ws: WebSocket | null = null;
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();
    const rejectAllPending = (reason: string) => {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.reject(new Error(reason));
      }
    };

    try {
      const wsUrl = await new Promise<string>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error("Chrome DevTools WS did not start within 10s")), 10_000);
        let stderrBuf = "";
        proc.stderr?.on?.("data", (chunk: Uint8Array) => {
          stderrBuf += textDecoder.decode(chunk, { stream: true });
          const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
          if (m?.[1]) {
            clearTimeout(timer);
            resolveReady(m[1]);
          }
        });
        proc.once("exit", (code: number | null) => {
          clearTimeout(timer);
          rejectReady(new Error(`Chrome exited early (${String(code)}): ${stderrBuf.slice(0, 400)}`));
        });
      });

      const debugPort = Number(new URL(wsUrl).port);
      const targets = (await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
        headers: { Connection: "close" },
        signal: AbortSignal.timeout(5_000),
      }).then((r) => r.json())) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
      const pageTarget = targets.find((x) => x.type === "page" && x.webSocketDebuggerUrl);
      assert.ok(pageTarget?.webSocketDebuggerUrl, "CDP page target must exist");

      ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), 5_000);
        ws!.addEventListener("open", () => {
          clearTimeout(timer);
          resolve();
        });
        ws!.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("CDP WebSocket open failed"));
        });
      });

      let cdpId = 0;
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      ws.addEventListener("close", () => rejectAllPending("CDP WebSocket closed unexpectedly"));
      ws.addEventListener("message", (evt) => {
        const raw = typeof evt.data === "string" ? evt.data : String(evt.data);
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        if (typeof msg.id === "number") {
          const p = pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            pending.delete(msg.id);
            const errObj = msg.error as { message?: string } | undefined;
            if (errObj) p.reject(new Error(errObj.message || "CDP error"));
            else p.resolve(msg.result);
          }
          return;
        }
        if (msg.method === "Runtime.exceptionThrown") {
          const params = msg.params as { exceptionDetails?: { exception?: { description?: string } } } | undefined;
          pageErrors.push(String(params?.exceptionDetails?.exception?.description || "uncaught exception"));
        } else if (msg.method === "Runtime.consoleAPICalled") {
          const params = msg.params as { type?: string; args?: Array<{ value?: unknown; description?: string }> } | undefined;
          if (params?.type === "error") {
            consoleErrors.push(
              (params.args ?? []).map((a) => String(a.value ?? a.description ?? "")).join(" "),
            );
          }
        }
      });

      const cdp = (method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = ++cdpId;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`CDP timeout: ${method}`));
          }, timeoutMs);
          pending.set(id, {
            resolve: (v) => resolve((v ?? {}) as Record<string, unknown>),
            reject,
            timer,
          });
          ws!.send(JSON.stringify({ id, method, params }));
        });

      const evalVal = async <T>(expression: string): Promise<T> => {
        const res = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        if (res.exceptionDetails) {
          throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
        }
        const result = res.result as { value?: T } | undefined;
        return result?.value as T;
      };

      const snap = async (filename: string) => {
        if (!shotDir) return;
        const shot = await cdp("Page.captureScreenshot", { format: "png" });
        if (typeof shot.data === "string") {
          fs.writeFileSync(path.join(shotDir, filename), decodeBase64ToBytes(shot.data));
        }
      };

      await cdp("Page.enable");
      await cdp("Runtime.enable");
      await cdp("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await cdp("Page.navigate", { url: baseUrl });

      const readyDeadline = Date.now() + 6_000;
      while (Date.now() < readyDeadline) {
        const ok = await evalVal<boolean>("Boolean(window.__harness)");
        if (ok) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(await evalVal<boolean>("Boolean(window.__harness)"), true, "Chrome harness must initialize");

      interface InspectSnapshot {
        mode: string;
        goldenTopBreathingPx: number;
        viewportTop: number;
        viewportHeight: number;
        scrollTop: number;
        scrollHeight: number;
        keyboardHeight: number;
        activeElementId: string;
        userBubbleTopRel: number | null;
        userBubbleBottomRel: number | null;
        userBubbleRect: { left: number; right: number; top: number; bottom: number } | null;
        sendBtnRect: { left: number; right: number; top: number; bottom: number };
        spacerHeightDom: number;
        metrics: {
          activeAnchorActive: boolean;
          bottomSpacerHeight: number;
          shouldPinToAnchor: boolean;
          projectedUserBubbleTopY: number;
          turnOverflowsViewport: boolean;
        };
        userScrolledAway: boolean;
        frozenSpacerHeight: number | null;
        activeTurnId: string | null;
      }

      // A. Legacy baseline pain point (bottom-aligned + keyboard stays up occupying lower screen)
      await evalVal(`window.__harness.resetThread("legacy", 30, true); window.__harness.sendPrompt("帮我总结今天的任务进展");`);
      const legacySnap = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.ok(legacySnap.userBubbleTopRel !== null);
      assert.equal(legacySnap.keyboardHeight, 290, "legacy kept soft keyboard blocking bottom viewport");
      assert.ok(
        legacySnap.userBubbleTopRel! / legacySnap.viewportHeight > 0.65,
        `legacy prompt should be crammed near bottom of chat viewport, got ratio=${(legacySnap.userBubbleTopRel! / legacySnap.viewportHeight).toFixed(2)}`,
      );
      await snap("mobile-viewport-before-legacy-light.png");

      // B. Golden Reading Viewport on 50-message LONG history:
      // Send collapses soft keyboard via blur() and anchors user bubble cleanly at top golden zone!
      await evalVal(`window.__harness.resetThread("golden", 50, true); window.__harness.sendPrompt("帮我总结今天的任务进展");`);
      const goldenLongInit = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.equal(goldenLongInit.keyboardHeight, 0, "sending in golden mode must dismiss soft keyboard");
      assert.notEqual(goldenLongInit.activeElementId, "composer-input", "input must blur on send");
      assert.ok(goldenLongInit.userBubbleTopRel !== null);
      assert.ok(
        Math.abs(goldenLongInit.userBubbleTopRel! - GOLDEN_TOP_BREATHING_PX) <= 1,
        `expected user bubble top near ${GOLDEN_TOP_BREATHING_PX}px, got ${goldenLongInit.userBubbleTopRel}px`,
      );
      assert.ok(
        goldenLongInit.userBubbleTopRel! < goldenLongInit.viewportHeight * 0.12,
        "user bubble must sit in upper golden reading zone (NOT bottom 15%)",
      );
      assert.ok(goldenLongInit.userBubbleRect!.left >= 0 && goldenLongInit.userBubbleRect!.right <= 390);
      assert.ok(goldenLongInit.sendBtnRect.left >= 0 && goldenLongInit.sendBtnRect.right <= 390 && goldenLongInit.sendBtnRect.bottom <= 844);
      await snap("mobile-viewport-after-golden-light.png");

      // C. Stream 20 progressive assistant paragraphs and verify <=1px top drift while fitting,
      // then clean 0px spacer clamp once reply exceeds one full viewport!
      const initialTop = goldenLongInit.userBubbleTopRel!;
      let checkedFittingChunks = 0;
      let checkedOverflowChunks = 0;

      for (let i = 1; i <= 20; i += 1) {
        const chunk = `第 ${i} 段实测进展：黄金阅读视口正在将本轮用户提问稳定锚定在屏幕上部，并随回复逐段增长等量平滑收缩底部留白。`;
        await evalVal(`window.__harness.appendAssistantParagraph(${JSON.stringify(chunk)});`);
        const snapNow = await evalVal<InspectSnapshot>("window.__harness.inspect()");
        assert.ok(snapNow.spacerHeightDom >= 0, `chunk ${i}: spacer height must never be negative`);

        if (!snapNow.metrics.turnOverflowsViewport) {
          checkedFittingChunks += 1;
          assert.ok(snapNow.userBubbleTopRel !== null);
          const drift = Math.abs(snapNow.userBubbleTopRel! - initialTop);
          assert.ok(
            drift <= 1,
            `chunk ${i}: user bubble top drifted by ${drift.toFixed(2)}px (from ${initialTop} to ${snapNow.userBubbleTopRel})`,
          );
        } else {
          checkedOverflowChunks += 1;
          assert.equal(snapNow.metrics.bottomSpacerHeight, 0, `chunk ${i}: overflow spacer must clamp to 0`);
          assert.equal(snapNow.spacerHeightDom, 0, `chunk ${i}: DOM spacer must clamp to 0`);
        }
      }
      assert.ok(checkedFittingChunks >= 5, `expected >=5 fitting streamed chunks, got ${checkedFittingChunks}`);
      assert.ok(checkedOverflowChunks >= 5, `expected >=5 overflow streamed chunks, got ${checkedOverflowChunks}`);

      // D. Short history (1 brand-new message) parity + Dark theme check
      await evalVal(`window.__harness.setTheme("dark"); window.__harness.resetThread("golden", 0, true); window.__harness.sendPrompt("你好，开始第一轮对话");`);
      const goldenShort = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.ok(goldenShort.userBubbleTopRel !== null);
      assert.ok(
        Math.abs(goldenShort.userBubbleTopRel! - GOLDEN_TOP_BREATHING_PX) <= 1,
        `short 1-msg history must also anchor at ${GOLDEN_TOP_BREATHING_PX}px, got ${goldenShort.userBubbleTopRel}px`,
      );
      await evalVal(`window.__harness.appendAssistantParagraph("你好！我在，今天想先处理哪件事？");`);
      const goldenShortAfterReply = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.ok(
        Math.abs(goldenShortAfterReply.userBubbleTopRel! - goldenShort.userBubbleTopRel!) <= 1,
        "1-msg short history prompt must not jump when first reply arrives",
      );
      await snap("mobile-viewport-after-golden-dark.png");

      // E. [P1-1] Touch-start drag MUST freeze bottomSpacerHeight (0px jump under the finger!)
      //    and subsequent manual scroll up MUST yield with 0 scroll hijacking across 5 more chunks!
      await evalVal(`window.__harness.setTheme("light"); window.__harness.resetThread("golden", 50, true); window.__harness.sendPrompt("查看触屏零跳变与上滑让权");`);
      await evalVal(`window.__harness.appendAssistantParagraph("先输出第一段回复内容。");`);
      const beforeTouchDrag = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.ok(beforeTouchDrag.spacerHeightDom > 450, `expected >450px spacer before drag, got ${beforeTouchDrag.spacerHeightDom}`);

      // Trigger finger touch-down (`onScrollBeginDrag`) BEFORE moving scrollTop:
      // Spacer MUST stay frozen and user bubble MUST NOT jump by 500px under the finger!
      await evalVal("window.__harness.beginUserDragOnly()");
      const atTouchStart = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.equal(atTouchStart.userScrolledAway, true);
      assert.equal(atTouchStart.metrics.shouldPinToAnchor, false);
      assert.equal(atTouchStart.frozenSpacerHeight, beforeTouchDrag.metrics.bottomSpacerHeight);
      assert.ok(
        Math.abs(atTouchStart.spacerHeightDom - beforeTouchDrag.spacerHeightDom) <= 0.5,
        `touch-start must freeze spacer (before=${beforeTouchDrag.spacerHeightDom}, after=${atTouchStart.spacerHeightDom})`,
      );
      assert.ok(
        Math.abs(atTouchStart.userBubbleTopRel! - beforeTouchDrag.userBubbleTopRel!) <= 0.5,
        `touch-start must produce 0px jump under finger (before=${beforeTouchDrag.userBubbleTopRel}, after=${atTouchStart.userBubbleTopRel})`,
      );

      // Now user drags 520px upward to read older history; streaming 5 more chunks must NEVER hijack scroll!
      const userReadScrollTop = await evalVal<number>("window.__harness.scrollUserBy(520)");
      for (let k = 1; k <= 5; k += 1) {
        await evalVal(`window.__harness.appendAssistantParagraph("用户上滑期间继续流式输出第 " + ${k} + " 段。");`);
        const whileReading = await evalVal<InspectSnapshot>("window.__harness.inspect()");
        assert.equal(whileReading.userScrolledAway, true);
        assert.equal(whileReading.metrics.shouldPinToAnchor, false);
        assert.ok(
          Math.abs(whileReading.spacerHeightDom - beforeTouchDrag.spacerHeightDom) <= 0.5,
          `chunk ${k}: frozen spacer must not mutate while user reads history`,
        );
        assert.ok(
          Math.abs(whileReading.scrollTop - userReadScrollTop) <= 1,
          `chunk ${k}: scrollTop was hijacked from ${userReadScrollTop} to ${whileReading.scrollTop}`,
        );
      }

      // F. Rapid follow-up send immediately unfreezes & re-anchors focus to the brand-new turn
      await evalVal(`window.__harness.sendPrompt("快速连发第二轮提问");`);
      const rapidSnap = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.equal(rapidSnap.userScrolledAway, false);
      assert.equal(rapidSnap.frozenSpacerHeight, null);
      assert.ok(
        Math.abs(rapidSnap.userBubbleTopRel! - GOLDEN_TOP_BREATHING_PX) <= 1,
        `rapid follow-up prompt must anchor at ${GOLDEN_TOP_BREATHING_PX}px, got ${rapidSnap.userBubbleTopRel}px`,
      );

      // G. Zero console errors & zero uncaught page errors
      assert.deepEqual(pageErrors, [], `unexpected page errors: ${JSON.stringify(pageErrors)}`);
      assert.deepEqual(consoleErrors, [], `unexpected console errors: ${JSON.stringify(consoleErrors)}`);
    } finally {
      rejectAllPending("test teardown");
      try {
        ws?.close();
      } catch {
        // ignore close errors
      }
      try {
        server.closeAllConnections?.();
        server.close();
      } catch {
        // ignore close errors
      }
      proc.stdout?.removeAllListeners?.();
      proc.stdout?.destroy?.();
      proc.stderr?.removeAllListeners?.();
      proc.stderr?.destroy?.();
      if (proc.exitCode === null && proc.signalCode === null) {
        if (process.platform === "win32" && typeof proc.pid === "number") {
          try {
            spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
          } catch {
            proc.kill("SIGKILL");
          }
        } else {
          try {
            proc.kill("SIGTERM");
          } catch {
            // already exited
          }
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2_000))]);
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // already exited
            }
          }
        }
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 3_000))]);
      }
      proc.unref?.();
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  });
});
