import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  ASSISTANT_ONBOARDING_FLOW_VERSION,
  COMMON_ACP_HARNESS_CATALOG,
  createDefaultUserLifecycleState,
  type AcpHarnessInfoView,
  type AssistantOnboardingStatus,
  type UserLifecycleState,
} from "@herdr-pocket/protocol";
import {
  DEFAULT_ONBOARDING_ASSISTANT_NAME,
  ONBOARDING_STEP_ORDER,
  formatOnboardingEngineDisplayName,
  nextOnboardingStep,
  normalizeOnboardingAssistantName,
  prevOnboardingStep,
  resolveDefaultExecutionMode,
  resolveInitialOnboardingStep,
  summarizeLiveEnvironment,
} from "../src/lib/assistantOnboardingFlow";
import { shouldAutoOpenDesktopAssistantOnboarding } from "../src/lib/assistant";
import { scanBrandText } from "../../../scripts/verify/brand-hygiene-watchdog.mjs";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");

describe("Desktop 3-step Assistant Onboarding v2 state machine, ACP selection, and brand purity", () => {
  test("shouldAutoOpenDesktopAssistantOnboarding is deterministic with zero pre-sync flash and enrolls upgraded legacy users once", () => {
    const base = {
      bootReady: true,
      hasServer: true,
      guideOpen: false,
      lifecycleServerSynced: false,
      lifecycle: null as UserLifecycleState | null,
      lifecycleLegacyFallback: false,
      configLoaded: true,
      legacyOnboardingCompleted: true,
    };

    // Before welcome.lifecycle arrives: NEVER flash popup
    assert.equal(shouldAutoOpenDesktopAssistantOnboarding(base), false);

    // Upgraded existing user: legacy onboardingCompleted=true, but new server lifecycle has completedVersion=0 -> enters once!
    const pendingLifecycle = createDefaultUserLifecycleState();
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        ...base,
        lifecycleServerSynced: true,
        lifecycle: pendingLifecycle,
      }),
      true,
    );

    // Once completed or skipped on server -> NEVER pops up again
    for (const status of ["completed", "skipped"] as const) {
      assert.equal(
        shouldAutoOpenDesktopAssistantOnboarding({
          ...base,
          lifecycleServerSynced: true,
          lifecycle: {
            ...pendingLifecycle,
            onboarding: {
              flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
              completedVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
              status,
              lastStep: "ready",
            },
          },
        }),
        false,
      );
    }

    // Older relay lacking /v1/lifecycle falls back to legacy onboardingCompleted flag
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        ...base,
        lifecycleServerSynced: true,
        lifecycle: null,
        lifecycleLegacyFallback: true,
        configLoaded: true,
        legacyOnboardingCompleted: false,
      }),
      true,
    );
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        ...base,
        lifecycleServerSynced: true,
        lifecycle: null,
        lifecycleLegacyFallback: true,
        configLoaded: true,
        legacyOnboardingCompleted: true,
      }),
      false,
    );

    // Never opens while pairing guide is open or before boot ready
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        ...base,
        guideOpen: true,
        lifecycleServerSynced: true,
        lifecycle: pendingLifecycle,
      }),
      false,
    );
  });

  test("bidirectional step navigation, default mode resolution, name fallback, and live environment summary", () => {
    assert.deepEqual(ONBOARDING_STEP_ORDER, ["identity", "engine", "ready"]);
    assert.equal(nextOnboardingStep("identity"), "engine");
    assert.equal(nextOnboardingStep("engine"), "ready");
    assert.equal(nextOnboardingStep("ready"), "ready");
    assert.equal(prevOnboardingStep("ready"), "engine");
    assert.equal(prevOnboardingStep("engine"), "identity");
    assert.equal(prevOnboardingStep("identity"), "identity");

    // Manual reopen always starts on identity; auto mode resumes engine if left on step 2
    const inProgressEngine: UserLifecycleState = {
      onboarding: { flowVersion: 1, completedVersion: 0, status: "in_progress", lastStep: "engine" },
      announcements: {},
    };
    assert.equal(resolveInitialOnboardingStep(inProgressEngine, "auto"), "engine");
    assert.equal(resolveInitialOnboardingStep(inProgressEngine, "manual"), "identity");

    // Default brain mode: local agent by default; falls back to API model when 0 hosts online and API models exist
    assert.equal(resolveDefaultExecutionMode({ onlineHostCount: 1, apiModelCount: 2 }), "acp");
    assert.equal(resolveDefaultExecutionMode({ onlineHostCount: 0, apiModelCount: 2 }), "model");
    assert.equal(resolveDefaultExecutionMode({ onlineHostCount: 0, apiModelCount: 0 }), "acp");
    assert.equal(resolveDefaultExecutionMode({ onlineHostCount: 2, savedMode: "model", apiModelCount: 1 }), "model");

    // Assistant name fallback and clamping
    assert.equal(normalizeOnboardingAssistantName(""), DEFAULT_ONBOARDING_ASSISTANT_NAME);
    assert.equal(normalizeOnboardingAssistantName("   "), DEFAULT_ONBOARDING_ASSISTANT_NAME);
    assert.equal(normalizeOnboardingAssistantName("  阿柚  "), "阿柚");
    assert.equal([...normalizeOnboardingAssistantName("一二三四五六七八九十一二三四五六七八九十超长")].length, 20);

    // Engine display names never expose internal prefixes like acp: or raw omp/
    const acpName = formatOnboardingEngineDisplayName({
      mode: "acp",
      acpHarness: "claude",
      acpModel: "acp:claude/claude-sonnet-4-6",
    });
    assert.ok(acpName.includes("Claude Code"));
    assert.equal(acpName.includes("acp:"), false);
    assert.equal(acpName.includes("omp/"), false);

    // Environment summary reflects real online hosts and non-shell agents
    const emptyEnv = summarizeLiveEnvironment({}, {});
    assert.equal(emptyEnv.onlineHosts, 0);
    assert.equal(emptyEnv.activeAgents, 0);
    assert.ok(emptyEnv.summaryText.includes("暂无在线电脑"));

    const activeEnv = summarizeLiveEnvironment(
      {
        h1: { id: "h1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 2 },
        h2: { id: "h2", name: "Linux", kind: "host", online: false, createdAt: 1, lastSeenAt: 2 },
      },
      {
        h1: [
          { key: "h1/a1", deviceId: "h1", localId: "a1", source: "hc", status: "working", updatedAt: 2 },
          { key: "h1/sh", deviceId: "h1", localId: "sh", source: "hc", status: "idle", isShell: true, updatedAt: 2 },
        ],
        h2: [
          { key: "h2/a2", deviceId: "h2", localId: "a2", source: "hc", status: "working", updatedAt: 2 },
        ],
      },
    );
    assert.equal(activeEnv.onlineHosts, 1);
    assert.equal(activeEnv.activeAgents, 1);
    assert.equal(activeEnv.summaryText, "已接入 1 台在线电脑，发现 1 个运行中的会话");
  });

  test("AssistantUnifiedModelPopover acpOnly mode renders detected-first local agents, live models, and effort slider without API/sessions tabs", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");
    const harnesses: AcpHarnessInfoView[] = [
      {
        id: "claude",
        label: "Claude Code",
        command: "claude",
        args: [],
        available: true,
        version: "2.1.0",
        supportsModelSelect: true,
        supportsSessionResume: true,
      },
      {
        id: "codex",
        label: "Codex",
        command: "codex",
        args: ["exec"],
        available: true,
        authRequired: true,
        probeError: "auth_required",
        supportsModelSelect: true,
        supportsSessionResume: true,
      },
    ];
    const html = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: true,
        acpOnly: true,
        cfg: null,
        harnesses,
        driverMode: "model",
        activeAgentKey: null,
        selectedAcp: { harness: "claude", model: "claude-sonnet-4-6", effort: "high" },
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
        testId: "onb-acp-unified-picker",
      }),
    );
    assert.ok(html.includes('data-testid="onb-acp-unified-picker"'));
    assert.ok(html.includes('data-testid="assistant-driver-acp-claude"'));
    assert.ok(html.includes('data-testid="assistant-driver-acp-codex"'));
    assert.ok(html.includes("Claude Sonnet 4.6"));
    assert.ok(html.includes('data-testid="ump-effort-high"'));
    assert.equal(html.includes('data-testid="assistant-driver-api-pane-btn"'), false, "acpOnly mode omits API rail icon");
  });

  test("New desktop onboarding source files pass brand-hygiene watchdog with 0 findings and contain zero emojis", () => {
    const emojiRe = /\p{Extended_Pictographic}/u;
    for (const rel of [
      "lib/assistantOnboardingFlow.ts",
      "components/AssistantOnboardingModal.tsx",
    ]) {
      const src = readFileSync(resolve(DESKTOP_SRC, rel), "utf8");
      const findings = scanBrandText(`apps/desktop/src/${rel}`, src);
      assert.deepEqual(findings, [], `Brand hygiene violations in ${rel}: ${JSON.stringify(findings)}`);
      assert.equal(emojiRe.test(src), false, `Emoji found in ${rel}`);
    }
  });

  test("PBT (300 runs): desktop auto-open decision and engine label formatting hold invariants across random inputs", () => {
    const statuses: AssistantOnboardingStatus[] = ["pending", "in_progress", "completed", "skipped"];
    const harnessIds = COMMON_ACP_HARNESS_CATALOG.map((h) => h.id);
    const caseGen = makeGen((rng) => ({
      value: {
        bootReady: rng.bool(),
        hasServer: rng.bool(),
        guideOpen: rng.bool(),
        lifecycleServerSynced: rng.bool(),
        completedVersion: rng.int(0, 3),
        status: rng.pick(statuses),
        harnessId: rng.pick(harnessIds),
        rawModel: rng.pick(["", "claude-sonnet-4-6", "acp:omp/gpt-5.4", "gemini-2.5-pro"]),
      },
      children: () => [],
    }));

    assertProperty(
      caseGen,
      (c) => {
        const lc: UserLifecycleState = {
          onboarding: {
            flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
            completedVersion: c.completedVersion,
            status: c.status,
          },
          announcements: {},
        };
        const shouldOpen = shouldAutoOpenDesktopAssistantOnboarding({
          bootReady: c.bootReady,
          hasServer: c.hasServer,
          guideOpen: c.guideOpen,
          lifecycleServerSynced: c.lifecycleServerSynced,
          lifecycle: lc,
          lifecycleLegacyFallback: false,
          configLoaded: true,
          legacyOnboardingCompleted: true,
        });
        if (!c.bootReady || !c.hasServer || c.guideOpen || !c.lifecycleServerSynced) {
          assert.equal(shouldOpen, false);
        } else if (
          c.completedVersion >= ASSISTANT_ONBOARDING_FLOW_VERSION &&
          (c.status === "completed" || c.status === "skipped")
        ) {
          assert.equal(shouldOpen, false);
        } else {
          assert.equal(shouldOpen, true);
        }

        const label = formatOnboardingEngineDisplayName({
          mode: "acp",
          acpHarness: c.harnessId,
          acpModel: c.rawModel,
        });
        assert.ok(label.length > 0);
        assert.equal(label.includes("acp:"), false);
      },
      { name: "desktop-onboarding-v2-invariants", runs: 300 },
    );
  });
});
