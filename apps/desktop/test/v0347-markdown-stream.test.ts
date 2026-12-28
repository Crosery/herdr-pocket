import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(css|svg|webp|png|jpg)$/.test(url)) return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      fileName: url,
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { RichMarkdown, createStreamingMarkdownRenderer, clearMarkdownParseCacheForTest, getMarkdownParseCacheStatsForTest } =
  await import("../src/lib/markdown.tsx");
const { createMarkdownBlocks } = await import("../src/lib/markdownStreamingBlocks.ts");
const { literalWebAddress, singleCodeAddress } = await import("../src/lib/MarkdownCode.tsx");

const chapters = [
  "# 检验",
  "段落内的**加粗**和中文标点。",
  "| 文件 | 结果 |\n| --- | --- |\n| 变更 | **通过** |",
  "> 引用\n>\n> - 一条",
  "- 记录\n  - 图表\n\n    子项续段\n\n- 继续",
  "~~~js\nconst marks = '```';\n\n// 保留空行\n~~~",
  "已完成。",
].join("\n\n") + "\n\n";

test("sealed Markdown is compiled once; increasing history cannot increase parse input per token", () => {
  const tokens = Array.from("继续下一个段落。\n\n检查。");
  const counts = [1, 64, 256].map(repeat => {
    const prefix = chapters.repeat(repeat);
    const inputs: string[] = [];
    const append = createMarkdownBlocks((text, _ids, _nodes, open) => {
      inputs.push(text);
      return {text, open};
    });
    const first = append(prefix);
    assert.equal(first.frozen?.body.text, prefix);
    assert.equal(first.frozen?.body.open, false);
    assert.equal(first.tail, null);
    inputs.length = 0;
    let text = prefix;
    for (const token of tokens) {
      text += token;
      let {frozen} = append(text);
      assert.ok(frozen);
      while (frozen.previous) frozen = frozen.previous;
      assert.equal(frozen, first.frozen);
    }
    assert.ok(inputs.every(fragment => fragment.length <= tokens.length));
    return inputs.map(fragment => fragment.length);
  });
  assert.deepEqual(counts[1], counts[0]);
  assert.deepEqual(counts[2], counts[0]);

  clearMarkdownParseCacheForTest();
  const baseline = getMarkdownParseCacheStatsForTest();
  const render = createStreamingMarkdownRenderer({}, true);
  let large = chapters.repeat(64);
  assert.ok(Buffer.byteLength(large) >= 10 * 1024);
  for (const token of tokens) render(large += token);
  assert.deepEqual(getMarkdownParseCacheStatsForTest(), baseline, "intermediate snapshots never evict static Markdown");
});

test("the streamed AST matches whole-document output at each boundary, including late definitions and replacements", () => {
  const render = createStreamingMarkdownRenderer({});
  function verify(text: string) {
    assert.equal(renderToStaticMarkup(createElement("div", {className: "md-root"}, render(text))),
      renderToStaticMarkup(createElement(RichMarkdown, {text})), text);
  }
  for (const sample of [
    chapters + "# 检验\n\n# 检验",
    "前言。\n\n术语[^1] 和 [延后][主页]。\n\n[^1]: 注释与 **强调**\n  还有一行\n\n[主页]: https://pocket.example.com/\n\n结束。",
    "- 列表\n\n    ~~~ts\n    code\n\n    ~~~\n\n- 结束\n\n后续。",
    "第一行\n\n    code();\n\n    more();\n\n下一段",
    "~~~js\nlet a = 1;\n    ~~~\n\nlet b = 2;\n~~~\n\n结论。",
    "# 起点\r\n\r\n<details>\n<summary>说明</summary>\n\n**内容**\n\n</details>",
    "中文。**“注意”**情况\n\n- [x] 完成\n- [ ] 待办\n\n段尾",
  ]) {
    for (let i = 1; i <= sample.length; i++) verify(sample.slice(0,i));
    verify(sample.slice(0, sample.length >> 1));
    verify("替换" + sample.slice(2));
    verify("");
  }
});

test("cached headings and AST budgets are per message; transient fragments cannot spend committed counters", () => {
  const compile = () => createMarkdownBlocks((text, ids, budget) => {
    const count = budget.count++;
    const duplicate = ids.has(text.trim());
    ids.add(text.trim());
    return [count, duplicate];
  });
  const a = compile(), b = compile();
  assert.deepEqual(a("标题").tail, [0, false]);
  assert.deepEqual(a("标题\n").tail, [0, false]);
  assert.deepEqual(a("标题\n\n标题").tail, [1, true]);
  assert.deepEqual(b("标题").tail, [0, false]);
  assert.deepEqual(a("修订\n\n标题").tail, [1, false]);
  assert.deepEqual(a("标题").tail, [0, false]);
});

test("only explicit web code links are actionable; no nested anchors, interpolation, credentials or ambiguous destinations", () => {
  const address = "https://pocket.example.com/说明?part=2&v=1#清单";
  for (const code of [address, "GET " + address, "预览：" + address, 'const page = "' + address + '";',
    '  "page": "' + address + '",', address + "\n" + address]) {
    assert.equal(singleCodeAddress(code), address);
  }
  for (const value of ["javascript:alert(1)", "file:///workspace/demo/readme.md",
    "https://example.com/a b", "https://.../part", "https://example.com/{path}", "https://example.com/\u202ecom",
    "https://name@example.com", "https://@example.com", "http:///path", "//example.com", "https://example.com/\u200b"]) {
    assert.equal(literalWebAddress(value), null);
    assert.equal(singleCodeAddress(value), null);
  }
  for (const source of ["echo " + address, address + "\nhttp://example.com", address + ",http://example.com", "GET " + address + " HTTP/1.1"]) {
    assert.equal(singleCodeAddress(source), null);
  }
  const inline = "`" + address + "`";
  const card = "~~~text\n" + address + "\n~~~";
  const output = (text: string, streaming=false) => renderToStaticMarkup(createElement(RichMarkdown, {text, streaming}));
  assert.match(output(inline), /md-code-link/);
  assert.doesNotMatch(output("[" + inline + "](https://example.com)"), /md-code-link/);
  assert.match(output(card), /md-pre-open/);
  assert.doesNotMatch(output(card.slice(0, -3), true), /md-pre-open/);
  assert.doesNotMatch(output(inline.slice(0, -1), true), /md-code-link/);
});
