import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeMarkdownHtml,
  parseGitHubAlertHeading,
  parseTaskListMarker,
  splitMarkdownDetailsBlocks,
  stripStrayHtmlTags,
} from "../src/lib/markdownHtml.ts";

const dynImport = new Function("s", "return import(s)") as (s: string) => Promise<Record<string, unknown>>;

async function readTextRelative(rel: string): Promise<string> {
  const fs = (await dynImport("node:fs")) as { readFileSync: (p: string, enc: string) => string };
  const url = (await dynImport("node:url")) as { fileURLToPath: (u: URL) => string };
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url)), "utf8");
}

function nowMs(): number {
  const perf = (globalThis as { performance?: { now: () => number } }).performance;
  return perf ? perf.now() : Date.now();
}

test("Mobile normalizeMarkdownHtml selects <picture> dark vs light <source> and handles colspan tables", () => {
  const pic = [
    '<p align="center">',
    "  <picture>",
    '    <source media="(prefers-color-scheme: dark)" srcset="docs/readme/preview-dark.webp" />',
    '    <source media="(prefers-color-scheme: light)" srcset="docs/readme/preview-light.webp" />',
    '    <img alt="Workspace Preview" src="docs/readme/preview-light.webp" width="100%" />',
    "  </picture>",
    "</p>",
  ].join("\n");

  const darkOut = normalizeMarkdownHtml(pic, { dark: true });
  const lightOut = normalizeMarkdownHtml(pic, { dark: false });
  assert.equal(darkOut, "![Workspace Preview](docs/readme/preview-dark.webp)");
  assert.equal(lightOut, "![Workspace Preview](docs/readme/preview-light.webp)");

  const colspanTable = [
    "<table>",
    '<thead><tr><th align="left">Item</th><th align="center" colspan="2">Matrix</th></tr></thead>',
    "<tbody><tr><td>Core</td><td>Yes</td><td>No</td></tr></tbody>",
    "</table>",
  ].join("");
  const tableMd = normalizeMarkdownHtml(colspanTable);
  assert.equal(
    tableMd,
    "| Item | Matrix |  |\n| :--- | :---: | :---: |\n| Core | Yes | No |",
  );
});

test("Mobile splitMarkdownDetailsBlocks, parseGitHubAlertHeading, and parseTaskListMarker cover README constructs", () => {
  const doc = [
    "# Intro",
    "",
    "```html",
    "<details><summary>Inside fence</summary>raw</details>",
    "```",
    "",
    "<details>",
    "<summary>Opt-in CLI (<code>browser</code>) &amp; Plugins</summary>",
    "",
    "- [x] Enabled",
    "- [ ] Disabled",
    "</details>",
    "",
    "<details open>",
    "<summary>Open Card</summary>",
    "Visible body",
    "</details>",
  ].join("\n");

  const segs = splitMarkdownDetailsBlocks(doc);
  assert.equal(segs.length, 3);
  assert.equal(segs[0]?.kind, "markdown");
  assert.ok(segs[0]?.kind === "markdown" && segs[0].text.includes("<details><summary>Inside fence</summary>"));
  assert.equal(segs[1]?.kind, "details");
  if (segs[1]?.kind === "details") {
    assert.equal(segs[1].defaultOpen, false);
    assert.equal(segs[1].summary, "Opt-in CLI (browser) & Plugins");
    assert.ok(segs[1].body.includes("- [x] Enabled"));
  }
  assert.equal(segs[2]?.kind, "details");
  if (segs[2]?.kind === "details") {
    assert.equal(segs[2].defaultOpen, true);
    assert.equal(segs[2].summary, "Open Card");
    assert.equal(segs[2].body, "Visible body");
  }

  for (const kind of ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"] as const) {
    const parsed = parseGitHubAlertHeading(`[!${kind}]\nBody text`);
    assert.ok(parsed);
    assert.equal(parsed.kind, kind.toLowerCase());
    assert.equal(parsed.rest, "Body text");
  }
  assert.equal(parseGitHubAlertHeading("Normal blockquote"), null);

  assert.deepEqual(parseTaskListMarker("[x] Completed item"), { checked: true, rest: "Completed item" });
  assert.deepEqual(parseTaskListMarker("[X] Uppercase item"), { checked: true, rest: "Uppercase item" });
  assert.deepEqual(parseTaskListMarker("[ ] Open item"), { checked: false, rest: "Open item" });
  assert.equal(parseTaskListMarker("Normal bullet"), null);
});

test("Mobile markdownHtml cleans real repository README.md without leaking raw HTML tags", async () => {
  const readme = await readTextRelative("../../../README.md");
  const normalized = normalizeMarkdownHtml(readme, { dark: true });

  assert.ok(normalized.includes("# Herdr Pocket"));
  assert.ok(normalized.includes("![Herdr Pocket logo](docs/readme/logo.png)"));
  assert.ok(
    normalized.includes(
      "![Herdr Pocket workspace across desktop split workbench and mobile client](docs/readme/preview-dark.webp)",
    ),
  );
  assert.ok(normalized.includes("![Latest Release](https://img.shields.io/github/v/release/Crosery/herdr-pocket"));
  assert.ok(normalized.includes("**Opt-in Browser CLI (`herdr-pocket browser`) & Xiaoyang Plugins**"));
  assert.ok(normalized.includes("```mermaid"));
  assert.ok(normalized.includes("·"));
  assert.ok(!/<p\s+align=/i.test(normalized));
  assert.ok(!/<picture\b/i.test(normalized));
  assert.ok(!/<source\b/i.test(normalized));
  assert.ok(!/<details\b/i.test(normalized));
  assert.ok(!/<summary\b/i.test(normalized));
});

test("Mobile markdownHtml strips adversarial XSS elements/schemes and completes 100KB stress doc quickly", async () => {
  const xss = [
    '<script>alert(1)</script>',
    '<iframe srcdoc="<script>alert(2)</script>">iframe-hidden</iframe>',
    '<svg onload="alert(3)"><text>svg-hidden</text></svg>',
    '<object data="javascript:alert(4)">obj-hidden</object>',
    '<embed src="evil.swf" />',
    '<form action="https://evil.example"><input /><button>Submit</button></form>',
    '<a href="javascript:alert(5)">SafeLinkText</a>',
    '<a href="java&#x09;script:alert(6)">ObfLink</a>',
    '<img src="data:image/svg+xml,<svg onload=alert(7)>" alt="SvgDataAlt" />',
    '<script>unclosed_tail()',
  ].join("\n");

  const out = normalizeMarkdownHtml(xss);
  assert.ok(!/alert\(/i.test(out));
  assert.ok(!/<(?:script|iframe|svg|object|embed|form|input|button)\b/i.test(out));
  assert.ok(!/iframe-hidden|svg-hidden|obj-hidden/.test(out));
  assert.ok(!/javascript:/i.test(out));
  assert.ok(out.includes("SafeLinkText"));
  assert.ok(out.includes("ObfLink"));
  assert.ok(out.includes("SvgDataAlt"));

  assert.equal(stripStrayHtmlTags('<iframe srcdoc="x">bad</iframe>Array<string>'), "Array<string>");

  const chunk =
    '<div align="center"><p><a href="https://example.com"><img src="https://example.com/b.png" alt="b" /></a></p></div>\n\n';
  const giant = chunk.repeat(Math.ceil(105_000 / chunk.length));
  const t0 = nowMs();
  const res = normalizeMarkdownHtml(giant);
  const dt = nowMs() - t0;
  assert.ok(res.includes("[![b](https://example.com/b.png)](https://example.com)"));
  assert.ok(dt < 250, `100KB mobile normalizeMarkdownHtml took ${dt.toFixed(1)}ms (expected <250ms)`);

  // Wiring check in mobile md.tsx
  const mdSrc = await readTextRelative("../src/components/md.tsx");
  assert.ok(/DetailsDisclosureCard/.test(mdSrc));
  assert.ok(/GitHubAlertCard/.test(mdSrc));
  assert.ok(/TaskItemRow/.test(mdSrc));
  assert.ok(/splitMarkdownDetailsBlocks/.test(mdSrc));
  assert.ok(/parseGitHubAlertHeading/.test(mdSrc));
  assert.ok(/parseTaskListMarker/.test(mdSrc));
});
