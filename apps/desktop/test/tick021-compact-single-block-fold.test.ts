import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, foldConvEventsIncremental } from "../src/lib/chatFold.ts";
import {
  extractT3CommandChips,
  extractT3SupplementalCommandChips,
  resolveEffectiveChatFoldMode,
  resolveT3BarTitle,
} from "../src/lib/compactTraceChips.ts";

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

function makeInterleavedAntigravityTurn(prefix: string, baseTs: number): ConvEvent[] {
  return [
    { id: `${prefix}-u`, session: "s", ts: baseTs, kind: "user_message", text: "排查并修复运行时缺失问题" },
    { id: `${prefix}-r1`, session: "s", ts: baseTs + 1000, kind: "reasoning", text: "Initial interpretation assumed pi referred to the local CLI harness." },
    { id: `${prefix}-c1`, session: "s", ts: baseTs + 2000, kind: "tool_call", call_id: `${prefix}-1`, name: "run_command", input: { CommandLine: "which pi || true" } },
    { id: `${prefix}-c1r`, session: "s", ts: baseTs + 3000, kind: "tool_result", call_id: `${prefix}-1`, name: "run_command", output: "not found" },
    { id: `${prefix}-r2`, session: "s", ts: baseTs + 4000, kind: "reasoning", text: "Broken symlink points to an empty runtime path; checking npm prefix." },
    { id: `${prefix}-c2`, session: "s", ts: baseTs + 5000, kind: "tool_call", call_id: `${prefix}-2`, name: "run_command", input: { CommandLine: "npm config get prefix" } },
    { id: `${prefix}-c2r`, session: "s", ts: baseTs + 6000, kind: "tool_result", call_id: `${prefix}-2`, name: "run_command", output: "/usr/local" },
    { id: `${prefix}-r3`, session: "s", ts: baseTs + 7000, kind: "reasoning", text: "Checking shell profile and log file for deletion timestamps." },
    { id: `${prefix}-c3`, session: "s", ts: baseTs + 8000, kind: "tool_call", call_id: `${prefix}-3`, name: "read_file", input: { Path: "/workspace/demo/.zshrc" } },
    { id: `${prefix}-c3r`, session: "s", ts: baseTs + 9000, kind: "tool_result", call_id: `${prefix}-3`, name: "read_file", output: "export PATH=..." },
    { id: `${prefix}-a`, session: "s", ts: baseTs + 12_000, kind: "assistant_message", text: "已定位到软链断裂原因并完成修复。" },
  ];
}

describe("TICK-021 Desktop compact/minimal single-block folding & elevated card", () => {
  test("resolveEffectiveChatFoldMode forces compact folding whenever traceStyle is t3 (极简)", () => {
    assert.equal(resolveEffectiveChatFoldMode("standard", "t3"), "compact");
    assert.equal(resolveEffectiveChatFoldMode("expanded", "t3"), "compact");
    assert.equal(resolveEffectiveChatFoldMode("compact", "t3"), "compact");
    assert.equal(resolveEffectiveChatFoldMode("standard", "detailed"), "standard");
    assert.equal(resolveEffectiveChatFoldMode("expanded", "detailed"), "expanded");
    assert.equal(resolveEffectiveChatFoldMode("standard", "deepseek"), "standard");
  });

  test("interleaved Antigravity reasoning + commands + reads fold into EXACTLY ONE block with zero stray rows", () => {
    const events = makeInterleavedAntigravityTurn("ag", 10_000);
    const foldMode = resolveEffectiveChatFoldMode("standard", "t3");
    const rows = foldConvEvents(events, foldMode);
    assert.deepEqual(rows.map((r) => r.kind), ["user", "activity_group", "assistant"]);

    const grp = rows[1]!;
    assert.equal(grp.kind, "activity_group");
    if (grp.kind === "activity_group") {
      assert.equal(grp.entries.length, 6);
      assert.equal(grp.thoughts.length, 3);
      assert.equal(grp.tools.length, 3);
      assert.deepEqual(
        grp.entries.map((e) => e.kind),
        ["thinking", "tool", "thinking", "tool", "thinking", "tool"],
      );
      assert.equal(grp.hasFollowingAssistant, true);
    }
  });

  test("single thought and single command do NOT escape into standalone rows in compact mode", () => {
    const singleThought: ConvEvent[] = [
      { id: "u1", session: "s", ts: 1000, kind: "user_message", text: "解释一下原因" },
      { id: "r1", session: "s", ts: 2000, kind: "reasoning", text: "先分析调用链和状态流转" },
      { id: "a1", session: "s", ts: 3000, kind: "assistant_message", text: "核心原因是模式未透传。" },
    ];
    const thoughtRows = foldConvEvents(singleThought, "compact");
    assert.deepEqual(thoughtRows.map((r) => r.kind), ["user", "activity_group", "assistant"]);
    const thGrp = thoughtRows[1];
    assert.equal(thGrp?.kind, "activity_group");
    if (thGrp?.kind === "activity_group") {
      assert.equal(thGrp.thoughts.length, 1);
      assert.equal(thGrp.tools.length, 0);
      assert.equal(thGrp.entries.length, 1);
      const html = renderToStaticMarkup(createElement(CompactTraceViewport, { mode: "t3", row: thGrp, groupActive: false }));
      assert.match(html, /data-testid="compact-trace-t3-bar"/);
      assert.match(html, /data-step-count="1"/);
      assert.match(html, /思考过程/);
    }

    const singleCommand: ConvEvent[] = [
      { id: "u2", session: "s", ts: 10_000, kind: "user_message", text: "查看 git 状态" },
      { id: "c1", session: "s", ts: 11_000, kind: "tool_call", call_id: "cmd-1", name: "run_command", input: { CommandLine: "git status -s" } },
      { id: "c1r", session: "s", ts: 12_500, kind: "tool_result", call_id: "cmd-1", name: "run_command", output: "clean" },
      { id: "a2", session: "s", ts: 13_000, kind: "assistant_message", text: "工作区干净。" },
    ];
    const cmdRows = foldConvEvents(singleCommand, "compact");
    assert.deepEqual(cmdRows.map((r) => r.kind), ["user", "activity_group", "assistant"]);
    const cmdGrp = cmdRows[1];
    assert.equal(cmdGrp?.kind, "activity_group");
    if (cmdGrp?.kind === "activity_group") {
      assert.equal(cmdGrp.tools.length, 1);
      assert.equal(cmdGrp.thoughts.length, 0);
      const chips = extractT3CommandChips(cmdGrp.tools);
      assert.equal(chips[0]?.label, "git status -s");
      const html = renderToStaticMarkup(createElement(CompactTraceViewport, { mode: "t3", row: cmdGrp, groupActive: false }));
      assert.match(html, /data-testid="compact-trace-t3-bar"/);
      assert.match(html, /ctv-t3-cmd-chip/);
      assert.match(html, /git status -s/);
      assert.match(html, /1 步/);
    }
  });

  test("Codex multi-command turn, Claude inline thinking turn, and multi-turn separation remain strictly one block per turn", () => {
    const events: ConvEvent[] = [
      // Turn 1: Codex multi-command
      { id: "t1-u", session: "s", ts: 1000, kind: "user_message", text: "跑一下测试" },
      { id: "t1-r1", session: "s", ts: 1500, kind: "reasoning", text: "运行单测与类型检查" },
      { id: "t1-c1", session: "s", ts: 2000, kind: "tool_call", call_id: "call_0", name: "exec", input: { command: "pnpm typecheck" } },
      { id: "t1-c1r", session: "s", ts: 3000, kind: "tool_result", call_id: "call_0", name: "exec", output: "ok" },
      { id: "t1-c2", session: "s", ts: 4000, kind: "tool_call", call_id: "call_1", name: "exec", input: { command: "pnpm test" } },
      { id: "t1-c2r", session: "s", ts: 6000, kind: "tool_result", call_id: "call_1", name: "exec", output: "pass" },
      { id: "t1-a", session: "s", ts: 7000, kind: "assistant_message", text: "全部通过。" },
      // Turn 2: Claude inline <think> + tool call (reusing call_0!)
      { id: "t2-u", session: "s", ts: 20_000, kind: "user_message", text: "再检查下 diff" },
      { id: "t2-th", session: "s", ts: 20_500, kind: "assistant_message", text: "<think>先查看最近提交的改动</think>" },
      { id: "t2-c1", session: "s", ts: 21_000, kind: "tool_call", call_id: "call_0", name: "bash", input: { command: "git diff --stat" } },
      { id: "t2-c1r", session: "s", ts: 22_000, kind: "tool_result", call_id: "call_0", name: "bash", output: "2 files" },
      { id: "t2-a", session: "s", ts: 23_000, kind: "assistant_message", text: "只有两处改动。" },
    ];

    const full = foldConvEvents(events, "compact");
    assert.deepEqual(full.map((r) => r.kind), ["user", "activity_group", "assistant", "user", "activity_group", "assistant"]);

    // Verify incremental fold matches full fold step-by-step
    let cache = null;
    for (let i = 1; i <= events.length; i += 1) {
      const inc = foldConvEventsIncremental(cache, events.slice(0, i), "compact");
      cache = inc.cache;
      const expected = foldConvEvents(events.slice(0, i), "compact");
      assert.deepEqual(
        inc.rows.map((r) => r.kind),
        expected.map((r) => r.kind),
        `Incremental fold diverged at prefix length ${i}`,
      );
    }

    const firstGrp = full[1];
    if (firstGrp?.kind === "activity_group") {
      const supplemental = extractT3SupplementalCommandChips(firstGrp.tools, []);
      assert.equal(supplemental.length, 2);
      assert.deepEqual(supplemental.map((c) => c.label), ["pnpm typecheck", "pnpm test"]);
    }
    assert.equal(
      resolveT3BarTitle({
        groupActive: false,
        hasActiveStep: false,
        activeLabel: "",
        toolNamesAndCategories: [],
        thoughtCount: 1,
        noteCount: 0,
        failedCount: 0,
        snippet: "排查路径缺失",
        fallbackLead: "思考过程",
      }),
      "思考过程 · 排查路径缺失",
    );
  });
});
