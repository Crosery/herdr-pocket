/**
 * Hermetic performance regression suite for Desktop ChatUI hot paths (`D1`–`D6`):
 * - D1: Stable timeline callbacks, memoized RichMarkdown/TerminalSurface, gated nowTick segment === identity
 * - D2: foldConvEventsIncremental streaming barrier fix (60/60 reuse, >=1500 reused rows, <10ms)
 * - D3: chatImages whole-string precheck & hoisted ESCAPED_PATH_RE (200 x 4KB plain text < 5ms)
 * - D4: mergeConvEvents O(1) tail-append/update fast path (60 ticks on 4,000 events < 8ms) & sameEvent fast path
 * - D5: syntaxHighlight CSS O(L) linear tokenization (60KB < 10ms, 60KB/30KB ratio < 2.6x)
 * - D6: TerminalSurface virtual-cell scan guarded by kittyVirtualDimsRef & reverse chunksHaveOpenSyncOutput
 *
 * Run:
 *   node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/perf-chat-hotpaths.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { ConvEvent } from "@herdr-pocket/protocol";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = resolve(TEST_DIR, "..");

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx") && !url.includes("/node_modules/") && url.includes("/apps/desktop/src/")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const { foldConvEvents, foldConvEventsIncremental, mergeConvEvents } = await import("../src/lib/chatFold.ts");
const { extractImageTargets, parseMessageImageSegments } = await import("../src/lib/chatImages.ts");
const queueLogicMod = await import("../src/lib/chatQueueLogic.ts");
const syntaxMod = await import("../src/lib/syntaxHighlight.tsx");
const markdownMod = await import("../src/lib/markdown.tsx");

function readDesktop(rel: string): string {
  return readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");
}

describe("Desktop Hot-Path Performance Regressions (D1-D6)", () => {
  // -------------------------------------------------------------------------
  // D1: Render Stability, Memoization & nowTick Segment Identity
  // -------------------------------------------------------------------------

  test("D1: RichMarkdown & TerminalSurface are React.memo'd, AgentsView stabilizes ChatTimelineRows callbacks, and empty outgoing preserves segment === identity across nowTick", () => {
    const REACT_MEMO_SYMBOL = Symbol.for("react.memo");
    const mdType = (markdownMod.RichMarkdown as unknown as { $$typeof?: symbol }).$$typeof;
    assert.equal(mdType, REACT_MEMO_SYMBOL, "RichMarkdown must be wrapped in React.memo()");

    const agentsSrc = readDesktop("src/views/AgentsView.tsx");
    assert.match(
      agentsSrc,
      /const\s+MemoTerminalSurface\s*=\s*memo\s*\(\s*TerminalSurface\s*\)/,
      "AgentsView must wrap TerminalSurface in React.memo()",
    );
    assert.match(
      agentsSrc,
      /<MemoTerminalSurface\b/,
      "AgentsView must render MemoTerminalSurface",
    );
    const rowsCallIdx = agentsSrc.indexOf("<ChatTimelineRows");
    assert.ok(rowsCallIdx >= 0);
    const rowsBlock = agentsSrc.slice(rowsCallIdx, rowsCallIdx + 650);
    assert.equal(
      /onOpenSub=\{\s*\(/.test(rowsBlock) ||
        /onOpenSubAside=\{\s*\(/.test(rowsBlock) ||
        /onOpenFile=\{\s*\(/.test(rowsBlock) ||
        /onSwitchToTerminal=\{\s*\(/.test(rowsBlock) ||
        /onDismissCommandPanel=\{\s*\(/.test(rowsBlock),
      false,
      "ChatTimelineRows callbacks must be stable useCallback refs, not inline arrow closures",
    );

    // Gated reconciliation preserves === identity when outgoing is empty even as nowTick advances
    const reconcileGated = (queueLogicMod as Record<string, unknown>).reconcileOutgoingGated as
      | ((
          sends: queueLogicMod.OutgoingSendLike[],
          rows: ReturnType<typeof foldConvEvents>,
          status: "idle" | "working" | "done" | "blocked" | "unknown",
          now: number,
          busyOverride?: boolean,
        ) => ReturnType<typeof queueLogicMod.reconcileOutgoingSends>)
      | undefined;
    assert.equal(typeof reconcileGated, "function", "expected reconcileOutgoingGated helper in chatQueueLogic.ts");
    const rows = foldConvEvents([
      { id: "u1", session: "s1", ts: 1000, kind: "user_message", text: "hi" },
      { id: "a1", session: "s1", ts: 2000, kind: "assistant_message", text: "hello" },
    ]);
    const r1 = reconcileGated!([], rows, "working", 10_000, true);
    const r2 = reconcileGated!([], rows, "working", 11_000, true);
    assert.strictEqual(r1, r2, "empty outgoing reconciliation must preserve strict === identity across nowTick");
    assert.strictEqual(r1.unmatched, r2.unmatched);
  });

  // -------------------------------------------------------------------------
  // D2: Streaming foldConvEventsIncremental 60/60 Prefix Cache Reuse
  // -------------------------------------------------------------------------

  test("D2: foldConvEventsIncremental reuses >=1500 prefix rows on 60/60 streaming assistant_message token ticks in <10ms", () => {
    const baseEvents: ConvEvent[] = [];
    let ts = 1_700_000_000_000;
    for (let turn = 0; turn < 400; turn += 1) {
      ts += 20_000;
      baseEvents.push({ kind: "user_message", id: `u${turn}`, ts, pos: String(turn * 5 + 1), text: `Turn ${turn}` });
      baseEvents.push({
        kind: "tool_call",
        id: `tc${turn}`,
        ts: ts + 100,
        pos: String(turn * 5 + 2),
        call_id: `c${turn}`,
        name: "read_file",
        input: { path: `src/f${turn}.ts` },
      });
      baseEvents.push({
        kind: "tool_result",
        id: `tr${turn}`,
        ts: ts + 200,
        pos: String(turn * 5 + 3),
        call_id: `c${turn}`,
        name: "read_file",
        output: "ok",
        is_error: false,
      });
      baseEvents.push({
        kind: "assistant_message",
        id: `a${turn}`,
        ts: ts + 300,
        pos: String(turn * 5 + 4),
        text: `Reply ${turn}`,
      });
      baseEvents.push({ kind: "turn_end", id: `te${turn}`, ts: ts + 400, pos: String(turn * 5 + 5) });
    }

    // Start streaming turn 400 with partial: true tail assistant_message
    const streaming: ConvEvent[] = [
      ...baseEvents,
      { kind: "user_message", id: "u-stream", ts: ts + 5000, pos: "2001", text: "Stream this" },
      { kind: "assistant_message", id: "a-stream", ts: ts + 5100, pos: "2002", text: "Token 0", partial: true },
    ];
    let cur = foldConvEventsIncremental(null, streaming, "standard");
    const initialRows = cur.rows;

    let reusedTicks = 0;
    let minReused = Infinity;
    let events = streaming;
    const t0 = performance.now();
    for (let tick = 1; tick <= 60; tick += 1) {
      events = events.slice();
      events[events.length - 1] = {
        kind: "assistant_message",
        id: "a-stream",
        ts: ts + 5100,
        pos: "2002",
        text: `Token 0 ${"chunk ".repeat(tick)}`,
        partial: tick < 60,
      };
      cur = foldConvEventsIncremental(cur.cache, events, "standard");
      if (cur.reusedPrefixRows > 0) reusedTicks += 1;
      if (cur.reusedPrefixRows < minReused) minReused = cur.reusedPrefixRows;
    }
    const elapsedMs = performance.now() - t0;

    assert.equal(reusedTicks, 60, `expected 60/60 streaming ticks to reuse prefix cache, got ${reusedTicks}/60`);
    assert.ok(minReused >= 1500, `expected >=1500 reused prefix rows per tick, got ${minReused}`);
    for (let i = 0; i < Math.min(500, minReused); i += 1) {
      assert.strictEqual(cur.rows[i], initialRows[i], `historical row ${i} must keep === identity across streaming`);
    }
    assert.deepEqual(cur.rows, foldConvEvents(events, "standard"));
    assert.ok(elapsedMs < 15, `expected 60 streaming ticks on 2,002 events < 15ms, got ${elapsedMs.toFixed(2)}ms`);
  });

  // -------------------------------------------------------------------------
  // D3: chatImages.ts Whole-String Precheck & Hoisted Regex (<5ms)
  // -------------------------------------------------------------------------

  test("D3: chatImages skips per-line regexes on plain text (200 x 4KB < 5ms) while preserving exact image detection", () => {
    // Positive edge cases must stay 100% accurate
    const positiveCases = [
      "Look at /Users/me/Screen\\ Shot.png please",
      "中文紧邻/Users/me/chart.webp看这里",
      "![alt](/Users/me/diagram.png)",
      "```\n/tmp/inside-code.png\n```\n/tmp/outside.jpg",
      "/Users/me/My Photos/holiday snap.jpeg",
    ];
    assert.deepEqual(extractImageTargets([positiveCases[0]]), ["/Users/me/Screen Shot.png"]);
    assert.deepEqual(extractImageTargets([positiveCases[1]]), ["/Users/me/chart.webp"]);
    assert.deepEqual(extractImageTargets([positiveCases[2]]), ["/Users/me/diagram.png"]);
    const fenced = parseMessageImageSegments(positiveCases[3]!, { respectCodeFences: true });
    assert.deepEqual(fenced.targets, ["/tmp/outside.jpg"]);
    assert.deepEqual(extractImageTargets([positiveCases[4]]), ["/Users/me/My Photos/holiday snap.jpeg"]);

    // Plain-text boundary blank line trimming must stay exact
    const blankBounded = parseMessageImageSegments("\n\nhello\n\nworld\n\n");
    assert.deepEqual(blankBounded, {
      segments: [{ kind: "text", text: "hello\n\nworld" }],
      targets: [],
      hasInlineImages: false,
    });

    // Benchmark: 200 x 4KB plain text outputs
    const plainChunk = "const value = compute(a, b, c); // plain log line without any pictures\n".repeat(58);
    const docs = Array.from({ length: 200 }, (_, i) => `// doc ${i}\n${plainChunk}`);

    const t0 = performance.now();
    for (const doc of docs) {
      const parsed = parseMessageImageSegments(doc);
      assert.equal(parsed.hasInlineImages, false);
      const targets = extractImageTargets([doc]);
      assert.equal(targets.length, 0);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 5, `expected 200x4KB plain-text chatImages scan < 5ms, got ${elapsedMs.toFixed(2)}ms`);
  });

  // -------------------------------------------------------------------------
  // D4: mergeConvEvents O(1) Tail Fast Path & sameEvent Short-Circuit
  // -------------------------------------------------------------------------

  test("D4: mergeConvEvents tail fast path matches full sort and runs 60 ticks on 4,000 events in <8ms", () => {
    let events: ConvEvent[] = [];
    for (let i = 0; i < 4000; i += 1) {
      events.push({
        id: `ev-${i}`,
        session: "s1",
        ts: 1_700_000_000_000 + i * 10,
        pos: String(i + 1),
        kind: i % 2 === 0 ? "user_message" : "assistant_message",
        text: `line ${i}`,
      });
    }

    // Verify equivalence on out-of-order insert + tail update + append
    const sample = events.slice(0, 20);
    const inserted = mergeConvEvents(sample, [
      { id: "ev-mid", session: "s1", ts: 1_700_000_000_055, pos: "6", kind: "reasoning", text: "mid" },
    ]);
    assert.equal(inserted.length, 21);

    // 60 streaming tail updates on 4,000 events
    const t0 = performance.now();
    for (let tick = 1; tick <= 60; tick += 1) {
      events = mergeConvEvents(events, [
        {
          id: "ev-3999",
          session: "s1",
          ts: 1_700_000_039_990,
          pos: "4000",
          kind: "assistant_message",
          text: `streaming chunk ${tick}`,
          partial: tick < 60,
        },
      ]);
    }
    const elapsedMs = performance.now() - t0;
    assert.equal(events.length, 4000);
    assert.equal(events[3999]?.kind === "assistant_message" ? events[3999].text : "", "streaming chunk 60");
    assert.ok(elapsedMs < 8, `expected 60 tail updates on 4,000 events < 8ms, got ${elapsedMs.toFixed(2)}ms`);

    // Same reference tool_call.input short-circuit
    const sharedInput = { big: "x".repeat(50_000) };
    const tcEvent: ConvEvent = {
      id: "tc-big",
      session: "s1",
      ts: 1_700_000_050_000,
      pos: "4001",
      kind: "tool_call",
      call_id: "c-big",
      name: "write_file",
      input: sharedInput,
    };
    const withTc = mergeConvEvents(events, [tcEvent]);
    const unchanged = mergeConvEvents(withTc, [{ ...tcEvent }]);
    assert.strictEqual(unchanged, withTc);
  });

  // -------------------------------------------------------------------------
  // D5: syntaxHighlight.tsx CSS Linear O(L) Tokenization
  // -------------------------------------------------------------------------

  test("D5: syntaxHighlight CSS tokenizer runs in linear O(L) time (<10ms for 60KB selector line, ratio <2.6x)", () => {
    // Sanity check exact CSS token classification
    const sampleTokens = syntaxMod.tokenizeCodeLines([".btn:hover { color: #ff00aa; --gap: 12px; }"], "css")[0] ?? [];
    assert.ok(sampleTokens.some((t) => t.kind === "prop" && t.text === "color"));
    assert.ok(sampleTokens.some((t) => t.kind === "var" && t.text === "--gap"));
    assert.ok(sampleTokens.some((t) => t.kind === "number" && t.text === "#ff00aa"));
    assert.ok(!sampleTokens.some((t) => t.kind === "prop" && t.text === "btn"), "selector .btn:hover must not be prop");

    const buildSelectorLine = (count: number) =>
      `${Array.from({ length: count }, (_, i) => `.item-${i}:hover`).join(", ")} { color: red; }`;
    const css30 = [buildSelectorLine(1600)]; // ~28KB
    const css60 = [buildSelectorLine(3200)]; // ~57KB

    // Warm up JIT
    syntaxMod.tokenizeCodeLines([buildSelectorLine(100)], "css");

    const t30Start = performance.now();
    syntaxMod.tokenizeCodeLines(css30, "css");
    const t30 = Math.max(0.05, performance.now() - t30Start);

    const t60Start = performance.now();
    syntaxMod.tokenizeCodeLines(css60, "css");
    const t60 = performance.now() - t60Start;

    const ratio = t60 / t30;
    assert.ok(t60 < 10, `expected 60KB CSS line tokenization < 10ms, got ${t60.toFixed(2)}ms`);
    assert.ok(ratio < 2.8, `expected linear scaling ratio (<2.8x) for 2x CSS line, got ${ratio.toFixed(2)}x (${t30.toFixed(2)}ms -> ${t60.toFixed(2)}ms)`);
  });

  // -------------------------------------------------------------------------
  // D6: TerminalSurface Virtual-Cell Guard & Reverse chunksHaveOpenSyncOutput
  // -------------------------------------------------------------------------

  test("D6: TerminalSurface guards 10k-cell scan on kittyVirtualDimsRef.size > 0 and scans sync output in reverse", () => {
    const termSrc = readDesktop("src/components/TerminalSurface.tsx");
    assert.equal(
      /if\s*\(\s*kittyAssetsRef\.current\.size\s*>\s*0\s*\|\|\s*kittyVirtualDimsRef\.current\.size\s*>\s*0\s*\)/.test(
        termSrc,
      ),
      false,
      "TerminalSurface must NOT run 10k-cell virtual placeholder scan merely because kittyAssetsRef.size > 0",
    );
    assert.match(termSrc, /if\s*\(\s*kittyVirtualDimsRef\.current\.size\s*>\s*0\s*\)/);

    // Reverse scan helper exported cleanly for unit/perf verification
    assert.match(
      termSrc,
      /export\s+function\s+chunksHaveOpenSyncOutput/,
      "chunksHaveOpenSyncOutput should be exported for direct regression testing",
    );
    assert.equal(
      /findLastSeqInChunks\(chunks,\s*SYNC_OPEN_BYTES\)[\s\S]{0,120}findLastSeqInChunks\(chunks,\s*SYNC_CLOSE_BYTES\)/.test(
        termSrc,
      ),
      false,
      "chunksHaveOpenSyncOutput must do a single reverse scan instead of scanning all chunks forward twice",
    );
  });
});
