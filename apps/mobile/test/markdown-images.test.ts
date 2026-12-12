import assert from "node:assert/strict";
import test from "node:test";
import { isSafeMarkdownLink, parseClickableFileTarget, preprocessMarkdownFileLinks } from "../src/lib/fileLinks.ts";
import { normalizeMarkdownHtml } from "../src/lib/markdownHtml.ts";
import { fixCjkEmphasis } from "../src/lib/markdown.ts";

// Exercise the same markdown-it version as the native renderer, including with pnpm's isolated layout.
const moduleName = "node:module";
const { createRequire } = await import(moduleName);
const localRequire = createRequire(import.meta.url);
const MarkdownIt = createRequire(localRequire.resolve("react-native-markdown-display"))("markdown-it");
interface Token {
  type: string;
  content: string;
  children?: Token[];
  attrGet(name: string): string | null;
}
function parse(source: string, configure?: (md: ReturnType<typeof MarkdownIt>) => void): Token[] {
  const md = MarkdownIt({ typographer: true });
  md.validateLink = isSafeMarkdownLink;
  configure?.(md);
  const prepared = preprocessMarkdownFileLinks(fixCjkEmphasis(normalizeMarkdownHtml(source)));
  return md.parse(prepared, {}).flatMap((t: Token) => t.type === "inline" ? t.children : [t]);
}

test("HTML img and picture produce actual image tokens for spaces, brackets, parentheses and CJK", () => {
  const doc = '<img alt="进度 ] 1" src="./图 片/截图(1).png">\n\n<picture><img src="file:///tmp/图 2.png" alt="二"></picture>';
  const images = parse(doc).filter((t) => t.type === "image");
  assert.equal(images.length, 2);
  assert.deepEqual(images.map((t) => parseClickableFileTarget(t.attrGet("src")!)?.path), ["./图 片/截图(1).png", "/tmp/图 2.png"]);
  assert.equal(images[0]?.children?.map((t) => t.content).join(""), "进度 ] 1");
  assert.equal(normalizeMarkdownHtml('<img src="javascript:alert(1)" alt="skip">'), "skip");
});

test("Markdown image destinations survive one file decode, with code and normal links left alone", async () => {
  const { installMarkdownImageRule, markdownImageKind } = await import("../src/lib/markdownImages.ts");
  const paths = [
    ["/tmp/图 片(1).png", "/tmp/图 片(1).png"],
    ["./docs/图 2.png \"preview\"", "./docs/图 2.png"],
    ["<../文 件/截图.png>", "../文 件/截图.png"],
    ["file:///tmp/图 片%23%2520.jpg", "/tmp/图 片#%20.jpg"],
    ["file://localhost/tmp/pic.webp", "/tmp/pic.webp"],
    ["C:\\My Files\\图.png", "C:/My Files/图.png"],
    ["~/图 表.png", "~/图 表.png"],
    ["中文 图.gif", "中文 图.gif"],
    ["./中文 图.png (preview)", "./中文 图.png"],
    ['./中文 图.png "caption )"', "./中文 图.png"],
  ] as const;
  for (const [raw, expected] of paths) {
    const images = parse(`前 ![预览](${raw}) 后`, installMarkdownImageRule).filter((t) => t.type === "image");
    assert.equal(images.length, 1, raw);
    const src = images[0]!.attrGet("src")!;
    assert.equal(markdownImageKind(src), "local");
    assert.equal(parseClickableFileTarget(src)?.path, expected);
    if (raw.includes("preview")) assert.equal(images[0]!.attrGet("title"), "preview");
  }
  const linked = parse('[![a](assets/a b.png)](https://example.com) ![n](https://example.com/x%2Fy?a=1&amp;b=2)', installMarkdownImageRule);
  assert.deepEqual(linked.filter((t) => t.type === "image").map((t) => t.attrGet("src")), ["assets/a%20b.png", "https://example.com/x%2Fy?a=1&b=2"]);
  assert.equal(linked.find((t) => t.type === "link_open")?.attrGet("href"), "https://example.com");
  const literal = '![demo](file:///tmp/示 例.png) <img src="./图 1.png">';
  const code = parse(`\`${literal}\`\n\n~~~md\n${literal}\n~~~\n\n\\![escaped](a b.png)`, installMarkdownImageRule);
  assert.equal(code.some((t) => t.type === "image"), false);
  assert.equal(code.find((t) => t.type === "code_inline")?.content, literal);
  assert.equal(code.find((t) => t.type === "fence")?.content, `${literal}\n`);
});

test("Only image tokens can opt into raster base64, never active schemes, SVG data or ambiguous URLs", async () => {
  const { installMarkdownImageRule, markdownImageKind } = await import("../src/lib/markdownImages.ts");
  const png = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(isSafeMarkdownLink(png), false);
  const all = parse(`[click](${png}) ![inline](${png}) <img alt="html" src="${png}">`, installMarkdownImageRule);
  assert.equal(all.some((t) => t.type === "link_open"), false);
  assert.deepEqual(all.filter((t) => t.type === "image").map((t) => t.attrGet("src")), [png, png]);
  assert.equal(markdownImageKind(png), "raster");
  assert.equal(markdownImageKind("https://example.com/image?a=1%2B2"), "network");
  for (const raw of ["javascript:bad", "vbscript:bad", "data:image/svg+xml;base64,PHN2Zz4=", "data:text/html;base64,QQ==", "data:image/png;bad,AAA", "//example.com/p.png", "mailto:a@example.com", "javascript%3Abad.png", "java%09script:bad.png", "file:javascript:bad", "file:///tmp/null%00.png", "file:///tmp/null%0A.png", "", "#id"]) {
    assert.equal(markdownImageKind(raw), null, raw);
    const tokens = parse(`![bad](${raw}) <img src="${raw}" alt="bad">`, installMarkdownImageRule);
    assert.equal(tokens.some((t) => t.type === "image" && markdownImageKind(t.attrGet("src")!)), false, raw);
  }
});

test("Indented and quoted code examples preserve their literal image markup", async () => {
  const { installMarkdownImageRule } = await import("../src/lib/markdownImages.ts");
  const literal = '<img src="file:///tmp/示 例.png">';
  const indented = parse(`    ${literal}\n    file:///tmp/a.png\n`, installMarkdownImageRule);
  assert.equal(indented.find((t) => t.type === "code_block")?.content, `${literal}\nfile:///tmp/a.png\n`);
  const quoted = parse(`> ~~~html\n> ${literal}\n> ~~~`, installMarkdownImageRule);
  assert.equal(quoted.find((t) => t.type === "fence")?.content, `${literal}\n`);
});

test("Both cached native renderers dispatch image tokens to context and never add a default URL scheme", async () => {
  const fsModule = "node:fs";
  const { readFileSync } = await import(fsModule);
  const source = readFileSync(new URL("../src/components/md.tsx", import.meta.url), "utf8") as string;
  assert.ok(/installMarkdownImageRule\(PARSER\)/.test(source));
  assert.ok(/image:\s*\([^)]*\)\s*=>\s*\(\s*<MdImage\b/.test(source));
  assert.ok(/useContext\(MdImageContext\)/.test(source));
  assert.ok(/renderImage\(\{ src, alt \}\)/.test(source));
  assert.ok(!/new Renderer\([^;]*["']https?:\/\/["']/.test(source));
});
