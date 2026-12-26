/**
 * Mobile client & Zustand store for unified `needs-you` triage and Multi-Bot Rooms.
 * Keeps all REST API paths strictly inside this `.ts` module (never in `.tsx` JSX) and
 * degrades gracefully to local synthesis from live agents + assistant actions + project bots.
 */
import { create } from "zustand";
import type { Agent, AssistantItem, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";
import { loadToken } from "./auth";
import { agentSpace, agentTitle } from "./format";
import { isMockServer } from "./mock";
import { useAssistant } from "./assistant";
import { useMobileProjectBots } from "./mobileProjectBotClient";
import { allAgents, useLive, useSettings } from "./store";

export const NEEDS_YOU_API_PATH = "/v1/assistant/needs-you";
export const BOT_ROOMS_API_PATH = "/v1/assistant/bot-rooms";
const REQUEST_TIMEOUT_MS = 10_000;

export type BotRoomReplyMode = "lead" | "all" | "mentions";
export type NeedsYouItemKind = "blocked_agent" | "pending_action" | "project_bot_item" | "bot_decision";

export interface BotRoomRecord {
  roomId: string; name: string; memberBotIds: string[]; leadBotId: string; replyMode: BotRoomReplyMode;
  createdAt?: number; updatedAt?: number; unreadCount?: number; lastMessagePreview?: string; busy?: boolean;
}
export interface BotRoomMessage {
  id: string; roomId: string; role: "user" | "bot" | "system"; botId?: string; botName?: string; text: string; ts: number;
}
export interface NeedsYouItem {
  id: string; kind: NeedsYouItemKind; title: string; subtitle: string; ts: number;
  agentKey?: string; hostId?: string; hostName?: string; actionId?: string; projectId?: string; itemId?: string; roomId?: string; botName?: string;
}
export interface NeedsYouSnapshot { items: NeedsYouItem[]; total: number; fromFallback: boolean; updatedAt: number; }
export interface BotCollaborationClientOptions { server?: string; token?: string; fetchImpl?: typeof fetch; }

const asRec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const num = (v: unknown, fb: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fb);

export function normalizeBotRoomReplyMode(raw: unknown): BotRoomReplyMode {
  return raw === "all" || raw === "mentions" ? raw : "lead";
}

export function normalizeBotRoom(raw: unknown): BotRoomRecord | null {
  const r = asRec(raw);
  const roomId = str(r?.roomId);
  if (!r || !roomId) return null;
  const memberBotIds = Array.isArray(r.memberBotIds) ? r.memberBotIds.map(str).filter(Boolean) : [];
  return {
    roomId,
    name: str(r.name) || "协作房间",
    memberBotIds,
    leadBotId: str(r.leadBotId) || memberBotIds[0] || "",
    replyMode: normalizeBotRoomReplyMode(r.replyMode),
    ...(typeof r.createdAt === "number" ? { createdAt: r.createdAt } : {}),
    ...(typeof r.updatedAt === "number" ? { updatedAt: r.updatedAt } : {}),
    ...(typeof r.unreadCount === "number" ? { unreadCount: Math.max(0, Math.trunc(r.unreadCount)) } : {}),
    ...(typeof r.lastMessagePreview === "string" ? { lastMessagePreview: r.lastMessagePreview } : {}),
    ...(typeof r.busy === "boolean" ? { busy: r.busy } : {}),
  };
}

export function normalizeBotRoomMessage(raw: unknown, fallbackRoomId: string): BotRoomMessage | null {
  const r = asRec(raw);
  if (!r) return null;
  return {
    id: str(r.id) || `msg-${Date.now()}`,
    roomId: str(r.roomId) || fallbackRoomId,
    role: r.role === "user" || r.role === "system" ? r.role : "bot",
    ...(typeof r.botId === "string" ? { botId: r.botId } : {}),
    ...(typeof r.botName === "string" ? { botName: r.botName } : {}),
    text: typeof r.text === "string" ? r.text : "",
    ts: num(r.ts, Date.now()),
  };
}

export function normalizeNeedsYouItem(raw: unknown): NeedsYouItem | null {
  const r = asRec(raw);
  const id = str(r?.id);
  const title = str(r?.title);
  if (!r || !id || !title) return null;
  const kind: NeedsYouItemKind =
    r.kind === "blocked_agent" || r.kind === "pending_action" || r.kind === "project_bot_item" || r.kind === "bot_decision"
      ? r.kind : "bot_decision";
  return {
    id, kind, title, subtitle: typeof r.subtitle === "string" ? r.subtitle : "", ts: num(r.ts, Date.now()),
    ...(typeof r.agentKey === "string" ? { agentKey: r.agentKey } : {}),
    ...(typeof r.hostId === "string" ? { hostId: r.hostId } : {}),
    ...(typeof r.hostName === "string" ? { hostName: r.hostName } : {}),
    ...(typeof r.actionId === "string" ? { actionId: r.actionId } : {}),
    ...(typeof r.projectId === "string" ? { projectId: r.projectId } : {}),
    ...(typeof r.itemId === "string" ? { itemId: r.itemId } : {}),
    ...(typeof r.roomId === "string" ? { roomId: r.roomId } : {}),
    ...(typeof r.botName === "string" ? { botName: r.botName } : {}),
  };
}

export function buildLocalNeedsYouFallback(input: {
  agentsByHost: Record<string, Agent[]>;
  devices: Record<string, Device>;
  assistantItems: readonly AssistantItem[];
  projectOverview: ProjectBotOverviewSnapshot | null;
  now?: number;
}): NeedsYouSnapshot {
  const items: NeedsYouItem[] = [];
  const seen = new Set<string>();
  const add = (it: NeedsYouItem) => { if (!seen.has(it.id)) { seen.add(it.id); items.push(it); } };
  for (const agent of allAgents(input.agentsByHost)) {
    const host = input.devices[agent.deviceId];
    if (agent.isShell || !host?.online || agent.status !== "blocked") continue;
    add({
      id: `agent:${agent.key}`, kind: "blocked_agent", title: agentTitle(agent),
      subtitle: [host.name, agentSpace(agent), agent.preview?.trim() || "等待你的确认或输入"].filter(Boolean).join(" · "),
      ts: agent.statusSince ?? agent.updatedAt ?? Date.now(),
      agentKey: agent.key, hostId: agent.deviceId, hostName: host.name,
    });
  }
  for (const it of input.assistantItems) {
    if (it.action?.state !== "pending") continue;
    add({
      id: `action:${it.action.id}`, kind: "pending_action",
      title: it.action.summary || "助理操作待确认", subtitle: it.text?.trim() || "点按确认或取消执行",
      ts: it.action.createdAt ?? it.ts ?? Date.now(), actionId: it.action.id,
    });
  }
  for (const entry of input.projectOverview?.projects ?? []) {
    const latest = entry.latestNeedsYouItem;
    if (!latest || latest.status !== "needs_you") continue;
    add({
      id: `project:${entry.bot.projectId}:${latest.itemId}`, kind: "project_bot_item",
      title: latest.title || `${entry.bot.name} 等待拍板`,
      subtitle: [entry.bot.name, latest.summary?.trim() || "需要确认边界或方案"].filter(Boolean).join(" · "),
      ts: latest.updatedAt || entry.latestUpdatedAt || Date.now(),
      projectId: entry.bot.projectId, itemId: latest.itemId, botName: entry.bot.name,
    });
  }
  items.sort((a, b) => b.ts - a.ts);
  return { items, total: items.length, fromFallback: true, updatedAt: input.now ?? Date.now() };
}

export function computeNeedsYouBadgeCount(input: {
  agentsByHost: Record<string, Agent[]>;
  devices: Record<string, Device>;
  assistantItems: readonly AssistantItem[];
  projectOverview: ProjectBotOverviewSnapshot | null;
  remoteTotal?: number | null;
}): number {
  const local = buildLocalNeedsYouFallback(input).total;
  return typeof input.remoteTotal === "number" && Number.isFinite(input.remoteTotal) && input.remoteTotal > local
    ? Math.trunc(input.remoteTotal) : local;
}

interface MobileBotCollaborationState {
  needsYou: NeedsYouSnapshot | null;
  rooms: BotRoomRecord[];
  messagesByRoom: Record<string, BotRoomMessage[]>;
  activeRoomId: string | null;
  loadingNeedsYou: boolean;
  loadingRooms: boolean;
  sendingRoomId: string | null;
  error: string | null;
  setActiveRoomId: (roomId: string | null) => void;
  reset: () => void;
}

const INITIAL = {
  needsYou: null as NeedsYouSnapshot | null, rooms: [] as BotRoomRecord[],
  messagesByRoom: {} as Record<string, BotRoomMessage[]>, activeRoomId: null as string | null,
  loadingNeedsYou: false, loadingRooms: false, sendingRoomId: null as string | null, error: null as string | null,
};

export const useMobileBotCollaboration = create<MobileBotCollaborationState>()((set) => ({
  ...INITIAL,
  setActiveRoomId: (activeRoomId) => set({ activeRoomId }),
  reset: () => set({ ...INITIAL }),
}));

async function collabRequest<T>(
  path: string, init: { method?: string; body?: unknown } = {}, opts?: BotCollaborationClientOptions,
): Promise<{ status: number; ok: boolean; data: T | null }> {
  const server = (opts?.server ?? useSettings.getState().server ?? "").replace(/\/+$/, "");
  if (!server) throw new Error("尚未连接中继服务");
  const token = opts?.token ?? (await loadToken());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await (opts?.fetchImpl ?? fetch)(`${server}${path}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    return { status: res.status, ok: res.ok, data: (await res.json().catch(() => null)) as T | null };
  } finally {
    clearTimeout(timer);
  }
}

const currentFallback = (): NeedsYouSnapshot => {
  const live = useLive.getState();
  return buildLocalNeedsYouFallback({
    agentsByHost: live.agents, devices: live.devices,
    assistantItems: useAssistant.getState().items, projectOverview: useMobileProjectBots.getState().overview,
  });
};

export async function loadMobileNeedsYou(opts?: BotCollaborationClientOptions): Promise<NeedsYouSnapshot> {
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) {
    const fb = currentFallback();
    useMobileBotCollaboration.setState({ needsYou: fb, loadingNeedsYou: false, error: null });
    return fb;
  }
  useMobileBotCollaboration.setState({ loadingNeedsYou: true });
  try {
    const res = await collabRequest<{ items?: unknown[]; total?: number }>(NEEDS_YOU_API_PATH, { method: "GET" }, opts);
    const fb = currentFallback();
    if (!res.ok || !res.data) {
      useMobileBotCollaboration.setState({ needsYou: fb, loadingNeedsYou: false, error: null });
      return fb;
    }
    const map = new Map<string, NeedsYouItem>(fb.items.map((x) => [x.id, x]));
    for (const raw of Array.isArray(res.data.items) ? res.data.items : []) {
      const item = normalizeNeedsYouItem(raw);
      if (item) map.set(item.id, item);
    }
    const items = [...map.values()].sort((a, b) => b.ts - a.ts);
    const snap: NeedsYouSnapshot = { items, total: typeof res.data.total === "number" ? Math.max(items.length, res.data.total) : items.length, fromFallback: false, updatedAt: Date.now() };
    useMobileBotCollaboration.setState({ needsYou: snap, loadingNeedsYou: false, error: null });
    return snap;
  } catch {
    const fb = currentFallback();
    useMobileBotCollaboration.setState({ needsYou: fb, loadingNeedsYou: false, error: null });
    return fb;
  }
}

export async function loadMobileBotRooms(opts?: BotCollaborationClientOptions): Promise<BotRoomRecord[]> {
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) return useMobileBotCollaboration.getState().rooms;
  useMobileBotCollaboration.setState({ loadingRooms: true });
  try {
    const res = await collabRequest<{ rooms?: unknown[] }>(BOT_ROOMS_API_PATH, { method: "GET" }, opts);
    if (!res.ok || !res.data) return useMobileBotCollaboration.getState().rooms;
    const rooms = (Array.isArray(res.data.rooms) ? res.data.rooms : []).map(normalizeBotRoom).filter((r): r is BotRoomRecord => r !== null);
    useMobileBotCollaboration.setState({ rooms, error: null });
    return rooms;
  } catch { return useMobileBotCollaboration.getState().rooms; } finally { useMobileBotCollaboration.setState({ loadingRooms: false }); }
}

export async function createMobileBotRoom(
  input: { name: string; memberBotIds: string[]; leadBotId: string; replyMode: BotRoomReplyMode },
  opts?: BotCollaborationClientOptions,
): Promise<BotRoomRecord> {
  const payload = { name: input.name.trim() || "多助理房间", memberBotIds: input.memberBotIds, leadBotId: input.leadBotId || input.memberBotIds[0] || "", replyMode: normalizeBotRoomReplyMode(input.replyMode) };
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) {
    const room: BotRoomRecord = { roomId: `room-${Date.now()}`, ...payload, createdAt: Date.now(), updatedAt: Date.now() };
    useMobileBotCollaboration.setState((s) => ({ rooms: [room, ...s.rooms], activeRoomId: room.roomId }));
    return room;
  }
  const res = await collabRequest<{ room?: unknown; error?: { message?: string } }>(BOT_ROOMS_API_PATH, { method: "POST", body: payload }, opts);
  const room = normalizeBotRoom(res.data?.room);
  if (!res.ok || !room) throw new Error(res.data?.error?.message || `创建房间失败 (${res.status})`);
  useMobileBotCollaboration.setState((s) => ({ rooms: [room, ...s.rooms.filter((x) => x.roomId !== room.roomId)], activeRoomId: room.roomId, error: null }));
  return room;
}

export async function deleteMobileBotRoom(roomId: string, opts?: BotCollaborationClientOptions): Promise<void> {
  const server = opts?.server ?? useSettings.getState().server;
  if (server && !isMockServer(server)) {
    const res = await collabRequest<{ ok?: boolean }>(`${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}`, { method: "DELETE" }, opts);
    if (!res.ok && res.status !== 404) throw new Error(`删除房间失败 (${res.status})`);
  }
  useMobileBotCollaboration.setState((s) => {
    const messagesByRoom = { ...s.messagesByRoom };
    delete messagesByRoom[roomId];
    return { rooms: s.rooms.filter((r) => r.roomId !== roomId), messagesByRoom, activeRoomId: s.activeRoomId === roomId ? null : s.activeRoomId };
  });
}

export async function sendMobileBotRoomMessage(roomId: string, text: string, opts?: BotCollaborationClientOptions): Promise<BotRoomMessage[]> {
  const clean = text.trim();
  if (!clean) return useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? [];
  const optimistic: BotRoomMessage = { id: `local-${Date.now()}`, roomId, role: "user", text: clean, ts: Date.now() };
  useMobileBotCollaboration.setState((s) => ({ sendingRoomId: roomId, messagesByRoom: { ...s.messagesByRoom, [roomId]: [...(s.messagesByRoom[roomId] ?? []), optimistic] } }));
  try {
    const server = opts?.server ?? useSettings.getState().server;
    if (!server || isMockServer(server)) return useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? [];
    const res = await collabRequest<{ message?: unknown; messages?: unknown[]; room?: unknown }>(`${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/messages`, { method: "POST", body: { text: clean } }, opts);
    if (!res.ok) throw new Error(`发送房间消息失败 (${res.status})`);
    const rawList = Array.isArray(res.data?.messages) ? res.data.messages : res.data?.message ? [res.data.message] : [];
    const appended = rawList.map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
    const updatedRoom = normalizeBotRoom(res.data?.room);
    useMobileBotCollaboration.setState((s) => {
      const cur = s.messagesByRoom[roomId] ?? [];
      const ids = new Set(cur.map((m) => m.id));
      return {
        messagesByRoom: { ...s.messagesByRoom, [roomId]: [...cur, ...appended.filter((m) => !ids.has(m.id))] },
        ...(updatedRoom ? { rooms: s.rooms.map((r) => (r.roomId === updatedRoom.roomId ? updatedRoom : r)) } : {}),
      };
    });
    return useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? [];
  } finally {
    useMobileBotCollaboration.setState((s) => ({ sendingRoomId: s.sendingRoomId === roomId ? null : s.sendingRoomId }));
  }
}

export async function stopMobileBotRoom(roomId: string, opts?: BotCollaborationClientOptions): Promise<void> {
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) return;
  await collabRequest<{ ok?: boolean }>(`${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/stop`, { method: "POST", body: {} }, opts);
}
