import assert from "node:assert/strict";
import { test } from "node:test";
import { compositionMarkRange, composerMirrorParts } from "../src/lib/composerMirror.ts";

const tokens = new Set(["[图片 #1]", "[文件 #2]"]);

test("the IME marked range follows the live value from where the composition started", () => {
  // "[图片 #1] |" caret at 8, typing pinyin "ni" then "nihao".
  const base = { length: 8, start: 8, end: 8 };
  assert.deepEqual(compositionMarkRange(base, 10), { start: 8, end: 10 });
  assert.deepEqual(compositionMarkRange(base, 13), { start: 8, end: 13 });
  // Composition replacing a 2-character selection.
  assert.deepEqual(compositionMarkRange({ length: 12, start: 3, end: 5 }, 11), { start: 3, end: 4 });
  assert.deepEqual(compositionMarkRange({ length: 4, start: 4, end: 4 }, 4), { start: 4, end: 4 });
});

test("mirror keeps attachment pills while composing and underlines only the marked text", () => {
  const live = "[图片 #1] 看nihao这里 [文件 #2]";
  const start = live.indexOf("nihao");
  const parts = composerMirrorParts(live, tokens, { start, end: start + 5 });
  assert.equal(parts.map((p) => p.text).join(""), live, "runs rebuild the exact textarea value");
  assert.deepEqual(
    parts.map((p) => [p.kind, p.text, Boolean(p.marked)]),
    [
      ["token", "[图片 #1]", false],
      ["text", " 看", false],
      ["text", "nihao", true],
      ["text", "这里 ", false],
      ["token", "[文件 #2]", false],
    ],
  );
});

test("mirror without a composition is the plain token split", () => {
  const parts = composerMirrorParts("[图片 #1] 说明", tokens, null);
  assert.deepEqual(parts.map((p) => [p.kind, p.text]), [["token", "[图片 #1]"], ["text", " 说明"]]);
  assert.ok(parts.every((p) => !p.marked));
});
