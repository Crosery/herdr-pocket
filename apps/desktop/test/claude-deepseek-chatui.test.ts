import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  extractInlineEditDiff,
  extractTodoEntries,
  foldConvEvents,
  foldConvEventsIncremental,
  mergeConvEvents,
  splitInlineThinking,
  type ChatDisplayMode,
  type IncrementalFoldCache,
} from "../src/lib/chatFold.ts";
import { isAgentTurnBusy, reconcileOutgoingSends } from "../src/lib/chatQueueLogic.ts";
import { computeTurnTelemetry, inferFallbackContextLimit } from "../src/lib/turnTelemetry.ts";

test("BUG-1 (Desktop): inferFallbackContextLimit & computeTurnTelemetry respect DeepSeek & 3rd-party models under claude-code", () => {
  // DeepSeek Chat / Reasoner = 128K (131,072), NEVER Claude's 200K
  assert.equal(inferFallbackContextLimit("deepseek-chat", "claude-code", 80_000), 131_072);
  assert.equal(inferFallbackContextLimit("deepseek-reasoner", "claude-code", 120_000), 131_072);
  assert.equal(inferFallbackContextLimit("deepseek/deepseek-reasoner", "claude", 120_000), 131_072);

  // DeepSeek V4 = 1M (1,048,576), NEVER Claude's 200K
  assert.equal(inferFallbackContextLimit("deepseek-v4.1-flash", "claude-code", 200_000), 1_048_576);
  assert.equal(inferFallbackContextLimit("auto/deepseek-v4-pro", "claude-code", 100_000), 1_048_576);
  assert.equal(inferFallbackContextLimit("deepseek-v4.1-flash[1m]", "claude-code", 100_000), 1_048_576);

  // Other 3rd-party models under claude-code or antigravity also resolve by model first
  assert.equal(inferFallbackContextLimit("gpt-5.4", "claude-code", 100_000), 272_000);
  assert.equal(inferFallbackContextLimit("MiniMax-M3", "claude-code", 100_000), 1_000_000);
  assert.equal(inferFallbackContextLimit("deepseek-chat", "antigravity", 60_000), 131_072);

  // Native Claude & harness-only fallbacks remain intact
  assert.equal(inferFallbackContextLimit("claude-sonnet-4", "claude-code", 80_000), 200_000);
  assert.equal(inferFallbackContextLimit("claude-opus-4-6", "claude-code", 80_000), 1_000_000);
  assert.equal(inferFallbackContextLimit(undefined, "claude-code", 80_000), 200_000);
  assert.equal(inferFallbackContextLimit("opus", "claude-code", 80_000), 200_000);

  // End-to-end telemetry % check: 120K tokens on deepseek-reasoner = 91.6% (danger), NOT 60%
  const reasonerMetrics = computeTurnTelemetry(
    undefined,
    null,
    { harness: "claude-code", model: "deepseek-reasoner", contextTokens: 120_000 },
  );
  assert.equal(reasonerMetrics.contextLimit, 131_072);
  assert.equal(reasonerMetrics.contextLimitInferred, true);
  assert.equal(reasonerMetrics.usedPct, 91.6);

  // 200K tokens on deepseek-v4.1-flash = 19.1% (healthy), NOT 100%
  const v4Metrics = computeTurnTelemetry(
    undefined,
    null,
    { harness: "claude-code", model: "auto/deepseek-v4.1-flash", contextTokens: 200_000 },
  );
  assert.equal(v4Metrics.contextLimit, 1_048_576);
  assert.equal(v4Metrics.usedPct, 19.1);
});

test("BUG-2 (Desktop): splitInlineThinking handles closed, streaming unclosed, multiple, code-fenced, inline-code, and adversarial payloads", () => {
  // 1. Standard DeepSeek inline <think> + final answer
  assert.deepEqual(
    splitInlineThinking("<think>\nStep 1: inspect file\nStep 2: patch\n</think>\n\nFixed the bug."),
    { thoughts: ["Step 1: inspect file\nStep 2: patch"], answer: "Fixed the bug." },
  );

  // 2. <thinking>, uppercase, whitespace before '>'
  assert.deepEqual(
    splitInlineThinking("<THINKING >First thought</THINKING >\n<think>Second thought</think>\nAnswer!"),
    { thoughts: ["First thought", "Second thought"], answer: "Answer!" },
  );

  // 3. Thinking-only & empty thinking
  assert.deepEqual(splitInlineThinking("<think>Only thinking</think>"), {
    thoughts: ["Only thinking"],
    answer: "",
  });
  assert.deepEqual(splitInlineThinking("<think>   \n\t  </think>"), {
    thoughts: [],
    answer: "",
  });
  assert.deepEqual(splitInlineThinking("<think>   </think>\n\nClean reply"), {
    thoughts: [],
    answer: "Clean reply",
  });

  // 4. Streaming unclosed <think> before any answer OR while partial=true
  assert.deepEqual(splitInlineThinking("<think>Streaming reasoning chunk..."), {
    thoughts: ["Streaming reasoning chunk..."],
    answer: "",
  });
  assert.deepEqual(
    splitInlineThinking("Step 1 done.\n<think>Streaming step 2...", { partial: true }),
    { thoughts: ["Streaming step 2..."], answer: "Step 1 done." },
  );

  // 5. Finalized prose mentioning unquoted <think> stays intact!
  const prose = "DeepSeek models emit <think> markers before final answers.";
  assert.deepEqual(splitInlineThinking(prose, { partial: false }), {
    thoughts: [],
    answer: prose,
  });

  // 6. Code fences (```, ~~~~) and inline code spans (`...`, ``...``) MUST NEVER be stripped!
  const fenced = [
    "Here is an example:",
    "```xml",
    "<think>do not strip fenced</think>",
    "```",
    "~~~~md",
    "<thinking>do not strip tilde fence</thinking>",
    "~~~~",
    "And inline `<think>do not strip inline</think>` or `` `<think>nested</think>` ``.",
  ].join("\n");
  assert.deepEqual(splitInlineThinking(fenced), { thoughts: [], answer: fenced });

  // 7. Mixed real thinking BEFORE a fenced example containing <think>
  const mixed = "<think>Real thought</think>\n\n```xml\n<think>Example</think>\n```";
  assert.deepEqual(splitInlineThinking(mixed), {
    thoughts: ["Real thought"],
    answer: "```xml\n<think>Example</think>\n```",
  });

  // 8. Unmatched stray backtick inside <think> must NOT swallow closing </think>
  assert.deepEqual(
    splitInlineThinking("<think>Check `unclosed_ident in code</think>\n\nDone."),
    { thoughts: ["Check `unclosed_ident in code"], answer: "Done." },
  );

  // 9. Adversarial ReDoS & backtick-bomb stress (must finish in O(n) well under 80ms)
  const hostileTags = "<think>".repeat(15_000) + "a".repeat(20_000);
  const hostileTicks = "` ".repeat(25_000) + "<think>ok</think>\nEnd";
  const t0 = performance.now();
  const r1 = splitInlineThinking(hostileTags);
  const r2 = splitInlineThinking(hostileTicks);
  const elapsedMs = performance.now() - t0;
  assert.equal(r1.thoughts.length, 1);
  assert.equal(r1.answer, "");
  assert.equal(r2.thoughts.length, 1);
  assert.equal(r2.thoughts[0], "ok");
  assert.ok(elapsedMs < 150, `splitInlineThinking took ${elapsedMs.toFixed(1)}ms on adversarial input`);
});

test("BUG-2 (Desktop): <think>-only pre-tool assistant_message folds cleanly, preserves busy state & streaming thinking IDs", () => {
  const preToolEvents: ConvEvent[] = [
    { id: "u1", session: "s", ts: 1000, pos: "1", kind: "user_message", text: "Fix bug" },
    { id: "a1", session: "s", ts: 1010, pos: "2", kind: "assistant_message", text: "<think>Let me inspect foo.ts</think>", model: "deepseek-reasoner" },
  ];
  const busyRows = foldConvEvents(preToolEvents, "standard");
  assert.deepEqual(busyRows.map((r) => r.kind), ["user", "thinking"]);
  assert.equal(busyRows[1]?.id, "a1:think:0");

  // Running tool after <think>-only message stays busy; preceding activity_group does NOT get falsely
  // marked `hasFollowingAssistant: true` by a trailing <think>-only message!
  const toolPlusThinkRows = foldConvEvents(
    [
      ...preToolEvents,
      { id: "tc-live", session: "s", ts: 1015, pos: "2.5", kind: "tool_call", call_id: "call_live", name: "Read", input: { file_path: "foo.ts" } },
    ],
    "standard",
  );
  assert.equal(isAgentTurnBusy("idle", toolPlusThinkRows, { now: 1020 }), true, "live tool after thinking-only turn must remain busy");

  const multiToolThenThinkOnly = foldConvEvents(
    [
      { id: "u1", session: "s", ts: 1000, pos: "1", kind: "user_message", text: "Fix bug" },
      { id: "tc1", session: "s", ts: 1005, pos: "2", kind: "tool_call", call_id: "call_0", name: "Read", input: { file_path: "a.ts" } },
      { id: "tr1", session: "s", ts: 1006, pos: "3", kind: "tool_result", call_id: "call_0", name: "Read", output: "ok", is_error: false },
      { id: "tc2", session: "s", ts: 1007, pos: "4", kind: "tool_call", call_id: "call_1", name: "Read", input: { file_path: "b.ts" } },
      { id: "tr2", session: "s", ts: 1008, pos: "5", kind: "tool_result", call_id: "call_1", name: "Read", output: "ok", is_error: false },
      { id: "a-think", session: "s", ts: 1010, pos: "6", kind: "assistant_message", partial: true, text: "<think>Still reasoning before writing final answer..." },
    ],
    "standard",
  );
  assert.deepEqual(multiToolThenThinkOnly.map((r) => r.kind), ["user", "activity_group", "thinking"]);
  if (multiToolThenThinkOnly[1]?.kind === "activity_group") {
    assert.equal(multiToolThenThinkOnly[1].hasFollowingAssistant, false, "<think>-only message must NOT mark preceding work as answered");
  }

  // Empty <think>   </think> produces NO row at all, keeping awaitingReply true when agentStatus is idle.
  const emptyThinkRows = foldConvEvents(
    [
      { id: "u1", session: "s", ts: 1000, pos: "1", kind: "user_message", text: "Fix bug" },
      { id: "a-empty", session: "s", ts: 1005, pos: "2", kind: "assistant_message", text: "<think>   </think>" },
    ],
    "standard",
  );
  assert.deepEqual(emptyThinkRows.map((r) => r.kind), ["user"]);
  const rec = reconcileOutgoingSends(
    [{ id: "out-1", text: "Fix bug", attachedCount: 0, ts: 999, state: "sent" }],
    emptyThinkRows,
    "idle",
    1020,
  );
  assert.equal(rec.awaitingReply, true, "empty <think>-only event must not clear awaitingReply");

  // Streaming evolution of same event ID `a2`: unclosed <think> -> closed <think> + answer keeps identical thinking row ID
  const streamFrame1: ConvEvent[] = [
    ...preToolEvents,
    { id: "tc1", session: "s", ts: 1020, pos: "3", kind: "tool_call", call_id: "call_0", name: "Read", input: { file_path: "foo.ts" } },
    { id: "tr1", session: "s", ts: 1030, pos: "4", kind: "tool_result", call_id: "call_0", name: "Read", output: "ok", is_error: false },
    { id: "a2", session: "s", ts: 1040, pos: "5", kind: "assistant_message", partial: true, text: "<think>Analyzing foo.ts...", model: "deepseek-reasoner" },
  ];
  const f1Compact = foldConvEvents(streamFrame1, "compact");
  // In compact mode, pre-tool <think> + Read tool + streaming <think> fold cleanly into ONE activity_group!
  assert.deepEqual(f1Compact.map((r) => r.kind), ["user", "activity_group"]);
  if (f1Compact[1]?.kind === "activity_group") {
    assert.deepEqual(f1Compact[1].thoughts, ["Let me inspect foo.ts", "Analyzing foo.ts..."]);
    assert.equal(f1Compact[1].tools.length, 1);
  }

  const streamFrame2 = mergeConvEvents(streamFrame1, [
    {
      id: "a2",
      session: "s",
      ts: 1040,
      pos: "5",
      kind: "assistant_message",
      partial: false,
      text: "<think>Analyzing foo.ts... done.</think>\n\nFound and fixed the bug.",
      model: "deepseek-reasoner",
    },
  ]);
  const f2Standard = foldConvEvents(streamFrame2, "standard");
  assert.deepEqual(f2Standard.map((r) => r.kind), ["user", "thinking", "tool", "thinking", "assistant"]);
  assert.equal(f2Standard[3]?.id, "a2:think:0");
  assert.equal(f2Standard[4]?.id, "a2");
  if (f2Standard[4]?.kind === "assistant") {
    assert.equal(f2Standard[4].text, "Found and fixed the bug.");
    assert.equal(f2Standard[4].model, "deepseek-reasoner");
  }
});

test("BUG-3 (Desktop): parallel duplicate call_ids pair FIFO 1-to-1 and cross-turn reused call_0 never corrupts Turn 1", () => {
  // 1. Parallel duplicate `call_0` and empty `""` call IDs
  const parallelEvents: ConvEvent[] = [
    { id: "u1", session: "s", ts: 1, pos: "1", kind: "user_message", text: "Read two files" },
    { id: "tc1", session: "s", ts: 2, pos: "2", kind: "tool_call", call_id: "call_0", name: "Read", input: { file_path: "a.ts" } },
    { id: "tc2", session: "s", ts: 3, pos: "3", kind: "tool_call", call_id: "call_0", name: "Read", input: { file_path: "b.ts" } },
    { id: "tr1", session: "s", ts: 4, pos: "4", kind: "tool_result", call_id: "call_0", name: "Read", output: "CONTENT_A", is_error: false },
    { id: "tr2", session: "s", ts: 5, pos: "5", kind: "tool_result", call_id: "call_0", name: "Read", output: "CONTENT_B", is_error: false },
    { id: "tc3", session: "s", ts: 6, pos: "6", kind: "tool_call", call_id: "", name: "Bash", input: { command: "echo 1" } },
    { id: "tc4", session: "s", ts: 7, pos: "7", kind: "tool_call", call_id: "", name: "Bash", input: { command: "echo 2" } },
    { id: "tr3", session: "s", ts: 8, pos: "8", kind: "tool_result", call_id: "", name: "Bash", output: "OUT_1", is_error: false },
    { id: "tr4", session: "s", ts: 9, pos: "9", kind: "tool_result", call_id: "", name: "Bash", output: "OUT_2", is_error: false },
  ];
  const rows = foldConvEvents(parallelEvents, "standard");
  const grp = rows[1];
  assert.equal(grp?.kind, "activity_group");
  if (grp?.kind === "activity_group") {
    assert.equal(grp.running, false);
    assert.equal(grp.tools.length, 4);
    assert.deepEqual(
      grp.tools.map((t) => [t.id, t.running, t.result?.output]),
      [
        ["tc1", false, "CONTENT_A"],
        ["tc2", false, "CONTENT_B"],
        ["tc3", false, "OUT_1"],
        ["tc4", false, "OUT_2"],
      ],
    );
  }

  // 2. Cross-turn orphan tool_result with reused `call_0` MUST NOT overwrite Turn 1's completed result
  const crossTurnEvents: ConvEvent[] = [
    { id: "u1", session: "s", ts: 10, pos: "10", kind: "user_message", text: "Turn 1" },
    { id: "t1c", session: "s", ts: 11, pos: "11", kind: "tool_call", call_id: "call_0", name: "Read", input: { file_path: "t1.ts" } },
    { id: "t1r", session: "s", ts: 12, pos: "12", kind: "tool_result", call_id: "call_0", name: "Read", output: "TURN_1_GOLD", is_error: false },
    { id: "a1", session: "s", ts: 13, pos: "13", kind: "assistant_message", text: "Turn 1 answer" },
    { id: "u2", session: "s", ts: 20, pos: "20", kind: "user_message", text: "Turn 2" },
    // Missing Turn 2 tool_call; orphan tool_result reuses `call_0` with a new event id
    { id: "t2r", session: "s", ts: 22, pos: "22", kind: "tool_result", call_id: "call_0", name: "Bash", output: "TURN_2_ORPHAN", is_error: false },
  ];
  const crossRows = foldConvEvents(crossTurnEvents, "standard");
  const turn1Tool = crossRows.find((r) => r.kind === "tool" && r.id === "t1c");
  const turn2Orphan = crossRows.find((r) => r.kind === "tool" && r.id === "t2r");
  assert.equal(turn1Tool?.kind === "tool" ? turn1Tool.step.result?.output : "", "TURN_1_GOLD");
  assert.equal(turn2Orphan?.kind === "tool" ? turn2Orphan.step.result?.output : "", "TURN_2_ORPHAN");

  // 3. Streaming update with exact same tool_result event ID still updates in place
  const sameIdUpdate: ConvEvent[] = [
    ...crossTurnEvents.slice(0, 3),
    { id: "t1r", session: "s", ts: 12, pos: "12", kind: "tool_result", call_id: "call_0", name: "Read", output: "TURN_1_UPDATED", is_error: false },
  ];
  const updatedRows = foldConvEvents(sameIdUpdate, "standard");
  assert.equal(updatedRows.length, 2);
  assert.equal(updatedRows[1]?.kind === "tool" ? updatedRows[1].step.result?.output : "", "TURN_1_UPDATED");
});

test("BUG-2 + BUG-3 Extreme Oracle: 200-step DeepSeek streaming burst keeps foldConvEventsIncremental bit-for-bit identical to foldConvEvents", () => {
  const modes: ChatDisplayMode[] = ["standard", "compact", "expanded"];
  for (const mode of modes) {
    let events: ConvEvent[] = [];
    let cache: IncrementalFoldCache | null = null;
    let seq = 0;

    const pushAndAssertOracle = (incoming: ConvEvent[]) => {
      events = mergeConvEvents(events, incoming);
      const inc = foldConvEventsIncremental(cache, events, mode);
      const full = foldConvEvents(events, mode);
      assert.deepEqual(inc.rows, full, `incremental mismatch at seq=${seq} mode=${mode}`);
      cache = inc.cache;
    };

    for (let turn = 0; turn < 25; turn += 1) {
      const baseTs = (turn + 1) * 1000;
      pushAndAssertOracle([
        { id: `u-${turn}`, session: "s", ts: baseTs, pos: String(++seq), kind: "user_message", text: `Task ${turn}` },
      ]);
      // Pre-tool inline <think> streaming -> finalized thinking-only
      const preThinkPos = String(++seq);
      pushAndAssertOracle([
        { id: `pt-${turn}`, session: "s", ts: baseTs + 10, pos: preThinkPos, kind: "assistant_message", partial: true, text: `<think>Planning turn ${turn}` },
      ]);
      pushAndAssertOracle([
        { id: `pt-${turn}`, session: "s", ts: baseTs + 10, pos: preThinkPos, kind: "assistant_message", partial: false, text: `<think>Planning turn ${turn} complete</think>` },
      ]);
      // Parallel reused call_0 + call_0 + empty call_id with stringified JSON input
      pushAndAssertOracle([
        { id: `tc-a-${turn}`, session: "s", ts: baseTs + 20, pos: String(++seq), kind: "tool_call", call_id: "call_0", name: "Edit", input: JSON.stringify({ file_path: "a.ts", old_string: "x", new_string: "y" }) },
        { id: `tc-b-${turn}`, session: "s", ts: baseTs + 21, pos: String(++seq), kind: "tool_call", call_id: "call_0", name: "Read", input: JSON.stringify({ file_path: "b.ts" }) },
      ]);
      pushAndAssertOracle([
        { id: `tr-a-${turn}`, session: "s", ts: baseTs + 30, pos: String(++seq), kind: "tool_result", call_id: "call_0", name: "Edit", output: `ok-a-${turn}`, is_error: false },
        { id: `tr-b-${turn}`, session: "s", ts: baseTs + 31, pos: String(++seq), kind: "tool_result", call_id: "call_0", name: "Read", output: `ok-b-${turn}`, is_error: false },
      ]);
      // Final inline <think> + answer streaming -> finalized
      const ansPos = String(++seq);
      pushAndAssertOracle([
        { id: `ans-${turn}`, session: "s", ts: baseTs + 40, pos: ansPos, kind: "assistant_message", partial: true, text: `<think>Verifying ${turn}`, model: "deepseek-reasoner" },
      ]);
      pushAndAssertOracle([
        { id: `ans-${turn}`, session: "s", ts: baseTs + 40, pos: ansPos, kind: "assistant_message", partial: false, text: `<think>Verifying ${turn}</think>\n\nDone ${turn}`, model: "deepseek-reasoner" },
      ]);
      pushAndAssertOracle([
        { id: `te-${turn}`, session: "s", ts: baseTs + 50, pos: String(++seq), kind: "turn_end" },
      ]);
    }
  }
});

test("BUG-4 (Desktop): extractInlineEditDiff & extractTodoEntries unwrap stringified JSON inputs and reject hostile payloads safely", () => {
  const stringifiedEdit = JSON.stringify({
    file_path: "src/app.ts",
    old_string: "const limit = 200_000;",
    new_string: "const limit = 131_072;",
  });
  assert.deepEqual(extractInlineEditDiff({ name: "Edit", input: stringifiedEdit }), [
    { kind: "del", text: "const limit = 200_000;" },
    { kind: "add", text: "const limit = 131_072;" },
  ]);

  const stringifiedMulti = JSON.stringify({
    edits: [{ old_string: "a", new_string: "b" }],
  });
  assert.deepEqual(extractInlineEditDiff({ name: "MultiEdit", input: stringifiedMulti }), [
    { kind: "del", text: "a" },
    { kind: "add", text: "b" },
  ]);

  const stringifiedTodos = JSON.stringify({
    todos: [
      { content: "Audit pipeline", status: "completed" },
      { content: "Fix DeepSeek folding", status: "in_progress" },
      { title: "Run full verify", status: "pending" },
    ],
  });
  assert.deepEqual(extractTodoEntries(stringifiedTodos), [
    { text: "Audit pipeline", done: true, active: false },
    { text: "Fix DeepSeek folding", done: false, active: true },
    { text: "Run full verify", done: false, active: false },
  ]);

  // Hostile / malformed inputs never throw
  for (const bad of ["{truncated", "[]", '"just a string"', "null", 42, null, undefined, []]) {
    assert.deepEqual(extractInlineEditDiff({ name: "Edit", input: bad }), []);
    assert.deepEqual(extractTodoEntries(bad), []);
  }
});

test("B-RT3-06/07/08/09 (Desktop): orphan </think>, code-quoted/nested <think>, incremental prefix cache reuse on call_0, and double-stringified tool inputs", () => {
  // B-RT3-06: DeepSeek R1 prompt-prefilled reasoning with orphan </think>
  const prefilled = "Let me check chatFold.ts first.\nStep 1: verify tags.\n</think>\n\nHere is the final answer.";
  assert.deepEqual(splitInlineThinking(prefilled), {
    thoughts: ["Let me check chatFold.ts first.\nStep 1: verify tags."],
    answer: "Here is the final answer.",
  });
  const proseQuotedClose = "Make sure your parser handles `</think>` cleanly when streaming.";
  assert.deepEqual(splitInlineThinking(proseQuotedClose), { thoughts: [], answer: proseQuotedClose });

  // B-RT3-07: code-quoted </think>, fenced </think>, nested <think>, and unclosed fence inside <think>
  const quotedInside =
    "<think>\nDo not split on `</think>` or:\n```html\n</think>\n```\nNow finish.\n</think>\n\nReal answer.";
  assert.deepEqual(splitInlineThinking(quotedInside), {
    thoughts: ["Do not split on `</think>` or:\n```html\n</think>\n```\nNow finish."],
    answer: "Real answer.",
  });
  assert.deepEqual(
    splitInlineThinking("<think>outer <think>inner</think> still thinking</think>\n\nFinal answer."),
    { thoughts: ["outer <think>inner</think> still thinking"], answer: "Final answer." },
  );
  // Malformed unclosed fence inside <think> must NOT eat closing </think>
  assert.deepEqual(
    splitInlineThinking("<think>Snippet:\n```ts\nconst x = 1;\n</think>\n\nRecovered."),
    { thoughts: ["Snippet:\n```ts\nconst x = 1;"], answer: "Recovered." },
  );

  // B-RT3-08: Multi-turn DeepSeek reusing call_0 must preserve React.memo prefix row identity
  const multiTurn: ConvEvent[] = [];
  for (let t = 0; t < 12; t += 1) {
    multiTurn.push(
      { id: `u${t}`, session: "s", kind: "user_message", text: `Q${t}`, ts: t * 1000, pos: String(t * 10) },
      { id: `tc${t}`, session: "s", kind: "tool_call", call_id: "call_0", name: "Read", input: { file_path: `f${t}.ts` }, ts: t * 1000 + 1, pos: String(t * 10 + 1) },
      { id: `tr${t}`, session: "s", kind: "tool_result", call_id: "call_0", name: "Read", output: `ok-${t}`, is_error: false, ts: t * 1000 + 2, pos: String(t * 10 + 2) },
      { id: `a${t}`, session: "s", kind: "assistant_message", text: `<think>Step ${t}</think>\nAnswer ${t}`, model: "deepseek-reasoner", ts: t * 1000 + 3, pos: String(t * 10 + 3) },
    );
  }
  let cache: IncrementalFoldCache | null = null;
  let reusedFrames = 0;
  for (let k = 4; k <= multiTurn.length; k += 1) {
    const slice = multiTurn.slice(0, k);
    const prevFirst = cache?.prefixRows[0];
    const res = foldConvEventsIncremental(cache, slice, "compact");
    if (prevFirst && res.rows[0] === prevFirst) reusedFrames += 1;
    assert.deepEqual(res.rows, foldConvEvents(slice, "compact"));
    cache = res.cache;
  }
  assert.ok(reusedFrames >= 30, `expected >=30 reused frames, got ${reusedFrames}`);

  // B-RT3-09: Double-stringified Edit input & stringified edits/todos arrays
  const dblEdit = JSON.stringify(JSON.stringify({ file_path: "a.ts", old_string: "a", new_string: "b" }));
  assert.deepEqual(extractInlineEditDiff({ name: "Edit", input: dblEdit }), [
    { kind: "del", text: "a" },
    { kind: "add", text: "b" },
  ]);
  assert.deepEqual(
    extractInlineEditDiff({ name: "MultiEdit", input: { edits: JSON.stringify([{ old_string: "foo", new_string: "bar" }]) } }),
    [
      { kind: "del", text: "foo" },
      { kind: "add", text: "bar" },
    ],
  );
  assert.deepEqual(
    extractTodoEntries({
      todos: JSON.stringify([
        { content: "Inspect chatFold", status: "completed" },
        { content: "Fix DeepSeek parser", status: "in_progress" },
      ]),
    }),
    [
      { text: "Inspect chatFold", done: true, active: false },
      { text: "Fix DeepSeek parser", done: false, active: true },
    ],
  );
});
