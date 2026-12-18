import assert from "node:assert/strict";
import test from "node:test";
import type { AcpHarnessInfoView, UserLifecycleState } from "@herdr-pocket/protocol";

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

const protocol = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const onboarding = await import("../src/lib/mobileAssistantOnboarding.ts");

test("shouldAutoOpenMobileAssistantOnboarding enrolls new & upgraded users once and stays closed after completion/skip", () => {
  const pending = protocol.createDefaultUserLifecycleState();
  assert.equal(
    onboarding.shouldAutoOpenMobileAssistantOnboarding({
      hydrated: false,
      hasServer: true,
      lifecycleServerSynced: true,
      lifecycle: pending,
      lifecycleLegacyFallback: false,
      configLoaded: true,
    }),
    false,
  );
  assert.equal(
    onboarding.shouldAutoOpenMobileAssistantOnboarding({
      hydrated: true,
      hasServer: true,
      lifecycleServerSynced: false,
      lifecycle: null,
      lifecycleLegacyFallback: false,
      configLoaded: true,
    }),
    false,
  );
  assert.equal(
    onboarding.shouldAutoOpenMobileAssistantOnboarding({
      hydrated: true,
      hasServer: true,
      lifecycleServerSynced: true,
      lifecycle: pending,
      lifecycleLegacyFallback: false,
      configLoaded: true,
      legacyOnboardingCompleted: true,
    }),
    true,
  );
  const completed: UserLifecycleState = {
    onboarding: {
      flowVersion: protocol.ASSISTANT_ONBOARDING_FLOW_VERSION,
      completedVersion: protocol.ASSISTANT_ONBOARDING_FLOW_VERSION,
      status: "completed",
      lastStep: "ready",
    },
    announcements: {},
  };
  assert.equal(
    onboarding.shouldAutoOpenMobileAssistantOnboarding({
      hydrated: true,
      hasServer: true,
      lifecycleServerSynced: true,
      lifecycle: completed,
      lifecycleLegacyFallback: false,
      configLoaded: true,
    }),
    false,
  );
  const skipped: UserLifecycleState = {
    onboarding: {
      flowVersion: protocol.ASSISTANT_ONBOARDING_FLOW_VERSION,
      completedVersion: protocol.ASSISTANT_ONBOARDING_FLOW_VERSION,
      status: "skipped",
      lastStep: "identity",
    },
    announcements: {},
  };
  assert.equal(
    onboarding.shouldAutoOpenMobileAssistantOnboarding({
      hydrated: true,
      hasServer: true,
      lifecycleServerSynced: true,
      lifecycle: skipped,
      lifecycleLegacyFallback: false,
      configLoaded: true,
    }),
    false,
  );
});

test("Mobile onboarding steps are bidirectionally reversible and ACP harness merging puts detected harnesses first", () => {
  assert.deepEqual(onboarding.MOBILE_ONBOARDING_STEPS, ["identity", "engine", "ready"]);
  assert.equal(onboarding.nextMobileOnboardingStep("identity"), "engine");
  assert.equal(onboarding.nextMobileOnboardingStep("engine"), "ready");
  assert.equal(onboarding.prevMobileOnboardingStep("ready"), "engine");
  assert.equal(onboarding.prevMobileOnboardingStep("engine"), "identity");

  assert.equal(
    onboarding.resolveMobileInitialStep(
      { onboarding: { flowVersion: 1, completedVersion: 0, status: "in_progress", lastStep: "engine" }, announcements: {} },
      "auto",
    ),
    "engine",
  );
  assert.equal(
    onboarding.resolveMobileInitialStep(
      { onboarding: { flowVersion: 1, completedVersion: 0, status: "in_progress", lastStep: "engine" }, announcements: {} },
      "manual",
    ),
    "identity",
  );

  assert.equal(onboarding.resolveMobileDefaultMode({ onlineHostCount: 0, apiModelCount: 1 }), "model");
  assert.equal(onboarding.resolveMobileDefaultMode({ onlineHostCount: 1, apiModelCount: 1 }), "acp");

  const live: AcpHarnessInfoView[] = [
    {
      id: "goose",
      label: "Goose",
      command: "goose",
      args: ["acp"],
      available: true,
      supportsModelSelect: true,
      supportsSessionResume: false,
    },
    {
      id: "claude",
      label: "Claude Code",
      command: "claude",
      args: [],
      available: false,
      supportsModelSelect: true,
      supportsSessionResume: true,
    },
  ];
  const merged = onboarding.mergeMobileAcpHarnesses(live);
  assert.equal(merged.length, protocol.COMMON_ACP_HARNESS_CATALOG.length);
  assert.equal(merged[0]!.id, "goose", "available harness must sort ahead of unavailable featured harnesses");

  const display = onboarding.formatMobileEngineDisplayName({
    mode: "acp",
    acpHarness: "codex",
    acpModel: "acp:codex/gpt-5.4",
  });
  assert.ok(display.includes("Codex"));
  assert.equal(display.includes("acp:"), false);

  const env = onboarding.summarizeMobileEnvironment(
    { h1: { id: "h1", name: "Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: 2 } },
    {
      h1: [
        {
          key: "h1/a1",
          deviceId: "h1",
          localId: "a1",
          source: "hc",
          harness: "claude",
          isShell: false,
          status: "working",
          updatedAt: 2,
        },
      ],
    },
  );
  assert.equal(env.summaryText, "已接入 1 台在线电脑，发现 1 个运行中的会话");

  const emojiRe = /\p{Extended_Pictographic}/u;
  for (const rel of [
    "../src/lib/mobileAssistantOnboarding.ts",
    "../src/components/MobileAssistantOnboardingModal.tsx",
    "../src/app/assistant-config/models.tsx",
  ]) {
    const src = nodeFs.readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.equal(emojiRe.test(src), false, `Emoji found in ${rel}`);
  }
});
