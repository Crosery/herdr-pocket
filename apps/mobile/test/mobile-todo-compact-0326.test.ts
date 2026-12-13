import assert from "node:assert/strict";
import test from "node:test";

async function readMobileSrc(rel: string): Promise<string> {
  const fsMod: string = "node:fs";
  const { readFileSync } = (await import(fsMod)) as { readFileSync: (p: URL, enc: string) => string };
  return readFileSync(new URL(rel, import.meta.url), "utf8");
}

test("MobileTodoChecklistCard defaults collapsed to a slim 1-line summary bar and hides detail chrome until expanded", async () => {
  const chatSrc = await readMobileSrc("../src/components/chat.tsx");
  const start = chatSrc.indexOf("const MobileTodoChecklistCard");
  const end = chatSrc.indexOf("const StreamingElapsed", start);
  assert.ok(start > 0 && end > start, "MobileTodoChecklistCard block must exist");
  const block = chatSrc.slice(start, end);

  assert.ok(/const \[expanded, setExpanded\] = useState\(false\)/.test(block), "inline mobile todo card must default collapsed");
  assert.ok(/任务 \{doneCount\}\/\{items\.length\}/.test(block), "must show compact progress ratio inline");
  assert.ok(/summaryText/.test(block), "must surface active step summary inline on the single line");
  const expandIdx = block.indexOf("{expanded ? (");
  const barIdx = block.indexOf("height: 3");
  assert.ok(expandIdx > 0 && barIdx > expandIdx, "progress bar must stay tucked inside expanded drawer only, never in collapsed bar");
});

test("Mobile subagents Todo panel keeps details and progress bar inside expanded drawer only", async () => {
  const subSrc = await readMobileSrc("../src/components/subagents.tsx");
  const start = subSrc.indexOf("todoList && todoList.items.length > 0");
  const end = subSrc.indexOf("processes.length > 0", start);
  assert.ok(start > 0 && end > start, "subagents todo block must exist");
  const block = subSrc.slice(start, end);

  const expandIdx = block.indexOf("{!todosCollapsed ? (");
  const barIdx = block.indexOf("height: 3");
  assert.ok(expandIdx > 0 && barIdx > expandIdx, "subagents progress bar must stay inside expanded drawer only");
});
