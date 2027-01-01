/**
 * State, strict per-assistant isolation, real account roster derivation, live AI-activity
 * auto-wake state machine, and deterministic layout solver for 「助理的手机」.
 *
 * Strictly isolates external social channel threads from the owner<->assistant timeline unless
 * the owner explicitly confirms "带到主对话".
 */
import type { AssistantConnectorConfig, AssistantConnectorKind, AssistantItem, SocialQrPlatform } from "@herdr-pocket/protocol";
export function threadAccount(thread: AssistantPhoneThread, accounts: readonly AssistantPhoneAccount[]) {
  const matches = accounts.filter(a => a.assistantId === thread.assistantId && a.channel === thread.channel);
  const binding = thread.bindingId?.trim();
  const connector = thread.connectorId?.trim();
  if (!binding && !connector) return matches.length === 1 ? matches[0] : undefined;
  const same = connector ? matches.filter(a => (a.connectorId ?? a.id) === connector) : [];

  // A distinct binding is authoritative. A legacy mirror has only one identifier,
  // carried in both fields; it can still address a bound account by that binding.
  if (binding) {
    const exact = matches.filter(a => a.bindingId === binding);
    if (exact.length) {
      if (exact.length !== 1) return;
      const account = exact[0]!;
      if (!connector || account.connectorId === connector) return account;
      if (same.length) return same.includes(account) ? account : undefined;
      return connector === binding || !account.connectorId ? account : undefined;
    }
  }
  // Never fall through a revoked binding to another bound account on the same connector.
  const legacy = binding ? matches.filter(a => !a.bindingId && (a.id === binding || a.connectorId === binding)) : [];
  if (!connector) return legacy.length === 1 ? legacy[0] : undefined;
  if (same.length !== 1 || (binding && same[0]!.bindingId)) return;
  if (legacy.length && (legacy.length !== 1 || legacy[0] !== same[0])) return;
  return same[0];
}

export type PhoneSyncState = {
  phase: "idle" | "loading" | "ready" | "error";
  reason: string;
};

export type AssistantPhoneChannel = SocialQrPlatform;

export type AssistantPhoneStatus = "unreplied" | "replied" | "pending_approval" | "taken_over";

export type AssistantPhonePresenceMode = "collapsed" | "auto_preview" | "receipt_hold" | "pinned";

export type AssistantPhoneAccountLiveState =
  | "connected"
  | "connecting"
  | "needs_pairing"
  | "error"
  | "paused"
  | "unknown";

export type AssistantPhoneLiveStage =
  | "idle"
  | "reading"
  | "drafting"
  | "awaiting_approval"
  | "sending"
  | "sent"
  | "failed"
  | "unverified";

export interface AssistantPhoneAttachment {
  id: string;
  kind: "image" | "file";
  url?: string;
  dataUrl?: string;
  thumbnailUrl?: string;
  name?: string;
  width?: number;
  height?: number;
  mimeType?: string;
}

export interface AssistantPhoneMessage {
  id: string;
  /** Original source time. A clock label alone has no date and must not be parsed as one. */
  createdAt?: number;
  externalMessageId?: string;
  replyToMessageId?: string;
  senderKind: "external" | "assistant" | "owner_takeover";
  senderName: string;
  senderAvatarUrl?: string;
  text: string;
  timeLabel: string;
  quote?: string;
  statusTag?: string;
  deliveryState?: "sending" | "sent" | "failed" | "unverified";
  attachments?: AssistantPhoneAttachment[];
}

export interface AssistantPhoneApproval {
  approvalId: string;
  version: number;
  expiresAtLabel: string;
  identityLine: string;
  draftText: string;
  reason: string;
  resolved?: "approved" | "edited_and_sent" | "rejected";
}

export interface AssistantPhoneAccount {
  id: string;
  bindingId?: string;
  connectorId?: string;
  assistantId: string;
  channel: AssistantPhoneChannel;
  channelLabel: string;
  displayName: string;
  accountHint?: string;
  avatarUrl?: string;
  liveState: AssistantPhoneAccountLiveState;
  liveError?: string;
  enabled: boolean;
  unreadCount: number;
  pendingCount: number;
}

export interface AssistantPhoneThread {
  id: string;
  isolationKey?: string;
  assistantId: string;
  assistantGeneration?: number | string;
  bindingId?: string;
  bindingVersion?: number;
  connectorId?: string;
  roomId?: string;
  externalThreadId?: string;
  topicReplyToMessageId?: string;
  /** Source time for merging channels. Display labels are not sortable across days. */
  lastMessageAt?: number;
  accountDisplayName?: string;
  accountAvatarUrl?: string;
  groupAvatarUrl?: string;
  channel: AssistantPhoneChannel;
  channelLabel: string;
  title: string;
  chatType: "group" | "dm" | "thread";
  avatarInitial: string;
  timeLabel: string;
  senderSummary: string;
  snippet: string;
  unreadCount: number;
  status: AssistantPhoneStatus;
  takenOver: boolean;
  messages: AssistantPhoneMessage[];
  beforeMessageId?: string;
  pendingApproval?: AssistantPhoneApproval;
}

export interface AssistantPhoneIdentityOption {
  id: string;
  name: string;
  roleLabel: string;
  avatarSrc?: string;
  avatarPlate?: "light" | "night";
  roleColor?: string;
  generation?: number;
  generationUid?: string;
  connectedChannels: AssistantPhoneChannel[];
}

export interface AssistantPhoneLiveActivity {
  opId: string;
  seq: number;
  turnId?: string;
  assistantId: string;
  threadId?: string;
  threadTitle?: string;
  channel?: AssistantPhoneChannel;
  accountLabel?: string;
  stage: AssistantPhoneLiveStage;
  statusText: string;
  updatedAt: number;
  extraActiveCount?: number;
  isReplay?: boolean;
  settled?: boolean;
}

export interface AssistantPhoneWakeGuards {
  bodyWidth: number;
  hasOpenModal: boolean;
  isComposingMain: boolean;
  isComposingPhone?: boolean;
  isImeActive: boolean;
  isOwnerEditingApproval: boolean;
  isOwnerInTakeover: boolean;
  isOwnerViewingOtherThread: boolean;
  isOwnerViewingOtherAssistant: boolean;
  wouldShiftMainComposer: boolean;
  /** When false (production runtime), incoming events update badges/traces without auto-opening a closed phone. */
  allowAutoExpand?: boolean;
}

export interface AssistantPhonePreviewSeed {
  open?: boolean;
  presenceMode?: AssistantPhonePresenceMode;
  activeAssistantId?: string;
  activeChannel?: "all" | AssistantPhoneChannel;
  activeAccountId?: string | null;
  activeThreadId?: string | null;
  assistants?: AssistantPhoneIdentityOption[];
  accounts?: AssistantPhoneAccount[];
  threads?: AssistantPhoneThread[];
  liveActivity?: AssistantPhoneLiveActivity | null;
  onlineChannelCount?: number;
}

export interface AssistantPhoneState {
  open: boolean;
  presenceMode: AssistantPhonePresenceMode;
  activeAssistantId: string;
  activeChannel: "all" | AssistantPhoneChannel;
  activeAccountId: string | null;
  activeThreadId: string | null;
  accountRosterOpen: boolean;
  accountSearchQuery: string;
  threads: AssistantPhoneThread[];
  assistants: AssistantPhoneIdentityOption[];
  accounts: AssistantPhoneAccount[];
  draftsByKey: Record<string, string>;
  scrollByKey: Record<string, number>;
  editingApprovalId: string | null;
  approvalEditText: string;
  promotePreview: { threadId: string; snippet: string } | null;
  lightboxImage: { src: string; alt: string } | null;
  settledApprovalIds: Record<string, "approved" | "edited_and_sent" | "rejected">;
  liveActivity: AssistantPhoneLiveActivity | null;
  seenOpSeqByOpId: Record<string, number>;
  runningOps?: Record<string, AssistantPhoneLiveActivity>;
  /** Per-assistant retained terminal activity traces (sent/failed/unverified/settled), newest first. */
  recentTracesByAssistant?: Record<string, AssistantPhoneLiveActivity[]>;
  dismissedTurnIds: Record<string, true>;
  hoverPaused: boolean;
  lastCloseWasManual: boolean;
  nudgeTick: number;
  serverBacked: boolean;
  previewActive: boolean;
  previewOnlineCount: number | null;
}

export const ASSISTANT_PHONE_CHAT_MIN_WIDTH = 440;
export const ASSISTANT_PHONE_CHAT_MAX_WIDTH = 720;
export const ASSISTANT_PHONE_MODAL_BREAKPOINT = 820;
export const ASSISTANT_PHONE_LEFT_OFFSET = 12;
export const ASSISTANT_PHONE_GAP = 16;
export const ASSISTANT_PHONE_RECEIPT_HOLD_MS = 3_000;
export const ASSISTANT_PHONE_TRACE_LIMIT_PER_ASSISTANT = 12;

export interface AssistantPhoneLayout {
  mode: "closed" | "docked" | "modal";
  phoneWidth: number;
  padLeft: number;
  shouldYieldRightRail: boolean;
}

/**
 * Pure deterministic layout solver for the left-docked Assistant Phone.
 * - Uses existing whitespace on ultrawide screens with 0px shift to the centered chat.
 * - Reserves only the needed left clearance on wide screens while protecting the 440px chat floor.
 * - Switches to a left-anchored PocketModal on medium/narrow viewports (< 820px body width).
 */
export function computeAssistantPhoneLayout(
  bodyWidth: number,
  rightRailWidth: number,
  phoneOpen: boolean,
): AssistantPhoneLayout {
  if (!phoneOpen) {
    return { mode: "closed", phoneWidth: 0, padLeft: 0, shouldYieldRightRail: false };
  }
  const safeBody = Number.isFinite(bodyWidth) && bodyWidth > 0 ? bodyWidth : 1200;
  const safeRight = Number.isFinite(rightRailWidth) && rightRailWidth > 0 ? rightRailWidth : 0;

  if (safeBody < ASSISTANT_PHONE_MODAL_BREAKPOINT) {
    return {
      mode: "modal",
      phoneWidth: Math.min(336, Math.max(268, safeBody - 24)),
      padLeft: 0,
      shouldYieldRightRail: false,
    };
  }

  const phoneWidth = safeBody >= 1340 ? 316 : safeBody >= 1000 ? 296 : 268;
  const reservedLeft = ASSISTANT_PHONE_LEFT_OFFSET + phoneWidth + ASSISTANT_PHONE_GAP;

  const naturalLeftMargin = Math.max(0, (safeBody - safeRight - ASSISTANT_PHONE_CHAT_MAX_WIDTH) / 2);
  if (naturalLeftMargin >= reservedLeft && safeBody - safeRight >= ASSISTANT_PHONE_CHAT_MAX_WIDTH) {
    return { mode: "docked", phoneWidth, padLeft: 0, shouldYieldRightRail: false };
  }

  const remainingWithBoth = safeBody - reservedLeft - safeRight;
  if (remainingWithBoth < ASSISTANT_PHONE_CHAT_MIN_WIDTH && safeRight > 0) {
    return {
      mode: "docked",
      phoneWidth,
      padLeft: reservedLeft,
      shouldYieldRightRail: true,
    };
  }

  return {
    mode: "docked",
    phoneWidth,
    padLeft: reservedLeft,
    shouldYieldRightRail: false,
  };
}

export const SOCIAL_PHONE_CHANNELS: ReadonlyArray<{
  id: AssistantPhoneChannel;
  label: string;
  brand: AssistantConnectorKind;
}> = [
  { id: "feishu", label: "飞书", brand: "feishu" },
  { id: "wechat", label: "微信", brand: "wechat" },
  { id: "qq", label: "QQ", brand: "qq" },
  { id: "dingtalk", label: "钉钉", brand: "dingtalk" },
  { id: "wecom", label: "企微", brand: "wecom" },
];

export function isAssistantPhoneChannel(value: unknown): value is AssistantPhoneChannel {
  return value === "feishu" || value === "wechat" || value === "qq" || value === "dingtalk" || value === "wecom";
}

export function channelLabelOf(channel: AssistantPhoneChannel): string {
  return SOCIAL_PHONE_CHANNELS.find((c) => c.id === channel)?.label ?? "外部渠道";
}

export function statusLabelOf(status: AssistantPhoneStatus): string {
  switch (status) {
    case "pending_approval":
      return "待确认";
    case "taken_over":
      return "已接管";
    case "replied":
      return "已回";
    default:
      return "未回";
  }
}

export function accountLiveStateLabelOf(state: AssistantPhoneAccountLiveState): string {
  switch (state) {
    case "connected":
      return "在线";
    case "connecting":
      return "连接中";
    case "needs_pairing":
      return "待配对";
    case "error":
      return "连接异常";
    case "paused":
      return "已暂停";
    default:
      return "状态未知";
  }
}

export function liveStageStatusText(activity: AssistantPhoneLiveActivity): string {
  if (activity.statusText.trim()) return activity.statusText.trim();
  const target = activity.threadTitle ? ` · ${activity.threadTitle}` : "";
  switch (activity.stage) {
    case "reading":
      return `正在查看${target}`;
    case "drafting":
      return `拟稿中${target}`;
    case "awaiting_approval":
      return `等你确认${target}`;
    case "sending":
      return `发送中${target}`;
    case "sent":
      return `已发出${target}`;
    case "failed":
      return `发送失败${target}`;
    case "unverified":
      return `状态待核实${target}`;
    default:
      return "";
  }
}

/**
 * Strict multi-key isolation identifier so drafts, scroll positions, unread counts, and takeover
 * never leak across workspaces, assistant generations, or channel binding versions.
 */
export function makePhoneIsolationKey(parts: {
  workspaceId?: string;
  assistantId: string;
  assistantGeneration?: number | string;
  bindingId?: string;
  bindingVersion?: number;
  connectorId?: string;
  threadId: string;
}): string {
  // Missing keys serialize as null, not as a valid account id or version.
  return JSON.stringify([
    parts.workspaceId, parts.assistantId, parts.assistantGeneration,
    parts.bindingId, parts.bindingVersion, parts.connectorId, parts.threadId,
  ]);
}

export function extractConnectedSocialChannels(
  connectors: ReadonlyArray<{ kind?: string; enabled?: boolean; liveState?: string }> | undefined,
): AssistantPhoneChannel[] {
  const out = new Set<AssistantPhoneChannel>();
  for (const c of connectors ?? []) {
    if (c.enabled === false) continue;
    if (isAssistantPhoneChannel(c.kind) && c.liveState === "connected") out.add(c.kind);
  }
  return [...out];
}

/**
 * Builds the honest per-account roster from real connector configs.
 * Never conflates `enabled` with `connected` — unverified connectors show `"unknown"`.
 */
export function extractSocialPhoneAccounts(
  connectors: ReadonlyArray<AssistantConnectorConfig> | undefined,
  assistantId: string,
  threads: readonly AssistantPhoneThread[],
): AssistantPhoneAccount[] {
  const accounts: AssistantPhoneAccount[] = [];
  for (const c of connectors ?? []) {
    if (!isAssistantPhoneChannel(c.kind)) continue;
    let liveState: AssistantPhoneAccountLiveState = "unknown";
    if (c.enabled === false || c.liveState === "paused") {
      liveState = "paused";
    } else if (c.liveState === "connected") {
      liveState = "connected";
    } else if (c.liveState === "connecting" || c.liveState === "reconnecting") {
      liveState = "connecting";
    } else if (c.liveState === "needs_pairing" || c.liveState === "needs_credentials") {
      liveState = "needs_pairing";
    } else if (c.liveState === "failed" || c.liveState === "expired" || c.lastTestOk === false) {
      liveState = "error";
    }
    accounts.push({
      id: c.id,
      connectorId: c.id,
      assistantId,
      channel: c.kind,
      channelLabel: channelLabelOf(c.kind),
      displayName: (c.botName || c.label || channelLabelOf(c.kind)).trim(),
      accountHint: c.accountHint || c.endpoint,
      liveState,
      liveError: c.liveError || (c.lastTestOk === false ? c.lastTestMessage : undefined),
      enabled: c.enabled !== false,
      unreadCount: 0,
      pendingCount: 0,
    });
  }
  // Resolve against the complete roster, exactly as the account filter does.
  for (const thread of threads) {
    const account = threadAccount(thread, accounts);
    if (!account) continue;
    account.unreadCount += Math.max(0, thread.unreadCount);
    if (thread.pendingApproval && !thread.pendingApproval.resolved) account.pendingCount++;
  }
  return accounts;
}

export function countOnlinePhoneAccounts(accounts: readonly AssistantPhoneAccount[]): number {
  let n = 0;
  for (const a of accounts) {
    if (a.liveState === "connected") n += 1;
  }
  return n;
}

function extractItemAttachments(item: AssistantItem): AssistantPhoneAttachment[] {
  const raw = (item as { attachments?: ReadonlyArray<Record<string, unknown>> }).attachments;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: AssistantPhoneAttachment[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const a = raw[i];
    if (!a || typeof a !== "object") continue;
    const mime = typeof a.mimeType === "string" ? a.mimeType : typeof a.type === "string" ? a.type : "";
    const url = typeof a.url === "string" ? a.url : undefined;
    const dataUrl = typeof a.dataUrl === "string" ? a.dataUrl : undefined;
    const thumb = typeof a.thumbnailUrl === "string" ? a.thumbnailUrl : undefined;
    const name = typeof a.name === "string" ? a.name : undefined;
    const isImg =
      a.kind === "image" ||
      mime.startsWith("image/") ||
      Boolean(dataUrl?.startsWith("data:image/")) ||
      Boolean(url && /\.(?:png|jpe?g|webp|gif)(?:\?|$)/i.test(url));
    out.push({
      id: typeof a.id === "string" ? a.id : `${item.id}_att_${i}`,
      kind: isImg ? "image" : "file",
      url,
      dataUrl,
      thumbnailUrl: thumb,
      name,
      width: typeof a.width === "number" && a.width > 0 ? a.width : undefined,
      height: typeof a.height === "number" && a.height > 0 ? a.height : undefined,
      mimeType: mime || undefined,
    });
  }
  return out;
}

/**
 * Derives live fallback threads from assistant items when Relay social-phone endpoints are
 * unavailable. Preserves pure-image messages (never drops empty text when attachments exist).
 */
export function deriveLivePhoneThreadsFromItems(
  items: readonly AssistantItem[],
  assistantId: string,
  assistantName: string,
): AssistantPhoneThread[] {
  if (assistantId !== "main") return [];
  const byKey = new Map<string, AssistantPhoneThread>();
  for (const item of items) {
    const origin = item.origin;
    if (!origin || !isAssistantPhoneChannel(origin.channel)) continue;
    const channel = origin.channel;
    const connectorId = origin.connectorId?.trim() || undefined;
    // Legacy mirrors use the connector as their only binding identity. Never invent one.
    const bindingId = connectorId;
    const chatType = origin.chatType === "group" || origin.chatType === "thread" ? origin.chatType : "dm";
    const room = origin.threadId?.trim();
    const peer = origin.chatType === "dm" && origin.senderId?.trim();
    // A sender may post to multiple rooms. Without a room or a direct peer, keep messages separate.
    const target = room ? ["room", room] : peer ? ["peer", peer] : ["item", item.id];
    const threadKey = JSON.stringify([assistantId, channel, connectorId, chatType, ...target]);
    const ts = typeof item.ts === "number" && Number.isFinite(item.ts) ? item.ts : Date.now();
    const d = new Date(ts);
    const timeLabel = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const text = (item.text ?? "").trim();
    const attachments = extractItemAttachments(item);
    if (!text && attachments.length === 0) continue;

    const snippetText =
      text || (attachments.some((a) => a.kind === "image") ? "[图片]" : `[附件] ${attachments[0]?.name || "文件"}`);

    let thread = byKey.get(threadKey);
    if (!thread) {
      const chLabel = origin.channelLabel || channelLabelOf(channel);
      const title =
        origin.sender?.trim() || (chatType === "group" || chatType === "thread" ? `${chLabel}群聊` : `${chLabel}私聊`);
      thread = {
        id: threadKey,
        isolationKey: makePhoneIsolationKey({ assistantId, bindingId, connectorId, threadId: threadKey }),
        assistantId,
        bindingId,
        connectorId,
        channel,
        channelLabel: chLabel,
        title,
        chatType,
        avatarInitial: title.slice(0, 1).toUpperCase(),
        timeLabel,
        senderSummary: origin.sender?.trim() || (item.role === "assistant" ? assistantName : "外部联系人"),
        snippet: snippetText.slice(0, 72),
        unreadCount: 0,
        status: item.role === "assistant" ? "replied" : "unreplied",
        takenOver: false,
        messages: [],
      };
      byKey.set(threadKey, thread);
    }

    const senderKind = item.role === "assistant" ? "assistant" : "external";
    thread.messages.push({
      id: item.id,
      createdAt: item.ts,
      externalMessageId: origin.externalMessageId,
      senderKind,
      senderName: senderKind === "assistant" ? assistantName : origin.sender?.trim() || "联系人",
      text,
      timeLabel,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(senderKind === "assistant" ? { statusTag: `${assistantName}回复` } : {}),
    });
    thread.lastMessageAt = item.ts;
    thread.timeLabel = timeLabel;
    thread.senderSummary = senderKind === "assistant" ? assistantName : origin.sender?.trim() || "联系人";
    thread.snippet = snippetText.slice(0, 72);
    thread.status = senderKind === "assistant" ? "replied" : "unreplied";
  }
  return [...byKey.values()].reverse();
}

/**
 * Pure non-intrusive guardrail predicate for automatic phone preview wake-up.
 * Returns `true` ONLY when auto-opening will never interrupt user typing, IME composition,
 * active modals, narrow stages (< 820px), takeover/approval editing, or another thread/assistant.
 */
export function shouldAutoExpandPhoneForActivity(
  state: Pick<AssistantPhoneState, "presenceMode" | "dismissedTurnIds">,
  event: AssistantPhoneLiveActivity,
  guards: AssistantPhoneWakeGuards,
): boolean {
  if (guards.allowAutoExpand === false) return false;
  if (event.isReplay || event.stage === "idle") return false;
  if (Object.hasOwn(state.dismissedTurnIds, event.turnId ?? event.opId)) return false;
  if (guards.bodyWidth < ASSISTANT_PHONE_MODAL_BREAKPOINT) return false;
  if (
    guards.hasOpenModal ||
    guards.isComposingMain ||
    guards.isComposingPhone ||
    guards.isImeActive ||
    guards.isOwnerEditingApproval ||
    guards.isOwnerInTakeover ||
    guards.isOwnerViewingOtherThread ||
    guards.isOwnerViewingOtherAssistant ||
    guards.wouldShiftMainComposer
  ) {
    return false;
  }
  return (
    state.presenceMode === "collapsed" || state.presenceMode === "auto_preview" || state.presenceMode === "receipt_hold"
  );
}
