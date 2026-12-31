import type { AssistantImageUploadInput, AssistantItemAttachment } from "./index.ts";
import type { CollabBotLinkedSpace } from "./collabBotSpaces.ts";
import { PROJECT_ID_RE, type ProjectBotRecord } from "./projectBot.ts";
export * from "./botRoomLive.ts";

/** Collaboration identifiers are scoped by the authenticated relay, never by display name. */
export const ASSISTANT_NEEDS_YOU_PATH = "/v1/assistant/needs-you";
export const BOT_ROOMS_API_PREFIX = "/v1/assistant/bot-rooms";
export const BOT_DIRECT_ROOM_PATH = BOT_ROOMS_API_PREFIX + "/direct";
export function botRoomRetryPath(roomId: string): string {
  return `${BOT_ROOMS_API_PREFIX}/${encodeURIComponent(roomId)}/retry`;
}
/** An older relay must reject a targeted send, not ignore its address and notify the lead. */
export function botRoomMemberMessagePath(roomId: string): string {
  return `${BOT_ROOMS_API_PREFIX}/${encodeURIComponent(roomId)}/member-messages`;
}

export type BotRoomTurnTarget = { createdAt: number } & ({ requestId: string } | { sequence: number });
export type BotRoomTurnResult = "prevented" | "stopped" | "settled";
export const BOT_ROOM_REQUEST_CANCELLED = "这次发送已取消，草稿已保留。";
export const BOT_ROOM_STOP_UNCONFIRMED = "未确认停止，请刷新会话后重试。";

/** A delayed stop is not permission to stop the next turn. An older Relay
 * must reject this path, not silently ignore the expected request or cursor. */
export function botRoomTurnStopPath(roomId: string) {
  return `${BOT_ROOMS_API_PREFIX}/${encodeURIComponent(roomId)}/turn/stop`;
}

export function botRoomTurnTarget(room: { createdAt?: number; sequence?: number }, requestId?: string): BotRoomTurnTarget {
  const { createdAt, sequence } = room;
  if (createdAt === undefined || !Number.isSafeInteger(createdAt)) throw new Error(BOT_ROOM_STOP_UNCONFIRMED);
  if (requestId) return { createdAt, requestId };
  if (!sequence || !Number.isSafeInteger(sequence)) throw new Error(BOT_ROOM_STOP_UNCONFIRMED);
  return { createdAt, sequence };
}

export function checkBotRoomTurnResult(roomId: string, target: BotRoomTurnTarget, data: unknown): BotRoomTurnResult {
  const ack = data as { ok?: boolean; result?: BotRoomTurnResult; room?: BotRoomRecord; requestId?: string; sequence?: number } | null;
  if (ack?.ok !== true || ack.room?.roomId !== roomId || ack.room.createdAt !== target.createdAt ||
      typeof ack.room.busy !== "boolean" || !["prevented", "stopped", "settled"].includes(ack.result ?? "") ||
      ("requestId" in target ? ack.requestId !== target.requestId : ack.sequence !== target.sequence || ack.result === "prevented")) {
    throw new Error(BOT_ROOM_STOP_UNCONFIRMED);
  }
  return ack.result!;
}

type DeleteProof = { ok?: unknown; deleted?: unknown; roomId?: unknown; error?: unknown; rooms?: unknown };
/** Never replay DELETE. A missing acknowledgement needs an independent, room-specific read;
 * ordinary lists may be filtered, stale or truncated and do not prove deletion. */
export async function confirmBotRoomDeletion(
  roomId: string, group: boolean, current: () => boolean,
  request: (path: string, method: "DELETE" | "GET") => Promise<unknown>,
): Promise<void> {
  if (!current()) return;
  const id = encodeURIComponent(roomId);
  const proven = (v: DeleteProof | null) => v?.ok === true && v.deleted === true && v.roomId === roomId && !v.error;
  let legacyGroup = false;
  try {
    const receipt = await request(`${BOT_ROOMS_API_PREFIX}/${id}`, "DELETE") as DeleteProof | null;
    if (proven(receipt)) return;
    // Older relays bind this exact two-field acknowledgement to the target URL.
    if (receipt?.ok === true && receipt.deleted === true && Object.keys(receipt).length === 2) return;
    legacyGroup = group && receipt?.ok === true && Object.keys(receipt).length === 1;
  } catch (cause) {
    const failure = cause as { code?: string; httpStatus?: number; status?: number } | null;
    const status = failure?.httpStatus ?? failure?.status;
    if (status === 401 || status === 403 || failure?.code === "room_switched") throw cause;
    legacyGroup = group && status === 404;
  }
  if (!current()) return;
  try {
    const path = legacyGroup ? BOT_ROOMS_API_PREFIX : `${BOT_ROOMS_API_PREFIX}?verifyDeleted=${id}`;
    const check = await request(path, "GET") as DeleteProof | null;
    if (proven(check)) return;
    // The original group-only API has no cursor and returns exactly { rooms }.
    if (legacyGroup && Array.isArray(check?.rooms) && Object.keys(check).length === 1 &&
        check.rooms.every(room => typeof room?.roomId === "string" && room.roomId.trim() &&
          room.roomId !== roomId && room.kind !== "direct" && !room.directBotId)) return;
  } catch { /* A failed lookup is not evidence of deletion. */ }
  if (current()) throw new Error("未确认删除，已保留会话和草稿。请刷新后再试。");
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
  bot: Pick<ProjectBotRecord, "projectId" | "name" | "avatarId" | "specialty" | "skills" | "linkedSpaces"> & BotExecutionFields;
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
  linkedSpaces?: CollabBotLinkedSpace[];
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
export const BOT_ROOM_MEMBER_ERROR = "点名成员已变更、重复或无法区分。草稿已保留，请重新点选。";
export const BOT_ROOM_MEMBER_UNSUPPORTED = "中继不支持按成员点名，或房间已失效。草稿已保留。";

/** Use a reserved, exact id in editable drafts. A renamed or reused label is never the address. */
export function appendBotRoomMention(text: string, projectId: string): string {
  return (text.trimEnd() ? text.trimEnd() + " " : "") + "@{" + projectId + "} ";
}

/** Match complete handles (longest first). Keep ambiguity distinct from no mention. */
export function botRoomMentionPlan(text: string, bots: readonly MentionTarget[], room = true) {
  const handles = new Map<string, Set<string>>();
  const members = new Set<string>();
  let invalid = false;
  for (const bot of bots) {
    if (members.has(bot.projectId)) invalid = true;
    members.add(bot.projectId);
    for (const label of [bot.name, bot.projectId]) {
      const handle = label.trim().toLowerCase();
      if (!handle || !bot.projectId) continue;
      const ids = handles.get(handle) ?? new Set<string>();
      handles.set(handle, ids.add(bot.projectId));
    }
  }
  const names = Array.from(handles.keys()).sort((a, b) => b.length - a.length);
  const result: Array<{projectId: string; index: number}> = [];
  const seenFreeText = new Set<string>();
  const seenPinned = new Set<string>();
  const word = /[\p{L}\p{N}_-]/u;
  for (const match of text.matchAll(/[@＠]/gu)) {
    const pos = match.index;
    const start = pos + match[0].length;
    if (room && text[start] === "{") {
      const id = text.slice(start + 1, start + 66).match(/^([^}]+)\}/)?.[1];
      if (!id || !PROJECT_ID_RE.test(id) || !members.has(id) || seenPinned.has(id)) invalid = true;
      else {
        seenPinned.add(id);
        result.push({ projectId: id, index: pos });
      }
      continue;
    }
    if (pos > 0 && /[a-z0-9_.+@\\-]/i.test(text[pos - 1]!)) continue;
    const name = names.find(n =>
      text.slice(start, start + n.length).toLowerCase() === n &&
      !word.test(text.slice(start + n.length, start + n.length + 2).match(/^./u)?.[0] ?? ""),
    );
    if (!name) {
      if (word.test(text.slice(start, start + 2))) invalid = true;
      continue;
    }
    const ids = handles.get(name)!;
    if (ids.size === 1) {
      for (const projectId of ids) {
        if (!seenFreeText.has(projectId) && !seenPinned.has(projectId)) {
          seenFreeText.add(projectId);
          result.push({ projectId, index: pos });
        }
      }
    }
    if (ids.size !== 1) invalid = true;
  }
  if (new Set(result.map(m => m.projectId)).size !== result.length) invalid = true;
  return { mentions: result, invalid };
}

/** The main assistant's legacy free-text extractor has no pinned room addresses. */
export function extractBotMentions(text: string, bots: readonly MentionTarget[]) {
  return botRoomMentionPlan(text, bots, false).mentions;
}

type RoomRoster = { kind?: string; directBotId?: string; replyMode?: string; memberBotIds: readonly string[] };
export const BOT_ROOM_MAX_TEXT = 8_000;
export const BOT_ROOM_MENTION_REQUIRED = "此群仅点名回复，请先点选一位成员。草稿已保留。";
export const BOT_ROOM_FULL_TEXT_UNSUPPORTED = "中继暂不支持完整发送这段长消息。草稿已保留，请升级中继或分段发送。";

/** Older relays clipped ordinary messages to 4k and mentions to an asymmetric window.
 * Only use their route when no part of the request can fall outside that window. */
export function botRoomComposerPath(roomId: string, text: string, room: RoomRoster | undefined, memberIds?: string[]): string {
  if (text.length > BOT_ROOM_MAX_TEXT) throw new Error("消息最多 8000 个字符（按 UTF-16 计）。草稿已保留，请分段发送。");
  if (/[\uD800-\uDFFF\0]/u.test(text)) throw new Error("消息含不完整字符。草稿已保留，请检查后再发送。");
  const base = BOT_ROOMS_API_PREFIX + "/" + encodeURIComponent(roomId);
  if (room?.kind !== "direct" && !room?.directBotId) {
    if (room?.replyMode === "mentions" && !memberIds?.length) throw new Error(BOT_ROOM_MENTION_REQUIRED);
    const safe = memberIds?.length ? BOT_MENTION_CONTEXT_BEFORE : BOT_MENTION_CONTEXT_BEFORE + BOT_MENTION_CONTEXT_AFTER;
    if (text.length > safe) return base + "/complete-messages";
  }
  return memberIds ? botRoomMemberMessagePath(roomId) : base + "/messages";
}
export function botRoomMemberIds(text: string, room: RoomRoster | undefined, bots: readonly MentionTarget[]): string[] | undefined {
  if (room?.kind === "direct" || room?.directBotId || !/[@＠]/u.test(text)) return;
  if (!room || new Set(room.memberBotIds).size !== room.memberBotIds.length) throw new Error(BOT_ROOM_MEMBER_ERROR);
  const members = bots.filter(bot => room.memberBotIds.includes(bot.projectId));
  const { mentions, invalid } = botRoomMentionPlan(text, members);
  if (invalid || (mentions.length && members.length !== room.memberBotIds.length)) throw new Error(BOT_ROOM_MEMBER_ERROR);
  return mentions.length ? mentions.map(m => m.projectId) : undefined;
}

export function sameBotRoomMembers(expected: readonly string[], actual: unknown): boolean {
  return Array.isArray(actual) && expected.length === actual.length && expected.every((id, i) => id === actual[i]);
}

export function checkBotRoomMemberReceipt(roomId: string, text: string, memberIds: string[], value: unknown): void {
  const message = value as Partial<BotRoomMessage> | undefined;
  if (!message || message.roomId !== roomId || message.role !== "user" || message.text !== text.trim() ||
      !sameBotRoomMembers(memberIds, message.mentions)) throw new Error("尚未确认点名对象，草稿已保留。");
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
