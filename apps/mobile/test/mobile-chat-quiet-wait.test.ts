import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const source = (path: string) => readFileSync(new URL("../src/" + path, import.meta.url), "utf8");
test("agent replies, shell replies and personal assistant use the quiet in-flow waiting state", () => {
  for (const path of ["components/chat.tsx", "app/(tabs)/index.tsx"]) {
    const screen = source(path);
    const rows = screen.match(/<CalmWaitingBubble\b[^>]*>/g) || [];
    assert.ok(rows.length, path);
    for (const row of rows) assert.match(row, /appearance="status"/, path);
    assert.ok(!/\b(?:StreamingPulseDot|TypingDots)\b/.test(screen), path);
  }
});

test("status mode does not mount the legacy pill or any loops, always reads its actual label", () => {
  const component = source("components/MobileMuseElements.tsx");
  const start = component.indexOf("export const CalmWaitingBubble");
  const stop = component.indexOf("const WaitingPill =", start);
  assert.ok(start >= 0 && stop > start);
  const status = component.slice(start, stop);
  assert.ok(status.includes("accessibilityLiveRegion=\"polite\""));
  assert.ok(status.includes(">{accessibilityLabel}</Text>"));
  assert.ok(!/\b(?:DOT_INDICES|Animated|setTimeout|setInterval)\b/.test(status));
});
