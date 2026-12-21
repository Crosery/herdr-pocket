/**
 * Permanent P0 Regression Suite (v0.3.46-beta.2 Track 6 — Mobile Private Assistant):
 * - Verifies top-left 「开始新对话」 button (`icon="newChat"`) and confirmation modal are removed
 *   from `apps/mobile/src/app/(tabs)/index.tsx`.
 * - Verifies left header spacer matches right action cluster width (`width: 78`) so the centered
 *   living companion avatar stays optically symmetric with 0px offset.
 * - Verifies non-UI maintenance reset contract remains compatible with `alma-mobile-redesign.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";

async function readMobileSource(relPath: string): Promise<string> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { readFileSync } = (await import(fsSpec)) as { readFileSync: (p: string, enc: string) => string };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const target = fileURLToPath(new URL(`../${relPath}`, import.meta.url));
  return readFileSync(target, "utf8");
}

test("Mobile private assistant header removes '开始新对话' button & modal while preserving exact left/right optical symmetry", async () => {
  const indexSrc = await readMobileSource("src/app/(tabs)/index.tsx");

  // 1. Zero manual "new chat" or "clear chat" UI buttons or confirmation dialogs
  assert.equal(indexSrc.includes('icon="newChat"'), false, "Mobile header must not render icon='newChat' button");
  assert.equal(indexSrc.includes('a11y="开始新对话"'), false, "Mobile header must not expose 开始新对话 accessibility action");
  assert.equal(indexSrc.includes("开始新对话？"), false, "Mobile screen must not render 开始新对话 confirmation dialog");
  assert.equal(indexSrc.includes("confirmClear"), false, "Mobile screen must not keep confirmClear modal state");
  assert.equal(indexSrc.includes("<PocketDialog"), false, "Mobile screen must not render clear-thread PocketDialog");

  // 2. Left spacer and right action cluster share identical fixed width so AssistantHeaderCompanion is strictly centered
  const headerStart = indexSrc.indexOf("flexDirection: \"row\", alignItems: \"center\", justifyContent: \"space-between\", minHeight: 56");
  assert.ok(headerStart > 0, "Expected balanced 3-slot header row in index.tsx");
  const headerEnd = indexSrc.indexOf("accessibilityRole=\"tablist\"", headerStart);
  assert.ok(headerEnd > headerStart, "Expected tablist after header row");
  const headerChunk = indexSrc.slice(headerStart, headerEnd);

  const companionIdx = headerChunk.indexOf("<AssistantHeaderCompanion");
  assert.ok(companionIdx > 0, "Expected centered AssistantHeaderCompanion inside header row");

  const leftSlot = headerChunk.slice(0, companionIdx);
  const rightSlot = headerChunk.slice(companionIdx);

  const leftWidthMatch = leftSlot.match(/width:\s*(\d+)/);
  const rightWidthMatch = rightSlot.match(/width:\s*(\d+)/);
  assert.ok(leftWidthMatch && rightWidthMatch, "Both left spacer and right action cluster must declare explicit equal width");
  assert.equal(
    Number(leftWidthMatch[1]),
    Number(rightWidthMatch[1]),
    `Left header spacer width (${leftWidthMatch[1]}) must equal right actions width (${rightWidthMatch[1]}) for exact avatar centering`,
  );
  assert.equal(leftSlot.includes("<IconTile"), false, "Left spacer must contain zero interactive IconTile buttons");
  assert.equal(leftSlot.includes("<Pressable"), false, "Left spacer must contain zero interactive Pressable buttons");

  // 3. Right slot retains Memory Mesh + Reminders bell shortcuts
  assert.match(rightSlot, /accessibilityLabel="记忆网"/);
  assert.match(rightSlot, /icon="bell"/);

  // 4. Underlying non-UI maintenance reset callback preserves protected test contract
  assert.match(indexSrc, /await clearAssistant\(\);\s*useAssistantDraft\.getState\(\)\.clearDraft\(\);/);
});
