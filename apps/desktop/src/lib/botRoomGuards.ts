/**
 * Pure guards, normalizers, error classifiers, request-ID entropy, and layout/binding helpers
 * shared by `botCollaborationClient.ts` (zero store side-effects).
 */
import {
  ASSISTANT_ATTACHMENT_LIMITS, botModelToChat, isBotTurnFailureCode, type AssistantImageUploadInput, type AssistantItemAttachment, type BotChatModel,
  ASSISTANT_NEEDS_YOU_PATH, BOT_HANDOFFS_API_PREFIX, BOT_PRESET_TEMPLATES as PROTOCOL_BOT_PRESET_TEMPLATES,
  BOT_ROLE_KINDS, BOT_ROOMS_API_PREFIX, PROJECT_BOT_DEFAULT_COLORS, checkBotRoomMemberReceipt,
  type Agent, type BotHandoffRecord, type BotRoleKind, type BotRoomMessage as ProtocolBotRoomMessage,
  type BotRoomRecord as ProtocolBotRoomRecord, type BotRoomReplyMode, type BotTemplateId, type Device,
  type NeedsYouItem as ProtocolNeedsYouItem, type NeedsYouOverview, type NeedsYouSource, type NeedsYouUrgency, type SpaceInfo,
} from "@herdr-pocket/protocol";
import type { ExtendedProjectBotRecord } from "./projectBotClient";
import { agentSpace } from "./store";

export const NEEDS_YOU_API_PATH = ASSISTANT_NEEDS_YOU_PATH;
export const BOT_ROOMS_API_PATH = BOT_ROOMS_API_PREFIX;
export const BOT_HANDOFFS_API_PATH = BOT_HANDOFFS_API_PREFIX;
/** Polling cadence while a multi-bot room has queued/running async handoff replies. */
export const BOT_ROOM_POLL_INTERVAL_MS = 1_500;
/** Upper bound on poll cycles per turn so stalled handoffs cannot poll indefinitely. */
export const BOT_ROOM_POLL_MAX_CYCLES = 20;
export const BOT_COLLAB_API_TIMEOUT_MS = 12_000;
export { ASSISTANT_NEEDS_YOU_PATH, BOT_HANDOFFS_API_PREFIX, BOT_ROLE_KINDS, BOT_ROOMS_API_PREFIX };
export type { BotHandoffRecord, BotRoleKind, BotRoomReplyMode, BotTemplateId, NeedsYouOverview, NeedsYouSource, NeedsYouUrgency };

const POPOVER_VIEWPORT_MARGIN_PX = 8;
/** Horizontal viewport gutter shared with CSS `min(476px, calc(100vw - 24px))`. */
export const POPOVER_WIDTH_GUTTER_PX = 24;
const POPOVER_ANCHOR_GAP_PX = 8;
/** Relay direct-message `requestId` maximum length contract. */
const REQUEST_ID_MAX_LEN = 128;
const TEMPLATE_COLORS: Record<BotTemplateId, string> = {
  project_pm: PROJECT_BOT_DEFAULT_COLORS[0], code_reviewer: PROJECT_BOT_DEFAULT_COLORS[3],
  deep_researcher: PROJECT_BOT_DEFAULT_COLORS[4], ops_watcher: PROJECT_BOT_DEFAULT_COLORS[2],
};

export interface BotPresetTemplate {
  id: BotTemplateId; label: string; roleKind: BotRoleKind; description: string;
  specialty: string; skills: readonly string[]; color: string; soulSummary: string;
}
export const BOT_PRESET_TEMPLATES: readonly BotPresetTemplate[] = PROTOCOL_BOT_PRESET_TEMPLATES.map((tpl) => ({
  id: tpl.id, label: tpl.label, roleKind: tpl.roleKind, description: tpl.description,
  specialty: tpl.specialty, skills: tpl.skills, color: TEMPLATE_COLORS[tpl.id], soulSummary: tpl.description,
}));
export const BOT_ROLE_KIND_LABELS: Record<string, string> = {
  project: "项目推进", pm: "项目推进", reviewer: "代码审查", specialist: "调研分析", researcher: "调研分析", ops: "日常巡检",
};
export const BOT_REPLY_MODE_OPTIONS: ReadonlyArray<{ value: BotRoomReplyMode; label: string }> = [
  { value: "lead", label: "主助理主导" }, { value: "all", label: "全员回复" }, { value: "mentions", label: "仅 @ 触发" },
];
export const NEEDS_YOU_SOURCE_LABELS: Record<NeedsYouSource, string> = {
  agent_blocked: "等待输入", approval: "待审批", bot_decision: "助理请示", handoff: "协作交接", schedule: "定时提醒",
};
export const NEEDS_YOU_DEFAULT_ACTIONS: Record<NeedsYouSource, string> = {
  agent_blocked: "打开会话", approval: "查看审批", bot_decision: "去决定", handoff: "查看转交", schedule: "查看结果",
};

export type BotRoomKind = "group" | "direct";
export type BotRoomRunStatus = "sent" | "answered" | "failed" | "stopped" | "unverified";
export const BOT_ROOM_BUSY_MESSAGE = "该助理正在回复上一条消息，请稍候或先点停止";
export const BOT_ROOM_CONFLICT_MESSAGE = "请求标识冲突，请刷新或重新发送";

export class BotRoomBusyError extends Error {
  readonly code = "busy" as const;
  readonly httpStatus = 409 as const;
  readonly activeRunId?: string;
  constructor(activeRunId?: string, message = BOT_ROOM_BUSY_MESSAGE) {
    super(message);
    this.name = "BotRoomBusyError";
    if (activeRunId) this.activeRunId = activeRunId;
  }
}

export type BotRoomHttpError = Error & { code: string; httpStatus: number };

export function createBotRoomHttpError(httpStatus: number, code: string, message: string): BotRoomHttpError {
  return Object.assign(new Error(message), { code, httpStatus });
}

export function isBotRoomBusyError(err: unknown): err is BotRoomBusyError {
  if (err instanceof BotRoomBusyError) return true;
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; activeRunId?: unknown };
  return rec.code === "busy" || (typeof rec.activeRunId === "string" && rec.activeRunId.trim().length > 0);
}

export const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
export const nonEmpty = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
export const finiteNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function parseBotRoom409Body(
  json: unknown,
): { isBusy: true; activeRunId?: string } | { isBusy: false; code: string; message: string } {
  const rec = asRecord(json);
  const errObj = asRecord(rec?.error);
  const activeRunId = nonEmpty(rec?.activeRunId) || nonEmpty(errObj?.activeRunId) || undefined;
  const isBusy = rec?.error === "busy" || errObj?.code === "busy" || Boolean(activeRunId);
  if (isBusy) return { isBusy: true, ...(activeRunId ? { activeRunId } : {}) };
  const code = nonEmpty(errObj?.code) || "conflict";
  const message = nonEmpty(errObj?.message) || nonEmpty(rec?.error) || BOT_ROOM_CONFLICT_MESSAGE;
  return { isBusy: false, code, message };
}

export function isConfirmedHttpNotFound(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { httpStatus?: unknown; status?: unknown };
  return rec.httpStatus === 404 || rec.status === 404;
}

function randomEntropyToken(len: number): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) {
      const clean = uuid.replace(/[^A-Za-z0-9]/g, "");
      if (clean.length >= len) return clean.slice(0, len);
    }
  } catch { /* fallback below */ }
  try {
    if (globalThis.crypto?.getRandomValues) {
      const bytes = new Uint8Array(Math.ceil(len / 2));
      globalThis.crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, len);
    }
  } catch { /* fallback below */ }
  let out = "";
  while (out.length < len) {
    out += `${Math.random().toString(36).slice(2)}00000000`.replace(/[^A-Za-z0-9]/g, "");
  }
  return out.slice(0, len);
}

const CLIENT_INSTANCE_ENTROPY = randomEntropyToken(8);
let roomMessageReqSeq = 0;

/** High-entropy cross-client collision-free request ID conforming to `/^[A-Za-z0-9][A-Za-z0-9:._-]*$/` (<= 128 chars). */
export function createBotRoomMessageRequestId(roomId: string): string {
  const safeRoom = roomId.replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 24) || "room";
  const raw = `req-${safeRoom}-${Date.now().toString(36)}-${(++roomMessageReqSeq).toString(36)}-${CLIENT_INSTANCE_ENTROPY}-${randomEntropyToken(16)}`;
  return raw.slice(0, REQUEST_ID_MAX_LEN);
}

export interface NeedsYouItem extends ProtocolNeedsYouItem { projectId?: string; updatedAt: number; botName?: string; botColor?: string; }
export interface NeedsYouSnapshot extends NeedsYouOverview { items: NeedsYouItem[]; }
export interface BotRoomMessage extends Omit<ProtocolBotRoomMessage, "sequence"> {
  id: string; sequence: number; senderType: "user" | "bot" | "system"; senderId: string; senderName: string; mentions?: string[];
  /** Device-only failed draft. Never accepted from the network or included in history cursors. */
  localDraftFailure?: true;
  replyToMessageId?: string; runStatus?: BotRoomRunStatus; failureReason?: string;
}
export interface BotRoomRecord extends Omit<ProtocolBotRoomRecord, "leadBotId" | "sequence" | "stoppedThroughSequence"> {
  leadBotId: string | null; kind?: BotRoomKind; directBotId?: string; sequence?: number; stoppedThroughSequence?: number; runRevision?: number; busy?: boolean;
  hasMoreMessages?: boolean; nextBeforeSequence?: number; nextAfterSequence?: number; messages: BotRoomMessage[];
}

/** Only an explicit, matching user receipt can consume an editor revision.
 * A 2xx room snapshot, an unrelated reply or a different attachment is not an ACK. */
export function checkBotDraftReceipt(roomId: string, text: string, requestId: string | undefined, raw: unknown,
  memberIds?: string[], images: AssistantImageUploadInput[] = []) {
  const m = asRecord(raw);
  if (memberIds) checkBotRoomMemberReceipt(roomId, text, memberIds, raw);
  const files = Array.isArray(m?.attachments) ? m.attachments : [];
  if (!m || !nonEmpty(m.messageId) || m.roomId !== roomId || m.role !== "user" || m.text !== text.trim() ||
      (m.requestId != null && m.requestId !== requestId) || files.length !== images.length ||
      images.some((image, i) => {
        const file = asRecord(files[i]);
        return !file || file.kind !== "image" || file.mime !== image.mime || (image.name && file.name !== image.name);
      })) throw createBotRoomHttpError(502, "missing_ack", "未收到匹配的消息回执，草稿已保留。");
}
export interface BotCollaborationState {
  needsYou: NeedsYouSnapshot | null; needsYouLoading: boolean; rooms: BotRoomRecord[];
  roomsLoading: boolean; roomsSupported: boolean; activeRoomId: string | null; webActiveRoomId: string | null;
  panelOpen: boolean; panelBotId: string | null; panelTab: "overview" | "rooms"; error: string | null;
}

export function isValidBotReplyMode(v: unknown): v is BotRoomReplyMode { return v === "lead" || v === "all" || v === "mentions"; }
/** Room metadata is for display only. Strip unknown fields (including provider secrets)
 * and never turn a malformed explicit target into an implicit main-model selection. */
export function normalizeRoomModel(raw: unknown): BotChatModel | undefined {
  const rec = asRecord(raw);
  if (!rec || typeof rec.executionMode !== "string" || typeof rec.enabled !== "boolean") return;
  try { return botModelToChat(rec); } catch { return; }
}

/** Only the local mock composer may supply an inline preview. */
export function localBotPreviews(roomId: string, images: AssistantImageUploadInput[]): AssistantItemAttachment[] {
  return images.map(image => ({
    id: createBotRoomMessageRequestId(roomId), kind: "image", name: image.name, mime: image.mime,
    size: atob(image.data.split(",").at(-1)!).length,
    previewUrl: image.data.startsWith("data:") ? image.data : "data:" + image.mime + ";base64," + image.data,
  }));
}

export function normalizeRoomExtras(raw: Record<string, unknown>, role: BotRoomMessage["role"]) {
  if (role === "system" && isBotTurnFailureCode(raw.failureCode)) return { failureCode: raw.failureCode };
  if (role === "bot" && raw.step === "read_project_progress") return { step: raw.step as "read_project_progress" };
  if (role !== "user" || !Array.isArray(raw.attachments)) return {};
  const attachments: AssistantItemAttachment[] = [];
  const limits = ASSISTANT_ATTACHMENT_LIMITS;
  for (const item of raw.attachments.slice(0, limits.maxImages)) {
    const image = asRecord(item);
    if (!image || image.kind !== "image") continue;
    const id = nonEmpty(image.id), mime = nonEmpty(image.mime), name = nonEmpty(image.name);
    const size = finiteNum(image.size), width = finiteNum(image.width), height = finiteNum(image.height);
    if (!/^[\w-]+$/u.test(id) || !limits.allowedImageMimes.some(m => m === mime)
        || !name || name.length > limits.maxNameChars || !size || !Number.isSafeInteger(size) || size <= 0 || size > limits.maxImageBytes) continue;
    // The authenticated topic supplies its own image loader. A payload cannot provide a URL.
    attachments.push({ id, kind: "image", mime, name, size, ...(width && height && width > 0 && height > 0 ? { width, height } : {}) });
  }
  return attachments.length ? { attachments } : {};
}

export function normalizeBotRoomKind(v: unknown): BotRoomKind | undefined { return v === "direct" || v === "group" ? v : undefined; }
export function normalizeBotRoomRunStatus(v: unknown): BotRoomRunStatus | undefined {
  return v === "sent" || v === "answered" || v === "failed" || v === "stopped" || v === "unverified" ? v : undefined;
}
export function normalizeNeedsYouSource(raw: unknown, fallback?: { botId?: string; agentKey?: string }): NeedsYouSource {
  if (raw === "agent_blocked" || raw === "approval" || raw === "bot_decision" || raw === "handoff" || raw === "schedule") return raw;
  if (raw === "agent" || raw === "blocked_agent") return "agent_blocked";
  if (raw === "project_bot" || raw === "project_bot_item") return "bot_decision";
  if (raw === "assistant" || raw === "pending_action") return "approval";
  return fallback?.botId ? "bot_decision" : fallback?.agentKey ? "agent_blocked" : "approval";
}
export function isBotRoomStopped(room: { sequence?: number; stoppedThroughSequence?: number } | null | undefined): boolean {
  if (!room) return false;
  const seq = finiteNum(room.sequence) ?? 0;
  const stopped = finiteNum(room.stoppedThroughSequence) ?? 0;
  return stopped > 0 && stopped >= seq;
}

/** Relay rejects client-supplied identity/sequence fields on room message POST. */
export function buildBotRoomMessagePayload(text: string, requestId?: string): { text: string; requestId?: string } {
  const cleanReq = nonEmpty(requestId);
  return cleanReq ? { text, requestId: cleanReq } : { text };
}

export function computeAnchoredPopoverBox(
  anchor: { left: number; top: number; bottom: number; width: number }, preferredWidth: number,
  viewportW = typeof window !== "undefined" ? window.innerWidth : 1280,
  viewportH = typeof window !== "undefined" ? window.innerHeight : 800,
): { left: number; bottom: number; maxWidth: number } {
  const viewportCap = Math.max(0, viewportW - POPOVER_VIEWPORT_MARGIN_PX * 2);
  const gutterAvail = Math.max(0, viewportW - POPOVER_WIDTH_GUTTER_PX);
  const minFloor = Math.min(preferredWidth, 220, viewportCap);
  const maxWidth = Math.min(preferredWidth, Math.max(minFloor, gutterAvail));
  const clampedLeft = Math.max(POPOVER_VIEWPORT_MARGIN_PX, Math.min(anchor.left, viewportW - maxWidth - POPOVER_VIEWPORT_MARGIN_PX));
  const bottomFromAnchor = viewportH - anchor.top + POPOVER_ANCHOR_GAP_PX;
  const clampedBottom = Math.max(POPOVER_VIEWPORT_MARGIN_PX, Math.min(bottomFromAnchor, Math.max(POPOVER_VIEWPORT_MARGIN_PX, viewportH - 120)));
  return {
    left: Number(clampedLeft.toFixed(2)),
    bottom: Number(clampedBottom.toFixed(2)),
    maxWidth: Number(maxWidth.toFixed(2)),
  };
}

export function normalizeNeedsYouSnapshot(raw: unknown): NeedsYouSnapshot | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const items: NeedsYouItem[] = [];
  for (const entry of Array.isArray(rec.items) ? rec.items : []) {
    const obj = asRecord(entry);
    if (!obj) continue;
    const id = nonEmpty(obj.id);
    const title = nonEmpty(obj.title);
    if (!id && !title) continue;
    const botId = nonEmpty(obj.botId) || nonEmpty(obj.projectId) || undefined;
    const agentKey = nonEmpty(obj.agentKey) || undefined;
    const source = normalizeNeedsYouSource(obj.source ?? obj.kind, { botId, agentKey });
    const createdAt = finiteNum(obj.createdAt) ?? finiteNum(obj.updatedAt) ?? finiteNum(obj.ts) ?? Date.now();
    items.push({
      id: id || `${source}:${title}`, urgency: obj.urgency === "today" ? "today" : "now", source,
      title: title || "待确认事项", summary: typeof obj.summary === "string" ? obj.summary : typeof obj.subtitle === "string" ? obj.subtitle : "",
      createdAt, updatedAt: createdAt,
      ...(nonEmpty(obj.deviceId) ? { deviceId: nonEmpty(obj.deviceId) } : {}),
      ...(nonEmpty(obj.spaceId) ? { spaceId: nonEmpty(obj.spaceId) } : {}),
      ...(nonEmpty(obj.spaceName) ? { spaceName: nonEmpty(obj.spaceName) } : {}),
      ...(agentKey ? { agentKey } : {}), ...(botId ? { botId, projectId: botId } : {}),
      ...(nonEmpty(obj.itemId) ? { itemId: nonEmpty(obj.itemId) } : {}),
      ...(nonEmpty(obj.actionLabel) ? { actionLabel: nonEmpty(obj.actionLabel) } : {}),
      ...(nonEmpty(obj.botName) ? { botName: nonEmpty(obj.botName) } : {}),
      ...(nonEmpty(obj.botColor) ? { botColor: nonEmpty(obj.botColor) } : {}),
    });
  }
  const nowCount = finiteNum(rec.nowCount) ?? items.filter((it) => it.urgency === "now").length;
  const todayCount = finiteNum(rec.todayCount) ?? items.filter((it) => it.urgency === "today").length;
  return { generatedAt: finiteNum(rec.generatedAt) ?? Date.now(), nowCount: Math.max(0, Math.trunc(nowCount)), todayCount: Math.max(0, Math.trunc(todayCount)), items };
}

export function mergeRoomMessages(existing: readonly BotRoomMessage[], incoming: readonly BotRoomMessage[]): BotRoomMessage[] {
  const byId = new Map<string, BotRoomMessage>();
  for (const m of existing) byId.set(m.messageId || m.id, m);
  for (const m of incoming) byId.set(m.messageId || m.id, m);
  const rows = [...byId.values()];
  const receipts = new Set(rows.filter(m => !m.localDraftFailure && m.role === "user" && m.requestId).map(m => m.requestId));
  const list = rows.filter(m => !m.localDraftFailure || !receipts.has(m.requestId));
  return list.some((m) => m.sequence > 0)
    ? list.sort((a, b) => ((a.sequence || Number.MAX_SAFE_INTEGER) - (b.sequence || Number.MAX_SAFE_INTEGER)) || a.createdAt - b.createdAt)
    : list;
}

export function isRoomMetadataStale(
  prev: Pick<BotRoomRecord, "sequence" | "stoppedThroughSequence" | "runRevision"> | undefined,
  incoming: Pick<BotRoomRecord, "sequence" | "stoppedThroughSequence" | "runRevision">,
  reqSeq?: number,
  lastRecordedSeq = 0,
): boolean {
  if (!prev) return false;
  const prevSeq = finiteNum(prev.sequence) ?? 0;
  const incSeq = finiteNum(incoming.sequence) ?? 0;
  if (incSeq < prevSeq) return true;
  const prevStopped = finiteNum(prev.stoppedThroughSequence) ?? 0;
  const incStopped = finiteNum(incoming.stoppedThroughSequence) ?? 0;
  if (incStopped < prevStopped) return true;
  const prevRev = finiteNum(prev.runRevision) ?? 0;
  const incRev = finiteNum(incoming.runRevision) ?? 0;
  if (prev.runRevision !== undefined && incoming.runRevision !== undefined && incRev < prevRev) return true;
  if (incSeq === prevSeq && incStopped === prevStopped) {
    if (incRev > prevRev) return false;
    if (incRev < prevRev) return true;
    if (reqSeq !== undefined && reqSeq < lastRecordedSeq) return true;
  }
  return false;
}

export interface SpaceBindingChoice {
  value: string; label: string; group: string; badge?: string;
  deviceId?: string; spaceId?: string; spaceName?: string; repoPath: string; boundAgentKey?: string;
}
export const CUSTOM_SPACE_BINDING_VALUE = "__custom__";

export function buildSpaceBindingChoices(
  devices: Readonly<Record<string, Device>>, spacesByDevice: Readonly<Record<string, readonly SpaceInfo[]>>, agentsByDevice: Readonly<Record<string, readonly Agent[]>>,
): SpaceBindingChoice[] {
  const out: SpaceBindingChoice[] = [];
  const seen = new Set<string>();
  const hosts = Object.values(devices).filter((d) => d.kind === "host").sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  for (const host of hosts) {
    const group = host.online ? `${host.name}（在线）` : `${host.name}（离线）`;
    const hostAgents = agentsByDevice[host.id] ?? [];
    for (const sp of spacesByDevice[host.id] ?? []) {
      const spaceId = (sp.id || "").trim() || undefined;
      const spaceName = (sp.name || "").trim() || undefined;
      const repoPath = (sp.folder || "").trim();
      const val = `space:${host.id}:${spaceId || spaceName || "unnamed"}`;
      if ((!spaceId && !spaceName) || seen.has(val)) continue;
      seen.add(val);
      out.push({
        value: val,
        label: spaceName || repoPath || "未命名空间",
        group,
        badge: sp.terminals > 0 ? `${sp.terminals} 会话` : undefined,
        deviceId: host.id,
        ...(spaceId ? { spaceId } : {}),
        ...(spaceName ? { spaceName } : {}),
        repoPath,
      });
    }
    for (const a of hostAgents) {
      const key = (a.key || "").trim();
      const cwd = (a.cwd || "").trim();
      const spName = agentSpace(a);
      const val = `agent:${key}`;
      if (!key || !cwd || seen.has(val)) continue;
      seen.add(val);
      out.push({
        value: val,
        label: a.title || a.localId || cwd,
        group,
        badge: spName ? `指定会话 · ${spName}` : "指定会话",
        deviceId: host.id,
        ...(spName ? { spaceName: spName } : {}),
        repoPath: cwd,
        boundAgentKey: key,
      });
    }
  }
  out.push({ value: CUSTOM_SPACE_BINDING_VALUE, label: "手动输入本地路径", group: "其他方式", repoPath: "" });
  return out;
}

export function matchBotSpaceBindingChoice(
  bot: Pick<ExtendedProjectBotRecord, "deviceId" | "spaceId" | "repoPath" | "boundAgentKey">,
  choices: readonly SpaceBindingChoice[],
): SpaceBindingChoice | undefined {
  if (bot.boundAgentKey) {
    return choices.find((c) => c.boundAgentKey === bot.boundAgentKey);
  }
  if (bot.spaceId) {
    return choices.find((c) => !c.boundAgentKey && c.spaceId === bot.spaceId && (!bot.deviceId || c.deviceId === bot.deviceId));
  }
  if (bot.repoPath) {
    return choices.find((c) => !c.boundAgentKey && c.repoPath === bot.repoPath && (!bot.deviceId || c.deviceId === bot.deviceId));
  }
  return undefined;
}

export interface BotBindingPatchResult {
  repoPath?: string;
  deviceId?: string;
  spaceId?: string;
  spaceName?: string;
  boundAgentKey?: string;
}

export function buildBotBindingPatch(args: {
  mode: "create" | "update";
  choice: SpaceBindingChoice | null | undefined;
  repoPath: string;
  bindingChanged?: boolean;
}): BotBindingPatchResult {
  if (args.mode === "update" && !args.bindingChanged) return {};
  const isBound = Boolean(args.choice && args.choice.value !== CUSTOM_SPACE_BINDING_VALUE);
  const cleanPath = args.repoPath.trim();
  if (args.mode === "update") {
    return {
      repoPath: cleanPath,
      deviceId: isBound ? (args.choice?.deviceId ?? "") : "",
      spaceId: isBound ? (args.choice?.spaceId ?? "") : "",
      spaceName: isBound ? (args.choice?.spaceName ?? "") : "",
      boundAgentKey: isBound ? (args.choice?.boundAgentKey ?? "") : "",
    };
  }
  return {
    repoPath: cleanPath,
    ...(isBound && args.choice?.deviceId ? { deviceId: args.choice.deviceId } : {}),
    ...(isBound && args.choice?.spaceId ? { spaceId: args.choice.spaceId } : {}),
    ...(isBound && args.choice?.spaceName ? { spaceName: args.choice.spaceName } : {}),
    ...(isBound && args.choice?.boundAgentKey ? { boundAgentKey: args.choice.boundAgentKey } : {}),
  };
}

export function matchLiveAgentsForBot(bot: ExtendedProjectBotRecord, agentsByDevice: Readonly<Record<string, readonly Agent[]>>): Agent[] {
  const all = Object.values(agentsByDevice).flat();
  const normRepo = (bot.repoPath || "").trim().toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
  const matched: Agent[] = [];
  const seen = new Set<string>();
  const add = (a: Agent) => { if (!seen.has(a.key)) { seen.add(a.key); matched.push(a); } };
  if (bot.boundAgentKey) { const exact = all.find((a) => a.key === bot.boundAgentKey); if (exact) add(exact); }
  for (const a of all) {
    if (bot.deviceId && a.deviceId !== bot.deviceId) continue;
    const spName = agentSpace(a);
    if (bot.spaceName && spName && spName === bot.spaceName) { add(a); continue; }
    if (normRepo) {
      const cwd = (a.cwd || "").trim().toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
      if (cwd === normRepo || cwd.startsWith(`${normRepo}/`)) add(a);
    }
  }
  return matched;
}

export interface BotRoomListReconcileInput {
  prevRooms: readonly BotRoomRecord[];
  rawEntries: readonly unknown[];
  listReqSeq: number;
  groupFresh: boolean;
  directFresh: boolean;
  isDeleted: (roomId: string) => boolean;
  isDeletedAtOrAfter: (roomId: string, reqSeq: number) => boolean;
  hasGenChanged: (roomId: string) => boolean;
  isNewerThanList: (roomId: string, listReqSeq: number) => boolean;
  normalizeEntry: (raw: unknown) => BotRoomRecord | null;
  mergeEntry: (prev: BotRoomRecord | undefined, raw: unknown, reqSeq: number) => BotRoomRecord | null;
}

/**
 * Pure partitioned membership reconciler for `GET /v1/assistant/bot-rooms`.
 * Only updates partitions (`group` / `direct`) where `listReqSeq` is strictly newer than the last
 * applied list watermark for that partition; preserves any room proven alive by a newer detail,
 * open, send, or create watermark (`> listReqSeq`) and reports rooms cleanly removed by server.
 */
export function reconcileBotRoomListSnapshot(input: BotRoomListReconcileInput): {
  rooms: BotRoomRecord[];
  removedRoomIds: string[];
} {
  const prevById = new Map(input.prevRooms.map((r) => [r.roomId, r]));
  const returnedIds = new Set<string>();
  const mergedFromServer: BotRoomRecord[] = [];
  for (const entry of input.rawEntries) {
    const parsed = input.normalizeEntry(entry);
    if (!parsed || input.isDeleted(parsed.roomId) || input.isDeletedAtOrAfter(parsed.roomId, input.listReqSeq)) continue;
    const isDirect = parsed.kind === "direct";
    if ((isDirect && !input.directFresh) || (!isDirect && !input.groupFresh)) continue;
    returnedIds.add(parsed.roomId);
    const merged = input.hasGenChanged(parsed.roomId)
      ? (prevById.get(parsed.roomId) ?? null)
      : input.mergeEntry(prevById.get(parsed.roomId), entry, input.listReqSeq);
    if (merged) mergedFromServer.push(merged);
  }
  const preserved: BotRoomRecord[] = [];
  const removedRoomIds: string[] = [];
  for (const r of input.prevRooms) {
    if (returnedIds.has(r.roomId) || input.isDeleted(r.roomId)) continue;
    const isDirect = r.kind === "direct";
    if ((isDirect && !input.directFresh) || (!isDirect && !input.groupFresh)) {
      preserved.push(r);
      continue;
    }
    if (input.isNewerThanList(r.roomId, input.listReqSeq) || input.hasGenChanged(r.roomId)) {
      preserved.push(r);
      continue;
    }
    removedRoomIds.push(r.roomId);
  }
  return { rooms: [...preserved, ...mergedFromServer], removedRoomIds };
}
