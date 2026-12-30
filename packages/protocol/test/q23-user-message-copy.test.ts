import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  computeFencedLineMask,
  isAttachedPathLine,
  resolveUserMessageCopyText,
  splitFiles,
  stripNonCodeInlineImageTags,
} from "../src/index.ts";

describe("Q23 protocol: verbatim user message copy & code-fence-safe attachment splitting", () => {
  test("splitFiles preserves [Image #1] in fenced code, Markdown links, inline code, indentation, and API route trailing lines", () => {
    const code = '请复查以下部分：\n```python\ndef render():\n    return "[Image #1]"\n```';
    assert.deepEqual(splitFiles(code), { text: code, lines: [], count: 0 });

    const link = "请复查以下部分：\n请点 [Image #1](https://pocket.example.com/help) 查看说明";
    assert.deepEqual(splitFiles(link), { text: link, lines: [], count: 0 });

    const inlineCode = "示例 `[Image #1]` 说明，勿删除";
    assert.deepEqual(splitFiles(inlineCode), { text: inlineCode, lines: [], count: 0 });

    const apiPath = "请复查以下部分：\n项目文档接口路径如下：\n/api/report/status";
    assert.equal(isAttachedPathLine("/api/report/status"), false);
    assert.deepEqual(splitFiles(apiPath), { text: apiPath, lines: [], count: 0 });

    const indented = "    const step = 1;\n        return step;";
    assert.deepEqual(splitFiles(indented), { text: indented, lines: [], count: 0 });
  });

  test("resolveUserMessageCopyText preserves attachment-free user text verbatim even with literal paths or [Image #1] prose", () => {
    const cases = [
      '请复查以下部分：\n```python\ndef render():\n    return "[Image #1]"\n```',
      "请复查以下部分：\n请点 [Image #1](https://pocket.example.com/help) 查看说明",
      "请复查以下部分：\n项目文档接口路径如下：\n/api/report/status",
      "请核对这个文件路径：\n/tmp/demo/report.json",
      "    return \"[Image #1]\"  # keep indent",
      "这里写了一句普通说明 [Image #1] 不要删",
    ];
    for (const raw of cases) {
      assert.equal(resolveUserMessageCopyText(raw), raw);
      assert.equal(resolveUserMessageCopyText(raw, []), raw);
    }
  });

  test("resolveUserMessageCopyText strips ONLY authoritative attachment paths/markers outside fences and links", () => {
    const withUploadedPath =
      "请核对这个接口：\n/api/report/status\n/var/folders/demo/herdr-pocket-put-1/shot.png";
    assert.equal(
      resolveUserMessageCopyText(withUploadedPath, ["/var/folders/demo/herdr-pocket-put-1/shot.png"]),
      "请核对这个接口：\n/api/report/status",
    );

    const withAuthTagAndCode = [
      "请看这张图 [Image #1] 并检查 [Image #1](https://pocket.example.com/help)",
      "```python",
      "def render():",
      '    return "[Image #1]"',
      "```",
    ].join("\n");
    assert.equal(
      resolveUserMessageCopyText(withAuthTagAndCode, ["[Image #1]"]),
      [
        "请看这张图 并检查 [Image #1](https://pocket.example.com/help)",
        "```python",
        "def render():",
        '    return "[Image #1]"',
        "```",
      ].join("\n"),
    );

    // Authoritative marker that is not present in text leaves original untouched
    assert.equal(
      resolveUserMessageCopyText("    keep indent", ["/tmp/other.png"]),
      "    keep indent",
    );
  });

  test("computeFencedLineMask & stripNonCodeInlineImageTags handle backticks and indentation", () => {
    const mask = computeFencedLineMask(["intro", "```ts", '  return "[Image #1]";', "```", "outro"]);
    assert.deepEqual(mask, [false, true, true, true, false]);
    assert.deepEqual(stripNonCodeInlineImageTags("    note [Image #1] ok"), {
      text: "    note ok",
      tags: ["[Image #1]"],
    });
    assert.deepEqual(stripNonCodeInlineImageTags("see [Image #1](https://pocket.example.com)"), {
      text: "see [Image #1](https://pocket.example.com)",
      tags: [],
    });
  });
});
