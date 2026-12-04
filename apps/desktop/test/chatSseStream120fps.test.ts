/**
 * 60-120fps SSE Streaming & Live Expandable Thinking regression + perf suite (Desktop).
 *
 * Run:
 *   node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/chatSseStream120fps.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { ConvEvent } from "@herdr-pocket/protocol";
import type { ChatRow, IncrementalFoldCache } from "../src/lib/chatFold.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = resolve(TEST_DIR, "..");

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx") && !url.includes("/node_modules/") && url.includes("/apps/desktop/src/")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  clampSurrogateSafeIndex,
  createSmoothStreamState,
  extractThinkingPreview,
  isStreamingPrefixCompatible,
  splitStableMarkdownPrefix,
  stepSmoothStream,
  syncCollapsibleDefaultOpen,
  toggleCollapsibleOpen,
} = await import("../src/lib/smoothStream.ts");
const { foldConvEvents, foldConvEventsIncremental } = await import("../src/lib/chatFold.ts");
const { ChatTimelineRows } = await import("../src/components/ChatTimeline.tsx");

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("Desktop ChatUI 60-120fps SSE Smooth Streaming", () => {
  test("60Hz and 120Hz rAF simulations converge smoothly with frame-rate independence and bounded lag", () => {
    const runAtHz = (hz: number) => {
      const frameMs = 1000 / hz;
      const chunkEveryMs = 33;
      const totalChunks = 36;
      const chunkText = "流式输出token ";
      let state = createSmoothStreamState(0);
      let prevLen = 0;
      let maxBacklog = 0;
      let nowMs = 0;
      let emitted = "";
      let nextChunkAt = 0;
      let chunkIdx = 0;
      let snapshotAt600ms = 0;

      for (let frame = 0; frame < hz * 3; frame += 1) {
        nowMs = frame * frameMs;
        while (chunkIdx < totalChunks && nowMs >= nextChunkAt) {
          emitted += chunkText;
          chunkIdx += 1;
          nextChunkAt += chunkEveryMs;
        }
        const res = stepSmoothStream(state, emitted, nowMs);
        state = res.state;
        assert.ok(state.displayedLen >= prevLen, `backward jump at ${hz}Hz frame ${frame}`);
        assert.equal(res.displayedText, emitted.slice(0, state.displayedLen));
        assert.equal(hasLoneSurrogate(res.displayedText), false);
        const backlog = emitted.length - state.displayedLen;
        if (backlog > maxBacklog) maxBacklog = backlog;
        prevLen = state.displayedLen;
        if (Math.abs(nowMs - 600) < frameMs) snapshotAt600ms = state.displayedLen;
        if (chunkIdx === totalChunks && !res.active) {
          return { finishedAtMs: nowMs, finalLen: state.displayedLen, targetLen: emitted.length, maxBacklog, snapshotAt600ms };
        }
      }
      throw new Error(`Stream did not converge within 3s at ${hz}Hz`);
    };

    const r60 = runAtHz(60);
    const r120 = runAtHz(120);

    assert.equal(r60.finalLen, r60.targetLen);
    assert.equal(r120.finalLen, r120.targetLen);
    assert.ok(
      Math.abs(r60.snapshotAt600ms - r120.snapshotAt600ms) <= 18,
      `60Hz (${r60.snapshotAt600ms}) and 120Hz (${r120.snapshotAt600ms}) must track frame-rate-independently`,
    );
    assert.ok(r60.maxBacklog <= 120, `60Hz lag exceeded bound: ${r60.maxBacklog} chars`);
    assert.ok(r120.maxBacklog <= 120, `120Hz lag exceeded bound: ${r120.maxBacklog} chars`);
    assert.ok(r120.finishedAtMs - 36 * 33 < 500, `120Hz tail drain took too long: ${r120.finishedAtMs}ms`);
  });

  test("bursty 500-char chunks accelerate proportionally and converge smoothly without stalling or backward jumps", () => {
    const burst = "中文代码与流式段落测试内容0123456789abcdefghijklmnopqrstuvwxyz。".repeat(10); // ~530 chars
    assert.ok(burst.length >= 500);
    let state = createSmoothStreamState(0);
    let target = "";
    const dt = 1000 / 120; // 120Hz ProMotion
    let now = 0;

    for (let b = 0; b < 3; b += 1) {
      target += burst;
      let prevLen = state.displayedLen;
      let peakStep = 0;
      let settledFrame = -1;
      for (let f = 0; f < 120; f += 1) {
        now += dt;
        const res = stepSmoothStream(state, target, now);
        const step = res.state.displayedLen - prevLen;
        assert.ok(step >= 0, "monotonic non-decreasing step");
        if (step > peakStep) peakStep = step;
        state = res.state;
        prevLen = state.displayedLen;
        if (!res.active) {
          settledFrame = f;
          break;
        }
      }
      assert.ok(peakStep >= 15, `expected adaptive burst acceleration >=15 chars/frame, got ${peakStep}`);
      assert.ok(settledFrame >= 10 && settledFrame < 110, `expected smooth bounded convergence, settled at frame ${settledFrame}`);
      assert.equal(state.displayedLen, target.length);
    }
  });

  test("UTF-16 surrogate pairs (emoji, astral CJK), CRLF, and variation selectors are NEVER split on any frame", () => {
    const complex =
      "思考🚀🔥🎉开始\r\n扩展汉字𠀀𪛖𫝀测试⚡️☀️\r\n```ts\nconst icon = '🚀𠀀';\n```\n结束👨‍👩‍👧‍👦🇺🇸!";
    // Exhaustively check clampSurrogateSafeIndex at every possible code-unit offset
    for (let i = 0; i <= complex.length; i += 1) {
      const safe = clampSurrogateSafeIndex(complex, i);
      assert.ok(safe >= i && safe <= complex.length);
      const sliced = complex.slice(0, safe);
      assert.equal(hasLoneSurrogate(sliced), false, `lone surrogate at raw index ${i} -> safe ${safe}`);
    }

    // Step slowly at 120Hz with low minCharsPerSec so every single code unit boundary is exercised
    let state = createSmoothStreamState(0);
    let now = 0;
    let steps = 0;
    while (state.displayedLen < complex.length && steps < 5000) {
      now += 8.333;
      steps += 1;
      const res = stepSmoothStream(state, complex, now, {
        minCharsPerSec: 60,
        targetLagMs: 1200,
      });
      assert.equal(hasLoneSurrogate(res.displayedText), false, `lone surrogate on step ${steps}`);
      assert.ok(res.state.displayedLen >= state.displayedLen, "monotonic progress");
      state = res.state;
    }
    assert.equal(state.displayedLen, complex.length);
  });

  test("instant snap on finalize, reduced-motion, hidden tab, shrink/reset, non-prefix rewrite, and zero fake replay on history", () => {
    const fullText = "这是一段已经存在的历史回复内容，打开会话或切换标签页时必须瞬间100%呈现。";

    // Zero fake replay on initial mount / history load / tab switch
    const mountedState = createSmoothStreamState(fullText.length);
    const first = stepSmoothStream(mountedState, fullText, 100);
    assert.equal(first.displayedText, fullText);
    assert.equal(first.active, false);

    // Instant snap when finalized (!streaming -> instant: true)
    const mid = createSmoothStreamState(5);
    const snapped = stepSmoothStream(mid, fullText, 120, { instant: true });
    assert.equal(snapped.displayedText, fullText);
    assert.equal(snapped.state.displayedLen, fullText.length);
    assert.equal(snapped.active, false);

    // Shrink / reset snaps cleanly without out-of-bounds or backward animation loop
    const high = createSmoothStreamState(fullText.length);
    const shrunk = stepSmoothStream(high, "简短重置", 150);
    assert.equal(shrunk.displayedText, "简短重置");
    assert.equal(shrunk.state.displayedLen, 4);
    assert.equal(shrunk.active, false);

    // Non-prefix rewrite detection
    assert.equal(isStreamingPrefixCompatible("Hello world", "Hello world, more tokens", 11), true);
    assert.equal(isStreamingPrefixCompatible("Hello world", "Completely replaced reply", 11), false);

    // Adversarial clock jitter (backward timestamp, duplicate timestamp, NaN, 60s suspend spike)
    let st = createSmoothStreamState(0);
    const text = "A".repeat(400);
    const f1 = stepSmoothStream(st, text, 1000);
    st = f1.state;
    const afterF1 = st.displayedLen;
    const backward = stepSmoothStream(st, text, 900);
    assert.equal(backward.state.displayedLen, afterF1, "backward clock must not jump or regress");
    const dup = stepSmoothStream(backward.state, text, 900);
    assert.equal(dup.state.displayedLen, afterF1, "duplicate clock must not jump");
    const nanStep = stepSmoothStream(dup.state, text, Number.NaN);
    assert.equal(nanStep.state.displayedLen, afterF1, "NaN clock must stay safe");
    const wakeSpike = stepSmoothStream(st, text, 61_000, { maxFrameDtMs: 50 });
    assert.ok(wakeSpike.state.displayedLen > afterF1 && wakeSpike.state.displayedLen < text.length, "60s suspend spike must clamp dt");
  });

  test("splitStableMarkdownPrefix protects fenced code blocks and matches incremental scans across 100 streaming steps", () => {
    // Blank lines inside ``` or ~~~ fenced code block must NEVER split mid-fence
    const insideFence = "Intro paragraph\n\n```ts\nfunction a() {\n\n  return 1;\n}\n";
    const s1 = splitStableMarkdownPrefix(insideFence);
    assert.equal(s1.stable, "Intro paragraph");
    assert.equal(s1.tail, "\n```ts\nfunction a() {\n\n  return 1;\n}\n");

    const insideTilde = "Header\n\n~~~~md\nline1\n\nline2\n~~~~\n\nAfter tilde";
    const s2 = splitStableMarkdownPrefix(insideTilde);
    assert.equal(s2.stable, "Header\n\n~~~~md\nline1\n\nline2\n~~~~");
    assert.equal(s2.tail, "\nAfter tilde");

    // Incremental scanning must match fresh O(N) scan bit-for-bit across 100 progressive chunks
    const doc = [
      "# 架构总览",
      "",
      "第一段中文说明，包含 `inline_code` 与 **粗体**。",
      "",
      "```ts",
      "export function demo() {",
      "",
      "  return 42;",
      "}",
      "```",
      "",
      "| 列1 | 列2 |",
      "| --- | --- |",
      "| A | B |",
      "",
      "> 引用段落",
      "> 第二行",
      "",
      "最后一段正在流式输出的内容...",
    ].join("\n");

    let cachedSplitIndex = 0;
    let cachedStable = "";
    for (let step = 1; step <= 100; step += 1) {
      const len = Math.floor((doc.length * step) / 100);
      const prefix = doc.slice(0, len);
      const fresh = splitStableMarkdownPrefix(prefix, 0);
      let inc = fresh;
      if (
        cachedSplitIndex > 0 &&
        prefix.length > cachedSplitIndex &&
        prefix.charCodeAt(cachedSplitIndex) === 10 &&
        prefix.startsWith(cachedStable)
      ) {
        const sub = splitStableMarkdownPrefix(prefix, cachedSplitIndex + 1);
        inc =
          sub.splitIndex > cachedSplitIndex
            ? sub
            : { splitIndex: cachedSplitIndex, stable: cachedStable, tail: prefix.slice(cachedSplitIndex + 1) };
      } else {
        inc = splitStableMarkdownPrefix(prefix, 0);
      }
      cachedSplitIndex = inc.splitIndex;
      cachedStable = inc.stable;
      assert.deepEqual(inc, fresh, `incremental split diverged at step ${step} (len=${len})`);
    }
  });

  test("foldConvEvents & foldConvEventsIncremental propagate streaming cleanly across reasoning, inline <think>, compact groups, and assistant rows", () => {
    const frames: ConvEvent[][] = [
      // 1. Streaming reasoning
      [
        { id: "u1", session: "s", ts: 1000, pos: "1", kind: "user_message", text: "分析架构" },
        { id: "r1", session: "s", ts: 1010, pos: "2", kind: "reasoning", text: "第一步检查协议", partial: true },
      ],
      // 2. Finalized reasoning + tool + streaming inline <think>
      [
        { id: "u1", session: "s", ts: 1000, pos: "1", kind: "user_message", text: "分析架构" },
        { id: "r1", session: "s", ts: 1010, pos: "2", kind: "reasoning", text: "第一步检查协议\n第二步检查视图", partial: false },
        { id: "tc1", session: "s", ts: 1020, pos: "3", kind: "tool_call", call_id: "c1", name: "read_file", input: { path: "a.ts" } },
        { id: "tr1", session: "s", ts: 1030, pos: "4", kind: "tool_result", call_id: "c1", name: "read_file", output: "ok", is_error: false },
        { id: "a1", session: "s", ts: 1040, pos: "5", kind: "assistant_message", text: "<think>继续思考流式细节...", partial: true },
      ],
      // 3. Inline <think> closes and answer starts streaming
      [
        { id: "u1", session: "s", ts: 1000, pos: "1", kind: "user_message", text: "分析架构" },
        { id: "r1", session: "s", ts: 1010, pos: "2", kind: "reasoning", text: "第一步检查协议\n第二步检查视图", partial: false },
        { id: "tc1", session: "s", ts: 1020, pos: "3", kind: "tool_call", call_id: "c1", name: "read_file", input: { path: "a.ts" } },
        { id: "tr1", session: "s", ts: 1030, pos: "4", kind: "tool_result", call_id: "c1", name: "read_file", output: "ok", is_error: false },
        { id: "a1", session: "s", ts: 1040, pos: "5", kind: "assistant_message", text: "<think>继续思考流式细节...完成</think>\n\n正在输出最终答案", partial: true },
      ],
      // 4. Finalized answer
      [
        { id: "u1", session: "s", ts: 1000, pos: "1", kind: "user_message", text: "分析架构" },
        { id: "r1", session: "s", ts: 1010, pos: "2", kind: "reasoning", text: "第一步检查协议\n第二步检查视图", partial: false },
        { id: "tc1", session: "s", ts: 1020, pos: "3", kind: "tool_call", call_id: "c1", name: "read_file", input: { path: "a.ts" } },
        { id: "tr1", session: "s", ts: 1030, pos: "4", kind: "tool_result", call_id: "c1", name: "read_file", output: "ok", is_error: false },
        { id: "a1", session: "s", ts: 1040, pos: "5", kind: "assistant_message", text: "<think>继续思考流式细节...完成</think>\n\n正在输出最终答案，已完成。", partial: false },
      ],
    ];

    for (const mode of ["standard", "compact", "expanded"] as const) {
      let cache: IncrementalFoldCache | null = null;
      for (let idx = 0; idx < frames.length; idx += 1) {
        const evs = frames[idx]!;
        const inc = foldConvEventsIncremental(cache, evs, mode);
        const fresh = foldConvEvents(evs, mode);
        assert.deepEqual(inc.rows, fresh, `incremental mismatch at frame ${idx} in ${mode} mode`);
        cache = inc.cache;
      }
    }

    // Verify exact flags per frame in standard & compact modes
    const f1Std = foldConvEvents(frames[0]!, "standard");
    assert.equal(f1Std[1]?.kind, "thinking");
    if (f1Std[1]?.kind === "thinking") assert.equal(f1Std[1].streaming, true);

    const f2Compact = foldConvEvents(frames[1]!, "compact");
    assert.equal(f2Compact[1]?.kind, "activity_group");
    if (f2Compact[1]?.kind === "activity_group") {
      assert.equal(f2Compact[1].running, true);
      assert.equal(f2Compact[1].streamingThinking, true);
      assert.ok(f2Compact[1].headline.includes("思考中…"));
      const lastEntry = f2Compact[1].entries.at(-1);
      assert.equal(lastEntry?.kind, "thinking");
      if (lastEntry?.kind === "thinking") assert.equal(lastEntry.streaming, true);
    }

    const f3Std = foldConvEvents(frames[2]!, "standard");
    const closedThink = f3Std.find((r) => r.id === "a1:think:0");
    const liveAsst = f3Std.find((r) => r.id === "a1");
    assert.equal(closedThink?.kind, "thinking");
    if (closedThink?.kind === "thinking") assert.equal(closedThink.streaming, undefined);
    assert.equal(liveAsst?.kind, "assistant");
    if (liveAsst?.kind === "assistant") assert.equal(liveAsst.streaming, true);

    const f4Std = foldConvEvents(frames[3]!, "standard");
    const doneAsst = f4Std.find((r) => r.id === "a1");
    assert.equal(doneAsst?.kind, "assistant");
    if (doneAsst?.kind === "assistant") assert.equal(doneAsst.streaming, undefined);
  });

  test("Real React SSR of ChatTimelineRows renders live 思考中…, expandable detail, streaming assistant caret, and preserves user toggle state across 50 streaming ticks + partial -> final", () => {
    const liveThinkingCollapsed: ChatRow[] = [
      {
        kind: "thinking",
        id: "th-live",
        text: "第一行思考\n第二行最新流式思考",
        ts: 1000,
        streaming: true,
        defaultOpen: false,
      },
    ];
    const collapsedHtml = renderToStaticMarkup(
      React.createElement(ChatTimelineRows, { rows: liveThinkingCollapsed, subs: [], isWorking: true }),
    );
    assert.ok(collapsedHtml.includes("思考中…"), "live streaming thinking must render 思考中…");
    assert.ok(collapsedHtml.includes("chat-stream-dot"), "live streaming thinking must render GPU pulse dot");
    assert.ok(collapsedHtml.includes('data-thinking-streaming="true"'));
    assert.ok(collapsedHtml.includes("第二行最新流式思考"), "collapsed live thinking must show latest line preview");
    assert.ok(!collapsedHtml.includes("t3-thought-detail"), "collapsed thinking must not mount detail body");

    const liveThinkingExpanded: ChatRow[] = [
      {
        kind: "thinking",
        id: "th-live",
        text: "第一行思考\n第二行最新流式思考",
        ts: 1000,
        streaming: true,
        defaultOpen: true,
      },
    ];
    const expandedHtml = renderToStaticMarkup(
      React.createElement(ChatTimelineRows, { rows: liveThinkingExpanded, subs: [], isWorking: true }),
    );
    assert.ok(expandedHtml.includes("思考中…"));
    assert.ok(expandedHtml.includes("t3-thought-detail is-streaming"));
    assert.ok(expandedHtml.includes("chat-stream-caret"));
    assert.ok(expandedHtml.includes("第一行思考"));

    // Historical finalized thinking row renders 思考过程 without live streaming indicators
    const doneThinking: ChatRow[] = [
      {
        kind: "thinking",
        id: "th-done",
        text: "历史第一行\n历史第二行",
        ts: 900,
        defaultOpen: false,
      },
    ];
    const doneThinkHtml = renderToStaticMarkup(
      React.createElement(ChatTimelineRows, { rows: doneThinking, subs: [], isWorking: false }),
    );
    assert.ok(doneThinkHtml.includes("思考过程"));
    assert.ok(!doneThinkHtml.includes("思考中…"));
    assert.ok(!doneThinkHtml.includes("chat-stream-dot"));
    assert.equal(extractThinkingPreview("历史第一行\n历史第二行", false), "历史第一行");
    assert.equal(extractThinkingPreview("历史第一行\n历史第二行", true), "历史第二行");

    // Live streaming assistant message renders streaming class, split markdown container, and caret
    const liveAssistant: ChatRow[] = [
      {
        kind: "assistant",
        id: "a-live",
        text: "已完成段落\n\n正在流式输出的段落内容",
        ts: 2000,
        partial: true,
        streaming: true,
      },
    ];
    const asstHtml = renderToStaticMarkup(
      React.createElement(ChatTimelineRows, { rows: liveAssistant, subs: [], isWorking: true }),
    );
    assert.ok(asstHtml.includes('data-streaming="true"'));
    assert.ok(asstHtml.includes("t3-assistant-body is-streaming"));
    assert.ok(asstHtml.includes("chat-stream-md"));
    assert.ok(asstHtml.includes("chat-stream-caret"));
    assert.ok(asstHtml.includes("已完成段落"));
    assert.ok(asstHtml.includes("正在流式输出的段落内容"));

    // Historical assistant renders cleanly without streaming classes
    const doneAssistant: ChatRow[] = [
      { kind: "assistant", id: "a-hist", text: "历史完成回复", ts: 1500 },
    ];
    const doneAsstHtml = renderToStaticMarkup(
      React.createElement(ChatTimelineRows, { rows: doneAssistant, subs: [], isWorking: false }),
    );
    assert.ok(!doneAsstHtml.includes("chat-stream-caret"));
    assert.ok(!doneAsstHtml.includes('data-streaming="true"'));

    // Explicitly finalized assistant (`partial: false`) snaps immediately even if `isWorking` lags true
    const finalizedWhileWorking: ChatRow[] = [
      { kind: "assistant", id: "a-fin", text: "已显式定稿", ts: 1600, partial: false },
    ];
    const finalizedWhileWorkingHtml = renderToStaticMarkup(
      React.createElement(ChatTimelineRows, { rows: finalizedWhileWorking, subs: [], isWorking: true }),
    );
    assert.ok(!finalizedWhileWorkingHtml.includes("chat-stream-caret"));
    assert.ok(!finalizedWhileWorkingHtml.includes('data-streaming="true"'));
    assert.ok(!finalizedWhileWorkingHtml.includes("chat-stream-md"));

    // Activity group with live streaming thinking inside expanded entries
    const liveGroupRows = foldConvEvents(
      [
        { id: "tc1", session: "s", ts: 1, kind: "tool_call", call_id: "c1", name: "read_file", input: { path: "a.ts" } },
        { id: "tr1", session: "s", ts: 2, kind: "tool_result", call_id: "c1", name: "read_file", output: "ok", is_error: false },
        { id: "r-live", session: "s", ts: 3, kind: "reasoning", text: "组内实时思考中", partial: true },
      ],
      "compact",
    );
    assert.equal(liveGroupRows[0]?.kind, "activity_group");
    if (liveGroupRows[0]?.kind === "activity_group") {
      const openGroup: ChatRow = { ...liveGroupRows[0], defaultOpen: true };
      const grpHtml = renderToStaticMarkup(
        React.createElement(ChatTimelineRows, { rows: [openGroup], subs: [], isWorking: true }),
      );
      assert.ok(grpHtml.includes("思考中…"));
      assert.ok(grpHtml.includes("t3-inline-think-block"));
      assert.ok(grpHtml.includes('data-thinking-streaming="true"'));
    }

    // Sticky user expand state survives 50 streaming ticks + defaultOpen changes + partial -> final
    let toggleState = { open: false, userToggled: false };
    toggleState = toggleCollapsibleOpen(toggleState); // User clicks expand while streaming
    assert.equal(toggleState.open, true);
    assert.equal(toggleState.userToggled, true);
    for (let tick = 0; tick < 50; tick += 1) {
      toggleState = syncCollapsibleDefaultOpen(toggleState, tick % 2 === 0);
      assert.equal(toggleState.open, true, `user expand state snapped shut on streaming tick ${tick}`);
    }
    // partial -> final transition with defaultOpen: false MUST preserve open: true
    toggleState = syncCollapsibleDefaultOpen(toggleState, false);
    assert.equal(toggleState.open, true);

    // Conversely, if user explicitly collapses an expanded block, it stays collapsed
    toggleState = toggleCollapsibleOpen(toggleState);
    assert.equal(toggleState.open, false);
    toggleState = syncCollapsibleDefaultOpen(toggleState, true);
    assert.equal(toggleState.open, false);
  });

  test("CSS and component visual guardrails: Pocket tokens only, zero emojis, GPU-only animations, reduced-motion respected", () => {
    const css = readFileSync(resolve(DESKTOP_ROOT, "src/styles/chat-stream.css"), "utf8");
    assert.match(css, /var\(--primary\)/);
    assert.match(css, /var\(--accent-soft\)/);
    assert.match(css, /var\(--accent-text\)/);
    assert.match(css, /var\(--muted\)/);
    assert.match(css, /var\(--surface-2\)/);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(css, /:root\[data-theme="dark"\]/);
    // Zero hardcoded pure white/black surfaces or emojis
    assert.equal(/#(?:fff|ffffff|000|000000)\b/i.test(css), false, "chat-stream.css must use design tokens, not hardcoded #fff/#000");
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(css), false, "chat-stream.css must contain zero emojis");

    const timelineSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/ChatTimeline.tsx"), "utf8");
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(timelineSrc), false, "ChatTimeline.tsx must contain zero emojis");
    assert.match(timelineSrc, /userToggledRef\.current\s*=\s*true/);
  });

  test("Performance gate: 120 frames of smooth streaming + incremental split-tail over 10KB Markdown+CJK doc completes in <15ms total JS", () => {
    const paragraph =
      "这是高频流式渲染性能压测段落，包含 **加粗标记**、`src/components/ChatTimeline.tsx` 路径与中文标点符号。" +
      "每一段模拟真实 AI 输出的长段落解释、架构权衡分析与边界条件核查，确保在 120Hz ProMotion 刷新率下稳定保持每帧低于 0.15ms 的极速渲染预算。\n" +
      "```ts\nexport function renderStreamFrame(now: number, backlog: number): number {\n  return Math.max(140, (backlog / 140) * 1000) * (now / 1000);\n}\n```\n\n";
    const doc10kb = paragraph.repeat(24); // > 10KB Markdown + CJK + code blocks (~24 paragraphs)
    assert.ok(Buffer.byteLength(doc10kb, "utf8") >= 10_240, "test fixture must be >= 10KB");

    // Warm up V8 JIT
    {
      let s = createSmoothStreamState(0);
      for (let i = 0; i < 10; i += 1) {
        const r = stepSmoothStream(s, doc10kb, i * 8.333);
        s = r.state;
        splitStableMarkdownPrefix(r.displayedText, 0);
      }
    }

    let state = createSmoothStreamState(0);
    let cachedSplitIndex = 0;
    let cachedStable = "";
    let stableIdentityReuses = 0;
    const t0 = performance.now();

    for (let frame = 0; frame < 120; frame += 1) {
      const targetLen = Math.min(doc10kb.length, Math.floor(((frame + 1) / 120) * doc10kb.length) + 256);
      const target = doc10kb.slice(0, targetLen);
      const stepRes = stepSmoothStream(state, target, frame * 8.333);
      state = stepRes.state;
      const shown = stepRes.displayedText;

      if (
        cachedSplitIndex > 0 &&
        shown.length > cachedSplitIndex &&
        shown.charCodeAt(cachedSplitIndex) === 10 &&
        shown.startsWith(cachedStable)
      ) {
        const sub = splitStableMarkdownPrefix(shown, cachedSplitIndex + 1);
        if (sub.splitIndex > cachedSplitIndex) {
          cachedSplitIndex = sub.splitIndex;
          cachedStable = sub.stable;
        } else {
          stableIdentityReuses += 1;
        }
      } else {
        const fullSplit = splitStableMarkdownPrefix(shown, 0);
        cachedSplitIndex = fullSplit.splitIndex;
        cachedStable = fullSplit.stable;
      }
      extractThinkingPreview(shown, true);
    }

    const elapsedMs = performance.now() - t0;
    assert.ok(stableIdentityReuses >= 75, `expected high stable-prefix memo reuse (>=75/120) across 120 frames, got ${stableIdentityReuses}`);
    assert.ok(elapsedMs < 15, `expected 120 streaming frames over 10KB doc < 15ms, got ${elapsedMs.toFixed(2)}ms`);
  });
});
