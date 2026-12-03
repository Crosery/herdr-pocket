import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  HARNESS_REGISTRY,
  UNIFLO_HARNESS_IDS,
  buildChoiceSelectKeys,
  type ConvEvent,
} from "@herdr-pocket/protocol";
import { buildAskQuestionDeck } from "../src/lib/askQuestion.ts";
import {
  foldConvEvents,
  foldConvEventsIncremental,
  toolCategory,
  toolInputSummary,
  type IncrementalFoldCache,
} from "../src/lib/chatFold.ts";
import { resolveLocalDirectLauncherArgv } from "../src/lib/fastLocalCreate.ts";
import { builtinSlashCommands, canonicalHarnessId } from "../src/lib/slashCommands.ts";
import { computeTurnTelemetry, inferFallbackContextLimit } from "../src/lib/turnTelemetry.ts";
import { resolveVendor } from "../src/lib/vendorLook.ts";
import { formatSidebarAgentRow } from "../src/shell/sidebarAgentRow.ts";

const ASSETS_DIR = join(import.meta.dirname, "..", "public", "assets");

describe("CHAOS-DESK-33: Full 33-harness Desktop rendering, icons, telemetry, Ask & 5,000-event fold torture", () => {
  test("all 33 Uniflo harnesses + mcode/mimo aliases resolve to existing non-unknown stickers, slash commands & telemetry", () => {
    for (const id of UNIFLO_HARNESS_IDS) {
      const entry = HARNESS_REGISTRY.find((e) => e.id === id)!;
      for (const variant of [id, id.toUpperCase(), entry.primaryBin, entry.label, ...entry.aliases]) {
        const vendor = resolveVendor(variant, false);
        assert.ok(vendor.sticker && vendor.sticker !== "vendors/unknown.webp", `unknown sticker for ${variant}`);
        assert.ok(existsSync(join(ASSETS_DIR, vendor.sticker)), `missing sticker file on disk: ${vendor.sticker}`);
        assert.equal(canonicalHarnessId(variant), id, `canonicalHarnessId(${variant})`);
        const cmds = builtinSlashCommands(variant, false);
        assert.ok(cmds.length >= 8, `expected >=8 slash commands for ${variant}`);
        assert.ok(cmds.some((c) => c.name === "/btw") && cmds.some((c) => c.name === "/usage"));

        // Sidebar row treats bare harness title as generic and prefixes space name
        const row = formatSidebarAgentRow(
          { localId: "t1", harness: variant, title: variant, where: "WorkSpace / 1", isShell: false },
          { showMachine: true, machineName: "MacBook" },
        );
        assert.equal(row.primary, `WorkSpace · ${variant}`);
      }
    }

    // Direct local creation supports mcode, mimo, dsh, grok, etc.
    assert.deepEqual(
      resolveLocalDirectLauncherArgv({ launcher: "minimax", isLocalDesktop: true, useWorktree: false, hasTask: false }),
      ["mcode"],
    );
    assert.deepEqual(
      resolveLocalDirectLauncherArgv({ launcher: "mimocode", isLocalDesktop: true, useWorktree: false, hasTask: false }),
      ["mimo"],
    );

    // Fallback context limits for MiniMax M3, DeepSeek v4, MiMo, Kimi, Qwen, Grok
    assert.equal(inferFallbackContextLimit("MiniMax-M3", "mcode", 120_000), 1_000_000);
    assert.equal(inferFallbackContextLimit("deepseek-v4.1-flash", "dsh", 80_000), 1_048_576);
    assert.equal(inferFallbackContextLimit("mimo-v2.6-pro", "mimo", 50_000), 262_144);
    const telem = computeTurnTelemetry([], null, {
      harness: "mcode",
      model: "MiniMax-M3",
      contextTokens: 250_000,
      cacheHitPct: 92.4,
    });
    assert.equal(telem.contextLimit, 1_000_000);
    assert.equal(telem.usedPct, 25);
    assert.equal(telem.cacheHitPct, 92.4);
  });

  test("folds 5,000+ realistic multi-harness events (33 harnesses × tool schemas) with 100% bit-exact incremental parity", () => {
    const toolMatrix: Array<[string, string]> = [
      ["read", "read"],
      ["ReadFile", "read"],
      ["get_skill_file", "read"],
      ["edit", "edit"],
      ["WriteFile", "edit"],
      ["multi_edit", "edit"],
      ["bash", "run"],
      ["ops_bash", "run"],
      ["exec_command", "run"],
      ["shell_command", "run"],
      ["python_repl", "run"],
      ["task_output", "run"],
      ["job_output", "run"],
      ["search_tools", "search"],
      ["Glob", "search"],
      ["mcp_browser", "web"],
      ["web_search", "web"],
      ["todowrite", "agent"],
      ["TaskCreate", "agent"],
      ["TaskUpdate", "agent"],
      ["Workflow", "agent"],
      ["update_steps", "agent"],
    ];
    for (const [toolName, expectedCat] of toolMatrix) {
      assert.equal(toolCategory(toolName), expectedCat, `toolCategory(${toolName})`);
    }

    // Stream 33 harnesses × 35 turns = 1,155 turns (~5,775 events) across incremental cache
    const events: ConvEvent[] = [];
    let cache: IncrementalFoldCache | null = null;
    let ts = 1_790_000_000_000;
    const t0 = performance.now();

    for (let i = 0; i < 33 * 35; i += 1) {
      const h = UNIFLO_HARNESS_IDS[i % UNIFLO_HARNESS_IDS.length]!;
      const [toolName] = toolMatrix[i % toolMatrix.length]!;
      const cid = `${h}-c-${i}`;
      events.push(
        { id: `u-${i}`, kind: "user_message", text: `[${h}] run step ${i}`, ts: ts++ },
        { id: `r-${i}`, kind: "reasoning", text: `reasoning for ${h} step ${i}`, ts: ts++ },
        { id: `tc-${i}`, kind: "tool_call", call_id: cid, name: toolName, input: { path: `/src/${h}/${i}.ts` }, ts: ts++ } as ConvEvent,
        { id: `tr-${i}`, kind: "tool_result", call_id: cid, name: toolName, output: `done ${i}`, ts: ts++ } as ConvEvent,
        { id: `a-${i}`, kind: "assistant_message", text: `Completed ${h} turn ${i}`, ts: ts++ },
      );
      if (i % 15 === 0) {
        const res = foldConvEventsIncremental(cache, events, "compact");
        cache = res.cache;
      }
    }
    const finalInc = foldConvEventsIncremental(cache, events, "compact");
    const elapsed = performance.now() - t0;
    assert.deepEqual(finalInc.rows, foldConvEvents(events, "compact"));
    assert.ok(elapsed < 600, `5,775-event 33-harness stream fold took ${elapsed.toFixed(1)}ms (budget <600ms)`);

    // omp HTML form ask tool summary never leaks raw HTML tags
    const htmlSummary = toolInputSummary(
      { i: "Confirming scope", html: "<form><p>Proceed with rollout?</p><label>Yes</label></form>" },
      "ask",
    );
    assert.ok(!htmlSummary.includes("<form>") && htmlSummary.includes("Proceed with rollout"));
  });

  test("1,000 AskQuestionDeck lifecycle transitions across all 33 harnesses never resurrect answered or dismissed cards", () => {
    for (let i = 0; i < 1_000; i += 1) {
      const h = UNIFLO_HARNESS_IDS[i % UNIFLO_HARNESS_IDS.length]!;
      const cid = `ask-${h}-${i}`;
      const askEvent: ConvEvent =
        i % 3 === 0
          ? ({
              id: `e-${i}`,
              kind: "tool_call",
              call_id: cid,
              name: "ask",
              input: { i: `Confirm ${h}`, html: '<form><p>Ship now?</p><label>Yes (Recommended)</label><label>Hold</label></form>' },
              ts: i * 10,
            } as ConvEvent)
          : ({
              id: `e-${i}`,
              kind: "tool_call",
              call_id: cid,
              name: i % 3 === 1 ? "AskUserQuestion" : "ask_user_question",
              input: {
                questions: [
                  {
                    header: h,
                    question: `Choose action for ${h}?`,
                    options: [
                      { label: "Proceed (Recommended)", description: "Fast path" },
                      { label: "Abort", description: "Stop safely" },
                    ],
                  },
                ],
              },
              ts: i * 10,
            } as ConvEvent);

      // 1. Open while blocked -> deck visible & arrow-key navigation works
      const openDeck = buildAskQuestionDeck({
        events: [askEvent],
        choiceLines: [],
        choices: [],
        agentStatus: "blocked",
      });
      assert.ok(openDeck && openDeck.entries.length === 2, `open deck missing for ${h}`);
      assert.deepEqual(
        buildChoiceSelectKeys({ entries: openDeck.entries, targetKey: "2", harness: h }),
        ["down", "enter"],
      );

      // 2. Submitted -> suppressed immediately (no zombie Q1)
      const afterSubmit = buildAskQuestionDeck({
        events: [askEvent],
        choiceLines: [],
        choices: [],
        agentStatus: "working",
        submittedCallId: cid,
      });
      assert.equal(afterSubmit, null, `zombie deck resurrected after submit for ${h}`);

      // 3. Answered with tool_result -> closed permanently
      const afterResult = buildAskQuestionDeck({
        events: [
          askEvent,
          { id: `r-${i}`, kind: "tool_result", call_id: cid, name: "ask", output: "A1: Proceed", ts: i * 10 + 1 } as ConvEvent,
        ],
        choiceLines: [],
        choices: [],
        agentStatus: "blocked",
      });
      assert.equal(afterResult, null, `answered ask stayed open for ${h}`);
    }
  });
});
