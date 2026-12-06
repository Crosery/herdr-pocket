import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CHAT_LAYOUT_GAP_THRESHOLD_PX,
  CHAT_STICK_BOTTOM_THRESHOLD_PX,
  createChatLayoutGapReporter,
  evaluateChatLayoutGap,
  reconcilePinnedChatScroll,
} from "../src/lib/chatLayoutTelemetry.ts";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const VIEWPORT_HEIGHT_PX = 760;
const INITIAL_CONTENT_HEIGHT_PX = 3_400;
const STREAM_GROWTH_BURSTS_PX = [137, 152, 184, 174] as const;
const STREAM_ROW_STEPS = [40, 43, 47, 50] as const;
const CHAOS_STEPS = 250;

describe("ChatUI pinned_bottom_drift regression & streaming ResizeObserver reconciliation", () => {
  test("streaming row bursts (40 -> 43 -> 47 -> 50, +137..184px) pin synchronously with zero pinned_bottom_drift", () => {
    const warnings: Array<{ msg: string; data: Record<string, unknown> }> = [];
    const reporter = createChatLayoutGapReporter((msg, data) => warnings.push({ msg, data }), 0);

    let scrollHeight = INITIAL_CONTENT_HEIGHT_PX;
    let scrollTop = scrollHeight - VIEWPORT_HEIGHT_PX;
    let prevScrollTop = scrollTop;
    let stickToBottom = true;

    for (let i = 0; i < STREAM_GROWTH_BURSTS_PX.length; i += 1) {
      const growthPx = STREAM_GROWTH_BURSTS_PX[i]!;
      const rows = STREAM_ROW_STEPS[i]!;
      scrollHeight += growthPx;

      // Without synchronous ResizeObserver pinning, scrollDistanceFromBottom would be 137-184px (>= 120px threshold).
      const beforePin = evaluateChatLayoutGap({
        clientHeight: VIEWPORT_HEIGHT_PX,
        scrollHeight,
        scrollTop,
        viewportBottom: VIEWPORT_HEIGHT_PX,
        contentBottom: VIEWPORT_HEIGHT_PX + growthPx,
        hasMore: true,
        loadingOlder: false,
        stickToBottom,
        rowCount: rows,
        eventCount: rows * 2,
      });
      assert.equal(beforePin?.anomaly, "pinned_bottom_drift");
      assert.equal(beforePin?.scrollDistanceFromBottom, growthPx);

      // Synchronous ResizeObserver reconciliation pins scrollTop before paint & before telemetry checks.
      const verdict = reconcilePinnedChatScroll({
        prevStickToBottom: stickToBottom,
        prevScrollTop,
        scrollTop,
        scrollHeight,
        clientHeight: VIEWPORT_HEIGHT_PX,
        hasPrependAnchor: false,
        hasSelectionInside: false,
        userScrollingUp: false,
        smoothScrollInFlight: false,
        source: "resize",
      });
      assert.deepEqual(verdict, { nextStickToBottom: true, shouldPinToBottom: true });
      stickToBottom = verdict.nextStickToBottom;
      if (verdict.shouldPinToBottom) {
        scrollTop = scrollHeight - VIEWPORT_HEIGHT_PX;
        prevScrollTop = scrollTop;
      }

      const afterPin = reporter.report(
        { agentKey: "agent-stream", sessionKey: "sess-1" },
        {
          clientHeight: VIEWPORT_HEIGHT_PX,
          scrollHeight,
          scrollTop,
          viewportBottom: VIEWPORT_HEIGHT_PX,
          contentBottom: VIEWPORT_HEIGHT_PX,
          hasMore: true,
          loadingOlder: false,
          stickToBottom,
          rowCount: rows,
          eventCount: rows * 2,
        },
        10_000 + i * 6_000,
      );
      assert.equal(afterPin, null);
    }

    assert.equal(warnings.length, 0, "streaming growth must emit zero pinned_bottom_drift warnings");
  });

  test("scroll event racing right after +184px streaming growth never falsely unsticks and re-pins cleanly", () => {
    const scrollHeight = INITIAL_CONTENT_HEIGHT_PX + 184;
    const prevScrollTop = INITIAL_CONTENT_HEIGHT_PX - VIEWPORT_HEIGHT_PX;

    // Scroll handler fired before ResizeObserver pinned; scrollTop did NOT move upward (top === prevScrollTop).
    const verdict = reconcilePinnedChatScroll({
      prevStickToBottom: true,
      prevScrollTop,
      scrollTop: prevScrollTop,
      scrollHeight,
      clientHeight: VIEWPORT_HEIGHT_PX,
      hasPrependAnchor: false,
      hasSelectionInside: false,
      userScrollingUp: false,
      smoothScrollInFlight: false,
      source: "scroll",
    });
    assert.deepEqual(verdict, { nextStickToBottom: true, shouldPinToBottom: true });
  });

  test("intentional upward scroll or wheel-up during active streaming immediately unsticks and never fights user", () => {
    const scrollHeight = INITIAL_CONTENT_HEIGHT_PX + 180;
    const prevScrollTop = INITIAL_CONTENT_HEIGHT_PX - VIEWPORT_HEIGHT_PX;
    const userScrolledUpTop = prevScrollTop - (CHAT_STICK_BOTTOM_THRESHOLD_PX + 40);

    // 1. User scrolled up via scrollTop decrement before ResizeObserver fires.
    assert.deepEqual(
      reconcilePinnedChatScroll({
        prevStickToBottom: true,
        prevScrollTop,
        scrollTop: userScrolledUpTop,
        scrollHeight,
        clientHeight: VIEWPORT_HEIGHT_PX,
        hasPrependAnchor: false,
        hasSelectionInside: false,
        source: "resize",
      }),
      { nextStickToBottom: false, shouldPinToBottom: false },
    );

    // 2. User just wheeled upward from bottom while ResizeObserver fires on same frame.
    assert.deepEqual(
      reconcilePinnedChatScroll({
        prevStickToBottom: true,
        prevScrollTop,
        scrollTop: prevScrollTop,
        scrollHeight,
        clientHeight: VIEWPORT_HEIGHT_PX,
        hasPrependAnchor: false,
        hasSelectionInside: false,
        userScrollingUp: true,
        source: "resize",
      }),
      { nextStickToBottom: false, shouldPinToBottom: false },
    );

    // 3. Once unstuck, further streaming growth leaves user's reading scrollTop untouched.
    assert.deepEqual(
      reconcilePinnedChatScroll({
        prevStickToBottom: false,
        prevScrollTop: userScrolledUpTop,
        scrollTop: userScrolledUpTop,
        scrollHeight: scrollHeight + 240,
        clientHeight: VIEWPORT_HEIGHT_PX,
        hasPrependAnchor: false,
        hasSelectionInside: false,
        source: "resize",
      }),
      { nextStickToBottom: false, shouldPinToBottom: false },
    );
  });

  test("active text selection, smooth scroll-to-bottom, and prepend anchor never force-pin or corrupt user position", () => {
    const scrollHeight = INITIAL_CONTENT_HEIGHT_PX + 200;
    const prevScrollTop = INITIAL_CONTENT_HEIGHT_PX - VIEWPORT_HEIGHT_PX;

    // Selection inside chat pauses auto-pin without dropping sticky intent.
    assert.deepEqual(
      reconcilePinnedChatScroll({
        prevStickToBottom: true,
        prevScrollTop,
        scrollTop: prevScrollTop,
        scrollHeight,
        clientHeight: VIEWPORT_HEIGHT_PX,
        hasPrependAnchor: false,
        hasSelectionInside: true,
        source: "resize",
      }),
      { nextStickToBottom: true, shouldPinToBottom: false },
    );

    // Smooth scroll-to-bottom in flight preserves stickToBottom without jumping instantly on intermediate scroll frames.
    assert.deepEqual(
      reconcilePinnedChatScroll({
        prevStickToBottom: true,
        prevScrollTop: prevScrollTop - 300,
        scrollTop: prevScrollTop - 180,
        scrollHeight,
        clientHeight: VIEWPORT_HEIGHT_PX,
        hasPrependAnchor: false,
        hasSelectionInside: false,
        smoothScrollInFlight: true,
        source: "scroll",
      }),
      { nextStickToBottom: true, shouldPinToBottom: false },
    );

    // Prepending older history never pins to bottom.
    assert.deepEqual(
      reconcilePinnedChatScroll({
        prevStickToBottom: true,
        prevScrollTop: 120,
        scrollTop: 120,
        scrollHeight,
        clientHeight: VIEWPORT_HEIGHT_PX,
        hasPrependAnchor: true,
        hasSelectionInside: false,
        source: "resize",
      }),
      { nextStickToBottom: false, shouldPinToBottom: false },
    );
  });

  test("AgentsView.tsx wires synchronous ResizeObserver pinning, wheel-up grace, and selection/smooth telemetry guards", () => {
    const src = readFileSync(resolve(ROOT, "src/views/AgentsView.tsx"), "utf8");
    const roIdx = src.indexOf("const ro = new ResizeObserver(() => {");
    assert.ok(roIdx >= 0, "AgentsView.tsx must install ResizeObserver on chatColumnRef/chatScrollRef");
    const roSlice = src.slice(roIdx, roIdx + 900);
    const syncCallIdx = roSlice.indexOf("syncPinnedBottomNow();");
    const rafIdx = roSlice.indexOf("requestAnimationFrame(");
    assert.ok(syncCallIdx >= 0 && rafIdx > syncCallIdx, "ResizeObserver must pin synchronously BEFORE requestAnimationFrame");

    const gapIdx = src.indexOf("const measureAndReportChatLayoutGap = useCallback(");
    assert.ok(gapIdx >= 0);
    const gapSlice = src.slice(gapIdx, gapIdx + 1200);
    assert.match(gapSlice, /hasChatSelectionInside\(scrollEl\)/);
    assert.match(gapSlice, /smoothScrollUntilRef\.current/);
    assert.match(src, /reconcilePinnedChatScroll\(/);
  });

  test("Adversarial 250-step streaming chaos: bursts, upward scroll, selection, and bottom re-attach stay drift-free", () => {
    let scrollHeight = INITIAL_CONTENT_HEIGHT_PX;
    let scrollTop = scrollHeight - VIEWPORT_HEIGHT_PX;
    let prevScrollTop = scrollTop;
    let stickToBottom = true;

    for (let step = 0; step < CHAOS_STEPS; step += 1) {
      const phase = step % 25;
      // Streaming appends 40..220px each step.
      const deltaH = 40 + ((step * 37) % 180);
      scrollHeight += deltaH;

      if (phase === 10) {
        // User scrolls up to read history.
        scrollTop = Math.max(0, scrollTop - 320);
        const v = reconcilePinnedChatScroll({
          prevStickToBottom: stickToBottom,
          prevScrollTop,
          scrollTop,
          scrollHeight,
          clientHeight: VIEWPORT_HEIGHT_PX,
          hasPrependAnchor: false,
          hasSelectionInside: false,
          userScrollingUp: true,
          source: "scroll",
        });
        stickToBottom = v.nextStickToBottom;
        prevScrollTop = scrollTop;
        assert.equal(stickToBottom, false);
        assert.equal(v.shouldPinToBottom, false);
      } else if (phase === 18) {
        // User scrolls back down to bottom.
        scrollTop = scrollHeight - VIEWPORT_HEIGHT_PX - 12;
        const v = reconcilePinnedChatScroll({
          prevStickToBottom: stickToBottom,
          prevScrollTop,
          scrollTop,
          scrollHeight,
          clientHeight: VIEWPORT_HEIGHT_PX,
          hasPrependAnchor: false,
          hasSelectionInside: false,
          source: "scroll",
        });
        stickToBottom = v.nextStickToBottom;
        prevScrollTop = scrollTop;
        assert.equal(stickToBottom, true);
      } else {
        const hasSelection = phase === 6;
        const v = reconcilePinnedChatScroll({
          prevStickToBottom: stickToBottom,
          prevScrollTop,
          scrollTop,
          scrollHeight,
          clientHeight: VIEWPORT_HEIGHT_PX,
          hasPrependAnchor: false,
          hasSelectionInside: hasSelection,
          source: step % 3 === 0 ? "scroll" : "resize",
        });
        stickToBottom = v.nextStickToBottom;
        if (v.shouldPinToBottom) {
          scrollTop = scrollHeight - VIEWPORT_HEIGHT_PX;
          prevScrollTop = scrollTop;
        }
        if (stickToBottom && !hasSelection) {
          const dist = Math.max(0, scrollHeight - scrollTop - VIEWPORT_HEIGHT_PX);
          assert.ok(
            dist < CHAT_LAYOUT_GAP_THRESHOLD_PX,
            `step ${step} drifted ${dist}px from bottom while pinned`,
          );
        }
      }
    }
  });
});
