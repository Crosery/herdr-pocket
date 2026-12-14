import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const assistantCallCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8");
const thinkingOrbSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantThinkingOrb.tsx"), "utf8");

test("BUG-XIAOYANG-BUBBLE-01: user bubble never constrains inner percentage width inside shrink-wrapped row", () => {
  const rowBlock = assistantCallCss.match(
    /\.assistant-pane-root\[data-chatui-parity="1"\]\s+\.bubble-row\.user\s*\{([^}]+)\}/,
  );
  assert.ok(rowBlock, "expected .bubble-row.user parity rule");
  assert.match(rowBlock[1]!, /max-width:\s*min\(82%,\s*\d+px\)/);
  assert.match(rowBlock[1]!, /align-self:\s*flex-end/);

  const bubbleBlock = assistantCallCss.match(
    /\.assistant-pane-root\[data-chatui-parity="1"\]\s+\.bubble-row\.user\s+\.bubble\.user\s*\{([^}]+)\}/,
  );
  assert.ok(bubbleBlock, "expected .bubble-row.user .bubble.user parity rule");
  assert.match(bubbleBlock[1]!, /max-width:\s*100%/, "inner .bubble.user must not apply <100% max-width inside shrink-wrapped row");
  assert.match(bubbleBlock[1]!, /width:\s*fit-content/);
  assert.match(bubbleBlock[1]!, /word-break:\s*normal/);
  assert.ok(!/max-width:\s*min\(82%/.test(bubbleBlock[1]!), "must never re-introduce shrink-wrap 82% squash bug");
});

test("BUG-XIAOYANG-ORB-01: AssistantThinkingOrb uses borderless Grok-Bot living sphere + ChatGPT-o3 shimmer with zero boxy pill or bouncing dots", () => {
  const pillBlock = assistantCallCss.match(/\.asst-think-pill\s*\{([^}]+)\}/);
  assert.ok(pillBlock, "expected .asst-think-pill style block");
  assert.match(pillBlock[1]!, /background:\s*transparent/);
  assert.match(pillBlock[1]!, /border:\s*0/);
  assert.match(pillBlock[1]!, /box-shadow:\s*none/);

  // Zero legacy bouncing dots
  assert.ok(!assistantCallCss.includes(".asst-think-dots"), "legacy bouncing .asst-think-dots must be removed");
  assert.ok(!thinkingOrbSrc.includes("asst-think-dots"), "AssistantThinkingOrb must not render legacy bouncing dots");

  // Authentic Grok Bot living sphere + spherical gazing/blinking eyes + orbital slash ring
  assert.match(thinkingOrbSrc, /asst-grok-head/);
  assert.match(thinkingOrbSrc, /asst-grok-gaze/);
  assert.match(thinkingOrbSrc, /asst-grok-blink/);
  assert.match(thinkingOrbSrc, /asst-grok-eye/);
  assert.match(thinkingOrbSrc, /asst-think-ring/);
  assert.match(thinkingOrbSrc, /asst-think-orbit/);

  // Normalizes terse relay label "在想" into natural "正在思考" while preserving custom labels
  assert.match(thinkingOrbSrc, /TERSE_THINKING_LABELS/);
  assert.match(thinkingOrbSrc, /"在想"/);
  assert.match(thinkingOrbSrc, /DEFAULT_THINKING_LABEL\s*=\s*"正在思考"/);

  // Reduced-motion & idle/blurred pause compliance
  assert.match(assistantCallCss, /@keyframes\s+asst-grok-bob/);
  assert.match(assistantCallCss, /@keyframes\s+asst-grok-gaze/);
  assert.match(assistantCallCss, /@keyframes\s+asst-grok-blink/);
  assert.match(assistantCallCss, /@keyframes\s+asst-text-shimmer/);
  assert.match(assistantCallCss, /\[data-user-idle\]\)\s+\.asst-grok-head/);
  assert.match(assistantCallCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.asst-grok-head/);
});
