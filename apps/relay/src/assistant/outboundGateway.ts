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
  normalizeReachoutChannel, stripModelToolCallMarkup,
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
import { redact } from "../eventlog.ts";
import { timeZone, zonedParts } from "./timezone.ts";
import { isBoilerplate, planEscalationWaves, sendFirstAvailable, type EscalationWave, type EscalationOptions } from "./smartOutreachPolicy.ts";
import { ReplyEscalation } from "./replyEscalation.ts";

/** Structural group thread ID patterns across WeChat, Feishu, QQ, and generic IM channels. */
export const GROUP_THREAD_ID_RE =
  /(?:@chatroom$|^oc_|^(?:group|gid|grp)[:_-]|(?:^|[_:-])(?:grp|group|chatroom)(?:[_:-]|$))/i;

/** Returns true when a threadId structurally identifies a group chat (cannot be downgraded to DM). */
export function isStructuralGroupThreadId(threadId: string | undefined): boolean {
  return Boolean(threadId && GROUP_THREAD_ID_RE.test(threadId.trim()));
}

/**
 * Collapses consecutive repeated words/phrases (e.g. "VOD开发 VOD开发" -> "VOD开发",
 * "VOD 开发 VOD 开发" -> "VOD 开发", "VOD开发 · VOD开发" -> "VOD开发").
 */
export function dedupeConsecutiveAnchorSegments(input: string): string {
  let text = input.replace(/\s+/g, " ").trim();
  if (!text) return "";
  for (const sep of [
    { re: /\s*[·•]\s*/, joiner: " · " },
    { re: /\s*\/\s*/, joiner: " / " },
  ]) {
    const parts = text.split(sep.re).map((p) => p.trim()).filter(Boolean);
    if (parts.length > 1) {
      const deduped: string[] = [];
      for (const part of parts) {
        const prev = deduped[deduped.length - 1];
        if (!prev || prev.toLowerCase() !== part.toLowerCase()) {
          deduped.push(part);
        }
      }
      if (deduped.length < parts.length) {
        text = deduped.join(sep.joiner);
      }
    }
  }
  const tokens = text.split(" ").filter(Boolean);
  if (tokens.length > 1) {
    let changed = true;
    let cur = tokens;
    while (changed) {
      changed = false;
      for (let n = Math.min(4, Math.floor(cur.length / 2)); n >= 1; n -= 1) {
        let collapsed: string[] | null = null;
        for (let i = 0; i <= cur.length - 2 * n; i += 1) {
          let match = true;
          for (let k = 0; k < n; k += 1) {
            if (cur[i + k]!.toLowerCase() !== cur[i + n + k]!.toLowerCase()) {
              match = false;
              break;
            }
          }
          if (match) {
            collapsed = [...cur.slice(0, i + n), ...cur.slice(i + 2 * n)];
            break;
          }
        }
        if (collapsed) {
          cur = collapsed;
          changed = true;
          break;
        }
      }
    }
    text = cur.join(" ");
  }
  return text;
}

/**
 * Formats a concise, human-friendly anchor label:
 * - Strips redundant "终端 " / "终端 · " prefix and trailing "(设备名)" / "（设备名）" tail for terminal/agent anchors.
 * - Deduplicates consecutive repeated segments (e.g. "VOD开发 VOD开发 (Crosery 的 MacBook)" -> "VOD开发").
 */
export function formatInlineAnchorLabel(
  raw: string,
  channel?: AssistantOriginChannel,
  targetKind?: AssistantInlineAnchor["targetKind"],
): string {
  let text = String(raw || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  const isTerminalLike = channel === "terminal" || channel === "agent" || targetKind === "agent";
  if (isTerminalLike) {
    const withoutPrefix = text.replace(/^(?:终端(?:\s*[·•:：\-]\s*|\s+))+/, "").trim();
    if (withoutPrefix) text = withoutPrefix;
    const withoutDeviceTail = text.replace(/\s*[（(][^()（）]{2,48}[)）]\s*$/, "").trim();
    if (withoutDeviceTail) text = withoutDeviceTail;
  }
  const deduped = dedupeConsecutiveAnchorSegments(text);
  return deduped || text;
}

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
}

export interface ChannelReplyRequest {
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
  escalationTimer?: ReturnType<typeof setTimeout>;
  pendingWaves?: Array<{ delayMs: number; channels: AssistantReachoutChannel[] }>;
}

export interface SingleOutboundGatewayDeps {
  getOwnerActivity?: () => EscalationOptions["ownerActivity"];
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
  now?: () => number;
}

const DEFAULT_ADAPTER_CHANNELS: readonly AssistantReachoutChannel[] = ["phone_push", "desktop_notify"];
const LOCAL_NOTIFY_CHANNEL_SET = new Set<AssistantReachoutChannel>(["phone_push", "desktop_notify"]);
const EXPLICIT_ACK_PHRASE_RE =
  /^(?:知道了|收到[了啦]?|好[的了]?，?(?:我来?处理|我去处理|马上看|我来看看|先这样|收到)|我来处理|我去处理|已处理|已解决|不用提醒了|停止提醒|ok(?:ay)?|got it|ack(?:ed)?|handled)[\s!！。.,，~]*$/i;
const ACK_INTENT_FRAGMENT_RE =
  /(?:知道了|收到|我来处理|我去处理|先切|重启|让店长|联系|退一下|已经处理|放行|同意|我来看|马上处理|别再提醒)/i;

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

function extractIncidentKeywords(parts: Array<string | undefined>): string[] {
  const out = new Set<string>();
  const joined = parts.filter(Boolean).join(" ");
  // Extract meaningful CJK 2-4 char chunks and ASCII identifier tokens >= 3 chars for scoped Ack-Stop matching
  for (const m of joined.matchAll(/[A-Za-z0-9_-]{3,}/g)) {
    const tok = m[0].toLowerCase();
    if (!["incident", "notify", "agent", "system", "urgent", "normal", "the", "and", "for"].includes(tok)) {
      out.add(tok);
    }
  }
  const stopWords = new Set(["紧急", "提醒", "通知", "主人", "老板", "请确认", "确认", "处理", "急找", "异常", "故障", "需要", "已经"]);
  for (const m of joined.matchAll(/[\u4e00-\u9fa5]{2,8}/g)) {
    const seg = m[0];
    if (!stopWords.has(seg)) out.add(seg);
    // Add 2-char domain roots so e.g. "出酒机离线" matches owner reply "出酒机我重启了"
    for (let i = 0; i + 2 <= seg.length && i < 6; i += 2) {
      const sub = seg.slice(i, i + 2);
      if (!stopWords.has(sub)) out.add(sub);
    }
  }
  return [...out].slice(0, 24);
}

function isWithinQuietHours(nowMs: number, quiet?: { startHour: number; endHour: number }): boolean {
  if (!quiet) return false;
  const { hour } = zonedParts(nowMs, timeZone());
  if (quiet.startHour === quiet.endHour) return false;
  if (quiet.startHour < quiet.endHour) {
    return hour >= quiet.startHour && hour < quiet.endHour;
  }
  return hour >= quiet.startHour || hour < quiet.endHour;
}

/**
 * Full-spectrum secret & credential redaction applied before any outbound gateway dispatch.
 * Covers OpenAI/Anthropic keys, Google AIza keys, GitHub tokens, Slack tokens, Bearer tokens,
 * AWS keys, JWTs, PEM private keys, and base eventlog redactions.
 */
export function redactOutboundSecrets(raw: string): string {
  return redact(raw)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, "sk-ant-***")
    .replace(/\bsk-proj-[A-Za-z0-9_-]{8,}\b/g, "sk-proj-***")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "sk-***")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "AIza***")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "github_pat_***")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "gh***")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "xox***")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "AKIA***")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{10,}=*/gi, "Bearer ***")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "jwt.***");
}

function sanitizeOutboundProse(raw: string): string {
  return redactOutboundSecrets(stripModelToolCallMarkup(raw)).replace(/\r\n?/g, "\n").trim();
}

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
        this.incidents.set(item.incidentKey, {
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
        });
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
    // Silence all pending waves on owner activity; only acknowledge the matching incident(s).
    this.replies.stop();
    const openIncidents = [...this.incidents.values()].filter((r) => !r.acknowledged);
    for (const rec of openIncidents) {
      rec.stopped = true;
      clearTimeout(rec.escalationTimer);
      rec.escalationTimer = undefined;
      rec.pendingWaves = [];
    }
    if (openIncidents.length === 0) return acked;

    const cleanText = (meta.text ?? "").trim();
    const lowerText = cleanText.toLowerCase();
    const cleanAgentKey = (meta.agentKey ?? "").trim().toLowerCase();
    const isStandaloneAck = Boolean(cleanText) && EXPLICIT_ACK_PHRASE_RE.test(cleanText);
    const hasAckIntent = isStandaloneAck || (Boolean(cleanText) && ACK_INTENT_FRAGMENT_RE.test(cleanText));

    const matchedByScope: ActiveIncidentRecord[] = [];
    for (const rec of openIncidents) {
      if (meta.threadId && rec.threadId && rec.threadId === meta.threadId) {
        matchedByScope.push(rec);
        continue;
      }
      if (cleanAgentKey && rec.agent && rec.agent.trim().toLowerCase() === cleanAgentKey) {
        matchedByScope.push(rec);
        continue;
      }
      if (cleanText) {
        if (lowerText.includes(rec.incidentKey.toLowerCase()) || lowerText.includes(rec.dedupKey.toLowerCase())) {
          matchedByScope.push(rec);
          continue;
        }
        const keywordHit =
          (rec.keywords ?? []).some((kw) => kw.length >= 2 && lowerText.includes(kw.toLowerCase())) ||
          (Boolean(rec.sender) && rec.sender!.length >= 2 && lowerText.includes(rec.sender!.toLowerCase())) ||
          (Boolean(rec.agent) && lowerText.includes(rec.agent!.toLowerCase()));
        if (keywordHit) {
          matchedByScope.push(rec);
          continue;
        }
      }
    }

    if (matchedByScope.length > 0) {
      for (const rec of matchedByScope) {
        this.acknowledge(rec.incidentKey, { channel: meta.channel, actor: meta.actor });
        acked.push(rec.incidentKey);
      }
      return acked;
    }

    // Only if the owner sent explicit acknowledgment phrasing (e.g. "知道了" / "收到我来处理")
    // without naming a specific incident, acknowledge strictly the single unambiguous open incident
    // on that channel (never mass-clearing multiple unrelated P0s).
    if (hasAckIntent) {
      const channelCandidates = openIncidents.filter(
        (rec) =>
          openIncidents.length === 1 || meta.channel === "app" ||
          rec.sourceChannel === meta.channel ||
          rec.deliveredChannels.has(meta.channel as AssistantReachoutChannel),
      );
      if (channelCandidates.length === 1) {
        const only = channelCandidates[0]!;
        this.acknowledge(only.incidentKey, { channel: meta.channel, actor: meta.actor });
        acked.push(only.incidentKey);
      }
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
    const targetChannels = plan.wave1Channels;
    const waves = custom.length ? custom : plan.followupWaves;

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

    // 5. Two-phase fan-out: dispatch external social channels first so `phone_push` and `desktop_notify`
    // receive the real populated `deliveredChannels` (never empty `[]`).
    const incidentRec = this.reserve(baseNotice, stateFingerprint, urgency, latestRec);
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
    incidentRec.pendingWaves = waves;
    this.scheduleNextEscalationWave(incidentRec, finalNotice, plainText, cleanActionHint);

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
    const plainText = this.formatReachoutExternalText(sanitizedNotice);
    const externalTargets = targetChannels.filter((ch) => !LOCAL_NOTIFY_CHANNEL_SET.has(ch));
    const localTargets = targetChannels.filter((ch) => LOCAL_NOTIFY_CHANNEL_SET.has(ch));
    return {
      suppressed: false,
      startedAt,
      nowMs,
      urgency,
      tier,
      dedupKey,
      incidentKey,
      stateFingerprint,
      sourceChannel,
      targetChannels,
      externalTargets, waves,
      localTargets,
      sanitizedNotice,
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
    rec.pendingWaves = prepared.waves;
    this.scheduleNextEscalationWave(rec, finalNotice, prepared.plainText);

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
    const incidentKey = dedupKey;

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
          threadId: req.threadId,
          replyToMessageId: req.replyToMessageId,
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
            role: "assistant",
            text: effectiveText,
            via: "text",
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
  ): void {
    if (this.stopped(rec)) {
      rec.pendingWaves = [];
      return;
    }
    const nextWave = rec.pendingWaves?.shift();
    if (!nextWave) return;
    const waveChannels = nextWave.channels.filter((ch) => !rec.deliveredChannels.has(ch));
    if (waveChannels.length === 0) {
      this.scheduleNextEscalationWave(rec, notice, plainText, actionHint);
      return;
    }
    rec.escalationTimer = setTimeout(() => {
      void this.runFollowupEscalationWave(rec, waveChannels, notice, plainText, actionHint);
    }, nextWave.delayMs);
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
    if (this.closed || rec.superseded || this.incidents.get(rec.incidentKey) !== rec) {
      rec.pendingWaves = [];
      return;
    }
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
    for (const ch of waveChannels) {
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
      } else this.scheduleNextEscalationWave(rec, notice, plainText, actionHint);
    } else {
      rec.pendingWaves = [];
    }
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
        label: formatInlineAnchorLabel(
          req.sender ? `${channelDisplayLabel(sourceChannel)} · ${req.sender}` : channelDisplayLabel(sourceChannel),
          sourceChannel,
          req.threadId ? "channel_thread" : "none",
        ),
        status,
        targetKind: req.threadId ? "channel_thread" : "none",
        ...(req.threadId ? { targetId: req.threadId } : {}),
        detail: `来源渠道：${channelDisplayLabel(sourceChannel)}${req.sender ? `（${req.sender}）` : ""}`,
      });
    }
    if (req.agent) {
      const rawAgentLabel = req.agent.includes(":") ? req.agent.split(":").pop() || req.agent : req.agent;
      anchors.push({
        id: "agent",
        channel: "terminal",
        label: formatInlineAnchorLabel(rawAgentLabel, "terminal", "agent"),
        status,
        targetKind: "agent",
        targetId: req.agent,
        detail: "点击直达对应 Agent 会话",
      });
    } else if (req.taskId) {
      anchors.push({
        id: "task",
        label: formatInlineAnchorLabel(req.title, undefined, "task"),
        status,
        targetKind: "task",
        targetId: req.taskId,
        detail: "点击查看关联任务",
      });
    }
    return anchors;
  }

  private buildReachoutActions(
    _req: NotifyOwnerRequest,
    incidentKey: string,
    urgency: "normal" | "urgent",
  ): AssistantInlineAction[] {
    // Natural assistant prose: never auto-attach redundant open_agent ("直达会话") / open_task ("查看任务")
    // or normal-tier action button rows. Only Tier 2 urgent reachouts with follow-up escalation attach a
    // single quiet, non-primary Ack-Stop link ("不再提醒") rendered inline in the timestamp footer.
    if (urgency !== "urgent") return [];
    return [
      {
        id: `ack:${incidentKey}`,
        label: "不再提醒",
        kind: "ack",
        targetId: incidentKey,
      },
    ];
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
