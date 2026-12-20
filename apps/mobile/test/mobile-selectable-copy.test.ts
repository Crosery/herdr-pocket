import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveCopySelectionPayload } from "../src/lib/textSelection.ts";

function readSource(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
}

test("resolveCopySelectionPayload returns full text when selection is empty or collapsed", () => {
  assert.deepEqual(resolveCopySelectionPayload("", { start: 0, end: 5 }), {
    text: "",
    isPartial: false,
    length: 0,
  });
  assert.deepEqual(resolveCopySelectionPayload("你好世界", null), {
    text: "你好世界",
    isPartial: false,
    length: 4,
  });
  assert.deepEqual(resolveCopySelectionPayload("你好世界", { start: 2, end: 2 }), {
    text: "你好世界",
    isPartial: false,
    length: 4,
  });
  assert.deepEqual(resolveCopySelectionPayload("hello", { start: Number.NaN, end: 3 }), {
    text: "hello",
    isPartial: false,
    length: 5,
  });
});

test("resolveCopySelectionPayload slices, reverses, and clamps partial ranges", () => {
  const sample = "第一段内容\n\n第二段 `code` 片段";
  assert.deepEqual(resolveCopySelectionPayload(sample, { start: 0, end: 5 }), {
    text: "第一段内容",
    isPartial: true,
    length: 5,
  });
  assert.deepEqual(resolveCopySelectionPayload(sample, { start: 11, end: 7 }), {
    text: "第二段 ",
    isPartial: true,
    length: 4,
  });
  assert.deepEqual(resolveCopySelectionPayload(sample, { start: -10, end: 999 }), {
    text: sample,
    isPartial: true,
    length: sample.length,
  });
});

test("Mobile Markdown exposes native selectable root text containers without nested duplicates", () => {
  const md = readSource("../src/components/md.tsx");
  assert.match(
    md,
    /textgroup:\s*\([^)]*\)\s*=>\s*\(\s*<Text\s+key=\{node\.key\}\s+selectable\s+style=\{styles\.textgroup\}>/,
  );
  assert.match(
    md,
    /html_block:[\s\S]{0,260}<Text\s+key=\{node\.key\}\s+selectable\s+style=\{\[inheritedStyles,\s*styles\.text\]\}>/,
  );
});

test("MobileTextSelectModal uses non-editable multiline TextInput outside swipe-dismiss sheet handlers", () => {
  const modal = readSource("../src/components/MobileTextSelectModal.tsx");
  assert.match(modal, /<TextInput[\s\S]*editable=\{false\}/);
  assert.match(modal, /<TextInput[\s\S]*multiline/);
  assert.match(modal, /<TextInput[\s\S]*showSoftInputOnFocus=\{false\}/);
  assert.match(modal, /<TextInput[\s\S]*onSelectionChange=/);
  assert.doesNotMatch(modal, /PocketSheet/);
  assert.match(modal, /resolveCopySelectionPayload/);
});

test("Assistant replies in chat and assistant tab expose Select Text alongside Copy, and user bubble is selectable", () => {
  const chat = readSource("../src/components/chat.tsx");
  assert.match(chat, /accessibilityLabel="选择文本"/);
  assert.match(chat, /selectOpen\s*\?\s*\(\s*<MobileTextSelectModal/);
  assert.match(chat, /const\s+\[selectOpen,\s*setSelectOpen\]\s*=\s*useState\(false\);/);
  assert.equal(
    (chat.match(/const\s+\[selectOpen,\s*setSelectOpen\]\s*=\s*useState\(false\);/g) ?? []).length,
    1,
  );

  const index = readSource("../src/app/(tabs)/index.tsx");
  assert.match(index, /<Text\s+selectable\s+style=\{\{[^}]*fontSize:\s*15\.5\s*\*\s*scale/);
  assert.match(index, /accessibilityLabel="选择文本"/);
  assert.match(index, /selectOpen\s*&&\s*item\.text\s*\?\s*\(\s*<MobileTextSelectModal/);
});
