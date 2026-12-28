import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConvEvent } from "@herdr-pocket/protocol";
import ts from "typescript";
import {
  isActivityGroupTurnWorking,
  resolveActivityGroupActive,
  resolveActivityGroupInitialOpen,
  resolveNextActivityGroupOpen,
  resolveNextCompactTraceOpen,
  resolveNextSingleThinkingDetailOpen,
} from "../src/lib/activityGroupOpenState.ts";
import { foldConvEvents, type ChatRow, type ToolStep, type TurnEntry } from "../src/lib/chatFold.ts";
import {
  resetCompactTraceStyleForTest,
  setCompactTraceStyle,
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

const { ChatTimelineRows } = await import("../src/components/ChatTimeline.tsx");
const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport.tsx");

function extractActivityGroup(rows: ChatRow[]): Extract<ChatRow, { kind: "activity_group" }> {
  const row = rows.find((r): r is Extract<ChatRow, { kind: "activity_group" }> => r.kind === "activity_group");
  assert.ok(row, "expected an activity_group row");
  return row;
}

describe("T-029: ActivityGroupItem & CompactTraceViewport zero expand/collapse strobe flicker across inter-tool gaps", () => {
  test("100 consecutive tool_call -> tool_result(gap) -> next tool_call -> thinking -> final assistant causes 0 mid-turn toggles and 1 clean collapse at end", () => {
    const events: ConvEvent[] = [
      { id: "u-1", session: "s-1", ts: 1_000, kind: "user_message", text: "Run full workspace verification" },
      // Seed 2 initial tools so foldConvEvents forms an activity_group right away
      { id: "tc-0", session: "s-1", ts: 1_010, kind: "tool_call", call_id: "c-0", name: "read_file", input: { Path: "package.json" } },
      { id: "tr-0", session: "s-1", ts: 1_020, kind: "tool_result", call_id: "c-0", name: "read_file", output: "{}", is_error: false },
      { id: "tc-1", session: "s-1", ts: 1_030, kind: "tool_call", call_id: "c-1", name: "run_command", input: { command: "pnpm typecheck" } },
    ];

    let rows = foldConvEvents(events, "compact");
    let group = extractActivityGroup(rows);
    let groupActive = resolveActivityGroupActive({
      turnActive: true,
      isLiveTail: true,
      rowRunning: Boolean(group.running),
      groupStreamingThinking: Boolean(group.streamingThinking),
      hasFollowingAssistant: Boolean(group.hasFollowingAssistant),
    });
    let open = resolveActivityGroupInitialOpen({
      groupActive,
      turnActive: true,
      isWorking: true,
      defaultOpen: Boolean(group.defaultOpen),
      hasFollowingAssistant: Boolean(group.hasFollowingAssistant),
    });
    assert.equal(groupActive, true);
    assert.equal(open, true);

    // Also track the worst-case hysteresis probe where raw groupActive drops to false on every gap
    let openRawHysteresis = true;
    let midTurnOpenToggles = 0;
    let midTurnRawHysteresisToggles = 0;
    let midTurnActiveToggles = 0;
    let observedGapCount = 0;

    for (let i = 1; i <= 100; i += 1) {
      // 1) tool_result arrives -> 100-500ms inter-tool gap (row.running === false, last entry is tool)
      events.push({
        id: `tr-${i}`,
        session: "s-1",
        ts: 1_030 + i * 20,
        kind: "tool_result",
        call_id: `c-${i}`,
        name: "run_command",
        output: `ok-${i}`,
        is_error: false,
      });
      rows = foldConvEvents(events, "compact");
      group = extractActivityGroup(rows);
      assert.equal(group.running, false, `step ${i} gap must reproduce raw row.running=false`);
      assert.equal(Boolean(group.hasFollowingAssistant), false);
      observedGapCount += 1;

      const nextActiveGap = resolveActivityGroupActive({
        turnActive: true,
        isLiveTail: true,
        rowRunning: Boolean(group.running),
        groupStreamingThinking: Boolean(group.streamingThinking),
        hasFollowingAssistant: Boolean(group.hasFollowingAssistant),
      });
      if (nextActiveGap !== groupActive) midTurnActiveToggles += 1;
      groupActive = nextActiveGap;

      const nextOpenGap = resolveNextActivityGroupOpen({
        prevOpen: open,
        userToggled: false,
        groupActive,
        turnActive: true,
        isWorking: true,
        defaultOpen: Boolean(group.defaultOpen),
        hasFollowingAssistant: Boolean(group.hasFollowingAssistant),
      });
      if (nextOpenGap !== open) midTurnOpenToggles += 1;
      open = nextOpenGap;

      // Even if a caller passes raw groupActive=false during the gap, hysteresis MUST hold open=true
      const nextRawGap = resolveNextActivityGroupOpen({
        prevOpen: openRawHysteresis,
        userToggled: false,
        groupActive: false,
        turnActive: true,
        isWorking: true,
        defaultOpen: Boolean(group.defaultOpen),
        hasFollowingAssistant: Boolean(group.hasFollowingAssistant),
      });
      if (nextRawGap !== openRawHysteresis) midTurnRawHysteresisToggles += 1;
      openRawHysteresis = nextRawGap;

      // 2) Next tool_call arrives (or streaming thinking after tool #100)
      if (i < 100) {
        events.push({
          id: `tc-${i + 1}`,
          session: "s-1",
          ts: 1_040 + i * 20,
          kind: "tool_call",
          call_id: `c-${i + 1}`,
          name: "run_command",
          input: { command: `step-${i + 1}` },
        });
      } else {
        events.push({
          id: "th-final",
          session: "s-1",
          ts: 1_040 + i * 20,
          kind: "reasoning",
          text: "Summarizing all 100 tool checks",
          partial: true,
        });
      }
      rows = foldConvEvents(events, "compact");
      group = extractActivityGroup(rows);
      const nextActiveRun = resolveActivityGroupActive({
        turnActive: true,
        isLiveTail: true,
        rowRunning: Boolean(group.running),
        groupStreamingThinking: Boolean(group.streamingThinking),
        hasFollowingAssistant: Boolean(group.hasFollowingAssistant),
      });
      if (nextActiveRun !== groupActive) midTurnActiveToggles += 1;
      groupActive = nextActiveRun;

      const nextOpenRun = resolveNextActivityGroupOpen({
        prevOpen: open,
        userToggled: false,
        groupActive,
        turnActive: true,
        isWorking: true,
        defaultOpen: Boolean(group.defaultOpen),
        hasFollowingAssistant: Boolean(group.hasFollowingAssistant),
      });
      if (nextOpenRun !== open) midTurnOpenToggles += 1;
      open = nextOpenRun;

      const nextRawRun = resolveNextActivityGroupOpen({
        prevOpen: openRawHysteresis,
        userToggled: false,
        groupActive: true,
        turnActive: true,
        isWorking: true,
        defaultOpen: Boolean(group.defaultOpen),
        hasFollowingAssistant: Boolean(group.hasFollowingAssistant),
      });
      if (nextRawRun !== openRawHysteresis) midTurnRawHysteresisToggles += 1;
      openRawHysteresis = nextRawRun;
    }

    assert.equal(observedGapCount, 100);
    assert.equal(midTurnOpenToggles, 0, "open state must never strobe during 100 inter-tool gaps");
    assert.equal(midTurnRawHysteresisToggles, 0, "hysteresis latch must prevent collapse even if raw groupActive drops");
    assert.equal(midTurnActiveToggles, 0, "effective groupActive must stay calmly live across inter-tool gaps");
    assert.equal(open, true);

    // 3) Final assistant message arrives -> group collapses ONCE cleanly
    events.push({
      id: "asst-final",
      session: "s-1",
      ts: 5_000,
      kind: "assistant_message",
      text: "All 100 checks passed.",
    });
    rows = foldConvEvents(events, "compact");
    group = extractActivityGroup(rows);
    assert.equal(group.hasFollowingAssistant, true);

    const activeAfterReply = resolveActivityGroupActive({
      turnActive: true,
      isLiveTail: false,
      rowRunning: Boolean(group.running),
      groupStreamingThinking: Boolean(group.streamingThinking),
      hasFollowingAssistant: Boolean(group.hasFollowingAssistant),
    });
    assert.equal(activeAfterReply, false);
    const openAfterReply = resolveNextActivityGroupOpen({
      prevOpen: open,
      userToggled: false,
      groupActive: activeAfterReply,
      turnActive: true,
      isWorking: false,
      defaultOpen: Boolean(group.defaultOpen),
      hasFollowingAssistant: Boolean(group.hasFollowingAssistant),
    });
    assert.equal(openAfterReply, false, "group must collapse once following assistant message arrives");

    // 4) Tool-only turn with no assistant reply still collapses once turn ends (turnActive=false)
    const openAfterTurnEnd = resolveNextActivityGroupOpen({
      prevOpen: true,
      userToggled: false,
      groupActive: false,
      turnActive: false,
      isWorking: false,
      defaultOpen: false,
      hasFollowingAssistant: false,
    });
    assert.equal(openAfterTurnEnd, false, "group must collapse once turn stops working");
  });

  test("user manual collapse mid-turn is never forcibly reopened by subsequent tools or gaps", () => {
    let open = false; // user clicked to collapse while active
    const userToggled = true;
    for (let i = 0; i < 40; i += 1) {
      open = resolveNextActivityGroupOpen({
        prevOpen: open,
        userToggled,
        groupActive: i % 2 === 0,
        turnActive: true,
        isWorking: true,
        defaultOpen: false,
        hasFollowingAssistant: false,
      });
      assert.equal(open, false, `manual collapse must hold at tick ${i}`);
    }

    // Conversely, manual expand on a settled group stays expanded
    const stayedOpen = resolveNextActivityGroupOpen({
      prevOpen: true,
      userToggled: true,
      groupActive: false,
      turnActive: false,
      isWorking: false,
      defaultOpen: false,
      hasFollowingAssistant: true,
    });
    assert.equal(stayedOpen, true);
  });

  test("CompactTraceViewport (compact stream, minimal rail, and single pure thinking) guards against gap flicker", () => {
    // Single pure thinking with defaultOpen=true: brief groupActive=false gap during active working turn MUST NOT pop open
    let singleOpen = false;
    for (let i = 0; i < 30; i += 1) {
      singleOpen = resolveNextSingleThinkingDetailOpen({
        prevOpen: singleOpen,
        userToggled: false,
        groupActive: i % 2 === 0,
        turnWorking: true,
        defaultOpen: true,
        hasFollowingAssistant: false,
      });
      assert.equal(singleOpen, false, `singleDetailOpen must not flash open on gap tick ${i}`);
    }
    // Once turn settles with defaultOpen=true and no following assistant reply, opens cleanly once
    assert.equal(
      resolveNextSingleThinkingDetailOpen({
        prevOpen: singleOpen,
        userToggled: false,
        groupActive: false,
        turnWorking: false,
        defaultOpen: true,
        hasFollowingAssistant: false,
      }),
      true,
    );
    // Once following assistant reply arrives, closes cleanly
    assert.equal(
      resolveNextSingleThinkingDetailOpen({
        prevOpen: true,
        userToggled: false,
        groupActive: false,
        turnWorking: false,
        defaultOpen: true,
        hasFollowingAssistant: true,
      }),
      false,
    );

    // Compact stream mode stays open across inter-tool gaps and collapses when reply arrives
    let dsOpen = true;
    for (let i = 0; i < 20; i += 1) {
      dsOpen = resolveNextCompactTraceOpen({
        mode: "deepseek",
        prevOpen: dsOpen,
        userToggled: false,
        groupActive: i % 2 === 0,
        turnWorking: true,
        defaultOpen: false,
        hasFollowingAssistant: false,
      });
      assert.equal(dsOpen, true);
    }
    assert.equal(
      resolveNextCompactTraceOpen({
        mode: "deepseek",
        prevOpen: dsOpen,
        userToggled: false,
        groupActive: false,
        turnWorking: false,
        defaultOpen: false,
        hasFollowingAssistant: true,
      }),
      false,
    );

    // Non-tail historical group is never treated as turnWorking
    assert.equal(
      isActivityGroupTurnWorking({ turnActive: true, isLiveTail: false, hasFollowingAssistant: false }),
      false,
    );
  });

  test("Real React rendering of ChatTimelineRows & CompactTraceViewport stays expanded & live during an inter-tool gap, and settles when finished", () => {
    const gapEvents: ConvEvent[] = [
      { id: "u-r", session: "s-r", ts: 100, kind: "user_message", text: "Check files" },
      { id: "tc-r1", session: "s-r", ts: 110, kind: "tool_call", call_id: "c-r1", name: "read_file", input: { Path: "a.ts" } },
      { id: "tr-r1", session: "s-r", ts: 120, kind: "tool_result", call_id: "c-r1", name: "read_file", output: "ok", is_error: false },
      { id: "tc-r2", session: "s-r", ts: 130, kind: "tool_call", call_id: "c-r2", name: "read_file", input: { Path: "b.ts" } },
      { id: "tr-r2", session: "s-r", ts: 140, kind: "tool_result", call_id: "c-r2", name: "read_file", output: "ok", is_error: false },
    ];
    const gapRows = foldConvEvents(gapEvents, "compact");
    const gapGroup = extractActivityGroup(gapRows);
    assert.equal(gapGroup.running, false, "fixture must be in exact inter-tool gap (running=false)");

    try {
      // 1) Classic detailed mode: during active working gap -> expanded & running (not collapsed!)
      resetCompactTraceStyleForTest();
      const detailedGapHtml = renderToStaticMarkup(
        createElement(ChatTimelineRows, { rows: gapRows, subs: [], isWorking: true }),
      );
      assert.match(detailedGapHtml, /class="t3-work-block running"/);
      assert.match(detailedGapHtml, /class="t3-work-row" aria-expanded="true"/);

      // Classic detailed mode once turn finishes -> collapsed & settled
      const detailedDoneHtml = renderToStaticMarkup(
        createElement(ChatTimelineRows, { rows: gapRows, subs: [], isWorking: false }),
      );
      assert.match(detailedDoneHtml, /class="t3-work-block"/);
      assert.match(detailedDoneHtml, /class="t3-work-row" aria-expanded="false"/);

      // 2) Compact stream mode: during active working gap -> stays open & live, never flashes "已完成"
      setCompactTraceStyle("deepseek");
      const dsGapHtml = renderToStaticMarkup(
        createElement(ChatTimelineRows, { rows: gapRows, subs: [], isWorking: true }),
      );
      assert.match(dsGapHtml, /data-testid="compact-trace-deepseek-viewport"/);
      assert.doesNotMatch(dsGapHtml, /已完成，共/);

      // 3) Single pure thinking with defaultOpen=true during active gap (groupActive=false, turnWorking=true) must NOT pop open
      const singleThoughtRow: ActivityGroupRow = {
        kind: "activity_group",
        id: "grp-single-gap",
        ts: 1_000,
        endTs: 1_500,
        tools: [] as ToolStep[],
        thoughts: ["Inspecting module boundaries"],
        notes: [],
        entries: [{ kind: "thinking", id: "th-gap-1", text: "Inspecting module boundaries", ts: 1_000 }] as TurnEntry[],
        latestThought: "Inspecting module boundaries",
        running: false,
        failedCount: 0,
        headline: "思考过程",
        detailLine: "",
        series: [],
        defaultOpen: true,
        hasFollowingAssistant: false,
      };
      const singleGapHtml = renderToStaticMarkup(
        createElement(CompactTraceViewport, {
          mode: "deepseek",
          row: singleThoughtRow,
          groupActive: false,
          turnWorking: true,
        }),
      );
      assert.doesNotMatch(
        singleGapHtml,
        /data-testid="compact-trace-deepseek-viewport"/,
        "single pure-thinking drawer must not pop open on a transient gap while turnWorking=true",
      );
    } finally {
      resetCompactTraceStyleForTest();
    }
  });
});
