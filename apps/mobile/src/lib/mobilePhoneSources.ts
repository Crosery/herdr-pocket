/**
 * Pure-data Message Source Center helpers for the simplified Mobile Companion Phone:
 * - Tab alias normalization (`journal` -> `sources`, `dress` -> `dressup`)
 * - 2/3-tab bottom bar solver (Dress-Up accessed via top-right Palette button, never bottom bar)
 * - Honest Social IM Account & Subscription Source derivation from AssistantConnectorConfig
 * - Unified Inbox merging partner chats/groups, external IM chats/groups, and dynamic updates
 *
 * Strictly zero React Native runtime imports so every invariant runs directly in Node tests.
 */
import type {
  AssistantConnectorConfig,
  AssistantItem,
  AssistantMemoryNode,
  Reminder,
} from "@herdr-pocket/protocol";
import {
  MOBILE_PHONE_CHANNELS,
  deriveMobileJournalEntries,
  formatJournalDateSpine,
  type MobilePhoneExternalThread,
  type MobilePhonePartnerThread,
  type MobilePhoneTabId,
  type MobilePhoneThread,
} from "./mobilePhoneSkins.ts";

export type MobilePhoneCanonicalTab = "messages" | "partners" | "sources" | "dressup";
export type MobilePhoneBottomTabId = "messages" | "partners" | "sources";
export type MobilePhoneInboxFilter = "all" | "partner" | "social" | "updates";
export type MobilePhoneSocialChannel = "feishu" | "wechat" | "qq" | "dingtalk" | "wecom";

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

const SOCIAL_CHANNEL_META: Readonly<
  Record<
    MobilePhoneSocialChannel,
    { label: string; icon: MobilePhoneSocialAccount["icon"]; badgeColor: string }
  >
> = {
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
  custom_api: "自定义信息源",
};

/** Normalizes legacy/alias tab names (`journal` -> `sources`, `dress` -> `dressup`). */
export function normalizeMobilePhoneTab(tab?: MobilePhoneTabId | null): MobilePhoneCanonicalTab {
  if (tab === "journal" || tab === "sources") return "sources";
  if (tab === "dress" || tab === "dressup") return "dressup";
  if (tab === "partners") return "partners";
  return "messages";
}

/** Simplified 2/3-tab bottom bar: `消息` + optional `伙伴` + `来源` (never includes `装扮`). */
export function resolveMobilePhoneVisibleBottomTabs(partnersEnabled: boolean): readonly MobilePhoneBottomTabId[] {
  return partnersEnabled ? ["messages", "partners", "sources"] : ["messages", "sources"];
}

export function isMobilePhoneSocialChannel(value: unknown): value is MobilePhoneSocialChannel {
  return value === "feishu" || value === "wechat" || value === "qq" || value === "dingtalk" || value === "wecom";
}

function resolveSocialChannelFromConnector(c: AssistantConnectorConfig): MobilePhoneSocialChannel | null {
  if (c.role === "subscription") return null;
  const ep = (c.endpoint ?? "").toLowerCase();
  const lbl = (c.label ?? "").toLowerCase();
  if (c.kind === "wecom" || ep.startsWith("wecom://") || lbl.includes("企业微信")) return "wecom";
  if (c.kind === "dingtalk" || ep.startsWith("dingtalk://") || lbl.includes("钉钉")) return "dingtalk";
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
      if (th.connectorId ? th.connectorId === c.id : th.channel === channel) {
        unreadCount += Math.max(0, th.unreadCount);
      }
    }

    out.push({
      id: c.id,
      channel,
      channelLabel: meta.label,
      icon: meta.icon,
      badgeColor: meta.badgeColor,
      displayName: c.botName?.trim() || c.label?.trim() || `${meta.label}账号`,
      ...(c.accountHint?.trim() ? { accountHint: c.accountHint.trim() } : {}),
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
    if (c.role === "im") continue;
    const isError = Boolean(c.enabled && (c.liveState === "failed" || c.lastTestOk === false));
    out.push({
      id: c.id,
      kind: c.kind,
      kindLabel: SUBSCRIPTION_KIND_LABELS[c.kind] ?? "信息订阅",
      title: c.label?.trim() || c.endpoint?.trim() || "消息订阅源",
      ...(c.endpoint?.trim() ? { endpoint: c.endpoint.trim() } : {}),
      ...(c.note?.trim() ? { note: c.note.trim() } : {}),
      enabled: Boolean(c.enabled),
      liveLabel: !c.enabled ? "已暂停" : isError ? "拉取异常" : "已启用",
      liveTone: !c.enabled ? "paused" : isError ? "error" : "online",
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
      timeLabel: formatHhMm(entry.ts),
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
  socialChannel?: MobilePhoneSocialChannel | null;
}): MobilePhoneInboxEntry[] {
  const entries: MobilePhoneInboxEntry[] = [];
  if (opts.filter === "all" || opts.filter === "partner") {
    for (const th of opts.partnerThreads) {
      entries.push({ kind: "thread", id: th.id, thread: th, updatedAt: th.updatedAt });
    }
  }
  if (opts.filter === "all" || opts.filter === "social") {
    for (const th of opts.externalThreads) {
      if (opts.filter === "social" && opts.socialChannel && th.channel !== opts.socialChannel) continue;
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
  return entries.sort((a, b) => b.updatedAt - a.updatedAt);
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
