import {
  MINIMAL_ONBOARDING_STEPS,
  buildAutoFailoverCandidates,
  buildOnboardingEnginePlan,
  formatAcpHarnessLabel,
  formatUserModelDisplayName,
  hasForbiddenOnboardingJargon,
  type Agent,
  type AssistantExecutionMode,
  type AssistantOnboardingStepId,
  type Device,
  type ModelRef,
  type OnboardingEngineChoice,
  type OnboardingEnginePlan,
  type UserLifecycleState,
} from "@herdr-pocket/protocol";

export {
  MINIMAL_ONBOARDING_STEPS,
  buildAutoFailoverCandidates,
  buildOnboardingEnginePlan,
  hasForbiddenOnboardingJargon,
  type OnboardingEngineChoice,
  type OnboardingEnginePlan,
};

export const ONBOARDING_STEP_ORDER: readonly AssistantOnboardingStepId[] = [
  "identity",
  "engine",
  "ready",
] as const;

export const DEFAULT_ONBOARDING_ASSISTANT_NAME = "小羊";
export const MAX_ONBOARDING_ASSISTANT_NAME_LEN = 20;

export const ONBOARDING_QUICK_SUGGESTIONS: readonly string[] = [
  "看看现在有哪些任务在跑",
  "帮我熟悉一下我的电脑环境",
  "今天有哪些待办需要跟进",
] as const;

export function onboardingStepIndex(step: AssistantOnboardingStepId): number {
  const idx = ONBOARDING_STEP_ORDER.indexOf(step);
  return idx >= 0 ? idx : 0;
}

export function nextOnboardingStep(step: AssistantOnboardingStepId): AssistantOnboardingStepId {
  if (step === "identity") return "engine";
  if (step === "engine") return "ready";
  return "ready";
}

export function prevOnboardingStep(step: AssistantOnboardingStepId): AssistantOnboardingStepId {
  if (step === "ready") return "engine";
  if (step === "engine") return "identity";
  return "identity";
}

/**
 * Determines which step to open on entry.
 * Manual reopen always begins cleanly at step 1 (`identity`).
 * Auto-entry resumes `engine` if the user left halfway on step 2, otherwise begins at `identity`.
 */
export function resolveInitialOnboardingStep(
  lifecycle: UserLifecycleState | null | undefined,
  mode: "auto" | "manual",
): AssistantOnboardingStepId {
  if (mode === "manual") return "identity";
  if (lifecycle?.onboarding.status === "in_progress" && lifecycle.onboarding.lastStep === "engine") {
    return "engine";
  }
  return "identity";
}

/**
 * Chooses the default brain tab in Step 2:
 * defaults to local agent (`acp`); switches to `model` only when zero hosts are online
 * and at least one cloud API model is already set up (or explicitly saved as `model`).
 */
export function resolveDefaultExecutionMode(params: {
  onlineHostCount: number;
  savedMode?: AssistantExecutionMode;
  apiModelCount: number;
}): AssistantExecutionMode {
  if (params.onlineHostCount === 0 && params.apiModelCount > 0) {
    return "model";
  }
  if (params.savedMode === "model" && params.apiModelCount > 0) {
    return "model";
  }
  return "acp";
}

export function normalizeOnboardingAssistantName(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/\s+/g, " ");
  if (!trimmed) return DEFAULT_ONBOARDING_ASSISTANT_NAME;
  return [...trimmed].slice(0, MAX_ONBOARDING_ASSISTANT_NAME_LEN).join("");
}

export function formatOnboardingEngineDisplayName(params: {
  mode: AssistantExecutionMode;
  acpHarness: string;
  acpModel?: string;
  apiModel?: ModelRef | null;
}): string {
  if (params.mode === "acp") {
    const harnessLabel = formatAcpHarnessLabel(params.acpHarness || "claude");
    const cleanModel = params.acpModel?.trim()
      ? formatUserModelDisplayName(params.acpModel, { harnessId: params.acpHarness || "claude" })
      : "";
    return cleanModel && cleanModel !== harnessLabel ? `${harnessLabel} · ${cleanModel}` : harnessLabel;
  }
  if (params.apiModel?.model) {
    return formatUserModelDisplayName(params.apiModel.model);
  }
  return "云端 API 模型";
}

export interface LiveEnvironmentSummary {
  onlineHosts: number;
  activeAgents: number;
  summaryText: string;
}

export function summarizeLiveEnvironment(
  devices: Readonly<Record<string, Device>>,
  agents: Readonly<Record<string, Agent[]>>,
): LiveEnvironmentSummary {
  let onlineHosts = 0;
  const onlineHostIds = new Set<string>();
  for (const d of Object.values(devices)) {
    if (d && d.kind === "host" && d.online) {
      onlineHosts += 1;
      onlineHostIds.add(d.id);
    }
  }
  let activeAgents = 0;
  for (const [hostId, list] of Object.entries(agents)) {
    if (!onlineHostIds.has(hostId) || !Array.isArray(list)) continue;
    for (const a of list) {
      if (a && !a.isShell && !a.exitedToShell) {
        activeAgents += 1;
      }
    }
  }
  const summaryText =
    onlineHosts > 0
      ? activeAgents > 0
        ? `已接入 ${onlineHosts} 台在线电脑，发现 ${activeAgents} 个运行中的会话`
        : `已接入 ${onlineHosts} 台在线电脑，暂未发现运行中的会话`
      : "当前暂无在线电脑，连接后将自动同步";
  return { onlineHosts, activeAgents, summaryText };
}

/** Independent of the two setup steps and their persisted completion flag. */
export type CompanionTourStep = "open" | "switch" | "receipt" | "partner" | "sources" | "dress";

export function companionTourSteps(available: {
  teammate: boolean;
  activity: boolean;
  partner: boolean;
}): CompanionTourStep[] {
  const steps: CompanionTourStep[] = ["open"];
  if (available.teammate) steps.push("switch");
  if (available.activity) steps.push("receipt");
  if (available.partner) steps.push("partner");
  steps.push("sources", "dress");
  return steps;
}
