import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      !url.endsWith("markdown-gfm-html-parity.test.ts")
    ) {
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
const { RichMarkdown, resolveRelativeRepoPath } = await import("../src/lib/markdown.tsx");
const {
  decodeHtmlEntities,
  isSafeImageUrl,
  isSafeLinkUrl,
  parseSafeHtml,
  slugifyHeading,
} = await import("../src/lib/markdownHtmlAst.ts");

const __dir = dirname(fileURLToPath(import.meta.url));
const REPO_README_PATH = resolve(__dir, "../../../README.md");

function renderMd(
  text: string,
  extraProps: Record<string, unknown> = {},
): string {
  return renderToStaticMarkup(
    React.createElement(RichMarkdown, {
      text,
      ...extraProps,
    }),
  );
}

test("GitHub README layout: centered hero, <center>, badge rows, <picture>, and relative asset resolution", () => {
  const md = [
    '<div align="center">',
    '  <h1 align="center">Pocket Hero</h1>',
    '  <p align="center"><img src="docs/readme/logo.png" alt="Logo" width="112" height="112" /></p>',
    "</div>",
    "",
    "<center>Legacy Centered Caption</center>",
    "",
    '<p align="center">',
    '  <a href="https://example.com/rel"><img alt="Release" src="https://img.shields.io/badge/release-v1-pink" /></a>',
    '  <a href="https://example.com/ci"><img alt="CI" src="https://img.shields.io/badge/ci-passing-green" /></a>',
    '  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-AGPL-blue" /></a>',
    "</p>",
    "",
    "<picture>",
    '  <source media="(prefers-color-scheme: dark)" srcset="./preview-dark.webp" />',
    '  <source media="(prefers-color-scheme: light)" srcset="./preview-light.webp" />',
    '  <img alt="Preview" src="./preview-light.webp" width="100%" />',
    "</picture>",
  ].join("\n");

  const html = renderMd(md, {
    variant: "document",
    basePath: "docs/README.md",
    resolveAssetUrl: (rel: string) => `pocket-local://localhost/file?path=${encodeURIComponent(rel)}`,
    onOpenFile: () => {},
  });

  // Centered hero & <center> mapped cleanly to aligned div
  assert.match(html, /<div class="md-block md-align-center" style="text-align:center">/);
  assert.match(html, /<h1 id="pocket-hero" class="md-h md-h1" style="text-align:center">Pocket Hero<\/h1>/);
  assert.match(html, /Legacy Centered Caption/);
  assert.doesNotMatch(html, /<center>/i);

  // Relative image path resolved cleanly with width/height attributes preserved
  assert.match(html, /src="pocket-local:\/\/localhost\/file\?path=docs%2Fdocs%2Freadme%2Flogo\.png"/);
  assert.match(html, /width:112px/);
  assert.match(html, /height:112px/);

  // Badge row uses .md-badge-row flex/inline container with side-by-side centered inline badges
  assert.match(html, /class="md-p md-badge-row md-align-center"/);
  assert.match(html, /https:\/\/img\.shields\.io\/badge\/release-v1-pink/);
  assert.match(html, /https:\/\/img\.shields\.io\/badge\/ci-passing-green/);
  assert.match(html, /class="md-img md-img-inline"/);

  // <picture> with resolved dark/light <source> elements and fallback <img>
  assert.match(html, /<picture class="md-picture">/);
  assert.match(html, /media="\(prefers-color-scheme: dark\)"/);
  assert.match(html, /srcSet="pocket-local:\/\/localhost\/file\?path=docs%2Fpreview-dark\.webp"|srcset="pocket-local:\/\/localhost\/file\?path=docs%2Fpreview-dark\.webp"/);
  assert.match(html, /width:100%/);
});

test("resolveRelativeRepoPath resolves sibling/parent paths safely without escaping repository root", () => {
  assert.equal(resolveRelativeRepoPath("docs/readme/logo.png", "README.md"), "docs/readme/logo.png");
  assert.equal(resolveRelativeRepoPath("./preview.webp", "docs/guide/intro.md"), "docs/guide/preview.webp");
  assert.equal(resolveRelativeRepoPath("../readme/logo.png", "docs/deploy/README.md"), "docs/readme/logo.png");
  assert.equal(resolveRelativeRepoPath("../../../../etc/passwd", "docs/a.md"), "etc/passwd");
  assert.equal(resolveRelativeRepoPath("https://example.com/a.png", "docs/a.md"), "https://example.com/a.png");
  assert.equal(resolveRelativeRepoPath("#downloads", "README.md"), "#downloads");
});

test("Interactive <details>/<summary> with mixed Markdown & code blocks renders cleanly", () => {
  const md = [
    "<details>",
    "<summary>Advanced CLI (<code>herdr-pocket browser</code>) &amp; Plugins</summary>",
    "Run the commands below:",
    "- **Step 1**: open page",
    "- **Step 2**: snapshot",
    "",
    "```sh",
    "herdr-pocket browser status --json",
    "```",
    "</details>",
    "",
    "<details open>",
    "<summary>Expanded By Default</summary>",
    "",
    "Visible content with *italic* and ~~strike~~.",
    "</details>",
  ].join("\n");

  const html = renderMd(md, { variant: "document" });

  assert.match(html, /<details class="md-details"><summary class="md-summary">Advanced CLI \(<code class="md-code">herdr-pocket browser<\/code>\) &amp; Plugins<\/summary>/);
  assert.match(html, /<strong>Step 1<\/strong>/);
  assert.match(html, /class="md-pre-wrap"/);
  assert.match(html.replace(/<[^>]+>/g, ""), /herdr-pocket browser status --json/);
  assert.match(html, /<details class="md-details" open=""><summary class="md-summary">Expanded By Default<\/summary>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /<del>strike<\/del>/);
});

test("HTML <table> with align/colspan/rowspan & mixed Markdown/HTML cells renders cleanly", () => {
  const md = [
    "<table>",
    "  <thead>",
    '    <tr><th align="left">Feature</th><th align="center" colspan="2">Support Matrix</th></tr>',
    "  </thead>",
    "  <tbody>",
    '    <tr><td rowspan="2"><strong>Markdown</strong></td><td align="center">`GFM` + **bold**</td><td align="right">line1<br />line2</td></tr>',
    '    <tr><td align="center">[Docs](https://example.com/docs)</td><td align="right"><kbd>Cmd</kbd>+<kbd>K</kbd></td></tr>',
    "  </tbody>",
    "</table>",
  ].join("\n");

  const html = renderMd(md, { variant: "document" });

  assert.match(html, /<div class="md-table-wrap"><table class="md-table">/);
  assert.match(html, /<th colSpan="2" style="text-align:center">Support Matrix<\/th>|<th colspan="2" style="text-align:center">Support Matrix<\/th>/);
  assert.match(html, /<td rowSpan="2"><strong>Markdown<\/strong><\/td>|<td rowspan="2"><strong>Markdown<\/strong><\/td>/);
  assert.match(html, /<code class="md-code">GFM<\/code> \+ <strong>bold<\/strong>/);
  assert.match(html, /line1<br\/>line2/);
  assert.match(html, /<a href="https:\/\/example\.com\/docs"[^>]*>Docs<\/a>/);
  assert.match(html, /<kbd class="md-kbd">Cmd<\/kbd>\+<kbd class="md-kbd">K<\/kbd>/);
});

test("GFM task lists, footnotes, all 5 GitHub Alerts, CJK emphasis, and inline/definition HTML semantics", () => {
  const md = [
    "- [x] Ship GFM parser",
    "- [ ] Verify dark theme",
    "",
    "Reference note[^1] with 说**「中文引号」**吧, H<sub>2</sub>O, 2<sup>10</sup>, <mark>hi</mark>, <ins>added</ins>, <kbd>Esc</kbd>.",
    "",
    "<dl><dt>Relay</dt><dd>Outbound WebSocket bridge</dd></dl>",
    "",
    "> [!NOTE]",
    "> Standard note with **bold** and `code`.",
    "",
    "> [!TIP]",
    "> Helpful tip.",
    "",
    "> [!IMPORTANT]",
    "> Key requirement.",
    "",
    "> [!WARNING]",
    "> Watch out.",
    "",
    "> [!CAUTION]",
    "> Destructive action.",
    "",
    "[^1]: Footnote body with *emphasis*.",
  ].join("\n");

  const html = renderMd(md, { variant: "document" });

  // Task lists use styled non-native checkboxes (no raw `<input type="checkbox">`)
  assert.doesNotMatch(html, /<input\b/i);
  assert.match(html, /class="md-ul md-task-list"/);
  assert.match(html, /class="md-task-box checked"[^>]*aria-checked="true"|aria-checked="true"[^>]*class="md-task-box checked"/);
  assert.match(html, /class="md-task-box"[^>]*aria-checked="false"|aria-checked="false"[^>]*class="md-task-box"/);

  // CJK emphasis + inline semantic tags + definition list
  assert.match(html, /<strong>「中文引号」<\/strong>/);
  assert.match(html, /<sub class="md-sub">2<\/sub>/);
  assert.match(html, /<sup class="md-sup">10<\/sup>/);
  assert.match(html, /<mark class="md-mark">hi<\/mark>/);
  assert.match(html, /<ins>added<\/ins>/);
  assert.match(html, /<kbd class="md-kbd">Esc<\/kbd>/);
  assert.match(html, /<dl class="md-dl"><dt class="md-dt">Relay<\/dt><dd class="md-dd">Outbound WebSocket bridge<\/dd><\/dl>/);

  // All 5 GitHub Alerts
  for (const kind of ["note", "tip", "important", "warning", "caution"]) {
    assert.match(html, new RegExp(`class="md-alert md-alert-${kind}"`));
  }
  assert.doesNotMatch(html, /\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/);

  // Footnotes section & link
  assert.match(html, /class="md-sup md-fn-ref"/);
  assert.match(html, /href="#md-fn-1"/);
  assert.match(html, /class="md-footnotes"/);
  assert.match(html, /id="md-fn-1"[^>]*>Footnote body with <em>emphasis<\/em>\./);
});

test("Real repository README.md renders end-to-end with GitHub-grade structure and zero raw HTML tag soup", () => {
  const readme = readFileSync(REPO_README_PATH, "utf8");
  const html = renderMd(readme, {
    variant: "document",
    basePath: "README.md",
    resolveAssetUrl: (rel: string) => `pocket-local://localhost/file?path=${encodeURIComponent(rel)}`,
    onOpenFile: () => {},
  });

  // Hero logo, title, badges, picture, table, details, headings, entities
  assert.match(html, /src="pocket-local:\/\/localhost\/file\?path=docs%2Freadme%2Flogo\.png"/);
  assert.match(html, /<h1 id="herdr-pocket" class="md-h md-h1" style="text-align:center">Herdr Pocket<\/h1>/);
  assert.match(html, /class="md-p md-badge-row md-align-center"/);
  assert.match(html, /<picture class="md-picture">/);
  assert.match(html, /id="quickstart"/);
  assert.match(html, /id="downloads"/);
  assert.match(html, /<table class="md-table">/);
  assert.match(html, /<details class="md-details"><summary class="md-summary">Opt-in Browser CLI/);
  assert.match(html.replace(/<[^>]+>/g, ""), /herdr-pocket browser status --json/);
  assert.match(html, /·/); // decoded `&middot;`

  // Zero leaked raw HTML tags in visible text
  assert.doesNotMatch(html, /&lt;p align=/i);
  assert.doesNotMatch(html, /&lt;h1 align=/i);
  assert.doesNotMatch(html, /&lt;picture/i);
  assert.doesNotMatch(html, /&lt;source/i);
  assert.doesNotMatch(html, /&lt;details/i);
  assert.doesNotMatch(html, /&lt;summary/i);
});

test("Adversarial XSS corpus produces 0 executable HTML/JS/CSS vectors and blocks spoofed internal markers", () => {
  const xssPayloads = [
    '<script>alert("xss1")</script>',
    '<SCRIPT SRC="https://evil.example/x.js"></SCRIPT>',
    '<script>unclosed_payload()',
    '<img src="x" onerror="alert(2)" onload="alert(3)" />',
    '<img src="javascript:alert(4)" alt="safe-img-alt" />',
    '<img src="data:text/html,<script>alert(5)</script>" alt="bad-data" />',
    '<img src="data:image/svg+xml,<svg onload=alert(6)>" alt="bad-svg-data" />',
    '<svg onload="alert(7)"><script>alert(8)</script><text>svg-payload</text></svg>',
    '<a href="javascript:alert(9)" onclick="alert(10)">ClickSafe</a>',
    '<a href="java&#x09;script:alert(11)">TabObf</a>',
    '<a href="&#106;avascript:alert(12)">EntObf</a>',
    '<a href="vbscript:msgbox(13)">VbSafe</a>',
    '<iframe srcdoc="<script>alert(14)</script>">iframe-body</iframe>',
    '<object data="javascript:alert(15)">obj-body</object>',
    '<embed src="https://evil.example/a.swf" />',
    '<form action="https://evil.example/steal"><input type="text" /><button>Send</button></form>',
    '<style>body { background: url(javascript:alert(16)); }</style>',
    '<div style="position:fixed;inset:0;z-index:999999" onmouseover="alert(17)">CleanDiv</div>',
    '<div data-hp-nonce="hpmd0" data-hp-fence="0">SpoofedFence</div>',
  ].join("\n\n");

  const html = renderMd(xssPayloads, { variant: "document" });

  // Zero dangerous elements or attributes
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /<iframe\b/i);
  assert.doesNotMatch(html, /<svg\b/i);
  assert.doesNotMatch(html, /<object\b/i);
  assert.doesNotMatch(html, /<embed\b/i);
  assert.doesNotMatch(html, /<form\b/i);
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /<input\b/i);
  assert.doesNotMatch(html, /<button\b/i);
  assert.doesNotMatch(html, /\bon(?:error|load|click|mouseover|focus)\s*=/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /vbscript:/i);
  assert.doesNotMatch(html, /position:fixed/i);
  assert.doesNotMatch(html, /alert\(/i);
  assert.doesNotMatch(html, /svg-payload/);
  assert.doesNotMatch(html, /iframe-body/);

  // Safe inner text of allowed elements preserved cleanly
  assert.match(html, /ClickSafe/);
  assert.match(html, /CleanDiv/);
  assert.match(html, /SpoofedFence/);

  // Direct URL validator unit checks
  assert.equal(isSafeLinkUrl("https://example.com"), true);
  assert.equal(isSafeLinkUrl("#downloads"), true);
  assert.equal(isSafeLinkUrl("docs/deploy/README.md"), true);
  assert.equal(isSafeLinkUrl("javascript:alert(1)"), false);
  assert.equal(isSafeLinkUrl("  JaVa\tScRiPt:alert(1)"), false);
  assert.equal(isSafeLinkUrl("data:text/html,<h1>x</h1>"), false);
  assert.equal(isSafeImageUrl("https://example.com/a.png"), true);
  assert.equal(isSafeImageUrl("data:image/png;base64,iVBORw0KGgo="), true);
  assert.equal(isSafeImageUrl("data:image/svg+xml,<svg/>"), false);
  assert.equal(isSafeImageUrl("javascript:evil()"), false);
  assert.equal(decodeHtmlEntities("&middot;&amp;&#x41;&#xD800;"), "·&A&#xD800;");
  assert.equal(slugifyHeading("Architecture & Security"), "architecture-security");
});

test("Malformed deeply nested HTML and 100KB Markdown+HTML stress doc complete in bounded time without hanging", () => {
  // 1. Deeply nested + malformed unclosed attributes
  const malformed =
    '<div data-x="unclosed '.repeat(1500) +
    "<div>".repeat(400) +
    "<strong>DeepSurvivingText</strong>" +
    "</div>".repeat(400);
  const t0 = performance.now();
  const ast = parseSafeHtml(malformed);
  const dtAst = performance.now() - t0;
  assert.ok(ast.length > 0);
  assert.ok(dtAst < 120, `malformed parseSafeHtml took ${dtAst.toFixed(1)}ms (expected <120ms)`);

  // 2. 100KB+ mixed GitHub README stress document
  const block = [
    '<div align="center"><h3>Section</h3><p><a href="https://example.com"><img src="https://example.com/b.png" alt="b" /></a></p></div>',
    "",
    "| Col A | Col B | Col C |",
    "| :--- | :---: | ---: |",
    "| **val** | `code` | [link](https://example.com) |",
    "",
    "<details><summary>Toggle</summary>\n\n- [x] Task item\n- [ ] Open item\n\n</details>",
    "",
    "> [!TIP]",
    "> Fast rendering check.",
    "",
  ].join("\n");
  const repeatCount = Math.ceil(105_000 / block.length);
  const giantDoc = block.repeat(repeatCount);
  assert.ok(giantDoc.length >= 100_000);

  const t1 = performance.now();
  const html = renderMd(giantDoc, { variant: "document" });
  const dtRender = performance.now() - t1;
  assert.ok(html.length > 10_000);
  assert.ok(dtRender < 800, `100KB RichMarkdown SSR took ${dtRender.toFixed(1)}ms (expected <800ms)`);
});
