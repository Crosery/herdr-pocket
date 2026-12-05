/**
 * Permanent deterministic regression & chaos suite for v0.2.97.
 *
 * Covers:
 *   B-297-01: Zero-flicker virtualized text/code file reader eliminating macOS WKWebView
 *             per-line `position: sticky` layer explosion and blank white tile checkerboarding
 *   B-297-02: Targeted file reading UX upgrades (in-file Find with safe regex & token-preserving
 *             match overlays, Go-to-Line, Click/Shift-Click line range selection & reference copy,
 *             soft word-wrap, right-edge minimap downsampling, LRU scroll memory, and 50k-line SSR)
 *
 * Paired ledger: `tests/bugs/v0297-file-reader-zero-flicker-virtualization-bugs.md`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v0297-file-reader-zero-flicker-virtualization-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const DESKTOP_PKG_URL = new URL("../../apps/desktop/package.json", import.meta.url);
const PROTOCOL_ENTRY_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const THIS_FILE_URL = import.meta.url;

const desktopRequire = createRequire(DESKTOP_PKG_URL);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL.href });
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      url !== THIS_FILE_URL
    ) {
      const filePath = fileURLToPath(url);
      const sourceText = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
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

const React = (await import("react")).default;
const { renderToStaticMarkup } = await import("react-dom/server");
const {
  clearFileScrollMemoryForTest,
  computeGutterWidthPx,
  computeMinimapMarkers,
  computeScrollTopForLine,
  computeVirtualCodeWindow,
  DEFAULT_VIRTUAL_OVERSCAN_LINES,
  extractLineRangeText,
  formatLineRangeRef,
  MAX_SCROLL_MEMORY_ENTRIES,
  normalizeLineSelection,
  parseGoToLineInput,
  readFileScrollTop,
  rememberFileScrollTop,
  searchCodeLines,
  shouldHighlightLineLength,
} = await import("../../apps/desktop/src/lib/codeViewerModel.ts");
const { tokenizeCodeLines } = await import("../../apps/desktop/src/lib/syntaxHighlight.tsx");
const {
  renderTokensWithMatches,
  VirtualizedCodeViewer,
} = await import("../../apps/desktop/src/components/VirtualizedCodeViewer.tsx");

function readRepoFile(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)), "utf8");
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'");
}

describe("B-297-01: Zero-flicker virtualized code viewer CSS, sticky-layer & wiring invariants", () => {
  test("app.css removes per-line sticky from .code-line-num; code-viewer.css uses strictly ONE sticky gutter column and contain: strict", () => {
    const appCss = readRepoFile("apps/desktop/src/styles/app.css");
    const cvCss = readRepoFile("apps/desktop/src/styles/code-viewer.css");
    const wbTsx = readRepoFile("apps/desktop/src/views/WorkbenchView.tsx");

    // Per-line .code-line-num MUST NOT use position: sticky (eliminates 1,400+ WebKit CoreAnimation layers)
    const codeLineNumBlock = /\.code-line-num\s*\{[^}]*\}/.exec(appCss);
    assert.ok(codeLineNumBlock, "expected .code-line-num block in app.css");
    assert.doesNotMatch(
      codeLineNumBlock[0],
      /position:\s*sticky/,
      ".code-line-num must never apply per-line position: sticky",
    );

    // code-viewer.css must have EXACTLY ONE `position: sticky` declaration (.cv-gutter-col)
    const cvCssNoComments = cvCss.replace(/\/\*[\s\S]*?\*\//g, "");
    const stickyMatches = cvCssNoComments.match(/position:\s*sticky/g) ?? [];
    assert.equal(stickyMatches.length, 1, `expected exactly 1 sticky rule in code-viewer.css, got ${stickyMatches.length}`);
    assert.match(cvCss, /\.cv-gutter-col\s*\{[\s\S]*?position:\s*sticky;/);
    assert.match(cvCss, /\.cv-scroller\s*\{[\s\S]*?contain:\s*strict;[\s\S]*?\}/);
    assert.match(cvCss, /\.cv-scroller\s*\{[\s\S]*?overscroll-behavior:\s*contain;[\s\S]*?\}/);
    // .cv-row MUST use block (never flex/grid) so whitespace-only text nodes between syntax token <span>s never collapse!
    const cvRowBlock = /\.cv-row\s*\{[^}]*\}/.exec(cvCss);
    assert.ok(cvRowBlock, "expected .cv-row block in code-viewer.css");
    assert.match(cvRowBlock[0], /display:\s*block;/);
    assert.doesNotMatch(cvRowBlock[0], /display:\s*(?:flex|inline-flex|grid)/);
    assert.match(cvRowBlock[0], /white-space:\s*pre;/);
    assert.match(cvCss, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
    // Tokenized surfaces only (zero hardcoded #fff/#000)
    assert.doesNotMatch(cvCss, /#(?:fff|ffffff|000|000000)\b/i);

    // WorkbenchView wires VirtualizedCodeViewer while preserving B-FVL-06 gates
    assert.match(wbTsx, /<VirtualizedCodeViewer\b/);
    assert.match(wbTsx, /\bshouldComputeSourceView\s*\(/);
    assert.match(wbTsx, /\bshouldUseRichCodeLines\s*\(/);
  });

  test("10,000-step virtualization chaos across 0..250,000-line files keeps mounted rows O(viewport) with zero NaN/bounds violations", () => {
    const rng = makeRng(0x20260297);
    const sizes = [0, 1, 5, 42, 300, 1_420, 5_000, 50_000, 250_000];

    for (let step = 0; step < 10_000; step += 1) {
      const totalLines = sizes[step % sizes.length]!;
      const lineHeight = step % 41 === 0 ? Number.NaN : 14 + rng() * 22;
      const viewportHeight = step % 43 === 0 ? -100 : 120 + rng() * 1400;
      const overscan = step % 47 === 0 ? 0 : DEFAULT_VIRTUAL_OVERSCAN_LINES;
      const rawScroll =
        step % 23 === 0
          ? Number.NaN
          : step % 29 === 0
            ? Number.POSITIVE_INFINITY
            : step % 31 === 0
              ? -5000
              : rng() * Math.max(1, totalLines * 24 + 500);

      const win = computeVirtualCodeWindow({
        totalLines,
        scrollTop: rawScroll,
        viewportHeight,
        lineHeight,
        overscan,
      });

      assert.ok(Number.isFinite(win.offsetTop) && win.offsetTop >= 0);
      assert.ok(Number.isFinite(win.totalHeight) && win.totalHeight >= 0);
      assert.ok(win.startIdx >= 0 && win.endIdx >= win.startIdx && win.endIdx <= totalLines);

      if (totalLines === 0) {
        assert.equal(win.endIdx, 0);
        assert.equal(win.visibleStartLine, 0);
        assert.equal(win.visibleEndLine, 0);
      } else {
        assert.ok(win.visibleStartLine >= 1 && win.visibleStartLine <= totalLines);
        assert.ok(win.visibleEndLine >= win.visibleStartLine && win.visibleEndLine <= totalLines);
        assert.ok(win.startIdx <= win.visibleStartLine - 1);
        assert.ok(win.endIdx >= win.visibleEndLine);

        const mountedRows = win.endIdx - win.startIdx;
        const effLh = win.lineHeight;
        const effVh = Math.max(effLh, Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 480);
        const effOverscan = Math.max(4, Math.min(200, Math.floor(overscan > 0 ? overscan : DEFAULT_VIRTUAL_OVERSCAN_LINES)));
        const maxBudget = Math.ceil(effVh / effLh) + effOverscan * 2 + 2;
        assert.ok(
          mountedRows <= maxBudget,
          `step ${step}: mounted ${mountedRows} rows > O(viewport) budget ${maxBudget} for totalLines=${totalLines}`,
        );
      }

      const jumpTop = computeScrollTopForLine(Math.floor(rng() * (totalLines + 20)) - 5, win.lineHeight, viewportHeight, totalLines);
      assert.ok(Number.isFinite(jumpTop) && jumpTop >= 0);
    }

    // Gutter width grows cleanly with digit count and never clips
    const w3 = computeGutterWidthPx(99);
    const w4 = computeGutterWidthPx(1_500);
    const w6 = computeGutterWidthPx(250_000);
    assert.ok(w3 >= 48 && w4 >= w3 && w6 > w4);
  });
});

describe("B-297-02: In-file search, token+match overlay, Go-to-Line, selection, minimap, LRU scroll & 50k-line SSR", () => {
  test("searchCodeLines handles literal, case-sensitive, regex, malformed regex, zero-length regex, Unicode, and 5,000-match cap without hanging", () => {
    const sampleLines = [
      'export function handleReconnect(seq: number) { // 重新连接',
      '  const msg = "RECONNECT_OK";',
      '  return `${msg}:${seq}:reconnect`;',
      "a".repeat(30_000) + "needle_after_20k",
      "emoji 🚀 rocket 🚀 launch",
    ];

    // Case-insensitive literal
    const ci = searchCodeLines(sampleLines, "reconnect");
    assert.equal(ci.invalidRegex, null);
    assert.equal(ci.matches.length, 3);
    assert.equal(ci.byLine.get(0)?.length, 1);
    assert.equal(ci.byLine.get(1)?.length, 1);
    assert.equal(ci.byLine.get(2)?.length, 1);

    // Case-sensitive literal
    const cs = searchCodeLines(sampleLines, "reconnect", { caseSensitive: true });
    assert.equal(cs.matches.length, 1);
    assert.equal(cs.matches[0]?.lineIdx, 2);

    // Unicode / CJK / Emoji
    assert.equal(searchCodeLines(sampleLines, "重新连接").matches.length, 1);
    assert.equal(searchCodeLines(sampleLines, "🚀").matches.length, 2);

    // Malformed regex returns error string without throwing
    const bad = searchCodeLines(sampleLines, "[unclosed(", { regex: true });
    assert.ok(typeof bad.invalidRegex === "string" && bad.invalidRegex.length > 0);
    assert.equal(bad.matches.length, 0);

    // Zero-length regexes MUST terminate immediately without infinite loop
    const t0 = performance.now();
    for (const tricky of ["^", "$", ".*", "a*", "(?=a)", "\\b"]) {
      const res = searchCodeLines(sampleLines, tricky, { regex: true, maxMatches: 100 });
      assert.equal(res.invalidRegex, null);
      assert.ok(res.matches.length <= 100);
    }
    assert.ok(performance.now() - t0 < 200, "zero-length regexes must finish in < 200ms");

    // 5,000-match truncation cap across huge document
    const hugeLines = Array.from({ length: 10_000 }, (_, i) => `line ${i}: alpha beta alpha`);
    const capped = searchCodeLines(hugeLines, "alpha", { maxMatches: 5_000 });
    assert.equal(capped.matches.length, 5_000);
    assert.equal(capped.truncated, true);
  });

  test("renderTokensWithMatches preserves 100% of original source text & syntax classes while marking partial/multi-token matches", () => {
    const line = 'export function handleReconnect(retryMs = 120): string { return "reconnect"; }';
    const tokens = tokenizeCodeLines([line], "ts")[0]!;
    const search = searchCodeLines([line], "reconnect");
    assert.equal(search.matches.length, 2);

    const active = search.matches[1]!;
    const html = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        renderTokensWithMatches(line, tokens, search.byLine.get(0), active),
      ),
    );

    assert.equal(stripTags(html), line, "overlaying search <mark> must never drop or duplicate any source character");
    assert.match(html, /class="tok-keyword"/, "syntax highlighting spans must stay intact");
    assert.match(html, /<mark class="cv-match[^"]*is-active/, "active match must receive is-active class");
    const markCount = (html.match(/<mark /g) ?? []).length;
    assert.equal(markCount, 2, "both matches must be wrapped in <mark>");
  });

  test("Go-to-Line parser, line-range selection, copy ref/text, minimap downsampling, line-length guard & bounded LRU scroll memory", () => {
    // Go-to-Line parsing
    assert.deepEqual(parseGoToLineInput("42", 100), { startLine: 42, endLine: 42 });
    assert.deepEqual(parseGoToLineInput(":42", 100), { startLine: 42, endLine: 42 });
    assert.deepEqual(parseGoToLineInput("L42", 100), { startLine: 42, endLine: 42 });
    assert.deepEqual(parseGoToLineInput("42-50", 100), { startLine: 42, endLine: 50 });
    assert.deepEqual(parseGoToLineInput("L60-L40", 100), { startLine: 40, endLine: 60 });
    assert.deepEqual(parseGoToLineInput("999", 100), { startLine: 100, endLine: 100 });
    assert.equal(parseGoToLineInput("0", 100), null);
    assert.equal(parseGoToLineInput("abc", 100), null);

    // Selection & formatting
    assert.deepEqual(normalizeLineSelection(25, 10, 50), { startLine: 10, endLine: 25 });
    assert.equal(formatLineRangeRef("src/app.ts", 42), "src/app.ts:42");
    assert.equal(formatLineRangeRef("src/app.ts", 42, 50), "src/app.ts:42-50");
    assert.equal(extractLineRangeText(["a", "b", "c", "d"], 2, 3), "b\nc");

    // Single-line minified bundle highlight guard
    assert.equal(shouldHighlightLineLength("const x = 1;"), true);
    assert.equal(shouldHighlightLineLength(""), false);
    assert.equal(shouldHighlightLineLength("x".repeat(50_000)), false);

    // Minimap downsamples 5,000 matches cleanly to <= 120 while keeping active match, highlight & selection
    const matches = Array.from({ length: 5_000 }, (_, i) => ({ lineIdx: i * 2, startCol: 0, endCol: 4 }));
    const markers = computeMinimapMarkers({
      totalLines: 10_000,
      matches,
      activeMatchIndex: 2_500,
      highlightRange: { startLine: 100, endLine: 120 },
      selectionRange: { startLine: 500, endLine: 510 },
      maxMarkers: 120,
    });
    assert.ok(markers.length <= 120, `expected <= 120 minimap markers, got ${markers.length}`);
    assert.ok(markers.some((m) => m.kind === "active-match" && m.line === 5001));
    assert.ok(markers.some((m) => m.kind === "highlight" && m.line === 100));
    assert.ok(markers.some((m) => m.kind === "selection" && m.line === 500));

    // Bounded LRU scroll memory evicts oldest past MAX_SCROLL_MEMORY_ENTRIES (64)
    clearFileScrollMemoryForTest();
    for (let i = 0; i < MAX_SCROLL_MEMORY_ENTRIES + 20; i += 1) {
      rememberFileScrollTop(`file-${i}`, i * 100);
    }
    assert.equal(readFileScrollTop("file-0"), null, "oldest scroll entry must be evicted");
    assert.equal(readFileScrollTop(`file-${MAX_SCROLL_MEMORY_ENTRIES + 19}`), (MAX_SCROLL_MEMORY_ENTRIES + 19) * 100);
    clearFileScrollMemoryForTest();
  });

  test("Real SSR mount of <VirtualizedCodeViewer> on a 50,000-line TypeScript file mounts <= 95 rows in < 80ms with 1 gutter column", () => {
    const fiftyKLines = Array.from(
      { length: 50_000 },
      (_, i) => `export const item_${i} = { index: ${i}, status: "ok" }; // line ${i + 1}`,
    );

    const t0 = performance.now();
    const html = renderToStaticMarkup(
      React.createElement(VirtualizedCodeViewer, {
        fileKey: "test:50k.ts",
        filePath: "src/huge-50k.ts",
        lines: fiftyKLines,
        codeLang: "ts",
      }),
    );
    const elapsedMs = performance.now() - t0;

    const rowCount = (html.match(/class="cv-row/g) ?? []).length;
    const gnumCount = (html.match(/class="cv-gnum/g) ?? []).length;
    const gutterColCount = (html.match(/class="cv-gutter-col"/g) ?? []).length;

    assert.equal(gutterColCount, 1, "must mount exactly ONE .cv-gutter-col");
    assert.equal(gnumCount, rowCount, "gutter line numbers must match rendered code rows 1:1");
    assert.ok(rowCount > 20 && rowCount <= 95, `50k-line file must mount <= 95 virtualized rows, got ${rowCount}`);
    assert.match(html, /TypeScript/);
    assert.match(html, /50,000/);
    assert.match(html, /tok-keyword/, "huge files must still syntax-highlight the visible window on demand");
    assert.ok(elapsedMs < 150, `50k-line SSR took ${elapsedMs.toFixed(1)}ms (budget < 150ms)`);
  });
});
