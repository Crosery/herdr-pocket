import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_SRC = path.resolve(HERE, "../src");

describe("LiveAvatarDiyModal stacks strictly above AssistantOnboardingModal when opened from Step 1", () => {
  it("LiveAvatarDiyModal wires overlayClassName='la-studio-overlay' with overlay & dialog z-indexes strictly above onboarding modal", () => {
    const modalSrc = readFileSync(path.join(DESKTOP_SRC, "components/LiveAvatarDiyModal.tsx"), "utf8");
    const liveCss = readFileSync(path.join(DESKTOP_SRC, "styles/live-avatar.css"), "utf8");
    const callCss = readFileSync(path.join(DESKTOP_SRC, "styles/assistant-call.css"), "utf8");

    assert.match(modalSrc, /overlayClassName="la-studio-overlay"/);
    const onbOverlayMatch = callCss.match(/\.pk-overlay\.v3-asst-onb-overlay\s*\{[^}]*z-index:\s*(\d+)/);
    const onbDialogMatch = callCss.match(/\.pk-dialog\.v3-asst-onb-modal\s*\{[^}]*z-index:\s*(\d+)/);
    const studioOverlayMatch = liveCss.match(/\.pk-overlay\.la-studio-overlay\s*\{[^}]*z-index:\s*(\d+)/);
    const studioDialogMatch = liveCss.match(/\.pk-dialog\.la-studio-modal\s*\{[^}]*z-index:\s*(\d+)/);
    assert.ok(onbOverlayMatch, "Expected .pk-overlay.v3-asst-onb-overlay z-index rule");
    assert.ok(onbDialogMatch, "Expected .pk-dialog.v3-asst-onb-modal z-index rule");
    assert.ok(studioOverlayMatch, "Expected .pk-overlay.la-studio-overlay z-index rule");
    assert.ok(studioDialogMatch, "Expected .pk-dialog.la-studio-modal z-index rule");

    const onbDialogZ = Number(onbDialogMatch[1]);
    const studioOverlayZ = Number(studioOverlayMatch[1]);
    const studioDialogZ = Number(studioDialogMatch[1]);
    assert.ok(
      studioOverlayZ > onbDialogZ,
      `LiveAvatarDiyModal overlay z-index (${studioOverlayZ}) must strictly exceed Onboarding dialog z-index (${onbDialogZ})`,
    );
    assert.ok(
      studioDialogZ > studioOverlayZ,
      `LiveAvatarDiyModal dialog z-index (${studioDialogZ}) must strictly exceed its own overlay z-index (${studioOverlayZ})`,
    );

    // Global single-modal coordinator ensures lower modals suspend cleanly (zero card-on-card).
    const pocketUiSrc =
      readFileSync(path.join(DESKTOP_SRC, "components/PocketUI.tsx"), "utf8") +
      "\n" +
      readFileSync(path.join(DESKTOP_SRC, "lib/overlayStore.ts"), "utf8");
    assert.match(pocketUiSrc, /export const modalStackStore/);
    assert.match(pocketUiSrc, /data-modal-suspended=\{suspended \? "true" : undefined\}/);
  });
});
