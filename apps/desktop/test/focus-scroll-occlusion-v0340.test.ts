import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import type { AssistantItem } from "@herdr-pocket/protocol";
import * as scrollFocusMod from "../src/lib/assistantScrollFocus.ts";
import { resizeComposerTextarea } from "../src/lib/composerKeys.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("v0.3.40 Track A — Focus upward pull, bottom occlusion & textarea clipping fixes", () => {
  test("computeAssistantThreadSignature tracks streaming, thinking, thinkingStreaming, and traceSteps transitions", () => {
    const baseItem: AssistantItem = {
      id: "turn-live-1",
      ts: 1700000000000,
      role: "assistant",
      text: "",
      streaming: true,
      traceSteps: [{ id: "s1", kind: "tool", title: "搜索网页", status: "running" }],
    };
    const stepDoneItem: AssistantItem = {
      ...baseItem,
      traceSteps: [{ id: "s1", kind: "tool", title: "搜索网页", status: "done", detail: "找到 3 条结果" }],
    };
    const stepAddedItem: AssistantItem = {
      ...stepDoneItem,
      traceSteps: [
        ...stepDoneItem.traceSteps!,
        { id: "s2", kind: "tool", title: "截取画面", status: "running" },
      ],
    };
    const thinkingItem: AssistantItem = {
      ...stepAddedItem,
      thinking: "正在分析云游戏画面状态",
      thinkingStreaming: true,
    };
    const finishedStreamingFlagOnly: AssistantItem = {
      ...thinkingItem,
      streaming: false,
      thinkingStreaming: false,
    };

    const sigA = scrollFocusMod.computeAssistantThreadSignature([baseItem], true, "在查 1 项");
    const sigB = scrollFocusMod.computeAssistantThreadSignature([stepDoneItem], true, "在查 1 项");
    const sigC = scrollFocusMod.computeAssistantThreadSignature([stepAddedItem], true, "在查 1 项");
    const sigD = scrollFocusMod.computeAssistantThreadSignature([thinkingItem], true, "在查 1 项");
    const sigE = scrollFocusMod.computeAssistantThreadSignature([finishedStreamingFlagOnly], true, "在查 1 项");

    assert.notEqual(sigA, sigB, "traceSteps status/detail change must update thread signature");
    assert.notEqual(sigB, sigC, "appending a traceStep while text is empty must update thread signature");
    assert.notEqual(sigC, sigD, "thinking delta must update thread signature");
    assert.notEqual(sigD, sigE, "streaming flag transition must update thread signature");
  });

  test("evaluateAssistantScrollTransition & shouldRenderStandaloneThinkingOrb prevent false unpin and duplicate orb thrash", () => {
    const mod = scrollFocusMod as Record<string, unknown>;
    assert.equal(typeof mod.evaluateAssistantScrollTransition, "function", "evaluateAssistantScrollTransition must be exported");
    assert.equal(typeof mod.shouldRenderStandaloneThinkingOrb, "function", "shouldRenderStandaloneThinkingOrb must be exported");

    const evaluate = mod.evaluateAssistantScrollTransition as (input: {
      wasPinned: boolean;
      prevScrollTop: number;
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
      hasUpwardUserIntent: boolean;
      isProgrammatic: boolean;
    }) => {
      pinned: boolean;
      shouldRestoreBottom: boolean;
      showJumpToLatest: boolean;
      nextRecordedScrollTop: number;
    };

    const shouldOrb = mod.shouldRenderStandaloneThinkingOrb as (
      items: readonly AssistantItem[],
      busy: boolean,
    ) => boolean;

    // WebKit shrink-then-grow race without user upward intent MUST stay pinned and restore bottom
    const passiveRace = evaluate({
      wasPinned: true,
      prevScrollTop: 1000,
      scrollTop: 952,
      scrollHeight: 1612,
      clientHeight: 600,
      hasUpwardUserIntent: false,
      isProgrammatic: false,
    });
    assert.equal(passiveRace.pinned, true);
    assert.equal(passiveRace.shouldRestoreBottom, true);
    assert.equal(passiveRace.showJumpToLatest, false);

    // Genuine user upward wheel even within <72px near-bottom band MUST unpin immediately (0ms lag)
    const activeUserUp = evaluate({
      wasPinned: true,
      prevScrollTop: 1000,
      scrollTop: 984,
      scrollHeight: 1600,
      clientHeight: 600,
      hasUpwardUserIntent: true,
      isProgrammatic: false,
    });
    assert.equal(activeUserUp.pinned, false);
    assert.equal(activeUserUp.shouldRestoreBottom, false);

    // Duplicate orb check: active multi-step draft turn already rendered in AssistantMessages owns the turn indicator
    const midRoundItem: AssistantItem = {
      id: "a-round-7",
      ts: 1700000000000,
      role: "assistant",
      text: "",
      steps: ["搜索网页", "打开网页", "截取画面"],
    };
    assert.equal(shouldOrb([midRoundItem], true), false, "mid-round assistant item with steps must not spawn a duplicate standalone thinking orb");
    assert.equal(shouldOrb([{ id: "u1", ts: 1, role: "user", text: "你好" }], true), true, "before assistant item arrives, standalone orb renders");
  });

  test("PBT (300 runs): scroll pinning state machine never false-unpins on passive layout shifts and always yields to user upward intent", () => {
    const mod = scrollFocusMod as Record<string, unknown>;
    assert.equal(typeof mod.evaluateAssistantScrollTransition, "function");
    const evaluate = mod.evaluateAssistantScrollTransition as (input: {
      wasPinned: boolean;
      prevScrollTop: number;
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
      hasUpwardUserIntent: boolean;
      isProgrammatic: boolean;
    }) => {
      pinned: boolean;
      shouldRestoreBottom: boolean;
      showJumpToLatest: boolean;
      nextRecordedScrollTop: number;
    };

    const rng = createMulberry32(0x0340_a11ce);
    for (let run = 0; run < 300; run += 1) {
      const clientHeight = 400 + Math.floor(rng() * 500);
      let scrollHeight = clientHeight + 300 + Math.floor(rng() * 2000);
      let pinned = true;
      let scrollTop = scrollHeight - clientHeight;
      let prevScrollTop = scrollTop;

      const steps = 15 + Math.floor(rng() * 25);
      for (let step = 0; step < steps; step += 1) {
        const kind = Math.floor(rng() * 5);
        if (kind === 0) {
          // Passive shrink-then-grow race (no upward user intent)
          const shrink = 10 + Math.floor(rng() * 90);
          const grow = shrink + Math.floor(rng() * 80);
          const clampedTop = Math.max(0, scrollHeight - shrink - clientHeight);
          scrollHeight = scrollHeight - shrink + grow;
          scrollTop = Math.min(scrollTop, clampedTop);
          const res = evaluate({
            wasPinned: pinned,
            prevScrollTop,
            scrollTop,
            scrollHeight,
            clientHeight,
            hasUpwardUserIntent: false,
            isProgrammatic: false,
          });
          if (pinned) {
            assert.equal(res.pinned, true, `run=${run} step=${step}: passive shrink-then-grow must never false-unpin`);
            assert.equal(res.showJumpToLatest, false);
            if (res.shouldRestoreBottom) {
              scrollTop = scrollHeight - clientHeight;
            }
          }
          pinned = res.pinned;
          prevScrollTop = res.nextRecordedScrollTop;
        } else if (kind === 1) {
          // User upward wheel/drag
          const deltaUp = 8 + Math.floor(rng() * 220);
          const nextTop = Math.max(0, scrollTop - deltaUp);
          if (nextTop < prevScrollTop - 1) {
            scrollTop = nextTop;
            const res = evaluate({
              wasPinned: pinned,
              prevScrollTop,
              scrollTop,
              scrollHeight,
              clientHeight,
              hasUpwardUserIntent: true,
              isProgrammatic: false,
            });
            assert.equal(res.pinned, false, `run=${run} step=${step}: active upward user scroll must immediately unpin`);
            assert.equal(res.shouldRestoreBottom, false);
            pinned = res.pinned;
            prevScrollTop = res.nextRecordedScrollTop;
          }
        } else if (kind === 2) {
          // User scrolls all the way back to bottom
          scrollTop = scrollHeight - clientHeight;
          const res = evaluate({
            wasPinned: pinned,
            prevScrollTop,
            scrollTop,
            scrollHeight,
            clientHeight,
            hasUpwardUserIntent: false,
            isProgrammatic: false,
          });
          assert.equal(res.pinned, true, `run=${run} step=${step}: reaching bottom must re-pin`);
          assert.equal(res.showJumpToLatest, false);
          pinned = res.pinned;
          prevScrollTop = res.nextRecordedScrollTop;
        } else if (kind === 3) {
          // Programmatic scroll sync
          if (pinned) scrollTop = scrollHeight - clientHeight;
          const res = evaluate({
            wasPinned: pinned,
            prevScrollTop,
            scrollTop,
            scrollHeight,
            clientHeight,
            hasUpwardUserIntent: false,
            isProgrammatic: true,
          });
          assert.equal(res.pinned, pinned);
          prevScrollTop = res.nextRecordedScrollTop;
        } else {
          // User sends a new message -> explicit pin
          pinned = true;
          scrollTop = scrollHeight - clientHeight;
          prevScrollTop = scrollTop;
        }
      }
    }
  });

  test("resizeComposerTextarea resets WebKit residual scrollTop/scrollLeft on cached single-line clear (300-run PBT)", () => {
    const makeFakeTextarea = () =>
      ({
        value: "",
        clientWidth: 620,
        clientHeight: 36,
        scrollHeight: 36,
        scrollTop: 0,
        scrollLeft: 0,
        style: { height: "", overflowY: "" },
      }) as unknown as HTMLTextAreaElement;

    const ta = makeFakeTextarea();
    // Seed cache at single-line minPx (36px, overflowY="hidden")
    resizeComposerTextarea(ta, false);
    assert.equal(ta.style.height, "36px");
    assert.equal(ta.style.overflowY, "hidden");

    // Simulate WebKit internal caret scroll during voice/IME paste right before submit clear
    ta.value = "你去玩下云蓝色星原用我家里的mac";
    ta.scrollTop = 14;
    ta.scrollLeft = 8;
    // Clear back to empty while cached.height === cached.minPx && cached.overflowY === "hidden"
    ta.value = "";
    resizeComposerTextarea(ta, false);
    assert.equal(ta.scrollTop, 0, "clearing textarea must reset residual WebKit scrollTop to 0 so placeholder is never clipped");
    assert.equal(ta.scrollLeft, 0, "clearing textarea must reset residual scrollLeft to 0");

    // 300-run PBT across arbitrary single-line / multi-line / IME transitions
    const rng = createMulberry32(0x0340_c0de);
    for (let i = 0; i < 300; i += 1) {
      const el = makeFakeTextarea();
      const steps = 6 + Math.floor(rng() * 10);
      for (let s = 0; s < steps; s += 1) {
        const empty = rng() < 0.4;
        const composing = !empty && rng() < 0.3;
        const lines = empty ? 1 : 1 + Math.floor(rng() * 10);
        el.value = empty ? "" : "测试输入内容".repeat(lines);
        (el as unknown as { scrollHeight: number }).scrollHeight = Math.max(36, lines * 24 + 12);
        el.scrollTop = Math.floor(rng() * 60);
        el.scrollLeft = Math.floor(rng() * 25);
        resizeComposerTextarea(el, composing);
        if (el.value.length === 0) {
          assert.equal(el.scrollTop, 0, `PBT run=${i} step=${s}: empty textarea must always have scrollTop === 0`);
          assert.equal(el.scrollLeft, 0, `PBT run=${i} step=${s}: empty textarea must always have scrollLeft === 0`);
        } else if (!composing && el.style.overflowY === "hidden") {
          assert.equal(el.scrollTop, 0, `PBT run=${i} step=${s}: non-scrollable hidden-overflow textarea must have scrollTop === 0`);
        }
      }
    }
  });

  test("CSS & component wiring enforce overflow-anchor:none, dynamic composer clearance, preventScroll focus, and edge-triggered PiP scope_mismatch", () => {
    const assistantCallCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8");
    const assistantViewSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/AssistantView.tsx"), "utf8");
    const pipSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AiBrowserFloatingPiP.tsx"), "utf8");

    assert.match(assistantCallCss, /overflow-anchor:\s*none/, "asst-chat-scroll must disable browser top-card scroll anchoring");
    assert.match(assistantCallCss, /--asst-composer-clearance/, "asst-chat-scroll must reserve dynamic bottom clearance for composer");
    assert.doesNotMatch(
      assistantViewSrc,
      /if\s*\(\s*!el\s*\|\|\s*\(hasThread\s*&&\s*typeof ResizeObserver\s*!==\s*"undefined"\)\s*\)\s*return;/,
      "useLayoutEffect must not short-circuit when ResizeObserver exists",
    );
    assert.doesNotMatch(
      pipSrc,
      /const sig = `\$\{entry\.id\}\|\$\{keysSig\}`/,
      "PiP scope_mismatch telemetry must not re-fire on every activeAgentKeys tab switch",
    );
  });
});
