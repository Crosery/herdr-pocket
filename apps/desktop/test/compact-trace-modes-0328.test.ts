import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { ToolStep, TurnEntry } from "../src/lib/chatFold.ts";
import {
  buildDeepSeekFooterPhase,
  buildDeepSeekHeaderSummary,
  classifyTraceEntry,
  COMPACT_TRACE_MAX_T3_FILE_PILLS,
  COMPACT_TRACE_STYLE_OPTIONS,
  DEFAULT_COMPACT_TRACE_STYLE,
  extractT3FileDiffPills,
  formatCompactDuration,
  getCompactTraceStyle,
  normalizeCompactTraceStyle,
  resetCompactTraceStyleForTest,
  setCompactTraceStyle,
  shouldAutoFollowTraceScroll,
  shouldTickTraceElapsed,
  subscribeCompactTraceStyle,
  type ActivityGroupRow,
} from "../src/lib/compactTraceMode.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { CompactTraceStyleControl, CompactTraceViewport } = await import(
  "../src/components/CompactTraceViewport.tsx"
);

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

function makeTool(
  id: string,
  name: string,
  category: ToolStep["category"],
  summary: string,
  opts?: Partial<ToolStep>,
): ToolStep {
  return {
    id,
    callId: `call-${id}`,
    name,
    category,
    summary,
    input: opts?.input ?? { command: summary },
    running: opts?.running ?? false,
    isError: opts?.isError ?? false,
    ts: opts?.ts ?? 1_700_000_000_000,
    result: opts?.result,
  };
}

function buildImage52SampleRow(running = true): ActivityGroupRow {
  const baseTs = 1_700_000_000_000;
  const tools: ToolStep[] = [
    makeTool("t1", "run_command", "run", "Analyze ASS file tags, styles and structure", { ts: baseTs + 1000 }),
    makeTool("t2", "run_command", "run", "Show subtitle event lines and tag usage", { ts: baseTs + 8000 }),
    makeTool("t3", "search_grep", "search", "Search for libass, vapoursynth plugins and fonts", { ts: baseTs + 15_000 }),
    makeTool("t4", "read_file", "read", "apps/desktop/src/components/ChatTimeline.tsx", {
      input: { Path: "apps/desktop/src/components/ChatTimeline.tsx" },
      ts: baseTs + 22_000,
    }),
    makeTool("t5", "edit_file", "edit", "apps/desktop/src/components/CompactTraceViewport.tsx", {
      input: {
        Path: "apps/desktop/src/components/CompactTraceViewport.tsx",
        Target: "oldLine1\noldLine2",
        Replacement: "newLine1\nnewLine2\nnewLine3\nnewLine4",
      },
      ts: baseTs + 35_000,
    }),
    makeTool("t6", "manage_task", "other", "bash-ce81bd41ec4f4ef0 · 已请求取消", {
      input: { Action: "kill", TaskId: "bash-ce81bd41ec4f4ef0" },
      ts: baseTs + 50_000,
    }),
    makeTool("t7", "run_command", "run", "Analyze ASS structure: dialogue groups and tags", {
      ts: baseTs + 75_000,
    }),
  ];

  const entries: TurnEntry[] = [
    { kind: "tool", id: "t1", step: tools[0]!, ts: tools[0]!.ts },
    {
      kind: "thinking",
      id: "th1",
      text: "Interesting! The ffmpeg build is missing libass. There's vapoursynth installed via brew.",
      ts: baseTs + 5000,
    },
    { kind: "tool", id: "t2", step: tools[1]!, ts: tools[1]!.ts },
    { kind: "tool", id: "t3", step: tools[2]!, ts: tools[2]!.ts },
    { kind: "thinking", id: "th2", text: "Key findings:\n- Font tags use horizontal shift\n- Fallback to Noto Sans CJK", ts: baseTs + 19_000 },
    { kind: "tool", id: "t4", step: tools[3]!, ts: tools[3]!.ts },
    { kind: "tool", id: "t5", step: tools[4]!, ts: tools[4]!.ts },
    { kind: "tool", id: "t6", step: tools[5]!, ts: tools[5]!.ts },
    { kind: "tool", id: "t7", step: tools[6]!, ts: tools[6]!.ts },
    {
      kind: "thinking",
      id: "th3",
      text: "Oh wait. Maybe `\\fshp` is not x offset but horizontal scaling for character spread.",
      ts: baseTs + 140_000,
      streaming: running,
    },
  ];

  return {
    kind: "activity_group",
    id: "grp-image-52",
    ts: baseTs,
    endTs: baseTs + 140_000,
    tools,
    thoughts: entries.filter((e) => e.kind === "thinking").map((e) => e.text),
    notes: [],
    entries,
    latestThought: "Oh wait. Maybe `\\fshp` is not x offset but horizontal scaling for character spread.",
    running,
    streamingThinking: running,
    failedCount: 0,
    headline: "执行了 7 个工具",
    detailLine: "Analyze ASS structure: dialogue groups and tags",
    series: [
      { name: "run_command", category: "run", count: 3, running: false, error: false },
      { name: "edit_file", category: "edit", count: 1, running: false, error: false },
    ],
    defaultOpen: running,
    hasFollowingAssistant: !running,
  };
}

describe("Multi-Mode Execution Trace Viewport (DeepSeek Harness + T3 Code + Detailed)", () => {
  test("persisted trace mode store defaults to detailed (original ChatUI) and switches cleanly across all 3 modes", () => {
    resetCompactTraceStyleForTest();
    assert.equal(DEFAULT_COMPACT_TRACE_STYLE, "detailed");
    assert.equal(getCompactTraceStyle(), "detailed");
    assert.equal(COMPACT_TRACE_STYLE_OPTIONS.length, 3);
    assert.equal(normalizeCompactTraceStyle("t3"), "t3");
    assert.equal(normalizeCompactTraceStyle("deepseek"), "deepseek");
    assert.equal(normalizeCompactTraceStyle("detailed"), "detailed");
    assert.equal(normalizeCompactTraceStyle("unknown-mode"), "detailed");

    let notifyCount = 0;
    const unsub = subscribeCompactTraceStyle(() => {
      notifyCount += 1;
    });
    setCompactTraceStyle("t3");
    assert.equal(getCompactTraceStyle(), "t3");
    setCompactTraceStyle("t3"); // no-op when unchanged
    setCompactTraceStyle("deepseek");
    assert.equal(getCompactTraceStyle(), "deepseek");
    setCompactTraceStyle("detailed");
    assert.equal(getCompactTraceStyle(), "detailed");
    assert.equal(notifyCount, 3);
    unsub();
  });

  test("classifies DeepSeek Harness step verbs, live header summary, and dynamic/settled footer phases", () => {
    const liveRow = buildImage52SampleRow(true);
    const classified = liveRow.entries.map(classifyTraceEntry);
    const verbs = classified.map((c) => c.verb);

    assert.ok(verbs.includes("运行命令"), "shell command must map to 运行命令");
    assert.ok(verbs.includes("思考"), "thinking entry must map to 思考");
    assert.ok(verbs.includes("搜索代码"), "grep/search must map to 搜索代码");
    assert.ok(verbs.includes("读取文件"), "read_file must map to 读取文件");
    assert.ok(verbs.includes("编辑文件"), "edit_file must map to 编辑文件");
    assert.ok(verbs.includes("取消后台任务"), "manage_task kill must map to 取消后台任务");

    const liveHeader = buildDeepSeekHeaderSummary(liveRow, classified, true);
    assert.equal(liveHeader.leadText, "执行了命令并已调用工具，正在思考下一步");
    assert.match(liveHeader.snippet, /Oh wait/);

    assert.equal(formatCompactDuration(18), "18 秒");
    assert.equal(formatCompactDuration(140), "2 分 20 秒");
    assert.equal(formatCompactDuration(3660), "1 时 1 分");

    const liveFooter = buildDeepSeekFooterPhase(liveRow, true, 140);
    assert.equal(liveFooter.phaseKind, "thinking");
    assert.equal(liveFooter.text, "深度推演中，用时 2 分 20 秒 …");

    const runningCmdRow: ActivityGroupRow = {
      ...liveRow,
      activeStep: makeTool("t-run", "run_command", "run", "pnpm test", { running: true }),
    };
    const cmdFooter = buildDeepSeekFooterPhase(runningCmdRow, true, 18);
    assert.equal(cmdFooter.phaseKind, "shell");
    assert.equal(cmdFooter.text, "执行命令中，用时 18 秒 …");

    const doneRow = buildImage52SampleRow(false);
    const doneFooter = buildDeepSeekFooterPhase(doneRow, false, 0);
    assert.equal(doneFooter.phaseKind, "done");
    assert.equal(doneFooter.text, "已完成，共 10 步 · 用时 2 分 20 秒");
  });

  test("smart auto-follow pauses when user scrolls up and elapsed timer gates strictly for zero background CPU", () => {
    assert.equal(shouldAutoFollowTraceScroll({ scrollTop: 320, scrollHeight: 600, clientHeight: 276 }), true);
    assert.equal(shouldAutoFollowTraceScroll({ scrollTop: 300, scrollHeight: 600, clientHeight: 276 }), true);
    assert.equal(shouldAutoFollowTraceScroll({ scrollTop: 180, scrollHeight: 600, clientHeight: 276 }), false);

    assert.equal(
      shouldTickTraceElapsed({ groupActive: true, isVisible: true, documentHidden: false, windowFocused: true }),
      true,
    );
    assert.equal(
      shouldTickTraceElapsed({ groupActive: false, isVisible: true, documentHidden: false, windowFocused: true }),
      false,
    );
    assert.equal(
      shouldTickTraceElapsed({ groupActive: true, isVisible: false, documentHidden: false, windowFocused: true }),
      false,
    );
    assert.equal(
      shouldTickTraceElapsed({ groupActive: true, isVisible: true, documentHidden: true, windowFocused: true }),
      false,
    );
    assert.equal(
      shouldTickTraceElapsed({ groupActive: true, isVisible: true, documentHidden: false, windowFocused: false }),
      false,
    );
  });

  test("T3 Code mode extracts diff/file pills and both DeepSeek & T3 modes render cleanly via SSR", () => {
    const liveRow = buildImage52SampleRow(true);
    const pills = extractT3FileDiffPills(liveRow.tools);
    assert.ok(pills.length >= 2 && pills.length <= COMPACT_TRACE_MAX_T3_FILE_PILLS);
    assert.equal(pills[0]?.fileName, "CompactTraceViewport.tsx");
    assert.equal(pills[0]?.edited, true);
    assert.ok((pills[0]?.added ?? 0) > 0 && (pills[0]?.removed ?? 0) > 0);

    const dsHtml = renderToStaticMarkup(
      createElement(CompactTraceViewport, {
        mode: "deepseek",
        row: liveRow,
        groupActive: true,
      }),
    );
    assert.match(dsHtml, /data-testid="compact-trace-deepseek-header"/);
    assert.match(dsHtml, /data-testid="compact-trace-deepseek-viewport"/);
    assert.match(dsHtml, /data-testid="compact-trace-deepseek-footer"/);
    assert.doesNotMatch(dsHtml, /compact-trace-mode-switcher|ctv-mode-switch/);
    assert.match(dsHtml, /执行了命令并已调用工具，正在思考下一步/);
    assert.match(dsHtml, /取消后台任务/);
    assert.match(dsHtml, /深度推演中，用时/);
    // Preserves live streaming thinking markers required by chatSseStream120fps contract
    assert.match(dsHtml, /思考中…/);
    assert.match(dsHtml, /t3-inline-think-block/);
    assert.match(dsHtml, /data-thinking-streaming="true"/);

    const t3Html = renderToStaticMarkup(
      createElement(CompactTraceViewport, {
        mode: "t3",
        row: liveRow,
        groupActive: true,
      }),
    );
    assert.match(t3Html, /data-testid="compact-trace-t3-bar"/);
    assert.match(t3Html, /10 步/);
    assert.match(t3Html, /CompactTraceViewport\.tsx/);
    assert.match(t3Html, /思考中…/);
    assert.match(t3Html, /t3-inline-think-block/);
    assert.match(t3Html, /data-thinking-streaming="true"/);

    const settingsHtml = renderToStaticMarkup(createElement(CompactTraceStyleControl));
    assert.match(settingsHtml, /精简流/);
    assert.match(settingsHtml, /极简/);
    assert.match(settingsHtml, /完整/);
    assert.doesNotMatch(settingsHtml, /DS 流|T3 轨|DeepSeek 精简流|T3 极简轨/);
    assert.doesNotMatch(dsHtml, /DS 流|T3 轨/);
  });

  test("CSS/UI guardrails & 500-step high-load stress check (fixed 276px viewport, fade masks, pause states, zero green/emoji/:has)", () => {
    const css = readFileSync(new URL("../src/styles/compact-trace.css", import.meta.url), "utf8");
    const tsx = readFileSync(new URL("../src/components/CompactTraceViewport.tsx", import.meta.url), "utf8");
    const lib = readFileSync(new URL("../src/lib/compactTraceMode.ts", import.meta.url), "utf8");

    assert.match(css, /\.ctv-ds-viewport\s*\{[^}]*max-height:\s*276px[^}]*overflow-y:\s*auto/s);
    assert.match(css, /\.ctv-ds-item\s*\{[^}]*flex:\s*none/s, "DeepSeek rows must never flex-shrink inside fixed viewport");
    assert.match(css, /\.ctv-t3-step-card\s*\{[^}]*flex:\s*none/s, "T3 step cards must never flex-shrink inside scrollable rail");
    // BUG-TRACE-COLD-OPEN-AND-T3-NARROW-01: frame-0 inline maxHeight + ResizeObserver + CSS-ready settle + narrow T3 container query
    assert.match(tsx, /style=\{\{\s*maxHeight:\s*`\$\{COMPACT_TRACE_VIEWPORT_MAX_HEIGHT_PX\}px`,\s*overflowY:\s*"auto"\s*\}\}/);
    assert.match(tsx, /new ResizeObserver\(/);
    assert.match(tsx, /compactTraceCssReady/);
    assert.match(css, /container-type:\s*inline-size/);
    assert.match(css, /@container\s+ctv-trace\s*\(max-width:\s*580px\)/);
    assert.match(css, /\.ctv-t3-bar\s*\{[^}]*overflow:\s*hidden/s);
    assert.match(css, /\.ctv-ds-viewport\.has-fade-top/);
    assert.match(css, /\.ctv-ds-viewport\.has-fade-bottom/);
    assert.match(css, /\.ctv-ds-viewport\.has-fade-both/);

    for (const guard of [
      "@media (prefers-reduced-motion: reduce)",
      ':root[data-app-focused="false"]',
      ':root[data-window-hidden="1"]',
      ':root[data-window-idle="1"]',
      ":root[data-idle]",
      ":root[data-calm]",
      ":root[data-blurred]",
      ":root[data-user-idle]",
      ".chat-pane-layer.is-hidden",
      ".v3-tab-layer.is-hidden",
    ]) {
      assert.ok(css.includes(guard), `compact-trace.css must pause animations under ${guard}`);
    }

    assert.doesNotMatch(css, /#(?:fff|ffffff|000|000000)\b/i, "compact-trace.css must not hardcode #fff/#000");
    assert.doesNotMatch(css, /#(?:15803d|16a34a|22c55e|10b981)|var\(--mint-text\)/i, "must not use bright green");
    assert.doesNotMatch(css, /:has\(/, "compact-trace.css must not use :has()");
    assert.doesNotMatch(css, EMOJI_RE, "compact-trace.css must not contain Emoji");
    for (const [name, src] of [
      ["CompactTraceViewport.tsx", tsx],
      ["compactTraceMode.ts", lib],
    ] as const) {
      assert.doesNotMatch(src, EMOJI_RE, `${name} must not contain Emoji`);
      assert.doesNotMatch(src, /<select[\s>]|type=["']checkbox["']|\bwindow\.(?:confirm|alert|prompt)\s*\(/, `${name} must obey ui-component-rules.md`);
    }

    // 500-step high-load streaming stress check
    const t0 = performance.now();
    const bigEntries: TurnEntry[] = Array.from({ length: 500 }, (_, i) =>
      i % 3 === 0
        ? { kind: "thinking", id: `th-${i}`, text: `Reasoning step #${i} analyzing architecture`, ts: 1000 + i * 100 }
        : {
            kind: "tool",
            id: `tl-${i}`,
            step: makeTool(`tl-${i}`, i % 2 === 0 ? "run_command" : "edit_file", i % 2 === 0 ? "run" : "edit", `step-${i}`, {
              input: { Path: `src/mod-${i % 10}.ts`, Target: "a", Replacement: "b\nc" },
              ts: 1000 + i * 100,
            }),
            ts: 1000 + i * 100,
          },
    );
    const bigClassified = bigEntries.map(classifyTraceEntry);
    const bigTools = bigEntries.filter((e): e is Extract<TurnEntry, { kind: "tool" }> => e.kind === "tool").map((e) => e.step);
    const bigRow: ActivityGroupRow = {
      ...buildImage52SampleRow(true),
      entries: bigEntries,
      tools: bigTools,
    };
    const hdr = buildDeepSeekHeaderSummary(bigRow, bigClassified, true);
    const ftr = buildDeepSeekFooterPhase(bigRow, true, 125);
    const pills = extractT3FileDiffPills(bigTools);
    const elapsedMs = performance.now() - t0;
    assert.ok(hdr.leadText.length > 0 && ftr.text.includes("2 分 5 秒") && pills.length === COMPACT_TRACE_MAX_T3_FILE_PILLS);
    assert.ok(elapsedMs < 150, `500-step trace synthesis must stay fast, took ${elapsedMs.toFixed(1)}ms`);
  });
});
