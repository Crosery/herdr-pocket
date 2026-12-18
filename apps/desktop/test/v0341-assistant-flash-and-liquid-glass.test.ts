import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const DESKTOP_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = resolve(DESKTOP_ROOT, "../..");
const readDesktop = (rel: string) => readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");
const readRepo = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), "utf8");

describe("v0.3.41 Track 1: Assistant stage click blue-flash elimination & Gate 4 browser probe", () => {
  test("assistant stage chrome enforces user-select:none, transparent tap-highlight, non-draggable UI avatars, and readable message text selection", () => {
    const shellCss = readDesktop("src/styles/shell.css");
    const callCss = readDesktop("src/styles/assistant-call.css");
    const appCss = readDesktop("src/styles/app.css");

    // Stage root and sidebar primary switch row prevent accidental block/gutter DOM selection blue highlight
    assert.match(
      shellCss,
      /\.v3-primary-nav,\s*\.v3-primary-row\s*\{[^}]*-webkit-user-select:\s*none;[^}]*user-select:\s*none;[^}]*-webkit-tap-highlight-color:\s*transparent;/s,
    );
    assert.match(
      shellCss,
      /\.v3-assistant-stage\s*\{[^}]*-webkit-user-select:\s*none;[^}]*user-select:\s*none;[^}]*-webkit-tap-highlight-color:\s*transparent;/s,
    );

    // Readable message bubbles, markdown blocks, cards, code blocks, and form inputs preserve text selection
    assert.match(
      callCss,
      /\.assistant-pane-root\s+:is\([^)]*\.bubble[^)]*textarea[^)]*\)\s*\{[^}]*-webkit-user-select:\s*text;[^}]*user-select:\s*text;/s,
    );

    // Stage avatars and mascot images disallow native browser image drag so micro-jitter clicks never start URI drags
    assert.match(
      callCss,
      /\.asst-avatar-stage\s+img,\s*\.asst-dot-welcome-mascot\s+img\s*\{[^}]*-webkit-user-drag:\s*none;/s,
    );

    // Welcome container inside centered stage never replays opacity:0 float-in when focus/idle attributes clear on click
    assert.match(
      callCss,
      /\.is-centered-dot\s+\.asst-dot-welcome\s*\{\s*animation:\s*none;\s*\}/,
    );

    // Pointer clicks on PocketButton / mascot anchor / primary row suppress default browser blue focus ring while keeping :focus-visible
    assert.match(appCss, /\.pk-btn:focus:not\(:focus-visible\)\s*\{\s*outline:\s*none;\s*\}/);
    assert.match(callCss, /\.asst-dot-mascot-anchor:focus:not\(:focus-visible\)/);
  });

  test("AssistantView blocks intra-window non-workspace drags from flashing the blue .asst-drop-veil and clears residual cross-surface selection", () => {
    const assistantView = readDesktop("src/views/AssistantView.tsx");
    const pureStage = readDesktop("src/components/PureAssistantStage.tsx");
    const avatarChooser = readDesktop("src/components/AssistantAvatarChooser.tsx");

    // Intra-window drag tracking prevents clicking/micro-dragging an avatar or button from flashing .asst-drop-veil
    assert.match(assistantView, /intraWindowDragRef/);
    assert.match(assistantView, /!hasWorkspaceDrag\(e\)\s*&&\s*intraWindowDragRef\.current/);

    // Clearing residual DOM selection on stage entry / non-selectable background pointerdown
    assert.match(pureStage, /clearResidualStageSelection/);
    assert.match(avatarChooser, /draggable=\{false\}/);
  });

  test("Gate 4 (ui-qa-clickthrough.mjs) exports and runs auditAssistantStageClickFlash across real browser click vectors", async () => {
    const qaSrc = readRepo("scripts/verify/ui-qa-clickthrough.mjs");
    assert.match(qaSrc, /export function auditAssistantStageClickFlash\(/);
    assert.match(qaSrc, /auditAssistantStageClickFlash\(/);

    const mod = await import("../../../scripts/verify/ui-qa-clickthrough.mjs");
    assert.equal(typeof mod.auditAssistantStageClickFlash, "function");

    // Clean probe passes
    assert.doesNotThrow(() =>
      mod.auditAssistantStageClickFlash({
        stageUserSelect: "none",
        dropVeilFlashed: false,
        nonCollapsedSelectionCount: 0,
        blueFlashFrames: 0,
        minStageOpacity: 1,
      }),
    );

    // Regression vectors throw deterministic assertion failures
    assert.throws(
      () =>
        mod.auditAssistantStageClickFlash({
          stageUserSelect: "auto",
          dropVeilFlashed: false,
          nonCollapsedSelectionCount: 0,
          blueFlashFrames: 0,
          minStageOpacity: 1,
        }),
      /stage user-select/i,
    );
    assert.throws(
      () =>
        mod.auditAssistantStageClickFlash({
          stageUserSelect: "none",
          dropVeilFlashed: true,
          nonCollapsedSelectionCount: 0,
          blueFlashFrames: 0,
          minStageOpacity: 1,
        }),
      /drop veil flashed/i,
    );
    assert.throws(
      () =>
        mod.auditAssistantStageClickFlash({
          stageUserSelect: "none",
          dropVeilFlashed: false,
          nonCollapsedSelectionCount: 1,
          blueFlashFrames: 0,
          minStageOpacity: 1,
        }),
      /selection highlight/i,
    );
    assert.throws(
      () =>
        mod.auditAssistantStageClickFlash({
          stageUserSelect: "none",
          dropVeilFlashed: false,
          nonCollapsedSelectionCount: 0,
          blueFlashFrames: 1,
          minStageOpacity: 1,
        }),
      /blue background flash/i,
    );
  });
});

describe("v0.3.41 Track 2: Top assistant capsule (.v3-asst-switcher) optical Liquid Glass architecture", () => {
  test("PureAssistantStage & app.css implement 3-column symmetric optical Liquid Glass capsule with spring-sliding convex droplet", () => {
    const pureStage = readDesktop("src/components/PureAssistantStage.tsx");
    const appCss = readDesktop("src/styles/app.css");

    assert.match(pureStage, /v3-asst-switcher-droplet/);
    assert.match(pureStage, /v3-asst-switcher-sheen/);
    assert.match(pureStage, /--switcher-idx/);

    // 3 equal-width grid columns guarantee < 1px symmetry across 对话 / 记忆 / 能力
    assert.match(
      appCss,
      /\.is-centered-dot\s+\.v3-asst-switcher\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);[^}]*backdrop-filter:\s*blur\(/s,
    );
    // Sliding droplet and sheen never intercept pointer hit targets (tab.hit must stay true in Gate 4)
    assert.match(
      appCss,
      /\.v3-asst-switcher-droplet\s*\{[^}]*pointer-events:\s*none;[^}]*transform:\s*translate3d\(/s,
    );
    assert.match(
      appCss,
      /\.v3-asst-switcher-sheen\s*\{[^}]*pointer-events:\s*none;/s,
    );
    // Dedicated dark-theme optical refraction tuning
    assert.match(
      appCss,
      /:root\[data-theme="dark"\]\s+\.is-centered-dot\s+\.v3-asst-switcher\s*\{/s,
    );
  });
});
