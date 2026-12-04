/**
 * Regression & stress tests for Claude Code + DeepSeek ChatUI bugs on Mobile (BUG-1, BUG-2, BUG-3).
 *
 * Run from `apps/mobile`:
 *   pnpm --dir apps/mobile test
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileClaudeDeepseekHooks";

async function ensureProtocolHook(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

test("BUG-1 (Mobile): inferMobileFallbackContextLimit resolves DeepSeek & 3rd-party models before claude-code fallback", async () => {
  await ensureProtocolHook();
  const { inferMobileFallbackContextLimit } = await import("../src/lib/chatFold.ts");

  assert.equal(inferMobileFallbackContextLimit("deepseek-chat", "claude-code", 80_000), 131_072);
  assert.equal(inferMobileFallbackContextLimit("deepseek-reasoner", "claude-code", 120_000), 131_072);
  assert.equal(inferMobileFallbackContextLimit("deepseek-v4.1-flash", "claude-code", 200_000), 1_048_576);
  assert.equal(inferMobileFallbackContextLimit("auto/deepseek-v4-pro", "claude-code", 100_000), 1_048_576);
  assert.equal(inferMobileFallbackContextLimit("gpt-5.4", "claude-code", 100_000), 272_000);
  assert.equal(inferMobileFallbackContextLimit("claude-opus-4-6", "claude-code", 80_000), 1_000_000);
  assert.equal(inferMobileFallbackContextLimit(undefined, "claude-code", 80_000), 200_000);
});

test("BUG-2 (Mobile): inline <think> splitting extracts collapsible thoughts while preserving fenced/inline code & O(n) latency", async () => {
  await ensureProtocolHook();
  const { foldEvents, splitMobileInlineThinking } = await import("../src/lib/chatFold.ts");

  // Code fences & inline code stay untouched
  const fenced = "Example:\n```xml\n<think>keep</think>\n```\nInline `<think>keep</think>`.";
  assert.deepEqual(splitMobileInlineThinking(fenced), { thoughts: [], answer: fenced });

  // Streaming unclosed <think> + thinking-only before tool_call + final <think> + answer
  const events: ConvEvent[] = [
    { id: "u1", session: "s", ts: 1, kind: "user_message", text: "Check" },
    { id: "a1", session: "s", ts: 2, kind: "assistant_message", text: "<think>Inspecting first</think>" },
    { id: "tc1", session: "s", ts: 3, kind: "tool_call", call_id: "call_0", name: "Read", input: { file_path: "a.ts" } },
    { id: "tr1", session: "s", ts: 4, kind: "tool_result", call_id: "call_0", name: "Read", output: "ok", is_error: false },
    { id: "a2", session: "s", ts: 5, kind: "assistant_message", text: "<think>Ready to answer</think>\n\nAll set!" },
  ];

  const stdRows = foldEvents(events, "standard");
  assert.deepEqual(
    stdRows.map((r) => r.type),
    ["user", "thinking", "tool", "thinking", "assistant"],
  );
  assert.equal(stdRows[1]?.id, "a1:think:0");
  assert.equal(stdRows[3]?.id, "a2:think:0");
  assert.equal(stdRows[4]?.type === "assistant" ? stdRows[4].text : "", "All set!");

  const compactRows = foldEvents(events, "compact");
  assert.deepEqual(
    compactRows.map((r) => r.type),
    ["user", "tools", "assistant"],
  );
  if (compactRows[1]?.type === "tools") {
    assert.deepEqual(compactRows[1].thoughts, ["Inspecting first", "Ready to answer"]);
    assert.equal(compactRows[1].items.length, 1);
  }

  // Adversarial O(n) latency test
  const t0 = performance.now();
  const stress = splitMobileInlineThinking("<think>".repeat(15_000) + "` ".repeat(20_000));
  assert.equal(stress.thoughts.length, 1);
  assert.ok(performance.now() - t0 < 150);

  // B-RT3-06 & B-RT3-07: R1 orphan </think>, code-quoted </think>, and nested <think>
  const prefilled = "Plan first.\n</think>\n\nFinal answer.";
  assert.deepEqual(splitMobileInlineThinking(prefilled), { thoughts: ["Plan first."], answer: "Final answer." });
  const proseQuotedClose = "Keep `</think>` untouched in prose.";
  assert.deepEqual(splitMobileInlineThinking(proseQuotedClose), { thoughts: [], answer: proseQuotedClose });
  const quotedInside = "<think>\nDo not split on `</think>` or:\n```html\n</think>\n```\nDone.\n</think>\n\nReal answer.";
  assert.deepEqual(splitMobileInlineThinking(quotedInside), {
    thoughts: ["Do not split on `</think>` or:\n```html\n</think>\n```\nDone."],
    answer: "Real answer.",
  });
  assert.deepEqual(
    splitMobileInlineThinking("<think>outer <think>inner</think> still thinking</think>\n\nFinal."),
    { thoughts: ["outer <think>inner</think> still thinking"], answer: "Final." },
  );
});

test("BUG-3 (Mobile): parallel duplicate call_ids pair FIFO without spin-lock, cross-turn call_0 never corrupts Turn 1, and 1500 pairs stay O(N)", async () => {
  await ensureProtocolHook();
  const { foldEvents, foldEventsWithStats } = await import("../src/lib/chatFold.ts");

  // 1. Parallel duplicate `call_0` and empty `""`
  const parallelEvents: ConvEvent[] = [
    { id: "u1", session: "s", ts: 1, kind: "user_message", text: "Parallel tools" },
    { id: "tc1", session: "s", ts: 2, kind: "tool_call", call_id: "call_0", name: "Read", input: { file_path: "a.ts" } },
    { id: "tc2", session: "s", ts: 3, kind: "tool_call", call_id: "call_0", name: "Read", input: { file_path: "b.ts" } },
    { id: "tr1", session: "s", ts: 4, kind: "tool_result", call_id: "call_0", name: "Read", output: "RES_A", is_error: false },
    { id: "tr2", session: "s", ts: 5, kind: "tool_result", call_id: "call_0", name: "Read", output: "RES_B", is_error: false },
  ];
  const rows = foldEvents(parallelEvents, "standard");
  const group = rows[1];
  assert.equal(group?.type, "tools");
  if (group?.type === "tools") {
    assert.equal(group.items.length, 2);
    assert.equal(group.items[0]?.result?.output, "RES_A");
    assert.equal(group.items[1]?.result?.output, "RES_B");
    assert.equal(Boolean(group.items[0]?.orphaned), false);
    assert.equal(Boolean(group.items[1]?.orphaned), false);
  }

  // 2. Cross-turn orphan `call_0` does NOT overwrite Turn 1's historical result
  const crossTurn: ConvEvent[] = [
    { id: "u1", session: "s", ts: 10, kind: "user_message", text: "Turn 1" },
    { id: "t1c", session: "s", ts: 11, kind: "tool_call", call_id: "call_0", name: "Read", input: { file_path: "a.ts" } },
    { id: "t1r", session: "s", ts: 12, kind: "tool_result", call_id: "call_0", name: "Read", output: "TURN_1_INTACT", is_error: false },
    { id: "a1", session: "s", ts: 13, kind: "assistant_message", text: "Done 1" },
    { id: "u2", session: "s", ts: 20, kind: "user_message", text: "Turn 2" },
    { id: "t2r", session: "s", ts: 22, kind: "tool_result", call_id: "call_0", name: "Bash", output: "SHOULD_NOT_OVERWRITE_T1", is_error: false },
  ];
  const crossRows = foldEvents(crossTurn, "standard");
  const t1Tool = crossRows.find((r) => r.type === "tool" && r.id === "t1c");
  assert.equal(t1Tool?.type === "tool" ? t1Tool.result?.output : "", "TURN_1_INTACT");

  // 3. Drifted ask_question result on a colliding open call_id preserves the non-question tool open slot
  const driftedEvents: ConvEvent[] = [
    { id: "c-bash", session: "s", ts: 1, kind: "tool_call", call_id: "call_0", name: "Bash", input: { command: "ls" } },
    {
      id: "c-ask",
      session: "s",
      ts: 2,
      kind: "tool_call",
      call_id: "call_1",
      name: "ask_question",
      input: { questions: [{ question: "Deploy?", options: [{ label: "Yes" }, { label: "No" }] }] },
    },
    // Drifted answer arrives tagged with `call_0` instead of `call_1`
    { id: "r-ask", session: "s", ts: 3, kind: "tool_result", call_id: "call_0", name: "ask_question", output: "A1: Yes", is_error: false },
    // Real Bash result then arrives with `call_0`
    { id: "r-bash", session: "s", ts: 4, kind: "tool_result", call_id: "call_0", name: "Bash", output: "file.txt", is_error: false },
  ];
  const driftedRows = foldEvents(driftedEvents, "standard");
  assert.equal(driftedRows[0]?.type, "tools");
  if (driftedRows[0]?.type === "tools") {
    assert.equal(driftedRows[0].items[0]?.result?.output, "file.txt");
    assert.equal(driftedRows[0].items[1]?.result?.output, "A1: Yes");
  }

  // 4. High-volume O(N) perf with reused call_0 across 1,500 steps
  const burst: ConvEvent[] = [];
  for (let i = 0; i < 1500; i += 1) {
    const cid = `call_${i % 4}`;
    burst.push({ id: `c-${i}`, session: "s", ts: i * 2 + 1, kind: "tool_call", call_id: cid, name: "Read", input: {} });
    burst.push({ id: `r-${i}`, session: "s", ts: i * 2 + 2, kind: "tool_result", call_id: cid, name: "Read", output: `out-${i}`, is_error: false });
  }
  const stats = foldEventsWithStats(burst, "standard");
  assert.equal(stats.fallbackScans, 0);
  assert.equal(stats.rows.length, 1);
  if (stats.rows[0]?.type === "tools") {
    assert.equal(stats.rows[0].items.length, 1500);
    assert.equal(stats.rows[0].items[0]?.result?.output, "out-0");
    assert.equal(stats.rows[0].items[1499]?.result?.output, "out-1499");
  }
});
