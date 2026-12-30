/**
 * Single Outbound Gateway (唯一出站总闸) for Herdr Pocket Relay Assistant.
 *
 * All proactive owner reachouts (`notify_owner`), cross-channel backup alerts,
 * and external IM replies (`reply_wechat`, `reply_feishu_dm`, `reply_feishu_group`, `reply_qq`)
 * pass through this single arbitration choke point enforcing:
 *   1. Deterministic state-fingerprint deduplication (0 repeat spam across any time gap).
 *   2. Cross-channel Ack-Stop (owner read/ack/reply on ANY channel immediately halts follow-up escalations).
 *   3. Autonomous-first 3-tier rate limiting & quiet-hours gating (Tier 2 urgent breaks quiet hours safely).
 *   4. Cross-channel group write confirmation gate (fail-closed unless explicitly confirmed).
 *   5. Secret/credential redaction before any external dispatch.
 *   6. Bidirectional timeline mirroring (external channel + Herdr Pocket timeline stay 100% consistent).
 */
import { randomUUID } from "node:crypto";
import {
  INLINE_PROSE_DETAIL_MAX_ITEMS,
  OUTBOUND_LEDGER_MAX_ENTRIES,
  OUTBOUND_MAX_PER_WINDOW_NORMAL,
  OUTBOUND_MAX_PER_WINDOW_URGENT,
  OUTBOUND_RATE_LIMIT_WINDOW_MS,
  channelDisplayLabel,
  normalizeOriginChannel,
  normalizeReachoutChannel,
  type AssistantCollapsibleDetail,
  type AssistantInlineAction,
  type AssistantInlineAnchor,
  type AssistantItem,
  type AssistantItemAttachment,
  type AssistantMediaKind,
  type AssistantOrigin,
  type AssistantOriginChannel,
  type AssistantReachoutChannel,
  type AssistantTriageTier,
  type Notice,
} from "@herdr-pocket/protocol";
import { evaluateOwnerOutreachConstraints, type OwnerOutreachConstraint } from "./ownerOutreachConstraints.ts";
import { isBoilerplate, planEscalationWaves, sendFirstAvailable, type EscalationWave, type EscalationOptions } from "./smartOutreachPolicy.ts";
import { ReplyEscalation } from "./replyEscalation.ts";
import { verifyEvidenceReceipt, type EvidenceReceipt } from "./proactiveEvidenceGate.ts";
import {
  evaluateInboundTurnOutreachGuard,
  mapInboundGuardBlockStatus,
  type InboundTurnOutreachContext,
} from "./inboundTurnOutreachGuard.ts";
import {
  evaluateOutboundDecisionAndCopyGate,
  formatCleanExternalOutreachText,
  sanitizeLocalNoticeForCopyGate,
} from "./proactiveOutboundCopyGuard.ts";
import {
  buildReachoutActions,
  buildReachoutAnchors,
  computeStateHash,
  extractIncidentKeywords,
  isStructuralGroupThreadId,
  isWithinQuietHours,
  normalizeFingerprintInput,
  sanitizeOutboundProse,
  selectScopedAckIncidents,
  serializePendingEscalationState,
  type SerializedPendingWave,
} from "./outboundFormatters.ts";
export {
  GROUP_THREAD_ID_RE,
  dedupeConsecutiveAnchorSegments,
  formatInlineAnchorLabel,
  isStructuralGroupThreadId,
  redactOutboundSecrets,
} from "./outboundFormatters.ts";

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

export interface PersistedIncidentRecord {
  incidentKey: string;
  dedupKey: string;
  stateFingerprint: string;
  urgency: "normal" | "urgent";
  sourceChannel?: AssistantOriginChannel;
  threadId?: string;
  title?: string;
  sender?: string;
  agent?: string;
  keywords?: string[];
  deliveredChannels: AssistantReachoutChannel[];
  createdAt: number;
  updatedAt: number;
  acknowledged: boolean;
  acknowledgedAt?: number;
  acknowledgedBy?: string;
  noticeId?: string;
  allowEmergencyMultiChannelChase?: boolean; systemVerifiedEmergency?: boolean;
  pendingWaves?: SerializedPendingWave[];
  pendingDeliveryPayload?: { notice: Notice; plainText: string; actionHint?: string };
}

export interface OutboundGatewayLedgerSnapshot {
  version: 1;
  incidents: PersistedIncidentRecord[];
  dedupFingerprints: Array<[string, string]>;
  incidentSeqByDedupKey: Array<[string, number]>;
}

interface ActiveIncidentRecord {
  incidentKey: string;
  dedupKey: string;
  stateFingerprint: string;
  urgency: "normal" | "urgent";
  sourceChannel?: AssistantOriginChannel;
  threadId?: string;
  title?: string;
  sender?: string;
  agent?: string;
  keywords?: string[];
  deliveredChannels: Set<AssistantReachoutChannel>;
  createdAt: number;
  updatedAt: number;
  acknowledged: boolean;
  acknowledgedAt?: number;
  acknowledgedBy?: string;
  noticeId?: string;
  superseded?: boolean;
  stopped?: boolean;
  allowEmergencyMultiChannelChase?: boolean; systemVerifiedEmergency?: boolean;
  escalationTimer?: ReturnType<typeof setTimeout>;
  armedWave?: SerializedPendingWave & { dueAt: number };
  pendingWaves?: SerializedPendingWave[];
  pendingDeliveryPayload?: { notice: Notice; plainText: string; actionHint?: string };
}

export interface SingleOutboundGatewayDeps {
  getOwnerActivity?: () => EscalationOptions["ownerActivity"]; getOwnerOutreachConstraints?: () => OwnerOutreachConstraint[];
  activePocketDelayMs?: number;
  awayWaveDelayMs?: number;
  adapters?: OutboundChannelAdapterMap;
  getBoundChannels?: () => AssistantReachoutChannel[];
  onMirrorTimelineItem?: (item: AssistantItem) => void;
  onEmitTimelineNotice?: (notice: Notice) => void;
  onUpdateNoticeAck?: (incidentKey: string, ack: { acknowledgedAt: number; acknowledgedBy: string }) => void;
  onPersistLedger?: (snapshot: OutboundGatewayLedgerSnapshot) => void;
  initialLedger?: OutboundGatewayLedgerSnapshot | null;
  onLog?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  quietHours?: { startHour: number; endHour: number };
  /** When true, every `notifyOwner` call MUST supply a valid sealed `EvidenceReceipt`. */
  enforceEvidenceGate?: boolean;
  now?: () => number;
}

const DEFAULT_ADAPTER_CHANNELS: readonly AssistantReachoutChannel[] = ["phone_push", "desktop_notify"];
const LOCAL_NOTIFY_CHANNEL_SET = new Set<AssistantReachoutChannel>(["phone_push", "desktop_notify"]);

export class SingleOutboundGateway {
  private readonly deps: SingleOutboundGatewayDeps;
  private readonly adapters: OutboundChannelAdapterMap;
  private readonly now: () => number;
  private readonly incidents = new Map<string, ActiveIncidentRecord>();
  private readonly dedupFingerprints = new Map<string, string>();
  private readonly incidentSeqByDedupKey = new Map<string, number>();
  private readonly auditLog: OutboundAuditEntry[] = [];
  private readonly normalWindowTimestamps: number[] = [];
  private readonly urgentWindowTimestamps: number[] = [];
  private closed = false;
  private readonly replies = new ReplyEscalation();

  private plan(opts: EscalationOptions) {
    const configuredChannels = this.deps.getBoundChannels?.() ?? [];
    return planEscalationWaves({
      ...opts, configuredChannels, boundChannels: this.availableChannels(configuredChannels), ownerActivity: this.deps.getOwnerActivity?.(),
      activePocketDelayMs: this.deps.activePocketDelayMs, awayWaveDelayMs: this.deps.awayWaveDelayMs,
    });
  }

  /** Publish the reservation before the first await so retries and owner replies see it. */
  private reserve(notice: Notice, stateFingerprint: string, urgency: NotifyOwnerRequest["urgency"], latest?: ActiveIncidentRecord) {
    const incidentKey = notice.incidentKey!;
    const dedupKey = notice.dedupKey!;
    for (const stale of [latest, this.incidents.get(incidentKey)]) {
      if (!stale || stale.acknowledged) continue;
      stale.superseded = true;
      clearTimeout(stale.escalationTimer);
    }
    const rec: ActiveIncidentRecord = {
      incidentKey, dedupKey, stateFingerprint, urgency, sourceChannel: notice.origin?.channel,
      threadId: notice.origin?.threadId, title: notice.title, sender: notice.origin?.sender, agent: notice.agent,
      keywords: extractIncidentKeywords([notice.title, notice.body, notice.origin?.sender, notice.agent]),
      deliveredChannels: new Set(), createdAt: latest && !latest.acknowledged ? latest.createdAt : notice.ts,
      updatedAt: this.now(), acknowledged: false, noticeId: notice.id,
    };
    this.rememberDedupFingerprint(dedupKey, stateFingerprint);
    this.rememberIncident(rec);
    this.persistLedger();
    return rec;
  }

  private stopped(rec: ActiveIncidentRecord) {
    return Boolean(this.closed || rec.stopped || rec.acknowledged || rec.superseded || this.incidents.get(rec.incidentKey) !== rec);
  }

  constructor(deps: SingleOutboundGatewayDeps = {}) {
    this.deps = deps;
    this.adapters = { ...(deps.adapters ?? {}) };
    this.now = deps.now ?? Date.now;
    if (deps.initialLedger) {
      this.hydrateLedger(deps.initialLedger);
    }
  }

  /** Serializes bounded incident & fingerprint ledgers for durable SQLite/file persistence. */
  exportLedgerSnapshot(): OutboundGatewayLedgerSnapshot {
    const incidents: PersistedIncidentRecord[] = [];
    for (const rec of this.incidents.values()) {
      incidents.push({
        incidentKey: rec.incidentKey,
        dedupKey: rec.dedupKey,
        stateFingerprint: rec.stateFingerprint,
        urgency: rec.urgency,
        ...(rec.sourceChannel ? { sourceChannel: rec.sourceChannel } : {}),
        ...(rec.threadId ? { threadId: rec.threadId } : {}),
        ...(rec.title ? { title: rec.title } : {}),
        ...(rec.sender ? { sender: rec.sender } : {}),
        ...(rec.agent ? { agent: rec.agent } : {}),
        ...(rec.keywords?.length ? { keywords: [...rec.keywords] } : {}),
        deliveredChannels: [...rec.deliveredChannels],
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        acknowledged: rec.acknowledged,
        ...(rec.acknowledgedAt !== undefined ? { acknowledgedAt: rec.acknowledgedAt } : {}),
        ...(rec.acknowledgedBy ? { acknowledgedBy: rec.acknowledgedBy } : {}),
        ...(rec.noticeId ? { noticeId: rec.noticeId } : {}),
        ...(serializePendingEscalationState(rec) ?? {}),
      });
    }
    return {
      version: 1,
      incidents: incidents.slice(-OUTBOUND_LEDGER_MAX_ENTRIES),
      dedupFingerprints: [...this.dedupFingerprints.entries()].slice(-OUTBOUND_LEDGER_MAX_ENTRIES),
      incidentSeqByDedupKey: [...this.incidentSeqByDedupKey.entries()].slice(-OUTBOUND_LEDGER_MAX_ENTRIES),
    };
  }

  private hydrateLedger(snapshot: OutboundGatewayLedgerSnapshot): void {
    if (!snapshot || snapshot.version !== 1) return;
    if (Array.isArray(snapshot.dedupFingerprints)) {
      for (const [k, v] of snapshot.dedupFingerprints.slice(-OUTBOUND_LEDGER_MAX_ENTRIES)) {
        if (typeof k === "string" && typeof v === "string") {
          this.dedupFingerprints.set(k, v);
        }
      }
    }
    if (Array.isArray(snapshot.incidentSeqByDedupKey)) {
      for (const [k, v] of snapshot.incidentSeqByDedupKey.slice(-OUTBOUND_LEDGER_MAX_ENTRIES)) {
        if (typeof k === "string" && typeof v === "number" && Number.isFinite(v)) {
          this.incidentSeqByDedupKey.set(k, v);
        }
      }
    }
    if (Array.isArray(snapshot.incidents)) {
      for (const item of snapshot.incidents.slice(-OUTBOUND_LEDGER_MAX_ENTRIES)) {
        if (!item?.incidentKey || !item?.dedupKey) continue;
        const rec: ActiveIncidentRecord = {
          incidentKey: item.incidentKey,
          dedupKey: item.dedupKey,
          stateFingerprint: item.stateFingerprint || "",
          urgency: item.urgency === "urgent" ? "urgent" : "normal",
          ...(item.sourceChannel ? { sourceChannel: item.sourceChannel } : {}),
          ...(item.threadId ? { threadId: item.threadId } : {}),
          ...(item.title ? { title: item.title } : {}),
          ...(item.sender ? { sender: item.sender } : {}),
          ...(item.agent ? { agent: item.agent } : {}),
          ...(Array.isArray(item.keywords) ? { keywords: item.keywords } : {}),
          deliveredChannels: new Set(Array.isArray(item.deliveredChannels) ? item.deliveredChannels : []),
          createdAt: Number(item.createdAt) || this.now(),
          updatedAt: Number(item.updatedAt) || this.now(),
          acknowledged: Boolean(item.acknowledged),
          ...(item.acknowledgedAt !== undefined ? { acknowledgedAt: item.acknowledgedAt } : {}),
          ...(item.acknowledgedBy ? { acknowledgedBy: item.acknowledgedBy } : {}),
          ...(item.noticeId ? { noticeId: item.noticeId } : {}),
          ...(item.allowEmergencyMultiChannelChase ? { allowEmergencyMultiChannelChase: true } : {}),
        };
        this.incidents.set(item.incidentKey, rec);
        if (!rec.acknowledged && Array.isArray(item.pendingWaves) && item.pendingWaves.length > 0 && item.pendingDeliveryPayload) {
          rec.pendingWaves = item.pendingWaves.map((w) => ({
            delayMs: w.delayMs,
            channels: [...w.channels],
            ...(w.dueAt !== undefined ? { dueAt: w.dueAt } : {}),
          }));
          this.scheduleNextEscalationWave(
            rec,
            item.pendingDeliveryPayload.notice,
            item.pendingDeliveryPayload.plainText,
            item.pendingDeliveryPayload.actionHint,
            { skipPersist: true },
          );
        }
      }
    }
  }

  private persistLedger(): void {
    if (!this.deps.onPersistLedger) return;
    try {
      this.deps.onPersistLedger(this.exportLedgerSnapshot());
    } catch {
      // Never allow persistence error to break live alert dispatch
    }
  }

  /** Registers or replaces an outbound delivery adapter (e.g., Feishu bridge, WeChat, QQ, phone push). */
  registerAdapter(channel: AssistantReachoutChannel, adapter: OutboundChannelAdapter): void {
    this.adapters[channel] = adapter;
  }

  /** Removes a previously registered outbound delivery adapter when its connector is disabled or removed. */
  unregisterAdapter(channel: AssistantReachoutChannel): void {
    delete this.adapters[channel];
  }

  /** Returns all channels currently capable of outbound delivery (bound connectors + registered adapters). */
  availableChannels(configured = this.deps.getBoundChannels?.() ?? []): AssistantReachoutChannel[] {
    const out = new Set<AssistantReachoutChannel>(DEFAULT_ADAPTER_CHANNELS);
    for (const ch of Object.keys(this.adapters) as AssistantReachoutChannel[]) {
      if (this.adapters[ch]) out.add(ch);
    }
    for (const ch of configured) {
      out.add(ch);
    }
    return [...out];
  }

  /** Returns active (unacknowledged) incident keys currently tracked for Ack-Stop. */
  activeIncidentKeys(): string[] {
    const out: string[] = [];
    for (const rec of this.incidents.values()) {
      if (!rec.acknowledged) out.push(rec.incidentKey);
    }
    return out;
  }

  /** Returns true if the incident/dedup key has already been acknowledged on any channel. */
  isAcknowledged(incidentOrDedupKey: string): boolean {
    const rec = this.incidents.get(incidentOrDedupKey);
    return Boolean(rec?.acknowledged);
  }

  /** Returns a shallow snapshot of the outbound audit log for telemetry and benchmarks. */
  getAuditLog(): readonly OutboundAuditEntry[] {
    return this.auditLog;
  }

  /**
   * Marks an incident acknowledged (Ack-Stop): immediately cancels any pending follow-up
   * escalation timers, suppresses repeat notifications for this incident, and mirrors the ack state.
   */
  acknowledge(
    incidentKey: string,
    meta: { channel: AssistantOriginChannel; actor?: string },
  ): { acknowledged: boolean; stoppedTimers: number; incidentKey: string } {
    const key = incidentKey.trim();
    if (!key) return { acknowledged: false, stoppedTimers: 0, incidentKey: key };
    const ts = this.now();
    const by = meta.actor
      ? `${channelDisplayLabel(meta.channel)} · ${meta.actor}`
      : channelDisplayLabel(meta.channel);

    this.replies.stop(key);
    let stoppedTimers = 0;
    let matched = false;
    for (const rec of this.incidents.values()) {
      if (rec.incidentKey === key || rec.dedupKey === key) {
        matched = true;
        if (rec.escalationTimer) {
          clearTimeout(rec.escalationTimer);
          rec.escalationTimer = undefined;
          stoppedTimers += 1;
        }
        rec.armedWave = undefined;
        rec.pendingDeliveryPayload = undefined;
        if (rec.pendingWaves?.length) {
          rec.pendingWaves = [];
        }
        if (!rec.acknowledged) {
          rec.acknowledged = true;
          rec.acknowledgedAt = ts;
          rec.acknowledgedBy = by;
          rec.updatedAt = ts;
        }
      }
    }
    if (!matched) {
      this.rememberIncident({
        incidentKey: key,
        dedupKey: key,
        stateFingerprint: "acked",
        urgency: "urgent",
        deliveredChannels: new Set(),
        createdAt: ts,
        updatedAt: ts,
        acknowledged: true,
        acknowledgedAt: ts,
        acknowledgedBy: by,
      });
    }
    this.persistLedger();
    this.deps.onUpdateNoticeAck?.(key, { acknowledgedAt: ts, acknowledgedBy: by });
    this.deps.onLog?.("info", `outbound ack-stop recorded for ${key}`, {
      incidentKey: key,
      channel: meta.channel,
      stoppedTimers,
    });
    return { acknowledged: true, stoppedTimers, incidentKey: key };
  }

  /** Finds the most recently updated incident record tracked under a dedupKey. */
  private latestIncidentForDedupKey(dedupKey: string): ActiveIncidentRecord | undefined {
    let latest: ActiveIncidentRecord | undefined;
    for (const rec of this.incidents.values()) {
      if (rec.dedupKey !== dedupKey) continue;
      if (!latest || rec.updatedAt >= latest.updatedAt) {
        latest = rec;
      }
    }
    return latest;
  }

  /**
   * Scoped Cross-channel Ack-Stop trigger:
   * - Explicit `incidentKey` acknowledges ONLY that incident.
   * - Exact `threadId` match acknowledges incidents tied to that thread.
   * - When `text` is provided, matches incidents explicitly referenced by keywords/sender/title/agent,
   *   or matches an unambiguous single active incident on that channel when the owner uses explicit ack phrasing.
   * - Casual unrelated App chat NEVER wipes parallel unrelated P0 incidents.
   */
  acknowledgeFromOwnerActivity(meta: {
    channel: AssistantOriginChannel;
    actor?: string;
    threadId?: string;
    incidentKey?: string;
    agentKey?: string;
    text?: string;
  }): string[] {
    const acked: string[] = [];
    if (meta.incidentKey) {
      const res = this.acknowledge(meta.incidentKey, { channel: meta.channel, actor: meta.actor });
      if (res.acknowledged) acked.push(meta.incidentKey);
      return acked;
    }
    const openIncidents = [...this.incidents.values()].filter((r) => !r.acknowledged);
    const { matched, hasAckIntent } = selectScopedAckIncidents(openIncidents, meta);
    if (!(meta.text ?? "").trim() || hasAckIntent) this.replies.stop();
    for (const rec of matched) {
      this.acknowledge(rec.incidentKey, { channel: meta.channel, actor: meta.actor });
      acked.push(rec.incidentKey);
    }
    return acked;
  }

  /**
   * Primary `notify_owner` execution path through the Single Outbound Gateway.
   *
   * Incident lifecycle vs dedup fingerprint separation:
   * - Explicit `req.incidentKey` targeting an already-acknowledged incident -> `suppressed_acked`.
   * - Same `dedupKey` + unchanged `stateFingerprint` on an acknowledged incident -> `suppressed_acked`.
   * - Same `dedupKey` + NEW `stateFingerprint` (e.g. next-day recurrence or genuinely changed failure state)
   *   after prior ack -> opens a fresh incidentKey (`${dedupKey}#${seq}`) so recurrences are NEVER swallowed.
   */
  async notifyOwner(req: NotifyOwnerRequest): Promise<OutboundDispatchResult> {
    const startedAt = this.now();
    const urgency: "normal" | "urgent" = req.urgency === "urgent" ? "urgent" : "normal";
    const tier: AssistantTriageTier = urgency === "urgent" ? 2 : 1;
    const dedupKey = req.dedupKey.trim() || `notify:${computeStateHash(`${req.title}:${req.summary}`)}`;
    const explicitIncidentKey = req.incidentKey?.trim() || undefined;
    const sourceChannel = req.sourceChannel ? normalizeOriginChannel(req.sourceChannel) : undefined;
    const cleanTitle = sanitizeOutboundProse(req.title).slice(0, 80) || (urgency === "urgent" ? "紧急事项需确认" : "进展同步");
    const cleanSummary = sanitizeOutboundProse(req.summary);
    const cleanExternalImText = req.externalImText ? sanitizeOutboundProse(req.externalImText) : undefined;
    const cleanActionHint = req.actionHint ? sanitizeOutboundProse(req.actionHint) : undefined;

    const stateFingerprint =
      req.stateFingerprint?.trim() ||
      computeStateHash(
        `${urgency}\0${dedupKey}\0${normalizeFingerprintInput(cleanTitle)}\0${normalizeFingerprintInput(cleanSummary)}\0${normalizeFingerprintInput(cleanActionHint ?? "")}`,
      );

    const explicitChannels = (req.channels ?? []).map(normalizeReachoutChannel)
      .filter((ch): ch is AssistantReachoutChannel => Boolean(ch));
    const custom = [...(req.followupEscalation ? [req.followupEscalation] : []), ...(req.followupWaves ?? [])]
      .filter(w => Number.isFinite(w.delayMs) && w.delayMs > 0)
      .flatMap(w => [...new Set(w.channels.map(normalizeReachoutChannel))].flatMap(ch =>
        ch && !explicitChannels.includes(ch) ? [{ delayMs: w.delayMs, channels: [ch] }] : []));
    const plan = this.plan({ urgency, sourceChannel, explicitChannels,
      userExplicitDualChannel: req.userExplicitDualChannel ?? (explicitChannels.length > 1),
      escalateBackup: !custom.length && req.escalateBackup !== false });
    const ownerConstraints = this.deps.getOwnerOutreachConstraints?.() ?? [];
    const wave1Eval = evaluateOwnerOutreachConstraints(ownerConstraints, { title: cleanTitle, summary: cleanExternalImText ?? cleanSummary, dedupKey, channels: plan.wave1Channels, nowMs: startedAt, systemVerifiedEmergency: req.systemVerifiedEmergency });
    const targetChannels = wave1Eval.allowedChannels;
    const waves = (custom.length ? custom : plan.followupWaves).map((w) => ({ ...w, channels: evaluateOwnerOutreachConstraints(ownerConstraints, { title: cleanTitle, summary: cleanExternalImText ?? cleanSummary, dedupKey, channels: w.channels, nowMs: startedAt, systemVerifiedEmergency: req.systemVerifiedEmergency }).allowedChannels })).filter((w) => w.channels.length > 0);
    if (wave1Eval.blockedChannels.length > 0 && targetChannels.length === 0 && waves.length === 0) return this.recordSuppressed({ kind: "notify_owner", status: "suppressed_owner_rule", urgency, tier, dedupKey, incidentKey: explicitIncidentKey ?? dedupKey, sourceChannel, requestedChannels: plan.wave1Channels, startedAt, reason: wave1Eval.reason ?? "主人外推约束拦截外部触达" });

    // 0a. Read-Before-Notify sealed evidence gate (hard fail-closed when enforced or receipt provided).
    const checkEvidence = Boolean(
      req.requireEvidenceReceipt || this.deps.enforceEvidenceGate || req.evidenceReceipt !== undefined,
    );
    if (checkEvidence) {
      const rcpt = req.evidenceReceipt;
      if (!verifyEvidenceReceipt(rcpt) || !rcpt!.hasSubstantiveSourceRead || !rcpt!.hasDispositionCheck) {
        return this.recordSuppressed({
          kind: "notify_owner",
          status: "suppressed_missing_evidence",
          urgency,
          tier,
          dedupKey,
          incidentKey: explicitIncidentKey ?? dedupKey,
          sourceChannel,
          requestedChannels: targetChannels,
          startedAt,
          reason: "未通过工具读取源上下文与已处置证据，拒绝外发提醒",
        });
      }
      if (rcpt!.ownerAlreadyHandled) {
        return this.recordSuppressed({
          kind: "notify_owner",
          status: "suppressed_acked",
          urgency,
          tier,
          dedupKey,
          incidentKey: explicitIncidentKey ?? dedupKey,
          sourceChannel,
          requestedChannels: targetChannels,
          startedAt,
          reason: "核验回执显示主人已处理或已回复，静默停止外发",
        });
      }
    }

    // 0b. Origin-First resolution gate: non-urgent origin-resolvable items stay in origin.
    if (req.originResolvable && urgency !== "urgent") {
      return this.recordSuppressed({
        kind: "notify_owner",
        status: "suppressed_origin_first",
        urgency,
        tier,
        dedupKey,
        incidentKey: explicitIncidentKey ?? dedupKey,
        sourceChannel,
        requestedChannels: targetChannels,
        startedAt,
        reason: "事项可在原来源渠道闭环答复，禁止跨渠道打扰主人",
      });
    }

    // 0a-ack. Early Ack-Stop check so already-acknowledged incidents always record `suppressed_acked`
    // before secondary inbound/copy hygiene gates can shadow the suppression reason.
    const preExplicitRec = explicitIncidentKey ? this.incidents.get(explicitIncidentKey) : undefined;
    if (preExplicitRec?.acknowledged) {
      return this.recordSuppressed({
        kind: "notify_owner", status: "suppressed_acked", urgency, tier, dedupKey,
        incidentKey: preExplicitRec.incidentKey, sourceChannel, requestedChannels: targetChannels, startedAt,
        reason: `incident ${preExplicitRec.incidentKey} already acknowledged by ${preExplicitRec.acknowledgedBy ?? "owner"} (Ack-Stop active)`,
      });
    }
    const preLatestRec = this.latestIncidentForDedupKey(dedupKey);
    if (preLatestRec?.acknowledged && (preLatestRec.stateFingerprint === stateFingerprint || (preLatestRec.stateFingerprint === "acked" && !req.stateFingerprint))) {
      return this.recordSuppressed({
        kind: "notify_owner", status: "suppressed_acked", urgency, tier, dedupKey,
        incidentKey: preLatestRec.incidentKey, sourceChannel, requestedChannels: targetChannels, startedAt,
        reason: `dedupKey ${dedupKey} unchanged state already acknowledged by ${preLatestRec.acknowledgedBy ?? "owner"} (Ack-Stop active)`,
      });
    }

    // 0b-inbound. Interactive inbound-turn outreach hard gate (blocks misjudged notify_owner on non-woken turns).
    if (req.inboundTurn) {
      const inboundGuard = evaluateInboundTurnOutreachGuard({
        inboundTurn: req.inboundTurn, requestedUrgency: urgency, requestedChannels: explicitChannels,
        title: cleanTitle, summary: cleanExternalImText ?? cleanSummary, actionHint: cleanActionHint,
        systemVerifiedEmergency: req.systemVerifiedEmergency,
      });
      if (!inboundGuard.allowed) {
        return this.recordSuppressed({
          kind: "notify_owner", status: mapInboundGuardBlockStatus(inboundGuard.reason),
          urgency, tier, dedupKey, incidentKey: explicitIncidentKey ?? dedupKey, sourceChannel,
          requestedChannels: targetChannels, startedAt,
          reason: inboundGuard.detail || `入站回合外发门控拦截（${inboundGuard.reason ?? "blocked"}）`,
        });
      }
    }

    // 0c. External IM Decision & Copy Hygiene Gate: block contradictory settled decisions,
    // routine task timeouts/raw technical errors, raw English handle stubs, and truncated half-sentences.
    const targetsExternalIm =
      targetChannels.some((ch) => !LOCAL_NOTIFY_CHANNEL_SET.has(ch)) ||
      waves.some((w) => w.channels.some((ch) => !LOCAL_NOTIFY_CHANNEL_SET.has(ch)));
    if (targetsExternalIm) {
      const copyGate = evaluateOutboundDecisionAndCopyGate({
        title: cleanTitle,
        body: cleanExternalImText ?? cleanSummary,
        actionHint: cleanActionHint,
        urgency,
        anchors: req.anchors,
        origin: sourceChannel ? { channel: sourceChannel, chatType: "dm", sender: req.sender, threadId: req.threadId } : undefined,
        systemVerifiedEmergency: req.systemVerifiedEmergency,
      });
      if (!copyGate.allowed) {
        return this.recordSuppressed({
          kind: "notify_owner",
          status: "suppressed_copy_gate",
          urgency,
          tier,
          dedupKey,
          incidentKey: explicitIncidentKey ?? dedupKey,
          sourceChannel,
          requestedChannels: targetChannels,
          startedAt,
          reason: copyGate.detail || `外发决策与文案卫生闸拦截（${copyGate.reason ?? "invalid_copy"}）`,
        });
      }
    }

    // 1. Ack-Stop gate (separated from dedupKey recurrence):
    // - If caller explicitly references an already-acked incidentKey -> always suppress.
    // - If the latest incident for this dedupKey was acked AND stateFingerprint is unchanged (or pre-acked
    //   placeholder "acked" with no explicit fingerprint change) -> suppress.
    // - If stateFingerprint genuinely changed (e.g. next-day recurrence or escalated state) after prior ack
    //   -> reopen a fresh incidentKey so future incidents are never permanently swallowed.
    const explicitRec = explicitIncidentKey ? this.incidents.get(explicitIncidentKey) : undefined;
    if (explicitRec?.acknowledged) {
      return this.recordSuppressed({
        kind: "notify_owner",
        status: "suppressed_acked",
        urgency,
        tier,
        dedupKey,
        incidentKey: explicitRec.incidentKey,
        sourceChannel,
        requestedChannels: targetChannels,
        startedAt,
        reason: `incident ${explicitRec.incidentKey} already acknowledged by ${explicitRec.acknowledgedBy ?? "owner"} (Ack-Stop active)`,
      });
    }

    const latestRec = this.latestIncidentForDedupKey(dedupKey);
    let incidentKey = explicitIncidentKey ?? dedupKey;
    if (latestRec?.acknowledged) {
      const sameStateOrPreAck =
        latestRec.stateFingerprint === stateFingerprint ||
        (latestRec.stateFingerprint === "acked" && !req.stateFingerprint);
      if (sameStateOrPreAck) {
        return this.recordSuppressed({
          kind: "notify_owner",
          status: "suppressed_acked",
          urgency,
          tier,
          dedupKey,
          incidentKey: latestRec.incidentKey,
          sourceChannel,
          requestedChannels: targetChannels,
          startedAt,
          reason: `incident ${latestRec.incidentKey} already acknowledged by ${latestRec.acknowledgedBy ?? "owner"} (Ack-Stop active)`,
        });
      }
      // Genuine recurrence / new state after prior acknowledgment: open a fresh incident occurrence.
      const nextSeq = (this.incidentSeqByDedupKey.get(dedupKey) ?? 1) + 1;
      this.incidentSeqByDedupKey.set(dedupKey, nextSeq);
      incidentKey = explicitIncidentKey ?? `${dedupKey}#${nextSeq}`;
    } else if (latestRec && !explicitIncidentKey) {
      incidentKey = latestRec.incidentKey;
    }

    // 2. Deterministic fingerprint deduplication (zero magic cooldown window).
    const priorFingerprint = this.dedupFingerprints.get(dedupKey);
    if (this.closed || (priorFingerprint && priorFingerprint === stateFingerprint)) {
      return this.recordSuppressed({
        kind: "notify_owner",
        status: "suppressed_dedup",
        urgency,
        tier,
        dedupKey,
        incidentKey,
        sourceChannel,
        requestedChannels: targetChannels,
        startedAt,
        reason: "identical state fingerprint already delivered",
      });
    }

    // 3. Quiet hours & rate limit (Tier 2 urgent breaks quiet hours safely).
    const nowMs = this.now();
    if (urgency !== "urgent" && isWithinQuietHours(nowMs, this.deps.quietHours)) {
      return this.recordSuppressed({
        kind: "notify_owner",
        status: "suppressed_quiet_hours",
        urgency,
        tier,
        dedupKey,
        incidentKey,
        sourceChannel,
        requestedChannels: targetChannels,
        startedAt,
        reason: "quiet hours active for non-urgent notice",
      });
    }
    if (!this.consumeRateSlot(urgency, nowMs)) {
      return this.recordSuppressed({
        kind: "notify_owner",
        status: "suppressed_rate_limit",
        urgency,
        tier,
        dedupKey,
        incidentKey,
        sourceChannel,
        requestedChannels: targetChannels,
        startedAt,
        reason: "outbound sliding-window rate limit exceeded",
      });
    }

    // 4. Construct natural inline-prose Notice + clickable anchors + human-only lightweight actions.
    const anchors = buildReachoutAnchors(req, sourceChannel, urgency);
    const collapsibleDetails = (req.collapsibleDetails ?? []).slice(0, INLINE_PROSE_DETAIL_MAX_ITEMS);
    const actions: AssistantInlineAction[] = req.actions
      ? [...req.actions]
      : buildReachoutActions(incidentKey, urgency);

    const proseBody = cleanActionHint && !cleanSummary.includes(cleanActionHint)
      ? `${cleanSummary} ${cleanActionHint}`
      : cleanSummary;

    const origin: AssistantOrigin = {
      channel: sourceChannel ?? "system",
      chatType: sourceChannel && sourceChannel !== "system" && sourceChannel !== "app" ? "dm" : "system",
      ...(req.sender ? { sender: req.sender } : {}),
      ...(req.space ? { space: req.space } : {}),
      ...(req.threadId ? { threadId: req.threadId } : {}),
      direction: "outbound_reachout",
      ...(urgency === "urgent" ? { urgencySignals: [cleanTitle] } : {}),
    };

    const noticeId = `n_${randomUUID().slice(0, 10)}`;
    const baseNotice: Notice = {
      id: noticeId,
      ts: nowMs,
      kind: urgency === "urgent" ? "blocked" : "done",
      title: cleanTitle,
      body: proseBody,
      verdict: urgency === "urgent" ? "decide" : "ok",
      ...(req.agent ? { agent: req.agent } : {}),
      ...(req.taskId ? { taskId: req.taskId } : {}),
      presentation: "inline_prose",
      triageTier: tier,
      urgent: urgency === "urgent",
      origin,
      anchors,
      ...(collapsibleDetails.length > 0 ? { collapsibleDetails } : {}),
      ...(actions.length > 0 ? { actions } : {}),
      dedupKey,
      incidentKey,
      acknowledged: false,
      deliveredChannels: [],
    };

    const plainText = this.formatReachoutExternalText(
      cleanExternalImText ? { ...baseNotice, body: cleanExternalImText } : baseNotice,
      cleanActionHint,
    );

    // 5. Two-phase fan-out: dispatch external social channels first so `phone_push` and `desktop_notify`
    // receive the real populated `deliveredChannels` (never empty `[]`).
    const incidentRec = this.reserve(baseNotice, stateFingerprint, urgency, latestRec); incidentRec.systemVerifiedEmergency = req.systemVerifiedEmergency === true;
    const { delivered, failed, finalNotice } = await this.dispatchFanOut(baseNotice, {
      incidentRec, waves,
      targetChannels,
      urgency,
      tier,
      incidentKey,
      dedupKey,
      title: cleanTitle,
      text: proseBody,
      plainText,
      actionHint: cleanActionHint,
      sourceChannel,
      sender: req.sender,
      threadId: req.threadId,
      agent: req.agent,
      taskId: req.taskId,
      anchors,
      collapsibleDetails,
      actions,
    });

    for (const channel of delivered) incidentRec.deliveredChannels.add(channel);
    this.persistLedger();
    this.deps.onEmitTimelineNotice?.(finalNotice);
    const externalDeliveredCount = delivered.filter((ch) => !LOCAL_NOTIFY_CHANNEL_SET.has(ch)).length;
    const isSingleTargetInteractiveTurn = Boolean(
      req.inboundTurn && req.inboundTurn.origin?.channel !== "system" && explicitChannels.length === 1,
    );
    const allowMultiChase =
      req.allowEmergencyMultiChannelChase === false || isSingleTargetInteractiveTurn
        ? false
        : Boolean(req.allowEmergencyMultiChannelChase && req.systemVerifiedEmergency) ||
          custom.length > 0 ||
          (req.escalateBackup !== false && !req.requireEvidenceReceipt);
    incidentRec.allowEmergencyMultiChannelChase = allowMultiChase;
    // Stop on first successful external delivery unless caller opted into staggered multi-wave urgent escalation.
    incidentRec.pendingWaves = externalDeliveredCount === 0 || allowMultiChase ? waves : [];
    if (incidentRec.pendingWaves.length > 0) {
      this.scheduleNextEscalationWave(incidentRec, finalNotice, plainText, cleanActionHint);
    }

    const status: OutboundDispatchStatus = delivered.length > 0 || this.deps.onEmitTimelineNotice ? "sent" : "failed";
    const audit = this.recordAudit({
      kind: "notify_owner",
      status,
      urgency,
      tier,
      dedupKey,
      incidentKey,
      sourceChannel,
      requestedChannels: targetChannels,
      deliveredChannels: delivered,
      failedChannels: failed,
      latencyMs: Math.max(0, this.now() - startedAt),
    });

    return {
      status,
      incidentKey,
      dedupKey,
      deliveredChannels: delivered,
      failedChannels: failed,
      notice: finalNotice,
      audit,
    };
  }

  /**
   * Synchronous gate for proactive `emit()` notices: enforces Ack-Stop, quiet hours,
   * full-spectrum secret redaction, and target channel planning with zero unnecessary awaits.
   */
  prepareProactiveNotice(
    notice: Notice,
    opts?: {
      stateFingerprint?: string;
      escalateBackup?: boolean;
      bypassAckGate?: boolean;
      explicitIncidentKey?: boolean;
      /** Optional external-IM-specific prose separated from short TTS `notice.body` and private `notice.details`. */
      externalImText?: string;
      /** Opt-in ONLY for system-verified true P0 emergency chasing across backup IMs after Wave 1 succeeds. */
      allowEmergencyMultiChannelChase?: boolean; systemVerifiedEmergency?: boolean;
    },
  ):
    | { suppressed: true; result: OutboundDispatchResult; sanitizedNotice: Notice }
    | {
        suppressed: false;
        startedAt: number;
        nowMs: number;
        urgency: "normal" | "urgent";
        tier: AssistantTriageTier;
        dedupKey: string;
        incidentKey: string;
        stateFingerprint: string;
        sourceChannel?: AssistantOriginChannel;
        targetChannels: AssistantReachoutChannel[];
        externalTargets: AssistantReachoutChannel[];
        waves: EscalationWave[];
        allowEmergencyMultiChannelChase?: boolean; systemVerifiedEmergency?: boolean;
        reservation?: ActiveIncidentRecord;
        duplicate?: boolean;
        committed?: boolean;
        localTargets: AssistantReachoutChannel[];
        sanitizedNotice: Notice;
        plainText: string;
        latestRec?: ActiveIncidentRecord;
      } {
    const startedAt = this.now();
    const urgency: "normal" | "urgent" = notice.urgent || notice.triageTier === 2 ? "urgent" : "normal";
    const tier: AssistantTriageTier = notice.triageTier ?? (urgency === "urgent" ? 2 : 1);
    const dedupKey = notice.dedupKey?.trim() || notice.incidentKey?.trim() || notice.id;
    const sourceChannel = notice.origin?.channel ? normalizeOriginChannel(notice.origin.channel) : undefined;
    const cleanTitle = sanitizeOutboundProse(notice.title);
    const cleanBody = sanitizeOutboundProse(notice.body);
    const cleanDetails = notice.details ? sanitizeOutboundProse(notice.details) : undefined;
    const stateFingerprint =
      opts?.stateFingerprint?.trim() ||
      computeStateHash(
        `${urgency}\0${dedupKey}\0${normalizeFingerprintInput(cleanTitle)}\0${normalizeFingerprintInput(cleanBody)}\0${normalizeFingerprintInput(cleanDetails ?? "")}`,
      );

    const { wave1Channels: targetChannels, followupWaves: waves } = this.plan({
      urgency, sourceChannel, escalateBackup: opts?.escalateBackup !== false && !isBoilerplate(cleanBody),
    });

    const latestRec = this.latestIncidentForDedupKey(dedupKey);
    const explicitRec = notice.incidentKey ? this.incidents.get(notice.incidentKey) : undefined;
    let incidentKey = notice.incidentKey?.trim() || dedupKey;
    const buildSanitizedNotice = (resolvedIncidentKey: string): Notice => ({
      ...notice,
      title: cleanTitle,
      body: cleanBody,
      ...(cleanDetails !== undefined ? { details: cleanDetails } : {}),
      dedupKey,
      incidentKey: resolvedIncidentKey,
      triageTier: tier,
      ...(urgency === "urgent" ? { urgent: true } : {}),
    });

    if (!opts?.bypassAckGate) {
      if (opts?.explicitIncidentKey && explicitRec?.acknowledged) {
        return {
          suppressed: true,
          sanitizedNotice: buildSanitizedNotice(explicitRec.incidentKey),
          result: this.recordSuppressed({
            kind: "proactive_notice",
            status: "suppressed_acked",
            urgency,
            tier,
            dedupKey,
            incidentKey: explicitRec.incidentKey,
            sourceChannel,
            requestedChannels: targetChannels,
            startedAt,
            reason: `proactive notice ${explicitRec.incidentKey} suppressed by Ack-Stop`,
          }),
        };
      }
      if (latestRec?.acknowledged) {
        if (latestRec.stateFingerprint === stateFingerprint || latestRec.stateFingerprint === "acked") {
          return {
            suppressed: true,
            sanitizedNotice: buildSanitizedNotice(latestRec.incidentKey),
            result: this.recordSuppressed({
              kind: "proactive_notice",
              status: "suppressed_acked",
              urgency,
              tier,
              dedupKey,
              incidentKey: latestRec.incidentKey,
              sourceChannel,
              requestedChannels: targetChannels,
              startedAt,
              reason: `proactive notice ${latestRec.incidentKey} suppressed by Ack-Stop`,
            }),
          };
        }
        const nextSeq = (this.incidentSeqByDedupKey.get(dedupKey) ?? 1) + 1;
        this.incidentSeqByDedupKey.set(dedupKey, nextSeq);
        incidentKey = `${dedupKey}#${nextSeq}`;
      }
    }

    const nowMs = this.now();
    if (urgency !== "urgent" && isWithinQuietHours(nowMs, this.deps.quietHours)) {
      return {
        suppressed: true,
        sanitizedNotice: buildSanitizedNotice(incidentKey),
        result: this.recordSuppressed({
          kind: "proactive_notice",
          status: "suppressed_quiet_hours",
          urgency,
          tier,
          dedupKey,
          incidentKey,
          sourceChannel,
          requestedChannels: targetChannels,
          startedAt,
          reason: "quiet hours active for non-urgent proactive notice",
        }),
      };
    }

    const sanitizedNotice: Notice = buildSanitizedNotice(incidentKey);
    if (this.closed || (!opts?.bypassAckGate && this.dedupFingerprints.get(dedupKey) === stateFingerprint)) {
      return { suppressed: true, sanitizedNotice, result: this.recordSuppressed({
        kind: "proactive_notice", status: "suppressed_dedup", urgency, tier, dedupKey, incidentKey,
        sourceChannel, requestedChannels: targetChannels, startedAt, reason: "identical proactive state already reserved",
      }) };
    }
    const externalBody = opts?.externalImText ? sanitizeOutboundProse(opts.externalImText) : sanitizedNotice.body;
    const copyGate = evaluateOutboundDecisionAndCopyGate({
      title: sanitizedNotice.title,
      body: externalBody,
      urgency,
      anchors: sanitizedNotice.anchors,
      origin: sanitizedNotice.origin,
    });
    const plainText = copyGate.allowed
      ? copyGate.formattedText
      : this.formatReachoutExternalText({ ...sanitizedNotice, body: externalBody });
    const localGate = copyGate.allowed ? null : sanitizeLocalNoticeForCopyGate(sanitizedNotice, copyGate);
    if (localGate?.suppressLocal) {
      return {
        suppressed: true,
        sanitizedNotice: localGate.notice,
        result: this.recordSuppressed({
          kind: "proactive_notice", status: "suppressed_copy_gate", urgency: "normal", tier: 1,
          dedupKey, incidentKey, sourceChannel, requestedChannels: targetChannels, startedAt,
          reason: copyGate.detail || `文案卫生闸拦截（${copyGate.reason ?? "invalid_copy"}）`,
        }),
      };
    }
    const effectiveUrgency: "normal" | "urgent" = copyGate.allowed ? urgency : "normal";
    const effectiveTier: AssistantTriageTier = copyGate.allowed ? tier : (localGate!.notice.triageTier ?? 1);
    const finalSanitizedNotice: Notice = copyGate.allowed ? sanitizedNotice : localGate!.notice;
    const proactiveConstraints = this.deps.getOwnerOutreachConstraints?.() ?? [];
    const externalTargets = copyGate.allowed ? evaluateOwnerOutreachConstraints(proactiveConstraints, { title: sanitizedNotice.title, summary: externalBody, dedupKey, channels: targetChannels.filter((ch) => !LOCAL_NOTIFY_CHANNEL_SET.has(ch)), nowMs }).allowedChannels : [];
    const safeWaves = copyGate.allowed ? waves.map((w) => ({ ...w, channels: evaluateOwnerOutreachConstraints(proactiveConstraints, { title: sanitizedNotice.title, summary: externalBody, dedupKey, channels: w.channels, nowMs }).allowedChannels })).filter((w) => w.channels.length > 0) : [];
    const rawLocalTargets = targetChannels.filter((ch) => LOCAL_NOTIFY_CHANNEL_SET.has(ch));
    const localTargets = copyGate.allowed
      ? rawLocalTargets
      : rawLocalTargets.includes("desktop_notify")
        ? (["desktop_notify"] as AssistantReachoutChannel[])
        : rawLocalTargets.slice(0, 1);
    return {
      suppressed: false,
      startedAt,
      nowMs,
      urgency: effectiveUrgency,
      tier: effectiveTier,
      dedupKey,
      incidentKey,
      stateFingerprint,
      sourceChannel,
      targetChannels: copyGate.allowed ? targetChannels : localTargets,
      externalTargets, waves: safeWaves,
      allowEmergencyMultiChannelChase: opts?.allowEmergencyMultiChannelChase !== false,
      localTargets,
      sanitizedNotice: finalSanitizedNotice,
      plainText,
      latestRec,
    };
  }

  /** Dispatches external backup channels for a prepared proactive notice (only awaited when externalTargets > 0). */
  async dispatchPreparedExternalTargets(
    prepared: Extract<ReturnType<SingleOutboundGateway["prepareProactiveNotice"]>, { suppressed: false }>,
  ): Promise<{
    externalDelivered: AssistantReachoutChannel[];
    failed: Array<{ channel: AssistantReachoutChannel; error: string }>;
  }> {
    if (prepared.reservation) return { externalDelivered: [], failed: [] };
    if (this.dedupFingerprints.get(prepared.dedupKey) === prepared.stateFingerprint ||
        this.latestIncidentForDedupKey(prepared.dedupKey) !== prepared.latestRec) {
      prepared.duplicate = true;
      return { externalDelivered: [], failed: [] };
    }
    const rec = prepared.reservation = this.reserve(prepared.sanitizedNotice, prepared.stateFingerprint, prepared.urgency, prepared.latestRec);
    return sendFirstAvailable(prepared.externalTargets, prepared.waves, () => this.stopped(rec), async ch => {
      const adapter = this.adapters[ch];
      if (!adapter) return { ch, ok: false, error: "adapter_not_configured" };
      try {
        const res = await adapter({
          channel: ch,
          urgency: prepared.urgency,
          tier: prepared.tier,
          incidentKey: prepared.incidentKey,
          dedupKey: prepared.dedupKey,
          title: prepared.sanitizedNotice.title,
          text: prepared.sanitizedNotice.body,
          plainText: prepared.plainText,
          sourceChannel: prepared.sourceChannel,
          sender: prepared.sanitizedNotice.origin?.sender,
          threadId: prepared.sanitizedNotice.origin?.threadId,
          agent: prepared.sanitizedNotice.agent,
          taskId: prepared.sanitizedNotice.taskId,
          anchors: prepared.sanitizedNotice.anchors,
          collapsibleDetails: prepared.sanitizedNotice.collapsibleDetails,
          actions: prepared.sanitizedNotice.actions,
          notice: prepared.sanitizedNotice,
        });
        return { ch, ok: res.ok, error: res.error };
      } catch (err) {
        return { ch, ok: false, error: (err as Error).message || "dispatch_error" };
      }
    });
  }

  /**
   * Synchronously commits ledger, persists SQLite state, runs `onBeforeLocalDeliver`,
   * and triggers local `phone_push` / `desktop_notify` adapters with zero extra awaits.
   */
  commitPreparedProactiveNotice(
    prepared: Extract<ReturnType<SingleOutboundGateway["prepareProactiveNotice"]>, { suppressed: false }>,
    opts?: {
      externalDelivered?: AssistantReachoutChannel[];
      failed?: Array<{ channel: AssistantReachoutChannel; error: string }>;
      onBeforeLocalDeliver?: (finalNotice: Notice) => void;
    },
  ): OutboundDispatchResult {
    if (prepared.committed || prepared.duplicate) return this.recordSuppressed({
      kind: "proactive_notice", status: "suppressed_dedup", urgency: prepared.urgency, tier: prepared.tier,
      incidentKey: prepared.incidentKey, dedupKey: prepared.dedupKey, requestedChannels: prepared.targetChannels,
      startedAt: prepared.startedAt, reason: "proactive delivery already reserved",
    });
    prepared.committed = true;
    const externalDelivered = opts?.externalDelivered ?? [];
    const failed = opts?.failed ?? [];
    const plannedLocal = prepared.localTargets.filter((ch) => Boolean(this.adapters[ch]));
    const delivered: AssistantReachoutChannel[] = [...plannedLocal, ...externalDelivered];
    const finalNotice: Notice = {
      ...prepared.sanitizedNotice,
      deliveredChannels: delivered,
      ...(prepared.sanitizedNotice.origin
        ? { origin: { ...prepared.sanitizedNotice.origin, deliveredChannels: delivered } }
        : {}),
    };

    const rec = prepared.reservation ?? this.reserve(finalNotice, prepared.stateFingerprint, prepared.urgency, prepared.latestRec);
    for (const ch of delivered) rec.deliveredChannels.add(ch);
    this.persistLedger();
    const allowMultiChase = Boolean(prepared.allowEmergencyMultiChannelChase);
    rec.allowEmergencyMultiChannelChase = allowMultiChase;
    // Delivery-stops-escalation: once ONE external IM delivered, do NOT schedule timed chasing to other IMs.
    rec.pendingWaves = externalDelivered.length === 0 || allowMultiChase ? prepared.waves : [];
    if (rec.pendingWaves.length > 0) {
      this.scheduleNextEscalationWave(rec, finalNotice, prepared.plainText);
    }

    opts?.onBeforeLocalDeliver?.(finalNotice);

    for (const ch of plannedLocal) {
      const adapter = this.adapters[ch];
      if (!adapter) continue;
      void adapter({
        channel: ch,
        urgency: prepared.urgency,
        tier: prepared.tier,
        incidentKey: prepared.incidentKey,
        dedupKey: prepared.dedupKey,
        title: prepared.sanitizedNotice.title,
        text: prepared.sanitizedNotice.body,
        plainText: prepared.plainText,
        sourceChannel: prepared.sourceChannel,
        sender: prepared.sanitizedNotice.origin?.sender,
        threadId: prepared.sanitizedNotice.origin?.threadId,
        agent: prepared.sanitizedNotice.agent,
        taskId: prepared.sanitizedNotice.taskId,
        anchors: prepared.sanitizedNotice.anchors,
        collapsibleDetails: prepared.sanitizedNotice.collapsibleDetails,
        actions: prepared.sanitizedNotice.actions,
        notice: finalNotice,
      }).catch(() => {});
    }

    const status: OutboundDispatchStatus = delivered.length > 0 ? "sent" : "failed";
    const audit = this.recordAudit({
      kind: "proactive_notice",
      status,
      urgency: prepared.urgency,
      tier: prepared.tier,
      dedupKey: prepared.dedupKey,
      incidentKey: prepared.incidentKey,
      sourceChannel: prepared.sourceChannel,
      requestedChannels: prepared.targetChannels,
      deliveredChannels: delivered,
      failedChannels: failed,
      latencyMs: Math.max(0, this.now() - prepared.startedAt),
    });

    return {
      status,
      incidentKey: prepared.incidentKey,
      dedupKey: prepared.dedupKey,
      deliveredChannels: delivered,
      failedChannels: failed,
      notice: finalNotice,
      audit,
    };
  }

  /** Convenience async wrapper combining prepare + external fan-out + local commit. */
  async dispatchProactiveNotice(
    notice: Notice,
    opts?: {
      stateFingerprint?: string;
      escalateBackup?: boolean;
      bypassAckGate?: boolean;
      allowEmergencyMultiChannelChase?: boolean; systemVerifiedEmergency?: boolean;
      onBeforeLocalDeliver?: (finalNotice: Notice) => void;
    },
  ): Promise<OutboundDispatchResult> {
    const prepared = this.prepareProactiveNotice(notice, opts);
    if (prepared.suppressed) return prepared.result;
    const { externalDelivered, failed } =
      prepared.externalTargets.length > 0
        ? await this.dispatchPreparedExternalTargets(prepared)
        : { externalDelivered: [], failed: [] };
    return this.commitPreparedProactiveNotice(prepared, {
      externalDelivered,
      failed,
      onBeforeLocalDeliver: opts?.onBeforeLocalDeliver,
    });
  }

  private async dispatchFanOut(
    baseNotice: Notice,
    params: {
      incidentRec: ActiveIncidentRecord;
      waves: EscalationWave[];
      targetChannels: readonly AssistantReachoutChannel[];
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
      agent?: string;
      taskId?: string;
      anchors?: AssistantInlineAnchor[];
      collapsibleDetails?: AssistantCollapsibleDetail[];
      actions?: AssistantInlineAction[];
    },
  ): Promise<{
    delivered: AssistantReachoutChannel[];
    failed: Array<{ channel: AssistantReachoutChannel; error: string }>;
    finalNotice: Notice;
  }> {
    const externalTargets = params.targetChannels.filter((ch) => !LOCAL_NOTIFY_CHANNEL_SET.has(ch));
    const localTargets = params.targetChannels.filter((ch) => LOCAL_NOTIFY_CHANNEL_SET.has(ch));

    const runChannel = async (ch: AssistantReachoutChannel, noticeForPayload: Notice) => {
      const adapter = this.adapters[ch];
      if (!adapter) {
        return { ch, ok: false, error: "adapter_not_configured" };
      }
      try {
        const res = await adapter({
          channel: ch,
          urgency: params.urgency,
          tier: params.tier,
          incidentKey: params.incidentKey,
          dedupKey: params.dedupKey,
          title: params.title,
          text: params.text,
          plainText: params.plainText,
          actionHint: params.actionHint,
          sourceChannel: params.sourceChannel,
          sender: params.sender,
          threadId: params.threadId,
          agent: params.agent,
          taskId: params.taskId,
          anchors: params.anchors,
          collapsibleDetails: params.collapsibleDetails,
          actions: params.actions,
          notice: noticeForPayload,
        });
        return { ch, ok: res.ok, error: res.error };
      } catch (err) {
        return { ch, ok: false, error: (err as Error).message || "dispatch_error" };
      }
    };

    // Phase 1: external channels (WeChat / Feishu / QQ / Agents)
    const { externalDelivered, failed } = await sendFirstAvailable(
      externalTargets, params.waves, () => this.stopped(params.incidentRec), ch => runChannel(ch, baseNotice),
    );

    // Phase 2: local push & desktop notify receive real populated `deliveredChannels`
    const plannedLocal = localTargets.filter((ch) => Boolean(this.adapters[ch]));
    const prePopulatedChannels: AssistantReachoutChannel[] = [...plannedLocal, ...externalDelivered];
    const noticeForLocal: Notice = {
      ...baseNotice,
      deliveredChannels: prePopulatedChannels,
      ...(baseNotice.origin ? { origin: { ...baseNotice.origin, deliveredChannels: prePopulatedChannels } } : {}),
    };
    const localResults = await Promise.all(localTargets.map((ch) => runChannel(ch, noticeForLocal)));
    const localDelivered: AssistantReachoutChannel[] = [];
    for (const r of localResults) {
      if (r.ok) localDelivered.push(r.ch);
      else if (r.error && r.error !== "adapter_not_configured") {
        failed.push({ channel: r.ch, error: r.error });
      }
    }

    const delivered: AssistantReachoutChannel[] = [...localDelivered, ...externalDelivered];
    const finalNotice: Notice = {
      ...baseNotice,
      deliveredChannels: delivered,
      ...(baseNotice.origin ? { origin: { ...baseNotice.origin, deliveredChannels: delivered } } : {}),
    };
    return { delivered, failed, finalNotice };
  }

  /**
   * Sends a channel reply (`reply_wechat`, `reply_feishu_dm`, `reply_feishu_group`, `reply_qq`)
   * through the Single Outbound Gateway with group cross-channel confirmation gating,
   * secret redaction, and bidirectional timeline mirroring.
   */
  async sendChannelReply(req: ChannelReplyRequest): Promise<OutboundDispatchResult> {
    const startedAt = this.now();
    const cleanText = sanitizeOutboundProse(req.text);
    const mediaList = req.media?.length ? req.media : undefined;
    const effectiveText =
      cleanText ||
      (mediaList
        ? mediaList.map((m) => `[${m.caption || m.label}]`).join(" ")
        : "");
    const mediaFingerprint = mediaList ? mediaList.map((m) => m.assetId).join(",") : "";
    const dedupKey =
      req.dedupKey?.trim() ||
      `reply:${req.targetChannel}:${req.threadId ?? "dm"}:${computeStateHash(`${normalizeFingerprintInput(effectiveText)}\0${mediaFingerprint}`)}`;
    const incidentKey = req.incidentKey?.trim() || dedupKey;

    if (req.incidentKey?.trim() && this.isAcknowledged(req.incidentKey.trim())) {
      return this.recordSuppressed({
        kind: "channel_reply",
        status: "suppressed_acked",
        urgency: "normal",
        tier: 1,
        dedupKey,
        incidentKey,
        sourceChannel: req.originChannel,
        requestedChannels: [req.targetChannel],
        startedAt,
        reason: `关联事件 ${incidentKey} 已在任一端确认/处置，跨渠道回复已全局停追`,
      });
    }

    // Defense-in-depth: structural group thread IDs can NEVER be downgraded to "dm" by caller parameters.
    const effectiveChatType: "dm" | "group" =
      req.chatType === "group" || isStructuralGroupThreadId(req.threadId)
        ? "group"
        : "dm";

    // Cross-channel group write guard (fail-closed unless explicitly confirmed by owner).
    const isCrossChannelGroupWrite =
      effectiveChatType === "group" &&
      Boolean(req.originChannel) &&
      req.originChannel !== req.targetChannel;
    if (isCrossChannelGroupWrite && req.confirmed !== true) {
      return this.recordSuppressed({
        kind: "channel_reply",
        status: "needs_confirm",
        urgency: "normal",
        tier: 1,
        dedupKey,
        incidentKey,
        sourceChannel: req.originChannel,
        requestedChannels: [req.targetChannel],
        startedAt,
        reason: `跨渠道向${channelDisplayLabel(req.targetChannel)}群聊发消息前须经主人明确确认（确认后再传 confirmed=true）`,
      });
    }

    const suppress = (reason: string) => this.recordSuppressed({
      kind: "channel_reply", status: "suppressed_dedup", urgency: "normal", tier: 1,
      dedupKey, incidentKey, sourceChannel: req.originChannel, requestedChannels: [req.targetChannel], startedAt, reason,
    });
    if (this.closed) return suppress("出站服务已关闭");
    const topic = req.turnId ?? req.dedupKey ?? computeStateHash(`${normalizeFingerprintInput(effectiveText)}\0${mediaFingerprint}`);
    return this.replies.send({ ...req, turnId: topic, chatType: effectiveChatType }, incidentKey, this.deps.awayWaveDelayMs,
      () => this.deliverReply(req, effectiveText, mediaList, effectiveChatType, dedupKey, startedAt), suppress);
  }

  private async deliverReply(
    req: ChannelReplyRequest, effectiveText: string, mediaList: ChannelReplyRequest["media"],
    effectiveChatType: ChannelReplyRequest["chatType"], dedupKey: string, startedAt: number,
  ): Promise<OutboundDispatchResult> {
    const incidentKey = dedupKey;
    const adapter = this.adapters[req.targetChannel];
    const delivered: AssistantReachoutChannel[] = [];
    const failed: Array<{ channel: AssistantReachoutChannel; error: string }> = [];
    let externalMessageId: string | undefined;

    if (adapter) {
      try {
        const res = await adapter({
          channel: req.targetChannel,
          urgency: "normal",
          tier: 1,
          incidentKey,
          dedupKey,
          title: `${channelDisplayLabel(req.targetChannel)}回复`,
          text: effectiveText,
          plainText: effectiveText,
          sourceChannel: req.originChannel,
          threadId: req.threadId, replyToMessageId: req.replyToMessageId,
          ...(req.phoneTarget ? {phoneTarget:req.phoneTarget} : {}),
          chatType: effectiveChatType,
          ...(mediaList ? { media: mediaList } : {}),
        });
        if (res.ok) {
          delivered.push(req.targetChannel);
          externalMessageId = res.externalMessageId;
        } else {
          failed.push({ channel: req.targetChannel, error: res.error || "adapter_rejected" });
        }
      } catch (err) {
        failed.push({ channel: req.targetChannel, error: (err as Error).message || "adapter_threw" });
      }
    } else {
      failed.push({ channel: req.targetChannel, error: "adapter_not_configured" });
    }

    const mirroredAttachments: AssistantItemAttachment[] | undefined = mediaList?.map((m) => ({
      id: m.assetId,
      kind: m.kind,
      name: m.label,
      mime: m.mimeType,
      size: m.size,
      url: m.url,
      ...(m.width ? { width: m.width } : {}),
      ...(m.height ? { height: m.height } : {}),
      ...(m.durationSec ? { durationSec: m.durationSec } : {}),
      ...(m.caption ? { caption: m.caption } : {}),
      ...(m.tags?.length ? { tags: [...m.tags] } : {}),
      ...(m.pluginId ? { pluginId: m.pluginId } : {}),
    }));

    const mirroredItem: AssistantItem | undefined =
      delivered.length > 0
        ? {
            id: `mirror_${randomUUID().slice(0, 10)}`,
            ts: this.now(),
            role: "assistant", text: effectiveText, via: "text",
            triageTier: 1,
            ...(mirroredAttachments?.length ? { attachments: mirroredAttachments } : {}),
            origin: {
              channel: req.targetChannel,
              chatType: effectiveChatType,
              ...(req.threadId ? { threadId: req.threadId } : {}),
              ...(externalMessageId ? { externalMessageId } : {}),
              direction: "outbound_reply",
              deliveredChannels: delivered,
            },
          }
        : undefined;

    if (mirroredItem && !req.phoneTarget) this.deps.onMirrorTimelineItem?.(mirroredItem);

    const status: OutboundDispatchStatus = delivered.length > 0 ? "sent" : "failed";
    const audit = this.recordAudit({
      kind: "channel_reply",
      status,
      urgency: "normal",
      tier: 1,
      dedupKey,
      incidentKey,
      sourceChannel: req.originChannel,
      requestedChannels: [req.targetChannel],
      deliveredChannels: delivered,
      failedChannels: failed,
      latencyMs: Math.max(0, this.now() - startedAt),
      ...(failed[0]?.error ? { reason: failed[0].error } : {}),
    });

    return {
      status,
      incidentKey,
      dedupKey,
      deliveredChannels: delivered,
      failedChannels: failed,
      ...(mirroredItem ? { mirroredItem } : {}),
      ...(failed[0]?.error ? { reason: failed[0].error } : {}),
      audit,
    };
  }

  close(): void {
    this.closed = true;
    this.replies.stop();
    for (const rec of this.incidents.values()) {
      if (rec.escalationTimer) {
        clearTimeout(rec.escalationTimer);
        rec.escalationTimer = undefined;
      }
      if (rec.pendingWaves?.length) {
        rec.pendingWaves = [];
      }
    }
  }

  private scheduleNextEscalationWave(
    rec: ActiveIncidentRecord,
    notice: Notice,
    plainText: string,
    actionHint?: string,
    opts?: { skipPersist?: boolean },
  ): void {
    if (this.stopped(rec)) {
      rec.armedWave = undefined;
      rec.pendingWaves = [];
      rec.pendingDeliveryPayload = undefined;
      return;
    }
    const nextWave = rec.pendingWaves?.shift();
    if (!nextWave) {
      rec.armedWave = undefined;
      rec.pendingDeliveryPayload = undefined;
      if (!opts?.skipPersist) this.persistLedger();
      return;
    }
    const waveChannels = nextWave.channels.filter((ch) => !rec.deliveredChannels.has(ch));
    if (waveChannels.length === 0) {
      this.scheduleNextEscalationWave(rec, notice, plainText, actionHint, opts);
      return;
    }
    const effectiveDelayMs =
      nextWave.dueAt !== undefined ? Math.max(1, Math.round(nextWave.dueAt - this.now())) : nextWave.delayMs;
    rec.armedWave = { delayMs: effectiveDelayMs, channels: [...waveChannels], dueAt: this.now() + effectiveDelayMs };
    rec.pendingDeliveryPayload = { notice, plainText, ...(actionHint ? { actionHint } : {}) };
    if (!opts?.skipPersist) this.persistLedger();
    rec.escalationTimer = setTimeout(() => {
      void this.runFollowupEscalationWave(rec, waveChannels, notice, plainText, actionHint);
    }, effectiveDelayMs);
    rec.escalationTimer.unref?.();
  }

  private async runFollowupEscalationWave(
    rec: ActiveIncidentRecord,
    waveChannels: readonly AssistantReachoutChannel[],
    notice: Notice,
    plainText: string,
    actionHint?: string,
  ): Promise<void> {
    rec.escalationTimer = undefined;
    rec.armedWave = undefined;
    if (this.closed || rec.superseded || this.incidents.get(rec.incidentKey) !== rec) { rec.pendingWaves = []; rec.pendingDeliveryPayload = undefined; return; }
    const startedAt = this.now();
    if (rec.acknowledged) {
      rec.pendingWaves = [];
      this.recordAudit({
        kind: "escalation_wave",
        status: "suppressed_acked",
        urgency: rec.urgency,
        tier: rec.urgency === "urgent" ? 2 : 1,
        dedupKey: rec.dedupKey,
        incidentKey: rec.incidentKey,
        sourceChannel: rec.sourceChannel,
        requestedChannels: [...waveChannels],
        deliveredChannels: [],
        failedChannels: [],
        latencyMs: 0,
        reason: `cancelled by Ack-Stop (${rec.acknowledgedBy ?? "owner"})`,
      });
      return;
    }

    const delivered: AssistantReachoutChannel[] = [];
    const failed: Array<{ channel: AssistantReachoutChannel; error: string }> = [];
    const liveWaveEval = evaluateOwnerOutreachConstraints(this.deps.getOwnerOutreachConstraints?.() ?? [], { title: notice.title, summary: plainText || notice.body, dedupKey: rec.dedupKey, channels: waveChannels, nowMs: startedAt, systemVerifiedEmergency: rec.systemVerifiedEmergency });
    if (liveWaveEval.blockedChannels.length > 0 && liveWaveEval.allowedChannels.length === 0) { rec.pendingWaves = []; rec.pendingDeliveryPayload = undefined; this.recordAudit({ kind: "escalation_wave", status: "suppressed_owner_rule", urgency: rec.urgency, tier: rec.urgency === "urgent" ? 2 : 1, dedupKey: rec.dedupKey, incidentKey: rec.incidentKey, sourceChannel: rec.sourceChannel, requestedChannels: [...waveChannels], deliveredChannels: [], failedChannels: [], latencyMs: 0, reason: liveWaveEval.reason ?? "主人外推约束拦截后备追发" }); return; }
    for (const ch of liveWaveEval.allowedChannels) {
      if (this.stopped(rec)) {
        rec.pendingWaves = [];
        break;
      }
      const adapter = this.adapters[ch];
      if (!adapter) continue;
      try {
        const res = await adapter({
          channel: ch,
          urgency: rec.urgency,
          tier: rec.urgency === "urgent" ? 2 : 1,
          incidentKey: rec.incidentKey,
          dedupKey: rec.dedupKey,
          title: notice.title,
          text: notice.body,
          plainText,
          actionHint,
          sourceChannel: rec.sourceChannel,
          sender: notice.origin?.sender,
          threadId: rec.threadId,
          agent: notice.agent,
          taskId: notice.taskId,
          anchors: notice.anchors,
          notice,
        });
        if (res.ok) {
          delivered.push(ch);
          rec.deliveredChannels.add(ch);
        } else if (res.error) {
          failed.push({ channel: ch, error: res.error });
        }
      } catch (err) {
        failed.push({ channel: ch, error: (err as Error).message || "escalation_error" });
      }
    }

    if (delivered.length > 0 && this.incidents.get(rec.incidentKey) === rec) {
      rec.updatedAt = this.now();
      this.persistLedger();
    }

    this.recordAudit({
      kind: "escalation_wave",
      status: delivered.length > 0 ? "sent" : "failed",
      urgency: rec.urgency,
      tier: rec.urgency === "urgent" ? 2 : 1,
      dedupKey: rec.dedupKey,
      incidentKey: rec.incidentKey,
      sourceChannel: rec.sourceChannel,
      requestedChannels: [...waveChannels],
      deliveredChannels: delivered,
      failedChannels: failed,
      latencyMs: Math.max(0, this.now() - startedAt),
    });

    if (
      !this.closed &&
      !rec.acknowledged &&
      !rec.superseded &&
      this.incidents.get(rec.incidentKey) === rec &&
      rec.pendingWaves &&
      rec.pendingWaves.length > 0
    ) {
      if (!delivered.length && !this.stopped(rec)) {
        await this.runFollowupEscalationWave(rec, rec.pendingWaves.shift()!.channels, notice, plainText, actionHint);
      } else if (rec.allowEmergencyMultiChannelChase) {
        this.scheduleNextEscalationWave(rec, notice, plainText, actionHint);
      } else {
        rec.pendingWaves = [];
        rec.pendingDeliveryPayload = undefined;
        this.persistLedger();
      }
    } else {
      rec.pendingWaves = [];
      rec.pendingDeliveryPayload = undefined;
      if (!this.closed && this.incidents.get(rec.incidentKey) === rec) this.persistLedger();
    }
  }

  private formatReachoutExternalText(notice: Notice, actionHint?: string): string {
    return formatCleanExternalOutreachText({
      title: notice.title,
      body: notice.body,
      actionHint,
      anchors: notice.anchors,
      origin: notice.origin,
    });
  }

  private consumeRateSlot(urgency: "normal" | "urgent", nowMs: number): boolean {
    const bucket = urgency === "urgent" ? this.urgentWindowTimestamps : this.normalWindowTimestamps;
    const limit = urgency === "urgent" ? OUTBOUND_MAX_PER_WINDOW_URGENT : OUTBOUND_MAX_PER_WINDOW_NORMAL;
    const cutoff = nowMs - OUTBOUND_RATE_LIMIT_WINDOW_MS;
    while (bucket.length > 0 && bucket[0]! < cutoff) {
      bucket.shift();
    }
    if (bucket.length >= limit) return false;
    bucket.push(nowMs);
    return true;
  }

  private rememberDedupFingerprint(dedupKey: string, fp: string): void {
    this.dedupFingerprints.delete(dedupKey);
    this.dedupFingerprints.set(dedupKey, fp);
    while (this.dedupFingerprints.size > OUTBOUND_LEDGER_MAX_ENTRIES) {
      const oldest = this.dedupFingerprints.keys().next().value;
      if (oldest) this.dedupFingerprints.delete(oldest);
      else break;
    }
  }

  private rememberIncident(rec: ActiveIncidentRecord): void {
    this.incidents.delete(rec.incidentKey);
    this.incidents.set(rec.incidentKey, rec);
    while (this.incidents.size > OUTBOUND_LEDGER_MAX_ENTRIES) {
      const oldestKey = this.incidents.keys().next().value;
      if (!oldestKey) break;
      const old = this.incidents.get(oldestKey);
      if (old) {
        old.superseded = true;
        old.pendingWaves = [];
        if (old.escalationTimer) {
          clearTimeout(old.escalationTimer);
          old.escalationTimer = undefined;
        }
      }
      this.incidents.delete(oldestKey);
    }
  }

  private recordAudit(entry: Omit<OutboundAuditEntry, "id" | "ts">): OutboundAuditEntry {
    const full: OutboundAuditEntry = {
      id: `out_${randomUUID().slice(0, 10)}`,
      ts: this.now(),
      ...entry,
    };
    this.auditLog.push(full);
    if (this.auditLog.length > OUTBOUND_LEDGER_MAX_ENTRIES) {
      this.auditLog.splice(0, this.auditLog.length - OUTBOUND_LEDGER_MAX_ENTRIES);
    }
    return full;
  }

  private recordSuppressed(opts: {
    kind: OutboundAuditEntry["kind"];
    status: OutboundDispatchStatus;
    urgency: "normal" | "urgent";
    tier: AssistantTriageTier;
    dedupKey: string;
    incidentKey: string;
    sourceChannel?: AssistantOriginChannel;
    requestedChannels: AssistantReachoutChannel[];
    startedAt: number;
    reason: string;
  }): OutboundDispatchResult {
    const audit = this.recordAudit({
      kind: opts.kind,
      status: opts.status,
      urgency: opts.urgency,
      tier: opts.tier,
      dedupKey: opts.dedupKey,
      incidentKey: opts.incidentKey,
      sourceChannel: opts.sourceChannel,
      requestedChannels: opts.requestedChannels,
      deliveredChannels: [],
      failedChannels: [],
      latencyMs: Math.max(0, this.now() - opts.startedAt),
      reason: opts.reason,
    });
    return {
      status: opts.status,
      incidentKey: opts.incidentKey,
      dedupKey: opts.dedupKey,
      deliveredChannels: [],
      failedChannels: [],
      reason: opts.reason,
      audit,
    };
  }
}
