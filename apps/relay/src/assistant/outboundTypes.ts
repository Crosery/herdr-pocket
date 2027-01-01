import type {
  AssistantCollapsibleDetail,
  AssistantInlineAction,
  AssistantInlineAnchor,
  AssistantItem,
  AssistantMediaKind,
  AssistantOrigin,
  AssistantOriginChannel,
  AssistantReachoutChannel,
  AssistantTriageTier,
  Notice,
} from "@herdr-pocket/protocol";
import type { EvidenceReceipt } from "./proactiveEvidenceGate.ts";
import type { InboundTurnOutreachContext } from "./inboundTurnOutreachGuard.ts";

export interface OutboundMediaAttachment {
  assetId: string;
  url: string;
  kind: AssistantMediaKind;
  mimeType: string;
  bytes: Uint8Array;
  size: number;
  label: string;
  caption?: string;
  tags?: string[];
  width?: number;
  height?: number;
  durationSec?: number;
  pluginId?: string;
}

export interface OutboundAdapterPayload {
  phoneTarget?: {connectorId:string;replyInThread:boolean;humanConfirmed:boolean};
  channel: AssistantReachoutChannel;
  urgency: "normal" | "urgent";
  tier: AssistantTriageTier;
  incidentKey: string;
  dedupKey: string;
  title: string;
  text: string;
  plainText: string;
  actionHint?: string;
  sourceChannel?: AssistantOriginChannel;
  sender?: string;
  threadId?: string;
  replyToMessageId?: string;
  chatType?: AssistantOrigin["chatType"];
  agent?: string;
  taskId?: string;
  anchors?: AssistantInlineAnchor[];
  collapsibleDetails?: AssistantCollapsibleDetail[];
  actions?: AssistantInlineAction[];
  media?: OutboundMediaAttachment[];
  notice?: Notice;
}

export interface OutboundAdapterResult {
  ok: boolean;
  externalMessageId?: string;
  error?: string;
}

export type OutboundChannelAdapter = (payload: OutboundAdapterPayload) => Promise<OutboundAdapterResult>;

export type OutboundChannelAdapterMap = Partial<Record<AssistantReachoutChannel, OutboundChannelAdapter>>;

export interface NotifyOwnerRequest {
  /** Trusted API callers may explicitly list multiple targets. Model-facing callers must set this from owner intent. */
  userExplicitDualChannel?: boolean;
  urgency: "normal" | "urgent";
  channels?: readonly AssistantReachoutChannel[];
  sourceChannel?: AssistantOriginChannel;
  dedupKey: string;
  /** Optional explicit incident instance key; when omitted, a fresh incidentKey opens on recurrence/state change after ack. */
  incidentKey?: string;
  stateFingerprint?: string;
  title: string;
  summary: string;
  actionHint?: string;
  sender?: string;
  threadId?: string;
  space?: string;
  agent?: string;
  taskId?: string;
  escalateBackup?: boolean;
  /** Optional delayed second-wave backup escalation channels + delay (cancelled immediately on Ack-Stop). */
  followupEscalation?: {
    delayMs: number;
    channels: readonly AssistantReachoutChannel[];
  };
  /** Optional ordered multi-wave follow-up escalations chained sequentially until Ack-Stop or `close()`. */
  followupWaves?: ReadonlyArray<{
    delayMs: number;
    channels: readonly AssistantReachoutChannel[];
  }>;
  collapsibleDetails?: AssistantCollapsibleDetail[];
  anchors?: AssistantInlineAnchor[];
  actions?: AssistantInlineAction[];
  /** Optional sealed Read-Before-Notify evidence receipt verified by the gateway. */
  evidenceReceipt?: EvidenceReceipt;
  /** When true, missing or invalid `evidenceReceipt` hard-blocks outbound dispatch. */
  requireEvidenceReceipt?: boolean;
  /** When true and non-urgent, suppresses cross-channel outreach in favor of origin reply. */
  originResolvable?: boolean;
  /** True when initiated by a trusted system-verified P0 hardware/platform monitor. */
  systemVerifiedEmergency?: boolean;
  /** Opt-in ONLY for system-verified true P0 emergency chasing across backup IMs after Wave 1 succeeds. */
  allowEmergencyMultiChannelChase?: boolean;
  /** Optional external-IM-specific text separated from short TTS `summary` and private `details`. */
  externalImText?: string;
  /** Optional interactive inbound-turn context enforced on non-`woken` turns before any external/local urgent blast. */
  inboundTurn?: InboundTurnOutreachContext;
}

export interface ChannelReplyRequest {
  phoneTarget?: OutboundAdapterPayload["phoneTarget"];
  ownerDirectedSplitMedia?: boolean;
  turnId?: string;
  userExplicitDualChannel?: boolean;
  targetChannel: "wechat" | "feishu" | "qq" | "wecom" | "dingtalk";
  chatType: "dm" | "group";
  threadId?: string;
  replyToMessageId?: string;
  text: string;
  media?: OutboundMediaAttachment[];
  originChannel?: AssistantOriginChannel;
  confirmed?: boolean;
  dedupKey?: string;
  /** Optional linked incident key checked against cross-surface Ack-Stop before sending. */
  incidentKey?: string;
}

export type OutboundDispatchStatus =
  | "sent"
  | "suppressed_dedup"
  | "suppressed_acked"
  | "suppressed_missing_evidence"
  | "suppressed_origin_first"
  | "suppressed_copy_gate"
  | "suppressed_model_fault"
  | "suppressed_quiet_hours" | "suppressed_owner_rule"
  | "suppressed_rate_limit"
  | "needs_confirm"
  | "failed";

export interface OutboundAuditEntry {
  id: string;
  ts: number;
  kind: "notify_owner" | "proactive_notice" | "channel_reply" | "escalation_wave";
  status: OutboundDispatchStatus;
  urgency: "normal" | "urgent";
  tier: AssistantTriageTier;
  dedupKey: string;
  incidentKey: string;
  sourceChannel?: AssistantOriginChannel;
  requestedChannels: AssistantReachoutChannel[];
  deliveredChannels: AssistantReachoutChannel[];
  failedChannels: Array<{ channel: AssistantReachoutChannel; error: string }>;
  latencyMs: number;
  reason?: string;
}

export interface OutboundDispatchResult {
  status: OutboundDispatchStatus;
  incidentKey: string;
  dedupKey: string;
  deliveredChannels: AssistantReachoutChannel[];
  failedChannels: Array<{ channel: AssistantReachoutChannel; error: string }>;
  notice?: Notice;
  mirroredItem?: AssistantItem;
  reason?: string;
  audit: OutboundAuditEntry;
}
