/**
 * Pure state-machine policy for on-demand single-channel staggered outreach
 * (QQ <-> WeChat paired backup escalation with cross-surface Ack-Stop and
 * silent Today Feed routing for low-value routine completions).
 */
import {
  URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS,
  URGENT_ESCALATION_AWAY_WAVE_DELAY_MS,
  type AssistantOriginChannel,
  type AssistantReachoutChannel,
  type OwnerActivitySnapshot,
} from "@herdr-pocket/protocol";
import { awayDelay, isSocialChannel } from "./smartOutreachPolicy.ts";

/** Wait window (ms) while owner is active in Pocket before stepping to first external IM. */
export const CHANNEL_ESCALATION_ACTIVE_POCKET_DELAY_MS = URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS;
/** Unread wait window (ms) on primary IM before escalating to paired backup IM (QQ <-> WeChat). */
export const CHANNEL_ESCALATION_UNREAD_WINDOW_MS = URGENT_ESCALATION_AWAY_WAVE_DELAY_MS;

const DEFAULT_SOCIAL_ESCALATION_ORDER: readonly AssistantReachoutChannel[] = ["qq", "wechat", "feishu", "wecom", "dingtalk"];
const POCKET_LOCAL_CHANNELS: readonly AssistantReachoutChannel[] = ["desktop_notify", "phone_push"];
const PAIRED_BACKUP_CHANNEL: Readonly<Partial<Record<AssistantReachoutChannel, AssistantReachoutChannel>>> = {
  qq: "wechat",
  wechat: "qq",
};

export type EscalationDeliveryMode = "silent_today_feed" | "single_channel_primary" | "staggered_backup_escalation";
export type EscalationSink = "today_feed" | "local_pocket" | "single_social_im";
export type EscalationPriority = "low" | "normal" | "high" | "critical";
export type EscalationStatePhase = "settled_today_feed" | "primary_sent" | "backup_escalated" | "stopped_acked";

export interface ChannelEscalationStep {
  readonly channel: AssistantReachoutChannel;
  readonly delayMs: number;
  readonly reason: "active_pocket_timeout" | "paired_unread_escalation" | "emergency_chase";
}

export interface ChannelEscalationPolicyInput {
  readonly urgency: "normal" | "urgent";
  readonly priority?: EscalationPriority;
  readonly requiresOwnerDecision?: boolean;
  readonly routineCompletion?: boolean;
  readonly systemVerifiedEmergency?: boolean;
  readonly allowEmergencyMultiChannelChase?: boolean;
  readonly escalateBackupOverride?: boolean;
  readonly sourceChannel?: AssistantOriginChannel;
  readonly explicitChannel?: AssistantReachoutChannel;
  readonly boundChannels: readonly AssistantReachoutChannel[];
  readonly configuredPriority?: readonly AssistantReachoutChannel[];
  readonly ownerActivity?: OwnerActivitySnapshot | null;
  readonly activePocketDelayMs?: number;
  readonly unreadWindowMs?: number;
}

export interface ChannelEscalationDecision {
  readonly mode: EscalationDeliveryMode; readonly sink: EscalationSink;
  readonly primaryChannel: AssistantReachoutChannel | null;
  readonly externalWave1Channel: AssistantReachoutChannel | null;
  readonly localWave1Channels: readonly AssistantReachoutChannel[];
  readonly pairedBackupChannel: AssistantReachoutChannel | null;
  readonly escalateBackup: boolean; readonly allowTimedBackupEscalation: boolean;
  readonly allowMultiChannelChase: boolean;
  readonly followupWaves: readonly ChannelEscalationStep[];
  readonly failoverBackupChannels: readonly AssistantReachoutChannel[];
  readonly unreadWindowMs: number; readonly rationale: string;
}

export function getPairedBackupChannel(channel: AssistantReachoutChannel | null | undefined): AssistantReachoutChannel | null {
  return channel ? PAIRED_BACKUP_CHANNEL[channel] ?? null : null;
}

export function isLowValueRoutineEvent(
  input: Pick<ChannelEscalationPolicyInput, "urgency" | "priority" | "routineCompletion" | "requiresOwnerDecision" | "systemVerifiedEmergency" | "explicitChannel">,
): boolean {
  if (input.systemVerifiedEmergency || input.requiresOwnerDecision) return false;
  if (input.priority === "high" || input.priority === "critical") return false;
  if (input.routineCompletion) return true;
  return input.urgency === "normal" && !input.explicitChannel;
}

function rankBoundSocialChannels(input: Pick<ChannelEscalationPolicyInput, "boundChannels" | "configuredPriority" | "explicitChannel" | "sourceChannel" | "ownerActivity">): AssistantReachoutChannel[] {
  const boundSet = new Set(input.boundChannels);
  const ranked = [
    ...new Set<AssistantReachoutChannel>([
      ...(input.explicitChannel && isSocialChannel(input.explicitChannel) ? [input.explicitChannel] : []),
      ...(input.ownerActivity?.recentImChannelsByRecency ?? []),
      ...(input.configuredPriority ?? []),
      ...DEFAULT_SOCIAL_ESCALATION_ORDER,
    ]),
  ].filter((ch) => isSocialChannel(ch) && boundSet.has(ch) && ch !== input.sourceChannel);
  if (!ranked.length && input.sourceChannel && isSocialChannel(input.sourceChannel as AssistantReachoutChannel) && boundSet.has(input.sourceChannel as AssistantReachoutChannel)) {
    ranked.push(input.sourceChannel as AssistantReachoutChannel);
  }
  return ranked;
}

function orderBackupAfterPrimary(primary: AssistantReachoutChannel, remaining: readonly AssistantReachoutChannel[]): { pairedBackup: AssistantReachoutChannel | null; ordered: AssistantReachoutChannel[] } {
  const pair = getPairedBackupChannel(primary);
  const pairedBackup = pair && remaining.includes(pair) ? pair : null;
  return pairedBackup ? { pairedBackup, ordered: [pairedBackup, ...remaining.filter((ch) => ch !== pairedBackup)] } : { pairedBackup: null, ordered: [...remaining] };
}

/** Evaluates on-demand single-channel staggered escalation (strictly 1 Wave-1 IM, paired unread backup, silent routine feed). */
export function evaluateChannelEscalationPolicy(input: ChannelEscalationPolicyInput): ChannelEscalationDecision {
  const boundSet = new Set(input.boundChannels);
  const availableLocal = POCKET_LOCAL_CHANNELS.filter((ch) => boundSet.has(ch));
  const localWave1Channels: AssistantReachoutChannel[] = availableLocal.length ? availableLocal : [...POCKET_LOCAL_CHANNELS];
  const primaryLocal: AssistantReachoutChannel =
    input.ownerActivity?.lastPocketSurface === "mobile" && localWave1Channels.includes("phone_push")
      ? "phone_push"
      : localWave1Channels[0] ?? "desktop_notify";
  const activeDelayMs = Math.max(1, Math.round(input.activePocketDelayMs ?? CHANNEL_ESCALATION_ACTIVE_POCKET_DELAY_MS));
  const unreadWindowMs = awayDelay(input.unreadWindowMs ?? CHANNEL_ESCALATION_UNREAD_WINDOW_MS);

  if (isLowValueRoutineEvent(input)) {
    return {
      mode: "silent_today_feed", sink: "today_feed", primaryChannel: primaryLocal,
      externalWave1Channel: null, localWave1Channels, pairedBackupChannel: null,
      escalateBackup: false, allowTimedBackupEscalation: false, allowMultiChannelChase: false,
      followupWaves: [], failoverBackupChannels: [], unreadWindowMs, rationale: "low_value_routine_silent_today_feed",
    };
  }

  const rankedSocial = rankBoundSocialChannels(input);
  const highOrApproval = Boolean(input.requiresOwnerDecision || input.priority === "high" || input.priority === "critical" || input.systemVerifiedEmergency);
  if (input.urgency === "normal" && !highOrApproval) {
    const explicitSocial = input.explicitChannel && isSocialChannel(input.explicitChannel) && boundSet.has(input.explicitChannel) ? input.explicitChannel : null;
    return {
      mode: explicitSocial ? "single_channel_primary" : "silent_today_feed",
      sink: explicitSocial ? "single_social_im" : "today_feed",
      primaryChannel: explicitSocial ?? primaryLocal, externalWave1Channel: explicitSocial,
      localWave1Channels: explicitSocial ? [] : localWave1Channels, pairedBackupChannel: null,
      escalateBackup: false, allowTimedBackupEscalation: false, allowMultiChannelChase: false,
      followupWaves: [], failoverBackupChannels: [], unreadWindowMs,
      rationale: explicitSocial ? "normal_single_explicit_social" : "normal_local_today_feed",
    };
  }

  const allowFullChase = Boolean(input.systemVerifiedEmergency && input.allowEmergencyMultiChannelChase);
  const eligibleForBackup =
    input.escalateBackupOverride === false
      ? false
      : Boolean(highOrApproval || input.allowEmergencyMultiChannelChase || input.escalateBackupOverride === true);
  if (Boolean(input.ownerActivity?.isActiveInPocket) && !input.explicitChannel) {
    const firstSocial = rankedSocial[0] ?? null;
    const afterFirst = firstSocial ? orderBackupAfterPrimary(firstSocial, rankedSocial.slice(1)) : { pairedBackup: null, ordered: [] };
    const ladder = firstSocial
      ? [firstSocial, ...(eligibleForBackup ? (allowFullChase ? afterFirst.ordered : afterFirst.ordered.slice(0, 1)) : afterFirst.ordered)]
      : [];
    const followupWaves: ChannelEscalationStep[] = ladder.map((channel, idx) => ({
      channel, delayMs: idx === 0 ? activeDelayMs : unreadWindowMs,
      reason: idx === 0 ? "active_pocket_timeout" : idx === 1 ? "paired_unread_escalation" : "emergency_chase",
    }));
    return {
      mode: eligibleForBackup && ladder.length > 1 ? "staggered_backup_escalation" : "single_channel_primary",
      sink: "local_pocket", primaryChannel: primaryLocal, externalWave1Channel: null, localWave1Channels,
      pairedBackupChannel: afterFirst.pairedBackup, escalateBackup: eligibleForBackup && ladder.length > 0,
      allowTimedBackupEscalation: eligibleForBackup && ladder.length > 1, allowMultiChannelChase: allowFullChase,
      followupWaves, failoverBackupChannels: rankedSocial, unreadWindowMs,
      rationale: eligibleForBackup ? "urgent_active_pocket_then_staggered_im" : "urgent_active_pocket_first",
    };
  }

  const primarySocial = rankedSocial[0] ?? null;
  if (!primarySocial) {
    return {
      mode: "single_channel_primary", sink: "local_pocket", primaryChannel: primaryLocal,
      externalWave1Channel: null, localWave1Channels, pairedBackupChannel: null,
      escalateBackup: false, allowTimedBackupEscalation: false, allowMultiChannelChase: false,
      followupWaves: [], failoverBackupChannels: [], unreadWindowMs, rationale: "urgent_local_only_no_social_bound",
    };
  }

  const { pairedBackup, ordered } = orderBackupAfterPrimary(primarySocial, rankedSocial.slice(1));
  const shouldArmBackup = eligibleForBackup && ordered.length > 0;
  const scheduledTargets = shouldArmBackup ? (allowFullChase ? ordered : ordered.slice(0, 1)) : [];
  const followupWaves: ChannelEscalationStep[] = scheduledTargets.map((channel, idx) => ({
    channel, delayMs: unreadWindowMs,
    reason: idx === 0 && (channel === pairedBackup || !allowFullChase) ? "paired_unread_escalation" : "emergency_chase",
  }));
  return {
    mode: shouldArmBackup ? "staggered_backup_escalation" : "single_channel_primary",
    sink: "single_social_im", primaryChannel: primarySocial, externalWave1Channel: primarySocial,
    localWave1Channels, pairedBackupChannel: pairedBackup, escalateBackup: shouldArmBackup,
    allowTimedBackupEscalation: shouldArmBackup, allowMultiChannelChase: allowFullChase,
    followupWaves, failoverBackupChannels: ordered, unreadWindowMs,
    rationale: shouldArmBackup
      ? pairedBackup ? `staggered_paired_backup_${primarySocial}_to_${pairedBackup}` : "staggered_backup_next_social"
      : "single_channel_primary_only",
  };
}

export interface ChannelEscalationState {
  readonly incidentKey: string; readonly phase: EscalationStatePhase;
  readonly dispatchedChannels: readonly AssistantReachoutChannel[];
  readonly pendingBackupChannel: AssistantReachoutChannel | null;
  readonly escalateAtMs: number | null;
  readonly ackedSurface?: string; readonly ackedAtMs?: number;
  readonly cancelledPendingBackup: boolean;
}

export type ChannelEscalationEvent =
  | { readonly type: "unread_window_elapsed"; readonly atMs: number }
  | { readonly type: "owner_ack"; readonly surface: string; readonly atMs: number };

export function createChannelEscalationState(incidentKey: string, decision: ChannelEscalationDecision, nowMs: number): ChannelEscalationState {
  if (decision.mode === "silent_today_feed") {
    return { incidentKey, phase: "settled_today_feed", dispatchedChannels: [], pendingBackupChannel: null, escalateAtMs: null, cancelledPendingBackup: false };
  }
  const firstStep = decision.escalateBackup ? decision.followupWaves[0] ?? null : null;
  return {
    incidentKey, phase: "primary_sent",
    dispatchedChannels: decision.externalWave1Channel ? [decision.externalWave1Channel] : [],
    pendingBackupChannel: firstStep?.channel ?? null,
    escalateAtMs: firstStep ? nowMs + firstStep.delayMs : null,
    cancelledPendingBackup: false,
  };
}

export function transitionChannelEscalation(
  state: ChannelEscalationState, event: ChannelEscalationEvent,
): { readonly state: ChannelEscalationState; readonly dispatchChannel: AssistantReachoutChannel | null } {
  if (event.type === "owner_ack") {
    const hadPending = state.pendingBackupChannel !== null && state.phase === "primary_sent";
    return {
      state: {
        ...state, phase: "stopped_acked", pendingBackupChannel: null, escalateAtMs: null,
        ackedSurface: event.surface, ackedAtMs: event.atMs,
        cancelledPendingBackup: state.cancelledPendingBackup || hadPending,
      },
      dispatchChannel: null,
    };
  }
  if (state.phase === "primary_sent" && state.pendingBackupChannel !== null && state.escalateAtMs !== null && event.atMs >= state.escalateAtMs) {
    const nextChannel = state.pendingBackupChannel;
    return {
      state: { ...state, phase: "backup_escalated", dispatchedChannels: [...state.dispatchedChannels, nextChannel], pendingBackupChannel: null, escalateAtMs: null },
      dispatchChannel: nextChannel,
    };
  }
  return { state, dispatchChannel: null };
}
