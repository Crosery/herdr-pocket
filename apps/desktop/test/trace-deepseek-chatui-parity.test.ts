import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { ToolStep, TurnEntry } from "../src/lib/chatFold.ts";
import {
  classifyToolStepAction,
  classifyTraceEntry,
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

const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport.tsx");
const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");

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
    input: opts?.input ?? {},
    running: opts?.running ?? false,
    isError: opts?.isError ?? false,
    ts: opts?.ts ?? 1000,
    result: opts?.result,
  };
}

test("DeepSeek/ChatUI trace parity: browser & desktop actions map to rich distinct semantic icons", () => {
  const cases: Array<[ToolStep, string]> = [
    [makeTool("1", "browser_act", "web", "浏览器 screenshot"), "screenshot"],
    [makeTool("2", "browser_act", "web", "浏览器 click (1050, 680)"), "click"],
    [makeTool("3", "browser_act", "web", "浏览器 wait 1500ms"), "wait"],
    [makeTool("4", "browser_act", "web", "浏览器 fill @e12"), "input"],
    [makeTool("5", "browser_act", "web", "浏览器 scroll down"), "scroll"],
    [makeTool("6", "browser_act", "web", "浏览器 tabs"), "tabs"],
    [makeTool("7", "browser_act", "web", "浏览器 network"), "network"],
    [makeTool("8", "browser_act", "web", "浏览器 open https://example.com"), "web"],
    [makeTool("9", "browser_act", "web", "浏览器 snapshot"), "inspect"],
    [makeTool("10", "web_search", "search", "联网搜索 · 最新文档"), "search"],
    [makeTool("11", "read_file", "read", "查阅代码 src/app.ts"), "read"],
    [makeTool("12", "edit_file", "edit", "编辑代码 src/app.ts"), "edit"],
    [makeTool("13", "run_command", "run", "查看终端输出"), "shell"],
    [makeTool("14", "memory_save", "other", "记住用户习惯"), "memory"],
    [makeTool("15", "reminder_add", "other", "创建日程提醒"), "schedule"],
    [makeTool("16", "tea_ask_peer", "other", "茶会好友请教"), "social"],
    [makeTool("17", "spawn_subagent", "other", "后台从助理"), "subagent"],
  ];

  const seen = new Set<string>();
  for (const [step, expected] of cases) {
    const { iconKind } = classifyToolStepAction(step);
    assert.equal(iconKind, expected, `Expected "${step.summary}" to map to "${expected}", got "${iconKind}"`);
    seen.add(iconKind);
  }
  assert.ok(seen.size >= 15, `Expected at least 15 distinct icon kinds, got ${seen.size}`);
});

test("DeepSeek/ChatUI trace parity: strips redundant verb prefixes and raw markdown asterisks in previews", () => {
  const thEntry: TurnEntry = {
    kind: "thinking",
    id: "th-1",
    text: "**定位弹窗关闭按钮**\n\n先截图确认页面 `canvas` 位置。",
    ts: 100,
  };
  const thCls = classifyTraceEntry(thEntry);
  assert.doesNotMatch(thCls.summary, /\*\*/, "Thinking preview must strip raw ** markdown markers");

  const shotEntry: TurnEntry = {
    kind: "tool",
    id: "t-shot",
    step: makeTool("t-shot", "browser_act", "web", "浏览器 screenshot"),
    ts: 200,
  };
  const shotCls = classifyTraceEntry(shotEntry);
  assert.equal(shotCls.iconKind, "screenshot");
  assert.equal(shotCls.verb, "截取画面");
  assert.doesNotMatch(shotCls.summary, /^截取画面\s*·/);
});

test("DeepSeek/ChatUI trace parity: settled collapsed view uses single hairline header without red error banner", () => {
  const tools: ToolStep[] = [
    makeTool("t1", "browser_act", "web", "浏览器 screenshot", {
      input: { op: "screenshot" },
      result: "1280x720 ok",
      ts: 200,
    }),
    makeTool("t2", "browser_act", "web", "浏览器 click (1050, 680)", {
      input: { op: "click", x: 1050, y: 680 },
      result: "clicked",
      ts: 300,
    }),
    makeTool("t3", "browser_act", "web", "浏览器 wait 1200ms", {
      isError: true,
      result: "超时未就绪",
      ts: 400,
    }),
  ];
  const entries: TurnEntry[] = [
    { kind: "thinking", id: "th1", text: "**定位弹窗关闭按钮**\n\n先截图确认页面位置。", ts: 100 },
    ...tools.map((step) => ({ kind: "tool" as const, id: step.id, step, ts: step.ts })),
  ];
  const row: ActivityGroupRow = {
    kind: "activity_group",
    id: "ag-1",
    ts: 100,
    thoughts: ["**定位弹窗关闭按钮**\n\n先截图确认页面位置。"],
    tools,
    entries,
    hasFollowingAssistant: true,
  };

  // Settled (groupActive: false) defaults to collapsed single-line hairline button with zero red banner
  const settledHtml = renderToStaticMarkup(
    React.createElement(CompactTraceViewport, {
      mode: "deepseek",
      row,
      groupActive: false,
    }),
  );

  assert.match(settledHtml, /data-testid="compact-trace-deepseek-header"/);
  assert.match(settledHtml, /data-testid="compact-trace-deepseek-footer"/);
  assert.match(settledHtml, /is-settled-trigger/);
  assert.doesNotMatch(settledHtml, /ctv-ds-footer-card/);
  assert.doesNotMatch(settledHtml, /has-error/);

  // Live (groupActive: true) defaults to expanded stream with distinct icons and stripped ** preview
  const liveRow: ActivityGroupRow = {
    ...row,
    tools: [...tools.slice(0, 2), { ...tools[2]!, running: true, isError: false }],
    entries: [
      entries[0]!,
      entries[1]!,
      entries[2]!,
      { kind: "tool", id: "t3", step: { ...tools[2]!, running: true, isError: false }, ts: 400 },
    ],
  };
  const liveHtml = renderToStaticMarkup(
    React.createElement(CompactTraceViewport, {
      mode: "deepseek",
      row: liveRow,
      groupActive: true,
    }),
  );

  assert.match(liveHtml, /data-icon-kind="screenshot"/);
  assert.match(liveHtml, /data-icon-kind="click"/);
  assert.match(liveHtml, /data-icon-kind="wait"/);
  assert.doesNotMatch(liveHtml, /查阅网页 · 截取画面/);
  assert.doesNotMatch(liveHtml, /\*\*定位弹窗关闭按钮\*\*/);
});

test("DeepSeek/ChatUI trace parity: AssistantView wires smooth streaming prose, rich thinking markdown, and copy action", () => {
  const viewSrc = readFileSync(path.join(DESKTOP_ROOT, "src/views/AssistantView.tsx"), "utf8");
  assert.match(viewSrc, /useSmoothStreamText/);
  assert.match(viewSrc, /renderThinkingBody=/);
  assert.match(viewSrc, /aria-label="复制回复"/);
  assert.match(viewSrc, /has-trace-above/);

  const css = readFileSync(path.join(DESKTOP_ROOT, "src/styles/compact-trace.css"), "utf8");
  assert.doesNotMatch(css, /#fff\b|#ffffff\b|#000\b|#000000\b/i);
  assert.doesNotMatch(css, /:has\(/);
  assert.match(css, /\.ctv-ds-io-card/);
  assert.match(css, /\.is-shimmer/);
});
