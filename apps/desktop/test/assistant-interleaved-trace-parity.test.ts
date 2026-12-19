import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantItem, AssistantTraceStep } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  buildAssistantActivityGroupRow,
  hasInterleavedThinkingTraceSteps,
} from "../src/lib/assistantExecProgress.ts";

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

const INTERLEAVED_STEPS: AssistantTraceStep[] = [
  {
    id: "think_1",
    title: "思考过程",
    kind: "thinking",
    status: "done",
    detail: "先联网搜索最新发布说明，再定位需要操作的目标页面。",
    content: "先联网搜索最新发布说明，再定位需要操作的目标页面。\n同时确认是否需要批量点击。",
    startedAt: 1000,
    durationMs: 900,
  },
  {
    id: "tool_1",
    title: "联网搜索 · 最新发布说明",
    kind: "search",
    status: "done",
    detail: "命中 3 条官方文档结果",
    startedAt: 1900,
    durationMs: 1200,
  },
  {
    id: "tool_2",
    title: "操作浏览器 · 批量 4 步",
    kind: "browser",
    status: "done",
    detail: "打开页面 -> 滚动 -> 截图 -> 校验节点",
    startedAt: 3100,
    durationMs: 2100,
  },
  {
    id: "think_2",
    title: "思考过程",
    kind: "thinking",
    status: "done",
    detail: "页面已打开，接下来读取正文关键指标。",
    content: "页面已打开，接下来读取正文关键指标，并核对版本号。",
    startedAt: 5200,
    durationMs: 650,
  },
  {
    id: "tool_3",
    title: "读取页面 · 指标明细表",
    kind: "browser",
    status: "done",
    detail: "提取 12 行结构化数据",
    startedAt: 5850,
    durationMs: 800,
  },
  {
    id: "think_3",
    title: "思考过程",
    kind: "thinking",
    status: "done",
    detail: "所有证据齐全，开始汇总最终结论。",
    content: "所有证据齐全，开始汇总最终结论并给出可执行建议。",
    startedAt: 6650,
    durationMs: 420,
  },
];

describe("Desktop & HarmonyOS interleaved thinking + tool trace parity", () => {
  test("buildAssistantActivityGroupRow preserves exact chronological interleaved entries and suppresses redundant legacy top thinking block", () => {
    const item: AssistantItem = {
      id: "asst_interleaved_1",
      ts: 7200,
      role: "assistant",
      text: "已完成检索与页面核对，关键结论如下。",
      thinking:
        "先联网搜索最新发布说明，再定位需要操作的目标页面。\n页面已打开，接下来读取正文关键指标。\n所有证据齐全，开始汇总最终结论。",
      traceSteps: INTERLEAVED_STEPS,
      steps: ["联网搜索 · 最新发布说明", "操作浏览器 · 批量 4 步", "读取页面 · 指标明细表"],
      streaming: false,
    };

    assert.equal(hasInterleavedThinkingTraceSteps(item.traceSteps), true);

    const row = buildAssistantActivityGroupRow(item, {
      isTurnActive: false,
      busyLabel: null,
      startedAt: 1000,
    });

    assert.deepEqual(
      row.entries.map((e) => ({ id: e.id, kind: e.kind })),
      [
        { id: "think_1", kind: "thinking" },
        { id: "tool_1", kind: "tool" },
        { id: "tool_2", kind: "tool" },
        { id: "think_2", kind: "thinking" },
        { id: "tool_3", kind: "tool" },
        { id: "think_3", kind: "thinking" },
      ],
      "Must render exact chronological [think_1, tool_1, tool_2, think_2, tool_3, think_3] with ZERO duplicate legacy top block",
    );
    assert.equal(
      row.entries.filter((e) => e.id === `${item.id}-thinking`).length,
      0,
      "Legacy squashed top thinking entry must be suppressed when interleaved thinking traceSteps exist",
    );
    assert.equal(row.tools.length, 3, "tools array counts only actual tool executions");
    assert.equal(row.thoughts.length, 3, "thoughts array preserves each thinking segment separately");
    assert.equal(row.latestThought, INTERLEAVED_STEPS[5]!.content);
    assert.equal(row.hasFollowingAssistant, true);
    assert.equal(row.defaultOpen, false);
  });

  test("live streaming interleaved thinking segment suppresses duplicate synthetic planning-gap row, while true inter-step gap retains it", () => {
    const liveThinkingSteps: AssistantTraceStep[] = [
      INTERLEAVED_STEPS[0]!,
      INTERLEAVED_STEPS[1]!,
      {
        id: "think_2",
        title: "思考过程",
        kind: "thinking",
        status: "running",
        detail: "正在根据搜索结果决定下一个要读取的页面…",
        content: "正在根据搜索结果决定下一个要读取的页面…",
        startedAt: 3200,
      },
    ];
    const liveItem: AssistantItem = {
      id: "asst_live_think_2",
      ts: 4200,
      role: "assistant",
      text: "",
      thinking: "先联网搜索最新发布说明\n正在根据搜索结果决定下一个要读取的页面…",
      thinkingStreaming: true,
      traceSteps: liveThinkingSteps,
      streaming: true,
    };

    const liveRow = buildAssistantActivityGroupRow(liveItem, {
      isTurnActive: true,
      busyLabel: "正在分析结果，规划下一步…",
      startedAt: 1000,
    });

    assert.equal(liveRow.running, true);
    assert.equal(liveRow.defaultOpen, true);
    assert.equal(liveRow.streamingThinking, true);
    assert.deepEqual(
      liveRow.entries.map((e) => ({ id: e.id, kind: e.kind })),
      [
        { id: "think_1", kind: "thinking" },
        { id: "tool_1", kind: "tool" },
        { id: "think_2", kind: "thinking" },
      ],
      "Active streaming think_2 must NOT append a redundant synthetic -planning-next entry",
    );
    const lastEntry = liveRow.entries[2]!;
    assert.equal(lastEntry.kind, "thinking");
    if (lastEntry.kind === "thinking") {
      assert.equal(lastEntry.streaming, true);
    }

    // Now test true inter-step gap where tool_1 just finished and next reasoning hasn't started yet
    const gapItem: AssistantItem = {
      id: "asst_interleaved_gap",
      ts: 3500,
      role: "assistant",
      text: "",
      thinking: "先联网搜索最新发布说明",
      traceSteps: [INTERLEAVED_STEPS[0]!, INTERLEAVED_STEPS[1]!],
      streaming: true,
    };
    const gapRow = buildAssistantActivityGroupRow(gapItem, {
      isTurnActive: true,
      busyLabel: "正在分析结果，规划下一步…",
      startedAt: 1000,
    });
    assert.equal(gapRow.entries[gapRow.entries.length - 1]?.id, "asst_interleaved_gap-planning-next");
  });

  test("SSR render of AssistantTurnProgressPreview + CompactTraceViewport displays chronological 思考过程 + tool rows without duplicate top thinking block", async () => {
    const { AssistantTurnProgressPreview } = await import("../src/views/AssistantView");
    const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport");

    // 1. Streaming state: think_1 (done) -> tool_1 (done) -> think_2 (running)
    const streamingItem: AssistantItem = {
      id: "ssr_stream_interleaved",
      ts: 5000,
      role: "assistant",
      text: "",
      thinking: "LEGACY_SQUASHED_MARKER_SHOULD_NOT_DUPLICATE",
      thinkingStreaming: true,
      streaming: true,
      traceSteps: [
        INTERLEAVED_STEPS[0]!,
        INTERLEAVED_STEPS[1]!,
        {
          id: "think_2",
          title: "思考过程",
          kind: "thinking",
          status: "running",
          detail: "第二段正在实时思考如何操作浏览器",
          content: "第二段正在实时思考如何操作浏览器",
          startedAt: 3200,
        },
      ],
    };

    const streamHtml = renderToStaticMarkup(
      createElement(AssistantTurnProgressPreview, {
        item: streamingItem,
        isTurnActive: true,
        busyLabel: "正在分析结果，规划下一步…",
      }),
    );

    assert.ok(!streamHtml.includes("LEGACY_SQUASHED_MARKER_SHOULD_NOT_DUPLICATE"), "Must NEVER render legacy squashed thinking block alongside interleaved steps");
    const vpStart = streamHtml.indexOf('data-testid="compact-trace-deepseek-viewport"');
    assert.ok(vpStart > 0, "Streaming viewport must stay open");
    const streamViewportHtml = streamHtml.slice(vpStart);
    assert.ok(streamViewportHtml.includes('data-trace-kind="thinking"'), "Thinking rows must expose data-trace-kind=thinking");
    assert.ok(streamViewportHtml.includes('data-trace-kind="tool"'), "Tool rows must expose data-trace-kind=tool");
    const idxThink1 = streamViewportHtml.indexOf("先联网搜索最新发布说明");
    const idxTool1 = streamViewportHtml.indexOf("联网搜索 · 最新发布说明");
    const idxThink2 = streamViewportHtml.indexOf("第二段正在实时思考如何操作浏览器");
    assert.ok(idxThink1 > 0 && idxTool1 > idxThink1 && idxThink2 > idxTool1, "DOM order inside viewport must strictly match [think_1 < tool_1 < think_2]");
    assert.ok(streamHtml.includes(">思考过程<"), "Settled think_1 row must show 思考过程 label");
    assert.ok(streamHtml.includes(">思考中…<"), "Live think_2 row must show 思考中… label");
    assert.ok(streamHtml.includes("深度推演中，用时"), "Bottom footer must show live elapsed phase");

    // 2. Settled expanded state (defaultOpen forced via row copy to inspect all 6 rows)
    const settledItem: AssistantItem = {
      id: "ssr_settled_interleaved",
      ts: 7200,
      role: "assistant",
      text: "最终结论已整理完毕。",
      thinking: "LEGACY_SQUASHED_MARKER_SHOULD_NOT_DUPLICATE",
      streaming: false,
      traceSteps: INTERLEAVED_STEPS,
    };
    const collapsedHtml = renderToStaticMarkup(
      createElement(AssistantTurnProgressPreview, {
        item: settledItem,
        isTurnActive: false,
      }),
    );
    assert.ok(!collapsedHtml.includes('data-testid="compact-trace-deepseek-viewport"'), "Settled turn must auto-collapse viewport");
    assert.ok(collapsedHtml.includes("已完成，共 6 步"), "Settled footer must report total 6 interleaved steps");

    const settledRow = buildAssistantActivityGroupRow(settledItem, { isTurnActive: false, startedAt: 1000 });
    const expandedHtml = renderToStaticMarkup(
      createElement(CompactTraceViewport, {
        mode: "deepseek",
        row: { ...settledRow, defaultOpen: true, hasFollowingAssistant: false },
        groupActive: false,
      }),
    );
    const expVpStart = expandedHtml.indexOf('data-testid="compact-trace-deepseek-viewport"');
    assert.ok(expVpStart > 0, "Expanded settled viewport must render");
    const expandedViewportHtml = expandedHtml.slice(expVpStart);
    const positions = [
      expandedViewportHtml.indexOf("先联网搜索最新发布说明"),
      expandedViewportHtml.indexOf("联网搜索 · 最新发布说明"),
      expandedViewportHtml.indexOf("操作浏览器 · 批量 4 步"),
      expandedViewportHtml.indexOf("页面已打开，接下来读取正文关键指标"),
      expandedViewportHtml.indexOf("读取页面 · 指标明细表"),
      expandedViewportHtml.indexOf("所有证据齐全，开始汇总最终结论"),
    ];
    for (let i = 0; i < positions.length; i += 1) {
      assert.ok(positions[i]! > 0, `Row ${i} must appear in expanded viewport`);
      if (i > 0) assert.ok(positions[i]! > positions[i - 1]!, `Row ${i} must appear after row ${i - 1}`);
    }
    assert.ok(!expandedHtml.includes("LEGACY_SQUASHED_MARKER_SHOULD_NOT_DUPLICATE"));
  });

  test("PBT + 200-step stress: random interleaved thinking/tool sequences preserve 1-to-1 order with zero duplication", () => {
    const gen = makeGen((rng) => {
      const len = rng.int(2, 24);
      const steps: AssistantTraceStep[] = [];
      let t = 1000;
      let hasThink = false;
      for (let i = 0; i < len; i += 1) {
        const isThink = i === 0 ? true : rng.bool();
        if (isThink) hasThink = true;
        const dur = rng.int(50, 1500);
        steps.push(
          isThink
            ? {
                id: `th_${i}`,
                title: "思考过程",
                kind: "thinking",
                status: "done",
                detail: `推理片段 #${i}`,
                content: `推理片段 #${i} 的完整内容`,
                startedAt: t,
                durationMs: dur,
              }
            : {
                id: `tl_${i}`,
                title: `执行工具 #${i}`,
                kind: rng.pick(["search", "browser", "read", "command"]),
                status: "done",
                detail: `工具明细 #${i}`,
                startedAt: t,
                durationMs: dur,
              },
        );
        t += dur;
      }
      return { value: { steps, hasThink, endTs: t }, children: () => [] };
    });

    assertProperty(
      gen,
      ({ steps, endTs }) => {
        const row = buildAssistantActivityGroupRow(
          {
            id: "pbt_interleaved",
            ts: endTs,
            role: "assistant",
            text: "完成",
            thinking: "LEGACY_FLAT_SHOULD_NOT_APPEND",
            traceSteps: steps,
            streaming: false,
          },
          { isTurnActive: false, startedAt: 1000 },
        );
        assert.equal(row.entries.length, steps.length);
        for (let i = 0; i < steps.length; i += 1) {
          const expectedKind = steps[i]!.kind === "thinking" ? "thinking" : "tool";
          assert.equal(row.entries[i]?.kind, expectedKind);
          assert.equal(row.entries[i]?.id, steps[i]!.id);
        }
      },
      { name: "desktop-interleaved-trace-chronology", runs: 150 },
    );

    // 200-step stress check
    const stressSteps: AssistantTraceStep[] = Array.from({ length: 200 }, (_, i) =>
      i % 2 === 0
        ? { id: `st_th_${i}`, title: "思考过程", kind: "thinking", status: "done", content: `第 ${i} 轮推演`, startedAt: 1000 + i * 50, durationMs: 40 }
        : { id: `st_tl_${i}`, title: `读取页面 #${i}`, kind: "browser", status: "done", startedAt: 1000 + i * 50, durationMs: 40 },
    );
    const t0 = performance.now();
    const stressRow = buildAssistantActivityGroupRow(
      { id: "stress_200", ts: 20_000, role: "assistant", text: "ok", thinking: "legacy", traceSteps: stressSteps },
      { isTurnActive: false, startedAt: 1000 },
    );
    const dt = performance.now() - t0;
    assert.equal(stressRow.entries.length, 200);
    assert.equal(stressRow.tools.length, 100);
    assert.equal(stressRow.thoughts.length, 100);
    assert.ok(dt < 100, `200-step adapter should stay fast (<100ms), took ${dt.toFixed(1)}ms`);
  });
});
