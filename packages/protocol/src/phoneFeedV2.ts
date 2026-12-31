/**
 * Strongly-typed V2 Companion Phone activity feed projection (`PhoneFeedCardV2`).
 *
 * Enforces Gate 2 purification across every notice, live agent state, partner event,
 * and subscription item so raw `{"tool_calls":...` JSON, internal harness IDs, and
 * raw process lists can never reach the phone feed UI.
 */

import {
  cleanFeedTitle,
  humanizeAgentRuntimeDetail,
  isRawEngineLogSnippet,
  sanitizeAssistantNoticePayload,
  stripRawToolCallJson,
} from "./phoneFeedSanitizer.ts";
import type { PhoneWorkTarget, WorkEntry } from "./phoneWorkActivity.ts";

export type PhoneFeedKind =
  | "briefing"
  | "work_progress"
  | "work_alert"
  | "partner_event"
  | "subscription"
  | "owner_action";

export type PhoneFeedStatusTone =
  | "success"
  | "danger"
  | "active"
  | "warning"
  | "neutral"
  | "accent";

export type PhoneFeedActorIcon =
  | "assistant"
  | "project"
  | "partner"
  | "calendar"
  | "rss"
  | "alert";

export type PhoneFeedFilterId =
  | "all"
  | "alerts"
  | "progress"
  | "partners"
  | "subscriptions"
  | "mine";

export type PhoneFeedTimeBucket = "today" | "yesterday" | "earlier";

export interface PhoneFeedStatusChip {
  readonly label: string;
  readonly tone: PhoneFeedStatusTone;
  readonly pulse?: boolean;
}

export interface PhoneFeedActor {
  readonly name: string;
  readonly avatarSrc?: string;
  readonly iconKind: PhoneFeedActorIcon;
}

export interface PhoneFeedCardV2 {
  readonly id: string;
  readonly kind: PhoneFeedKind;
  readonly at?: number;
  readonly actor: PhoneFeedActor;
  readonly title: string;
  readonly summary: string;
  readonly fullText?: string;
  readonly statusChip: PhoneFeedStatusChip;
  readonly contextTags: readonly string[];
  readonly url?: string;
  readonly noticeId?: string;
  readonly taskId?: string;
  readonly incidentKey?: string;
  readonly acknowledged?: boolean;
  readonly target?: PhoneWorkTarget;
  readonly degraded?: boolean;
  readonly canConvertToTask: boolean;
  readonly partnerRoomId?: string;
  readonly feedItemRef?: { readonly feedId: string; readonly itemId: string };
}

export interface PhoneFeedPartnerEventInput {
  readonly id: string;
  readonly roomId: string;
  readonly peerName: string;
  readonly avatarSrc?: string;
  readonly title: string;
  readonly summary: string;
  readonly at: number;
  readonly isGroup?: boolean;
}

export interface PhoneFeedSubscriptionInput {
  readonly id: string;
  readonly feedId: string;
  readonly itemId: string;
  readonly sourceName: string;
  readonly title: string;
  readonly summary?: string;
  readonly url?: string;
  readonly publishedAt?: number;
  readonly importedTaskId?: string;
}

export interface PhoneFeedSectionV2 {
  readonly bucket: PhoneFeedTimeBucket;
  readonly label: string;
  readonly cards: readonly PhoneFeedCardV2[];
}

function splitContextTags(source: string, assistantName: string): string[] {
  const parts = source
    .split(" · ")
    .map((p) => p.trim())
    .filter((p) => Boolean(p) && p !== assistantName && !isRawEngineLogSnippet(p));
  return Array.from(new Set(parts)).slice(0, 2);
}

function classifyWorkEntry(entry: WorkEntry, degraded: boolean): {
  kind: PhoneFeedKind;
  chip: PhoneFeedStatusChip;
  iconKind: PhoneFeedActorIcon;
} {
  if (entry.category === "mine") {
    return {
      kind: "owner_action",
      chip: { label: entry.status || "我的操作", tone: "neutral" },
      iconKind: "project",
    };
  }
  if (degraded) {
    return {
      kind: "work_alert",
      chip: { label: "执行中断", tone: "warning" },
      iconKind: "calendar",
    };
  }
  const s = entry.status;
  if (s === "遇到错误") {
    return {
      kind: "work_alert",
      chip: { label: "需处理", tone: "danger" },
      iconKind: "alert",
    };
  }
  if (s === "等待处理") {
    return {
      kind: "work_alert",
      chip: { label: "待确认", tone: "warning" },
      iconKind: "alert",
    };
  }
  if (s === "子任务运行中" || s === "进行中") {
    return {
      kind: "work_progress",
      chip: { label: s === "子任务运行中" ? "协作运行中" : "进行中", tone: "active", pulse: true },
      iconKind: "project",
    };
  }
  if (s === "任务完成" || s === "本轮结束") {
    return {
      kind: "work_progress",
      chip: { label: "已完成", tone: "success" },
      iconKind: "project",
    };
  }
  if (s === "定时提醒" || entry.title.startsWith("日历任务")) {
    return {
      kind: "briefing",
      chip: { label: "定时简报", tone: "accent" },
      iconKind: "calendar",
    };
  }
  if (s === "助理已确认") {
    return {
      kind: "briefing",
      chip: { label: "已完成", tone: "success" },
      iconKind: "assistant",
    };
  }
  return {
    kind: "work_progress",
    chip: { label: s || "进展更新", tone: "neutral" },
    iconKind: "assistant",
  };
}

/** Projects a legacy `WorkEntry` through Gate 2 into a strictly purified `PhoneFeedCardV2`. */
export function projectWorkEntryToFeedCard(
  entry: WorkEntry,
  assistantName: string,
  assistantAvatarSrc?: string,
): PhoneFeedCardV2 {
  const cleanTitle = cleanFeedTitle(entry.title);
  const rawBody = entry.fullText || entry.detail || "";
  const isNotice = Boolean(entry.noticeId) || entry.title.startsWith("日历任务");

  let summary = "";
  let fullText: string | undefined;
  let degraded = Boolean(entry.degraded);

  if (isNotice) {
    const sanitized = sanitizeAssistantNoticePayload(rawBody, { taskTitle: cleanTitle });
    degraded = degraded || sanitized.degraded;
    const detailSanitized = sanitizeAssistantNoticePayload(entry.detail || rawBody, { taskTitle: cleanTitle });
    summary = detailSanitized.degraded ? sanitized.text : detailSanitized.text;
    fullText = sanitized.text;
  } else if (isRawEngineLogSnippet(entry.detail)) {
    const statusHint =
      entry.status === "遇到错误"
        ? { errored: true }
        : entry.status === "等待处理"
          ? { status: "blocked" }
          : entry.status === "子任务运行中"
            ? { status: "working", subagentsWorking: 1 }
            : entry.status === "进行中"
              ? { status: "working", hasProcesses: /进程/.test(entry.detail) }
              : { status: "done" };
    summary = humanizeAgentRuntimeDetail(statusHint);
    fullText = summary;
  } else {
    const strippedSummary = stripRawToolCallJson(entry.detail || "");
    const strippedFull = stripRawToolCallJson(rawBody);
    summary = strippedSummary.text || humanizeAgentRuntimeDetail({ status: entry.status === "进行中" ? "working" : "done" });
    fullText = strippedFull.text || summary;
    if (strippedSummary.strippedToolCall && !strippedSummary.text) degraded = true;
  }

  const { kind, chip, iconKind } = classifyWorkEntry(entry, degraded);
  const tags = splitContextTags(entry.source, assistantName);
  const actorName =
    iconKind === "assistant" || iconKind === "calendar"
      ? assistantName
      : tags[0] || entry.source || assistantName;

  return {
    id: entry.id,
    kind,
    at: entry.at,
    actor: {
      name: actorName,
      ...(iconKind === "assistant" && assistantAvatarSrc ? { avatarSrc: assistantAvatarSrc } : {}),
      iconKind,
    },
    title: cleanTitle,
    summary,
    fullText,
    statusChip: chip,
    contextTags: tags,
    noticeId: entry.noticeId,
    taskId: entry.taskId,
    incidentKey: entry.incidentKey,
    acknowledged: entry.acknowledged,
    target: entry.target,
    degraded,
    canConvertToTask: entry.category === "work",
  };
}

/** Projects a locally decrypted partner event into a `PhoneFeedCardV2`. */
export function projectPartnerEventToFeedCard(ev: PhoneFeedPartnerEventInput): PhoneFeedCardV2 {
  const cleanSummary = stripRawToolCallJson(ev.summary).text || "有新的加密对话消息";
  return {
    id: `partner:${ev.id}`,
    kind: "partner_event",
    at: ev.at,
    actor: {
      name: ev.peerName,
      ...(ev.avatarSrc ? { avatarSrc: ev.avatarSrc } : {}),
      iconKind: "partner",
    },
    title: cleanFeedTitle(ev.title || ev.peerName),
    summary: cleanSummary,
    fullText: cleanSummary,
    statusChip: { label: ev.isGroup ? "伙伴群" : "伙伴动态", tone: "accent" },
    contextTags: [ev.isGroup ? "加密群聊" : "端到端加密"],
    canConvertToTask: false,
    partnerRoomId: ev.roomId,
  };
}

/** Projects a subscription brief into a `PhoneFeedCardV2`. */
export function projectSubscriptionToFeedCard(sub: PhoneFeedSubscriptionInput): PhoneFeedCardV2 {
  const cleanSummary = stripRawToolCallJson(sub.summary ?? "").text || sub.sourceName;
  return {
    id: sub.id,
    kind: "subscription",
    at: sub.publishedAt,
    actor: {
      name: sub.sourceName || "订阅更新",
      iconKind: "rss",
    },
    title: cleanFeedTitle(sub.title),
    summary: cleanSummary,
    fullText: cleanSummary,
    statusChip: { label: "订阅", tone: "neutral" },
    contextTags: sub.sourceName ? [sub.sourceName] : [],
    url: sub.url,
    taskId: sub.importedTaskId,
    canConvertToTask: true,
    feedItemRef: { feedId: sub.feedId, itemId: sub.itemId },
  };
}

/** Filters `PhoneFeedCardV2` list according to the phone UI pill filter. */
export function filterPhoneFeedCards(
  cards: readonly PhoneFeedCardV2[],
  filter: PhoneFeedFilterId,
): PhoneFeedCardV2[] {
  switch (filter) {
    case "all":
      // High-signal default feed excludes passive owner navigation visits (`owner_action`).
      return cards.filter((c) => c.kind !== "owner_action");
    case "alerts":
      return cards.filter((c) => c.kind === "work_alert");
    case "progress":
      return cards.filter((c) => c.kind === "work_progress" || c.kind === "briefing");
    case "partners":
      return cards.filter((c) => c.kind === "partner_event");
    case "subscriptions":
      return cards.filter((c) => c.kind === "subscription");
    case "mine":
      return cards.filter((c) => c.kind === "owner_action");
  }
}

/** Groups sorted cards into deterministic sticky time sections (`今天` / `昨天` / `更早`). */
export function groupPhoneFeedByTime(
  cards: readonly PhoneFeedCardV2[],
  now: number = Date.now(),
): PhoneFeedSectionV2[] {
  const nowDate = new Date(now);
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;

  const buckets: Record<PhoneFeedTimeBucket, PhoneFeedCardV2[]> = {
    today: [],
    yesterday: [],
    earlier: [],
  };

  for (const card of cards) {
    const ts = card.at;
    if (typeof ts !== "number" || !Number.isFinite(ts) || ts < startOfYesterday) {
      buckets.earlier.push(card);
    } else if (ts >= startOfToday) {
      buckets.today.push(card);
    } else {
      buckets.yesterday.push(card);
    }
  }

  const order: ReadonlyArray<readonly [PhoneFeedTimeBucket, string]> = [
    ["today", "今天"],
    ["yesterday", "昨天"],
    ["earlier", "更早"],
  ];

  return order
    .filter(([key]) => buckets[key].length > 0)
    .map(([bucket, label]) => ({ bucket, label, cards: buckets[bucket] }));
}
