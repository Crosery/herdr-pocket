import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  buildMobileInterleavedTraceTimeline,
  hasMobileInterleavedThinking,
  type MobileTraceStepInput,
} from "../src/lib/mobileCompanion.ts";

interface NodeFsApi {
  readFileSync: (p: string, enc: "utf8") => string;
}

const nodeFs = (await import("node:fs")) as unknown as NodeFsApi;
const MOBILE_SRC_URL = new URL("../src/", import.meta.url);

function readMobileSource(relPath: string): string {
  return nodeFs.readFileSync(new URL(relPath, MOBILE_SRC_URL).pathname, "utf8");
}

describe("Mobile interleaved thinking + tool timeline parity", () => {
  test("preserves exact chronological interleaved thinking + tool entries and suppresses redundant legacy top thinking block", () => {
    const traceSteps: MobileTraceStepInput[] = [
      {
        id: "think_1",
        title: "思考过程",
        kind: "thinking",
        status: "done",
        detail: "先搜一下最新进展",
        content: "先搜一下最新进展\n再看看是否需要打开网页核对。",
      },
      {
        id: "tool_1",
        title: "联网搜索 · 最新发布",
        kind: "search",
        status: "done",
        detail: "找到 3 条结果",
      },
      {
        id: "think_2",
        title: "思考过程",
        kind: "thinking",
        status: "done",
        detail: "打开目标页面进一步确认",
        content: "打开目标页面进一步确认版本号与上线状态。",
      },
      {
        id: "tool_2",
        title: "浏览器 snapshot 详情页",
        kind: "browser",
        status: "done",
      },
      {
        id: "think_3",
        title: "思考过程",
        kind: "thinking",
        status: "running",
        detail: "信息齐了，正在组织最终回答",
        content: "信息齐了，正在组织最终回答。",
      },
    ];

    assert.equal(hasMobileInterleavedThinking(traceSteps), true);

    const timeline = buildMobileInterleavedTraceTimeline({
      steps: ["联网搜索 · 最新发布", "浏览器 snapshot 详情页"],
      traceSteps,
      thinking: "LEGACY_SQUASHED_TOP_BLOCK_MUST_NOT_DUPLICATE",
      isTurnActive: true,
    });

    assert.equal(timeline.hasInterleavedThinking, true);
    assert.equal(timeline.toolCount, 2);
    assert.equal(timeline.thinkingCount, 3);
    assert.equal(timeline.hasRunningThinking, true);
    assert.equal(timeline.showTailPlanning, false, "Active streaming think_3 must not show duplicate tail planning row");
    assert.deepEqual(
      timeline.entries.map((e) => ({ id: e.id, kind: e.kind, status: e.status, title: e.title })),
      [
        { id: "think_1", kind: "thinking", status: "done", title: "思考过程" },
        { id: "tool_1", kind: "tool", status: "done", title: "联网搜索 · 最新发布" },
        { id: "think_2", kind: "thinking", status: "done", title: "思考过程" },
        { id: "tool_2", kind: "tool", status: "done", title: "浏览器 snapshot 详情页" },
        { id: "think_3", kind: "thinking", status: "running", title: "思考中…" },
      ],
    );
    assert.equal(
      timeline.entries.some((e) => e.fullText.includes("LEGACY_SQUASHED_TOP_BLOCK_MUST_NOT_DUPLICATE")),
      false,
      "Legacy squashed thinking block must never duplicate when interleaved steps exist",
    );
    assert.equal(timeline.entries[0]?.expandable, true);
    assert.equal(timeline.entries[0]?.fullText, "先搜一下最新进展\n再看看是否需要打开网页核对。");
  });

  test("preserves legacy single top thinking entry for historical turns without kind='thinking' steps", () => {
    const legacySteps: MobileTraceStepInput[] = [
      { id: "st_1", title: "查看在线设备", kind: "read", status: "done" },
      { id: "st_2", title: "读取页面内容", kind: "browser", status: "done" },
    ];
    assert.equal(hasMobileInterleavedThinking(legacySteps), false);

    const timeline = buildMobileInterleavedTraceTimeline({
      steps: ["查看在线设备", "读取页面内容"],
      traceSteps: legacySteps,
      thinking: "历史轮次的整体思考内容",
      isTurnActive: true,
    });

    assert.equal(timeline.hasInterleavedThinking, false);
    assert.equal(timeline.entries.length, 3);
    assert.equal(timeline.entries[0]?.id, "legacy-thinking");
    assert.equal(timeline.entries[0]?.kind, "thinking");
    assert.equal(timeline.entries[0]?.fullText, "历史轮次的整体思考内容");
    assert.equal(timeline.showTailPlanning, true, "True inter-step planning gap must retain live tail planning indicator");
  });

  test("Mobile index.tsx wires buildMobileInterleavedTraceTimeline and expandable inline thinking entries without redundant top thinking block", () => {
    const indexSrc = readMobileSource("app/(tabs)/index.tsx");
    assert.match(indexSrc, /buildMobileInterleavedTraceTimeline\(/);
    assert.match(indexSrc, /expandedEntryIds/);
    assert.match(indexSrc, /toggleEntryExpanded/);
    assert.doesNotMatch(indexSrc, /思考 · \{cleanThinking\}/, "Must remove hard-coded squashed top cleanThinking row in favor of chronological timeline.entries");
  });

  test("PBT: across 200 random interleaved timelines, order and non-duplication invariants always hold", () => {
    const gen = makeGen((rng) => {
      const n = rng.int(1, 20);
      const steps: MobileTraceStepInput[] = Array.from({ length: n }, (_, i) =>
        i === 0 || rng.bool()
          ? {
              id: `m_th_${i}`,
              title: "思考过程",
              kind: "thinking",
              status: "done",
              detail: `移动端推理 #${i}`,
              content: `移动端推理 #${i} 完整详情`,
            }
          : {
              id: `m_tl_${i}`,
              title: `工具调用 #${i}`,
              kind: rng.pick(["search", "browser", "read", "command"]),
              status: "done",
            },
      );
      return { value: steps, children: () => [] };
    });

    assertProperty(
      gen,
      (steps) => {
        const res = buildMobileInterleavedTraceTimeline({
          steps: [],
          traceSteps: steps,
          thinking: "SHOULD_NOT_DUPLICATE",
          isTurnActive: false,
        });
        assert.equal(res.entries.length, steps.length);
        assert.equal(res.hasInterleavedThinking, true);
        for (let i = 0; i < steps.length; i += 1) {
          assert.equal(res.entries[i]?.id, steps[i]!.id);
          assert.equal(res.entries[i]?.kind, steps[i]!.kind === "thinking" ? "thinking" : "tool");
        }
      },
      { name: "mobile-interleaved-timeline-order", runs: 200 },
    );
  });
});
