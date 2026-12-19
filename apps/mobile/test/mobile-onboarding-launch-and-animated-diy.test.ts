import assert from "node:assert/strict";
import test from "node:test";
import type { UserLifecycleState } from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}
interface NodeFsApi {
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const modSpec = "node:module";
const fsSpec = "node:fs";
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const nodeFs = (await import(fsSpec)) as NodeFsApi;
const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: protoUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { ASSISTANT_ONBOARDING_FLOW_VERSION, createDefaultUserLifecycleState } = (await import(
  "@herdr-pocket/protocol"
)) as typeof import("@herdr-pocket/protocol");
const { shouldAutoOpenMobileAssistantOnboarding } = (await import(
  "../src/lib/mobileAssistantOnboarding.ts"
)) as typeof import("../src/lib/mobileAssistantOnboarding.ts");
const brandWatchdogUrl = new URL("../../../scripts/verify/brand-hygiene-watchdog.mjs", import.meta.url).href;
const { scanBrandText } = (await import(brandWatchdogUrl)) as {
  scanBrandText: (src: string, filePath: string) => unknown[];
};

const readMobileSrc = (rel: string): string =>
  nodeFs.readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");

test("Mobile welcome eagerly hydrates assistant thread, config, and settings before clicking Assistant tab", () => {
  const relaySrc = readMobileSrc("lib/relay.ts");
  const assistantSrc = readMobileSrc("lib/assistant.ts");
  const tabsLayoutSrc = readMobileSrc("app/(tabs)/_layout.tsx");

  assert.match(
    assistantSrc,
    /export const MOBILE_WELCOME_ASSISTANT_HYDRATION_STEPS = \["thread", "config", "settings"\] as const/,
  );
  assert.match(assistantSrc, /export function hydrateMobileAssistantOnWelcome\(/);
  assert.match(relaySrc, /case "welcome":[\s\S]*?applyMobileLifecycleState\(f\.lifecycle\)/);
  assert.match(relaySrc, /case "welcome":[\s\S]*?hydrateMobileAssistantOnWelcome\?\.\(\)/);
  assert.match(relaySrc, /if \(isMockServer\(server\)\)[\s\S]*?hydrateMobileAssistantOnWelcome\?\.\(\)/);
  assert.match(tabsLayoutSrc, /<MobileAssistantOnboardingModal\s*\/>/);

  // Auto-open triggers immediately on welcome even on non-assistant tabs, and stops once completed/skipped.
  const pendingLifecycle: UserLifecycleState = createDefaultUserLifecycleState();
  assert.equal(
    shouldAutoOpenMobileAssistantOnboarding({
      hydrated: true,
      hasServer: true,
      lifecycleServerSynced: true,
      lifecycle: pendingLifecycle,
      lifecycleLegacyFallback: false,
      configLoaded: false,
      legacyOnboardingCompleted: true,
    }),
    true,
  );
  assert.equal(
    shouldAutoOpenMobileAssistantOnboarding({
      hydrated: true,
      hasServer: true,
      lifecycleServerSynced: true,
      lifecycle: {
        ...pendingLifecycle,
        onboarding: {
          flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
          completedVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
          status: "completed",
        },
      },
      lifecycleLegacyFallback: false,
      configLoaded: true,
      legacyOnboardingCompleted: true,
    }),
    false,
  );
  // Legacy relay fallback opens immediately as soon as welcome hydrates config.
  assert.equal(
    shouldAutoOpenMobileAssistantOnboarding({
      hydrated: true,
      hasServer: true,
      lifecycleServerSynced: true,
      lifecycle: null,
      lifecycleLegacyFallback: true,
      configLoaded: true,
      legacyOnboardingCompleted: false,
    }),
    true,
  );
});

test("Mobile onboarding Step 1 uses animated MobileLivingCompanion + LiveDynamicAvatar (zero static posters) and optional DIY Toggle", () => {
  const onbSrc = readMobileSrc("components/MobileAssistantOnboardingModal.tsx");
  const companionSrc = readMobileSrc("components/MobileLivingCompanion.tsx");
  const cfgSrc = readMobileSrc("lib/assistantConfig.ts");

  assert.equal(
    onbSrc.includes("resolveMobileCompanionStaticPoster"),
    false,
    "MobileAssistantOnboardingModal must replace static poster helper with animated components",
  );
  assert.match(onbSrc, /<MobileLivingCompanion[\s\S]*?pauseWhenIdle=\{false\}/);
  assert.match(onbSrc, /<LiveDynamicAvatar[\s\S]*?rig=\{liveRigDraft\}/);
  assert.match(onbSrc, /动态形象工坊（实验性）/);
  assert.match(onbSrc, /<Toggle[\s\S]*?value=\{liveDiyEnabled\}/);
  assert.match(onbSrc, /MOBILE_LIVE_AVATAR_PRESET_LIST\.map\(/);
  assert.match(onbSrc, /<LiveAvatarDiySheet/);
  assert.match(onbSrc, /liveAvatarDiyEnabled:\s*liveDiyEnabled/);
  assert.match(onbSrc, /pushGlobalAppearanceSettings\(/);

  // MobileLivingCompanion supports per-tile characterId override for onboarding animation
  assert.match(companionSrc, /characterId\?: MobileCompanionCharacterId/);
  assert.match(companionSrc, /ignoreLiveRig\?: boolean/);

  // Mobile assistantConfig applyAssistantOnboarding propagates liveAvatarDiyEnabled + liveAvatarRig cleanly
  assert.match(cfgSrc, /liveAvatarDiyEnabled:\s*payload\.liveAvatarDiyEnabled/);
  assert.match(cfgSrc, /liveAvatarRig:\s*payload\.liveAvatarRig/);
});

test("Modified Mobile onboarding files pass brand purity watchdog with 0 findings and contain zero emojis", () => {
  const emojiRe = /\p{Extended_Pictographic}/u;
  const files = [
    "components/MobileAssistantOnboardingModal.tsx",
    "components/MobileLivingCompanion.tsx",
    "lib/assistant.ts",
    "lib/assistantConfig.ts",
    "lib/relay.ts",
  ];
  for (const rel of files) {
    const src = readMobileSrc(rel);
    const findings = scanBrandText(src, `apps/mobile/src/${rel}`);
    assert.equal(findings.length, 0, `Brand hygiene finding in ${rel}: ${JSON.stringify(findings)}`);
  }
  const onbSrc = readMobileSrc("components/MobileAssistantOnboardingModal.tsx");
  assert.equal(emojiRe.test(onbSrc), false, "Mobile onboarding modal must contain zero emojis");
});
