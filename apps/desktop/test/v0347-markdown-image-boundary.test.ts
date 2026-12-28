import assert from "node:assert/strict";
import test from "node:test";
import { createMediaProbe } from "../src/lib/chatImageBoundary.ts";
import { parseMessageImageSegments, hasPotentialImageExt, hasPotentialVideoExt } from "../src/lib/chatImages.ts";

const image = "/workspace/demo/preview.png";
const card = "[summary.png](file:///workspace/demo/summary.png)";
const options = { respectCodeFences: true, ignoreInlineCode: true, relativeMarkdownOnly: true };

function transcript(text: string) {
  return parseMessageImageSegments(text, options).segments.flatMap(s => s.kind === "text" ? [s.text] : []);
}

test("splitting a thumbnail must not turn a detached file list into a code sample", () => {
  for (const marker of ["-", "+", "*", "1.", "12)"]) {
    for (const indent of ["    ", "      ", "        "]) {
      const line = marker + " " + card;
      assert.deepEqual(transcript(image + "\n\n" + indent + line), [line]);
      assert.deepEqual(transcript("已生成：\n\n" + indent + line), ["已生成：\n\n" + line]);
      assert.deepEqual(transcript(indent + line), [line]);
      assert.deepEqual(transcript(image + "\n" + indent + "- 后续\n" + indent + "  - 子项\n" + indent + "    说明"),
        ["- 后续\n  - 子项\n    说明"]);
    }
  }
  const split = image + "\r\n    - " + card + "\r\n    - 输出\r\n      继续";
  assert.deepEqual(transcript(split), ["- " + card, "- 输出\n  继续"]);
  assert.deepEqual(parseMessageImageSegments(split, options).targets, [image, "file:///workspace/demo/summary.png"]);
});

test("legitimate parents, fenced/indented code, blank gaps and user copy keep their indentation", () => {
  const marker = "    - " + card;
  for (const source of ["- 目录\n" + marker, "1. 文档\n\n" + marker, "    let a = 0;\n" + marker,
    "~~~md\n\n" + marker + "\n~~~", "```md\n" + marker + "\n```", "    +value", "    ---", "    *args"]) {
    assert.deepEqual(transcript(image + "\n" + source), [source], source);
  }
  assert.deepEqual(transcript(image + "\n    - 结果\n\n    code()"), ["- 结果\n\n    code()"]);
  assert.deepEqual(transcript("    - 不是附件"), ["    - 不是附件"]);
  assert.deepEqual(parseMessageImageSegments(image + "\n    - 保留", {splitInlinePaths:true, respectCodeFences:true}).segments.at(-1),
    {kind:"text", text:"    - 保留"});
});

test("media extension hints inspect only the suffix of append-only text and cannot miss split markers", () => {
  const history = "这段没有附件。".repeat(2048);
  for (const [matches, extensions] of [[hasPotentialImageExt, ["png","jpg","jpeg","gif","webp","bmp","avif","svg"]],
    [hasPotentialVideoExt, ["mp4","mov","webm","m4v","mkv","avi","ogv","mpg","mpeg"]]] as const) {
    for (const ext of extensions) {
      const body = history + "/workspace/demo/check." + ext.toUpperCase();
      let inspected = "";
      const probe = createMediaProbe(text => { inspected = text; return matches(text); });
      assert.equal(probe(history), false);
      for (let i = history.length + 1; i <= body.length; i++) {
        const part = body.slice(0, i);
        assert.equal(probe(part), matches(part));
        assert.ok(!inspected.includes(history.substring(0, 8)), "closed prose is not scanned again");
      }
      assert.equal(probe(body + "?v=2"), true);
      assert.equal(probe(history), false, "loses a previous positive hit after snapshot replacement");
      assert.equal(probe(body.slice(history.length)), true);
    }
  }
});
