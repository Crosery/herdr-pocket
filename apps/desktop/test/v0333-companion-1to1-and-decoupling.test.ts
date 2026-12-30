import { checkPhoneSources } from "./_phoneSourceRuntime.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  addCustomAvatarImage,
  assistantAvatarStore,
  removeCustomAvatarImage,
  resolveCustomAvatarDataUrl,
  setAssistantAvatarId,
} from "../src/lib/assistantAvatarStore";
import {
  countTrackedLostFromKey,
  selectInterruptedWorkingKey,
  selectTrackedLostKey,
  type RestoreCacheState,
} from "../src/lib/recoveryFilter";

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");

describe("v0.3.33 companion 1:1 avatar picker, silky drawer decoupling, settings cleanup & recovery badge", () => {
  it("sizes top-center stage portrait to airy 58px and replaces cramped rounded picker with square-tile overlay", () => {
    const chooserSrc = readFileSync(resolve(DESKTOP_SRC, "components/AssistantAvatarChooser.tsx"), "utf8");
    const callCss = readFileSync(resolve(DESKTOP_SRC, "styles/assistant-call.css"), "utf8");

    assert.match(chooserSrc, /variant === "stage" \? 58/);
    assert.match(callCss, /\.asst-avatar-stage\.is-stage \.asst-bighead-frame\s*\{\s*width:\s*58px;\s*height:\s*58px;/);
    assert.match(chooserSrc, /data-testid="assistant-avatar-picker-modal"/);
    assert.match(chooserSrc, /data-testid="assistant-avatar-upload-btn"/);
    assert.match(chooserSrc, /asst-companion-grid is-square-tiles/);
    assert.match(callCss, /\.asst-companion-tile\s*\{[\s\S]*border-radius:\s*15px;/);
    assert.match(callCss, /\.asst-avatar-picker-sheet\s*\{[\s\S]*transition:/);
  });

  it("supports uploading, selecting, and removing custom avatar images with strict data-URL validation", () => {
    const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==";
    assert.equal(addCustomAvatarImage("javascript:alert(1)"), null);
    assert.equal(addCustomAvatarImage("https://evil.example/x.png"), null);

    const added = addCustomAvatarImage(validPng);
    assert.ok(added);
    assert.equal(assistantAvatarStore.get().avatarId, added.id);
    assert.equal(resolveCustomAvatarDataUrl(added.id), validPng);

    setAssistantAvatarId("xiaoyang-color");
    assert.equal(assistantAvatarStore.get().avatarId, "xiaoyang-color");
    setAssistantAvatarId(added.id);
    assert.equal(assistantAvatarStore.get().avatarId, added.id);

    removeCustomAvatarImage(added.id);
    assert.equal(resolveCustomAvatarDataUrl(added.id), null);
    assert.equal(assistantAvatarStore.get().avatarId, "xiaoyang-color");
  });

  it("keeps both source forms on the phone, tools on the stage and the profile shortcuts reachable", async t => {
    await checkPhoneSources(t, async ({page,click,wait,open}) => {
      for (const type of ["subscription","connection"]) {
        await open(type);
        await click("phone-source-setup-back");
        await wait("phone-source-hub");
        await click("phone-command-back");
        await page.waitFor('!document.querySelector(".ap-screen")');
        await wait("assistant-abilities-space");
      }
      await click("assistant-tools-open-btn");
      await wait("assistant-tools-panel");
      assert.equal(await page.evalJson('!!document.querySelector(".v3-dot-drawer [data-testid=assistant-tools-panel]")'),true);
      await click("assistant-chat-btn");
      await page.waitFor('!document.querySelector(".v3-dot-drawer")');
      if (!await page.evalJson('!!document.querySelector("#assistant-profile")')) await click("assistant-profile-toggle");
      if (!await page.evalJson('Boolean(document.querySelector("#assistant-profile details.rc-tools")?.open)')) await click("dot-utility-toggle");
      for (const id of ["dot-subscriptions-btn","dot-connectors-btn","dot-desktop-notify-toggle"]) await wait(id);
      assert.equal(await page.evalJson('!!document.querySelector(".pk-modal,.pk-dialog")'),false);
    });
    const appCss = readFileSync(resolve(DESKTOP_SRC, "styles/app.css"), "utf8");
    assert.match(appCss, /\.is-centered-dot \.v3-asst-body > :is\(\.v3-dot-card, \.v3-dot-drawer\)\[data-motion="closing"\]/);
  });

  it("removes the confusing 24-session binding wall from ProvidersSection and exposes opt-in setup guide in AssistantSettings", () => {
    const providersSrc = readFileSync(resolve(DESKTOP_SRC, "views/settings/ProvidersSection.tsx"), "utf8");
    const settingsSrc = readFileSync(resolve(DESKTOP_SRC, "views/settings/AssistantSettings.tsx"), "utf8");

    assert.ok(!providersSrc.includes('data-testid="provider-rail-agent-driver"'), "Confusing rail item must be removed");
    assert.ok(!providersSrc.includes("<AgentHarnessDriverPanel />"), "Confusing 24-session binding panel must not render");
    assert.match(settingsSrc, /data-testid="settings-assistant-guide-btn"/);
  });

  it("separates genuinely interrupted working sessions from archived history so topbar does not alarm on idle history", () => {
    const cache: RestoreCacheState = {
      updatedAt: Date.now(),
      byHost: {
        h1: {
          autoResume: true,
          unifloReady: true,
          trackedLostCount: 17,
          interruptedWorkingCount: 0,
          items: [
            {
              id: "archived-1",
              source: "tracked_lost",
              reason: "host_restart",
              harness: "codex",
              lastStatus: "idle",
              lastSeenAt: Date.now() - 3_600_000,
              canResume: true,
            },
          ],
        },
        h2: {
          autoResume: true,
          unifloReady: true,
          trackedLostCount: 3,
          items: [
            {
              id: "working-1",
              source: "tracked_lost",
              reason: "host_restart",
              harness: "omp",
              lastStatus: "working",
              lastSeenAt: Date.now() - 10_000,
              canResume: true,
            },
            {
              id: "idle-2",
              source: "tracked_lost",
              reason: "host_restart",
              harness: "codex",
              lastStatus: "idle",
              lastSeenAt: Date.now() - 60_000,
              canResume: true,
            },
          ],
        },
      },
    };

    const online = new Set(["h1", "h2"]);
    assert.equal(countTrackedLostFromKey(selectTrackedLostKey(cache), online), 20);
    // h1 explicitly reports 0 interrupted working sessions; h2 falls back to counting only lastStatus === "working".
    assert.equal(countTrackedLostFromKey(selectInterruptedWorkingKey(cache), online), 1);
  });
});
