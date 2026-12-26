/**
 * Multi-bot collaboration client: unified `needs-you` feed, multi-bot rooms,
 * preset templates, Space/Host binding choices, and viewport-clamped popover geometry.
 * All internal API paths live exclusively in this module (never in JSX copy).
 */
import type { Agent, BotRoleKind, BotTemplateId, Device, SpaceInfo } from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { projectBotStore, type ExtendedProjectBotRecord } from "./projectBotClient";
import { getActiveToken, restRequest } from "./relay";
import { agentSpace, allAgents, createStore, liveStore, settingsStore } from "./store";

export const NEEDS_YOU_API_PATH = "/v1/assistant/needs-you";
export const BOT_ROOMS_API_PATH = "/v1/assistant/bot-rooms";
const BOT_COLLAB_API_TIMEOUT_MS = 12_000;
const POPOVER_VIEWPORT_MARGIN_PX = 8;
const POPOVER_ANCHOR_GAP_PX = 8;

export type BotRoomReplyMode = "lead" | "all" | "mentions";

export interface BotPresetTemplate { id: BotTemplateId; label: string; roleKind: BotRoleKind; specialty: string; color: string; soulSummary: string; }

export const BOT_PRESET_TEMPLATES: readonly BotPresetTemplate[] = [
  { id: "project_pm", label: "项目推进", roleKind: "project", specialty: "目标拆解、进度跟踪与关键节点拍板", color: "#E11D48", soulSummary: "围绕绑定的工作空间梳理目标与范围，持续跟踪阻塞并及时整理需要你确认的决策卡。" },
  { id: "code_reviewer", label: "代码审查", roleKind: "reviewer", specialty: "改动评审、边界排查与回归检查", color: "#2563EB", soulSummary: "重点关注改动范围、边界条件、契约一致性与测试覆盖，用简洁直白的语言给出改进建议。" },
  { id: "deep_researcher", label: "调研分析", roleKind: "specialist", specialty: "方案对比、资料归纳与风险评估", color: "#7C3AED", soulSummary: "针对技术选型与复杂问题收集事实依据，输出清晰利弊对比与条件推荐。" },
  { id: "ops_watcher", label: "日常巡检", roleKind: "ops", specialty: "会话状态巡查、构建健康与卡点汇总", color: "#059669", soulSummary: "定期巡检空间内活跃会话、异常报错与待处理事项，第一时间整理今日要点与卡点。" },
] as const;

export const BOT_ROLE_KIND_LABELS: Record<string, string> = { project: "项目推进", pm: "项目推进", reviewer: "代码审查", specialist: "调研分析", researcher: "调研分析", ops: "日常巡检" };
export const BOT_REPLY_MODE_OPTIONS: ReadonlyArray<{ value: BotRoomReplyMode; label: string }> = [
  { value: "lead", label: "主助理主导" },
  { value: "all", label: "全员回复" },
  { value: "mentions", label: "仅 @ 触发" },
];

export interface NeedsYouItem {
  id: string; source: "project_bot" | "agent" | "assistant"; urgency: "now" | "today";
  title: string; summary: string; projectId?: string; itemId?: string; agentKey?: string;
  deviceId?: string; botName?: string; botColor?: string; updatedAt: number;
}
export interface NeedsYouSnapshot { generatedAt: number; nowCount: number; todayCount: number; items: NeedsYouItem[]; }
export interface BotRoomMessage {
  id: string; roomId: string; senderType: "user" | "bot" | "system";
  senderId: string; senderName: string; text: string; mentions?: string[]; createdAt: number;
}
export interface BotRoomRecord {
  roomId: string; name: string; memberBotIds: string[]; leadBotId: string | null;
  replyMode: BotRoomReplyMode; busy?: boolean; messages: BotRoomMessage[]; createdAt: number; updatedAt: number;
}
export interface BotCollaborationState {
  needsYou: NeedsYouSnapshot | null; needsYouLoading: boolean; rooms: BotRoomRecord[];
  roomsLoading: boolean; roomsSupported: boolean; activeRoomId: string | null;
  panelOpen: boolean; panelBotId: string | null; panelTab: "overview" | "rooms"; error: string | null;
}

export const botCollaborationStore = createStore<BotCollaborationState>({
  needsYou: null, needsYouLoading: false, rooms: [], roomsLoading: false, roomsSupported: true,
  activeRoomId: null, panelOpen: false, panelBotId: null, panelTab: "overview", error: null,
});

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function isValidBotReplyMode(v: unknown): v is BotRoomReplyMode {
  return v === "lead" || v === "all" || v === "mentions";
}

export function computeAnchoredPopoverBox(
  anchor: { left: number; top: number; bottom: number; width: number },
  preferredWidth: number,
  viewportW = typeof window !== "undefined" ? window.innerWidth : 1280,
  viewportH = typeof window !== "undefined" ? window.innerHeight : 800,
): { left: number; bottom: number; maxWidth: number } {
  const maxWidth = Math.max(220, Math.min(preferredWidth, viewportW - POPOVER_VIEWPORT_MARGIN_PX * 2));
  const clampedLeft = Math.max(
    POPOVER_VIEWPORT_MARGIN_PX,
    Math.min(anchor.left, viewportW - maxWidth - POPOVER_VIEWPORT_MARGIN_PX),
  );
  const bottomFromAnchor = viewportH - anchor.top + POPOVER_ANCHOR_GAP_PX;
  const clampedBottom = Math.max(
    POPOVER_VIEWPORT_MARGIN_PX,
    Math.min(bottomFromAnchor, Math.max(POPOVER_VIEWPORT_MARGIN_PX, viewportH - 120)),
  );
  return { left: Math.round(clampedLeft), bottom: Math.round(clampedBottom), maxWidth: Math.round(maxWidth) };
}

export function normalizeNeedsYouSnapshot(raw: unknown): NeedsYouSnapshot | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const rawItems = Array.isArray(rec.items) ? rec.items : [];
  const items: NeedsYouItem[] = [];
  for (const entry of rawItems) {
    const obj = asRecord(entry);
    if (!obj) continue;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : "";
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    if (!id && !title) continue;
    const source = obj.source === "project_bot" || obj.source === "agent" || obj.source === "assistant"
      ? obj.source
      : typeof obj.projectId === "string" ? "project_bot" : typeof obj.agentKey === "string" ? "agent" : "assistant";
    items.push({
      id: id || `${source}:${title}`,
      source,
      urgency: obj.urgency === "today" ? "today" : "now",
      title: title || "待确认事项",
      summary: typeof obj.summary === "string" ? obj.summary : "",
      ...(typeof obj.projectId === "string" && obj.projectId.trim() ? { projectId: obj.projectId.trim() } : {}),
      ...(typeof obj.itemId === "string" && obj.itemId.trim() ? { itemId: obj.itemId.trim() } : {}),
      ...(typeof obj.agentKey === "string" && obj.agentKey.trim() ? { agentKey: obj.agentKey.trim() } : {}),
      ...(typeof obj.deviceId === "string" && obj.deviceId.trim() ? { deviceId: obj.deviceId.trim() } : {}),
      ...(typeof obj.botName === "string" && obj.botName.trim() ? { botName: obj.botName.trim() } : {}),
      ...(typeof obj.botColor === "string" && obj.botColor.trim() ? { botColor: obj.botColor.trim() } : {}),
      updatedAt: typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now(),
    });
  }
  return {
    generatedAt: typeof rec.generatedAt === "number" && Number.isFinite(rec.generatedAt) ? rec.generatedAt : Date.now(),
    nowCount: typeof rec.nowCount === "number" && Number.isFinite(rec.nowCount) ? Math.max(0, Math.trunc(rec.nowCount)) : items.filter((it) => it.urgency === "now").length,
    todayCount: typeof rec.todayCount === "number" && Number.isFinite(rec.todayCount) ? Math.max(0, Math.trunc(rec.todayCount)) : items.filter((it) => it.urgency === "today").length,
    items,
  };
}

export function normalizeBotRoomMessage(raw: unknown, fallbackRoomId: string): BotRoomMessage | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const text = typeof rec.text === "string" ? rec.text : "";
  if (!text.trim()) return null;
  const senderType = rec.senderType === "user" || rec.senderType === "bot" || rec.senderType === "system"
    ? rec.senderType
    : rec.role === "user" ? "user" : "bot";
  const createdAt = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
    ? rec.createdAt
    : typeof rec.ts === "number" && Number.isFinite(rec.ts) ? rec.ts : Date.now();
  return {
    id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `msg_${createdAt}_${Math.random().toString(36).slice(2, 7)}`,
    roomId: typeof rec.roomId === "string" && rec.roomId.trim() ? rec.roomId.trim() : fallbackRoomId,
    senderType,
    senderId: typeof rec.senderId === "string" ? rec.senderId : senderType,
    senderName: typeof rec.senderName === "string" && rec.senderName.trim() ? rec.senderName.trim() : senderType === "user" ? "我" : "协作助理",
    text,
    ...(Array.isArray(rec.mentions) ? { mentions: rec.mentions.filter((x): x is string => typeof x === "string") } : {}),
    createdAt,
  };
}

export function normalizeBotRoomRecord(raw: unknown): BotRoomRecord | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.roomId !== "string" || !rec.roomId.trim()) return null;
  const roomId = rec.roomId.trim();
  const memberBotIds = Array.isArray(rec.memberBotIds)
    ? rec.memberBotIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const leadBotId = typeof rec.leadBotId === "string" && rec.leadBotId.trim() ? rec.leadBotId.trim() : null;
  const replyMode: BotRoomReplyMode = isValidBotReplyMode(rec.replyMode) ? rec.replyMode : "lead";
  const messages = (Array.isArray(rec.messages) ? rec.messages : [])
    .map((m) => normalizeBotRoomMessage(m, roomId))
    .filter((m): m is BotRoomMessage => m !== null);
  return {
    roomId,
    name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "协作房间",
    memberBotIds,
    leadBotId,
    replyMode,
    ...(typeof rec.busy === "boolean" ? { busy: rec.busy } : {}),
    messages,
    createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
    updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now(),
  };
}

/** Graceful local fallback combining blocked agents + project bot `needs_you` items when relay is offline/404. */
export function buildLocalNeedsYouFallback(): NeedsYouSnapshot {
  const items: NeedsYouItem[] = [];
  for (const entry of projectBotStore.get().overview?.projects ?? []) {
    const pending = entry.latestNeedsYouItem;
    if (!pending) continue;
    items.push({
      id: `pb:${entry.bot.projectId}:${pending.itemId}`,
      source: "project_bot",
      urgency: "now",
      title: pending.title || `${entry.bot.name} 有待确认事项`,
      summary: pending.summary || "",
      projectId: entry.bot.projectId,
      itemId: pending.itemId,
      botName: entry.bot.name,
      botColor: entry.bot.color,
      updatedAt: pending.updatedAt || entry.latestUpdatedAt || Date.now(),
    });
  }
  for (const agent of allAgents(liveStore.get().agents)) {
    if (agent.status !== "blocked") continue;
    items.push({
      id: `agent:${agent.key}`,
      source: "agent",
      urgency: "now",
      title: agent.title || agent.localId || "等待处理的会话",
      summary: agent.where || agent.cwd || "终端正在等待你的输入或确认",
      agentKey: agent.key,
      deviceId: agent.deviceId,
      updatedAt: agent.statusSince || Date.now(),
    });
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    generatedAt: Date.now(),
    nowCount: items.filter((it) => it.urgency === "now").length,
    todayCount: items.filter((it) => it.urgency === "today").length,
    items,
  };
}

async function collabApi<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("尚未连接中继服务");
  const token = getActiveToken() ?? undefined;
  return restRequest<T>(server, path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    token,
    timeoutMs: init.timeoutMs ?? BOT_COLLAB_API_TIMEOUT_MS,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

export function openBotActivityPanel(botId?: string | null, tab: "overview" | "rooms" = "overview"): void {
  botCollaborationStore.set((prev) => ({
    ...prev,
    panelOpen: true,
    panelTab: tab,
    panelBotId: botId !== undefined ? botId : prev.panelBotId ?? projectBotStore.get().overview?.activeProjectId ?? null,
  }));
}

export function closeBotActivityPanel(): void {
  botCollaborationStore.set((prev) => ({ ...prev, panelOpen: false }));
}

export function setBotActivityPanelTab(tab: "overview" | "rooms"): void {
  botCollaborationStore.set((prev) => ({ ...prev, panelTab: tab }));
}

export async function loadNeedsYouSnapshot(): Promise<NeedsYouSnapshot> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const fallback = buildLocalNeedsYouFallback();
    botCollaborationStore.set((prev) => ({ ...prev, needsYou: fallback, needsYouLoading: false }));
    return fallback;
  }
  botCollaborationStore.set((prev) => ({ ...prev, needsYouLoading: true }));
  try {
    const raw = await collabApi<unknown>(NEEDS_YOU_API_PATH, { method: "GET" });
    const parsed = normalizeNeedsYouSnapshot(raw) ?? buildLocalNeedsYouFallback();
    botCollaborationStore.set((prev) => ({ ...prev, needsYou: parsed, needsYouLoading: false }));
    return parsed;
  } catch {
    const fallback = buildLocalNeedsYouFallback();
    botCollaborationStore.set((prev) => ({ ...prev, needsYou: fallback, needsYouLoading: false }));
    return fallback;
  }
}

export async function loadBotRooms(): Promise<BotRoomRecord[]> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return botCollaborationStore.get().rooms;
  botCollaborationStore.set((prev) => ({ ...prev, roomsLoading: true, error: null }));
  try {
    const raw = await collabApi<{ rooms?: unknown[] }>(BOT_ROOMS_API_PATH, { method: "GET" });
    const rooms = Array.isArray(raw?.rooms) ? raw.rooms.map(normalizeBotRoomRecord).filter((r): r is BotRoomRecord => r !== null) : [];
    botCollaborationStore.set((prev) => ({
      ...prev,
      rooms,
      roomsLoading: false,
      roomsSupported: true,
      activeRoomId: prev.activeRoomId && rooms.some((r) => r.roomId === prev.activeRoomId) ? prev.activeRoomId : rooms[0]?.roomId ?? null,
    }));
    return rooms;
  } catch (err) {
    const msg = (err as Error)?.message || "";
    const isNotFound = /\b404\b|not[_\s-]?found|unsupported/i.test(msg);
    botCollaborationStore.set((prev) => ({
      ...prev,
      roomsLoading: false,
      roomsSupported: isNotFound ? false : prev.roomsSupported,
      error: isNotFound ? null : msg || "加载协作房间失败",
    }));
    return botCollaborationStore.get().rooms;
  }
}

export async function createBotRoom(input: {
  name: string;
  memberBotIds: string[];
  leadBotId: string | null;
  replyMode: BotRoomReplyMode;
}): Promise<BotRoomRecord> {
  const res = await collabApi<{ room?: unknown }>(BOT_ROOMS_API_PATH, { method: "POST", body: input });
  const room = normalizeBotRoomRecord(res?.room);
  if (!room) throw new Error("创建协作房间返回数据异常");
  botCollaborationStore.set((prev) => ({
    ...prev,
    roomsSupported: true,
    rooms: [room, ...prev.rooms.filter((r) => r.roomId !== room.roomId)],
    activeRoomId: room.roomId,
    error: null,
  }));
  return room;
}

export async function deleteBotRoom(roomId: string): Promise<void> {
  await collabApi<{ ok?: boolean }>(`${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}`, { method: "DELETE" });
  botCollaborationStore.set((prev) => {
    const nextRooms = prev.rooms.filter((r) => r.roomId !== roomId);
    return { ...prev, rooms: nextRooms, activeRoomId: prev.activeRoomId === roomId ? (nextRooms[0]?.roomId ?? null) : prev.activeRoomId };
  });
}

export async function sendBotRoomMessage(roomId: string, text: string, mentions?: string[]): Promise<BotRoomRecord | null> {
  const res = await collabApi<{ room?: unknown; message?: unknown; messages?: unknown[] }>(
    `${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/messages`,
    { method: "POST", body: { text, ...(mentions && mentions.length > 0 ? { mentions } : {}) } },
  );
  const updatedRoom = normalizeBotRoomRecord(res?.room);
  if (updatedRoom) {
    botCollaborationStore.set((prev) => ({ ...prev, rooms: prev.rooms.map((r) => (r.roomId === roomId ? updatedRoom : r)) }));
    return updatedRoom;
  }
  const rawList = Array.isArray(res?.messages) ? res.messages : res?.message ? [res.message] : [];
  const appended = rawList.map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
  if (appended.length > 0) {
    botCollaborationStore.set((prev) => ({
      ...prev,
      rooms: prev.rooms.map((r) => {
        if (r.roomId !== roomId) return r;
        const ids = new Set(r.messages.map((m) => m.id));
        return { ...r, updatedAt: Date.now(), messages: [...r.messages, ...appended.filter((m) => !ids.has(m.id))] };
      }),
    }));
  }
  return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
}

export async function stopBotRoom(roomId: string): Promise<void> {
  const res = await collabApi<{ ok?: boolean; room?: unknown }>(`${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/stop`, { method: "POST", body: {} });
  const updatedRoom = normalizeBotRoomRecord(res?.room);
  botCollaborationStore.set((prev) => ({
    ...prev,
    rooms: prev.rooms.map((r) => (r.roomId === roomId ? (updatedRoom ?? { ...r, busy: false, updatedAt: Date.now() }) : r)),
  }));
}

export interface SpaceBindingChoice {
  value: string;
  label: string;
  group: string;
  badge?: string;
  deviceId?: string;
  spaceId?: string;
  spaceName?: string;
  repoPath: string;
  boundAgentKey?: string;
}

export const CUSTOM_SPACE_BINDING_VALUE = "__custom__";

export function buildSpaceBindingChoices(
  devices: Readonly<Record<string, Device>>,
  spacesByDevice: Readonly<Record<string, readonly SpaceInfo[]>>,
  agentsByDevice: Readonly<Record<string, readonly Agent[]>>,
): SpaceBindingChoice[] {
  const out: SpaceBindingChoice[] = [];
  const seen = new Set<string>();
  const hosts = Object.values(devices).filter((d) => d.kind === "host").sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  for (const host of hosts) {
    const group = host.online ? `${host.name}（在线）` : `${host.name}（离线）`;
    const hostAgents = agentsByDevice[host.id] ?? [];
    for (const sp of spacesByDevice[host.id] ?? []) {
      const matched = hostAgents.find((a) => sp.name && agentSpace(a) === sp.name);
      const repoPath = (sp.folder || matched?.cwd || "").trim();
      const val = `space:${host.id}:${sp.id || sp.name}`;
      if (seen.has(val)) continue;
      seen.add(val);
      out.push({
        value: val, label: sp.name || repoPath || "未命名空间", group,
        badge: sp.terminals > 0 ? `${sp.terminals} 会话` : undefined,
        deviceId: host.id, spaceId: sp.id, spaceName: sp.name, repoPath: repoPath || `/${sp.name || sp.id}`,
        ...(matched ? { boundAgentKey: matched.key } : {}),
      });
    }
    for (const a of hostAgents) {
      const cwd = (a.cwd || "").trim();
      const spName = agentSpace(a);
      const val = `agent:${a.key}`;
      if (!cwd || seen.has(val) || out.some((c) => c.deviceId === host.id && c.repoPath === cwd)) continue;
      seen.add(val);
      out.push({ value: val, label: a.title || a.localId || cwd, group, badge: spName || undefined, deviceId: host.id, spaceName: spName, repoPath: cwd, boundAgentKey: a.key });
    }
  }
  out.push({ value: CUSTOM_SPACE_BINDING_VALUE, label: "手动输入本地路径", group: "其他方式", repoPath: "" });
  return out;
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
