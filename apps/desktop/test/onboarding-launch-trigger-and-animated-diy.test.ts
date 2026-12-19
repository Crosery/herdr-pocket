import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  ASSISTANT_ONBOARDING_FLOW_VERSION,
  LIVE_AVATAR_BACKGROUND_HEX,
  createDefaultLiveAvatarRig,
  createDefaultUserLifecycleState,
  type AssistantOnboardingStatus,
  type UserLifecycleState,
} from "@herdr-pocket/protocol";
import {
  WELCOME_ASSISTANT_HYDRATION_STEPS,
  hydrateAssistantOnWelcome,
  shouldAutoOpenDesktopAssistantOnboarding,
  updateAssistantSettings,
} from "../src/lib/assistant";
import {
  COMPANION_CHARACTERS,
  DEFAULT_ASSISTANT_AVATAR_ID,
  assistantAvatarStore,
  setAssistantAvatarId,
  setLiveAvatarDiyEnabled,
  setLiveAvatarRig,
} from "../src/lib/assistantAvatarStore";
import { DEMO_URL, mockApi } from "../src/lib/mock";
import { settingsStore } from "../src/lib/store";
import { scanBrandText } from "../../../scripts/verify/brand-hygiene-watchdog.mjs";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const DESKTOP_SRC = resolve(DESKTOP_ROOT, "src");

describe("Desktop post-update immediate onboarding launch trigger, eager welcome hydration & animated DIY avatars", () => {
  test("hydrateAssistantOnWelcome eagerly invokes thread, config, and settings even if one loader fails", async () => {
    const called: string[] = [];
    const started = hydrateAssistantOnWelcome({
      thread: async () => {
        called.push("thread");
      },
      config: async () => {
        called.push("config");
        throw new Error("transient config error");
      },
      settings: () => {
        called.push("settings");
        throw new Error("sync failure");
      },
    });

    assert.deepEqual(started, [...WELCOME_ASSISTANT_HYDRATION_STEPS]);
    assert.deepEqual(called, ["thread", "config", "settings"]);
  });

  test("Desktop relay welcome, mock connect, DesktopShell warm-up, and ShellSidebar badge wire eager boot hydration", () => {
    const relaySrc = readFileSync(resolve(DESKTOP_SRC, "lib/relay.ts"), "utf8");
    const shellSrc = readFileSync(resolve(DESKTOP_SRC, "shell/DesktopShell.tsx"), "utf8");
    const sidebarSrc = readFileSync(resolve(DESKTOP_SRC, "shell/ShellSidebar.tsx"), "utf8");

    assert.match(relaySrc, /case "welcome":[\s\S]*?applyServerLifecycleState\(f\.lifecycle\)/);
    assert.match(relaySrc, /case "welcome":[\s\S]*?hydrateAssistantOnWelcome\?\.\(\)/);
    assert.match(relaySrc, /mockApi\.connect\(\);[\s\S]*?hydrateAssistantOnWelcome\?\.\(\)/);
    assert.match(shellSrc, /loadAssistant\(\)/);
    assert.match(shellSrc, /loadAssistantConfig\(\)/);
    assert.match(shellSrc, /loadAssistantSettings\(\)/);
    assert.match(sidebarSrc, /action\?\.state === "pending"/);
  });

  test("Legacy-relay fallback triggers onboarding immediately once welcome hydrates config on the work tab", () => {
    const legacyBase = {
      bootReady: true,
      hasServer: true,
      guideOpen: false,
      lifecycleServerSynced: true,
      lifecycle: null as UserLifecycleState | null,
      lifecycleLegacyFallback: true,
    };

    // Before config loads, gate waits cleanly.
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        ...legacyBase,
        configLoaded: false,
        legacyOnboardingCompleted: undefined,
      }),
      false,
    );

    // Immediately after welcome hydrates config on the work tab (without clicking Assistant), opens if incomplete.
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        ...legacyBase,
        configLoaded: true,
        legacyOnboardingCompleted: false,
      }),
      true,
    );

    // Never re-opens once legacy relay marks onboardingCompleted=true.
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        ...legacyBase,
        configLoaded: true,
        legacyOnboardingCompleted: true,
      }),
      false,
    );
  });

  test("Onboarding Step 1 renders animated companions (never staticOnly) and optional DIY dynamic avatar opt-in", async () => {
    const onbSrc = readFileSync(resolve(DESKTOP_SRC, "components/AssistantOnboardingModal.tsx"), "utf8");
    assert.equal(/staticOnly:\s*true/.test(onbSrc), false, "Onboarding must NEVER force staticOnly: true posters");
    assert.match(onbSrc, /resolveCompanionMoodMotionVideo\(/);
    assert.match(onbSrc, /data-testid="onboarding-live-avatar-diy-toggle"/);
    assert.match(onbSrc, /updateAssistantSettings\(/);
    assert.match(onbSrc, /applyAssistantOnboarding\(/);

    const { OnboardingAnimatedCompanion } = await import("../src/components/AssistantOnboardingModal.tsx");
    const { LiveAvatarCanvas } = await import("../src/components/LiveAvatarCanvas.tsx");

    // 1. All 6 built-in companion avatars render animated living companion media + motion <video> (never staticOnly).
    for (const char of COMPANION_CHARACTERS.slice(0, 6)) {
      const html = renderToStaticMarkup(
        createElement(OnboardingAnimatedCompanion, {
          characterId: char.id,
          mood: "greeting",
          size: 88,
          alt: char.tagline,
          testId: `onb-avatar-anim-${char.id}`,
        }),
      );
      assert.match(html, new RegExp(`data-testid="onb-avatar-anim-${char.id}"`));
      assert.match(html, /data-animated-companion="true"/);
      assert.match(html, /is-living-anim/);
      assert.match(html, /<video[^>]*v3-asst-onb-living-video/);
    }

    // 2. DIY opt-in controls & all 3 pure-white #FFFFFF live presets are wired inside Step 1 and render LiveAvatarCanvas.
    assert.match(onbSrc, /开启动态形象工坊（纯白底 2\.5D 动态形象，实验性）/);
    assert.match(onbSrc, /data-testid="onboarding-live-avatar-presets"/);
    assert.match(onbSrc, /data-testid="onb-open-live-avatar-studio-btn"/);
    assert.match(onbSrc, /testId="onb-live-avatar-hero"/);
    assert.match(onbSrc, /LIVE_AVATAR_BACKGROUND_HEX/);
    for (const presetId of ["cloud-lamb", "snow-fox", "star-cat"] as const) {
      const rig = createDefaultLiveAvatarRig(presetId);
      const canvasHtml = renderToStaticMarkup(
        createElement(LiveAvatarCanvas, {
          rig,
          size: 50,
          mood: "greeting",
          interactive: true,
          shape: "rounded",
          testId: `onb-live-preset-canvas-${presetId}`,
        }),
      );
      assert.match(canvasHtml, new RegExp(`data-testid="onb-live-preset-canvas-${presetId}"`));
      assert.match(canvasHtml, new RegExp(LIVE_AVATAR_BACKGROUND_HEX, "i"));
    }

    // Reset avatar store to default OFF after test
    setLiveAvatarDiyEnabled(false, { fromRemote: true });
    setLiveAvatarRig(null, { fromRemote: true });
    setAssistantAvatarId(DEFAULT_ASSISTANT_AVATAR_ID, { fromRemote: true });
  });

  test("updateAssistantSettings syncs liveAvatarDiyEnabled + liveAvatarRig into assistantAvatarStore immediately", async () => {
    settingsStore.set({ server: DEMO_URL });
    setLiveAvatarDiyEnabled(false, { fromRemote: true });
    setLiveAvatarRig(null, { fromRemote: true });

    const starCatRig = createDefaultLiveAvatarRig("star-cat");
    const saved = await updateAssistantSettings({
      liveAvatarDiyEnabled: true,
      liveAvatarRig: starCatRig,
      avatarId: starCatRig.id,
    });
    assert.equal(saved.liveAvatarDiyEnabled, true);
    assert.equal(saved.liveAvatarRig?.presetId, "star-cat");
    assert.equal(assistantAvatarStore.get().liveAvatarDiyEnabled, true);
    assert.equal(assistantAvatarStore.get().liveAvatarRig?.presetId, "star-cat");
    assert.equal(assistantAvatarStore.get().avatarId, starCatRig.id);

    // Turning OFF restores classic built-in companion cleanly
    await updateAssistantSettings({
      liveAvatarDiyEnabled: false,
      avatarId: DEFAULT_ASSISTANT_AVATAR_ID,
    });
    assert.equal(assistantAvatarStore.get().liveAvatarDiyEnabled, false);
    assert.equal(assistantAvatarStore.get().avatarId, DEFAULT_ASSISTANT_AVATAR_ID);
    void mockApi;
  });

  test("Brand purity, zero emojis, zero :has(, and existing 6 companion assets remain untouched & valid", () => {
    const emojiRe = /\p{Extended_Pictographic}/u;
    const files = [
      "components/AssistantOnboardingModal.tsx",
      "lib/assistant.ts",
      "lib/relay.ts",
      "styles/assistant-call.css",
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(DESKTOP_SRC, rel), "utf8");
      const findings = scanBrandText(src, `apps/desktop/src/${rel}`);
      assert.equal(findings.length, 0, `Brand hygiene finding in ${rel}: ${JSON.stringify(findings)}`);
    }
    const onbSrc = readFileSync(resolve(DESKTOP_SRC, "components/AssistantOnboardingModal.tsx"), "utf8");
    const cssSrc = readFileSync(resolve(DESKTOP_SRC, "styles/assistant-call.css"), "utf8");
    assert.equal(emojiRe.test(onbSrc), false, "Onboarding modal must contain zero emojis");
    assert.equal(cssSrc.includes(":has("), false, "CSS must never use :has(");

    // Existing 6 built-in companion preview assets exist with unique non-empty SHA-256 digests
    const digests = new Set<string>();
    for (const char of COMPANION_CHARACTERS.slice(0, 6)) {
      const fullPath = resolve(DESKTOP_ROOT, "public/assets", char.previewAsset);
      assert.ok(existsSync(fullPath), `Missing built-in companion asset: ${char.previewAsset}`);
      const bytes = readFileSync(fullPath);
      assert.ok(bytes.length > 0);
      digests.add(createHash("sha256").update(bytes).digest("hex"));
    }
    assert.equal(digests.size, 6, "All 6 existing companion avatars must remain distinct and intact");
  });

  test("PBT (200 runs): desktop auto-open decision never re-opens after completion/skip and always triggers on pending welcome", () => {
    const statuses: AssistantOnboardingStatus[] = ["pending", "in_progress", "completed", "skipped"];
    const gen = makeGen((rng) => ({
      value: {
        bootReady: rng.bool(),
        hasServer: rng.bool(),
        guideOpen: rng.bool(),
        lifecycleServerSynced: rng.bool(),
        status: rng.pick(statuses),
        completedVersion: rng.int(0, ASSISTANT_ONBOARDING_FLOW_VERSION + 2),
        legacyCompleted: rng.bool(),
      },
      children: () => [],
    }));

    assertProperty(gen, (sample) => {
      const lc: UserLifecycleState = {
        ...createDefaultUserLifecycleState(),
        onboarding: {
          flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
          completedVersion: sample.completedVersion,
          status: sample.status,
        },
      };
      const opens = shouldAutoOpenDesktopAssistantOnboarding({
        bootReady: sample.bootReady,
        hasServer: sample.hasServer,
        guideOpen: sample.guideOpen,
        lifecycleServerSynced: sample.lifecycleServerSynced,
        lifecycle: lc,
        lifecycleLegacyFallback: false,
        configLoaded: true,
        legacyOnboardingCompleted: sample.legacyCompleted,
      });

      const settled =
        sample.completedVersion >= ASSISTANT_ONBOARDING_FLOW_VERSION &&
        (sample.status === "completed" || sample.status === "skipped");

      if (!sample.bootReady || !sample.hasServer || sample.guideOpen || !sample.lifecycleServerSynced) {
        assert.equal(opens, false);
      } else if (settled) {
        assert.equal(opens, false, "Settled onboarding must never auto-open again");
      } else {
        assert.equal(opens, true, "Unsettled onboarding must auto-open immediately on welcome");
      }
    }, { runs: 200, seed: 20261219 });
  });
});
