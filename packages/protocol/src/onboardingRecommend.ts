/**
 * Silent onboarding engine recommendation & Auto-failover candidate resolution.
 *
 * Ranks ready local engines silently using local historical usage signals and live
 * availability probes, without exposing raw counters or internal engineering terms
 * in user-facing copy.
 */
import {
  formatAcpHarnessLabel,
  formatUserModelDisplayName,
  getCommonAcpHarnessEntry,
} from "./acpCatalog.ts";
import { canonicalUnifloHarnessId } from "./harnessRegistry.ts";
import type { AcpFallbackCandidate } from "./acpPrompt.ts";
import type {
  AcpHarnessInfoView,
  AssistantAcpConfig,
  AssistantExecutionMode,
  ModelRef,
  ProviderView,
} from "./providerContracts.ts";
import type { Agent } from "./agentIdentity.ts";
import type { AssistantOnboardingStepId } from "./assistantConfiguration.ts";

/** Two-step minimal onboarding order: Engine + Auto failover first, then Avatar & Name. */
export const MINIMAL_ONBOARDING_STEPS: readonly AssistantOnboardingStepId[] = [
  "engine",
  "identity",
] as const;

/** Maximum number of ready backup local engines chained automatically when Auto failover is ON. */
export const MAX_AUTO_FAILOVER_CANDIDATES = 3;

/** Bounded recent session sample size scanned silently on hostd to infer preferred local engine. */
export const SILENT_USAGE_SAMPLE_LIMIT = 120;

/** Bounded wait (ms) for optional local session history lookup so discovery never stalls. */
export const SILENT_USAGE_SAMPLE_TIMEOUT_MS = 800;

/**
 * Pattern detecting internal engineering terms or raw usage counters that must NEVER
 * leak into user-facing onboarding UI copy.
 */
export const FORBIDDEN_ONBOARDING_JARGON_RE =
  /\b(?:uniflo|acp|harness|fallback)\b|\d+\s*次|已按频次|按使用频次|调用频次/i;

export interface OnboardingUsageSample {
  harness?: string | null;
  updatedAt?: number;
}

export interface OnboardingEngineChoice {
  /** Stable unique choice key (`local:<harnessId>` or `cloud:<provider>::<model>`). */
  key: string;
  mode: AssistantExecutionMode;
  /** Local engine id or cloud provider id. */
  id: string;
  /** Clean human-friendly engine name (e.g. "Claude Code", "Codex", or cloud model name). */
  name: string;
  /** Underlying model id persisted to config ("" means engine default). */
  modelId: string;
  /** Friendly subtitle model or provider label (zero raw prefixes). */
  modelLabel: string;
  /** Concise friendly status text (zero internal jargon or counts). */
  statusText: string;
  /** True strictly on the single silently recommended default engine. */
  recommended: boolean;
  /** True when immediately ready to answer without extra login steps. */
  ready: boolean;
  harnessId?: string;
  providerId?: string;
  apiModel?: ModelRef;
}

export interface OnboardingEnginePlan {
  recommended: OnboardingEngineChoice | null;
  choices: OnboardingEngineChoice[];
  readyLocalCount: number;
  readyCloudCount: number;
}

function normalizeEngineId(raw: string | null | undefined): string {
  const canonical = canonicalUnifloHarnessId(raw);
  if (canonical) return canonical;
  return (raw ?? "").trim().toLowerCase();
}

function isReadyLocalHarness(h: AcpHarnessInfoView): boolean {
  return Boolean(h && h.available === true && !h.authRequired);
}

/**
 * Silently ranks probed local engines using recent usage samples + live availability,
 * setting `recommended: true` strictly on the single best ready & authenticated engine.
 * Never attaches or exposes raw usage counts on returned records.
 */
export function rankHarnessesByUsage<T extends AcpHarnessInfoView>(
  harnesses: readonly T[],
  usageSamples: readonly OnboardingUsageSample[] = [],
): T[] {
  const counts = new Map<string, number>();
  const latestAt = new Map<string, number>();

  for (const sample of usageSamples) {
    const id = normalizeEngineId(sample?.harness);
    if (!id) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
    const ts = typeof sample.updatedAt === "number" && Number.isFinite(sample.updatedAt) ? sample.updatedAt : 0;
    if (ts > (latestAt.get(id) ?? 0)) {
      latestAt.set(id, ts);
    }
  }

  const indexed = harnesses.map((item, index) => ({
    item,
    index,
    normId: normalizeEngineId(item.id),
    ready: isReadyLocalHarness(item),
  }));

  indexed.sort((a, b) => {
    if (a.ready !== b.ready) return a.ready ? -1 : 1;
    if (a.ready && b.ready) {
      const ca = counts.get(a.normId) ?? 0;
      const cb = counts.get(b.normId) ?? 0;
      if (ca !== cb) return cb - ca;
      const ta = latestAt.get(a.normId) ?? 0;
      const tb = latestAt.get(b.normId) ?? 0;
      if (ta !== tb) return tb - ta;
    }
    return a.index - b.index;
  });

  let winnerAssigned = false;
  return indexed.map(({ item, ready }) => {
    const isWinner = ready && !winnerAssigned;
    if (isWinner) winnerAssigned = true;
    const copy = { ...item };
    if (isWinner) {
      copy.recommended = true;
    } else if ("recommended" in copy) {
      delete copy.recommended;
    }
    return copy;
  });
}

function resolveFriendlyLocalModel(
  harness: AcpHarnessInfoView,
  savedAcp?: AssistantAcpConfig,
): { modelId: string; modelLabel: string } {
  const savedModel =
    savedAcp && normalizeEngineId(savedAcp.harness) === normalizeEngineId(harness.id)
      ? savedAcp.model?.trim() || ""
      : "";
  if (savedModel) {
    return {
      modelId: savedModel,
      modelLabel: formatUserModelDisplayName(savedModel, { harnessId: harness.id, fallback: "默认模型" }),
    };
  }
  const liveModels = Array.isArray(harness.models) ? harness.models : [];
  const defaultLive = liveModels.find((m) => m.isDefault) ?? liveModels[0];
  if (defaultLive?.id) {
    return {
      modelId: "",
      modelLabel:
        defaultLive.label?.trim() ||
        formatUserModelDisplayName(defaultLive.id, { harnessId: harness.id, fallback: "默认模型" }),
    };
  }
  const catalogSeed = getCommonAcpHarnessEntry(harness.id)?.seedModels?.[0];
  if (catalogSeed) {
    return {
      modelId: "",
      modelLabel: catalogSeed.label || formatUserModelDisplayName(catalogSeed.id, { harnessId: harness.id }),
    };
  }
  return { modelId: "", modelLabel: "默认模型" };
}

function collectSilentAgentUsageSamples(
  agents?: Readonly<Record<string, readonly Agent[]>> | readonly Agent[],
): OnboardingUsageSample[] {
  if (!agents) return [];
  const list: readonly Agent[] = Array.isArray(agents)
    ? agents
    : Object.values(agents).flatMap((arr) => (Array.isArray(arr) ? arr : []));
  const out: OnboardingUsageSample[] = [];
  for (const agent of list) {
    if (!agent || agent.isShell || agent.exitedToShell) continue;
    const h = agent.harness?.trim();
    if (!h) continue;
    out.push({ harness: h, updatedAt: agent.updatedAt });
  }
  return out;
}

/**
 * Builds the minimal onboarding recommendation plan:
 * 1. Prefers the silently recommended ready local engine (from hostd usage ranking or live agents).
 * 2. Falls back cleanly to a ready cloud API model when no local engine is ready or no host is online.
 * 3. Returns a flat, deduplicated list of switchable engines for the inline "更换" drawer.
 */
export function buildOnboardingEnginePlan(params: {
  harnesses: readonly AcpHarnessInfoView[];
  agents?: Readonly<Record<string, readonly Agent[]>> | readonly Agent[];
  apiModels?: readonly ModelRef[];
  providers?: readonly ProviderView[];
  onlineHostCount: number;
  savedMode?: AssistantExecutionMode;
  savedAcp?: AssistantAcpConfig;
}): OnboardingEnginePlan {
  const canUseLocal = params.onlineHostCount > 0;
  const rawHarnesses = canUseLocal ? params.harnesses : [];

  // Deduplicate probed local engines by canonical id while preferring available entries.
  const dedupedHarnesses: AcpHarnessInfoView[] = [];
  const seenHarnessIds = new Set<string>();
  for (const h of rawHarnesses) {
    const id = h?.id?.trim();
    if (!id) continue;
    const norm = normalizeEngineId(id);
    if (seenHarnessIds.has(norm)) continue;
    seenHarnessIds.add(norm);
    dedupedHarnesses.push(h);
  }

  const hostRecommendedReady = dedupedHarnesses.find((h) => h.recommended === true && isReadyLocalHarness(h));
  let orderedHarnesses: AcpHarnessInfoView[];
  if (hostRecommendedReady) {
    const rest = dedupedHarnesses.filter((h) => h.id !== hostRecommendedReady.id);
    const readyRest = rest.filter(isReadyLocalHarness);
    const notReadyRest = rest.filter((h) => !isReadyLocalHarness(h));
    orderedHarnesses = [hostRecommendedReady, ...readyRest, ...notReadyRest];
  } else {
    const silentSamples = collectSilentAgentUsageSamples(params.agents);
    if (silentSamples.length > 0) {
      orderedHarnesses = rankHarnessesByUsage(dedupedHarnesses, silentSamples);
    } else if (params.savedAcp?.harness) {
      const savedNorm = normalizeEngineId(params.savedAcp.harness);
      const savedReady = dedupedHarnesses.find(
        (h) => normalizeEngineId(h.id) === savedNorm && isReadyLocalHarness(h),
      );
      if (savedReady) {
        const rest = dedupedHarnesses.filter((h) => h.id !== savedReady.id);
        orderedHarnesses = [
          { ...savedReady, recommended: true },
          ...rest.filter(isReadyLocalHarness).map((h) => ({ ...h, recommended: false })),
          ...rest.filter((h) => !isReadyLocalHarness(h)).map((h) => ({ ...h, recommended: false })),
        ];
      } else {
        orderedHarnesses = rankHarnessesByUsage(dedupedHarnesses);
      }
    } else {
      orderedHarnesses = rankHarnessesByUsage(dedupedHarnesses);
    }
  }

  const readyLocals: OnboardingEngineChoice[] = [];
  const authPendingLocals: OnboardingEngineChoice[] = [];

  for (const h of orderedHarnesses) {
    const friendlyName = h.label?.trim() || formatAcpHarnessLabel(h.id);
    const { modelId, modelLabel } = resolveFriendlyLocalModel(h, params.savedAcp);
    if (isReadyLocalHarness(h)) {
      readyLocals.push({
        key: `local:${h.id}`,
        mode: "acp",
        id: h.id,
        name: friendlyName,
        modelId,
        modelLabel,
        statusText: "已登录免填密钥",
        recommended: false,
        ready: true,
        harnessId: h.id,
      });
    } else if (h.authRequired) {
      authPendingLocals.push({
        key: `local:${h.id}`,
        mode: "acp",
        id: h.id,
        name: friendlyName,
        modelId,
        modelLabel,
        statusText: "需先在终端登录",
        recommended: false,
        ready: false,
        harnessId: h.id,
      });
    }
  }

  const providerMap = new Map((params.providers ?? []).map((p) => [p.id, p]));
  const readyClouds: OnboardingEngineChoice[] = [];
  const seenCloud = new Set<string>();
  for (const m of params.apiModels ?? []) {
    if (!m?.provider || !m?.model) continue;
    const cloudKey = `${m.provider}::${m.model}`;
    if (seenCloud.has(cloudKey)) continue;
    seenCloud.add(cloudKey);
    const prov = providerMap.get(m.provider);
    readyClouds.push({
      key: `cloud:${cloudKey}`,
      mode: "model",
      id: m.provider,
      name: formatUserModelDisplayName(m.model),
      modelId: m.model,
      modelLabel: prov?.label?.trim() || m.provider,
      statusText: "云端可用",
      recommended: false,
      ready: true,
      providerId: m.provider,
      apiModel: m,
    });
  }

  let recommended: OnboardingEngineChoice | null = null;
  if (readyLocals.length > 0) {
    recommended = readyLocals[0]!;
  } else if (readyClouds.length > 0) {
    recommended = readyClouds[0]!;
  } else if (authPendingLocals.length > 0) {
    recommended = authPendingLocals[0]!;
  }

  if (recommended) {
    recommended.recommended = true;
  }

  const choices = [...readyLocals, ...readyClouds, ...authPendingLocals];
  return {
    recommended,
    choices,
    readyLocalCount: readyLocals.length,
    readyCloudCount: readyClouds.length,
  };
}

/**
 * Builds the automatic local backup candidate chain when `Auto` failover is enabled.
 * Strictly returns `[]` whenever `autoFailover === false`.
 */
export function buildAutoFailoverCandidates(params: {
  primaryHarness: string;
  harnesses: readonly AcpHarnessInfoView[];
  autoFailover: boolean;
  explicitFallbacks?: readonly AcpFallbackCandidate[];
}): AcpFallbackCandidate[] {
  if (!params.autoFailover) return [];
  const primaryNorm = normalizeEngineId(params.primaryHarness);

  if (params.explicitFallbacks && params.explicitFallbacks.length > 0) {
    const out: AcpFallbackCandidate[] = [];
    const seen = new Set<string>();
    for (const item of params.explicitFallbacks) {
      const h = item?.harness?.trim();
      const m = item?.model?.trim();
      const e = item?.effort?.trim();
      if (!h && !m) continue;
      const key = `${normalizeEngineId(h || params.primaryHarness)}::${m || ""}`;
      if (seen.has(key) || (normalizeEngineId(h) === primaryNorm && !m)) continue;
      seen.add(key);
      out.push({ ...(h ? { harness: h } : {}), ...(m ? { model: m } : {}), ...(e ? { effort: e } : {}) });
    }
    return out;
  }

  const out: AcpFallbackCandidate[] = [];
  const seen = new Set<string>([primaryNorm]);
  for (const h of params.harnesses) {
    if (!isReadyLocalHarness(h)) continue;
    const norm = normalizeEngineId(h.id);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push({ harness: h.id });
    if (out.length >= MAX_AUTO_FAILOVER_CANDIDATES) break;
  }
  return out;
}

/**
 * Normalizes the ACP fallback chain when the user switches primary local engines:
 * - Returns `[]` immediately when `autoFailover === false`.
 * - Removes any entry pointing to `nextHarness` itself (preventing self-fallback loops)
 *   unless it explicitly targets a distinct `model`.
 * - Preserves the previous primary engine at the front of the backup list (when distinct
 *   and not known unavailable) so switching primary engine never loses the former primary.
 * - Deduplicates all remaining entries and tops up with ready probed engines up to
 *   `MAX_AUTO_FAILOVER_CANDIDATES`.
 */
export function normalizeAcpFallbacksOnPrimarySwitch(params: {
  previousHarness?: string | null;
  previousModel?: string | null;
  nextHarness: string;
  nextModel?: string | null;
  existingFallbacks?: readonly AcpFallbackCandidate[];
  harnesses?: readonly AcpHarnessInfoView[];
  autoFailover?: boolean;
}): AcpFallbackCandidate[] {
  if (params.autoFailover === false) return [];
  const nextNorm = normalizeEngineId(params.nextHarness);
  const nextModelClean = params.nextModel?.trim() || "";
  const prevNorm = normalizeEngineId(params.previousHarness);
  const prevModelClean = params.previousModel?.trim() || "";
  const probedByNorm = new Map<string, AcpHarnessInfoView>();
  for (const h of params.harnesses ?? []) {
    const id = normalizeEngineId(h?.id);
    if (id && !probedByNorm.has(id)) probedByNorm.set(id, h);
  }

  const out: AcpFallbackCandidate[] = [];
  const seen = new Set<string>();

  const pushCandidate = (candidate: AcpFallbackCandidate) => {
    const hRaw = candidate?.harness?.trim() || "";
    const mRaw = candidate?.model?.trim() || "";
    const eRaw = candidate?.effort?.trim() || "";
    if (!hRaw && !mRaw) return;
    const hNorm = normalizeEngineId(hRaw || params.nextHarness);
    if (!hNorm) return;
    if (hNorm === nextNorm && (!mRaw || mRaw === nextModelClean)) return;
    const dedupeKey = `${hNorm}::${mRaw}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push({
      ...(hRaw ? { harness: hRaw } : {}),
      ...(mRaw ? { model: mRaw } : {}),
      ...(eRaw ? { effort: eRaw } : {}),
    });
  };

  if (prevNorm && prevNorm !== nextNorm) {
    const prevProbed = probedByNorm.get(prevNorm);
    const prevKnownUnavailable = Boolean(prevProbed && !isReadyLocalHarness(prevProbed));
    if (!prevKnownUnavailable) {
      pushCandidate({
        harness: prevProbed?.id || params.previousHarness!.trim(),
        ...(prevModelClean ? { model: prevModelClean } : {}),
      });
    }
  }

  for (const item of params.existingFallbacks ?? []) {
    pushCandidate(item);
  }

  if (out.length < MAX_AUTO_FAILOVER_CANDIDATES && params.harnesses && params.harnesses.length > 0) {
    const usedHarnesses = new Set<string>([
      nextNorm,
      ...out.map((c) => normalizeEngineId(c.harness || params.nextHarness)),
    ]);
    for (const h of params.harnesses) {
      if (!isReadyLocalHarness(h)) continue;
      const norm = normalizeEngineId(h.id);
      if (!norm || usedHarnesses.has(norm)) continue;
      usedHarnesses.add(norm);
      pushCandidate({ harness: h.id });
      if (out.length >= MAX_AUTO_FAILOVER_CANDIDATES) break;
    }
  }

  return out;
}

/** Returns true if user-facing copy contains disallowed internal jargon or raw frequency counters. */
export function hasForbiddenOnboardingJargon(text: string): boolean {
  return FORBIDDEN_ONBOARDING_JARGON_RE.test(text);
}
