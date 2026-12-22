/**
 * First-class origin metadata, autonomous-first 3-tier triage contracts,
 * inline-prose anchor structures, and outbound gateway constants for Herdr Pocket Assistant.
 *
 * Versioning follows v1 additive-only rules: all new fields on `Notice` and `AssistantItem`
 * are optional so older clients ignore them gracefully.
 */

// ---------------------------------------------------------------------------
// Documented Named Protocol & Delivery Constants
// ---------------------------------------------------------------------------

/** Burst coalescing window (ms) merging rapid fragmented messages within one IM conversation. */
export const CHANNEL_COALESCE_WINDOW_MS = 450;

/** Hard upper bound (ms) on sliding burst coalescing so continuous message streams never starve indefinitely. */
export const CHANNEL_COALESCE_MAX_WAIT_MS = 1_800;

/** Maximum fragmented messages merged into one coalesced conversation turn. */
export const CHANNEL_COALESCE_MAX_PARTS = 12;

/** Maximum combined character budget per coalesced inbound channel turn. */
export const CHANNEL_COALESCE_MAX_CHARS = 4_000;

/** Target SLA (ms) from urgent Tier 2 ingress to multi-channel owner reachout dispatch. */
export const URGENT_REACHOUT_SLA_MS = 2_000;

/** Sliding window (ms) for outbound gateway rate limiting. */
export const OUTBOUND_RATE_LIMIT_WINDOW_MS = 60_000;

/** Maximum non-urgent proactive outbound deliveries per sliding window. */
export const OUTBOUND_MAX_PER_WINDOW_NORMAL = 8;

/** Maximum distinct urgent Tier 2 incident deliveries per sliding window (identical dedupKey still suppressed). */
export const OUTBOUND_MAX_PER_WINDOW_URGENT = 24;

/** Default delay (ms) before an unacknowledged urgent incident triggers follow-up escalation when scheduled. */
export const URGENT_ESCALATION_DELAY_MS = 90_000;

/** Delay (ms) before escalating an urgent incident to bound IM when the owner is currently active in Herdr Pocket. */
export const URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS = 90_000;

/** Delay (ms) between staggered backup IM escalation waves when the owner is away from Herdr Pocket. */
export const URGENT_ESCALATION_AWAY_WAVE_DELAY_MS = 60_000;

/** Sliding activity window (ms) during which a recent Herdr Pocket interaction marks the owner active in-app. */
export const OWNER_POCKET_ACTIVE_WINDOW_MS = 120_000;

/** Client-side minimum interval (ms) between throttled `viewer_activity` telemetry frames. */
export const OWNER_ACTIVITY_REPORT_THROTTLE_MS = 5_000;

/** Bounded in-memory ring buffer capacity for live owner activity signals in Relay. */
export const OWNER_ACTIVITY_RING_MAX_ENTRIES = 64;

/** Maximum sanitized label length (chars) on `OwnerActivitySignal` and `ViewerActivityFrame`. */
export const OWNER_ACTIVITY_LABEL_MAX_CHARS = 80;

/** Maximum sanitized agentKey length (chars) on `OwnerActivitySignal` and `ViewerActivityFrame`. */
export const OWNER_ACTIVITY_AGENT_KEY_MAX_CHARS = 128;

/** Bounded fast-judge model timeout (ms) for Layer 1 SideAssistant inbound source evaluation. */
export const SIDE_JUDGE_TIMEOUT_MS = 2_500;

/** Bounded context character budget for Layer 1 SideAssistant inbound source evaluation. */
export const SIDE_JUDGE_MAX_CONTEXT_CHARS = 4_000;

/** Bounded LRU capacity for outbound dedup, Ack-Stop, and external message ID ledgers. */
export const OUTBOUND_LEDGER_MAX_ENTRIES = 1_024;

/** Maximum rows rendered inside a collapsible multi-task detail disclosure. */
export const INLINE_PROSE_DETAIL_MAX_ITEMS = 8;

/** Delay (ms) showing the completed checkmark after social QR provisioning before returning to the parent list. */
export const QR_COMPLETE_AUTO_RETURN_MS = 1_200;

/** Returns true when a social QR provisioning attempt reached its terminal success state. */
export function isSocialProvisionCompleteStatus(status: string | undefined | null): boolean {
  return status === "connected" || status === "completed";
}

/** Maximum sanitized string lengths for origin metadata fields. */
export const ASSISTANT_ORIGIN_LIMITS = {
  maxSenderChars: 80,
  maxSenderIdChars: 128,
  maxSpaceChars: 80,
  maxThreadIdChars: 128,
  maxExternalMessageIdChars: 128,
  maxConnectorIdChars: 96,
  maxChannelLabelChars: 48,
  maxUrgencySignals: 12,
  maxUrgencySignalChars: 40,
} as const;

// ---------------------------------------------------------------------------
// Origin Metadata & Reachout Channel Types
// ---------------------------------------------------------------------------

export const ASSISTANT_ORIGIN_CHANNELS = [
  "app",
  "wechat",
  "feishu",
  "qq",
  "wecom",
  "dingtalk",
  "tea",
  "slack",
  "telegram",
  "terminal",
  "agent",
  "calendar",
  "system",
] as const;

export type AssistantOriginChannel = (typeof ASSISTANT_ORIGIN_CHANNELS)[number];

export const ASSISTANT_ORIGIN_CHAT_TYPES = ["dm", "group", "thread", "system"] as const;
export type AssistantOriginChatType = (typeof ASSISTANT_ORIGIN_CHAT_TYPES)[number];

export const ASSISTANT_REACHOUT_CHANNELS = [
  "phone_push",
  "desktop_notify",
  "wechat",
  "feishu",
  "qq",
  "wecom",
  "dingtalk",
  "agents",
] as const;

export type AssistantReachoutChannel = (typeof ASSISTANT_REACHOUT_CHANNELS)[number];

/**
 * Autonomous-first 3-tier triage classification:
 * - 0: Autonomous closed-loop (routine work, retries, log checks, unchanged polls, unrelated chatter) -> 0 urgent push.
 * - 1: Routine progress (mild inline natural prose update on timeline) -> no multi-channel blast.
 * - 2: Urgent human-needed (on-site store fault, customer/colleague urgent ping, prod 500/crash, 2FA/payment/owner decision)
 *      -> autonomous pre-check + immediate `notify_owner` multi-channel reachout + Ack-Stop.
 */
export type AssistantTriageTier = 0 | 1 | 2;

export type AssistantOriginDirection = "inbound" | "outbound_reply" | "outbound_reachout";

/** First-class origin metadata carried across relay, outbound gateway, desktop, and mobile timelines. */
export interface AssistantOrigin {
  channel: AssistantOriginChannel;
  chatType: AssistantOriginChatType;
  sender?: string;
  senderId?: string;
  space?: string;
  threadId?: string;
  externalMessageId?: string;
  connectorId?: string;
  urgencySignals?: string[];
  channelLabel?: string;
  direction?: AssistantOriginDirection;
  deliveredChannels?: AssistantReachoutChannel[];
}

// ---------------------------------------------------------------------------
// Inline-Prose Anchor, Collapsible Detail & Lightweight Action Contracts
// ---------------------------------------------------------------------------

/**
 * Semantic light status dot for inline natural-prose timeline items:
 * - urgent: red dot (紧急需人工)
 * - waiting: yellow dot (等你确认)
 * - done: green dot (AI 已自行处理 / 已完成)
 * - running: blue dot (进行中)
 * - info: neutral dot (常规同步 / 冷却等待)
 */
export type AssistantAnchorStatus = "urgent" | "waiting" | "done" | "running" | "info";

export type AssistantAnchorTargetKind = "agent" | "task" | "channel_thread" | "session" | "file" | "none";

/** Clickable inline source or task anchor embedded seamlessly in natural prose. */
export interface AssistantInlineAnchor {
  id: string;
  label: string;
  channel?: AssistantOriginChannel;
  status: AssistantAnchorStatus;
  targetKind: AssistantAnchorTargetKind;
  targetId?: string;
  detail?: string;
}

/** Single-line collapsible item for multi-task or diagnostic summaries. */
export interface AssistantCollapsibleDetail {
  id: string;
  label: string;
  status?: AssistantAnchorStatus;
  summary: string;
  targetKind?: AssistantAnchorTargetKind;
  targetId?: string;
}

export type AssistantInlineActionKind = "ack" | "open_agent" | "open_task" | "confirm_action" | "reply_channel";

/** Lightweight human action button attached ONLY when genuine owner action or ack is required. */
export interface AssistantInlineAction {
  id: string;
  label: string;
  kind: AssistantInlineActionKind;
  primary?: boolean;
  targetId?: string;
  channel?: AssistantOriginChannel;
}

export type NoticePresentation = "inline_prose" | "card";

// ---------------------------------------------------------------------------
// Normalization & Formatting Helpers
// ---------------------------------------------------------------------------

const ORIGIN_CHANNEL_SET = new Set<string>(ASSISTANT_ORIGIN_CHANNELS);
const ORIGIN_CHAT_TYPE_SET = new Set<string>(ASSISTANT_ORIGIN_CHAT_TYPES);
const REACHOUT_CHANNEL_SET = new Set<string>(ASSISTANT_REACHOUT_CHANNELS);
const ORIGIN_CONTROL_RE = /[\u0000-\u001f\u007f]+/g;

const OPAQUE_SENDER_PATTERNS: readonly RegExp[] = [
  /@(?:im\.wechat|chatroom|openim)\b/i,
  /(?:^|\.)(?:im\.)?wechat$/i,
  /^[a-z0-9_-]{0,4}\.(?:wechat|weixin|ilink|feishu|lark|wecom|dingtalk|qq)$/i,
  /^\$:LWCP_/i,
  /^(?:wxid_|wx_|ou_|oc_|on_|om_|cli_|ilink_|qq_|wecom_|ding_|dt_|(?:gid|group|room|cid|uid|staff|corp|ext)[_:-]|open_?id[_:-]|user_?id[_:-]|bot_?id[_:-]|union_?id[_:-]|feishu(?:-(?:dm|group))?:|wechat(?:-(?:dm|group))?:|qq(?:-(?:dm|group))?:|wecom(?:-(?:dm|group))?:|dingtalk(?:-(?:dm|group))?:|slack:|telegram:|hc:|agent:|session:|thread:|host:|device:)/i,
  /^(?=.*\d)[0-9a-f]{8,15}$/i,
  /^[0-9a-f]{16,}$/i,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^\d{6,}$/,
  /^[._][a-z0-9._-]{3,}$/i,
  /^(?=.*\d)[A-Za-z0-9_-]{16,}$/,
  /^(?=.*[a-z])(?=.*[A-Z])[A-Za-z0-9_-]{20,}$/,
  /^[A-Z0-9_-]{20,}$/,
  /^(?=(?:.*\d){5,})(?=.*[A-Za-z])[A-Za-z0-9_-]{8,}$/,
  /^(?=(?:.*\d){3,})(?=.*[A-Za-z])(?=.*(?:\d[A-Za-z]|[A-Za-z]\d).*(?:\d[A-Za-z]|[A-Za-z]\d))[A-Za-z0-9_-]{8,}$/,
];

/**
 * Returns true when `sender` is a raw protocol identifier, domain suffix, or opaque ID tail
 * (e.g. `m.wechat`, `@im.wechat`, `wxid_*`, `ou_*`, `oc_*`, 8-char hex slices, numeric IDs)
 * rather than a human display nickname.
 */
export function isOpaqueProtocolSender(sender: string | undefined | null): boolean {
  if (typeof sender !== "string") return false;
  const trimmed = sender.replace(ORIGIN_CONTROL_RE, " ").trim();
  if (!trimmed) return false;
  return OPAQUE_SENDER_PATTERNS.some((re) => re.test(trimmed));
}

const CHANNEL_PREFIX_ALIASES: Readonly<Record<AssistantOriginChannel, readonly string[]>> = {
  app: [],
  wechat: ["微信", "微信私聊", "微信群", "微信群聊", "WeChat", "wechat"],
  feishu: ["飞书", "飞书私聊", "飞书群", "飞书群聊", "Lark", "lark", "Feishu", "feishu"],
  qq: ["QQ", "qq", "QQ私聊", "QQ 私聊", "QQ群", "QQ 群", "QQ群聊", "QQ 群聊"],
  wecom: ["企业微信", "企微", "企业微信私聊", "企业微信群", "企业微信群聊", "WeCom", "wecom"],
  dingtalk: ["钉钉", "钉钉私聊", "钉钉群", "钉钉群聊", "DingTalk", "dingtalk"],
  tea: ["伙伴", "茶话会", "茶会", "Tea", "tea"],
  slack: ["Slack", "slack"],
  telegram: ["Telegram", "telegram", "TG"],
  terminal: ["终端", "terminal"],
  agent: ["Agent", "智能体"],
  calendar: ["日历", "日程", "Calendar", "calendar"],
  system: ["系统"],
};

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips redundant baked channel prefixes such as `[微信] 你好`, `[QQ] ...`, `[飞书] ...`,
 * or `[<channelLabel>] ...` from cross-channel user prose so both historical and new messages
 * display cleanly alongside quiet metadata micro-indicators.
 *
 * Non-channel (`app`) messages and messages containing only a bracket token are preserved verbatim.
 */
export function stripRedundantChannelPrefix(
  text: string,
  origin?: Pick<AssistantOrigin, "channel" | "channelLabel"> | null,
): string {
  if (!text || !origin || origin.channel === "app") return text;
  const candidates = new Set<string>();
  const baseLabel = channelDisplayLabel(origin.channel);
  if (baseLabel) candidates.add(baseLabel);
  for (const alias of CHANNEL_PREFIX_ALIASES[origin.channel] ?? []) {
    if (alias) candidates.add(alias);
  }
  const customLabel = origin.channelLabel?.trim();
  if (customLabel) candidates.add(customLabel);
  if (candidates.size === 0) return text;
  const alternation = [...candidates]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExpLiteral)
    .join("|");
  const prefixRe = new RegExp(`^\\s*(?:\\[(?:${alternation})\\]|【(?:${alternation})】)(?:[\\t ]*\\r?\\n|[\\t ]*)`, "i");
  const match = prefixRe.exec(text);
  if (!match) return text;
  const stripped = text.slice(match[0].length);
  return stripped.trim().length > 0 ? stripped : text;
}

function cleanField(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.replace(ORIGIN_CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxChars);
}

/** Normalizes raw channel aliases (Chinese display names or wire IDs) into a canonical `AssistantOriginChannel`. */
export function normalizeOriginChannel(raw: unknown): AssistantOriginChannel {
  if (typeof raw !== "string") return "app";
  const lower = raw.trim().toLowerCase();
  if (ORIGIN_CHANNEL_SET.has(lower)) return lower as AssistantOriginChannel;
  if (lower.includes("微信") || lower.includes("wechat") || lower.includes("weixin")) return "wechat";
  if (lower.includes("飞书") || lower.includes("feishu") || lower.includes("lark")) return "feishu";
  if (lower === "qq" || lower.includes("qq私聊") || lower.includes("qq群") || lower.includes("tencent")) return "qq";
  if (lower.includes("企微") || lower.includes("企业微信") || lower.includes("wecom") || lower.includes("wxwork")) return "wecom";
  if (lower.includes("钉钉") || lower.includes("dingtalk")) return "dingtalk";
  if (lower === "tea" || lower.includes("伙伴") || lower.includes("茶话会") || lower.includes("茶会") || lower.includes("teahouse") || lower.includes("tea_house")) return "tea";
  if (lower.includes("slack")) return "slack";
  if (lower.includes("telegram") || lower === "tg") return "telegram";
  if (lower.includes("终端") || lower.includes("terminal") || lower.includes("shell") || lower.includes("pty")) return "terminal";
  if (lower.includes("agent") || lower.includes("智能体")) return "agent";
  if (lower.includes("日历") || lower.includes("日程") || lower.includes("calendar")) return "calendar";
  if (lower.includes("system") || lower.includes("系统") || lower.includes("巡检")) return "system";
  return "app";
}

/** Normalizes a raw reachout channel token, returning undefined if unrecognized. */
export function normalizeReachoutChannel(raw: unknown): AssistantReachoutChannel | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (REACHOUT_CHANNEL_SET.has(lower)) return lower as AssistantReachoutChannel;
  if (lower === "push" || lower === "phone" || lower === "mobile" || lower === "mobile_push" || lower.includes("手机")) {
    return "phone_push";
  }
  if (lower === "desktop" || lower === "system_notify" || lower.includes("桌面")) {
    return "desktop_notify";
  }
  if (lower.includes("微信") || lower.includes("wechat") || lower.includes("weixin")) return "wechat";
  if (lower.includes("飞书") || lower.includes("feishu") || lower.includes("lark")) return "feishu";
  if (lower === "qq" || lower.includes("qq")) return "qq";
  if (lower.includes("企微") || lower.includes("wecom")) return "wecom";
  if (lower.includes("钉钉") || lower.includes("dingtalk")) return "dingtalk";
  if (lower === "agent" || lower === "agents" || lower.includes("终端")) return "agents";
  return undefined;
}

/** Sanitizes untrusted or partial origin metadata into a safe, bounded `AssistantOrigin`. */
export function sanitizeAssistantOrigin(raw: unknown): AssistantOrigin | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const channel = normalizeOriginChannel(rec.channel);
  const rawChatType = typeof rec.chatType === "string" ? rec.chatType.trim().toLowerCase() : "";
  const chatType: AssistantOriginChatType = ORIGIN_CHAT_TYPE_SET.has(rawChatType)
    ? (rawChatType as AssistantOriginChatType)
    : channel === "system"
      ? "system"
      : "dm";
  const rawSender = cleanField(rec.sender, ASSISTANT_ORIGIN_LIMITS.maxSenderChars);
  const sender = rawSender && !isOpaqueProtocolSender(rawSender) ? rawSender : undefined;
  const senderId = cleanField(rec.senderId, ASSISTANT_ORIGIN_LIMITS.maxSenderIdChars);
  const space = cleanField(rec.space, ASSISTANT_ORIGIN_LIMITS.maxSpaceChars);
  const threadId = cleanField(rec.threadId, ASSISTANT_ORIGIN_LIMITS.maxThreadIdChars);
  const externalMessageId = cleanField(rec.externalMessageId, ASSISTANT_ORIGIN_LIMITS.maxExternalMessageIdChars);
  const connectorId = cleanField(rec.connectorId, ASSISTANT_ORIGIN_LIMITS.maxConnectorIdChars);
  const channelLabel = cleanField(rec.channelLabel, ASSISTANT_ORIGIN_LIMITS.maxChannelLabelChars);
  const direction =
    rec.direction === "inbound" || rec.direction === "outbound_reply" || rec.direction === "outbound_reachout"
      ? rec.direction
      : undefined;
  const urgencySignals = Array.isArray(rec.urgencySignals)
    ? rec.urgencySignals
        .map((s) => cleanField(s, ASSISTANT_ORIGIN_LIMITS.maxUrgencySignalChars))
        .filter((s): s is string => Boolean(s))
        .slice(0, ASSISTANT_ORIGIN_LIMITS.maxUrgencySignals)
    : undefined;
  const deliveredChannels = Array.isArray(rec.deliveredChannels)
    ? [...new Set(rec.deliveredChannels.map((c) => normalizeReachoutChannel(c)).filter((c): c is AssistantReachoutChannel => Boolean(c)))]
    : undefined;
  return {
    channel,
    chatType,
    ...(sender ? { sender } : {}),
    ...(senderId ? { senderId } : {}),
    ...(space ? { space } : {}),
    ...(threadId ? { threadId } : {}),
    ...(externalMessageId ? { externalMessageId } : {}),
    ...(connectorId ? { connectorId } : {}),
    ...(urgencySignals && urgencySignals.length > 0 ? { urgencySignals } : {}),
    ...(channelLabel ? { channelLabel } : {}),
    ...(direction ? { direction } : {}),
    ...(deliveredChannels && deliveredChannels.length > 0 ? { deliveredChannels } : {}),
  };
}

const CHANNEL_LABELS_ZH: Record<AssistantOriginChannel | AssistantReachoutChannel, string> = {
  app: "Herdr Pocket",
  wechat: "微信",
  feishu: "飞书",
  qq: "QQ",
  wecom: "企业微信",
  dingtalk: "钉钉",
  tea: "伙伴",
  slack: "Slack",
  telegram: "Telegram",
  terminal: "终端",
  agent: "Agent",
  agents: "Agent",
  calendar: "日历",
  system: "系统",
  phone_push: "手机推送",
  desktop_notify: "桌面通知",
};

/** Clean, emoji-free Chinese display label for any origin or reachout channel. */
export function channelDisplayLabel(channel: AssistantOriginChannel | AssistantReachoutChannel): string {
  return CHANNEL_LABELS_ZH[channel] ?? String(channel);
}

/** Maps a notice verdict + urgency + triage tier to the semantic 3-dot status model (red / yellow / green + running / info). */
export function verdictToAnchorStatus(
  verdict: string | undefined,
  opts?: { urgent?: boolean; triageTier?: AssistantTriageTier; kind?: string },
): AssistantAnchorStatus {
  if (opts?.urgent || opts?.triageTier === 2) return "urgent";
  switch (verdict) {
    case "failed":
      return "urgent";
    case "decide":
      return "waiting";
    case "ok":
    case "progress":
      return "done";
    case "running":
      return "running";
    case "paused":
    case "stopped":
      return "info";
    default:
      if (opts?.kind === "blocked") return "waiting";
      if (opts?.kind === "done") return "done";
      return "info";
  }
}

/** Formats concise prompt context describing the verified inbound origin metadata. */
export function formatOriginContextLine(origin: AssistantOrigin | undefined | null): string {
  if (!origin) return "";
  const chLabel = origin.channelLabel || channelDisplayLabel(origin.channel);
  const chatDesc =
    origin.chatType === "group"
      ? "群聊"
      : origin.chatType === "thread"
        ? "话题"
        : origin.chatType === "system"
          ? "系统事件"
          : "私聊";
  const parts = [`渠道=${chLabel}(${origin.channel})`, `场景=${chatDesc}`];
  if (origin.sender) parts.push(`发件人=${origin.sender}`);
  if (origin.space) parts.push(`空间=${origin.space}`);
  if (origin.threadId) parts.push(`会话=${origin.threadId}`);
  if (origin.urgencySignals?.length) {
    parts.push(`紧急信号=${origin.urgencySignals.join("、")}`);
  }
  return `[消息来源元数据：${parts.join(" | ")}]`;
}

/**
 * Formats natural prose + inline anchors into clean plain text suitable for external IM channels
 * (WeChat / Feishu / QQ) that cannot render native clickable capsules.
 */
export function formatExternalImSummary(
  prose: string,
  anchors?: readonly AssistantInlineAnchor[],
): string {
  let out = prose.trim();
  if (anchors?.length) {
    for (const anchor of anchors) {
      const chLabel = anchor.channel ? channelDisplayLabel(anchor.channel) : "";
      const ch = chLabel && !anchor.label.includes(chLabel) ? `${chLabel} · ` : "";
      const replacement = `「${ch}${anchor.label}」`;
      out = out.split(`[[anchor:${anchor.id}]]`).join(replacement);
    }
  }
  return out.replace(/\[\[anchor:[^\]]+\]\]/g, "").replace(/[ \t]{2,}/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Live Owner Activity & Unified Information Source Atlas Contracts
// ---------------------------------------------------------------------------

export const OWNER_POCKET_SURFACES = ["desktop", "mobile", "harmony", "web"] as const;
export type OwnerPocketSurface = (typeof OWNER_POCKET_SURFACES)[number];

export const OWNER_ACTIVITY_SURFACES = [
  ...OWNER_POCKET_SURFACES,
  "wechat",
  "qq",
  "feishu",
  "wecom",
  "dingtalk",
  "tea",
] as const;
export type OwnerActivitySurface = (typeof OWNER_ACTIVITY_SURFACES)[number];

export const OWNER_ACTIVITY_KINDS = [
  "app_focus",
  "view_switch",
  "typing",
  "chat_send",
  "terminal_input",
  "task_action",
  "im_message",
] as const;
export type OwnerActivityKind = (typeof OWNER_ACTIVITY_KINDS)[number];

export type ViewerActivityKind = Exclude<OwnerActivityKind, "im_message">;

/** Privacy-safe owner activity record tracked in Relay's bounded activity ring buffer. */
export interface OwnerActivitySignal {
  surface: OwnerActivitySurface;
  kind: OwnerActivityKind;
  label?: string;
  agentKey?: string;
  deviceId?: string;
  deviceName?: string;
  ts: number;
}

/** Lightweight viewer -> relay WebSocket/HTTP presence frame (strictly metadata-only, zero plaintext secrets). */
export interface ViewerActivityFrame {
  type: "viewer_activity";
  surface: OwnerPocketSurface;
  kind: ViewerActivityKind;
  label?: string;
  agentKey?: string;
  ts?: number;
}

/** Aggregated point-in-time snapshot of where the owner is currently active. */
export interface OwnerActivitySnapshot {
  nowMs: number;
  isActiveInPocket: boolean;
  onlineViewerCount: number;
  mostRecentSurface: OwnerActivitySurface | null;
  lastPocketActivityAt: number | null;
  lastPocketSurface: OwnerPocketSurface | null;
  lastActivityAt: number | null;
  lastActivitySummary: string;
  recentImChannelsByRecency: AssistantReachoutChannel[];
  recentSignals: OwnerActivitySignal[];
}

export type AssistantAtlasSourceKind =
  | "pocket"
  | "social_im"
  | "tea_house"
  | "device_agent"
  | "workspace"
  | "subscription";

export type AssistantSourceLiveState =
  | "online"
  | "connected"
  | "connecting"
  | "needs_pairing"
  | "needs_credentials"
  | "expired"
  | "failed"
  | "paused"
  | "offline"
  | "unconfigured";

/** Normalized descriptor for one entry in the Unified Information Source Atlas. */
export interface AssistantSourceDescriptor {
  id: string;
  kind: AssistantAtlasSourceKind;
  channel?: AssistantOriginChannel;
  label: string;
  liveState: AssistantSourceLiveState;
  ownerPaired?: boolean;
  description: string;
  replyPolicy: string;
  toolName?: string;
  recentActivitySummary?: string;
}

const OWNER_POCKET_SURFACE_SET = new Set<string>(OWNER_POCKET_SURFACES);
const OWNER_ACTIVITY_SURFACE_SET = new Set<string>(OWNER_ACTIVITY_SURFACES);
const VIEWER_ACTIVITY_KIND_SET = new Set<string>([
  "app_focus",
  "view_switch",
  "typing",
  "chat_send",
  "terminal_input",
  "task_action",
]);
const ACTIVITY_SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, replacement: "[REDACTED_PRIVATE_KEY]" },
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, replacement: "$1 ***" },
  { pattern: /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, replacement: "***" },
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: "jwt***" },
  {
    pattern: /(?<![A-Za-z0-9])([A-Za-z0-9_-]*(?:password|passwd|pwd|token|secret|api[_-]?key|private[_-]?key|cookie))\b["']?\s*[:=]\s*["']?[^\s"',;}{]{3,}["']?/gi,
    replacement: "$1=***",
  },
  { pattern: /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, replacement: "$1***@" },
  { pattern: /\/(?:Users|home)\/[A-Za-z0-9._-]+\/[^\s"'`<>|]+/g, replacement: "~/***" },
  { pattern: /[A-Za-z]:\\Users\\[^\\\s"'`<>|]+\\[^\s"'`<>|]+/g, replacement: "~\\***" },
];

function redactActivityField(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  let clean = raw.replace(ORIGIN_CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  for (const { pattern, replacement } of ACTIVITY_SECRET_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  clean = clean.trim().slice(0, maxChars).trim();
  return clean || undefined;
}

/** Redacts secrets, credentials, compound underscore tokens, PEM blocks, and local paths from an owner activity label. */
export function sanitizeOwnerActivityLabel(raw: unknown): string | undefined {
  return redactActivityField(raw, OWNER_ACTIVITY_LABEL_MAX_CHARS);
}

/** Redacts secrets, tokens, PEM blocks, and local paths from an owner activity `agentKey`. */
export function sanitizeOwnerActivityAgentKey(raw: unknown): string | undefined {
  return redactActivityField(raw, OWNER_ACTIVITY_AGENT_KEY_MAX_CHARS);
}

/** Validates and sanitizes an incoming viewer activity frame (WS or HTTP POST `/v1/assistant/activity`). */
export function sanitizeViewerActivityFrame(raw: unknown): ViewerActivityFrame | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const surfaceRaw = typeof rec.surface === "string" ? rec.surface.trim().toLowerCase() : "";
  const kindRaw = typeof rec.kind === "string" ? rec.kind.trim().toLowerCase() : "";
  if (!OWNER_POCKET_SURFACE_SET.has(surfaceRaw) || !VIEWER_ACTIVITY_KIND_SET.has(kindRaw)) {
    return null;
  }
  const label = sanitizeOwnerActivityLabel(rec.label);
  const agentKey = sanitizeOwnerActivityAgentKey(rec.agentKey);
  const ts =
    typeof rec.ts === "number" && Number.isFinite(rec.ts) && rec.ts > 0
      ? Math.round(rec.ts)
      : undefined;
  return {
    type: "viewer_activity",
    surface: surfaceRaw as OwnerPocketSurface,
    kind: kindRaw as ViewerActivityKind,
    ...(label ? { label } : {}),
    ...(agentKey ? { agentKey } : {}),
    ...(ts !== undefined ? { ts } : {}),
  };
}

/** Normalizes any string surface token into a valid `OwnerActivitySurface`, or returns undefined. */
export function normalizeOwnerActivitySurface(raw: unknown): OwnerActivitySurface | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (OWNER_ACTIVITY_SURFACE_SET.has(lower)) return lower as OwnerActivitySurface;
  if (lower === "app" || lower.includes("darwin") || lower.includes("mac") || lower.includes("win") || lower.includes("linux")) {
    return "desktop";
  }
  if (lower.includes("harmony") || lower.includes("ohos")) return "harmony";
  if (lower.includes("h5") || lower.includes("browser")) return "web";
  if (lower.includes("ios") || lower.includes("android") || lower.includes("phone")) return "mobile";
  const originCh = normalizeOriginChannel(lower);
  if (OWNER_ACTIVITY_SURFACE_SET.has(originCh)) return originCh as OwnerActivitySurface;
  return undefined;
}

const OWNER_SURFACE_LABELS_ZH: Record<OwnerActivitySurface, string> = {
  desktop: "桌面端",
  mobile: "手机端",
  harmony: "鸿蒙端",
  web: "网页端",
  wechat: "微信",
  qq: "QQ",
  feishu: "飞书",
  wecom: "企业微信",
  dingtalk: "钉钉",
  tea: "伙伴",
};

/** Clean Chinese display label for an owner activity surface. */
export function ownerActivitySurfaceLabel(surface: OwnerActivitySurface): string {
  return OWNER_SURFACE_LABELS_ZH[surface] ?? surface;
}

function sourceStateLabelZh(src: AssistantSourceDescriptor): string {
  switch (src.liveState) {
    case "online":
      return "在线";
    case "connected":
      return src.kind === "social_im"
        ? src.ownerPaired === false
          ? "待认主"
          : "已连接·已认主"
        : "已连接";
    case "connecting":
      return src.ownerPaired ? "连接中·已认主" : "连接中";
    case "needs_pairing":
      return "待认主";
    case "needs_credentials":
      return "缺少凭证";
    case "expired":
      return "登录已过期";
    case "failed":
      return "连接异常";
    case "paused":
      return "已暂停";
    case "offline":
      return "离线";
    case "unconfigured":
    default:
      return "未接入";
  }
}

/**
 * Pure SSOT formatter rendering the Unified Information Source Atlas + Live Owner Activity
 * into compact plain-bullet lines (ZERO markdown `#` headings so callers can embed it safely
 * inside `# 现况（HH:MM 的快照）` without breaking wire KV-cache prefix stripping).
 */
export function formatUnifiedSourceAtlasPrompt(input: {
  sources: readonly AssistantSourceDescriptor[];
  ownerActivity?: OwnerActivitySnapshot | null;
}): string {
  const lines: string[] = [];
  if (input.ownerActivity) {
    const act = input.ownerActivity;
    const pocketState = act.isActiveInPocket
      ? `活跃于 Herdr Pocket${act.lastPocketSurface ? `（${ownerActivitySurfaceLabel(act.lastPocketSurface)}）` : ""}`
      : "当前未在 Herdr Pocket 活跃";
    lines.push(`主人实时活动：${pocketState}｜${act.lastActivitySummary}`);
  }
  if (input.sources.length > 0) {
    lines.push("统一信息来源图谱（实时状态与可用工具）：");
    for (const src of input.sources) {
      const stateText = sourceStateLabelZh(src);
      const toolPart = src.toolName ? `｜工具=${src.toolName}` : "";
      const recentPart = src.recentActivitySummary ? `｜${src.recentActivitySummary}` : "";
      lines.push(
        `- ${src.label}（${stateText}）：${src.description}；${src.replyPolicy}${toolPart}${recentPart}`,
      );
    }
  }
  return lines.join("\n");
}

export interface ViewerActivityThrottlerOptions {
  surface: OwnerPocketSurface | (() => OwnerPocketSurface);
  throttleMs?: number;
  now?: () => number;
  send: (frame: Omit<ViewerActivityFrame, "type">) => boolean;
}

export interface ViewerActivityThrottler {
  report(kind: ViewerActivityKind, label?: string, agentKey?: string): boolean;
  reset(): void;
}

/**
 * Pure SSOT client-side throttler for `viewer_activity` frames shared by Desktop, HarmonyOS, Web, and Mobile.
 * Enforces `OWNER_ACTIVITY_REPORT_THROTTLE_MS` (5s) and strictly sanitizes labels before emission.
 */
export function createViewerActivityThrottler(
  opts: ViewerActivityThrottlerOptions,
): ViewerActivityThrottler {
  const throttleMs = Math.max(0, Math.round(opts.throttleMs ?? OWNER_ACTIVITY_REPORT_THROTTLE_MS));
  const now = opts.now ?? Date.now;
  const resolveSurface = typeof opts.surface === "function" ? opts.surface : () => opts.surface as OwnerPocketSurface;
  let lastSentAt = 0;
  let lastKey = "";

  return {
    report(kind: ViewerActivityKind, label?: string, agentKey?: string): boolean {
      const ts = now();
      const safeLabel = sanitizeOwnerActivityLabel(label);
      const safeAgentKey = sanitizeOwnerActivityAgentKey(agentKey);
      const key = `${kind}:${safeLabel ?? ""}:${safeAgentKey ?? ""}`;
      if (lastSentAt > 0 && ts - lastSentAt < throttleMs) {
        if (key === lastKey || kind === "typing") return false;
        if (kind !== "chat_send" && kind !== "task_action") return false;
      }
      const sent = opts.send({
        surface: resolveSurface(),
        kind,
        ...(safeLabel ? { label: safeLabel } : {}),
        ...(safeAgentKey ? { agentKey: safeAgentKey } : {}),
        ts,
      });
      if (sent) {
        lastSentAt = ts;
        lastKey = key;
      }
      return sent;
    },
    reset(): void {
      lastSentAt = 0;
      lastKey = "";
    },
  };
}
