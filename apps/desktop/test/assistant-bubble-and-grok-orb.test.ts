import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  ASSISTANT_AVATAR_OPTIONS,
  DEFAULT_ASSISTANT_AVATAR_ID,
  getAssistantAvatarOption,
  resolveAssistantAvatarAsset,
  setAssistantAvatarId,
} from "../src/lib/assistantAvatarStore.ts";
import {
  SWARM_HIVE_POPOVER_MAX_HEIGHT_PX,
  clampPopoverPos,
  computeAvatarTrayBounds,
} from "../src/lib/popoverLayout.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const assistantCallCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8");
const subagentCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/subagent-composer.css"), "utf8");
const dropRailCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/drop-rail.css"), "utf8");
const thinkingOrbSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantThinkingOrb.tsx"), "utf8");
const avatarChooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
const swarmVisualsSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/harnesses/SwarmHiveVisuals.tsx"), "utf8");
const runtimePopoverSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/InstanceRuntimePopover.tsx"), "utf8");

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

  assert.ok(!assistantCallCss.includes(".asst-think-dots"), "legacy bouncing .asst-think-dots must be removed");
  assert.ok(!thinkingOrbSrc.includes("asst-think-dots"), "AssistantThinkingOrb must not render legacy bouncing dots");

  assert.match(thinkingOrbSrc, /asst-grok-head/);
  assert.match(thinkingOrbSrc, /asst-grok-gaze/);
  assert.match(thinkingOrbSrc, /asst-grok-blink/);
  assert.match(thinkingOrbSrc, /asst-grok-eye/);
  assert.match(thinkingOrbSrc, /asst-think-ring/);
  assert.match(thinkingOrbSrc, /asst-think-orbit/);

  assert.match(thinkingOrbSrc, /TERSE_THINKING_LABELS/);
  assert.match(thinkingOrbSrc, /"在想"/);
  assert.match(thinkingOrbSrc, /DEFAULT_THINKING_LABEL\s*=\s*"正在思考"/);

  assert.match(assistantCallCss, /@keyframes\s+asst-grok-bob/);
  assert.match(assistantCallCss, /@keyframes\s+asst-grok-gaze/);
  assert.match(assistantCallCss, /@keyframes\s+asst-grok-blink/);
  assert.match(assistantCallCss, /@keyframes\s+asst-text-shimmer/);
  assert.match(assistantCallCss, /\[data-user-idle\]\)\s+\.asst-grok-head/);
  assert.match(assistantCallCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.asst-grok-head/);
});

test("BUG-SWARM-MESH-CLIP-01: Swarm mesh topology never flex-shrinks or clips lower workers/caption in popover for 1..10 workers", () => {
  // CSS non-shrink & popover height guards
  assert.match(subagentCss, /\.sub-pop\.is-swarm-hive\s*\{[^}]*max-height:\s*min\(600px/);
  assert.match(subagentCss, /\.swarm-graph-wrap\.is-mesh\s*\{[^}]*flex:\s*none/);
  assert.match(subagentCss, /\.swarm-roster-head\s*\{[^}]*flex:\s*none/);
  assert.match(subagentCss, /\.swarm-roster-panel\s*\{[^}]*overflow:\s*visible/);
  assert.match(subagentCss, /\.swarm-roster-list\s*\{[^}]*max-height:\s*220px[^}]*overflow-y:\s*auto/s);
  assert.match(runtimePopoverSrc, /is-swarm-hive/, "InstanceRuntimePopover must apply is-swarm-hive to .sub-pop");

  // Mathematical geometry verification for n = 1..10 workers: every node ring AND label strictly inside viewBox
  const widthMatch = swarmVisualsSrc.match(/const\s+width\s*=\s*(\d+)/);
  const heightMatch = swarmVisualsSrc.match(/const\s+height\s*=\s*shownWorkers\.length\s*>\s*6\s*\?\s*(\d+)\s*:\s*(\d+)/);
  const rxMatch = swarmVisualsSrc.match(/const\s+rx\s*=\s*n\s*>\s*6\s*\?\s*(\d+)\s*:\s*(\d+)/);
  const ryMatch = swarmVisualsSrc.match(/const\s+ry\s*=\s*n\s*>\s*6\s*\?\s*(\d+)\s*:\s*(\d+)/);
  assert.ok(widthMatch && heightMatch && rxMatch && ryMatch, "expected explicit radial topology dimensions");
  const w = Number(widthMatch[1]);
  for (let n = 1; n <= 10; n += 1) {
    const h = n > 6 ? Number(heightMatch[1]) : Number(heightMatch[2]);
    const rx = n > 6 ? Number(rxMatch[1]) : Number(rxMatch[2]);
    const ry = n > 6 ? Number(ryMatch[1]) : Number(ryMatch[2]);
    const qx = w / 2;
    const qy = h / 2;
    for (let idx = 0; idx < n; idx += 1) {
      const angle = -Math.PI / 2 + (2 * Math.PI * idx) / n;
      const x = qx + Math.cos(angle) * rx;
      const y = qy + Math.sin(angle) * ry;
      const placeAbove = y < qy - 30;
      const labelY = placeAbove ? y - 20 : y + 27;
      assert.ok(x - 24 >= 0 && x + 24 <= w, `n=${n} idx=${idx} x=${x} out of [0, ${w}]`);
      assert.ok(y - 18 >= 0 && y + 18 <= h, `n=${n} idx=${idx} y=${y} out of [0, ${h}]`);
      assert.ok(labelY >= 12 && labelY <= h - 6, `n=${n} idx=${idx} labelY=${labelY} clips viewBox height ${h}`);
    }
  }
});

test("BUG-DROPRAIL-WEBKIT-01: composer DropRail image/video thumbnails fill edge-to-edge without WebKit grid pillarboxing", () => {
  const thumbBlock = dropRailCss.match(/\.hp-drop-thumb\s*\{([^}]+)\}/);
  assert.ok(thumbBlock, "expected .hp-drop-thumb block");
  assert.match(thumbBlock[1]!, /display:\s*block/, "must not use display:grid on <button> wrapping <img> (causes WebKit pillarbox)");
  assert.match(thumbBlock[1]!, /overflow:\s*hidden/);

  const mediaBlock = dropRailCss.match(/\.hp-drop-thumb\s+img,\s*\.hp-drop-thumb\s+video\s*\{([^}]+)\}/);
  assert.ok(mediaBlock, "expected .hp-drop-thumb img/video rule");
  assert.match(mediaBlock[1]!, /position:\s*absolute/);
  assert.match(mediaBlock[1]!, /inset:\s*0/);
  assert.match(mediaBlock[1]!, /width:\s*100%/);
  assert.match(mediaBlock[1]!, /height:\s*100%/);
  assert.match(mediaBlock[1]!, /object-fit:\s*cover/);
});

test("FEAT-AVATAR-REEL-01: companion big-head portrait catalog has real WebP assets, persists selection, and rolls out smoothly", () => {
  assert.ok(ASSISTANT_AVATAR_OPTIONS.length >= 6, "must offer at least 6 big-head companion avatars");
  const seenIds = new Set<string>();
  for (const opt of ASSISTANT_AVATAR_OPTIONS) {
    assert.ok(!seenIds.has(opt.id), `duplicate avatar id ${opt.id}`);
    seenIds.add(opt.id);
    const full = resolve(DESKTOP_ROOT, "public/assets", opt.asset);
    assert.ok(existsSync(full), `missing avatar asset on disk: ${opt.asset}`);
    assert.ok(statSync(full).size > 2_000, `avatar asset too small/corrupt: ${opt.asset}`);
    if (opt.thinkingAsset) {
      const thinkFull = resolve(DESKTOP_ROOT, "public/assets", opt.thinkingAsset);
      assert.ok(existsSync(thinkFull), `missing thinkingAsset on disk: ${opt.thinkingAsset}`);
    }
  }

  // Round-trip selection & fallback on invalid id
  const picked = setAssistantAvatarId("kuro-cat");
  assert.equal(picked.id, "kuro-cat");
  assert.equal(getAssistantAvatarOption().id, "kuro-cat");
  assert.equal(resolveAssistantAvatarAsset("kuro-cat", true), "avatars/kuro-cat.webp");
  assert.equal(resolveAssistantAvatarAsset("xiaoyang", true), "companions/color-xiaoyang/working.webp");
  assert.equal(resolveAssistantAvatarAsset("xiaoyang", false), "companions/color-xiaoyang/default.webp");
  const fallback = setAssistantAvatarId("nonexistent-id");
  assert.equal(fallback.id, DEFAULT_ASSISTANT_AVATAR_ID);

  // Roll-out spring reel & pause/reduced-motion guardrails
  assert.match(avatarChooserSrc, /asst-avatar-reel/);
  assert.match(avatarChooserSrc, /--reel-x/);
  assert.match(avatarChooserSrc, /--reel-rot/);
  assert.match(avatarChooserSrc, /prefers-reduced-motion:\s*reduce/);
  assert.match(assistantCallCss, /@keyframes\s+asst-avatar-roll-out/);
  assert.match(assistantCallCss, /@keyframes\s+asst-reel-tray-in/);
  assert.match(assistantCallCss, /html\[data-app-focused="false"\]\s+\.asst-avatar-reel-item/);

  // Narrow viewport with collapsed 48px sidebar: tray stays strictly within [56, 412]
  const narrow = computeAvatarTrayBounds(
    { left: 182, width: 104 },
    { left: 48, right: 420 },
    420,
    444,
  );
  assert.equal(narrow.maxWidth, 356);
  const renderedWidth = Math.min(444, narrow.maxWidth);
  const finalLeft = 182 + 104 / 2 - renderedWidth / 2 + narrow.shiftX;
  assert.ok(finalLeft >= 56, `tray left ${finalLeft} must clear 48px sidebar`);
  assert.ok(finalLeft + renderedWidth <= 412, `tray right ${finalLeft + renderedWidth} must stay inside 420px viewport`);
});

test("BUG-POPOVER-VIEWPORT-CLAMP-01: Swarm Hive and runtime popovers clamp top and maxHeight inside lower splits and compact viewports", () => {
  const makeRect = (top: number, bottom: number, right: number): DOMRect =>
    ({ top, bottom, left: right - 88, right, width: 88, height: bottom - top, x: right - 88, y: top, toJSON: () => ({}) }) as DOMRect;

  // 1) Normal desktop 1280x800 top trigger: full 600px swarm cap fits cleanly
  const top1280 = clampPopoverPos(makeRect(16, 48, 1240), 432, SWARM_HIVE_POPOVER_MAX_HEIGHT_PX, { width: 1280, height: 800 });
  assert.equal(top1280.top, 54);
  assert.equal(top1280.maxHeight, 600);
  assert.ok(top1280.top + top1280.maxHeight <= 800 - 8);

  // 2) Lower split pane at 1024x768 (trigger bottom=382): must never overflow below 768
  const split1024 = clampPopoverPos(makeRect(352, 382, 980), 432, SWARM_HIVE_POPOVER_MAX_HEIGHT_PX, { width: 1024, height: 768 });
  assert.ok(split1024.top >= 8, `top ${split1024.top} must be >= 8`);
  assert.ok(split1024.top + split1024.maxHeight <= 768 - 8, `bottom ${split1024.top + split1024.maxHeight} must be <= 760`);
  assert.ok(split1024.maxHeight >= 220, `usable height ${split1024.maxHeight} must allow scrolling mesh + worker list`);

  // 3) Compact 420x640 top trigger (bottom=48): must never overflow 8px past 640
  const compact420 = clampPopoverPos(makeRect(20, 48, 408), 432, SWARM_HIVE_POPOVER_MAX_HEIGHT_PX, { width: 420, height: 640 });
  assert.ok(compact420.top >= 8);
  assert.ok(compact420.top + compact420.maxHeight <= 640 - 8, `compact bottom ${compact420.top + compact420.maxHeight} overflowed 632`);
  assert.ok(compact420.left >= 8 && compact420.left + compact420.maxWidth <= 420 - 8);

  // 4) Bottom trigger at 420x640: flips above cleanly without offscreen clipping
  const bottom420 = clampPopoverPos(makeRect(592, 620, 408), 432, SWARM_HIVE_POPOVER_MAX_HEIGHT_PX, { width: 420, height: 640 });
  assert.ok(bottom420.top >= 8);
  assert.ok(bottom420.top + bottom420.maxHeight <= 592 - 6);

  // CSS scrollability when clamped tight
  assert.match(subagentCss, /\.sub-pop\.is-swarm-hive\s*\{[^}]*overflow-y:\s*auto/);
});
