import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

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

describe("HTML click freeze elimination: 4-layer main-WebContent protection & 300-run PBT", () => {
  test("Layer 1: resolveInlineHtmlPreviewDecision guards >2 MiB HTML from main-process iframe & unmounts inactive tabs", async () => {
    const htmlPreviewMod = await import("../src/lib/htmlPreview.ts");
    const {
      INLINE_HTML_IFRAME_MAX_BYTES,
      HARD_BLOCK_INLINE_HTML_IFRAME_BYTES,
      resolveInlineHtmlPreviewDecision,
    } = htmlPreviewMod as Record<string, unknown>;

    assert.equal(INLINE_HTML_IFRAME_MAX_BYTES, 2 * 1024 * 1024);
    assert.equal(HARD_BLOCK_INLINE_HTML_IFRAME_BYTES, 8 * 1024 * 1024);
    assert.equal(typeof resolveInlineHtmlPreviewDecision, "function");

    const decide = resolveInlineHtmlPreviewDecision as (opts: {
      isHtml: boolean;
      preview: boolean;
      isTabActive?: boolean;
      byteSize?: number | null;
      forceInline?: boolean;
    }) => { mode: "hidden" | "inline-iframe" | "heavy-guard"; byteSize: number | null; allowForceInline: boolean };

    // Small HTML (64 KB) renders inline when active
    assert.deepEqual(
      decide({ isHtml: true, preview: true, isTabActive: true, byteSize: 64 * 1024 }),
      { mode: "inline-iframe", byteSize: 64 * 1024, allowForceInline: true },
    );

    // Inactive tab unmounts iframe immediately even for small HTML
    assert.equal(
      decide({ isHtml: true, preview: true, isTabActive: false, byteSize: 64 * 1024 }).mode,
      "hidden",
    );

    // Medium-large HTML (4 MiB) defaults to heavy-guard with optional forceInline
    assert.deepEqual(
      decide({ isHtml: true, preview: true, isTabActive: true, byteSize: 4 * 1024 * 1024 }),
      { mode: "heavy-guard", byteSize: 4 * 1024 * 1024, allowForceInline: true },
    );
    assert.equal(
      decide({ isHtml: true, preview: true, isTabActive: true, byteSize: 4 * 1024 * 1024, forceInline: true }).mode,
      "inline-iframe",
    );

    // 15.24 MiB self-contained report (exact Taproom/PartyOS report size: 15,980,811 bytes) hard-blocks inline iframe even if forceInline=true
    const partyOsBytes = 15_980_811;
    assert.deepEqual(
      decide({ isHtml: true, preview: true, isTabActive: true, byteSize: partyOsBytes, forceInline: true }),
      { mode: "heavy-guard", byteSize: partyOsBytes, allowForceInline: false },
    );
  });

  test("Layer 2: isBackgroundRetainableNonAgentTab evicts inactive .html/.htm preview tabs from keptNonAgentIds", async () => {
    const shellStoreMod = await import("../src/shell/shellStore.ts");
    const { isBackgroundRetainableNonAgentTab } = shellStoreMod as Record<string, unknown>;
    assert.equal(typeof isBackgroundRetainableNonAgentTab, "function");

    const check = isBackgroundRetainableNonAgentTab as (tab: unknown) => boolean;

    assert.equal(
      check({ id: "t-ts", kind: "file", agentKey: "h1/hc:1", path: "src/index.ts", title: "index.ts" }),
      true,
    );
    assert.equal(
      check({ id: "t-html", kind: "file", agentKey: "h1/hc:1", path: "docs/reports/PartyOS-验收报告.html", title: "PartyOS-验收报告.html" }),
      false,
    );
    assert.equal(
      check({ id: "t-htm", kind: "file", agentKey: "h1/hc:1", path: "preview/page.HTM", title: "page.HTM" }),
      false,
    );
    assert.equal(
      check({
        id: "t-split-html",
        kind: "file",
        agentKey: "h1/hc:1",
        path: "README.md",
        title: "README.md",
        split: {
          focusedPaneId: "p-1",
          root: {
            type: "split",
            id: "sp-1",
            axis: "row",
            weight: 1,
            children: [
              { type: "leaf", id: "p-1", weight: 1, content: { kind: "file", agentKey: "h1/hc:1", path: "README.md", title: "README.md" } },
              { type: "leaf", id: "p-2", weight: 1, content: { kind: "file", agentKey: "h1/hc:1", path: "report.html", title: "report.html" } },
            ],
          },
        },
      }),
      false,
    );
  });

  test("Layer 3: VirtualizedCodeViewer folds 1,048,576-char single-line base64 HTML in O(1) while preserving lossless copy", async () => {
    const codeModelMod = await import("../src/lib/codeViewerModel.ts");
    const {
      MAX_RENDERED_CODE_LINE_CHARS,
      truncateDisplayCodeLine,
      extractLineRangeText,
    } = codeModelMod as Record<string, unknown>;

    assert.equal(MAX_RENDERED_CODE_LINE_CHARS, 4_096);
    assert.equal(typeof truncateDisplayCodeLine, "function");

    const trunc = truncateDisplayCodeLine as (lineText: string, maxChars?: number) => {
      displayText: string;
      truncated: boolean;
      omittedChars: number;
      omittedLabel: string;
    };

    const megaBase64Line = `<img src="data:image/png;base64,${"A".repeat(1_048_576)}" alt="shot" />`;
    const folded = trunc(megaBase64Line);
    assert.equal(folded.truncated, true);
    assert.equal(folded.displayText.length, 4_096);
    assert.equal(folded.omittedChars, megaBase64Line.length - 4_096);
    assert.match(folded.omittedLabel, /已折叠/);

    // Copy helper still extracts 100% lossless 1 MB line
    const lines = ["<!doctype html>", megaBase64Line, "</html>"];
    assert.equal(
      (extractLineRangeText as (l: readonly string[], s: number, e?: number) => string)(lines, 2, 2),
      megaBase64Line,
    );

    // SSR of VirtualizedCodeViewer with 1 MB single line finishes fast and never emits >10 KB for that row
    const { VirtualizedCodeViewer } = await import("../src/components/VirtualizedCodeViewer.tsx");
    const { ToastProvider } = await import("../src/components/PocketUI.tsx");
    const t0 = performance.now();
    const html = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(VirtualizedCodeViewer, {
          fileKey: "local:report.html:raw",
          filePath: "report.html",
          lines,
          codeLang: "html",
        }),
      ),
    );
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 250, `expected O(1) folded render < 250ms, took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(html.length < 32_000, `expected folded DOM output < 32KB, got ${html.length} chars`);
    assert.ok(html.includes('data-testid="cv-long-line-pill"'), "must render folded long-line indicator pill");
  });

  test("Layer 4: evaluateFileEditability blocks <textarea> online editing when a single line exceeds 128 KB", async () => {
    const wbMod = await import("../src/views/WorkbenchView.tsx");
    const {
      MAX_EDITABLE_SINGLE_LINE_CHARS,
      findMaxSingleLineLength,
      evaluateFileEditability,
    } = wbMod as Record<string, unknown>;

    assert.equal(MAX_EDITABLE_SINGLE_LINE_CHARS, 131_072);
    assert.equal(typeof findMaxSingleLineLength, "function");

    const maxLen = findMaxSingleLineLength as (s: string) => number;
    assert.equal(maxLen("abc\ndefgh\nij"), 5);

    const normalHtml = "<!doctype html>\n<html>\n<body><h1>Hello</h1></body>\n</html>\n";
    const normalRes = (evaluateFileEditability as (input: Record<string, unknown>) => { canEdit: boolean; reason: string | null })({
      hasAgent: true,
      data: { path: "index.html", binary: false, kind: "text", truncated: false, text: normalHtml },
      text: normalHtml,
      textComplete: true,
      loadWarning: null,
      tabPath: "index.html",
      agentCwd: "/work/app",
    });
    assert.equal(normalRes.canEdit, true);

    const embeddedBase64Html = `<!doctype html>\n<img src="data:image/png;base64,${"B".repeat(200_000)}" />\n`;
    const blockedRes = (evaluateFileEditability as (input: Record<string, unknown>) => { canEdit: boolean; reason: string | null })({
      hasAgent: true,
      data: { path: "report.html", binary: false, kind: "text", truncated: false, text: embeddedBase64Html },
      text: embeddedBase64Html,
      textComplete: true,
      loadWarning: null,
      tabPath: "report.html",
      agentCwd: "/work/app",
    });
    assert.equal(blockedRes.canEdit, false);
    assert.match(blockedRes.reason ?? "", /超长单行/);
  });

  test("PBT (300 trials): HTML preview decision & single-line folding invariants hold across arbitrary file sizes and line lengths", async () => {
    const {
      INLINE_HTML_IFRAME_MAX_BYTES,
      HARD_BLOCK_INLINE_HTML_IFRAME_BYTES,
      resolveInlineHtmlPreviewDecision,
    } = (await import("../src/lib/htmlPreview.ts")) as {
      INLINE_HTML_IFRAME_MAX_BYTES: number;
      HARD_BLOCK_INLINE_HTML_IFRAME_BYTES: number;
      resolveInlineHtmlPreviewDecision: (opts: {
        isHtml: boolean;
        preview: boolean;
        isTabActive?: boolean;
        byteSize?: number | null;
        forceInline?: boolean;
      }) => { mode: "hidden" | "inline-iframe" | "heavy-guard"; byteSize: number | null; allowForceInline: boolean };
    };
    const {
      MAX_RENDERED_CODE_LINE_CHARS,
      truncateDisplayCodeLine,
    } = (await import("../src/lib/codeViewerModel.ts")) as {
      MAX_RENDERED_CODE_LINE_CHARS: number;
      truncateDisplayCodeLine: (s: string, maxChars?: number) => {
        displayText: string;
        truncated: boolean;
        omittedChars: number;
        omittedLabel: string;
      };
    };

    const scenarioGen = makeGen((rng) => {
      const isHtml = rng.bool(0.8);
      const preview = rng.bool(0.8);
      const isTabActive = rng.bool(0.75);
      const forceInline = rng.bool(0.35);
      const byteSize = rng.bool(0.15) ? null : rng.int(0, 32 * 1024 * 1024);
      const lineLen = rng.int(0, 24_000);
      return {
        value: { isHtml, preview, isTabActive, forceInline, byteSize, lineLen },
        children: () => [],
      };
    });

    assertProperty(
      scenarioGen,
      ({ isHtml, preview, isTabActive, forceInline, byteSize, lineLen }) => {
        const dec = resolveInlineHtmlPreviewDecision({
          isHtml,
          preview,
          isTabActive,
          byteSize,
          forceInline,
        });

        // Invariant 1: Inactive tabs or non-HTML/non-preview NEVER mount an inline iframe
        if (!isHtml || !preview || !isTabActive) {
          assert.equal(dec.mode, "hidden");
        } else if (byteSize !== null && byteSize > HARD_BLOCK_INLINE_HTML_IFRAME_BYTES) {
          // Invariant 2: >8 MiB HTML NEVER mounts a main-WebContent inline iframe even with forceInline
          assert.equal(dec.mode, "heavy-guard");
          assert.equal(dec.allowForceInline, false);
        } else if (byteSize !== null && byteSize > INLINE_HTML_IFRAME_MAX_BYTES && !forceInline) {
          // Invariant 3: >2 MiB HTML defaults to heavy-guard
          assert.equal(dec.mode, "heavy-guard");
          assert.equal(dec.allowForceInline, true);
        } else {
          assert.equal(dec.mode, "inline-iframe");
        }

        // Invariant 4: Single-line code display text never exceeds MAX_RENDERED_CODE_LINE_CHARS
        const sampleLine = "x".repeat(lineLen);
        const folded = truncateDisplayCodeLine(sampleLine);
        assert.ok(folded.displayText.length <= MAX_RENDERED_CODE_LINE_CHARS);
        assert.equal(folded.truncated, lineLen > MAX_RENDERED_CODE_LINE_CHARS);
        assert.equal(folded.displayText.length + folded.omittedChars, lineLen);
      },
      { name: "html-non-freeze-4-layer-pbt", runs: 300 },
    );
  });
});
