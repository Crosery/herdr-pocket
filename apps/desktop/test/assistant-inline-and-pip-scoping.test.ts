import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assistantOnboardingModalStore, closeAssistantOnboardingModal, openAssistantOnboardingModal } from "../src/lib/assistant.ts";
import { ASSISTANT_CU_AGENT_KEY, selectFloatingAiBrowserItems } from "../src/lib/aiBrowserPip.ts";
import {
  autoResumeStore,
  isAgentAutoResumeEnabled,
  setAgentAutoResumeEnabled,
  setAutoWakeSleepingOnOpen,
  setDefaultAutoResumeEnabled,
} from "../src/lib/autoResume.ts";

describe("Strict per-instance AI Browser + OpenCU floating PiP scoping (zero assistant leakage)", () => {
  test("Assistant-owned AI Browser NEVER leaks into terminal workspace tabs (working OR handoff OR empty scope)", () => {
    const assistantAiBrowserWorking = {
      id: "ptl-aib-ai-1",
      hostId: "host-a",
      agentKey: ASSISTANT_CU_AGENT_KEY,
      kind: "browser",
      title: "X",
      url: "https://x.com/home",
      canInteract: true,
      aiBrowserSpaceId: "ai-1",
      aiBrowserOwnership: "agentWorking",
      createdAt: 1000,
      updatedAt: 2000,
    };
    const assistantAiBrowserHandoff = {
      ...assistantAiBrowserWorking,
      id: "ptl-aib-ai-2",
      aiBrowserSpaceId: "ai-2",
      aiBrowserOwnership: "agentHandoff",
      updatedAt: 2100,
    };
    const terminalAgentAiBrowser = {
      id: "ptl-aib-ai-9",
      hostId: "host-a",
      agentKey: "host-a/hc:t4kr",
      kind: "browser",
      title: "Docs",
      url: "https://example.com",
      canInteract: true,
      aiBrowserSpaceId: "ai-9",
      aiBrowserOwnership: "agentWorking",
      createdAt: 1000,
      updatedAt: 2200,
    };

    // 1) Viewing terminal tab host-a/hc:t4kr -> sees ONLY its own ai-9, NEVER assistant's ai-1 or ai-2
    const onT4kr = selectFloatingAiBrowserItems({
      portalItems: [assistantAiBrowserWorking, assistantAiBrowserHandoff, terminalAgentAiBrowser],
      activeTab: { id: "tab-t4kr", kind: "agent", agentKey: "host-a/hc:t4kr" },
      visibleLeaves: [{ id: "leaf-1", content: { kind: "agent", agentKey: "host-a/hc:t4kr" } }],
    });
    assert.deepEqual(
      onT4kr.items.map((x) => x.id),
      ["ptl-aib-ai-9"],
      "Terminal workspace tab must NEVER render __assistant__ AI browser (working or handoff)",
    );

    // 2) Viewing another terminal tab host-a/hc:t500 -> sees NEITHER assistant's nor t4kr's working browser
    const onT500 = selectFloatingAiBrowserItems({
      portalItems: [assistantAiBrowserWorking, assistantAiBrowserHandoff, terminalAgentAiBrowser],
      activeTab: { id: "tab-t500", kind: "agent", agentKey: "host-a/hc:t500" },
      visibleLeaves: [{ id: "leaf-2", content: { kind: "agent", agentKey: "host-a/hc:t500" } }],
    });
    assert.deepEqual(onT500.items.map((x) => x.id), []);

    // 3) Viewing empty / non-agent workspace tab (activeAgentKeys empty) -> STILL never leaks __assistant__!
    const onEmptyWork = selectFloatingAiBrowserItems({
      portalItems: [assistantAiBrowserWorking, assistantAiBrowserHandoff],
      activeTab: { id: "tab-home", kind: "tasks" },
      visibleLeaves: [],
    });
    assert.deepEqual(
      onEmptyWork.items.map((x) => x.id),
      [],
      "Workspace without active agent keys must STILL never render __assistant__ portals",
    );

    // 4) Inside PureAssistantStage (scopeAgentKeys=["__assistant__"], strictScopeOnly=true) -> sees ONLY assistant portals!
    const onAssistant = selectFloatingAiBrowserItems({
      portalItems: [assistantAiBrowserWorking, assistantAiBrowserHandoff, terminalAgentAiBrowser],
      activeAgentKeys: [ASSISTANT_CU_AGENT_KEY],
      strictScopeOnly: true,
    });
    assert.deepEqual(
      onAssistant.items.map((x) => x.id).sort(),
      ["ptl-aib-ai-1", "ptl-aib-ai-2"],
      "Assistant stage must surface its own AI browser portals and exclude terminal agents' portals",
    );
  });
});

describe("Default-ON autoResume + Orca autoWakeSleepingOnOpen preferences", () => {
  test("autoResume defaults to ON for new agents while respecting explicit per-agent OFF override", () => {
    setDefaultAutoResumeEnabled(true);
    setAutoWakeSleepingOnOpen(true);

    assert.equal(autoResumeStore.get().defaultEnabled, true);
    assert.equal(autoResumeStore.get().autoWakeSleepingOnOpen, true);
    assert.equal(isAgentAutoResumeEnabled("host-a/hc:brand-new-agent"), true);

    setAgentAutoResumeEnabled("host-a/hc:brand-new-agent", false);
    assert.equal(isAgentAutoResumeEnabled("host-a/hc:brand-new-agent"), false);
    assert.equal(isAgentAutoResumeEnabled("host-a/hc:another-agent"), true);

    setDefaultAutoResumeEnabled(false);
    assert.equal(isAgentAutoResumeEnabled("host-a/hc:another-agent"), false);

    // Restore clean defaults
    setDefaultAutoResumeEnabled(true);
    setAgentAutoResumeEnabled("host-a/hc:brand-new-agent", true);
  });
});

describe("Inline Assistant spaces, Codex Dot companion card, and opt-in-only onboarding invariants", () => {
  test("PureAssistantStage renders inline spaces without modal popup for config and keeps onboarding opt-in", () => {
    const desktopSrc = join(import.meta.dirname, "..", "src");
    const stage = readFileSync(join(desktopSrc, "components", "PureAssistantStage.tsx"), "utf8");
    const inlineWs = readFileSync(join(desktopSrc, "components", "AssistantInlineWorkspace.tsx"), "utf8");

    assert.match(stage, /useState<AssistantSpaceId>\("chat"\)/, "Default space must be chat");
    assert.equal(assistantOnboardingModalStore.get().manualOpen, false, "Manual onboarding must start closed");
    assert.match(stage, /data-testid="assistant-onboarding-trigger-btn"\s+onClick=\{\(\) => choose\(\(\) => openAssistantOnboardingModal\(\)\)\}/,
      "The opt-in menu action must open the real onboarding state");
    assert.match(stage, /onClick=\{\(\) => selectSpace\("onboarding"\)\}/, "Inline onboarding must require user activation");
    try {
      openAssistantOnboardingModal();
      assert.equal(assistantOnboardingModalStore.get().manualOpen, true);
    } finally {
      closeAssistantOnboardingModal();
    }
    assert.equal(assistantOnboardingModalStore.get().manualOpen, false, "Dismissing returns to the closed state");
    assert.match(stage, /AssistantDotCompanionCard/, "Must render Codex Dot-inspired floating companion card");
    assert.match(stage, /AssistantInlineConfigSpace/, "Settings must render inline inside Assistant space (no modal)");
    assert.match(stage, /AssistantInlineMemoriesSpace/, "Memories must render inline inside Assistant space");
    assert.match(stage, /AssistantAutomationSpace/, "Dynamic schedules & connectors must render inline");
    assert.doesNotMatch(
      stage,
      /data-testid="assistant-inline-config-btn"[\s\S]{0,300}openSettingsFrame/,
      "Top-right config button in PureAssistantStage must switch inline space instead of opening Settings modal",
    );
    assert.match(inlineWs, /daily_memory_digest/, "Must include Orca daily memory digest preset");
    assert.match(inlineWs, /assistant-mode-acp-btn/, "Must expose Orca-style ACP Agent Harness mode switch");
  });
});
