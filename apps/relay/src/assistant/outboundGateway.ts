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
import { createHash, randomUUID } from "node:crypto";
import {
  INLINE_PROSE_DETAIL_MAX_ITEMS,
  OUTBOUND_LEDGER_MAX_ENTRIES,
  OUTBOUND_MAX_PER_WINDOW_NORMAL,
  OUTBOUND_MAX_PER_WINDOW_URGENT,
  OUTBOUND_RATE_LIMIT_WINDOW_MS,
  channelDisplayLabel,
  formatExternalImSummary,
  normalizeOriginChannel,
  normalizeReachoutChannel,
  type AssistantCollapsibleDetail,
  type AssistantInlineAction,
  type AssistantInlineAnchor,
  type AssistantItem,
  type AssistantOrigin,
  type AssistantOriginChannel,
  type AssistantReachoutChannel,
  type AssistantTriageTier,
  type Notice,
} from "@herdr-pocket/protocol";
import { redact } from "../eventlog.ts";
import { selectUrgentReachoutChannels } from "./triagePolicy.ts";

export interface OutboundAdapterPayload {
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
  urgency: "normal" | "urgent";
  channels?: readonly AssistantReachoutChannel[];
  sourceChannel?: AssistantOriginChannel;
  dedupKey: string;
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
  collapsibleDetails?: AssistantCollapsibleDetail[];
  anchors?: AssistantInlineAnchor[];
  actions?: AssistantInlineAction[];
}

export interface ChannelReplyRequest {
  targetChannel: "wechat" | "feishu" | "qq";
  chatType: "dm" | "group";
  threadId?: string;
  replyToMessageId?: string;
  text: string;
  originChannel?: AssistantOriginChannel;
  confirmed?: boolean;
  dedupKey?: string;
}

export type OutboundDispatchStatus =
  | "sent"
  | "suppressed_dedup"
  | "suppressed_acked"
  | "suppressed_quiet_hours"
  | "suppressed_rate_limit"
  | "needs_confirm"
  | "failed";

export interface OutboundAuditEntry {
  id: string;
  ts: number;
  kind: "notify_owner" | "channel_reply" | "escalation_wave";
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

interface ActiveIncidentRecord {
  incidentKey: string;
  dedupKey: string;
  stateFingerprint: string;
  urgency: "normal" | "urgent";
  sourceChannel?: AssistantOriginChannel;
  threadId?: string;
  deliveredChannels: Set<AssistantReachoutChannel>;
  createdAt: number;
  updatedAt: number;
  acknowledged: boolean;
  acknowledgedAt?: number;
  acknowledgedBy?: string;
  noticeId?: string;
  escalationTimer?: ReturnType<typeof setTimeout>;
}

export interface SingleOutboundGatewayDeps {
  adapters?: OutboundChannelAdapterMap;
  getBoundChannels?: () => AssistantReachoutChannel[];
  onMirrorTimelineItem?: (item: AssistantItem) => void;
  onEmitTimelineNotice?: (notice: Notice) => void;
  onUpdateNoticeAck?: (incidentKey: string, ack: { acknowledgedAt: number; acknowledgedBy: string }) => void;
  onLog?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  quietHours?: { startHour: number; endHour: number };
  now?: () => number;
}

const DEFAULT_ADAPTER_CHANNELS: readonly AssistantReachoutChannel[] = ["phone_push", "desktop_notify"];

function computeStateHash(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 20);
}

function normalizeFingerprintInput(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "<t>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isWithinQuietHours(nowMs: number, quiet?: { startHour: number; endHour: number }): boolean {
  if (!quiet) return false;
  const hour = new Date(nowMs).getHours();
  if (quiet.startHour === quiet.endHour) return false;
  if (quiet.startHour < quiet.endHour) {
    return hour >= quiet.startHour && hour < quiet.endHour;
  }
  return hour >= quiet.startHour || hour < quiet.endHour;
}

function sanitizeOutboundProse(raw: string): string {
  return redact(raw).replace(/\r\n?/g, "\n").trim();
}

export class SingleOutboundGateway {
  private readonly deps: SingleOutboundGatewayDeps;
  private readonly adapters: OutboundChannelAdapterMap;
  private readonly now: () => number;
  private readonly incidents = new Map<string, ActiveIncidentRecord>();
  private readonly dedupFingerprints = new Map<string, string>();
  private readonly auditLog: OutboundAuditEntry[] = [];
  private readonly normalWindowTimestamps: number[] = [];
  private readonly urgentWindowTimestamps: number[] = [];
  private closed = false;

  constructor(deps: SingleOutboundGatewayDeps = {}) {
    this.deps = deps;
    this.adapters = { ...(deps.adapters ?? {}) };
    this.now = deps.now ?? Date.now;
  }

  /** Registers or replaces an outbound delivery adapter (e.g., Feishu bridge, WeChat, QQ, phone push). */
  registerAdapter(channel: AssistantReachoutChannel, adapter: OutboundChannelAdapter): void {
    this.adapters[channel] = adapter;
  }

  /** Returns all channels currently capable of outbound delivery (bound connectors + registered adapters). */
  availableChannels(): AssistantReachoutChannel[] {
    const out = new Set<AssistantReachoutChannel>(DEFAULT_ADAPTER_CHANNELS);
    for (const ch of Object.keys(this.adapters) as AssistantReachoutChannel[]) {
      if (this.adapters[ch]) out.add(ch);
    }
    for (const ch of this.deps.getBoundChannels?.() ?? []) {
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
    this.deps.onUpdateNoticeAck?.(key, { acknowledgedAt: ts, acknowledgedBy: by });
    this.deps.onLog?.("info", `outbound ack-stop recorded for ${key}`, {
      incidentKey: key,
      channel: meta.channel,
      stoppedTimers,
    });
    return { acknowledged: true, stoppedTimers, incidentKey: key };
  }

  /**
   * Cross-channel Ack-Stop trigger: when the owner replies or interacts on ANY channel
   * (App, Desktop, Phone, WeChat, Feishu, QQ), automatically acknowledges matching open urgent incidents
   * and halts pending follow-up escalations.
   */
  acknowledgeFromOwnerActivity(meta: {
    channel: AssistantOriginChannel;
    actor?: string;
    threadId?: string;
    incidentKey?: string;
  }): string[] {
    const acked: string[] = [];
    if (meta.incidentKey) {
      const res = this.acknowledge(meta.incidentKey, { channel: meta.channel, actor: meta.actor });
      if (res.acknowledged) acked.push(meta.incidentKey);
      return acked;
    }
    for (const rec of this.incidents.values()) {
      if (rec.acknowledged) continue;
      // Owner activity in the app or on any channel that received or originated the incident stops escalation.
      const channelRelevant =
        meta.channel === "app" ||
        rec.sourceChannel === meta.channel ||
        rec.deliveredChannels.has(meta.channel as AssistantReachoutChannel) ||
        (Boolean(meta.threadId) && rec.threadId === meta.threadId);
      if (channelRelevant) {
        this.acknowledge(rec.incidentKey, { channel: meta.channel, actor: meta.actor });
        acked.push(rec.incidentKey);
      }
    }
    return acked;
  }

  /**
   * Primary `notify_owner` execution path through the Single Outbound Gateway.
   */
  async notifyOwner(req: NotifyOwnerRequest): Promise<OutboundDispatchResult> {
    const startedAt = this.now();
    const urgency: "normal" | "urgent" = req.urgency === "urgent" ? "urgent" : "normal";
    const tier: AssistantTriageTier = urgency === "urgent" ? 2 : 1;
    const dedupKey = req.dedupKey.trim() || `notify:${computeStateHash(`${req.title}:${req.summary}`)}`;
    const incidentKey = dedupKey;
    const sourceChannel = req.sourceChannel ? normalizeOriginChannel(req.sourceChannel) : undefined;
    const cleanTitle = sanitizeOutboundProse(req.title).slice(0, 80) || (urgency === "urgent" ? "紧急事项需确认" : "进展同步");
    const cleanSummary = sanitizeOutboundProse(req.summary);
    const cleanActionHint = req.actionHint ? sanitizeOutboundProse(req.actionHint) : undefined;

    const stateFingerprint =
      req.stateFingerprint?.trim() ||
      computeStateHash(
        `${urgency}\0${dedupKey}\0${normalizeFingerprintInput(cleanTitle)}\0${normalizeFingerprintInput(cleanSummary)}\0${normalizeFingerprintInput(cleanActionHint ?? "")}`,
      );

    const bound = this.availableChannels();
    const explicit = (req.channels ?? [])
      .map((c) => normalizeReachoutChannel(c))
      .filter((c): c is AssistantReachoutChannel => Boolean(c));

    const followupDeferredSet = new Set<AssistantReachoutChannel>(
      req.followupEscalation && req.followupEscalation.delayMs > 0
        ? req.followupEscalation.channels.filter((ch) => !explicit.includes(ch))
        : [],
    );

    const rawTargetChannels: AssistantReachoutChannel[] =
      urgency === "urgent"
        ? selectUrgentReachoutChannels({
            sourceChannel,
            boundChannels: bound,
            explicitChannels: explicit,
            escalateBackup: req.escalateBackup !== false,
          })
        : explicit.length > 0
          ? [...new Set(explicit)]
          : ["desktop_notify"];

    // Hold back channels explicitly staged for delayed follow-up escalation so Ack-Stop can cancel Wave 2.
    const targetChannels: AssistantReachoutChannel[] =
      followupDeferredSet.size > 0
        ? rawTargetChannels.filter((ch) => !followupDeferredSet.has(ch))
        : rawTargetChannels;

    // 1. Unconditional Ack-Stop gate: once an incident is acknowledged on any channel,
    // never re-notify or re-escalate for that incidentKey (new incidents use a distinct key).
    const existingIncident = this.incidents.get(incidentKey);
    if (existingIncident?.acknowledged) {
      return this.recordSuppressed({
        kind: "notify_owner",
        status: "suppressed_acked",
        urgency,
        tier,
        dedupKey,
        incidentKey,
        sourceChannel,
        requestedChannels: targetChannels,
        startedAt,
        reason: `incident ${incidentKey} already acknowledged by ${existingIncident.acknowledgedBy ?? "owner"} (Ack-Stop active)`,
      });
    }

    // 2. Deterministic fingerprint deduplication (zero magic cooldown window).
    const priorFingerprint = this.dedupFingerprints.get(dedupKey);
    if (priorFingerprint && priorFingerprint === stateFingerprint) {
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
    const anchors = this.buildReachoutAnchors(req, sourceChannel, urgency);
    const collapsibleDetails = (req.collapsibleDetails ?? []).slice(0, INLINE_PROSE_DETAIL_MAX_ITEMS);
    const actions: AssistantInlineAction[] = req.actions
      ? [...req.actions]
      : this.buildReachoutActions(req, incidentKey, urgency);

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

    const plainText = this.formatReachoutExternalText(baseNotice, cleanActionHint);

    // 5. Fan-out concurrently across target channels via registered adapters.
    const delivered: AssistantReachoutChannel[] = [];
    const failed: Array<{ channel: AssistantReachoutChannel; error: string }> = [];

    const dispatchResults = await Promise.all(
      targetChannels.map(async (ch) => {
        const adapter = this.adapters[ch];
        if (!adapter) {
          return { ch, ok: false, error: "adapter_not_configured" };
        }
        try {
          const res = await adapter({
            channel: ch,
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
            notice: baseNotice,
          });
          return { ch, ok: res.ok, error: res.error };
        } catch (err) {
          return { ch, ok: false, error: (err as Error).message || "dispatch_error" };
        }
      }),
    );

    for (const r of dispatchResults) {
      if (r.ok) delivered.push(r.ch);
      else if (r.error && r.error !== "adapter_not_configured") {
        failed.push({ channel: r.ch, error: r.error });
      }
    }

    const finalNotice: Notice = {
      ...baseNotice,
      deliveredChannels: delivered,
      origin: {
        ...origin,
        deliveredChannels: delivered,
      },
    };

    // Always record fingerprint & incident state when delivered or mirrored to timeline.
    this.rememberDedupFingerprint(dedupKey, stateFingerprint);
    const incidentRec: ActiveIncidentRecord = {
      incidentKey,
      dedupKey,
      stateFingerprint,
      urgency,
      sourceChannel,
      threadId: req.threadId,
      deliveredChannels: new Set(delivered),
      createdAt: existingIncident?.createdAt ?? nowMs,
      updatedAt: nowMs,
      acknowledged: false,
      noticeId: finalNotice.id,
    };
    if (existingIncident?.escalationTimer) {
      clearTimeout(existingIncident.escalationTimer);
    }
    this.rememberIncident(incidentRec);

    // Mirror unified notice onto Herdr Pocket timeline.
    this.deps.onEmitTimelineNotice?.(finalNotice);

    // Optional delayed escalation wave (strictly cancelled by Ack-Stop if owner responds first!).
    if (
      urgency === "urgent" &&
      req.followupEscalation &&
      req.followupEscalation.channels.length > 0 &&
      req.followupEscalation.delayMs > 0 &&
      !this.closed
    ) {
      const waveChannels = req.followupEscalation.channels.filter((ch) => !delivered.includes(ch));
      if (waveChannels.length > 0) {
        incidentRec.escalationTimer = setTimeout(() => {
          void this.runFollowupEscalationWave(incidentRec, waveChannels, finalNotice, plainText, cleanActionHint);
        }, req.followupEscalation.delayMs);
        incidentRec.escalationTimer.unref?.();
      }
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
   * Sends a channel reply (`reply_wechat`, `reply_feishu_dm`, `reply_feishu_group`, `reply_qq`)
   * through the Single Outbound Gateway with group cross-channel confirmation gating,
   * secret redaction, and bidirectional timeline mirroring.
   */
  async sendChannelReply(req: ChannelReplyRequest): Promise<OutboundDispatchResult> {
    const startedAt = this.now();
    const cleanText = sanitizeOutboundProse(req.text);
    const dedupKey =
      req.dedupKey?.trim() ||
      `reply:${req.targetChannel}:${req.threadId ?? "dm"}:${computeStateHash(normalizeFingerprintInput(cleanText))}`;
    const incidentKey = dedupKey;

    // Cross-channel group write guard (fail-closed unless explicitly confirmed by owner).
    const isCrossChannelGroupWrite =
      req.chatType === "group" &&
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
          text: cleanText,
          plainText: cleanText,
          sourceChannel: req.originChannel,
          threadId: req.threadId,
          replyToMessageId: req.replyToMessageId,
          chatType: req.chatType,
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

    const mirroredItem: AssistantItem | undefined =
      delivered.length > 0
        ? {
            id: `mirror_${randomUUID().slice(0, 10)}`,
            ts: this.now(),
            role: "assistant",
            text: cleanText,
            via: "text",
            triageTier: 1,
            origin: {
              channel: req.targetChannel,
              chatType: req.chatType,
              ...(req.threadId ? { threadId: req.threadId } : {}),
              ...(externalMessageId ? { externalMessageId } : {}),
              direction: "outbound_reply",
              deliveredChannels: delivered,
            },
          }
        : undefined;

    if (mirroredItem) {
      this.deps.onMirrorTimelineItem?.(mirroredItem);
    }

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
    for (const rec of this.incidents.values()) {
      if (rec.escalationTimer) {
        clearTimeout(rec.escalationTimer);
        rec.escalationTimer = undefined;
      }
    }
  }

  private async runFollowupEscalationWave(
    rec: ActiveIncidentRecord,
    waveChannels: readonly AssistantReachoutChannel[],
    notice: Notice,
    plainText: string,
    actionHint?: string,
  ): Promise<void> {
    rec.escalationTimer = undefined;
    if (this.closed) return;
    const startedAt = this.now();
    if (rec.acknowledged) {
      this.recordAudit({
        kind: "escalation_wave",
        status: "suppressed_acked",
        urgency: "urgent",
        tier: 2,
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
    for (const ch of waveChannels) {
      if (rec.acknowledged || this.closed) break;
      const adapter = this.adapters[ch];
      if (!adapter) continue;
      try {
        const res = await adapter({
          channel: ch,
          urgency: "urgent",
          tier: 2,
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

    this.recordAudit({
      kind: "escalation_wave",
      status: delivered.length > 0 ? "sent" : "failed",
      urgency: "urgent",
      tier: 2,
      dedupKey: rec.dedupKey,
      incidentKey: rec.incidentKey,
      sourceChannel: rec.sourceChannel,
      requestedChannels: [...waveChannels],
      deliveredChannels: delivered,
      failedChannels: failed,
      latencyMs: Math.max(0, this.now() - startedAt),
    });
  }

  private buildReachoutAnchors(
    req: NotifyOwnerRequest,
    sourceChannel: AssistantOriginChannel | undefined,
    urgency: "normal" | "urgent",
  ): AssistantInlineAnchor[] {
    if (req.anchors?.length) return [...req.anchors];
    const anchors: AssistantInlineAnchor[] = [];
    const status = urgency === "urgent" ? "urgent" : "done";
    if (sourceChannel && sourceChannel !== "system" && sourceChannel !== "app") {
      anchors.push({
        id: "src",
        channel: sourceChannel,
        label: req.sender ? `${channelDisplayLabel(sourceChannel)} · ${req.sender}` : channelDisplayLabel(sourceChannel),
        status,
        targetKind: req.threadId ? "channel_thread" : "none",
        ...(req.threadId ? { targetId: req.threadId } : {}),
        detail: `来源渠道：${channelDisplayLabel(sourceChannel)}${req.sender ? `（${req.sender}）` : ""}`,
      });
    }
    if (req.agent) {
      anchors.push({
        id: "agent",
        channel: "terminal",
        label: req.agent.includes(":") ? req.agent.split(":").pop() || req.agent : req.agent,
        status,
        targetKind: "agent",
        targetId: req.agent,
        detail: "点击直达对应 Agent 会话",
      });
    } else if (req.taskId) {
      anchors.push({
        id: "task",
        label: req.title,
        status,
        targetKind: "task",
        targetId: req.taskId,
        detail: "点击查看关联任务",
      });
    }
    return anchors;
  }

  private buildReachoutActions(
    req: NotifyOwnerRequest,
    incidentKey: string,
    urgency: "normal" | "urgent",
  ): AssistantInlineAction[] {
    // Only attach lightweight actions when genuine human ack or operation is required.
    if (urgency !== "urgent" && !req.actionHint) return [];
    const actions: AssistantInlineAction[] = [
      {
        id: `ack:${incidentKey}`,
        label: "知道了",
        kind: "ack",
        primary: true,
        targetId: incidentKey,
      },
    ];
    if (req.agent) {
      actions.push({
        id: `open:${req.agent}`,
        label: "直达会话",
        kind: "open_agent",
        targetId: req.agent,
      });
    } else if (req.taskId) {
      actions.push({
        id: `task:${req.taskId}`,
        label: "查看任务",
        kind: "open_task",
        targetId: req.taskId,
      });
    }
    return actions;
  }

  private formatReachoutExternalText(notice: Notice, actionHint?: string): string {
    const srcLabel = notice.origin?.channel ? channelDisplayLabel(notice.origin.channel) : "";
    const senderPart = notice.origin?.sender ? ` · ${notice.origin.sender}` : "";
    const head = notice.urgent
      ? `[紧急] ${srcLabel ? `来源：${srcLabel}${senderPart} | ` : ""}${notice.title}`
      : notice.title;
    const body = formatExternalImSummary(notice.body, notice.anchors);
    const lines = [head, body];
    if (actionHint && !body.includes(actionHint)) {
      lines.push(`需你处理：${actionHint}`);
    }
    if (notice.urgent) {
      lines.push("在任意端回复或确认后，后续提醒会自动停止。");
    }
    return lines.join("\n");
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
      if (old?.escalationTimer) clearTimeout(old.escalationTimer);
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
