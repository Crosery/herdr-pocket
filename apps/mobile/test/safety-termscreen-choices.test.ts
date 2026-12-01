import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent, TerminalRowsEvent } from "@herdr-pocket/protocol";
import { parseAnsi } from "../src/lib/ansi.ts";

/** Deterministic Mulberry32 PRNG (seeded, zero unseeded randomness). */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

const HOOK_KEY = "__hpMobileProtoResolveInstalled";
async function ensureProtocolResolver(): Promise<void> {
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

await ensureProtocolResolver();

const protocol = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const { TermScreen } = (await import("../src/lib/termscreen.ts")) as typeof import("../src/lib/termscreen.ts");
const {
  buildMobileAskState,
  extractTerminalPrompt,
  findOpenMobileQuestionToolCall,
  parseChoices,
} = (await import("../src/lib/choices.ts")) as typeof import("../src/lib/choices.ts");

// ---------------------------------------------------------------------------
// termscreen.ts
// ---------------------------------------------------------------------------

function rowsEv(
  partial: Partial<TerminalRowsEvent> & { seq: number },
): TerminalRowsEvent {
  return {
    kind: "terminal_rows",
    cols: 0,
    rows: 0,
    at: 1_750_000_000_000 + partial.seq,
    ...partial,
  };
}

test("TermScreen maintains sequence continuity, rejects gaps, and handles restart/screen fallback", () => {
  const scr = new TermScreen();

  // Delta before initial whole screen is rejected
  assert.equal(scr.rows(rowsEv({ seq: 1, set: [[0, "delta"]] })), false);

  // Initial whole screen succeeds
  assert.equal(scr.rows(rowsEv({ seq: 1, lines: ["line 0", "line 1", "line 2"], cols: 80, rows: 24 })), true);
  const v1 = scr.view();
  assert.equal(v1.cols, 80);
  assert.equal(v1.height, 24);
  assert.equal(v1.rows.length, 3);
  const origIds = v1.rows.map((r) => r.id);

  // Sequential delta with shift=1 preserves surviving row IDs for scrolled lines
  assert.equal(scr.rows(rowsEv({ seq: 2, shift: 1, set: [[2, "line 3"]], length: 3 })), true);
  const v2 = scr.view();
  assert.equal(v2.rows.length, 3);
  assert.equal(v2.rows[0]!.id, origIds[1], "shifted line 1 kept its React key id");
  assert.equal(v2.rows[1]!.id, origIds[2], "shifted line 2 kept its React key id");
  assert.ok(v2.rows[2]!.id > origIds[2]!, "new line got a fresh monotonic id");
  assert.equal(v2.cols, 80, "cols retained when omitted on delta");
  assert.equal(v2.height, 24, "height retained when omitted on delta");

  // Out-of-order / missed seq returns false without mutating screen
  assert.equal(scr.rows(rowsEv({ seq: 4, set: [[0, "corrupt"]] })), false);
  assert.equal(scr.plain(), "line 1\nline 2\nline 3");

  // Duplicate seq also returns false
  assert.equal(scr.rows(rowsEv({ seq: 2, set: [[0, "dup"]] })), false);
  assert.equal(scr.plain(), "line 1\nline 2\nline 3");

  // restart() requires a fresh whole screen before accepting deltas again
  scr.restart();
  assert.equal(scr.rows(rowsEv({ seq: 1, set: [[0, "nope"]] })), false);
  assert.equal(scr.rows(rowsEv({ seq: 10, lines: ["fresh"] })), true);
  assert.equal(scr.plain(), "fresh");

  // screen() fallback updates content & resets stream state cleanly
  scr.screen({ ansi: "\x1b[32mhello\x1b[0m\nworld   \n\n", cols: 100, rows: 30 });
  const v3 = scr.view();
  assert.equal(v3.cols, 100);
  assert.equal(v3.height, 30);
  assert.equal(v3.rows.length, 2);
  assert.equal(scr.plain(), "hello\nworld");
});

test("TermScreen propagates cross-line SGR, computes widest CJK cells, and survives LineCache turnover", () => {
  const scr = new TermScreen();
  scr.rows(
    rowsEv({
      seq: 1,
      lines: ["\x1b[1;31mRed Bold", "Inherited Style", "\x1b[0m中文Wide"],
    }),
  );
  const v = scr.view();
  assert.equal(v.rows.length, 3);
  assert.equal(v.rows[1]!.row.runs[0]!.bold, true);
  assert.equal(v.rows[1]!.row.runs[0]!.fg, v.rows[0]!.row.runs[0]!.fg);
  assert.equal(v.rows[2]!.row.runs[0]!.bold, undefined);
  assert.equal(v.rows[2]!.row.cells, 8); // 2 CJK (4 cells) + "Wide" (4 cells)
  assert.equal(v.widest, 15); // "Inherited Style" = 15 cells

  // Cache turnover: feed >3100 distinct lines across snapshots and confirm parsed output remains exact
  for (let batch = 0; batch < 11; batch++) {
    const lines: string[] = [];
    for (let i = 0; i < 300; i++) {
      lines.push(`\x1b[36mbatch-${batch}-row-${i}\x1b[0m`);
    }
    scr.rows(rowsEv({ seq: batch + 2, lines }));
    const view = scr.view();
    assert.equal(view.rows.length, 300);
    assert.equal(view.rows[299]!.row.runs[0]!.text, `batch-${batch}-row-299`);
  }
});

test("TermScreen differential oracle: 120 seeded diffRows/rows streams match direct parseAnsi reference", () => {
  const rng = createRng(0x5c4ee11);
  const scr = new TermScreen();
  const palette = [
    "plain line",
    "\x1b[32mgreen status\x1b[0m",
    "\x1b[1;33mwarn: 中文测试\x1b[0m",
    "   ",
    "",
    "\x1b[44;37m highlighted \x1b[0m",
    "tab\taligned",
    "row-" + "x".repeat(25),
  ];

  let prev: string[] = [];
  for (let step = 1; step <= 120; step++) {
    const next: string[] = [];
    const dropHead = prev.length > 0 && rng() < 0.4 ? Math.min(prev.length, Math.floor(rng() * 3)) : 0;
    const kept = prev.slice(dropHead);
    for (const ln of kept) {
      next.push(rng() < 0.15 ? palette[Math.floor(rng() * palette.length)]! : ln);
    }
    const addCount = Math.floor(rng() * 4);
    for (let a = 0; a < addCount; a++) {
      next.push(`${palette[Math.floor(rng() * palette.length)]!} #${step}-${a}`);
    }
    if (next.length > 12) next.splice(0, next.length - 12);

    const ev: TerminalRowsEvent =
      step === 1 || rng() < 0.12
        ? rowsEv({ seq: step, lines: next, cols: 80, rows: 24 })
        : rowsEv({ seq: step, ...protocol.diffRows(prev, next), cols: 80, rows: 24 });

    assert.equal(scr.rows(ev), true, `step ${step} rejected`);
    prev = next;

    const view = scr.view();
    const refLines = parseAnsi(next.join("\n"));
    // When all lines are blank, parseAnsi keeps 1 empty line while TermScreen.view pops all blank rows
    const refNonEmpty =
      refLines.length === 1 && refLines[0]!.runs.length === 0 ? [] : refLines;
    assert.equal(view.rows.length, refNonEmpty.length, `step ${step}: row count mismatch`);
    for (let i = 0; i < view.rows.length; i++) {
      assert.equal(view.rows[i]!.row.cells, refNonEmpty[i]!.cells, `step ${step} row ${i} cells mismatch`);
      assert.equal(
        view.rows[i]!.row.runs.map((r) => r.text).join(""),
        refNonEmpty[i]!.runs.map((r) => r.text).join(""),
        `step ${step} row ${i} text mismatch`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// choices.ts
// ---------------------------------------------------------------------------

test("parseChoices and extractTerminalPrompt parse numbered and checkbox terminal prompts cleanly", () => {
  const numberedScreen = [
    "╭────────────────────────────────────╮",
    "│ Choose deployment strategy?        │",
    "│ Enter to select · Esc to cancel    │",
    "│ ❯ 1. Canary rollout (Recommended)  │",
    "│   2. Full rollout                  │",
    "│   3. Cancel                        │",
    "╰────────────────────────────────────╯",
  ];
  const choices = parseChoices(numberedScreen);
  assert.equal(choices.length, 3);
  assert.equal(choices[0]!.key, "1");
  assert.equal(choices[0]!.selected, true);
  assert.equal(extractTerminalPrompt(numberedScreen), "Choose deployment strategy?");

  // Fallback "? Question" line when no option list is present
  assert.equal(extractTerminalPrompt(["output", "? Confirm deletion?"]), "Confirm deletion?");
  assert.equal(extractTerminalPrompt(["plain output without prompt"]), undefined);
  assert.equal(extractTerminalPrompt([]), undefined);
});

test("findOpenMobileQuestionToolCall tracks open, answered, and superseded question calls accurately", () => {
  assert.equal(findOpenMobileQuestionToolCall([]), null);

  const askInput = {
    questions: [
      {
        question: "Pick a target?",
        header: "Target",
        multiSelect: false,
        options: [
          { label: "Staging (Recommended)", description: "Safe test env" },
          { label: "Production", description: "Live env" },
        ],
      },
    ],
  };

  // Unanswered question tool call is returned
  const openEvents: ConvEvent[] = [
    { id: "e1", session: "s1", ts: 1000, kind: "tool_call", name: "AskUserQuestion", call_id: "c1", input: askInput },
  ];
  const open = findOpenMobileQuestionToolCall(openEvents);
  assert.ok(open !== null);
  assert.equal(open.callId, "c1");
  assert.equal(open.questions.length, 1);
  assert.equal(open.questions[0]!.options.length, 2);

  // Answered by tool_result clears open call
  assert.equal(
    findOpenMobileQuestionToolCall([
      ...openEvents,
      { id: "e2", session: "s1", ts: 1001, kind: "tool_result", call_id: "c1", output: "Staging", is_error: false },
    ]),
    null,
  );

  // Superseded by subsequent user_message / assistant_message / reasoning / other tool_call clears open call
  for (const follower of [
    { id: "e2", session: "s1", ts: 1002, kind: "user_message", text: "never mind" } as ConvEvent,
    { id: "e2", session: "s1", ts: 1002, kind: "assistant_message", text: "continuing" } as ConvEvent,
    { id: "e2", session: "s1", ts: 1002, kind: "reasoning", text: "thinking" } as ConvEvent,
    { id: "e2", session: "s1", ts: 1002, kind: "tool_call", name: "Bash", call_id: "c2", input: { command: "ls" } } as ConvEvent,
  ]) {
    assert.equal(
      findOpenMobileQuestionToolCall([...openEvents, follower]),
      null,
      `follower kind=${follower.kind} must close open question`,
    );
  }
});

test("buildMobileAskState merges status gating, structured fallback, multi-question scoring, and submit step", () => {
  // Idle agent without question interaction returns null even if tailLines look like choices
  assert.equal(
    buildMobileAskState({
      agent: { status: "idle" },
      events: [],
      tailLines: ["1. Yes", "2. No"],
      liveChoices: [
        { key: "1", label: "Yes", selected: true },
        { key: "2", label: "No", selected: false },
      ],
    }),
    null,
  );

  // Structured fallback when liveChoices is empty and open AskUserQuestion exists
  const multiAsk: ConvEvent[] = [
    {
      id: "ev1",
      session: "s1",
      ts: 2000,
      kind: "tool_call",
      name: "AskUserQuestion",
      call_id: "call-multi",
      input: {
        questions: [
          {
            question: "Select database engine",
            header: "Database",
            multiSelect: false,
            options: [
              { label: "SQLite (Recommended)", description: "Embedded local DB" },
              { label: "PostgreSQL", description: "Networked relational DB" },
            ],
          },
          {
            question: "Select caching modules",
            header: "Cache",
            multiSelect: true,
            options: [
              { label: "In-memory LRU", description: "Fast per-process cache" },
              { label: "Redis Cluster", description: "Distributed cache" },
            ],
          },
        ],
      },
    },
  ];

  const fallbackState = buildMobileAskState({
    agent: { status: "working" },
    events: multiAsk,
    tailLines: [],
    liveChoices: [],
  });
  assert.ok(fallbackState !== null);
  assert.equal(fallbackState.fromStructuredTool, true);
  assert.equal(fallbackState.totalQuestions, 2);
  assert.equal(fallbackState.currentQuestionIndex, 0);
  assert.equal(fallbackState.entries[0]!.recommended, true);
  assert.equal(fallbackState.entries[0]!.description, "Embedded local DB");

  // Multi-question scoring matches Question #2 ("Cache") when terminal displays Question #2's options
  const matchedSecond = buildMobileAskState({
    agent: { status: "blocked" },
    events: multiAsk,
    tailLines: [
      "Select caching modules",
      "[ ] In-memory LRU",
      "[ ] Redis Cluster",
    ],
    liveChoices: [
      { key: "1", label: "In-memory LRU", selected: true, checked: false },
      { key: "2", label: "Redis Cluster", selected: false, checked: false },
    ],
  });
  assert.ok(matchedSecond !== null);
  assert.equal(matchedSecond.currentQuestionIndex, 1);
  assert.equal(matchedSecond.header, "Cache");
  assert.equal(matchedSecond.multiSelect, true);
  assert.equal(matchedSecond.entries[1]!.description, "Distributed cache");

  // Submit step detection
  const submitState = buildMobileAskState({
    agent: { status: "blocked" },
    events: multiAsk,
    tailLines: ["Review selections", "1. Submit answers", "2. Go back"],
    liveChoices: [
      { key: "1", label: "Submit answers", selected: true },
      { key: "2", label: "Go back", selected: false },
    ],
  });
  assert.ok(submitState !== null);
  assert.equal(submitState.isSubmitStep, true);
  assert.equal(submitState.header, "最后一步");
  assert.equal(submitState.multiSelect, false);
});
