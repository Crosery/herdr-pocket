import assert from "node:assert/strict";
import test from "node:test";

async function readMobileSrc(rel: string): Promise<string> {
  const fsMod: string = "node:fs";
  const { readFileSync } = (await import(fsMod)) as { readFileSync: (p: URL, enc: string) => string };
  return readFileSync(new URL(rel, import.meta.url), "utf8");
}

test("MobileTodoChecklistCard defaults collapsed to a slim 1-line summary bar without heavy 3px bar or 2.5px left stripe", async () => {
  const chatSrc = await readMobileSrc("../src/components/chat.tsx");
  const start = chatSrc.indexOf("const MobileTodoChecklistCard");
  const end = chatSrc.indexOf("const StreamingElapsed", start);
  assert.ok(start > 0 && end > start, "MobileTodoChecklistCard block must exist");
  const block = chatSrc.slice(start, end);

  assert.ok(/useState\(true\)/.test(block), "inline mobile todo card must default collapsed");
  assert.ok(/任务 \{doneCount\}\/\{items\.length\}/.test(block), "must show compact progress ratio inline");
  assert.ok(/summaryText/.test(block), "must surface active step summary inline on the single line");
  assert.ok(!/height:\s*3\b/.test(block), "must not render loud 3px progress bar slab");
  assert.ok(!/borderLeftWidth:\s*item\.active\s*\?\s*2\.5/.test(block), "must not render heavy 2.5px vertical left stripe");
});

test("Mobile subagents Todo panel drops heavy 3px progress bar and 2.5px left stripe", async () => {
  const subSrc = await readMobileSrc("../src/components/subagents.tsx");
  const start = subSrc.indexOf("todoList && todoList.items.length > 0");
  const end = subSrc.indexOf("processes.length > 0", start);
  assert.ok(start > 0 && end > start, "subagents todo block must exist");
  const block = subSrc.slice(start, end);

  assert.ok(!/height:\s*3\b/.test(block), "subagents todo panel must not render loud 3px progress bar");
  assert.ok(!/borderLeftWidth:\s*isActive\s*\?\s*2\.5/.test(block), "subagents todo panel must not render heavy 2.5px left stripe");
});
