/** Pure source, account, navigation and unified inbox helpers. No React Native runtime imports. */
import { collectSocialPhonePages } from "../../../../packages/protocol/src/public/phone-activity.ts";
import { resolveMobileSocialAvatarUrl } from "./mobilePhoneAvatars.ts";
import type {
  AssistantConnectorConfig,
  AssistantItem,
  AssistantMemoryNode,
  Reminder,
  SocialPhoneAccount,
  SocialPhoneStateResponse,
  SocialPhoneThread,
} from "@herdr-pocket/protocol";
import {
  MOBILE_PHONE_CHANNELS,
  deriveMobileJournalEntries,
  formatJournalDateSpine,
  type MobilePhoneExternalThread,
  type MobilePhoneMessage,
  type MobilePhonePartnerThread,
  type MobilePhoneTabId,
  type MobilePhoneThread,
} from "./mobilePhoneSkins.ts";

export type MobilePhoneCanonicalTab = "messages" | "partners" | "activity" | "sources" | "dressup";
export type MobilePhoneBottomTabId = "messages" | "partners" | "activity" | "sources";
export type MobilePhoneInboxFilter = "all" | "partner" | "social" | "updates";
export type MobilePhoneSocialChannel = "feishu" | "wechat" | "qq" | "dingtalk" | "wecom";
export type MobilePhoneSocialAccountFilter = `${MobilePhoneSocialChannel}:${string}`;
export type MobilePhoneSocialFilter = MobilePhoneSocialChannel | MobilePhoneSocialAccountFilter;

export type MobilePhoneAccountLiveState =
  | "connected"
  | "connecting"
  | "needs_pairing"
  | "error"
  | "paused"
  | "unknown";

export interface MobilePhoneSocialAccount {
  id: string;
  channel: MobilePhoneSocialChannel;
  /** Account-scoped inbox filter token (`${channel}:${connectorId}`) for strict per-account isolation. */
  filterKey: MobilePhoneSocialAccountFilter;
  channelLabel: string;
  icon: "send-circle-outline" | "wechat" | "qqchat" | "flash" | "office-building-outline";
  badgeColor: string;
  displayName: string;
  accountHint?: string;
  liveState: MobilePhoneAccountLiveState;
  liveLabel: string;
  liveTone: "online" | "pending" | "error" | "paused";
  enabled: boolean;
  unreadCount: number;
  liveError?: string;
  lastInboundAt?: number;
}

export interface MobilePhoneSubscriptionSource {
  id: string;
  kind: string;
  kindLabel: string;
  title: string;
  endpoint?: string;
  note?: string;
  enabled: boolean;
  liveLabel: string;
  liveTone: "online" | "error" | "paused";
  pollIntervalMin?: number;
  lastTestedAt?: number;
}

export interface MobilePhoneDynamicUpdate {
  id: string;
  sourceKind: "briefing" | "reminder" | "memory" | "summary";
  sourceLabel: string;
  title: string;
  snippet: string;
  body: string;
  why?: string;
  sourceQuote?: string;
  tags: readonly string[];
  pinned: boolean;
  ts: number;
  dateLabel: string;
  timeLabel: string;
}

export type MobilePhoneInboxEntry =
  | { kind: "thread"; id: string; thread: MobilePhoneThread; updatedAt: number }
  | { kind: "update"; id: string; update: MobilePhoneDynamicUpdate; updatedAt: number };

const SOCIAL_CHANNEL_META: Readonly<Record<MobilePhoneSocialChannel,
  { label: string; icon: MobilePhoneSocialAccount["icon"]; badgeColor: string }>> = {
  feishu: { label: "飞书", icon: "send-circle-outline", badgeColor: "#1677ff" },
  wechat: { label: "微信", icon: "wechat", badgeColor: "#07c160" },
  qq: { label: "QQ", icon: "qqchat", badgeColor: "#0284c7" },
  dingtalk: { label: "钉钉", icon: "flash", badgeColor: "#2563eb" },
  wecom: { label: "企微", icon: "office-building-outline", badgeColor: "#0e83cd" },
};

const SUBSCRIPTION_KIND_LABELS: Readonly<Record<string, string>> = {
  rss: "RSS 订阅",
  email: "邮件订阅",
  webhook: "Webhook 动态",
  github: "GitHub 动态",
  calendar: "日程源",
  custom_api: "自定义接口",
  telegram: "Telegram 通知",
  slack: "Slack 通知",
  discord: "Discord 通知",
  feishu: "飞书订阅", wechat: "微信订阅", qq: "QQ 订阅", wecom: "企业微信订阅", dingtalk: "钉钉订阅",
};

/** Normalizes legacy/alias tab names (`journal` -> `sources`, `dress` -> `dressup`). */
export function normalizeMobilePhoneTab(tab?: MobilePhoneTabId | null): MobilePhoneCanonicalTab {
  if (tab === "journal" || tab === "sources") return "sources";
  if (tab === "dress" || tab === "dressup") return "dressup";
  if (tab === "partners" || tab === "activity") return tab;
  return "messages";
}

export type MobilePhoneUnifiedBottomTabId = "messages" | "partners" | "contacts" | "sources";
export function resolveMobilePhoneVisibleBottomTabs(partnersEnabled: boolean, activity = false): readonly MobilePhoneBottomTabId[] {
  if (activity) return partnersEnabled ? ["messages", "partners", "activity", "sources"] : ["messages", "activity", "sources"];
  return partnersEnabled ? ["messages", "partners", "sources"] : ["messages", "sources"];
}
export function resolveMobilePhoneUnifiedBottomTabs(teaEnabled: boolean): readonly MobilePhoneUnifiedBottomTabId[] {
  return teaEnabled ? ["messages", "partners", "sources"] : ["messages", "contacts", "sources"];
}

export function isMobilePhoneSocialChannel(value: unknown): value is MobilePhoneSocialChannel {
  return value === "feishu" || value === "wechat" || value === "qq" || value === "dingtalk" || value === "wecom";
}

/** Parses a channel-level (`"feishu"`) or account-scoped (`"feishu:A"`) social inbox filter token. */
export function parseMobileSocialFilter(
  raw: MobilePhoneSocialFilter | string | null | undefined,
): { channel: MobilePhoneSocialChannel | null; connectorId: string | null } {
  if (typeof raw !== "string" || !raw.trim()) return { channel: null, connectorId: null };
  const trimmed = raw.trim();
  if (isMobilePhoneSocialChannel(trimmed)) return { channel: trimmed, connectorId: null };
  const sep = trimmed.indexOf(":");
  if (sep > 0) {
    const ch = trimmed.slice(0, sep);
    const conn = trimmed.slice(sep + 1).trim();
    if (isMobilePhoneSocialChannel(ch) && conn) return { channel: ch, connectorId: conn };
  }
  return { channel: null, connectorId: null };
}

/** Canonical 4-tuple identity key (`assistantId + bindingId + channel + threadId`) for strict target isolation. */
export function buildSocialPhoneIdentityQuadKey(parts: {
  assistantId?: string | null;
  bindingId?: string | null;
  channel?: string | null;
  threadId?: string | null;
}): string | null {
  const a = typeof parts.assistantId === "string" ? parts.assistantId.trim() : "";
  const b = typeof parts.bindingId === "string" ? parts.bindingId.trim() : "";
  const c = typeof parts.channel === "string" ? parts.channel.trim() : "";
  const t = typeof parts.threadId === "string" ? parts.threadId.trim() : "";
  if (!a || !b || !c || !t) return null;
  return `${a}\u0000${b}\u0000${c}\u0000${t}`;
}

function resolveSocialChannelFromConnector(c: AssistantConnectorConfig): MobilePhoneSocialChannel | null {
  if (c.role === "subscription") return null;
  const ep = (c.endpoint ?? "").toLowerCase();
  const lbl = (c.label ?? "").toLowerCase();
  if (c.kind === "wecom" || (c.kind === "webhook" && (ep.startsWith("wecom://") || ep.includes("qyapi.weixin.qq.com") || lbl.includes("企业微信")))) return "wecom";
  if (c.kind === "dingtalk" || (c.kind === "webhook" && (ep.startsWith("dingtalk://") || ep.includes("dingtalk.com") || lbl.includes("钉钉")))) return "dingtalk";
  if (c.kind === "wechat") return "wechat";
  if (c.kind === "feishu") return "feishu";
  if (c.kind === "qq") return "qq";
  return null;
}

const LIVE_STATE_PRIORITY: Record<MobilePhoneAccountLiveState, number> = {
  connected: 0,
  connecting: 1,
  needs_pairing: 2,
  error: 3,
  unknown: 4,
  paused: 5,
};

/**
 * Derives honest Social IM Account cards from real `AssistantConnectorConfig` rows.
 * Never conflates `enabled: true` with `"connected"` when `liveState` is absent or failed.
 */
export function deriveMobilePhoneSocialAccounts(
  connectors: readonly AssistantConnectorConfig[] | undefined,
  externalThreads: readonly MobilePhoneExternalThread[],
): MobilePhoneSocialAccount[] {
  const out: MobilePhoneSocialAccount[] = [];
  for (const c of connectors ?? []) {
    const channel = resolveSocialChannelFromConnector(c);
    if (!channel) continue;
    const meta = SOCIAL_CHANNEL_META[channel];
    let liveState: MobilePhoneAccountLiveState = "unknown";
    let liveLabel = "待连接";
    let liveTone: MobilePhoneSocialAccount["liveTone"] = "paused";

    if (!c.enabled || c.liveState === "paused") {
      liveState = "paused";
      liveLabel = "已暂停";
      liveTone = "paused";
    } else if (c.liveState === "connected") {
      if (c.ownerPaired === false) {
        liveState = "needs_pairing";
        liveLabel = "待认主";
        liveTone = "pending";
      } else {
        liveState = "connected";
        liveLabel = channel === "wechat" ? "长轮询在线" : "在线";
        liveTone = "online";
      }
    } else if (c.liveState === "connecting" || c.liveState === "reconnecting") {
      liveState = "connecting";
      liveLabel = "连接中";
      liveTone = "pending";
    } else if (c.liveState === "needs_pairing" || c.liveState === "needs_credentials") {
      liveState = "needs_pairing";
      liveLabel = c.liveState === "needs_credentials" ? "需补全密钥" : "待认主";
      liveTone = "pending";
    } else if (c.liveState === "failed" || c.liveState === "expired" || c.lastTestOk === false) {
      liveState = "error";
      liveLabel = c.liveState === "expired" ? "已过期" : "连接异常";
      liveTone = "error";
    }

    let unreadCount = 0;
    for (const th of externalThreads) {
      // Legacy unscoped unread stays at channel level, never on every account.
      if (th.channel === channel && th.connectorId === c.id) {
        unreadCount += Math.max(0, th.unreadCount);
      }
    }

    out.push({
      id: c.id,
      channel,
      filterKey: `${channel}:${c.id}`,
      channelLabel: meta.label,
      icon: meta.icon,
      badgeColor: meta.badgeColor,
      displayName: c.botName?.trim() || c.label?.trim() || `${meta.label}账号`,
      ...(c.accountHint?.trim() && !c.accountHint.includes("://") ? { accountHint: c.accountHint.trim() } : {}),
      liveState,
      liveLabel,
      liveTone,
      enabled: Boolean(c.enabled),
      unreadCount,
      ...(c.liveError?.trim() ? { liveError: c.liveError.trim() } : {}),
      ...(typeof c.lastInboundAt === "number" ? { lastInboundAt: c.lastInboundAt } : {}),
    });
  }
  return out.sort(
    (a, b) =>
      LIVE_STATE_PRIORITY[a.liveState] - LIVE_STATE_PRIORITY[b.liveState] ||
      b.unreadCount - a.unreadCount ||
      a.displayName.localeCompare(b.displayName),
  );
}

/** Derives non-IM message subscription & feed sources (RSS / Webhook / GitHub / Email / Calendar / Custom). */
export function deriveMobilePhoneSubscriptionSources(
  connectors: readonly AssistantConnectorConfig[] | undefined,
): MobilePhoneSubscriptionSource[] {
  const out: MobilePhoneSubscriptionSource[] = [];
  for (const c of connectors ?? []) {
    if (resolveSocialChannelFromConnector(c)) continue;
    // Slack/Discord/Telegram notification connectors can carry the legacy
    // "im" role but have no two-way phone bridge.
    const paused = !c.enabled || c.liveState === "paused";
    const missing = c.liveState === "needs_credentials";
    const isError = missing || c.liveState === "failed" || c.liveState === "expired" || c.lastTestOk === false;
    const service = c.role === "im" || ["telegram", "discord", "slack"].includes(c.kind);
    out.push({
      id: c.id,
      kind: c.kind,
      kindLabel: SUBSCRIPTION_KIND_LABELS[c.kind] ?? "信息订阅",
      title: c.label?.trim() || SUBSCRIPTION_KIND_LABELS[c.kind] || "消息订阅源",
      ...(c.endpoint?.trim() ? { endpoint: c.endpoint.trim() } : {}),
      ...(c.note?.trim() ? { note: c.note.trim() } : {}),
      enabled: Boolean(c.enabled),
      liveLabel: paused ? "已暂停" : missing ? "需补全密钥" : isError ? "校验异常" : service ? "已设置" : "已启用",
      liveTone: paused ? "paused" : isError ? "error" : "online",
      ...(typeof c.pollIntervalMin === "number" && c.pollIntervalMin > 0 ? { pollIntervalMin: c.pollIntervalMin } : {}),
      ...(typeof c.lastTestedAt === "number" ? { lastTestedAt: c.lastTestedAt } : {}),
    });
  }
  return out.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.title.localeCompare(b.title));
}

function formatHhMm(ts: number): string {
  const d = new Date(Number.isFinite(ts) ? ts : 0);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Derives privacy-scoped message dynamics, briefings, reminders, and notes.
 * Non-main collaboration bots NEVER read main assistant's private briefings, reminders, or memories.
 */
export function deriveMobileDynamicUpdates(opts: {
  assistantId: string;
  assistantName: string;
  items: readonly AssistantItem[];
  memories: readonly AssistantMemoryNode[] | null;
  reminders?: readonly Reminder[];
  botSoulSummary?: string;
  botMemorySummary?: string;
}): { scopedToMain: boolean; scopeCaption: string; updates: MobilePhoneDynamicUpdate[] } {
  const journal = deriveMobileJournalEntries(opts);
  const updates: MobilePhoneDynamicUpdate[] = journal.entries.map((entry) => {
    const isReminder = entry.id.startsWith("rem:");
    const sourceKind: MobilePhoneDynamicUpdate["sourceKind"] = isReminder
      ? "reminder"
      : entry.kind === "briefing"
        ? "briefing"
        : entry.kind === "memory"
          ? "memory"
          : "summary";
    const snippet = entry.body.replace(/\s+/g, " ").trim().slice(0, 72);
    return {
      id: entry.id,
      sourceKind,
      sourceLabel: entry.badge,
      title: entry.title,
      snippet,
      body: entry.body,
      ...(entry.why ? { why: entry.why } : {}),
      ...(entry.sourceQuote ? { sourceQuote: entry.sourceQuote } : {}),
      tags: entry.tags,
      pinned: entry.pinned,
      ts: entry.ts,
      dateLabel: formatJournalDateSpine(entry.ts),
      timeLabel: entry.ts > 0 ? formatHhMm(entry.ts) : "",
    };
  });
  return {
    scopedToMain: journal.scopedToMain,
    scopeCaption: journal.scopedToMain
      ? `${opts.assistantName}的外部应用连接、订阅信息源与每日动态`
      : `仅展示 ${opts.assistantName} 的协作摘要，主助理消息源已隔离`,
    updates,
  };
}

/**
 * Builds the unified inbox feed for Tab 1 (`消息`) across filter pills:
 * - `all`: partner chats/groups + social IM chats/groups + briefing/reminder updates (chronological)
 * - `partner`: partner E2EE chats & groups only
 * - `social`: external IM chats & groups (optionally narrowed by `socialChannel`)
 * - `updates`: all scoped dynamic updates, briefings, and reminders
 */
export function buildMobileUnifiedInboxEntries(opts: {
  partnerThreads: readonly MobilePhonePartnerThread[];
  externalThreads: readonly MobilePhoneExternalThread[];
  dynamicUpdates: readonly MobilePhoneDynamicUpdate[];
  filter: MobilePhoneInboxFilter;
  socialChannel?: MobilePhoneSocialFilter | null;
}): MobilePhoneInboxEntry[] {
  const entries: MobilePhoneInboxEntry[] = [];
  const parsedSocial = opts.filter === "social" ? parseMobileSocialFilter(opts.socialChannel) : { channel: null, connectorId: null };
  if (opts.filter === "all" || opts.filter === "partner") {
    for (const th of opts.partnerThreads) {
      entries.push({ kind: "thread", id: th.id, thread: th, updatedAt: th.updatedAt });
    }
  }
  if (opts.filter === "all" || opts.filter === "social") {
    for (const th of opts.externalThreads) {
      if (opts.filter === "social" && parsedSocial.channel) {
        if (th.channel !== parsedSocial.channel) continue;
        if (parsedSocial.connectorId && th.connectorId !== parsedSocial.connectorId) continue;
      }
      entries.push({ kind: "thread", id: th.id, thread: th, updatedAt: th.updatedAt });
    }
  }
  if (opts.filter === "all") {
    for (const up of opts.dynamicUpdates) {
      if (up.sourceKind === "briefing" || up.sourceKind === "reminder") {
        entries.push({ kind: "update", id: up.id, update: up, updatedAt: up.ts });
      }
    }
  } else if (opts.filter === "updates") {
    for (const up of opts.dynamicUpdates) {
      entries.push({ kind: "update", id: up.id, update: up, updatedAt: up.ts });
    }
  }
  return entries.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

/** Lists social channel chips (with active unread totals) for the `IM 账号` inbox filter strip. */
export function buildMobileSocialChannelChips(
  externalThreads: readonly MobilePhoneExternalThread[],
  accounts: readonly MobilePhoneSocialAccount[],
): Array<{ id: MobilePhoneSocialChannel; label: string; icon: MobilePhoneSocialAccount["icon"]; badgeColor: string; unread: number; online: boolean }> {
  const present = new Set<MobilePhoneSocialChannel>();
  for (const acct of accounts) present.add(acct.channel);
  for (const th of externalThreads) present.add(th.channel);
  const channels: MobilePhoneSocialChannel[] =
    present.size > 0
      ? (MOBILE_PHONE_CHANNELS.map((c) => c.id).filter((id): id is MobilePhoneSocialChannel => isMobilePhoneSocialChannel(id) && present.has(id)))
      : ["feishu", "wechat", "qq", "dingtalk", "wecom"];
  return channels.map((id) => {
    const meta = SOCIAL_CHANNEL_META[id];
    let unread = 0;
    for (const th of externalThreads) {
      if (th.channel === id) unread += Math.max(0, th.unreadCount);
    }
    const online = accounts.some((a) => a.channel === id && a.liveState === "connected");
    return { id, label: meta.label, icon: meta.icon, badgeColor: meta.badgeColor, unread, online };
  });
}

/** Concise 1-line status counter for the compact phone header identity strip. */
export function summarizeMobilePhoneHeaderStatus(opts: {
  linkStatus: string;
  onlineAccountsCount: number;
  totalUnread: number;
  isTryingOn?: boolean;
  skinName?: string;
}): string {
  if (opts.isTryingOn && opts.skinName) return `试穿 · ${opts.skinName}`;
  const linkPart =
    opts.onlineAccountsCount > 0
      ? `${opts.onlineAccountsCount} 个账号在线`
      : opts.linkStatus === "online"
        ? "中继在线"
        : opts.linkStatus === "connecting"
          ? "连接中"
          : "离线待机";
  const unreadPart = opts.totalUnread > 0 ? `${opts.totalUnread > 99 ? "99+" : opts.totalUnread} 条未读` : "暂无未读";
  return `${linkPart} · ${unreadPart}`;
}

export interface MobileSinglePhoneEntrySpec {
  /** Invariant: outer mobile/H5 stage always renders strictly 1 companion-phone entry (never stacked multi-avatar rails). */
  readonly entryCount: 1;
  readonly showsMultiAvatarRail: false;
  readonly label: string;
  readonly subLabel: string;
  readonly unreadBadge: string | null;
  readonly accessibilityLabel: string;
}

/**
 * Layer-1 T-05 single-entry solver: regardless of how many collaboration assistants exist (1..N),
 * the outer surface renders strictly ONE phone entry; multi-assistant switching lives inside the phone.
 */
export function resolveMobileSinglePhoneEntrySpec(opts: {
  assistantName: string;
  assistantCount: number;
  unreadCount: number;
}): MobileSinglePhoneEntrySpec {
  const cleanName = opts.assistantName.trim() || "小羊";
  const count = Math.max(1, Math.trunc(Number.isFinite(opts.assistantCount) ? opts.assistantCount : 1));
  const unread = Math.max(0, Math.trunc(Number.isFinite(opts.unreadCount) ? opts.unreadCount : 0));
  const unreadBadge = unread > 0 ? (unread > 99 ? "99+" : String(unread)) : null;
  const subLabel = count > 1 ? `含 ${count} 位协作助理 · 机内切换` : "随身手机";
  return {
    entryCount: 1,
    showsMultiAvatarRail: false,
    label: `${cleanName}的手机`,
    subLabel,
    unreadBadge,
    accessibilityLabel: `打开${cleanName}的随身手机${count > 1 ? `（共 ${count} 位助理）` : ""}`,
  };
}

// ---- Real Relay Social-Phone State & Outbound Reply Client (Zero Fake Local Sends) ----

const SOCIAL_PHONE_API_PREFIX = "/v1/assistant/social-phone";
const SOCIAL_PHONE_HTTP_TIMEOUT_MS = 10_000;

export type MobileSocialPhoneCapabilityStatus = "idle" | "loading" | "ready" | "unsupported" | "offline";

export type MobileThreadComposerState =
  | { readonly mode: "editable"; readonly placeholder: string; readonly sendLabel: string }
  | { readonly mode: "readonly"; readonly reason: string };

export interface MobileSocialPhoneStateResult {
  readonly status: "ready" | "unsupported" | "offline";
  readonly threads: readonly SocialPhoneThread[];
  readonly accounts?: readonly SocialPhoneAccount[];
  readonly assistants?: Readonly<SocialPhoneStateResponse["assistants"]>;
  readonly recentActivity?: Readonly<SocialPhoneStateResponse["recentActivity"]>;
  readonly error?: string;
}

export type MobileSocialPhoneReplyResult =
  | { readonly ok: true; readonly deliveryState: "sent"; readonly thread?: SocialPhoneThread }
  | { readonly ok: true; readonly deliveryState: "unverified"; readonly thread?: SocialPhoneThread; readonly detail: string }
  | {
      readonly ok: false;
      readonly deliveryState: "failed";
      readonly code: "offline" | "unsupported" | "unauthorized" | "not_found" | "failed";
      readonly error: string;
    };

function normalizeSocialPhoneBaseUrl(server: string | null | undefined): string | null {
  if (typeof server !== "string") return null;
  const trimmed = server.trim().replace(/\/+$/, "");
  if (!trimmed || /^(?:mock|demo):\/\//i.test(trimmed)) return null;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** Maps real Relay `SocialPhoneThread` entries (scoped to `assistantId`) into mobile external threads. */
export function mapSocialPhoneThreadsToMobileExternal(
  threads: readonly SocialPhoneThread[],
  assistantId: string,
  server?: string | null,
): MobilePhoneExternalThread[] {
  const out: MobilePhoneExternalThread[] = [];
  for (const t of threads) {
    if ((t.assistantId || "main") !== assistantId) continue;
    const messages: MobilePhoneMessage[] = (t.messages ?? []).map((m) => {
      const senderAvatarUrl = resolveMobileSocialAvatarUrl(m.senderAvatarUrl, server);
      return {
        id: m.id, source: "external", senderKind: m.senderKind, senderName: m.senderName,
        ...(senderAvatarUrl ? { senderAvatarUrl } : {}),
        text: m.text, timeLabel: formatHhMm(m.createdAt), ts: m.createdAt,
        ...(m.externalMessageId?.trim() ? { externalMessageId: m.externalMessageId.trim() } : {}),
        ...(m.replyToMessageId?.trim() ? { replyToMessageId: m.replyToMessageId.trim() } : {}),
        ...(m.deliveryState ? { deliveryState: m.deliveryState } : {}),
        ...(m.deliveryError?.trim() ? { deliveryError: m.deliveryError.trim() } : {}),
        ...(m.statusTag?.trim() ? { statusTag: m.statusTag.trim() } : {}),
        ...(m.attachments && m.attachments.length > 0 ? {
          attachments: m.attachments.map((att) => ({
            id: att.id, kind: att.kind === "image" || att.kind === "video" || att.kind === "audio" ? att.kind : "file",
            name: att.name || "附件", mime: att.mimeType || "application/octet-stream", size: att.sizeBytes ?? 0,
            ...(att.url ? { url: att.url } : {}), ...(att.caption ? { caption: att.caption } : {}),
          })),
        } : {}),
      };
    });
    const updatedAt = t.lastMessageAt || t.updatedAt || Date.now();
    const groupAvatarUrl = resolveMobileSocialAvatarUrl(t.groupAvatarUrl, server);
    const accountAvatarUrl = resolveMobileSocialAvatarUrl(t.accountAvatarUrl, server);
    out.push({
      id: t.id, source: "external", channel: t.channel, channelLabel: t.channelLabel || SOCIAL_CHANNEL_META[t.channel].label,
      assistantId: t.assistantId || "main",
      ...(t.bindingId ? { bindingId: t.bindingId } : {}), ...(t.connectorId ? { connectorId: t.connectorId } : {}),
      ...(t.roomId ? { roomId: t.roomId } : {}), ...(t.externalThreadId?.trim() ? { externalThreadId: t.externalThreadId.trim() } : {}),
      ...(groupAvatarUrl ? { groupAvatarUrl } : {}), ...(accountAvatarUrl ? { accountAvatarUrl } : {}),
      identityOrigin: "remote_verified", chatType: t.chatType, takenOver: Boolean(t.takenOver),
      ...(t.takenOverBy?.trim() ? { takenOverBy: t.takenOverBy.trim() } : {}), ...(t.status ? { status: t.status } : {}),
      title: t.title || `${SOCIAL_CHANNEL_META[t.channel].label}会话`,
      snippet: (t.snippet || messages[messages.length - 1]?.text || "").slice(0, 64),
      timeLabel: formatHhMm(updatedAt), updatedAt, unreadCount: Math.max(0, t.unreadCount ?? 0), messages,
    });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

/** Extracts the latest verifiable external message ID anchor inside a thread (required for sub-topic replies). */
export function resolveExternalThreadReplyAnchor(
  thread: Pick<SocialPhoneThread, "messages"> | Pick<MobilePhoneExternalThread, "messages"> | null | undefined,
): string | undefined {
  const msgs = thread?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m?.senderKind === "external" && typeof m.externalMessageId === "string" && m.externalMessageId.trim()) {
      return m.externalMessageId.trim();
    }
  }
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    const cand = (typeof m?.externalMessageId === "string" && m.externalMessageId.trim()) ||
      (typeof m?.replyToMessageId === "string" && m.replyToMessageId.trim()) || "";
    if (cand) return cand;
  }
  return undefined;
}

/**
 * Strictly resolves a mobile external thread to a unique remote `SocialPhoneThread` using the exact
 * 4-tuple identity (`assistantId + bindingId + channel + threadId`).
 *
 * Fail-closed invariants:
 * - Never matches by title, roomId suffix, or fuzzy substring.
 * - Legacy local records (`identityOrigin === "legacy_local"` or missing `bindingId`) always return `null`.
 * - Ambiguous matches (`>= 2` distinct targets) always return `null` regardless of input ordering.
 */
export function resolveExternalThreadRemoteTarget(
  thread: MobilePhoneExternalThread,
  remoteThreads: readonly SocialPhoneThread[],
  expectedAssistantId?: string | null,
): SocialPhoneThread | null {
  if (thread.identityOrigin === "legacy_local") return null;
  const cleanExpected = expectedAssistantId?.trim() || "";
  const threadAssistant = thread.assistantId?.trim() || "";
  if (cleanExpected && threadAssistant && threadAssistant !== cleanExpected) return null;
  const ownerAssistant = cleanExpected || threadAssistant;
  const wantedQuad = buildSocialPhoneIdentityQuadKey({
    assistantId: ownerAssistant,
    bindingId: thread.bindingId,
    channel: thread.channel,
    threadId: thread.roomId,
  });
  if (!wantedQuad) return null;

  const matched = new Map<string, SocialPhoneThread>();
  for (const candidate of remoteThreads) {
    if (!candidate || candidate.id !== thread.id) continue;
    if (thread.connectorId && candidate.connectorId && candidate.connectorId !== thread.connectorId) continue;
    const candQuad = buildSocialPhoneIdentityQuadKey({
      assistantId: candidate.assistantId || "main",
      bindingId: candidate.bindingId,
      channel: candidate.channel,
      threadId: candidate.roomId,
    });
    if (candQuad !== wantedQuad) continue;
    matched.set(`${candQuad}\u0000${candidate.connectorId ?? ""}\u0000${candidate.id}`, candidate);
  }
  return matched.size === 1 ? [...matched.values()][0]! : null;
}

/**
 * Deterministically decides whether a companion phone thread composer is genuinely sendable
 * or must display an honest read-only status banner (zero fake local-only sends).
 */
export function resolveMobileThreadComposerState(opts: {
  thread: MobilePhoneThread;
  assistantName: string;
  server: string | null | undefined;
  linkStatus: string;
  socialPhoneStatus: MobileSocialPhoneCapabilityStatus;
  hasRemoteThreadTarget: boolean;
}): MobileThreadComposerState {
  if (opts.thread.source === "partner") {
    return {
      mode: "editable",
      placeholder: `发送端到端加密消息给 ${opts.thread.title}…`,
      sendLabel: "发送伙伴消息",
    };
  }
  if (opts.thread.identityOrigin === "legacy_local") {
    return {
      mode: "readonly",
      reason: "该历史记录缺少精确渠道绑定身份，当前仅供只读查看，不可发送到外部渠道。",
    };
  }
  if (!opts.server || /^mock:\/\//i.test(opts.server.trim())) {
    return {
      mode: "readonly",
      reason: "当前为演示或未连接模式，外部渠道会话仅供只读查看。",
    };
  }
  if (opts.linkStatus !== "online") {
    return {
      mode: "readonly",
      reason: "当前中继未在线，外部渠道会话暂为只读，恢复在线后可真实发送。",
    };
  }
  if (opts.socialPhoneStatus === "unsupported") {
    return {
      mode: "readonly",
      reason: "当前服务器版本暂不支持在手机内直发外部渠道，此会话为只读模式。",
    };
  }
  if (opts.socialPhoneStatus === "loading" || opts.socialPhoneStatus === "idle") {
    return {
      mode: "readonly",
      reason: "正在核对外部渠道绑定与在线状态，核验完成后可发送。",
    };
  }
  if (opts.socialPhoneStatus === "offline") {
    return {
      mode: "readonly",
      reason: "暂未获取到外部渠道发信状态，当前仅供只读查看。",
    };
  }
  if (!opts.hasRemoteThreadTarget) {
    return { mode: "readonly", reason: "该历史记录未绑定可回执的外部渠道会话，当前仅供只读查看。" };
  }
  if ((opts.thread.chatType === "thread" || Boolean(opts.thread.externalThreadId)) && !resolveExternalThreadReplyAnchor(opts.thread)) {
    return { mode: "readonly", reason: "该子话题缺少可验证的消息锚点，为避免误发到父群，当前仅供只读查看。" };
  }
  return {
    mode: "editable",
    placeholder: `通过 ${opts.thread.channelLabel} 向 ${opts.thread.title} 发送回复…`,
    sendLabel: `发送到${opts.thread.channelLabel}`,
  };
}

/** Fetches real isolated external IM threads from `GET /v1/assistant/social-phone/state`. */
export async function fetchMobileSocialPhoneState(opts: {
  server: string | null | undefined;
  token: string | null | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<MobileSocialPhoneStateResult> {
  const base = normalizeSocialPhoneBaseUrl(opts.server);
  const token = opts.token?.trim() ?? "";
  if (!base || !token) return { status: "offline", threads: [] };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? SOCIAL_PHONE_HTTP_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  try {
    const page = (query: string) => fetchFn(`${base}${SOCIAL_PHONE_API_PREFIX}/state${query}`, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    const res = await page("");
    if ([404, 405, 501].includes(res.status)) return { status: "unsupported", threads: [] };
    if (!res.ok) return { status: "offline", threads: [], error: `HTTP ${res.status}` };
    const body = (await res.json().catch(() => null)) as Partial<SocialPhoneStateResponse> | { ok: false } | null;
    if (!body || body.ok === false || !Array.isArray(body.threads)) return { status: "offline", threads: [] };
    return {
      status: "ready", threads: await collectSocialPhonePages(body, async query => {
        const next = await page(query);
        if (!next.ok) throw new Error("手机会话列表读取失败");
        return next.json();
      }),
      ...(Array.isArray(body.accounts) ? { accounts: body.accounts } : {}),
      ...(Array.isArray(body.assistants) ? { assistants: body.assistants } : {}),
      ...(Array.isArray(body.recentActivity) ? { recentActivity: body.recentActivity } : {}),
    };
  } catch (err) {
    return { status: "offline", threads: [], error: err instanceof Error ? err.message : "network_error" };
  } finally {
    clearTimeout(timer);
  }
}

/** Sends a real outbound external IM reply via `POST /v1/assistant/social-phone/threads/:threadId/reply`. */
export async function sendMobileSocialPhoneReply(opts: {
  server: string | null | undefined;
  token: string | null | undefined;
  threadId: string;
  text: string;
  replyToMessageId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<MobileSocialPhoneReplyResult> {
  const base = normalizeSocialPhoneBaseUrl(opts.server);
  const token = opts.token?.trim() ?? "";
  const cleanText = opts.text.trim();
  const cleanThreadId = opts.threadId.trim();
  const cleanAnchor = opts.replyToMessageId?.trim() || undefined;
  if (!base || !token) return { ok: false, deliveryState: "failed", code: "offline", error: "当前未连接服务器，无法发送到外部渠道" };
  if (!cleanThreadId || !cleanText) return { ok: false, deliveryState: "failed", code: "failed", error: "消息内容或会话编号无效" };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? SOCIAL_PHONE_HTTP_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  try {
    const res = await fetchFn(`${base}${SOCIAL_PHONE_API_PREFIX}/threads/${encodeURIComponent(cleanThreadId)}/reply`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(cleanAnchor ? { text: cleanText, replyToMessageId: cleanAnchor } : { text: cleanText }),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { ok?: boolean; deliveryState?: "sent" | "failed" | "unverified"; error?: string | { message?: string }; thread?: SocialPhoneThread }
      | null;
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return { ok: false, deliveryState: "failed", code: res.status === 404 && body?.error ? "not_found" : "unsupported", error: "当前服务器不支持该会话直发或会话已失效" };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, deliveryState: "failed", code: "unauthorized", error: "登录授权已失效，无法发送外部消息" };
    }
    const errMsg = typeof body?.error === "string" ? body.error : typeof body?.error === "object" && body?.error && typeof body.error.message === "string" ? body.error.message : undefined;
    if (res.status === 202 || body?.deliveryState === "unverified") {
      return {
        ok: true,
        deliveryState: "unverified",
        ...(body?.thread ? { thread: body.thread } : {}),
        detail: "消息已提交但发送状态待核实，请稍后核对原渠道",
      };
    }
    if (res.ok && body?.deliveryState === "sent") {
      return { ok: true, deliveryState: "sent", ...(body?.thread ? { thread: body.thread } : {}) };
    }
    return { ok: false, deliveryState: "failed", code: "failed", error: errMsg || `外部渠道发送失败（HTTP ${res.status}）` };
  } catch {
    return { ok: false, deliveryState: "failed", code: "offline", error: "网络异常或响应超时，消息未发送" };
  } finally {
    clearTimeout(timer);
  }
}
