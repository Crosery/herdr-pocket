import {
  ASSISTANT_ONBOARDING_FLOW_VERSION,
  COMMON_ACP_HARNESS_CATALOG,
  formatAcpHarnessLabel,
  formatUserModelDisplayName,
  shouldEnterAssistantOnboarding,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
  type AcpProbeStatus,
  type Agent,
  type AssistantExecutionMode,
  type AssistantOnboardingStepId,
  type Device,
  type ModelRef,
  type UserLifecycleState,
} from "@herdr-pocket/protocol";

export const MOBILE_ONBOARDING_STEPS: readonly AssistantOnboardingStepId[] = [
  "identity",
  "engine",
  "ready",
] as const;

export const MOBILE_ONBOARDING_QUICK_SUGGESTIONS: readonly string[] = [
  "看看现在有哪些任务在跑",
  "帮我熟悉一下我的电脑环境",
  "今天有哪些待办需要跟进",
] as const;

export function mobileOnboardingStepIndex(step: AssistantOnboardingStepId): number {
  const idx = MOBILE_ONBOARDING_STEPS.indexOf(step);
  return idx >= 0 ? idx : 0;
}

export function nextMobileOnboardingStep(step: AssistantOnboardingStepId): AssistantOnboardingStepId {
  if (step === "identity") return "engine";
  if (step === "engine") return "ready";
  return "ready";
}

export function prevMobileOnboardingStep(step: AssistantOnboardingStepId): AssistantOnboardingStepId {
  if (step === "ready") return "engine";
  if (step === "engine") return "identity";
  return "identity";
}

/**
 * Deterministic gate (zero magic timers) for auto-opening the Mobile 3-step Assistant onboarding modal.
 */
export function shouldAutoOpenMobileAssistantOnboarding(params: {
  hydrated: boolean;
  hasServer: boolean;
  lifecycleServerSynced: boolean;
  lifecycle: UserLifecycleState | null;
  lifecycleLegacyFallback: boolean;
  configLoaded: boolean;
  legacyOnboardingCompleted?: boolean;
}): boolean {
  if (!params.hydrated || !params.hasServer) return false;
  if (!params.lifecycleServerSynced) return false;
  if (params.lifecycle) {
    return shouldEnterAssistantOnboarding(params.lifecycle.onboarding, ASSISTANT_ONBOARDING_FLOW_VERSION);
  }
  if (params.lifecycleLegacyFallback) {
    if (!params.configLoaded) return false;
    return params.legacyOnboardingCompleted !== true;
  }
  return false;
}

export function resolveMobileInitialStep(
  lifecycle: UserLifecycleState | null | undefined,
  mode: "auto" | "manual",
): AssistantOnboardingStepId {
  if (mode === "manual") return "identity";
  if (lifecycle?.onboarding.status === "in_progress" && lifecycle.onboarding.lastStep === "engine") {
    return "engine";
  }
  return "identity";
}

export function resolveMobileDefaultMode(params: {
  onlineHostCount: number;
  savedMode?: AssistantExecutionMode;
  apiModelCount: number;
}): AssistantExecutionMode {
  if (params.onlineHostCount === 0 && params.apiModelCount > 0) return "model";
  if (params.savedMode === "model" && params.apiModelCount > 0) return "model";
  return "acp";
}

export function formatMobileEngineDisplayName(params: {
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

export interface MobileMergedAcpHarness {
  id: string;
  label: string;
  shortLabel: string;
  cmdHint: string;
  tagline: string;
  featured: boolean;
  probed: boolean;
  available: boolean;
  version?: string;
  models?: readonly AcpModelOptionView[];
  authRequired?: boolean;
  probeStatus?: AcpProbeStatus;
  probeError?: string;
}

export function mergeMobileAcpHarnesses(
  harnesses: readonly AcpHarnessInfoView[],
): MobileMergedAcpHarness[] {
  const liveById = new Map(harnesses.map((h) => [h.id, h]));
  const hasLive = harnesses.length > 0;
  const merged: MobileMergedAcpHarness[] = COMMON_ACP_HARNESS_CATALOG.map((meta) => {
    const live = liveById.get(meta.id);
    return {
      id: meta.id,
      label: live?.label || meta.label,
      shortLabel: meta.shortLabel,
      cmdHint: meta.cmdHint,
      tagline: meta.tagline,
      featured: Boolean(meta.featured),
      probed: hasLive && Boolean(live),
      available: Boolean(live?.available),
      version: live?.version,
      ...(live?.models?.length ? { models: live.models } : {}),
      ...(live?.authRequired ? { authRequired: true } : {}),
      ...(live?.probeStatus ? { probeStatus: live.probeStatus } : {}),
      ...(live?.probeError ? { probeError: live.probeError } : {}),
    };
  });
  for (const live of harnesses) {
    if (!merged.some((m) => m.id === live.id)) {
      merged.push({
        id: live.id,
        label: live.label || live.id,
        shortLabel: live.label || live.id,
        cmdHint: live.command || live.id,
        tagline: live.command,
        featured: false,
        probed: true,
        available: live.available,
        version: live.version,
        ...(live.models?.length ? { models: live.models } : {}),
        ...(live.authRequired ? { authRequired: true } : {}),
        ...(live.probeStatus ? { probeStatus: live.probeStatus } : {}),
        ...(live.probeError ? { probeError: live.probeError } : {}),
      });
    }
  }
  return merged.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (a.featured !== b.featured) return a.featured ? -1 : 1;
    return 0;
  });
}

export function summarizeMobileEnvironment(
  devices: Readonly<Record<string, Device>>,
  agents: Readonly<Record<string, Agent[]>>,
): { onlineHosts: number; activeAgents: number; summaryText: string } {
  let onlineHosts = 0;
  const onlineIds = new Set<string>();
  for (const d of Object.values(devices)) {
    if (d && d.kind === "host" && d.online) {
      onlineHosts += 1;
      onlineIds.add(d.id);
    }
  }
  let activeAgents = 0;
  for (const [hostId, list] of Object.entries(agents)) {
    if (!onlineIds.has(hostId) || !Array.isArray(list)) continue;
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
