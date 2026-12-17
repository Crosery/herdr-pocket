import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CHAT_STICK_BOTTOM_THRESHOLD_PX,
  computeClampedBottomScrollTop,
  reconcilePinnedChatScroll,
} from "../src/lib/chatLayoutTelemetry.ts";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("ChatUI upward-scroll focus-yank prevention (deterministic TDD + adversarial stress)", () => {
  test("small upward scroll within <72px near-bottom band immediately unsticks and never re-pins", () => {
    const scrollHeight = 5_000;
    const clientHeight = 800;
    const bottomTop = computeClampedBottomScrollTop(scrollHeight, clientHeight); // 4200

    for (const deltaUp of [6, 12, 24, 48, CHAT_STICK_BOTTOM_THRESHOLD_PX - 1]) {
      const nextTop = bottomTop - deltaUp;
      const scrollVerdict = reconcilePinnedChatScroll({
        prevStickToBottom: true,
        prevScrollTop: bottomTop,
        scrollTop: nextTop,
        scrollHeight,
        clientHeight,
        hasPrependAnchor: false,
        hasSelectionInside: false,
        userScrollingUp: false,
        smoothScrollInFlight: false,
        source: "scroll",
      });
      assert.deepEqual(
        scrollVerdict,
        { nextStickToBottom: false, shouldPinToBottom: false },
        `upward scroll by ${deltaUp}px (< ${CHAT_STICK_BOTTOM_THRESHOLD_PX}px) must unstick immediately`,
      );

      const resizeVerdict = reconcilePinnedChatScroll({
        prevStickToBottom: true,
        prevScrollTop: bottomTop,
        scrollTop: nextTop,
        scrollHeight: scrollHeight + 16,
        clientHeight,
        hasPrependAnchor: false,
        hasSelectionInside: false,
        userScrollingUp: false,
        smoothScrollInFlight: false,
        source: "resize",
      });
      assert.deepEqual(
        resizeVerdict,
        { nextStickToBottom: false, shouldPinToBottom: false },
        `resize during upward scroll by ${deltaUp}px must unstick and never yank back to bottom`,
      );
    }
  });

  test("unstuck reader near bottom never silently re-attaches without explicit downward scroll", () => {
    const scrollHeight = 4_800;
    const clientHeight = 800;
    const top = scrollHeight - clientHeight - 40; // 40px from bottom (< 72px)

    // Stationary scroll event (e.g. content shrink or anchor adjustment) while unstuck MUST NOT re-stick.
    const stationary = reconcilePinnedChatScroll({
      prevStickToBottom: false,
      prevScrollTop: top,
      scrollTop: top,
      scrollHeight,
      clientHeight,
      hasPrependAnchor: false,
      hasSelectionInside: false,
      source: "scroll",
    });
    assert.deepEqual(stationary, { nextStickToBottom: false, shouldPinToBottom: false });

    // Further upward scroll while unstuck near bottom MUST NOT re-stick.
    const upward = reconcilePinnedChatScroll({
      prevStickToBottom: false,
      prevScrollTop: top,
      scrollTop: top - 15,
      scrollHeight,
      clientHeight,
      hasPrependAnchor: false,
      hasSelectionInside: false,
      userScrollingUp: true,
      source: "scroll",
    });
    assert.deepEqual(upward, { nextStickToBottom: false, shouldPinToBottom: false });

    // Explicit downward scroll back into the bottom zone cleanly re-attaches.
    const downward = reconcilePinnedChatScroll({
      prevStickToBottom: false,
      prevScrollTop: top - 30,
      scrollTop: top + 20,
      scrollHeight,
      clientHeight,
      hasPrependAnchor: false,
      hasSelectionInside: false,
      source: "scroll",
    });
    assert.deepEqual(downward, { nextStickToBottom: true, shouldPinToBottom: false });
  });

  test("AgentsView synchronously releases stickRef on upward wheel/keys/scrollbar drag and guards layout/gap pinning", () => {
    const src = readFileSync(resolve(ROOT, "src/views/AgentsView.tsx"), "utf8");

    const wheelIdx = src.indexOf("onWheel={(e) => {");
    assert.ok(wheelIdx >= 0, "AgentsView must define onWheel on .chat-scroll");
    const wheelSlice = src.slice(wheelIdx, wheelIdx + 950);
    assert.match(
      wheelSlice,
      /if\s*\(\s*e\.deltaY\s*<\s*0\s*\)[\s\S]{0,400}stickRef\.current\s*=\s*false/,
      "onWheel(deltaY < 0) must synchronously set stickRef.current = false instead of relying only on a 250ms timer",
    );

    const keyIdx = src.indexOf("onKeyDown={(e) => {");
    assert.ok(keyIdx >= 0, "AgentsView must define onKeyDown on .chat-scroll");
    const keySlice = src.slice(keyIdx, keyIdx + 550);
    assert.match(
      keySlice,
      /stickRef\.current\s*=\s*false/,
      "onKeyDown upward navigation keys (ArrowUp/PageUp/Home) must synchronously release stickRef",
    );

    // useLayoutEffect auto-pin must respect userWheelUpUntilRef & smoothScrollUntilRef
    const layoutPinMatch = src.match(/\}\s*else\s+if\s*\(\s*stickRef\.current\s*&&[\s\S]{0,240}\)\s*\{\s*clampAndPinBottom\(/);
    assert.ok(layoutPinMatch, "AgentsView useLayoutEffect must guard clampAndPinBottom");
    assert.match(
      layoutPinMatch[0],
      /userWheelUpUntilRef\.current/,
      "useLayoutEffect auto-pin must not fire during active upward wheel intent",
    );

    // overscroll_bottom_void recovery must never yank an unstuck reader who has zero real overscroll
    const gapIdx = src.indexOf("const measureAndReportChatLayoutGap = useCallback(");
    assert.ok(gapIdx >= 0);
    const gapSlice = src.slice(gapIdx, gapIdx + 1800);
    assert.match(
      gapSlice,
      /computeOverscrollPastBottomPx\([\s\S]{0,300}overscroll_bottom_void|overscroll_bottom_void[\s\S]{0,220}computeOverscrollPastBottomPx/,
      "overscroll_bottom_void recovery must verify actual overscroll > slop before pinning when unstuck",
    );
  });

  test("ChatTurnRail and ChatRuntimePinBar scroll only their own tracks without ancestor-yanking scrollIntoView", () => {
    const turnRailSrc = readFileSync(resolve(ROOT, "src/components/ChatTurnRail.tsx"), "utf8");
    const pinBarSrc = readFileSync(resolve(ROOT, "src/components/ChatRuntimePinBar.tsx"), "utf8");

    assert.doesNotMatch(
      turnRailSrc,
      /\.scrollIntoView\s*\(/,
      "ChatTurnRail must adjust track.scrollTop directly instead of calling scrollIntoView (which scrolls ancestors in WKWebView)",
    );
    assert.doesNotMatch(
      pinBarSrc,
      /\.scrollIntoView\s*\(/,
      "ChatRuntimePinBar must adjust drawer.scrollTop directly instead of calling scrollIntoView (which yanks ChatUI during todo updates)",
    );
  });

  test("AssistantView synchronously unsticks on upward wheel and ResizeObserver never silently re-pins an unstuck reader", () => {
    const src = readFileSync(resolve(ROOT, "src/views/AssistantView.tsx"), "utf8");

    assert.match(
      src,
      /className=\{`chat-scroll asst-chat-scroll[\s\S]{0,320}onWheel=/,
      "AssistantView .chat-scroll must handle onWheel upward unstick",
    );

    const roIdx = src.indexOf("const ro = new ResizeObserver(() => {");
    assert.ok(roIdx >= 0, "AssistantView must have ResizeObserver");
    const roSlice = src.slice(roIdx, roIdx + 650);
    assert.doesNotMatch(
      roSlice,
      /else\s*\{[\s\S]{0,260}pinnedToBottomRef\.current\s*=\s*nearBottom/,
      "AssistantView ResizeObserver must never flip pinnedToBottomRef from false -> true while user is scrolled up",
    );
  });

  test("Adversarial 500-step slow trackpad upward glide under heavy token streaming produces ZERO downward yanks", () => {
    let scrollHeight = 6_000;
    const clientHeight = 820;
    let scrollTop = computeClampedBottomScrollTop(scrollHeight, clientHeight);
    let prevScrollTop = scrollTop;
    let stick = true;

    // Simulate slow upward trackpad scroll: 14px per frame while streaming adds 35px every frame.
    // Even across 500 frames (far past any 250ms window), the user's scrollTop must NEVER be yanked downward.
    for (let step = 0; step < 500; step += 1) {
      scrollHeight += 35;

      if (step < 60) {
        // Slow upward trackpad steps (first 5 steps stay inside <72px near-bottom band!)
        const beforeStepTop = scrollTop;
        scrollTop = Math.max(0, scrollTop - 14);
        const v = reconcilePinnedChatScroll({
          prevStickToBottom: stick,
          prevScrollTop,
          scrollTop,
          scrollHeight,
          clientHeight,
          hasPrependAnchor: false,
          hasSelectionInside: false,
          userScrollingUp: step < 4, // after step 4 even if wheel grace expired, scrolledUp keeps it unstuck
          source: step % 2 === 0 ? "scroll" : "resize",
        });
        stick = v.nextStickToBottom;
        assert.equal(stick, false, `step ${step}: slow upward scroll must stay unstuck`);
        assert.equal(v.shouldPinToBottom, false, `step ${step}: must NEVER yank downward`);
        assert.ok(scrollTop <= beforeStepTop, `step ${step}: scrollTop must not jump downward`);
        prevScrollTop = scrollTop;
      } else if (step < 450) {
        // User pauses reading in history while 390 streaming bursts + content shrink/grow occur.
        if (step % 15 === 0) scrollHeight = Math.max(scrollTop + clientHeight + 30, scrollHeight - 120);
        const v = reconcilePinnedChatScroll({
          prevStickToBottom: stick,
          prevScrollTop,
          scrollTop,
          scrollHeight,
          clientHeight,
          hasPrependAnchor: false,
          hasSelectionInside: false,
          source: step % 2 === 0 ? "resize" : "scroll",
        });
        stick = v.nextStickToBottom;
        assert.equal(stick, false, `step ${step}: reading pause must never silently re-stick`);
        assert.equal(v.shouldPinToBottom, false, `step ${step}: reading pause must never yank to bottom`);
        prevScrollTop = scrollTop;
      } else {
        // User explicitly scrolls down toward bottom and re-attaches.
        scrollTop = computeClampedBottomScrollTop(scrollHeight, clientHeight) - 10;
        const v = reconcilePinnedChatScroll({
          prevStickToBottom: stick,
          prevScrollTop,
          scrollTop,
          scrollHeight,
          clientHeight,
          hasPrependAnchor: false,
          hasSelectionInside: false,
          source: "scroll",
        });
        stick = v.nextStickToBottom;
        prevScrollTop = scrollTop;
        if (step === 450) {
          assert.equal(stick, true, "explicit downward scroll into bottom zone must cleanly re-attach");
        }
      }
    }
  });
});
