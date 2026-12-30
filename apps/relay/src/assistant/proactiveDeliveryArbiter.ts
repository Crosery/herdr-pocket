/**
 * Proactive Delivery Arbiter:
 *   - Invariant #4 (Single Best-Channel Selection): picks strictly 1 best channel per
 *     wave based on owner live activity / desktop presence / configured priority, with
 *     ordered single-channel fallback waves only on timeout when still unacked.
 *   - Invariant #5 (Cross-Surface Incident Dedup & Instant Stop): unified incident ledger
 *     shared across Desktop, App, QQ, WeChat, Feishu, WeCom, and DingTalk. Any read,
 *     reply, ack, or disposal on ANY surface atomically marks the incident resolved/acked
 *     and immediately cancels all pending escalations everywhere.
 *   - Invariant #7 (Fail-Closed Model Fault Anti-Spam + True P0 Deterministic Fallback):
 *     LLM/ACP errors, timeouts, 429s, empty or garbled outputs NEVER degrade into multi-IM
 *     spam; only system-verified genuine P0 emergencies (when owner is offline) may use a
 *     strictly single-channel, deduplicated, bounded-cooldown deterministic fallback.
 */
import {
  URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS,
  URGENT_ESCALATION_AWAY_WAVE_DELAY_MS,
  type AssistantOriginChannel,
  type AssistantReachoutChannel,
  type OwnerActivitySnapshot,
} from "@herdr-pocket/protocol";
import { awayDelay, isSocialChannel } from "./smartOutreachPolicy.ts";
import { evaluateChannelEscalationPolicy } from "./channelEscalationPolicy.ts";
import type { OutboundDispatchResult, SingleOutboundGateway } from "./outboundGateway.ts";
import {
  CrossSurfaceIncidentLedger,
  computeIncidentFingerprint,
} from "./proactiveIncidentLedger.ts";
export {
  CrossSurfaceIncidentLedger,
  computeIncidentFingerprint,
  type CrossSurfaceIncidentEntry,
  type CrossSurfaceKind,
  type CrossSurfaceLedgerSnapshot,
  type OwnerCrossSurfaceResolutionInput,
  type OwnerCrossSurfaceResolutionResult,
  type OwnerResolutionKind,
} from "./proactiveIncidentLedger.ts";

/** Default bounded cooldown (ms) between deterministic P0 emergency fallbacks for the same incident. */
export const DEFAULT_EMERGENCY_FALLBACK_COOLDOWN_MS = 10 * 60 * 1000;
/** Bounded maximum emergency fallbacks permitted across all incidents per sliding window. */
export const DEFAULT_EMERGENCY_FALLBACK_MAX_PER_WINDOW = 3;
/** Sliding window (ms) for global emergency fallback burst protection. */
export const DEFAULT_EMERGENCY_FALLBACK_WINDOW_MS = 15 * 60 * 1000;
/** Maximum retained model fault telemetry entries in memory. */
export const MAX_MODEL_FAULT_METRICS = 256;

const DEFAULT_SOCIAL_ORDER: readonly AssistantReachoutChannel[] = [
  "qq",
  "wechat",
  "feishu",
  "wecom",
  "dingtalk",
];
const POCKET_LOCAL_CHANNELS: readonly AssistantReachoutChannel[] = ["desktop_notify", "phone_push"];

const MODEL_FAULT_RATE_LIMIT_RE = /(?:\b429\b|rate[ _-]?limit|too many requests|quota[ _-]?exhausted|insufficient[ _-]?quota|额度(?:耗尽|不足|用完))/i;
const MODEL_FAULT_TIMEOUT_RE = /(?:timeout|timed?\s*out|abort(?:ed|error)?|deadline\s+exceeded|ETIMEDOUT|超时)/i;
const MODEL_FAULT_ACP_RE = /(?:\bacp\b|agent\s+bridge|subprocess\s+exited|spawn\s+enoent|harness\s+failed)/i;
const MODEL_FAULT_GARBLED_RE = /(?:<\s*\/?\s*(?:function_calls|invoke|tool_call|dsml|antml)[^>]*>|\ufffd{3,}|[\x00-\x08\x0b\x0c\x0e-\x1f]{3,})/i;
const MODEL_QUOTA_SELF_RE = /(?:\b429\b|quota|rate[ _-]?limit|模型(?:报错|超时|限流|无响应)|llm|acp)/i;

export interface SingleChannelSelectionInput {
  urgency: "normal" | "urgent";
  sourceChannel?: AssistantOriginChannel;
  boundChannels: readonly AssistantReachoutChannel[];
  configuredPriority?: readonly AssistantReachoutChannel[];
  explicitChannel?: AssistantReachoutChannel;
  ownerActivity?: OwnerActivitySnapshot | null;
  activePocketDelayMs?: number;
  awayWaveDelayMs?: number;
  /** True ONLY for system-verified P0 emergencies explicitly opting into timed multi-IM chasing. */
  systemVerifiedEmergency?: boolean;
  allowEmergencyMultiChannelChase?: boolean;
}

export interface OrderedFallbackStep {
  readonly channel: AssistantReachoutChannel;
  readonly delayMs: number;
}

export interface SingleChannelSelectionPlan {
  /** Strictly at most ONE primary channel (desktop/app push when active in Pocket, or 1 best social IM when away). */
  readonly primaryChannel: AssistantReachoutChannel | null;
  /** Strictly at most ONE external social IM in Wave 1 (never simultaneous QQ+WeChat+Feishu). */
  readonly externalWave1Channel: AssistantReachoutChannel | null;
  /** Pocket channels included in Wave 1 (non-empty for local delivery). */
  readonly localWave1Channels: readonly AssistantReachoutChannel[];
  /** Ordered failover-only backup IMs used strictly when the primary IM fails delivery (`delivered === 0`). */
  readonly failoverBackupChannels: readonly AssistantReachoutChannel[];
  /** Strictly sequential timed escalation ladder (populated only when Wave 1 has 0 external IMs OR explicit P0 chase is enabled). */
  readonly orderedFallbackChain: readonly OrderedFallbackStep[];
  readonly allowMultiChannelChase: boolean;
  readonly rationale: string;
}

/**
 * Selects strictly ONE best channel according to live owner presence, recent IM recency,
 * and configured channel priority. Never produces a simultaneous multi-IM fan-out.
 */
export function selectSingleBestChannel(input: SingleChannelSelectionInput): SingleChannelSelectionPlan {
  const boundSet = new Set(input.boundChannels);
  const availableLocal = POCKET_LOCAL_CHANNELS.filter((ch) => boundSet.has(ch));
  const localWave1Channels: AssistantReachoutChannel[] =
    availableLocal.length > 0 ? availableLocal : ["desktop_notify", "phone_push"];

  const rankedSocial = [
    ...new Set<AssistantReachoutChannel>([
      ...(input.explicitChannel && isSocialChannel(input.explicitChannel) ? [input.explicitChannel] : []),
      ...(input.ownerActivity?.recentImChannelsByRecency ?? []),
      ...(input.configuredPriority ?? []),
      ...DEFAULT_SOCIAL_ORDER,
    ]),
  ].filter(
    (ch) => isSocialChannel(ch) && boundSet.has(ch) && ch !== input.sourceChannel,
  );

  // If the only bound social channel is the source channel itself, allow it only as last-resort fallback.
  if (
    rankedSocial.length === 0 &&
    input.sourceChannel &&
    isSocialChannel(input.sourceChannel as AssistantReachoutChannel) &&
    boundSet.has(input.sourceChannel as AssistantReachoutChannel)
  ) {
    rankedSocial.push(input.sourceChannel as AssistantReachoutChannel);
  }

  const isActiveInPocket = Boolean(input.ownerActivity?.isActiveInPocket);
  const activeDelay = Math.max(
    1,
    Math.round(input.activePocketDelayMs ?? URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS),
  );
  const stepDelay = awayDelay(input.awayWaveDelayMs ?? URGENT_ESCALATION_AWAY_WAVE_DELAY_MS);

  // Non-urgent: keep strictly local (or single explicit channel if owner requested one). Never multi-IM escalate.
  if (input.urgency === "normal") {
    const explicitSocial =
      input.explicitChannel && isSocialChannel(input.explicitChannel) && boundSet.has(input.explicitChannel)
        ? input.explicitChannel
        : null;
    const primaryLocal: AssistantReachoutChannel =
      input.ownerActivity?.lastPocketSurface === "mobile" && localWave1Channels.includes("phone_push")
        ? "phone_push"
        : localWave1Channels[0] ?? "desktop_notify";
    return {
      primaryChannel: explicitSocial ?? primaryLocal,
      externalWave1Channel: explicitSocial,
      localWave1Channels: explicitSocial ? [] : localWave1Channels,
      failoverBackupChannels: [],
      orderedFallbackChain: [],
      allowMultiChannelChase: false,
      rationale: explicitSocial ? "normal_single_explicit_social" : "normal_local_pocket_only",
    };
  }

  const allowMultiChannelChase = Boolean(
    input.systemVerifiedEmergency && input.allowEmergencyMultiChannelChase,
  );

  // Urgent while owner is active in Pocket -> Wave 1 stays in Pocket (0 external IMs);
  // single backup IM fires after activePocketDelayMs and stops immediately upon delivery (unless P0 chase enabled).
  if (isActiveInPocket && !input.explicitChannel) {
    const primaryLocal: AssistantReachoutChannel =
      input.ownerActivity?.lastPocketSurface === "mobile" && localWave1Channels.includes("phone_push")
        ? "phone_push"
        : localWave1Channels[0] ?? "desktop_notify";
    const orderedFallbackChain: OrderedFallbackStep[] = rankedSocial.map((channel, index) => ({
      channel,
      delayMs: index === 0 ? activeDelay : stepDelay,
    }));
    return {
      primaryChannel: primaryLocal,
      externalWave1Channel: null,
      localWave1Channels,
      failoverBackupChannels: rankedSocial,
      orderedFallbackChain,
      allowMultiChannelChase,
      rationale: "urgent_owner_active_pocket_first",
    };
  }

  // Urgent while owner is away -> strictly ONE best social IM in Wave 1.
  // Backup channels are failover-only on delivery failure unless explicit system-verified P0 chase is opted in.
  const wave1Social = rankedSocial[0] ?? null;
  const remainingSocial = wave1Social ? rankedSocial.slice(1) : [];
  const orderedFallbackChain: OrderedFallbackStep[] = allowMultiChannelChase
    ? remainingSocial.map((channel) => ({ channel, delayMs: stepDelay }))
    : [];

  return {
    primaryChannel: wave1Social ?? localWave1Channels[0] ?? null,
    externalWave1Channel: wave1Social,
    localWave1Channels,
    failoverBackupChannels: remainingSocial,
    orderedFallbackChain,
    allowMultiChannelChase,
    rationale: wave1Social
      ? allowMultiChannelChase
        ? "urgent_away_p0_chase_single_best_first"
        : "urgent_away_single_best_social_channel"
      : "urgent_local_only_no_social_bound",
  };
}

// ---------------------------------------------------------------------------
// Invariant #7: Fail-Closed Model/ACP Fault Guard + True P0 Deterministic Fallback
// ---------------------------------------------------------------------------

export type ModelFaultKind =
  | "llm_error"
  | "acp_error"
  | "timeout"
  | "rate_limit_429"
  | "empty_output"
  | "garbled_output";

export interface ModelFaultClassification {
  readonly isFault: boolean;
  readonly faultKind?: ModelFaultKind;
  readonly message: string;
}

export interface ModelFaultMetric {
  readonly ts: number;
  readonly faultKind: ModelFaultKind;
  readonly occasion: string;
  readonly message: string;
  readonly suppressedExternalBlast: true;
  readonly fallbackTriggered: boolean;
  readonly fallbackIncidentKey?: string;
}

/** System-verified P0 emergency payload (only constructible from deterministic monitors/gates). */
export interface SystemVerifiedP0Evidence {
  readonly verifiedBy: "host_monitor" | "platform_alert" | "approval_gate" | "hardware_alarm";
  readonly severity: "p0";
  readonly incidentKey: string;
  readonly dedupKey: string;
  readonly title: string;
  readonly summary: string;
  readonly evidenceRef: string;
  readonly observedAt: number;
  readonly sourceChannel?: AssistantOriginChannel;
  readonly threadId?: string;
  readonly sender?: string;
}

const TRUSTED_P0_VERIFIERS: ReadonlySet<string> = new Set([
  "host_monitor",
  "platform_alert",
  "approval_gate",
  "hardware_alarm",
]);

/** Classifies whether an exception or raw model output represents a model/ACP runtime fault. */
export function classifyModelOrRuntimeFault(input: {
  error?: unknown;
  rawOutput?: string;
  isAcp?: boolean;
}): ModelFaultClassification {
  if (input.error !== undefined && input.error !== null) {
    const msg =
      input.error instanceof Error
        ? `${input.error.name}: ${input.error.message}`
        : String(input.error);
    if (MODEL_FAULT_RATE_LIMIT_RE.test(msg)) {
      return { isFault: true, faultKind: "rate_limit_429", message: msg.slice(0, 200) };
    }
    if (MODEL_FAULT_TIMEOUT_RE.test(msg)) {
      return { isFault: true, faultKind: "timeout", message: msg.slice(0, 200) };
    }
    if (input.isAcp || MODEL_FAULT_ACP_RE.test(msg)) {
      return { isFault: true, faultKind: "acp_error", message: msg.slice(0, 200) };
    }
    return { isFault: true, faultKind: "llm_error", message: msg.slice(0, 200) };
  }
  if (typeof input.rawOutput === "string") {
    const trimmed = input.rawOutput.trim();
    if (!trimmed) {
      return { isFault: true, faultKind: "empty_output", message: "model returned empty output" };
    }
    if (MODEL_FAULT_GARBLED_RE.test(trimmed)) {
      return { isFault: true, faultKind: "garbled_output", message: "model returned garbled or raw tool markup" };
    }
  }
  return { isFault: false, message: "" };
}

/** Validates that a P0 emergency record is genuinely system-verified and not a disguised model/quota error. */
export function isValidSystemVerifiedP0(
  evidence: SystemVerifiedP0Evidence | undefined | null,
): evidence is SystemVerifiedP0Evidence {
  if (!evidence || typeof evidence !== "object") return false;
  if (evidence.severity !== "p0") return false;
  if (!TRUSTED_P0_VERIFIERS.has(evidence.verifiedBy)) return false;
  if (!evidence.incidentKey?.trim() || !evidence.dedupKey?.trim()) return false;
  if (!evidence.evidenceRef?.trim() || !evidence.title?.trim() || !evidence.summary?.trim()) return false;
  if (!Number.isFinite(evidence.observedAt) || evidence.observedAt <= 0) return false;
  // Never treat a model/quota/rate-limit failure itself as a system P0 outage.
  if (MODEL_QUOTA_SELF_RE.test(`${evidence.title} ${evidence.summary}`)) return false;
  return true;
}

export interface ModelFaultFallbackResult {
  readonly action:
    | "suppressed_model_fault"
    | "suppressed_p0_already_resolved"
    | "suppressed_p0_owner_active_local"
    | "suppressed_p0_cooldown"
    | "deterministic_p0_single_channel_fallback";
  readonly fault: ModelFaultMetric;
  readonly deliveredChannel?: AssistantReachoutChannel;
  readonly dispatchResult?: OutboundDispatchResult;
  readonly reason: string;
}

export interface ProactiveDeliveryArbiterDeps {
  gateway: SingleOutboundGateway;
  incidentLedger?: CrossSurfaceIncidentLedger;
  getOwnerActivity?: () => OwnerActivitySnapshot | null | undefined;
  getConfiguredPriority?: () => readonly AssistantReachoutChannel[];
  emergencyCooldownMs?: number;
  emergencyMaxPerWindow?: number;
  emergencyWindowMs?: number;
  now?: () => number;
  onFaultMetric?: (metric: ModelFaultMetric) => void;
}

export class ProactiveDeliveryArbiter {
  readonly gateway: SingleOutboundGateway;
  readonly incidentLedger: CrossSurfaceIncidentLedger;
  private readonly getOwnerActivity?: () => OwnerActivitySnapshot | null | undefined;
  private readonly getConfiguredPriority?: () => readonly AssistantReachoutChannel[];
  private readonly emergencyCooldownMs: number;
  private readonly emergencyMaxPerWindow: number;
  private readonly emergencyWindowMs: number;
  private readonly now: () => number;
  private readonly onFaultMetric?: (metric: ModelFaultMetric) => void;
  private readonly faultMetrics: ModelFaultMetric[] = [];
  private readonly emergencyCooldownByKey = new Map<string, number>();
  private readonly emergencyWindowTimestamps: number[] = [];

  constructor(deps: ProactiveDeliveryArbiterDeps) {
    this.gateway = deps.gateway;
    this.now = deps.now ?? Date.now;
    this.incidentLedger = deps.incidentLedger ?? new CrossSurfaceIncidentLedger({ now: this.now });
    this.getOwnerActivity = deps.getOwnerActivity;
    this.getConfiguredPriority = deps.getConfiguredPriority;
    this.emergencyCooldownMs = Math.max(
      1_000,
      Math.round(deps.emergencyCooldownMs ?? DEFAULT_EMERGENCY_FALLBACK_COOLDOWN_MS),
    );
    this.emergencyMaxPerWindow = Math.max(
      1,
      Math.round(deps.emergencyMaxPerWindow ?? DEFAULT_EMERGENCY_FALLBACK_MAX_PER_WINDOW),
    );
    this.emergencyWindowMs = Math.max(
      1_000,
      Math.round(deps.emergencyWindowMs ?? DEFAULT_EMERGENCY_FALLBACK_WINDOW_MS),
    );
    this.onFaultMetric = deps.onFaultMetric;
  }

  getFaultMetrics(): readonly ModelFaultMetric[] {
    return this.faultMetrics;
  }

  /** Plans strictly single-channel delivery with ordered fallback waves. */
  planSingleChannelDelivery(opts: {
    urgency: "normal" | "urgent";
    sourceChannel?: AssistantOriginChannel;
    explicitChannel?: AssistantReachoutChannel;
    activePocketDelayMs?: number;
    awayWaveDelayMs?: number;
    systemVerifiedEmergency?: boolean;
    allowEmergencyMultiChannelChase?: boolean;
  }): SingleChannelSelectionPlan {
    return selectSingleBestChannel({
      urgency: opts.urgency,
      sourceChannel: opts.sourceChannel,
      boundChannels: this.gateway.availableChannels(),
      configuredPriority: this.getConfiguredPriority?.(),
      explicitChannel: opts.explicitChannel,
      ownerActivity: this.getOwnerActivity?.() ?? null,
      activePocketDelayMs: opts.activePocketDelayMs,
      awayWaveDelayMs: opts.awayWaveDelayMs,
      systemVerifiedEmergency: opts.systemVerifiedEmergency,
      allowEmergencyMultiChannelChase: opts.allowEmergencyMultiChannelChase,
    });
  }

  /**
   * Fail-closed model/ACP fault handler:
   * - ALWAYS suppresses model-derived external IM alerts and logs a structured local metric.
   * - ONLY when given a valid `SystemVerifiedP0Evidence` while the owner is offline, unacked,
   *   and within bounded cooldown does it emit ONE single-channel deterministic P0 alert.
   */
  async handleModelFault(input: {
    fault: ModelFaultClassification;
    occasion: string;
    systemEmergency?: SystemVerifiedP0Evidence | null;
  }): Promise<ModelFaultFallbackResult> {
    const nowMs = this.now();
    const faultKind: ModelFaultKind = input.fault.faultKind ?? "llm_error";
    const recordMetric = (fallbackTriggered: boolean, fallbackIncidentKey?: string): ModelFaultMetric => {
      const metric: ModelFaultMetric = {
        ts: nowMs,
        faultKind,
        occasion: input.occasion,
        message: input.fault.message,
        suppressedExternalBlast: true,
        fallbackTriggered,
        ...(fallbackIncidentKey ? { fallbackIncidentKey } : {}),
      };
      this.faultMetrics.push(metric);
      if (this.faultMetrics.length > MAX_MODEL_FAULT_METRICS) {
        this.faultMetrics.splice(0, this.faultMetrics.length - MAX_MODEL_FAULT_METRICS);
      }
      this.onFaultMetric?.(metric);
      return metric;
    };

    if (!isValidSystemVerifiedP0(input.systemEmergency)) {
      const metric = recordMetric(false);
      return {
        action: "suppressed_model_fault",
        fault: metric,
        reason: `模型/运行时异常（${faultKind}）严格 fail-closed，零外部 IM 群发`,
      };
    }

    const p0 = input.systemEmergency;
    const fp = computeIncidentFingerprint({
      dedupKey: p0.dedupKey,
      title: p0.title,
      summary: p0.summary,
      sourceChannel: p0.sourceChannel,
      threadId: p0.threadId,
    });
    const dedupCheck = this.incidentLedger.checkSuppression({
      incidentKey: p0.incidentKey,
      dedupKey: p0.dedupKey,
      fingerprint: fp,
    });
    if (dedupCheck.suppressed || this.gateway.isAcknowledged(p0.incidentKey)) {
      const metric = recordMetric(false, p0.incidentKey);
      return {
        action: "suppressed_p0_already_resolved",
        fault: metric,
        reason: `系统 P0 事件 ${p0.incidentKey} 已在跨端账本去重或已确认，不再重发`,
      };
    }

    const ownerActivity = this.getOwnerActivity?.() ?? null;
    if (ownerActivity?.isActiveInPocket) {
      const metric = recordMetric(false, p0.incidentKey);
      return {
        action: "suppressed_p0_owner_active_local",
        fault: metric,
        reason: "主人当前在本端活跃，无需经外部社交渠道兜底",
      };
    }

    // Enforce per-incident + global sliding-window bounded cooldown for emergency fallbacks.
    const lastSentAt = this.emergencyCooldownByKey.get(p0.incidentKey);
    if (lastSentAt !== undefined && nowMs - lastSentAt < this.emergencyCooldownMs) {
      const metric = recordMetric(false, p0.incidentKey);
      return {
        action: "suppressed_p0_cooldown",
        fault: metric,
        reason: `系统 P0 兜底处于冷却窗口内（${p0.incidentKey}），禁止重复发送`,
      };
    }
    const cutoff = nowMs - this.emergencyWindowMs;
    while (this.emergencyWindowTimestamps.length > 0 && this.emergencyWindowTimestamps[0]! < cutoff) {
      this.emergencyWindowTimestamps.shift();
    }
    if (this.emergencyWindowTimestamps.length >= this.emergencyMaxPerWindow) {
      const metric = recordMetric(false, p0.incidentKey);
      return {
        action: "suppressed_p0_cooldown",
        fault: metric,
        reason: "系统 P0 兜底达到窗口频次上限，保护主人不被刷屏",
      };
    }

    // Pick STRICTLY ONE best external channel for Wave 1 (never simultaneous QQ+WeChat),
    // and enable on-demand paired backup escalation if owner remains unread past window.
    const escalation = evaluateChannelEscalationPolicy({
      urgency: "urgent",
      priority: "critical",
      requiresOwnerDecision: p0.verifiedBy === "approval_gate",
      systemVerifiedEmergency: true,
      sourceChannel: p0.sourceChannel,
      boundChannels: this.gateway.availableChannels(),
      configuredPriority: this.getConfiguredPriority?.(),
      ownerActivity,
    });
    const singleTarget = escalation.externalWave1Channel ?? escalation.primaryChannel;
    if (!singleTarget) {
      const metric = recordMetric(false, p0.incidentKey);
      return {
        action: "suppressed_model_fault",
        fault: metric,
        reason: "无可用兜底通道，仅记录本端故障指标",
      };
    }

    const dispatchResult = await this.gateway.notifyOwner({
      urgency: "urgent",
      channels: [singleTarget],
      userExplicitDualChannel: false,
      escalateBackup: escalation.escalateBackup,
      ...(escalation.followupWaves.length > 0
        ? {
            followupWaves: escalation.followupWaves.map((step) => ({
              delayMs: step.delayMs,
              channels: [step.channel],
            })),
          }
        : {}),
      systemVerifiedEmergency: true,
      allowEmergencyMultiChannelChase: escalation.allowTimedBackupEscalation,
      dedupKey: p0.dedupKey,
      incidentKey: p0.incidentKey,
      stateFingerprint: fp,
      sourceChannel: p0.sourceChannel,
      threadId: p0.threadId,
      sender: p0.sender,
      title: p0.title,
      summary: `${p0.summary}（系统核验依据：${p0.evidenceRef}）`,
    });

    this.emergencyCooldownByKey.set(p0.incidentKey, nowMs);
    this.emergencyWindowTimestamps.push(nowMs);
    if (dispatchResult.status === "sent") {
      this.incidentLedger.recordDelivery({
        incidentKey: dispatchResult.incidentKey,
        dedupKey: p0.dedupKey,
        fingerprint: fp,
        surfaces: dispatchResult.deliveredChannels,
        sourceChannel: p0.sourceChannel,
        threadId: p0.threadId,
      });
    }
    const metric = recordMetric(dispatchResult.status === "sent", p0.incidentKey);
    return {
      action: "deterministic_p0_single_channel_fallback",
      fault: metric,
      deliveredChannel: singleTarget,
      dispatchResult,
      reason: `模型异常期间经系统硬验证 P0 走单通道（${singleTarget}）去重确定性兜底`,
    };
  }
}
