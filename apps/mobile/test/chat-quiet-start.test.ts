import assert from "node:assert/strict";
const fsSpec: string = "node:fs";
import test from "node:test";

test("the main chat has no idle overlay, keeps a single exit action and explicit clear feedback", async () => {
  const { readFileSync } = (await import(fsSpec)) as { readFileSync(path: URL, encoding: string): string };
  const view = readFileSync(new URL("../src/components/chat.tsx", import.meta.url), "utf8");
  const timeline = view.slice(view.indexOf("const showEndedRecovery"), view.indexOf("{scrollFab.showTop"));
  assert.ok(/已开启新对话/.test(timeline));
  assert.equal(timeline.match(/查看终端/g)?.length, 1);
  assert.equal(timeline.includes("<EmptyState"), false);
});
