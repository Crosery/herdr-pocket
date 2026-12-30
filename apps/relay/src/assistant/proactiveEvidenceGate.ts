/**
 * Proactive Read-Before-Notify Hard Gate, Quiet-by-Default Disposition,
 * and Origin-First Resolution state machine.
 *
 * Enforces three structural invariants before any proactive owner outreach:
 *   1. Read-Before-Notify: an immutable, sealed `EvidenceReceipt` proving both
 *      substantive source-context inspection AND prior-disposition verification
 *      is required before external alerting is permitted.
 *   2. Quiet-by-Default: already-handled items, owner-read/replied threads,
 *      unchanged state, colleague peer-to-peer group chatter, self-audit apology
 *      follow-ups, and casual noise deterministically settle in `quiet_suppressed`.
 *   3. Origin-First Resolution: questions/requests resolvable directly in the
 *      originating channel stay in `origin_reply_only` without cross-channel reachout.
 */
import { createHash, randomUUID } from "node:crypto";
import type { AssistantOrigin, AssistantOriginChannel } from "@herdr-pocket/protocol";
import { isBoilerplate } from "./smartOutreachPolicy.ts";
import { evaluateOrthogonalTriageAxes } from "./triagePolicy.ts";

/** Truncated SHA-256 digest length for evidence receipt integrity seals. */
const RECEIPT_SEAL_HEX_LEN = 24;
/** Bounded maximum source reads retained in a single turn ledger. */
const MAX_INSPECTED_SOURCES_PER_TURN = 64;
/** Bounded maximum verified actions retained in a single turn ledger. */
const MAX_VERIFIED_ACTIONS_PER_TURN = 64;
/** Minimum normalized characters for a substantive source observation. */
const MIN_SUBSTANTIVE_SUMMARY_CHARS = 4;

/** Tools that only converse, search schemas, or notify without inspecting source truth. */
export const NON_EVIDENCE_TOOLS: ReadonlySet<string> = new Set([
  "notify_owner",
  "ack_incident",
  "search_tools",
  "list_social_channels",
  "reply_wechat",
  "reply_qq",
  "reply_feishu_dm",
  "reply_feishu_group",
  "reply_wecom",
  "reply_dingtalk",
  "remember_about_user",
  "update_memory",
  "forget_memory",
]);

/** Tools that read source context, session history, logs, tasks, or workspace state. */
export const READ_INSPECTION_TOOLS: ReadonlySet<string> = new Set([
  "read_agent",
  "read_logs",
  "read_session",
  "search_sessions",
  "list_agents",
  "list_files",
  "read_file",
  "inspect_workspace",
  "list_tasks",
  "list_calendar_tasks",
  "read_channel_messages",
  "read_thread_history",
  "check_owner_disposition",
  "quotas",
  "browser_act",
  "browser_net",
  "fetch_webpage",
  "web_search",
  "tea_list_peers",
]);

export type EvidenceSourceKind =
  | "channel_message"
  | "thread_history"
  | "agent_events"
  | "terminal_read"
  | "log_read"
  | "task_state"
  | "owner_activity"
  | "tool_query"
  | "system_monitor";

export type VerifiedActionKind =
  | "read_source_context"
  | "checked_prior_disposition"
  | "checked_owner_read_or_reply"
  | "verified_tool_execution"
  | "replied_in_origin"
  | "checked_system_health";

export interface InspectedSourceEntry {
  readonly sourceId: string;
  readonly kind: EvidenceSourceKind;
  readonly channel?: AssistantOriginChannel;
  readonly threadId?: string;
  readonly observedAt: number;
  readonly summaryHash: string;
  readonly substantive: boolean;
  readonly ownerAlreadyRepliedAfter?: boolean;
  readonly ownerReadAt?: number;
  readonly alreadyHandled?: boolean;
}

export interface VerifiedActionEntry {
  readonly receiptId: string;
  readonly toolName: string;
  readonly kind: VerifiedActionKind;
  readonly ok: boolean;
  readonly recordedAt: number;
  readonly targetId?: string;
}

export interface EvidenceReceipt {
  readonly receiptId: string;
  readonly turnId: string;
  readonly inspectedSources: readonly InspectedSourceEntry[];
  readonly verifiedActions: readonly VerifiedActionEntry[];
  readonly observedReadOrReplyAt: number | null;
  readonly ownerAlreadyHandled: boolean;
  readonly hasSubstantiveSourceRead: boolean;
  readonly hasDispositionCheck: boolean;
  readonly issuedAt: number;
  readonly sealHash: string;
}

export type QuietSuppressionReason =
  | "owner_already_replied"
  | "owner_already_read"
  | "already_handled"
  | "peer_to_peer_chatter"
  | "self_audit_followup"
  | "unchanged_state"
  | "casual_or_noise"
  | "non_urgent_guard"
  | "no_new_owner_decision";

export type MissingEvidenceCheck = "source_context" | "prior_disposition" | "substantive_content";

export type ProactiveDispositionState =
  | {
      readonly state: "blocked_missing_evidence";
      readonly reason: string;
      readonly missingChecks: readonly MissingEvidenceCheck[];
      readonly externalAllowed: false;
    }
  | {
      readonly state: "quiet_suppressed";
      readonly reason: QuietSuppressionReason;
      readonly detail: string;
      readonly externalAllowed: false;
    }
  | {
      readonly state: "origin_reply_only";
      readonly originChannel: AssistantOriginChannel;
      readonly threadId?: string;
      readonly reason: string;
      readonly externalAllowed: false;
      readonly crossChannelNotifyBlocked: true;
    }
  | {
      readonly state: "escalate_single_channel";
      readonly reason: string;
      readonly urgency: "normal" | "urgent";
      readonly receipt: EvidenceReceipt;
      readonly externalAllowed: true;
    };

// Deterministic patterns for peer-to-peer group chatter, self-audit apology follow-ups,
// and owner-decision / approval / offline commitment gates.
const PEER_TO_PEER_LEADING_AT_RE =
  /^\s*(?:@([\u4e00-\u9fa5A-Za-z0-9_-]{1,16})|(?:问|找)([\u4e00-\u9fa5]{2,4})(?:[：:，,\s]|说|一下))/;

const PEER_DISCLAIMER_OR_PATCH_RE =
  /(?:(?:这个问题|这条|这是|刚才那条).{0,8}(?:问|找|给|针对)(?!主人|你)[\u4e00-\u9fa5A-Za-z]{1,8}的)|(?:我先(?:不替你答应|没替你答|不替你答))|(?:^(?:补一下刚才那条|补个刚才那条|再补一嘴|再补充|补一句))/;

const SELF_AUDIT_FOLLOWUP_RE =
  /(?:自我纠错|纠错|纠正|说错|弄错|看错|写错|搞错|搞混|混淆|误说|误报|误判|口误|补道歉|再次道歉|致歉|重新澄清|刚才说.{0,12}(?:错|误|不准)|提醒到点时间.{0,16}发生时间|原始渠道.{0,12}未核实)/;

const OFFLINE_OR_APPROVAL_GATE_RE =
  /(?:工位|当面|线下|碰一下|碰个面|开个?会|拉个?会|会议|约时间|打个?语音|打个?电话|视频会|面聊|见面|认领|纳管|归属|审批|批准|授权|拍板|签字|盖章|放款|放行|打款|转账|上线审批|生产变更|删除|下线|回滚|写操作|开通权限|加权限|2FA|MFA|验证码|U盾|必须本人|需本人(?:确认|操作|拍板|签字|验证|授权|放行))/i;

const ORIGIN_RESOLVABLE_QUERY_RE =
  /(?:在哪|在哪里|文档|地址|链接|url|版本号|版本是多少|是什么|查下|查一下|看一下|看下|谁负责|有没有|多少|怎么用|状态怎么样|发一下|说明一下|解释一下|你好|谢谢|收到|进度怎么样)/i;

const CASUAL_NOISE_RE =
  /^(?:中午吃啥|晚上吃什么|哈哈哈+|收到[了啦]?|好的[呀啊呢]?|谢谢|辛苦了?|早安|晚安|点赞|打卡|摸鱼|在吗\??|ok(?:ay)?|hi|hello|\+1|666|嗯+|哦+|行|可以|明白[了啦]?|知道了|heartbeat(?:_ok)?)[\s!！。.,，?？~]*$/i;

const DIRECT_ORIGIN_REPLYABLE_CHANNELS: ReadonlySet<AssistantOriginChannel> = new Set([
  "app",
  "wechat",
  "qq",
  "feishu",
  "wecom",
  "dingtalk",
  "tea",
]);

function sha256Short(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, RECEIPT_SEAL_HEX_LEN);
}

function normalizeSummary(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function computeReceiptSeal(payload: Omit<EvidenceReceipt, "sealHash">): string {
  const canonical = JSON.stringify({
    receiptId: payload.receiptId,
    turnId: payload.turnId,
    sources: payload.inspectedSources.map((s) => [
      s.sourceId,
      s.kind,
      s.channel ?? "",
      s.threadId ?? "",
      s.observedAt,
      s.summaryHash,
      s.substantive,
      Boolean(s.ownerAlreadyRepliedAfter),
      s.ownerReadAt ?? null,
      Boolean(s.alreadyHandled),
    ]),
    actions: payload.verifiedActions.map((a) => [a.receiptId, a.toolName, a.kind, a.ok, a.recordedAt, a.targetId ?? ""]),
    observedReadOrReplyAt: payload.observedReadOrReplyAt,
    ownerAlreadyHandled: payload.ownerAlreadyHandled,
    hasSubstantiveSourceRead: payload.hasSubstantiveSourceRead,
    hasDispositionCheck: payload.hasDispositionCheck,
    issuedAt: payload.issuedAt,
  });
  return sha256Short(canonical);
}

/** Verifies that an `EvidenceReceipt` is structurally intact and untampered. */
export function verifyEvidenceReceipt(receipt: EvidenceReceipt | undefined | null): boolean {
  if (!receipt || typeof receipt !== "object") return false;
  if (!receipt.receiptId || !receipt.turnId || !receipt.sealHash) return false;
  if (!Array.isArray(receipt.inspectedSources) || !Array.isArray(receipt.verifiedActions)) return false;
  const { sealHash, ...rest } = receipt;
  return computeReceiptSeal(rest) === sealHash;
}

export interface RecordSourceReadInput {
  sourceId: string;
  kind: EvidenceSourceKind;
  content?: string;
  channel?: AssistantOriginChannel;
  threadId?: string;
  observedAt?: number;
  ownerAlreadyRepliedAfter?: boolean;
  ownerReadAt?: number;
  alreadyHandled?: boolean;
  checkedPriorDisposition?: boolean;
}

export interface RecordVerifiedActionInput {
  toolName: string;
  kind: VerifiedActionKind;
  ok: boolean;
  targetId?: string;
  recordedAt?: number;
}

export interface RecordDispositionCheckInput {
  sourceId: string;
  channel?: AssistantOriginChannel;
  threadId?: string;
  ownerAlreadyRepliedAfter?: boolean;
  ownerReadAt?: number | null;
  alreadyHandled?: boolean;
  checkedAt?: number;
}

/**
 * Per-turn evidence collector enforcing two-phase round commitment so concurrent tool
 * calls inside one model response cannot self-authorize external notifications before
 * the read tool's output has actually been observed.
 */
export class ProactiveEvidenceLedger {
  readonly turnId: string;
  private readonly now: () => number;
  private readonly committedSources: InspectedSourceEntry[] = [];
  private readonly pendingSources: InspectedSourceEntry[] = [];
  private readonly committedActions: VerifiedActionEntry[] = [];
  private readonly pendingActions: VerifiedActionEntry[] = [];

  constructor(turnId: string, opts?: { now?: () => number }) {
    this.turnId = turnId.trim() || `turn_${randomUUID().slice(0, 10)}`;
    this.now = opts?.now ?? Date.now;
  }

  /** Promotes observations gathered in the prior round into committed evidence. */
  commitRound(): void {
    if (this.pendingSources.length > 0) {
      this.committedSources.push(...this.pendingSources.splice(0));
      if (this.committedSources.length > MAX_INSPECTED_SOURCES_PER_TURN) {
        this.committedSources.splice(0, this.committedSources.length - MAX_INSPECTED_SOURCES_PER_TURN);
      }
    }
    if (this.pendingActions.length > 0) {
      this.committedActions.push(...this.pendingActions.splice(0));
      if (this.committedActions.length > MAX_VERIFIED_ACTIONS_PER_TURN) {
        this.committedActions.splice(0, this.committedActions.length - MAX_VERIFIED_ACTIONS_PER_TURN);
      }
    }
  }

  /** Records a source read. Set `immediate: true` only for system pre-fetched evidence before round 0. */
  recordSourceRead(input: RecordSourceReadInput, opts?: { immediate?: boolean }): InspectedSourceEntry {
    const clean = normalizeSummary(input.content ?? "");
    const substantive = clean.length >= MIN_SUBSTANTIVE_SUMMARY_CHARS && !isBoilerplate(clean);
    const observedAt = input.observedAt ?? this.now();
    const entry: InspectedSourceEntry = {
      sourceId: input.sourceId.trim() || `src_${randomUUID().slice(0, 8)}`,
      kind: input.kind,
      ...(input.channel ? { channel: input.channel } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      observedAt,
      summaryHash: sha256Short(`${input.kind}\0${input.sourceId}\0${clean}`),
      substantive,
      ...(input.ownerAlreadyRepliedAfter ? { ownerAlreadyRepliedAfter: true } : {}),
      ...(typeof input.ownerReadAt === "number" && Number.isFinite(input.ownerReadAt)
        ? { ownerReadAt: input.ownerReadAt }
        : {}),
      ...(input.alreadyHandled ? { alreadyHandled: true } : {}),
    };
    const bucket = opts?.immediate ? this.committedSources : this.pendingSources;
    bucket.push(entry);
    if (input.checkedPriorDisposition || input.ownerAlreadyRepliedAfter || input.ownerReadAt !== undefined || input.alreadyHandled) {
      this.recordVerifiedAction(
        {
          toolName: `inspect:${input.kind}`,
          kind: "checked_prior_disposition",
          ok: true,
          targetId: entry.sourceId,
          recordedAt: observedAt,
        },
        opts,
      );
    }
    if (substantive) {
      this.recordVerifiedAction(
        {
          toolName: `read:${input.kind}`,
          kind: "read_source_context",
          ok: true,
          targetId: entry.sourceId,
          recordedAt: observedAt,
        },
        opts,
      );
    }
    return entry;
  }

  /** Records an explicit prior-disposition / owner-read-or-reply verification step. */
  recordPriorDispositionCheck(input: RecordDispositionCheckInput, opts?: { immediate?: boolean }): VerifiedActionEntry {
    const checkedAt = input.checkedAt ?? this.now();
    const srcBucket = opts?.immediate ? this.committedSources : this.pendingSources;
    srcBucket.push({
      sourceId: input.sourceId.trim() || `disp_${randomUUID().slice(0, 8)}`,
      kind: "owner_activity",
      ...(input.channel ? { channel: input.channel } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      observedAt: checkedAt,
      summaryHash: sha256Short(
        `disposition\0${input.sourceId}\0${Boolean(input.ownerAlreadyRepliedAfter)}\0${input.ownerReadAt ?? ""}\0${Boolean(input.alreadyHandled)}`,
      ),
      substantive: false,
      ...(input.ownerAlreadyRepliedAfter ? { ownerAlreadyRepliedAfter: true } : {}),
      ...(typeof input.ownerReadAt === "number" && Number.isFinite(input.ownerReadAt)
        ? { ownerReadAt: input.ownerReadAt }
        : {}),
      ...(input.alreadyHandled ? { alreadyHandled: true } : {}),
    });
    return this.recordVerifiedAction(
      {
        toolName: "check_owner_disposition",
        kind: "checked_owner_read_or_reply",
        ok: true,
        targetId: input.sourceId,
        recordedAt: checkedAt,
      },
      opts,
    );
  }

  /** Records a tool invocation result. Non-evidence tools are ignored for read/disposition satisfaction. */
  recordVerifiedAction(input: RecordVerifiedActionInput, opts?: { immediate?: boolean }): VerifiedActionEntry {
    const recordedAt = input.recordedAt ?? this.now();
    const cleanTool = input.toolName.trim() || "unknown_tool";
    const entry: VerifiedActionEntry = {
      receiptId: `act_${randomUUID().slice(0, 10)}`,
      toolName: cleanTool,
      kind: input.kind,
      ok: Boolean(input.ok) && !NON_EVIDENCE_TOOLS.has(cleanTool),
      recordedAt,
      ...(input.targetId ? { targetId: input.targetId } : {}),
    };
    const bucket = opts?.immediate ? this.committedActions : this.pendingActions;
    bucket.push(entry);
    return entry;
  }

  /** Issues an immutable sealed `EvidenceReceipt` from committed rounds only. */
  issueReceipt(nowMsOverride?: number): EvidenceReceipt {
    const issuedAt = nowMsOverride ?? this.now();
    const sources = this.committedSources.map((s) => ({ ...s }));
    const actions = this.committedActions.map((a) => ({ ...a }));
    let latestReadOrReply: number | null = null;
    let ownerAlreadyHandled = false;
    for (const src of sources) {
      if (src.ownerAlreadyRepliedAfter || src.alreadyHandled) {
        ownerAlreadyHandled = true;
      }
      if (typeof src.ownerReadAt === "number" && Number.isFinite(src.ownerReadAt)) {
        latestReadOrReply = latestReadOrReply === null ? src.ownerReadAt : Math.max(latestReadOrReply, src.ownerReadAt);
      }
    }
    const hasSubstantiveSourceRead = sources.some((s) => s.substantive);
    const hasDispositionCheck = actions.some(
      (a) =>
        a.ok &&
        (a.kind === "checked_prior_disposition" || a.kind === "checked_owner_read_or_reply"),
    );
    const unsigned: Omit<EvidenceReceipt, "sealHash"> = {
      receiptId: `rcpt_${randomUUID().slice(0, 12)}`,
      turnId: this.turnId,
      inspectedSources: sources,
      verifiedActions: actions,
      observedReadOrReplyAt: latestReadOrReply,
      ownerAlreadyHandled,
      hasSubstantiveSourceRead,
      hasDispositionCheck,
      issuedAt,
    };
    return {
      ...unsigned,
      sealHash: computeReceiptSeal(unsigned),
    };
  }
}

export interface ProactiveGateInput {
  /** Candidate event or notification summary to evaluate. */
  text: string;
  /** Optional title or topic line. */
  title?: string;
  /** Originating channel & thread metadata when triggered from a conversation/source. */
  origin?: AssistantOrigin;
  /** Event creation timestamp (ms) for comparing against `observedReadOrReplyAt`. */
  eventAt?: number;
  /** Sealed `EvidenceReceipt` collected by `ProactiveEvidenceLedger`. */
  receipt?: EvidenceReceipt | null;
  /** Whether the message is from the owner, an external speaker, or system monitor. */
  speakerRole?: "owner" | "external" | "system";
  /** Owner display names/aliases for detecting colleague-to-colleague group chatter. */
  ownerNames?: readonly string[];
  /** Whether the assistant already replied in the originating DM/thread. */
  alreadyRepliedInOrigin?: boolean;
  /** Whether an authoritative source confirms this item is already handled/closed. */
  alreadyHandled?: boolean;
  /** Whether the underlying polled state or fingerprint has not changed. */
  isUnchangedState?: boolean;
  /** Whether the originating channel can receive a direct reply in place. */
  originCanDirectReply?: boolean;
  /** True when the owner explicitly asked to interrupt/escalate or a system-verified P0 requires escalation. */
  explicitUrgent?: boolean;
  /** True when the request requires owner approval/decision/offline commitment. */
  requiresOwnerDecision?: boolean;
  /** True when this is a trusted system-verified P0 emergency (bypasses LLM-read gate, still checks disposition). */
  systemVerifiedEmergency?: boolean;
}

function isPeerToPeerGroupChatter(
  text: string,
  origin: AssistantOrigin | undefined,
  ownerNames: readonly string[] | undefined,
  hasUrgentSignals: boolean,
): boolean {
  if (hasUrgentSignals) return false;
  if (PEER_DISCLAIMER_OR_PATCH_RE.test(text)) return true;
  if (origin?.chatType !== "group") return false;
  const m = PEER_TO_PEER_LEADING_AT_RE.exec(text);
  if (!m) return false;
  const target = (m[1] || m[2] || "").trim();
  if (!target || /^(?:all|所有人)$/i.test(target)) return false;
  const normalizedOwners = (ownerNames ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean);
  if (normalizedOwners.some((n) => target.toLowerCase() === n || text.toLowerCase().includes(n))) {
    return false;
  }
  return true;
}

/**
 * Deterministic 3-stage Proactive Gate:
 *   Stage 1: Quiet-by-Default (already handled, owner read/replied, unchanged, peer chatter, self-audit, noise)
 *   Stage 2: Read-Before-Notify Hard Gate (sealed EvidenceReceipt with substantive read + disposition check)
 *   Stage 3: Origin-First Resolution (resolve in origin channel unless owner decision/urgent escalation needed)
 */
export function evaluateProactiveGate(input: ProactiveGateInput): ProactiveDispositionState {
  const cleanText = normalizeSummary(input.text);
  const combined = normalizeSummary([input.title, input.text].filter(Boolean).join(" "));
  const receipt = input.receipt ?? null;
  const validReceipt = verifyEvidenceReceipt(receipt);
  const axes = evaluateOrthogonalTriageAxes(combined);
  const hasUrgentAxesSignal = axes.matchedSignals.length > 0;
  const hasHardSuppressionGuard =
    axes.guards.explicitNonUrgent ||
    axes.guards.drillOrNonProd ||
    axes.guards.recoveredOrResolved ||
    axes.guards.metaDiscussionOrRetrospective ||
    axes.guards.promoOrAd;

  // --- Stage 1: Quiet-by-Default (Invariant #2) ---
  if (input.alreadyHandled || (validReceipt && receipt!.ownerAlreadyHandled)) {
    const replied = Boolean(receipt?.inspectedSources.some((s) => s.ownerAlreadyRepliedAfter));
    return {
      state: "quiet_suppressed",
      reason: replied ? "owner_already_replied" : "already_handled",
      detail: replied ? "主人已在原渠道回复或跟进，静默跳过外发提醒" : "事项已处置或已结案，静默不打扰",
      externalAllowed: false,
    };
  }

  if (
    validReceipt &&
    receipt!.observedReadOrReplyAt !== null &&
    typeof input.eventAt === "number" &&
    receipt!.observedReadOrReplyAt >= input.eventAt
  ) {
    return {
      state: "quiet_suppressed",
      reason: "owner_already_read",
      detail: "主人已在该事件发生后读取或回复，静默不打扰",
      externalAllowed: false,
    };
  }

  if (input.isUnchangedState) {
    return {
      state: "quiet_suppressed",
      reason: "unchanged_state",
      detail: "状态无实质新增变化，保持静默",
      externalAllowed: false,
    };
  }

  if (input.alreadyRepliedInOrigin && input.speakerRole === "owner" && !input.systemVerifiedEmergency) {
    const isSelfAudit = SELF_AUDIT_FOLLOWUP_RE.test(combined);
    return {
      state: "quiet_suppressed",
      reason: isSelfAudit ? "self_audit_followup" : "owner_already_replied",
      detail: isSelfAudit
        ? "已回复的主人私聊禁止二次自我纠错/补道歉追发"
        : "主人私聊已在原端回复，无需二次外发打扰",
      externalAllowed: false,
    };
  }

  if (
    !input.systemVerifiedEmergency &&
    isPeerToPeerGroupChatter(cleanText, input.origin, input.ownerNames, hasUrgentAxesSignal)
  ) {
    return {
      state: "quiet_suppressed",
      reason: "peer_to_peer_chatter",
      detail: "群聊同事间讨论或无效补条/免责声明，静默不打扰主人",
      externalAllowed: false,
    };
  }

  if (!input.systemVerifiedEmergency && (!cleanText || isBoilerplate(cleanText) || CASUAL_NOISE_RE.test(cleanText))) {
    return {
      state: "quiet_suppressed",
      reason: "casual_or_noise",
      detail: "闲聊、客套或无实质内容，默认保持安静",
      externalAllowed: false,
    };
  }

  if (!input.systemVerifiedEmergency && !input.explicitUrgent && hasHardSuppressionGuard) {
    return {
      state: "quiet_suppressed",
      reason: "non_urgent_guard",
      detail: "命中非紧急/演练/已恢复/复盘或推广噪音护栏，静默不打扰",
      externalAllowed: false,
    };
  }

  // --- Stage 2: Read-Before-Notify Hard Gate (Invariant #1) ---
  if (!input.systemVerifiedEmergency) {
    const missingChecks: MissingEvidenceCheck[] = [];
    if (!validReceipt) {
      missingChecks.push("source_context", "prior_disposition", "substantive_content");
    } else {
      if (!receipt!.hasSubstantiveSourceRead) {
        missingChecks.push("source_context", "substantive_content");
      }
      if (!receipt!.hasDispositionCheck) {
        missingChecks.push("prior_disposition");
      }
    }
    if (missingChecks.length > 0) {
      return {
        state: "blocked_missing_evidence",
        reason: "未通过工具读取源上下文并核验已有处置/已读回复证据，硬阻断外发提醒",
        missingChecks: [...new Set(missingChecks)],
        externalAllowed: false,
      };
    }
  }

  // --- Stage 3: Origin-First Resolution (Invariant #3) ---
  const requiresOwnerDecision =
    Boolean(input.requiresOwnerDecision) ||
    OFFLINE_OR_APPROVAL_GATE_RE.test(combined) ||
    axes.axisB.humanGate;
  const isUrgent = Boolean(input.systemVerifiedEmergency || input.explicitUrgent || hasUrgentAxesSignal);
  const originChannel = input.origin?.channel;
  const canReplyInOrigin =
    Boolean(originChannel) &&
    (input.originCanDirectReply ?? DIRECT_ORIGIN_REPLYABLE_CHANNELS.has(originChannel!));

  if (canReplyInOrigin && !isUrgent && !requiresOwnerDecision) {
    const isDirectQuery = ORIGIN_RESOLVABLE_QUERY_RE.test(combined) || input.origin?.chatType === "dm";
    if (isDirectQuery || !input.alreadyRepliedInOrigin) {
      return {
        state: "origin_reply_only",
        originChannel: originChannel!,
        ...(input.origin?.threadId ? { threadId: input.origin.threadId } : {}),
        reason: "问题可在来源渠道内直接答复闭环，禁止跨渠道转头去 QQ/微信/飞书打扰主人",
        externalAllowed: false,
        crossChannelNotifyBlocked: true,
      };
    }
  }

  if (!isUrgent && !requiresOwnerDecision && !canReplyInOrigin) {
    return {
      state: "quiet_suppressed",
      reason: "no_new_owner_decision",
      detail: "无实质需主人拍板或介入的新增事实，保持安静",
      externalAllowed: false,
    };
  }

  // Synthesize system receipt only for explicitly verified P0 system monitors when no turn receipt was supplied.
  const finalReceipt: EvidenceReceipt =
    validReceipt && receipt
      ? receipt
      : (() => {
          const ledger = new ProactiveEvidenceLedger("system_p0_monitor");
          ledger.recordSourceRead(
            {
              sourceId: input.origin?.threadId || "system_p0",
              kind: "system_monitor",
              content: combined,
              channel: originChannel,
              threadId: input.origin?.threadId,
              checkedPriorDisposition: true,
            },
            { immediate: true },
          );
          return ledger.issueReceipt();
        })();

  return {
    state: "escalate_single_channel",
    reason: isUrgent
      ? axes.matchedSignals[0] || "已读证核验的紧急事项，仅选单一最合适通道提醒"
      : "需要主人拍板或审批的事项，已读证核验后单通道提醒",
    urgency: isUrgent ? "urgent" : "normal",
    receipt: finalReceipt,
    externalAllowed: true,
  };
}
