export * from "./botRoomLive.ts";

/** Collaboration identifiers are scoped by the authenticated relay, never by display name. */
export const ASSISTANT_NEEDS_YOU_PATH = "/v1/assistant/needs-you";
export const BOT_ROOMS_API_PREFIX = "/v1/assistant/bot-rooms";
export const BOT_DIRECT_ROOM_PATH = BOT_ROOMS_API_PREFIX + "/direct";
export const BOT_HANDOFFS_API_PREFIX = "/v1/assistant/bot-handoffs";
export const BOT_ANSWER_PREFIX = "pbanswer:";
/** The first delegation is depth 1. Persist the ancestry before dispatching. */
export const BOT_HANDOFF_MAX_DEPTH = 3;
export const BOT_SPECIALTY_MAX_CHARS = 120;
export const BOT_ROLE_KINDS = ["project", "specialist", "reviewer", "ops"] as const;
export type BotRoleKind = typeof BOT_ROLE_KINDS[number];

/** Bundled collaboration assets only. These ids are not paths or remote URLs. */
export const BOT_AVATAR_IDS = [
  "xiaoyang-color", "xiaoyang-night", "kuro-cat", "shiba-dev", "fox-architect", "panda-ops",
  "bunny-pm", "owl-research", "otter-qa", "deer-design", "hamster-release", "penguin-sec",
  "corgi-frontend", "calico-writer", "redpanda-data", "alpaca-cloud", "husky-debug", "bear-mentor",
  "duck-helper", "koala-calm", "squirrel-fast", "dolphin-flow", "hedgehog-guard", "dragon-chief",
] as const;
export type BotAvatarId = typeof BOT_AVATAR_IDS[number];
export function isBotAvatarId(value: unknown): value is BotAvatarId {
  return typeof value === "string" && BOT_AVATAR_IDS.some(id => id === value);
}

export const BOT_PRESET_TEMPLATES = [
  { id: "project_pm", label: "项目推进", roleKind: "project", description: "把目标拆成可验收的任务，跟进进度并提醒你做决定。",
    specialty: "明确目标、分工和验收条件，跟进阻塞与交付。", skills: ["需求梳理", "进度跟踪", "验收"] },
  { id: "code_reviewer", label: "代码审查", roleKind: "reviewer", description: "检查改动，列出可复现的问题和缺少的测试。",
    specialty: "独立检查正确性、边界条件与回归风险。", skills: ["代码审查", "回归分析"] },
  { id: "deep_researcher", label: "调研分析", roleKind: "specialist", description: "核对资料和出处，比较方案并标明未证实的部分。",
    specialty: "交叉验证证据，区分观察、假设和结论。", skills: ["资料核实", "方案对比"] },
  { id: "ops_watcher", label: "日常巡检", roleKind: "ops", description: "检查服务和任务是否正常，汇总需要你处理的异常。",
    specialty: "整理运行指标、定位故障并核对恢复结果。", skills: ["运行巡检", "故障定位"] },
] as const;
export type BotTemplateId = typeof BOT_PRESET_TEMPLATES[number]["id"];

export interface BotCollaborationFields {
  avatarId?: string;
  deviceId?: string;
  spaceId?: string;
  spaceName?: string;
  roleKind?: BotRoleKind;
  specialty?: string;
  skills?: string[];
  handoffGrants?: string[];
  boundAgentKey?: string;
  templateId?: BotTemplateId;
}

export type NeedsYouUrgency = "now" | "today";
export type NeedsYouSource = "agent_blocked" | "approval" | "bot_decision" | "handoff" | "schedule";
export interface NeedsYouItem {
  id: string;
  urgency: NeedsYouUrgency;
  source: NeedsYouSource;
  title: string;
  summary: string;
  createdAt: number;
  deviceId?: string;
  spaceId?: string;
  spaceName?: string;
  agentKey?: string;
  botId?: string;
  itemId?: string;
  actionLabel?: string;
}
export interface NeedsYouOverview {
  generatedAt: number;
  nowCount: number;
  todayCount: number;
  items: NeedsYouItem[];
}

export type BotHandoffStatus = "queued" | "running" | "answered" | "failed" | "stopped" | "unverified";
export interface BotHandoffRequest {
  kind: "handoff" | "question";
  fromBotId: string;
  toBotId: string;
  text: string;
  roomId?: string;
  itemId?: string;
  parentRunId?: string;
  /** Informational: the server derives the actual depth from the stored parent. */
  depth?: number;
  requestId?: string;
}
export interface BotHandoffRecord extends BotHandoffRequest {
  runId: string;
  depth: number;
  status: BotHandoffStatus;
  sequence: number;
  answer?: string;
  error?: string;
  incidentKey?: string;
  createdAt: number;
  updatedAt: number;
}

export type BotRoomReplyMode = "lead" | "all" | "mentions";
export type BotRoomKind = "group" | "direct";
export type BotRoomRunStatus = "sent" | Exclude<BotHandoffStatus, "queued" | "running">;
export interface BotRoomRecord {
  roomId: string;
  /** Old rooms are always groups, including those with just one member. */
  kind?: BotRoomKind;
  directBotId?: string;
  /** Handoff state cursor independent of the message sequence. */
  runRevision?: number;
  name: string;
  memberBotIds: string[];
  leadBotId: string;
  replyMode: BotRoomReplyMode;
  sequence: number;
  stoppedThroughSequence: number;
  /** Server-observed outstanding handoffs, not a client-side "sending" flag. */
  busy?: boolean;
  createdAt: number;
  updatedAt: number;
}
export interface BotRoomMessage {
  messageId: string;
  roomId: string;
  sequence: number;
  role: "user" | "bot" | "system";
  /** Stable member ids derived by the relay from the submitted text. */
  mentions?: string[];
  botId?: string;
  runId?: string;
  requestId?: string;
  replyToMessageId?: string;
  runStatus?: BotRoomRunStatus;
  failureReason?: string;
  text: string;
  createdAt: number;
  incidentKey?: string;
}

export type BotRoomSummary = BotRoomRecord;
export interface BotRoomDetail extends BotRoomSummary {
  messages: BotRoomMessage[];
  hasMore: boolean;
  nextBeforeSequence?: number;
}
export interface OpenDirectBotRoomRequest { botId: string }
export interface OpenDirectBotRoomResponse { room: BotRoomDetail }
export interface SendDirectBotRoomMessageRequest { text: string; requestId: string }
export interface BotRoomBusyResponse { error: "busy"; activeRunId: string }

/** GET /:roomId/messages. Both directions use exclusive, non-contiguous message sequences. */
export interface BotRoomMessagePage {
  room: BotRoomRecord;
  messages: BotRoomMessage[];
  /** Ephemeral snapshots on latest/forward reads only. Never append to messages or unread counts. */
  liveReplies?: import("./botRoomLive.ts").BotRoomLiveReply[];
  hasMore: boolean;
  nextBeforeSequence?: number;
  nextAfterSequence?: number;
}

type MentionTarget = { projectId: string; name: string };
/** Match complete handles (longest first); an ambiguous display name is not an authorization. */
export function extractBotMentions(text: string, bots: readonly MentionTarget[]): Array<{projectId: string; index: number}> {
  const handles = new Map<string, Set<string>>();
  for (const bot of bots) {
    for (const label of [bot.name, bot.projectId]) {
      const handle = label.trim().toLowerCase();
      if (!handle || !bot.projectId) continue;
      const ids = handles.get(handle) ?? new Set<string>();
      handles.set(handle, ids.add(bot.projectId));
    }
  }
  const names = Array.from(handles.keys()).sort((a, b) => b.length - a.length);
  const result: Array<{projectId: string; index: number}> = [];
  const word = /[\p{L}\p{N}_-]/u;
  for (const match of text.matchAll(/[@＠]/gu)) {
    const pos = match.index;
    if (pos > 0 && /[a-z0-9_.+@\\-]/i.test(text[pos - 1]!)) continue;
    const start = pos + match[0].length;
    const name = names.find(n =>
      text.slice(start, start + n.length).toLowerCase() === n &&
      !word.test(text.slice(start + n.length, start + n.length + 2).match(/^./u)?.[0] ?? ""),
    );
    if (!name) continue;
    const ids = handles.get(name)!;
    if (ids.size === 1) for (const projectId of ids) result.push({ projectId, index: pos });
  }
  return result;
}

export function extractMentionedBotIds(text: string, bots: readonly MentionTarget[]): string[] {
  return Array.from(new Set(extractBotMentions(text, bots).map(m => m.projectId)));
}

/** Excerpt budgets are part of the room protocol. Measure UTF-16 offsets like String.indexOf. */
export const BOT_MENTION_CONTEXT_BEFORE = 1_000;
export const BOT_MENTION_CONTEXT_AFTER = 3_000;
export function sliceMentionContext(text: string, mention: string | number): string {
  const index = typeof mention === "string" ? (mention ? text.indexOf(mention) : -1) : mention;
  if (!Number.isSafeInteger(index) || index < 0 || index >= text.length) return "";
  let start = Math.max(0, index - BOT_MENTION_CONTEXT_BEFORE);
  let end = Math.min(text.length, index + BOT_MENTION_CONTEXT_AFTER);
  // Do not forward half of a surrogate pair when an excerpt crosses an emoji or other astral character.
  if (/[\uDC00-\uDFFF]/.test(text[start]!)) start++;
  if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return text.slice(start, end);
}
