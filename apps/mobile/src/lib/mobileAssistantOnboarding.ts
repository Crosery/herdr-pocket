import {
  ASSISTANT_ONBOARDING_FLOW_VERSION,
  COMMON_ACP_HARNESS_CATALOG,
  MINIMAL_ONBOARDING_STEPS,
  buildAutoFailoverCandidates,
  buildOnboardingEnginePlan,
  formatAcpHarnessLabel,
  formatUserModelDisplayName,
  hasForbiddenOnboardingJargon,
  shouldEnterAssistantOnboarding,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
  type AcpProbeStatus,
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

export const LEGACY_RELAY_ONBOARDING_LOCAL_TOAST =
  "当前中继版本较旧，引导完成状态已保存在本机，建议升级中继";

export const MOBILE_LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY =
  "herdr.mobile.assistantOnboardingDismissedByServer.v1";
const MAX_LOCAL_ONBOARDING_DISMISSED_SERVERS = 64;

export type MobileLocalOnboardingDismissalStatus = "completed" | "skipped";

interface MobileLocalOnboardingDismissalRecord {
  status: MobileLocalOnboardingDismissalStatus;
  flowVersion: number;
  updatedAt: number;
}

interface OnboardingStorageLike {
  getItem: (key: string) => PromiseLike<string | null> | string | null;
  setItem: (key: string, value: string) => PromiseLike<unknown> | unknown;
  removeItem?: (key: string) => PromiseLike<unknown> | unknown;
}

const mobileOnboardingDismissedByServer = new Map<string, MobileLocalOnboardingDismissalRecord>();
const dismissalListeners = new Set<() => void>();
let boundStorage: OnboardingStorageLike | null = null;
let storageHydrated = false;

function normalizeOnboardingServerKey(server?: string | null): string {
  const trimmed = (server ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^mock:|^demo$/i.test(trimmed)) return trimmed.toLowerCase();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.toLowerCase();
}

function notifyDismissalListeners(): void {
  for (const fn of dismissalListeners) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeLocalOnboardingDismissals(listener: () => void): () => void {
  dismissalListeners.add(listener);
  return () => {
    dismissalListeners.delete(listener);
  };
}

function persistMobileDismissals(): void {
  const entries = [...mobileOnboardingDismissedByServer.entries()].slice(-MAX_LOCAL_ONBOARDING_DISMISSED_SERVERS);
  const obj: Record<string, MobileLocalOnboardingDismissalRecord> = {};
  for (const [k, v] of entries) obj[k] = v;
  const serialized = JSON.stringify(obj);
  if (boundStorage) {
    void Promise.resolve(boundStorage.setItem(MOBILE_LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY, serialized)).catch(() => {});
  } else if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(MOBILE_LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY, serialized);
    } catch {
      // ignore storage errors
    }
  }
}

function ingestSerializedDismissals(raw: string | null | undefined): void {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    let changed = false;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const rec = v as { status?: unknown; flowVersion?: unknown; updatedAt?: unknown };
      if (rec.status !== "completed" && rec.status !== "skipped") continue;
      const key = normalizeOnboardingServerKey(k);
      if (!key || mobileOnboardingDismissedByServer.has(key)) continue;
      mobileOnboardingDismissedByServer.set(key, {
        status: rec.status,
        flowVersion:
          typeof rec.flowVersion === "number" && Number.isFinite(rec.flowVersion)
            ? rec.flowVersion
            : ASSISTANT_ONBOARDING_FLOW_VERSION,
        updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now(),
      });
      changed = true;
    }
    if (changed) notifyDismissalListeners();
  } catch {
    // ignore malformed storage payload
  }
}

export function bindLocalOnboardingDismissalStorage(storage: OnboardingStorageLike): void {
  boundStorage = storage;
  if (storageHydrated) return;
  storageHydrated = true;
  void Promise.resolve(storage.getItem(MOBILE_LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY))
    .then((raw) => ingestSerializedDismissals(raw))
    .catch(() => {});
}

export function isLocalAssistantOnboardingDismissed(server?: string | null): boolean {
  const key = normalizeOnboardingServerKey(server);
  if (!key) return false;
  let rec = mobileOnboardingDismissedByServer.get(key);
  if (!rec && !boundStorage && typeof localStorage !== "undefined") {
    try {
      ingestSerializedDismissals(localStorage.getItem(MOBILE_LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY));
      rec = mobileOnboardingDismissedByServer.get(key);
    } catch {
      // ignore
    }
  }
  return Boolean(rec && rec.flowVersion >= ASSISTANT_ONBOARDING_FLOW_VERSION);
}

export function markLocalAssistantOnboardingDismissed(
  server: string | null | undefined,
  status: MobileLocalOnboardingDismissalStatus = "completed",
): void {
  const key = normalizeOnboardingServerKey(server);
  if (!key) return;
  if (!mobileOnboardingDismissedByServer.has(key) && mobileOnboardingDismissedByServer.size >= MAX_LOCAL_ONBOARDING_DISMISSED_SERVERS) {
    const oldest = mobileOnboardingDismissedByServer.keys().next().value;
    if (oldest !== undefined) mobileOnboardingDismissedByServer.delete(oldest);
  }
  mobileOnboardingDismissedByServer.set(key, {
    status,
    flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
    updatedAt: Date.now(),
  });
  persistMobileDismissals();
  notifyDismissalListeners();
}

export function clearLocalAssistantOnboardingDismissed(server?: string | null): void {
  if (server === undefined || server === null) {
    mobileOnboardingDismissedByServer.clear();
    if (boundStorage?.removeItem) {
      void Promise.resolve(boundStorage.removeItem(MOBILE_LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY)).catch(() => {});
    } else if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(MOBILE_LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
    notifyDismissalListeners();
    return;
  }
  const key = normalizeOnboardingServerKey(server);
  if (!key) return;
  mobileOnboardingDismissedByServer.delete(key);
  persistMobileDismissals();
  notifyDismissalListeners();
}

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
 * Returns true strictly when the active Expo Router route is the Assistant tab (`(tabs)/index`),
 * and strictly false on `agents`, `devices`, `settings`, or detail/auth routes.
 */
export function isMobileAssistantTabRoute(
  pathname: string | null | undefined,
  segments: readonly string[] | null | undefined,
): boolean {
  const segs = Array.isArray(segments) ? segments.filter(Boolean) : [];
  if (segs.length > 0) {
    if (segs[0] !== "(tabs)") return false;
    if (segs.length === 1) return true;
    return segs.length === 2 && segs[1] === "index";
  }
  const clean = (pathname ?? "").trim().replace(/\/+$/, "") || "/";
  return clean === "/" || clean === "/index" || clean === "/(tabs)" || clean === "/(tabs)/index";
}

/**
 * Deterministic gate (zero magic timers) for auto-opening the Mobile 3-step Assistant onboarding modal.
 * Never auto-opens outside the Assistant tab (`inAssistantView === false`) or after local dismissal.
 */
export function shouldAutoOpenMobileAssistantOnboarding(params: {
  hydrated: boolean;
  hasServer: boolean;
  lifecycleServerSynced: boolean;
  lifecycle: UserLifecycleState | null;
  lifecycleLegacyFallback: boolean;
  configLoaded: boolean;
  legacyOnboardingCompleted?: boolean;
  server?: string | null;
  inAssistantView?: boolean;
  localDismissed?: boolean;
}): boolean {
  if (!params.hydrated || !params.hasServer) return false;
  if (params.inAssistantView === false || params.localDismissed === true) return false;
  if (!params.lifecycleServerSynced) return false;
  if (params.server && isLocalAssistantOnboardingDismissed(params.server)) return false;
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
  supportsEffort?: boolean;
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
      ...(typeof live?.supportsEffort === "boolean" ? { supportsEffort: live.supportsEffort } : {}),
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
        ...(typeof live.supportsEffort === "boolean" ? { supportsEffort: live.supportsEffort } : {}),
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
