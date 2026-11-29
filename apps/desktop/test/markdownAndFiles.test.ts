import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if ((url.endsWith(".tsx") || url.endsWith(".ts")) && !url.includes("/node_modules/") && !url.endsWith("markdownAndFiles.test.ts")) {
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

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { toolInputFilePath, toolInputSummary } = await import("../src/lib/chatFold.ts");
const { normalizeMarkdownText, RichMarkdown } = await import("../src/lib/markdown.tsx");
const { parseFileTarget } = await import("../src/lib/openFileTarget.ts");

test("normalizeMarkdownText rejoins hard-wrapped file:// links and strips leaked swarm board footer", () => {
  const input = [
    "• **[overview.html](file:///Users/demo/.gemini/antigravity-",
    "cli/brain/a1f764a6-81ca-4c79-a92f-dd19b1e430ca/overview.html)** — 架构总览",
    "• **[data-map.html](file:///Users/demo/.gemini/antigravity-",
    "cli/brain/a1f764a6-81ca-4c79-a92f-dd19b1e430ca/data-map.html)** — 数据流图",
    "",
    "Run /swarm board (or press Cmd/Ctrl+Shift+B) to inspect live worker status.",
  ].join("\n");

  const normalized = normalizeMarkdownText(input);
  assert.ok(
    normalized.includes(
      "**[overview.html](file:///Users/demo/.gemini/antigravity-cli/brain/a1f764a6-81ca-4c79-a92f-dd19b1e430ca/overview.html)**",
    ),
    `expected rejoined file URL, got:\n${normalized}`,
  );
  assert.ok(!normalized.includes("Run /swarm board"), "should strip leaked swarm board hint");
});

test("RichMarkdown renders bold file links, Unicode bullets, and bare absolute paths as clickable file links", () => {
  const sample = [
    "• **[overview.html](file:///Users/demo/.gemini/antigravity-",
    "cli/brain/a1f764a6/overview.html)** — 系统全貌",
    "◦ 详情见 /Users/demo/project/docs/design.md",
  ].join("\n");

  const html = renderToStaticMarkup(
    React.createElement(RichMarkdown, {
      text: sample,
      onOpenFile: () => true,
    }),
  );

  // Must parse Unicode bullets into actual `.md-li` list items (not raw "• " paragraph soup)
  assert.match(html, /class="md-li"/);
  assert.doesNotMatch(html, /•|◦/);
  // Bold markdown link must render as clickable link inside <strong> (not literal "[overview.html](file://...)")
  assert.doesNotMatch(html, /\[overview\.html\]/);
  assert.match(html, /<strong><a[^>]+class="md-file-link"[^>]*>overview\.html<\/a><\/strong>/);
  assert.match(html, /class="md-code md-file-chip"[^>]*>.*design\.md/);
});

test("toolInputFilePath preserves full file paths and strips accidental trailing quotes even on truncated JSON", () => {
  const fullPath =
    "/Users/demo/.gemini/antigravity-cli/brain/a1f764a6-81ca-4c79-a92f-dd19b1e430ca/ibuki-data-storage-map.html";

  assert.equal(toolInputFilePath({ Path: fullPath }), fullPath);
  assert.equal(toolInputFilePath({ path: `${fullPath}"` }), fullPath);
  const partialJson = `{"Path":"${fullPath}","Content":"<!doctype html>...`;
  assert.equal(toolInputFilePath(partialJson), fullPath);

  const summary = toolInputSummary({ Path: `${fullPath}"` }, "write_file");
  assert.ok(!summary.endsWith('"'), `summary should not keep trailing quote: ${summary}`);
});

test("parseFileTarget cleans quotes, zero-width chars, and embedded line breaks in file URLs", () => {
  const parsed = parseFileTarget(
    'file:///Users/demo/.gemini/antigravity-\ncli/brain/a1f764a6/report.html"',
    "/Users/demo/work",
  );
  assert.ok(parsed, "should parse wrapped file URL");
  assert.equal(parsed.absPath, "/Users/demo/.gemini/antigravity-cli/brain/a1f764a6/report.html");
  assert.equal(parsed.title, "report.html");
});

test("RichMarkdown renders GFM tables with escaped pipes, inline-code pipes, single-dash separator, and mid-table truncation recovery", () => {
  // 1. Escaped pipe, backtick pipe, single-dash separator
  const trickyTable = [
    "| 列名 | 表达式 | 说明 |",
    "| - | :-: | -: |",
    "| 转义 | a \\| b | `x | y` |",
  ].join("\n");
  const htmlTricky = renderToStaticMarkup(React.createElement(RichMarkdown, { text: trickyTable }));
  assert.match(htmlTricky, /<table class="md-table">/);
  assert.match(htmlTricky, /a \| b/);
  assert.match(htmlTricky, /<code class="md-code">x \| y<\/code>/);

  // 2. Exact image-13 truncation scenario: different table shapes before & after `<truncated 2894 bytes>`
  const truncatedMsg = [
    "| 阶段 / Step | wall_s | loss | 关键指标",
    "<truncated 2894 bytes>",
    "  | C=1 (10ms) | **RUNNING**: S0 完成 | `[unverified]` 待出 |",
    "| 2 | V10_Sol_C2_W80 | C=2 (20ms) | RUNNING | 待出 |",
    "| 3 | V10_Sol_C1_W80 | C=1 (10ms) | QUEUED | 待出 |",
  ].join("\n");
  const htmlTrunc = renderToStaticMarkup(React.createElement(RichMarkdown, { text: truncatedMsg }));
  assert.match(htmlTrunc, /class="md-trunc"/);
  assert.match(htmlTrunc, /已省略 2,894 字节/);
  assert.match(htmlTrunc, /<table class="md-table">/);
  assert.match(htmlTrunc, /<td[^>]*>V10_Sol_C2_W80<\/td>/);
  assert.doesNotMatch(htmlTrunc, /&lt;truncated 2894 bytes&gt;/);

  // 3. Same-column-count mid-table truncation stitches into a single table with md-trunc-row
  const sameShape = [
    "| 编号 | 状态 |",
    "<truncated 512 bytes>",
    "| 2 | 完成 |",
    "| 3 | 排队 |",
  ].join("\n");
  const htmlSame = renderToStaticMarkup(React.createElement(RichMarkdown, { text: sameShape }));
  assert.match(htmlSame, /class="md-trunc-row"/);
  assert.match(htmlSame, /colSpan="2"|colspan="2"/);
  assert.match(htmlSame, /<th[^>]*>编号<\/th>/);
  assert.match(htmlSame, /<td[^>]*>完成<\/td>/);

  // 4. Wrapped link label starting with `.py` joins cleanly without space (`train_v10.py`, not `train_v10 .py`)
  const wrappedPy = "[train_v10\n.py](file:///tmp/train_v10.py)";
  assert.equal(normalizeMarkdownText(wrappedPy), "[train_v10.py](file:///tmp/train_v10.py)");

  // 5. `<truncated>` line never gets glued into an open link URL
  const cutLink = "[report](file:///tmp/a\n<truncated 100 bytes>\nrest)";
  assert.ok(normalizeMarkdownText(cutLink).includes("\n<truncated 100 bytes>\n"));
});
