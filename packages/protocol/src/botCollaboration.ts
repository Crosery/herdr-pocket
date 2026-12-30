import type { AssistantImageUploadInput, AssistantItemAttachment } from "./index.ts";
import type { ProjectBotRecord } from "./projectBot.ts";
export * from "./botRoomLive.ts";

/** Collaboration identifiers are scoped by the authenticated relay, never by display name. */
export const ASSISTANT_NEEDS_YOU_PATH = "/v1/assistant/needs-you";
export const BOT_ROOMS_API_PREFIX = "/v1/assistant/bot-rooms";
export const BOT_DIRECT_ROOM_PATH = BOT_ROOMS_API_PREFIX + "/direct";
export function botRoomRetryPath(roomId: string): string {
  return `${BOT_ROOMS_API_PREFIX}/${encodeURIComponent(roomId)}/retry`;
}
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

/** Only references to configured transports cross the wire. No provider options or credentials. */
export const BOT_TURN_ERRORS = {
  disabled: "这位协作助理已停用，请先启用",
  budget: "这位助理已用完今日轮数，请调整预算或明天再试",
} as const;

/** Foreground receipts use these exact operation ids so a viewer can refresh its
 * cached roster on a committed change without parsing conversational copy. */
export const BOT_OWNER_OPERATIONS = ["collab_bot_list", "collab_bot_create", "collab_bot_update", "collab_bot_delete"] as const;
export type BotOwnerOperation = typeof BOT_OWNER_OPERATIONS[number];

export const BOT_EXECUTION_MODES = ["follow_main", "cloud", "acp"] as const;
export const BOT_THINKING_EFFORTS = ["default", "low", "medium", "high", "xhigh"] as const;
export const BOT_ALLOWED_TOOLS = ["read_project_progress"] as const;
export type BotThinkingEffort = typeof BOT_THINKING_EFFORTS[number];
export type BotAllowedTool = typeof BOT_ALLOWED_TOOLS[number];

export interface BotExecutionFields {
  executionMode?: typeof BOT_EXECUTION_MODES[number];
  providerId?: string;
  model?: string;
  thinkingEffort?: BotThinkingEffort;
  acpDeviceId?: string;
  acpHarness?: string;
  acpModel?: string;
  enabled?: boolean;
  /** Model turns per UTC day. Zero means unlimited; retries within one turn are not separate turns. */
  dailyTurnLimit?: number;
  /** Omission on a legacy record retains its one read-only capability. [] explicitly denies all tools. */
  allowedTools?: BotAllowedTool[];
}

export const BOT_EXECUTION_KEYS = [
  "executionMode", "providerId", "model", "thinkingEffort", "acpDeviceId", "acpHarness", "acpModel",
  "enabled", "dailyTurnLimit", "allowedTools",
] as const satisfies readonly (keyof BotExecutionFields)[];

export type BotChatModel = { thinkingEffort: BotThinkingEffort; enabled: boolean } & (
  | { executionMode: "follow_main" }
  | { executionMode: "cloud"; providerId: string; model: string }
  | { executionMode: "acp"; acpDeviceId: string; acpHarness: string; acpModel: string }
);

/** This projection is used for execution AND chat. Never persist another copy on a room. */
export function botModelToChat(source: BotExecutionFields): BotChatModel {
  if (source.enabled !== undefined && typeof source.enabled !== "boolean") throw new Error("请指定助理是否启用");
  const common = { thinkingEffort: source.thinkingEffort ?? "default", enabled: source.enabled !== false };
  if (!BOT_THINKING_EFFORTS.includes(common.thinkingEffort)) throw new Error("请选择有效的推理强度");
  switch (source.executionMode) {
    case undefined:
    case "follow_main": return { ...common, executionMode: "follow_main" };
    case "cloud": {
      const { providerId, model } = source;
      if (typeof providerId !== "string" || !providerId.trim() || typeof model !== "string" || !model.trim()) throw new Error("请选择服务商并指定云端模型");
      return { ...common, executionMode: "cloud", providerId, model };
    }
    case "acp": {
      const { acpDeviceId, acpHarness, acpModel } = source;
      if (typeof acpDeviceId !== "string" || !acpDeviceId.trim() || typeof acpHarness !== "string" || !acpHarness.trim() ||
        typeof acpModel !== "string" || !acpModel.trim()) throw new Error("请选择电脑、引擎和本地模型");
      return { ...common, executionMode: "acp", acpDeviceId, acpHarness, acpModel };
    }
    default: throw new Error("请选择有效的执行方式");
  }
}

/** A private profile is never included in project overviews, model lists or group messages. */
export interface CollabBotRoutine {
  id: string;
  prompt: string;
  /** Daily wall-clock time (HH:mm) in the owner's chosen IANA time zone. */
  time: string;
  timeZone: string;
  enabled: boolean;
}
export interface CollabBotProfile {
  /** Opaque write precondition, also changes when an id is re-used. */
  revision: string;
  soul: string;
  memory: string;
  notes: string;
  routines: CollabBotRoutine[];
}
export type CollabBotProfilePatch = Partial<Omit<CollabBotProfile, "revision">> & {
  revision: string;
  confirmForget?: boolean;
};
export interface CollabBotSettings {
  bot: Pick<ProjectBotRecord, "projectId" | "name" | "avatarId" | "specialty" | "skills"> & BotExecutionFields;
  profile: CollabBotProfile;
  chatModel: BotChatModel;
}
/** The ordinary conversation header must not load private memories or routine prompts. */
export type CollabBotHeader = Omit<CollabBotSettings, "profile"> & { profile: Pick<CollabBotProfile, "revision"> };
export function collabBotHeader({ bot, chatModel, profile }: CollabBotSettings): CollabBotHeader {
  return { bot, chatModel, profile: { revision: profile.revision } };
}
export type CollabBotChanges = Partial<Omit<CollabBotSettings["bot"], "projectId">> & CollabBotProfilePatch;

export const BOT_DAILY_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
/** Non-project roles are not granted a filesystem path by default. */
export const UNBOUND_BOT_REPO = "未关联项目";

export interface BotCollaborationFields extends BotExecutionFields {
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

export const BOT_TURN_FAILURE_CODES = [
  "empty_reply",
  "stopped",
  "rate_limited_429",
  "timeout",
  "auth",
  "denied",
  "unknown_model",
  "offline",
  "local_error",
  "cloud_error",
  "unverified",
] as const;
export type BotTurnFailureCode = (typeof BOT_TURN_FAILURE_CODES)[number];
export function isBotTurnFailureCode(value: unknown): value is BotTurnFailureCode {
  return typeof value === "string" && (BOT_TURN_FAILURE_CODES as readonly string[]).includes(value);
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
  failureCode?: BotTurnFailureCode;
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
  /** Direct-only projection, shared by all topics of this bot. */
  chatModel?: BotChatModel;
  /** Omitted on the original (default) topic. */
  topicName?: string;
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
  failureCode?: BotTurnFailureCode;
  failureReason?: string;
  /** Direct-only metadata; never embed image data or a remote URL in a room event. */
  attachments?: AssistantItemAttachment[];
  step?: BotAllowedTool;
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
export interface SendDirectBotRoomMessageRequest { text: string; requestId: string; images?: AssistantImageUploadInput[] }
export interface BotRoomRetryRequest { requestId: string; messageId: string; runId: string }
export interface BotRoomRetryResponse { room: BotRoomRecord; runId: string }
export interface CollabBotTopicList { header: CollabBotHeader; rooms: BotRoomRecord[] }
export interface CreateCollabTopicRequest { name: string }
export interface DeleteCollabBotRequest { confirmName: string; revision: string }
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
