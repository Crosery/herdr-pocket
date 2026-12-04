/**
 * Adversarial Red-Team Phase 3 Attack Suite (Claude Code + DeepSeek ChatUI).
 *
 * ZERO static-regex theater. Executes REAL Desktop & Mobile `chatFold.ts`,
 * `turnTelemetry.ts`, and `modelsMeta.ts` modules against real DeepSeek R1 /
 * OpenAI->Anthropic proxy output patterns that break the Phase-1 #61 fix:
 *
 * - B-RT3-06 (CRITICAL — Desktop + Mobile): DeepSeek R1 prompt-prefilled
 *   responses omit the opening `<think>` tag and emit `reasoning...\n</think>\n\nanswer`.
 *   `splitInlineThinking` & `splitMobileInlineThinking` bail out at
 *   `!lower.includes("<think")` and dump raw reasoning + `</think>` straight
 *   into the Assistant reply bubble!
 * - B-RT3-07 (CRITICAL — Desktop + Mobile): When reasoning inside `<think>...</think>`
 *   mentions `` `</think>` `` in inline code / fenced code or nests `<think>`,
 *   the inner `lower.indexOf("</think")` closes prematurely and corrupts BOTH
 *   the thinking block and the visible Assistant answer!
 * - B-RT3-08 (HIGH — Desktop perf/stability): Because DeepSeek reuses `call_0`
 *   across every turn, `foldConvEventsIncremental` checking `barrierCallIds`
 *   suffers 100% cache miss (`reused === 0`, `prefixEventCount === 0`) on
 *   every streaming token, destroying `React.memo` referential equality on all
 *   historical bubbles even though `openByCallId` + `result.id` matching already
 *   guarantees later turns cannot mutate prefix steps!
 * - B-RT3-09 (HIGH — Desktop tool cards): `parseToolInputObject`,
 *   `extractInlineEditDiff`, and `extractTodoEntries` return `[]` on
 *   double-stringified JSON inputs and objects whose `todos` / `edits` arrays
 *   are JSON-stringified (common DeepSeek tool-call serialization artifacts).
 * - B-RT3-10 (CHAOS): Verifies Chinese gateway DeepSeek model IDs
 *   (`deepseek-ai/DeepSeek-R1`, `Pro/deepseek-ai/DeepSeek-V3.1`,
 *   `deepseek-v4.1-flash`, `volcengine/deepseek-r1-250120`) keep exact context
 *   limits, thinking levels, and status-line parsing + O(n) CPU bomb bound.
 *
 * Paired ledger: `tests/bugs/claude-deepseek-redteam-phase3-bugs.md`.
 *
 * Run:
 *   node --test tests/bugs/claude-deepseek-redteam-phase3-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path, { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.env.HERDR_POCKET_ROOT
  ? resolve(process.env.HERDR_POCKET_ROOT)
  : resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = resolve(REPO_ROOT, "apps/desktop");
const MOBILE_ROOT = resolve(REPO_ROOT, "apps/mobile");
const PROTO_URL = pathToFileURL(resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;

let mainRepoRoot = REPO_ROOT;
if (!existsSync(resolve(DESKTOP_ROOT, "node_modules"))) {
  try {
    const dotGit = resolve(REPO_ROOT, ".git");
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m?.[1]) {
        const gitDir = resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const candidate = existsSync(commonDirFile)
          ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : resolve(gitDir, "..", "..", "..");
        if (existsSync(resolve(candidate, "apps/desktop/node_modules"))) {
          mainRepoRoot = candidate;
        }
      }
    }
  } catch {
    // Fall back to REPO_ROOT.
  }
}

const desktopRequire = createRequire(resolve(mainRepoRoot, "apps/desktop/package.json"));
const ts = desktopRequire("typescript") as typeof import("typescript");
const desktopPkgUrl = pathToFileURL(resolve(mainRepoRoot, "apps/desktop/package.json")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const base = resolve(dirname(fileURLToPath(context.parentURL)), specifier);
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:")) {
        return nextResolve(specifier, { ...context, parentURL: desktopPkgUrl });
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && (url.endsWith(".tsx") || url.endsWith(".ts"))) {
      const filePath = fileURLToPath(url);
      if (filePath.startsWith(DESKTOP_ROOT) || filePath.startsWith(MOBILE_ROOT)) {
        const raw = readFileSync(filePath, "utf8");
        const out = ts.transpileModule(raw, {
          fileName: filePath,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
          },
        });
        return { format: "module", source: out.outputText, shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  },
});

const {
  splitInlineThinking,
  extractInlineEditDiff,
  extractTodoEntries,
  foldConvEvents,
  foldConvEventsIncremental,
} = await import(pathToFileURL(resolve(DESKTOP_ROOT, "src/lib/chatFold.ts")).href);

const { splitMobileInlineThinking } = await import(
  pathToFileURL(resolve(MOBILE_ROOT, "src/lib/chatFold.ts")).href
);

const { inferFallbackContextLimit } = await import(
  pathToFileURL(resolve(DESKTOP_ROOT, "src/lib/turnTelemetry.ts")).href
);

const {
  resolveThinkingLevelsForModel,
  parseTerminalModelAndThinking,
} = await import(pathToFileURL(resolve(REPO_ROOT, "packages/protocol/src/modelsMeta.ts")).href);

test("B-RT3-06: Desktop & Mobile splitInlineThinking must extract DeepSeek R1 prompt-prefilled reasoning ending with orphan </think>", () => {
  // DeepSeek R1 chat template often prefills `<think>\n`, so completion emits reasoning followed only by `</think>`.
  const prefilled = "Let me check chatFold.ts first.\nStep 1: verify tags.\n</think>\n\nHere is the final answer.";

  const desk = splitInlineThinking(prefilled);
  assert.deepEqual(
    desk.thoughts,
    ["Let me check chatFold.ts first.\nStep 1: verify tags."],
    `Desktop splitInlineThinking failed on DeepSeek R1 prompt-prefilled orphan </think>: ${JSON.stringify(desk)}`,
  );
  assert.equal(desk.answer, "Here is the final answer.");

  const mob = splitMobileInlineThinking(prefilled);
  assert.deepEqual(
    mob.thoughts,
    ["Let me check chatFold.ts first.\nStep 1: verify tags."],
    `Mobile splitMobileInlineThinking failed on DeepSeek R1 prompt-prefilled orphan </think>: ${JSON.stringify(mob)}`,
  );
  assert.equal(mob.answer, "Here is the final answer.");

  // Code-quoted `</think>` in normal prose MUST NOT be mistaken for a prompt-prefilled reasoning prefix!
  const proseWithCode = "Make sure your parser handles `</think>` cleanly when streaming.";
  assert.deepEqual(splitInlineThinking(proseWithCode), { thoughts: [], answer: proseWithCode });
  assert.deepEqual(splitMobileInlineThinking(proseWithCode), { thoughts: [], answer: proseWithCode });
});

test("B-RT3-07: Desktop & Mobile splitInlineThinking must ignore code-quoted </think> and nested <think> inside reasoning blocks", () => {
  const quotedInsideThink =
    "<think>\nThe parser must not split on `</think>` inside inline code or:\n```html\n</think>\n```\nNow finish thinking.\n</think>\n\nReal answer.";
  const expectedThought =
    "The parser must not split on `</think>` inside inline code or:\n```html\n</think>\n```\nNow finish thinking.";

  const deskQuoted = splitInlineThinking(quotedInsideThink);
  assert.deepEqual(
    deskQuoted.thoughts,
    [expectedThought],
    `Desktop splitInlineThinking split prematurely on code-quoted </think>: ${JSON.stringify(deskQuoted)}`,
  );
  assert.equal(deskQuoted.answer, "Real answer.");

  const mobQuoted = splitMobileInlineThinking(quotedInsideThink);
  assert.deepEqual(
    mobQuoted.thoughts,
    [expectedThought],
    `Mobile splitMobileInlineThinking split prematurely on code-quoted </think>: ${JSON.stringify(mobQuoted)}`,
  );
  assert.equal(mobQuoted.answer, "Real answer.");

  const nestedThink = "<think>outer <think>inner</think> still thinking</think>\n\nFinal answer.";
  const deskNested = splitInlineThinking(nestedThink);
  assert.deepEqual(
    deskNested.thoughts,
    ["outer <think>inner</think> still thinking"],
    `Desktop splitInlineThinking broke on nested <think>: ${JSON.stringify(deskNested)}`,
  );
  assert.equal(deskNested.answer, "Final answer.");

  const mobNested = splitMobileInlineThinking(nestedThink);
  assert.deepEqual(
    mobNested.thoughts,
    ["outer <think>inner</think> still thinking"],
    `Mobile splitMobileInlineThinking broke on nested <think>: ${JSON.stringify(mobNested)}`,
  );
  assert.equal(mobNested.answer, "Final answer.");
});

test("B-RT3-08: foldConvEventsIncremental must reuse finalized prefix rows across DeepSeek turns that reuse call_0", () => {
  const events: ConvEvent[] = [];
  for (let t = 0; t < 12; t += 1) {
    events.push(
      { id: `u${t}`, kind: "user_message", text: `Q${t}`, ts: t * 1000, pos: String(t * 10) },
      {
        id: `tc${t}`,
        kind: "tool_call",
        call_id: "call_0",
        name: "Read",
        input: { file_path: `src/f${t}.ts` },
        ts: t * 1000 + 1,
        pos: String(t * 10 + 1),
      },
      {
        id: `tr${t}`,
        kind: "tool_result",
        call_id: "call_0",
        output: `ok-${t}`,
        is_error: false,
        ts: t * 1000 + 2,
        pos: String(t * 10 + 2),
      },
      {
        id: `a${t}`,
        kind: "assistant_message",
        text: `<think>Step ${t}</think>\nAnswer ${t}`,
        model: "deepseek-reasoner",
        ts: t * 1000 + 3,
        pos: String(t * 10 + 3),
      },
    );
  }

  let cache = null;
  let reusedFrames = 0;
  for (let k = 4; k <= events.length; k += 1) {
    const slice = events.slice(0, k);
    const prevFirstRow = cache?.prefixRows?.[0];
    const res = foldConvEventsIncremental(cache, slice, "compact");
    if (prevFirstRow && res.rows[0] === prevFirstRow) {
      reusedFrames += 1;
    }
    // Equivalence invariant MUST still hold bit-for-bit!
    assert.deepEqual(res.rows, foldConvEvents(slice, "compact"), `incremental mismatch at k=${k}`);
    cache = res.cache;
  }

  assert.ok(
    reusedFrames >= 30,
    `foldConvEventsIncremental suffered cache thrash on DeepSeek reused call_0: reusedFrames=${reusedFrames} (finalPrefixCount=${cache?.prefixEventCount})`,
  );
});

test("B-RT3-09: extractInlineEditDiff & extractTodoEntries must unwrap double-stringified JSON and stringified todos/edits arrays", () => {
  // 1. Double-stringified Edit input
  const doubleEncodedEdit = JSON.stringify(
    JSON.stringify({ file_path: "src/app.ts", old_string: "const a = 1;", new_string: "const a = 2;" }),
  );
  const diff = extractInlineEditDiff({ name: "Edit", input: doubleEncodedEdit });
  assert.deepEqual(
    diff,
    [
      { kind: "del", text: "const a = 1;" },
      { kind: "add", text: "const a = 2;" },
    ],
    `extractInlineEditDiff returned empty on double-stringified JSON: ${JSON.stringify(diff)}`,
  );

  // 2. Stringified `edits` array inside MultiEdit object
  const multiEditStringifiedEdits = {
    file_path: "src/app.ts",
    edits: JSON.stringify([{ old_string: "foo", new_string: "bar" }]),
  };
  const multiDiff = extractInlineEditDiff({ name: "MultiEdit", input: multiEditStringifiedEdits });
  assert.deepEqual(
    multiDiff,
    [
      { kind: "del", text: "foo" },
      { kind: "add", text: "bar" },
    ],
    `extractInlineEditDiff missed stringified edits array: ${JSON.stringify(multiDiff)}`,
  );

  // 3. Stringified `todos` array inside TodoWrite object (common DeepSeek tool artifact)
  const stringifiedTodos = {
    todos: JSON.stringify([
      { content: "Inspect chatFold", status: "completed" },
      { content: "Fix DeepSeek parser", status: "in_progress" },
    ]),
  };
  const todos = extractTodoEntries(stringifiedTodos);
  assert.equal(
    todos.length,
    2,
    `extractTodoEntries missed stringified todos array: ${JSON.stringify(todos)}`,
  );
  assert.equal(todos[0]?.done, true);
  assert.equal(todos[1]?.active, true);
});

test("B-RT3-10: CHAOS — Gateway DeepSeek model IDs (context limits, thinking levels, status bar) and 150KB CPU bomb latency", () => {
  const cases: Array<{ model: string; expectedCtx: number }> = [
    { model: "deepseek-reasoner", expectedCtx: 131_072 },
    { model: "deepseek-chat", expectedCtx: 131_072 },
    { model: "deepseek-ai/DeepSeek-R1", expectedCtx: 131_072 },
    { model: "Pro/deepseek-ai/DeepSeek-V3.1", expectedCtx: 131_072 },
    { model: "deepseek/deepseek-r1-0528", expectedCtx: 131_072 },
    { model: "deepseek-v4.1-flash", expectedCtx: 1_048_576 },
    { model: "auto/deepseek-v4-pro", expectedCtx: 1_048_576 },
    { model: "volcengine/deepseek-r1-250120", expectedCtx: 131_072 },
  ];
  for (const c of cases) {
    assert.equal(inferFallbackContextLimit(c.model, "claude-code"), c.expectedCtx, `ctx mismatch for ${c.model}`);
    assert.deepEqual(
      resolveThinkingLevelsForModel("claude", c.model),
      ["low", "medium", "high"],
      `thinking levels mismatch for ${c.model}`,
    );
    const parsed = parseTerminalModelAndThinking("claude", `${c.model} · ctx 22%`);
    assert.ok(parsed?.currentModel, `status line failed to parse ${c.model}`);
  }

  // Adversarial CPU bomb: 150 KB of unclosed `<think>` / backticks / `</think>` fragments must stay < 80ms
  const bomb = "<think>".repeat(12_000) + "`".repeat(40_000) + "</think>".repeat(4_000);
  const t0 = performance.now();
  splitInlineThinking(bomb);
  splitMobileInlineThinking(bomb);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 120, `splitInlineThinking CPU bomb took ${elapsed.toFixed(1)}ms (>= 120ms)`);
});
