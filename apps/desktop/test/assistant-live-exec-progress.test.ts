import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantItem, AssistantTraceStep } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  DEFAULT_LIVE_FOOTER_LABEL,
  DEFAULT_LIVE_PLANNING_LABEL,
  buildAssistantActivityGroupRow,
  findLatestPendingAssistantItemId,
  formatLiveElapsedDuration,
  normalizeLiveFooterLabel,
  normalizeLivePlanningLabel,
  resolveAssistantExecChainState,
  resolveIsAssistantTurnActive,
} from "../src/lib/assistantExecProgress.ts";
import {
  getEnergyClockDiagnostics,
  resetEnergyClockForTest,
  subscribeSecondTick,
} from "../src/lib/energyClock.ts";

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

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");

function makeDoneTraceSteps(count: number): AssistantTraceStep[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `relay_${idx}_call_${idx + 1}`,
    title: idx % 2 === 0 ? `浏览器 snapshot 页面 #${idx + 1}` : `浏览器 click 操作 #${idx + 1}`,
    kind: "browser",
    status: "done" as const,
    durationMs: 1200 + idx * 180,
  }));
}

describe("Assistant live multi-step execution progress UX (CompactTraceViewport stream parity)", () => {
  test("buildAssistantActivityGroupRow maps 19 done steps in an inter-step gap to an open live ActivityGroupRow with tail planning entry, and collapses cleanly when finished", () => {
    const now = Date.now();
    const nineteenDone = makeDoneTraceSteps(19);
    const gapItem: AssistantItem = {
      id: "a_gap_19",
      ts: now,
      role: "assistant",
      text: "",
      thinking: "先依次巡检 19 个页面区块并收集价格与库存字段。",
      thinkingStreaming: false,
      steps: nineteenDone.map((s) => s.title),
      traceSteps: nineteenDone,
      streaming: true,
    };

    const liveRow = buildAssistantActivityGroupRow(gapItem, {
      isTurnActive: true,
      busyLabel: "正在分析结果，规划下一步…",
      startedAt: now - 42_000,
    });

    assert.equal(liveRow.kind, "activity_group");
    assert.equal(liveRow.running, true);
    assert.equal(liveRow.defaultOpen, true, "Active multi-step turn must open the 276px compact trace viewport by default");
    assert.equal(liveRow.hasFollowingAssistant, false);
    assert.equal(liveRow.activeStep, undefined);
    assert.equal(liveRow.tools.length, 19);
    assert.ok(!liveRow.headline.includes("已执行"), `Active headline must never be past-tense: ${liveRow.headline}`);
    const lastEntry = liveRow.entries[liveRow.entries.length - 1];
    assert.equal(lastEntry?.kind, "thinking", "Inter-step gap must append live tail planning thinking entry");
    if (lastEntry?.kind === "thinking") {
      assert.equal(lastEntry.streaming, true);
      assert.equal(lastEntry.text, "正在分析结果，规划下一步…");
    }

    // Completed turn omits tail planning entry, sets hasFollowingAssistant=true so viewport collapses cleanly
    const doneItem: AssistantItem = {
      ...gapItem,
      text: "19 个页面区块全部核对完毕，结果汇总如下。",
      streaming: false,
    };
    const doneRow = buildAssistantActivityGroupRow(doneItem, {
      isTurnActive: false,
      busyLabel: null,
      startedAt: now - 84_000,
    });
    assert.equal(doneRow.running, false);
    assert.equal(doneRow.defaultOpen, false);
    assert.equal(doneRow.hasFollowingAssistant, true);
    assert.equal(doneRow.headline, "已执行 19 个步骤");
    assert.equal(doneRow.entries.filter((e) => e.id.endsWith("-planning-next")).length, 0);
  });

  test("inter-step planning gap pure state machine NEVER shows past-tense '已执行', stays expanded, and transitions cleanly on completion", () => {
    const nineDone = makeDoneTraceSteps(9);
    const gapState = resolveAssistantExecChainState({
      steps: nineDone.map((s) => s.title),
      traceSteps: nineDone,
      isTurnActive: true,
      busyLabel: "正在分析结果，规划下一步…",
      userToggled: null,
      formatStep: (s) => s,
      summarizeSteps: (arr) => arr.slice(0, 2).join(" · "),
    });

    assert.equal(gapState.isLive, true);
    assert.equal(gapState.isPlanningGap, true);
    assert.equal(gapState.open, true);
    assert.equal(gapState.title, "正在执行（已完成 9 步）");
    assert.ok(!gapState.title.includes("已执行"));
    assert.equal(gapState.preview, "正在分析结果，规划下一步…");
    assert.equal(gapState.showTailPlanningStep, true);

    const completedState = resolveAssistantExecChainState({
      steps: nineDone.map((s) => s.title),
      traceSteps: nineDone,
      isTurnActive: false,
      busyLabel: null,
      userToggled: null,
      formatStep: (s) => s,
      summarizeSteps: (arr) => arr.slice(0, 2).join(" · "),
    });
    assert.equal(completedState.isLive, false);
    assert.equal(completedState.open, false);
    assert.equal(completedState.title, "已执行 9 个步骤");
  });

  test("PBT: across 200 random step counts (1..36) and busy labels, isTurnActive=true NEVER produces past-tense '已执行'", () => {
    const busyLabels = [null, "", "在想", "正在思考", "正在分析结果，规划下一步…", "正在汇总结果…"];
    const gen = makeGen((rng) => ({
      value: {
        stepCount: rng.int(1, 36),
        hasRunningTail: rng.bool(),
        busyLabel: rng.pick(busyLabels),
      },
      children: () => [],
    }));

    assertProperty(
      gen,
      ({ stepCount, hasRunningTail, busyLabel }) => {
        const traceSteps = makeDoneTraceSteps(stepCount);
        if (hasRunningTail) {
          traceSteps[traceSteps.length - 1] = {
            ...traceSteps[traceSteps.length - 1]!,
            status: "running",
          };
        }
        const row = buildAssistantActivityGroupRow(
          {
            id: `a_pbt_${stepCount}`,
            ts: Date.now(),
            role: "assistant",
            text: "",
            steps: traceSteps.map((s) => s.title),
            traceSteps,
            streaming: true,
          },
          { isTurnActive: true, busyLabel },
        );
        assert.equal(row.running, true);
        assert.equal(row.defaultOpen, true);
        assert.ok(!row.headline.includes("已执行"), `active row headline must never say '已执行': got "${row.headline}"`);
      },
      { name: "active-deepseek-row-never-past-tense", runs: 200 },
    );
  });

  test("formatLiveElapsedDuration, label normalizers, and pending-turn item resolver handle boundaries deterministically", () => {
    assert.equal(formatLiveElapsedDuration(-500), "0s");
    assert.equal(formatLiveElapsedDuration(0), "0s");
    assert.equal(formatLiveElapsedDuration(12_400), "12s");
    assert.equal(formatLiveElapsedDuration(59_999), "59s");
    assert.equal(formatLiveElapsedDuration(60_000), "1m 00s");
    assert.equal(formatLiveElapsedDuration(65_000), "1m 05s");

    assert.equal(normalizeLivePlanningLabel(null), DEFAULT_LIVE_PLANNING_LABEL);
    assert.equal(normalizeLivePlanningLabel("在想"), DEFAULT_LIVE_PLANNING_LABEL);
    assert.equal(normalizeLiveFooterLabel(null), DEFAULT_LIVE_FOOTER_LABEL);
    assert.equal(normalizeLiveFooterLabel("在想"), DEFAULT_LIVE_FOOTER_LABEL);

    const now = Date.now();
    const items: AssistantItem[] = [
      { id: "u_1", ts: now - 10_000, role: "user", text: "帮我看看页面" },
      { id: "a_1", ts: now - 5_000, role: "assistant", text: "好的", streaming: false },
      { id: "u_2", ts: now - 2_000, role: "user", text: "继续查下一步" },
      { id: "a_2", ts: now - 1_000, role: "assistant", text: "", steps: ["打开网页"], streaming: true },
    ];
    assert.equal(findLatestPendingAssistantItemId(items, true), "a_2");
    assert.equal(findLatestPendingAssistantItemId(items, false), null);
    assert.equal(resolveIsAssistantTurnActive(items[1]!, { busy: true, isLatestPendingAssistantItem: false }), false);
    assert.equal(resolveIsAssistantTurnActive(items[3]!, { busy: false, isLatestPendingAssistantItem: false }), true);
    assert.equal(
      resolveIsAssistantTurnActive({ ...items[3]!, streaming: false }, { busy: true, isLatestPendingAssistantItem: true }),
      true,
    );
    assert.equal(
      resolveIsAssistantTurnActive({ ...items[3]!, streaming: true, error: true }, { busy: true, isLatestPendingAssistantItem: true }),
      false,
    );
  });

  test("SSR render of AssistantTurnProgressPreview mounts ONE unified CompactTraceViewport with open 276px stream + live bottom footer during 19-step inter-round gap and collapses cleanly after finish", async () => {
    const { AssistantTurnProgressPreview, AssistantLiveTurnFooter } = await import("../src/views/AssistantView");
    const now = Date.now();
    const nineteenDone = makeDoneTraceSteps(19);

    const gapItem: AssistantItem = {
      id: "a_gap_19_ssr",
      ts: now - 42_000,
      role: "assistant",
      text: "",
      thinking: "先抓取 19 个模块数据，再统一对比异常项。",
      steps: nineteenDone.map((s) => s.title),
      traceSteps: nineteenDone,
      streaming: true,
    };

    const gapHtml = renderToStaticMarkup(
      createElement(AssistantTurnProgressPreview, {
        item: gapItem,
        isTurnActive: true,
        busyLabel: "正在分析结果，规划下一步…",
      }),
    );

    assert.ok(!gapHtml.includes("已执行 19 个步骤"), "Inter-step gap must NEVER render past-tense '已执行 19 个步骤'");
    assert.ok(gapHtml.includes('data-testid="assistant-exec-chain"'), "Must preserve assistant-exec-chain wrapper testid");
    assert.ok(gapHtml.includes('data-testid="compact-trace-root"'), "Must mount unified CompactTraceViewport");
    assert.ok(gapHtml.includes('data-trace-style="deepseek"'), "Must use compact stream viewport style");
    assert.ok(gapHtml.includes('data-testid="compact-trace-deepseek-header"'), "Must render collapsible stream header");
    assert.ok(gapHtml.includes("已调用工具，正在思考下一步"), "Header must show active inter-step planning lead text");
    assert.ok(gapHtml.includes('data-testid="compact-trace-deepseek-viewport"'), "Viewport must stay OPEN during active inter-step gap");
    assert.ok(gapHtml.includes("max-height:276px"), "Viewport must enforce fixed 276px scrollable maxHeight");
    assert.ok(gapHtml.includes("ctv-ds-row-live-dot"), "Live pulsing dot must be visible on tail planning entry");
    assert.ok(gapHtml.includes("正在分析结果，规划下一步…"), "Live planning snippet must render inside viewport");
    assert.ok(gapHtml.includes('data-testid="compact-trace-deepseek-footer"'), "Must render always-visible live bottom footer");
    assert.ok(gapHtml.includes("深度推演中，用时"), "Live bottom footer must show '深度推演中，用时 ...' in inter-step gap");

    // Step 20 actively running
    const runningItem: AssistantItem = {
      ...gapItem,
      id: "a_run_20_ssr",
      traceSteps: [
        ...nineteenDone,
        { id: "relay_19_call_20", title: "浏览器 snapshot 最终结果页", kind: "browser", status: "running" },
      ],
    };
    const runningHtml = renderToStaticMarkup(
      createElement(AssistantTurnProgressPreview, {
        item: runningItem,
        isTurnActive: true,
        busyLabel: "正在读取页面…",
      }),
    );
    assert.ok(runningHtml.includes("正在查阅网页"), "Active browser tool step must show active header verb");
    assert.ok(runningHtml.includes("检索分析中，用时"), "Active browser tool step must show live bottom footer phase");

    // Completed turn collapses cleanly to settled header + footer
    const doneItem: AssistantItem = {
      ...gapItem,
      id: "a_done_19_ssr",
      ts: now,
      text: "19 个模块全部校验完毕，没有发现异常。",
      streaming: false,
    };
    const doneHtml = renderToStaticMarkup(
      createElement(AssistantTurnProgressPreview, {
        item: doneItem,
        isTurnActive: false,
        busyLabel: null,
      }),
    );
    assert.ok(doneHtml.includes("已执行 19 个步骤"), "Completed turn must render settled past-tense summary");
    assert.ok(!doneHtml.includes('data-testid="compact-trace-deepseek-viewport"'), "Completed turn must auto-collapse the 276px viewport");
    assert.ok(doneHtml.includes("已完成，共 20 步"), "Settled compact footer must display completed step count");

    // Standalone AssistantLiveTurnFooter (for text-only turns without steps)
    const footerHtml = renderToStaticMarkup(
      createElement(AssistantLiveTurnFooter, {
        active: true,
        busyLabel: "正在分析结果，规划下一步…",
        startedAt: now - 65_000,
      }),
    );
    assert.ok(footerHtml.includes('data-testid="assistant-live-turn-footer"'));
    assert.ok(footerHtml.includes("1m 05s"));
    assert.equal(
      renderToStaticMarkup(createElement(AssistantLiveTurnFooter, { active: false, startedAt: now - 65_000 })),
      "",
    );
  });

  test("CSS live execution animations are strictly gated by pause attributes and prefers-reduced-motion, and elapsed clock leaves zero idle timers", () => {
    const cssSrc = readFileSync(resolve(DESKTOP_SRC, "styles/assistant-call.css"), "utf8");
    const appCssSrc = readFileSync(resolve(DESKTOP_SRC, "styles/app.css"), "utf8");
    const compactCssSrc = readFileSync(resolve(DESKTOP_SRC, "styles/compact-trace.css"), "utf8");

    assert.match(
      cssSrc,
      /\.asst-turn-progress-stack\s*\{[\s\S]*?width:\s*100%;[\s\S]*?align-self:\s*stretch;/,
      "asst-turn-progress-stack must declare explicit width: 100% and align-self: stretch so container-type: inline-size on .ctv-root never collapses to 0px inside flex-start bubble rows",
    );
    assert.match(
      cssSrc,
      /:root:not\(\[data-window-hidden="1"\]\):not\(\[data-idle\]\):not\(\[data-calm\]\)\s+\.asst-live-turn-indicator/,
      "live footer indicator must be gated by window-hidden / idle / calm pause attributes",
    );
    assert.match(
      cssSrc,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.asst-live-turn-phase[\s\S]*?animation:\s*none\s*!important;/,
      "all live execution animations must disable cleanly under prefers-reduced-motion: reduce",
    );
    assert.ok(appCssSrc.includes(".asst-live-turn-indicator"), "app.css must detach live footer spinner under idle/calm");
    assert.ok(compactCssSrc.includes("prefers-reduced-motion: reduce"), "compact-trace.css must honor prefers-reduced-motion");

    resetEnergyClockForTest();
    const unsub = subscribeSecondTick(() => {});
    assert.equal(getEnergyClockDiagnostics().secondTimerActive, true);
    unsub();
    assert.equal(getEnergyClockDiagnostics().secondSubscribers, 0);
    assert.equal(getEnergyClockDiagnostics().secondTimerActive, false);
  });
});
