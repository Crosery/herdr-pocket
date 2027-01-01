/**
 * Approved Mobile Companion Phone Factory-Default Visual Tokens, 3-State Inbox Empty Solver,
 * Precision Sync-Failure Classifier, Native Mobile Sheet Layout Geometry, and Non-Redundant
 * Thread Source/Identity Strip Formatter.
 *
 * Pure data & logic ONLY — strictly zero `react-native`, `../theme/theme`, `../lib/store`,
 * or `expo-*` imports so every invariant runs directly in Node tests with zero native leaks.
 */
import type { SocialPhoneThread } from "@herdr-pocket/protocol";
import { readPhoneHistoryPage, visiblePhoneMessageIds } from "../../../../packages/protocol/src/public/phone-activity.ts";
import {
  MOBILE_PHONE_DEFAULT_DARK_PALETTE,
  MOBILE_PHONE_DEFAULT_LIGHT_PALETTE,
  type MobilePhoneSkinPalette,
  type MobilePhoneThread,
} from "./mobilePhoneSkins.ts";
import type {
  MobilePhoneInboxFilter,
  MobilePhoneSocialAccount,
  MobileSocialPhoneCapabilityStatus,
} from "./mobilePhoneSources.ts";

export { MOBILE_PHONE_DEFAULT_DARK_PALETTE, MOBILE_PHONE_DEFAULT_LIGHT_PALETTE };

export const MOBILE_PHONE_DEFAULT_TOKENS = {
  light: MOBILE_PHONE_DEFAULT_LIGHT_PALETTE,
  dark: MOBILE_PHONE_DEFAULT_DARK_PALETTE,
} as const;

export interface MobilePhoneUiAccents {
  readonly isDefaultTheme: boolean;
  readonly actionBg: string;
  readonly actionInk: string;
  readonly actionBorder: string;
  readonly activeTabBg: string;
  readonly activeTabInk: string;
  readonly activeTabBorder: string;
  readonly activeFilterBg: string;
  readonly activeFilterInk: string;
  readonly activeFilterBorder: string;
  readonly activeChipBg: string;
  readonly activeChipInk: string;
  readonly activeChipBorder: string;
  readonly unreadBg: string;
  readonly unreadInk: string;
  readonly unreadBorder: string;
  readonly liveDot: string;
  readonly pendingBg: string;
  readonly pendingInk: string;
  readonly errorBg: string;
  readonly errorInk: string;
  readonly borderThin: number;
  readonly borderEmphasis: number;
  readonly shadowBottomWidth: number;
  readonly shadowRightWidth: number;
  readonly backdropScrim: string;
}

/** Detects whether a rendered skin palette matches the clean factory-default light/dark tokens. */
export function isMobilePhoneDefaultPalette(skin: Pick<MobilePhoneSkinPalette, "shell" | "screen">): boolean {
  return (
    (skin.shell === MOBILE_PHONE_DEFAULT_LIGHT_PALETTE.shell && skin.screen === MOBILE_PHONE_DEFAULT_LIGHT_PALETTE.screen) ||
    (skin.shell === MOBILE_PHONE_DEFAULT_DARK_PALETTE.shell && skin.screen === MOBILE_PHONE_DEFAULT_DARK_PALETTE.screen)
  );
}

/**
 * Resolves UI control accents (primary action, active tab/filter, unread badge, border depth)
 * cleanly separating the serene factory-default look (zero `#D7FA4B` neon lime / comic shadow)
 * from explicitly chosen `AT-01..05` skins (which preserve their full signal accents).
 */
export function resolveMobilePhoneUiAccents(
  skin: MobilePhoneSkinPalette,
  isDefaultTheme: boolean,
  isDark: boolean,
): MobilePhoneUiAccents {
  if (isDefaultTheme) {
    return {
      isDefaultTheme: true,
      actionBg: skin.bubbleOwner,
      actionInk: skin.bubbleOwnerInk,
      actionBorder: skin.bubbleOwner,
      activeTabBg: skin.onlineSoft,
      activeTabInk: skin.online,
      activeTabBorder: "transparent",
      activeFilterBg: skin.screen,
      activeFilterInk: skin.ink,
      activeFilterBorder: skin.line,
      activeChipBg: skin.onlineSoft,
      activeChipInk: skin.online,
      activeChipBorder: skin.online,
      unreadBg: skin.unreadSoft,
      unreadInk: skin.unread,
      unreadBorder: "transparent",
      liveDot: skin.online,
      pendingBg: skin.approvalSoft,
      pendingInk: skin.approval,
      errorBg: skin.unreadSoft,
      errorInk: skin.badgeRed,
      borderThin: 1,
      borderEmphasis: 1,
      shadowBottomWidth: 1,
      shadowRightWidth: 1,
      backdropScrim: isDark ? "rgba(6,10,16,0.68)" : "rgba(15,23,42,0.42)",
    };
  }
  return {
    isDefaultTheme: false,
    actionBg: "#D7FA4B",
    actionInk: "#102629",
    actionBorder: "#102629",
    activeTabBg: "#D7FA4B",
    activeTabInk: "#102629",
    activeTabBorder: "#102629",
    activeFilterBg: "#D7FA4B",
    activeFilterInk: "#102629",
    activeFilterBorder: "#102629",
    activeChipBg: "#56E7D6",
    activeChipInk: "#102629",
    activeChipBorder: "#102629",
    unreadBg: "#FF7028",
    unreadInk: "#102629",
    unreadBorder: "#102629",
    liveDot: "#56E7D6",
    pendingBg: "#D7FA4B",
    pendingInk: "#102629",
    errorBg: "#FF7028",
    errorInk: "#102629",
    borderThin: 1.5,
    borderEmphasis: 2,
    shadowBottomWidth: 3,
    shadowRightWidth: 2.5,
    backdropScrim: "rgba(9,18,22,0.52)",
  };
}

export interface MobilePhoneSheetLayout {
  readonly sheetWidth: number;
  readonly horizontalInset: number;
  readonly topOffset: number;
  readonly bottomOffset: number;
  readonly centered: true;
}

/**
 * Computes native-phone symmetric centered layout geometry (eliminates left-pinned desktop
 * floating voids on 320-430pt phones and wider tablets while respecting top/bottom safe areas).
 */
export function resolveMobilePhoneSheetLayout(opts: {
  viewportWidth: number;
  topInset: number;
  bottomInset: number;
}): MobilePhoneSheetLayout {
  const safeW = Number.isFinite(opts.viewportWidth) && opts.viewportWidth > 0 ? opts.viewportWidth : 390;
  const horizontalInset = safeW <= 360 ? 6 : 10;
  const sheetWidth = Math.min(Math.max(1, safeW - horizontalInset * 2), 420);
  const topOffset = Math.max((Number.isFinite(opts.topInset) ? opts.topInset : 0) + 8, 14);
  const bottomOffset = Math.max((Number.isFinite(opts.bottomInset) ? opts.bottomInset : 0) + 6, 10);
  return {
    sheetWidth,
    horizontalInset,
    topOffset,
    bottomOffset,
    centered: true,
  };
}

export type MobilePhoneSyncFailureReason = "auth_expired" | "relay_outdated" | "network_offline";

export type MobilePhoneEmptyActionKind = "open_sources" | "open_partners" | "retry_sync";

export interface MobilePhoneConnectedBadge {
  readonly id: string;
  readonly label: string;
  readonly icon: MobilePhoneSocialAccount["icon"];
  readonly badgeColor: string;
  readonly online: boolean;
}

export type MobilePhoneInboxEmptyState =
  | {
      readonly kind: "sync_failed";
      readonly reason: MobilePhoneSyncFailureReason;
      readonly icon: "key-chain-variant" | "arrow-up-circle-outline" | "wifi-off";
      readonly title: string;
      readonly body: string;
      readonly primaryAction: { readonly kind: MobilePhoneEmptyActionKind; readonly label: string; readonly icon: "key-chain-variant" | "arrow-up-circle-outline" | "refresh" };
    }
  | {
      readonly kind: "connected_empty";
      readonly icon: "inbox-outline";
      readonly title: string;
      readonly body: string;
      readonly connectedBadges: readonly MobilePhoneConnectedBadge[];
      readonly secondaryAction: { readonly kind: MobilePhoneEmptyActionKind; readonly label: string; readonly icon: "rss" | "account-heart-outline" };
    }
  | {
      readonly kind: "unconnected";
      readonly icon: "cellphone-link";
      readonly title: string;
      readonly body: string;
      readonly primaryAction: { readonly kind: MobilePhoneEmptyActionKind; readonly label: string; readonly icon: "rss" | "account-heart-outline" };
    };

/** Classifies a real social-phone sync failure into auth_expired / relay_outdated / network_offline. */
export function classifyMobilePhoneSyncFailure(opts: {
  socialPhoneStatus: MobileSocialPhoneCapabilityStatus;
  syncError?: string | null;
  configError?: string | null;
  linkStatus: string;
  server?: string | null;
  hasExpiredAccount?: boolean;
}): MobilePhoneSyncFailureReason | null {
  const errText = `${opts.syncError ?? ""} ${opts.configError ?? ""}`.trim();
  const isMock = Boolean(opts.server && /^mock:\/\//i.test(opts.server.trim()));

  if (opts.socialPhoneStatus === "unsupported") {
    return "relay_outdated";
  }
  if (
    /\b(401|403)\b|unauthorized|forbidden|token|expired|授权|凭证|登录失效/i.test(errText) ||
    (opts.hasExpiredAccount && opts.socialPhoneStatus === "offline" && !isMock)
  ) {
    return "auth_expired";
  }
  if (errText.length > 0 && !isMock) {
    return "network_offline";
  }
  if (!isMock && Boolean(opts.server?.trim()) && opts.linkStatus !== "online" && opts.socialPhoneStatus === "offline") {
    return "network_offline";
  }
  return null;
}

/**
 * Resolves the crisp 3-state inbox empty view:
 * 1. `sync_failed` (cause-specific copy & real recovery action, zero repetitive "失败")
 * 2. `connected_empty` (channels connected, shows channel micro-badges & calm hint)
 * 3. `unconnected` (single direct in-phone CTA to view sources / partners)
 */
export function resolveMobilePhoneInboxEmptyState(opts: {
  inboxFilter: MobilePhoneInboxFilter;
  teaEnabled: boolean;
  socialAccounts: readonly MobilePhoneSocialAccount[];
  subscriptionCount: number;
  partnerRoomCount: number;
  socialPhoneStatus: MobileSocialPhoneCapabilityStatus;
  syncError?: string | null;
  configError?: string | null;
  linkStatus: string;
  server?: string | null;
}): MobilePhoneInboxEmptyState {
  const hasExpiredAccount = opts.socialAccounts.some(
    (a) => a.liveState === "error" && /过期|授权|失效/.test(`${a.liveLabel} ${a.liveError ?? ""}`),
  );
  const failureReason = classifyMobilePhoneSyncFailure({
    socialPhoneStatus: opts.socialPhoneStatus,
    syncError: opts.syncError,
    configError: opts.configError,
    linkStatus: opts.linkStatus,
    server: opts.server,
    hasExpiredAccount,
  });

  if (failureReason === "auth_expired") {
    return {
      kind: "sync_failed",
      reason: "auth_expired",
      icon: "key-chain-variant",
      title: "渠道授权已失效",
      body: "当前渠道凭证已过期，请前往「来源」重新授权后再接收外部消息。",
      primaryAction: { kind: "open_sources", label: "去重新授权", icon: "key-chain-variant" },
    };
  }
  if (failureReason === "relay_outdated") {
    return {
      kind: "sync_failed",
      reason: "relay_outdated",
      icon: "arrow-up-circle-outline",
      title: "中继版本过旧",
      body: "当前中继服务端暂不支持手机同步，升级中继后即可实时收发消息。",
      primaryAction: { kind: "open_sources", label: "查看来源说明", icon: "arrow-up-circle-outline" },
    };
  }
  if (failureReason === "network_offline") {
    return {
      kind: "sync_failed",
      reason: "network_offline",
      icon: "wifi-off",
      title: "网络连接已中断",
      body: "请先确认当前网络与中继在线，恢复后再试即可拉取最新消息。",
      primaryAction: { kind: "retry_sync", label: "重试同步", icon: "refresh" },
    };
  }

  const connectedBadges: MobilePhoneConnectedBadge[] = [];
  const seen = new Set<string>();
  for (const acct of opts.socialAccounts) {
    if (!acct.enabled) continue;
    const key = `${acct.channel}:${acct.displayName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    connectedBadges.push({
      id: acct.id,
      label: acct.displayName || acct.channelLabel,
      icon: acct.icon,
      badgeColor: acct.badgeColor,
      online: acct.liveState === "connected",
    });
  }

  const hasConnectedSources =
    connectedBadges.length > 0 || opts.subscriptionCount > 0 || (opts.teaEnabled && opts.partnerRoomCount > 0);
  const preferPartners = opts.inboxFilter === "partner" && opts.teaEnabled;

  if (hasConnectedSources) {
    return {
      kind: "connected_empty",
      icon: "inbox-outline",
      title: "已接入渠道，暂无新消息",
      body: "收到外部应用或伙伴的新消息时，会第一时间收纳到这里。",
      connectedBadges: connectedBadges.slice(0, 5),
      secondaryAction: preferPartners
        ? { kind: "open_partners", label: "查看伙伴通讯录", icon: "account-heart-outline" }
        : { kind: "open_sources", label: "查看已接入来源", icon: "rss" },
    };
  }

  return {
    kind: "unconnected",
    icon: "cellphone-link",
    title: preferPartners ? "还没有伙伴会话" : "尚未接入消息来源",
    body: preferPartners
      ? "打开伙伴通讯录添加好友或创建加密群组，对话会直接出现在这里。"
      : "接入飞书、微信、QQ、钉钉或企业微信后，外部对话与动态会统一收进这里。",
    primaryAction: preferPartners
      ? { kind: "open_partners", label: "查看伙伴通讯录", icon: "account-heart-outline" }
      : { kind: "open_sources", label: "查看消息来源", icon: "rss" },
  };
}

export interface MobileThreadIdentityStripModel {
  readonly sourceText: string;
  readonly senderIdentityText: string;
}

/**
 * Formats the thread header sub-strip WITHOUT EVER repeating the group/thread title.
 * Clearly highlights platform/connected account on the left and active sender identity on the right.
 */
export function formatMobileThreadIdentityStrip(opts: {
  thread: MobilePhoneThread;
  assistantName: string;
  accountDisplayName?: string | null;
  readonlyMode?: boolean;
}): MobileThreadIdentityStripModel {
  const cleanAssistant = opts.assistantName.trim() || "助理";
  const cleanTitle = opts.thread.title.trim();

  if (opts.thread.source === "partner") {
    const scope = opts.thread.roomKind === "group" ? "伙伴群聊" : "伙伴私聊";
    return {
      sourceText: `${scope} · ${opts.thread.memberCount} 人 · 端到端加密`,
      senderIdentityText: `以 ${cleanAssistant} 身份发送`,
    };
  }

  const scope =
    opts.thread.chatType === "group"
      ? "群聊"
      : opts.thread.chatType === "thread"
        ? "话题"
        : "私聊";
  const rawAcct = opts.accountDisplayName?.trim() || "";
  const accountTag =
    rawAcct && rawAcct !== cleanTitle && rawAcct !== opts.thread.channelLabel && !rawAcct.includes(cleanTitle)
      ? rawAcct
      : "";
  const sourceText = accountTag
    ? `${opts.thread.channelLabel} · ${accountTag} → ${scope}`
    : `${opts.thread.channelLabel} → ${scope}`;

  return {
    sourceText,
    senderIdentityText: opts.readonlyMode ? `只读查看 · ${cleanAssistant}` : `以 ${cleanAssistant} 身份发送`,
  };
}

// ---- Social-Phone Thread Read & Takeover HTTP Actions + Human Delivery Status Labels ----

const SOCIAL_PHONE_ACTION_PREFIX = "/v1/assistant/social-phone";
const SOCIAL_PHONE_ACTION_TIMEOUT_MS = 10_000;

function normalizeActionBaseUrl(server: string | null | undefined): string | null {
  if (typeof server !== "string") return null;
  const trimmed = server.trim().replace(/\/+$/, "");
  if (!trimmed || /^mock:\/\//i.test(trimmed)) return null;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** Human-friendly persistent delivery status tag (never exposes raw internal error codes). */
export function formatMobileMessageDeliveryBadge(
  deliveryState: "pending" | "sent" | "failed" | "unverified" | undefined,
  statusTag?: string,
): { tone: "warn" | "error"; label: string } | null {
  if (deliveryState === "unverified") {
    return { tone: "warn", label: "发送状态待核实 · 请核对原渠道" };
  }
  if (deliveryState === "failed") {
    if (statusTag === "生成失败") return { tone: "error", label: "生成失败" };
    return { tone: "error", label: "未能送达 · 请稍后重试" };
  }
  return null;
}

/** Upserts a single updated `SocialPhoneThread` into the cached thread list cleanly, preserving resolved avatars. */
export function upsertSocialPhoneThread(
  prev: readonly SocialPhoneThread[],
  updated: SocialPhoneThread | null | undefined,
): SocialPhoneThread[] {
  if (!updated) return [...prev];
  const existing = prev.find((t) => t.id === updated.id);
  if (!existing) return [updated, ...prev];
  const merged: SocialPhoneThread = {
    ...updated,
    ...(!updated.accountAvatarUrl && existing.accountAvatarUrl ? { accountAvatarUrl: existing.accountAvatarUrl } : {}),
    ...(!updated.groupAvatarUrl && existing.groupAvatarUrl ? { groupAvatarUrl: existing.groupAvatarUrl } : {}),
  };
  return prev.map((t) => (t.id === updated.id ? merged : t));
}

export async function fetchMobilePhoneHistory(
  origin: SocialPhoneThread, before: string, generationUid: string | undefined, server: string | null | undefined,
  token: string | null, fetchImpl: typeof fetch = globalThis.fetch,
) {
  const base = normalizeActionBaseUrl(server);
  if (!base || !token) throw new Error("手机未连接");
  return readPhoneHistoryPage(origin, before, generationUid, async suffix => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SOCIAL_PHONE_ACTION_TIMEOUT_MS);
    try {
      const res = await fetchImpl(base + SOCIAL_PHONE_ACTION_PREFIX + suffix, {
        method: "GET", signal: controller.signal, cache: "no-store", redirect: "error",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error("历史消息加载失败");
      return await res.json();
    } finally { clearTimeout(timer); }
  });
}

/** Marks a remote social-phone thread read (`POST .../threads/:threadId/read`) while preserving takeover state. */
export async function markMobileSocialPhoneThreadRead(opts: {
  server: string | null | undefined;
  token: string | null | undefined;
  threadId: string;
  messages: SocialPhoneThread["messages"];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ ok: boolean; thread?: SocialPhoneThread }> {
  const base = normalizeActionBaseUrl(opts.server);
  const token = opts.token?.trim() ?? "";
  const cleanId = opts.threadId.trim();
  if (!base || !token || !cleanId) return { ok: false };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? SOCIAL_PHONE_ACTION_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  try {
    const res = await fetchFn(`${base}${SOCIAL_PHONE_ACTION_PREFIX}/threads/${encodeURIComponent(cleanId)}/read`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ visibleMessageIds: visiblePhoneMessageIds(opts.messages) }),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; thread?: SocialPhoneThread } | null;
    if (!res.ok) return { ok: false };
    return { ok: true, ...(body?.thread ? { thread: body.thread } : {}) };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/** Sets or releases manual takeover (`POST .../threads/:threadId/takeover`) so users can hand back auto-reply. */
export async function setMobileSocialPhoneThreadTakeover(opts: {
  server: string | null | undefined;
  token: string | null | undefined;
  threadId: string;
  takenOver: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ ok: boolean; thread?: SocialPhoneThread; error?: string }> {
  const base = normalizeActionBaseUrl(opts.server);
  const token = opts.token?.trim() ?? "";
  const cleanId = opts.threadId.trim();
  if (!base || !token || !cleanId) return { ok: false, error: "当前未连接服务器，无法更新接管状态" };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? SOCIAL_PHONE_ACTION_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  try {
    const res = await fetchFn(`${base}${SOCIAL_PHONE_ACTION_PREFIX}/threads/${encodeURIComponent(cleanId)}/takeover`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ takenOver: opts.takenOver }),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; thread?: SocialPhoneThread; error?: string | { message?: string } } | null;
    if (!res.ok) {
      const msg = typeof body?.error === "string" ? body.error : typeof body?.error === "object" && body?.error?.message ? body.error.message : `更新接管状态失败（HTTP ${res.status}）`;
      return { ok: false, error: msg };
    }
    return { ok: true, ...(body?.thread ? { thread: body.thread } : {}) };
  } catch {
    return { ok: false, error: "网络异常，未能更新接管状态" };
  } finally {
    clearTimeout(timer);
  }
}
