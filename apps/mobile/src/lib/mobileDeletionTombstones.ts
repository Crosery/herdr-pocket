/**
 * Pure deletion tombstones and monotonic identity fences for Mobile project bots & bot rooms.
 * Zero native/React-Native top-level imports so it runs identically in React Native, Web, and Node tests.
 */

import {
  BOT_PRESET_TEMPLATES,
  BOT_ROLE_KINDS,
  type BotRoleKind,
  type BotTemplateId,
  type BotTurnFailureCode,
  type NeedsYouSource,
} from "@herdr-pocket/protocol";

const BOT_TOMBSTONES_KEY = "herdr-pocket-mobile-deleted-bots-v1";
const ROOM_TOMBSTONES_KEY = "herdr-pocket-mobile-deleted-rooms-v1";
const MAX_TOMBSTONES = 256;

const deletedProjectBots = new Set<string>();
const deletedBotRooms = new Set<string>();
const projectBotRevisions = new Map<string, number>();
const removedBotListeners = new Set<(projectId: string) => void>();

let projectBotSession = 0;
let overviewRefreshedSeq = 0;
let latestOverviewBotIds: ReadonlySet<string> | null = null;
let loadedFromStorage = false;

function getSafeStorage(): Storage | null {
  try {
    const s = (globalThis as { localStorage?: Storage }).localStorage;
    if (s && typeof s.getItem === "function" && typeof s.setItem === "function") return s;
  } catch {
    // Ignore restricted/unavailable WebStorage.
  }
  return null;
}

function hydrateTombstonesOnce(): void {
  if (loadedFromStorage) return;
  loadedFromStorage = true;
  const st = getSafeStorage();
  if (!st) return;
  try {
    const rawBots = JSON.parse(st.getItem(BOT_TOMBSTONES_KEY) ?? "[]");
    if (Array.isArray(rawBots)) {
      for (const id of rawBots) if (typeof id === "string" && id.trim()) deletedProjectBots.add(id.trim());
    }
    const rawRooms = JSON.parse(st.getItem(ROOM_TOMBSTONES_KEY) ?? "[]");
    if (Array.isArray(rawRooms)) {
      for (const id of rawRooms) if (typeof id === "string" && id.trim()) deletedBotRooms.add(id.trim());
    }
  } catch {
    // Ignore corrupted storage entries.
  }
}

function persistSet(key: string, set: Set<string>): void {
  while (set.size > MAX_TOMBSTONES) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  const st = getSafeStorage();
  if (!st) return;
  try {
    st.setItem(key, JSON.stringify([...set]));
  } catch {
    // Ignore quota or permission errors.
  }
}

export function bumpMobileProjectBotRevision(projectId: string): number {
  const id = projectId.trim();
  if (!id) return 0;
  const next = (projectBotRevisions.get(id) ?? 0) + 1;
  projectBotRevisions.set(id, next);
  return next;
}

export function markMobileProjectBotDeleted(projectId: string): void {
  hydrateTombstonesOnce();
  const id = projectId.trim();
  if (!id) return;
  deletedProjectBots.add(id);
  mobileLastDirectRoomByBotId.delete(id);
  bumpMobileProjectBotRevision(id);
  persistSet(BOT_TOMBSTONES_KEY, deletedProjectBots);
  for (const listener of removedBotListeners) {
    try {
      listener(id);
    } catch {
      // Isolate listener errors.
    }
  }
}

export function clearMobileProjectBotDeleted(projectId: string): void {
  hydrateTombstonesOnce();
  const id = projectId.trim();
  if (!id || !deletedProjectBots.has(id)) return;
  deletedProjectBots.delete(id);
  persistSet(BOT_TOMBSTONES_KEY, deletedProjectBots);
}

export function isMobileProjectBotDeleted(projectId: string): boolean {
  hydrateTombstonesOnce();
  const id = projectId.trim();
  return Boolean(id && deletedProjectBots.has(id));
}

/** Captures current session, bot revision, and overview generation so late async reads cannot resurrect a retired bot. */
export function captureMobileProjectIdentity(projectId: string): () => boolean {
  const id = projectId.trim();
  const session = projectBotSession;
  const rev = projectBotRevisions.get(id) ?? 0;
  const baseOverviewSeq = overviewRefreshedSeq;
  return () => {
    if (!id) return false;
    if (session !== projectBotSession) return false;
    if ((projectBotRevisions.get(id) ?? 0) !== rev) return false;
    if (isMobileProjectBotDeleted(id)) return false;
    if (overviewRefreshedSeq > baseOverviewSeq && latestOverviewBotIds !== null && !latestOverviewBotIds.has(id)) {
      return false;
    }
    return true;
  };
}

/** Records an authoritative overview transition, bumping revisions and notifying subscribers for any removed or recreated bots. */
export function recordMobileProjectOverviewSnapshot(
  prevBots: ReadonlyArray<{ projectId: string; createdAt: number }> | null,
  nextBots: ReadonlyArray<{ projectId: string; createdAt: number }> | null,
): string[] {
  const removed: string[] = [];
  if (nextBots !== null) {
    overviewRefreshedSeq += 1;
    latestOverviewBotIds = new Set(nextBots.map((b) => b.projectId));
  }
  if (prevBots && nextBots) {
    const nextCreated = new Map(nextBots.map((b) => [b.projectId, b.createdAt]));
    for (const prev of prevBots) {
      if (nextCreated.get(prev.projectId) !== prev.createdAt) {
        removed.push(prev.projectId);
        bumpMobileProjectBotRevision(prev.projectId);
      }
    }
  }
  for (const id of removed) {
    for (const listener of removedBotListeners) {
      try {
        listener(id);
      } catch {
        // Isolate listener errors.
      }
    }
  }
  return removed;
}

export function observeMobileRemovedBots(listener: (projectId: string) => void): () => void {
  removedBotListeners.add(listener);
  return () => {
    removedBotListeners.delete(listener);
  };
}

export function markMobileBotRoomDeleted(roomId: string): void {
  hydrateTombstonesOnce();
  const id = roomId.trim();
  if (!id) return;
  deletedBotRooms.add(id);
  persistSet(ROOM_TOMBSTONES_KEY, deletedBotRooms);
}

export function clearMobileBotRoomDeleted(roomId: string): void {
  hydrateTombstonesOnce();
  const id = roomId.trim();
  if (!id || !deletedBotRooms.has(id)) return;
  deletedBotRooms.delete(id);
  persistSet(ROOM_TOMBSTONES_KEY, deletedBotRooms);
}

export function isMobileBotRoomDeleted(roomId: string): boolean {
  hydrateTombstonesOnce();
  const id = roomId.trim();
  return Boolean(id && deletedBotRooms.has(id));
}

export function resetMobileBotRoomTombstones(): void {
  deletedBotRooms.clear();
  persistSet(ROOM_TOMBSTONES_KEY, deletedBotRooms);
}

export function resetMobileProjectBotIdentityState(): void {
  projectBotSession += 1;
  overviewRefreshedSeq += 1;
  latestOverviewBotIds = null;
  projectBotRevisions.clear();
  deletedProjectBots.clear();
  mobileLastDirectRoomByBotId.clear();
  persistSet(BOT_TOMBSTONES_KEY, deletedProjectBots);
}

const mobileLastDirectRoomByBotId = new Map<string, string>();

export function rememberMobileBotLastDirectRoom(botId: string, roomId: string): void {
  const b = botId.trim();
  const r = roomId.trim();
  if (b && r) mobileLastDirectRoomByBotId.set(b, r);
}

export function getMobileBotLastDirectRoom(botId: string): string | null {
  const b = botId.trim();
  return b ? (mobileLastDirectRoomByBotId.get(b) ?? null) : null;
}

export function clearMobileBotLastDirectRoom(botId: string): void {
  const b = botId.trim();
  if (b) mobileLastDirectRoomByBotId.delete(b);
}

export function clearAllMobileBotLastDirectRooms(): void {
  mobileLastDirectRoomByBotId.clear();
}

export const MOBILE_DEFAULT_TOPIC_LABEL = "默认对话";

export interface MobileBotTopicLike {
  roomId: string;
  topicName?: string;
  busy?: boolean;
  needsAttention?: boolean;
  failureCode?: BotTurnFailureCode;
}

export function buildUniqueMobileTopicLabels<T extends MobileBotTopicLike>(
  topics: readonly T[],
): Array<T & { displayLabel: string; isDefault: boolean }> {
  const counts = new Map<string, number>();
  const baseFor = (t: T) => t.topicName?.trim() || MOBILE_DEFAULT_TOPIC_LABEL;
  for (const t of topics) {
    const base = baseFor(t);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const used = new Set<string>();
  return topics.map((t, idx) => {
    const base = baseFor(t);
    const isDefault = !t.topicName?.trim();
    let label = base;
    if ((counts.get(base) ?? 0) > 1) {
      const compact = t.roomId.replace(/[^A-Za-z0-9]/g, "").slice(-4) || String(idx + 1);
      label = `${base} · #${compact}`;
      let seq = 2;
      while (used.has(label)) {
        label = `${base} · #${compact}-${seq}`;
        seq += 1;
      }
    }
    used.add(label);
    return { ...t, isDefault, displayLabel: label };
  });
}

export interface MobileBotDirectMsgLike {
  roomId?: string;
  role?: string;
  botId?: string;
  sequence?: number;
  runStatus?: string;
  failureCode?: string;
  replyToMessageId?: string;
}

export interface MobileBotDirectRoomLike {
  roomId: string;
  kind?: string;
  directBotId?: string;
  topicName?: string;
  busy?: boolean;
  sequence?: number;
  stoppedThroughSequence?: number;
  updatedAt?: number;
}

export interface MobileBotDirectTopicsSummary {
  botId: string;
  topicCount: number;
  anyBusy: boolean;
  busyRoomId: string | null;
  hasFailure: boolean;
  failedRoomId: string | null;
  failureCode?: BotTurnFailureCode;
  unresolvedFailureCount: number;
  needsAttention: boolean;
  latestUpdatedAt: number;
  topicNames: string[];
}

/** Pure per-bot aggregation across ALL mobile direct topics (zero private message text exposed). */
export function summarizeMobileBotDirectTopics(
  botId: string,
  rooms: readonly MobileBotDirectRoomLike[],
  messagesByRoom?: Readonly<Record<string, readonly MobileBotDirectMsgLike[]>>,
): MobileBotDirectTopicsSummary {
  const cleanId = botId.trim();
  let topicCount = 0;
  let anyBusy = false;
  let busyRoomId: string | null = null;
  let busyUpdatedAt = -1;
  let hasFailure = false;
  let failedRoomId: string | null = null;
  let failedUpdatedAt = -1;
  let failureCode: BotTurnFailureCode | undefined;
  let unresolvedFailureCount = 0;
  let latestUpdatedAt = 0;
  const topicNameSet = new Set<string>();

  for (const room of rooms) {
    if (!cleanId || room.kind !== "direct" || room.directBotId !== cleanId) continue;
    topicCount += 1;
    const updated = typeof room.updatedAt === "number" && Number.isFinite(room.updatedAt) ? room.updatedAt : 0;
    if (updated > latestUpdatedAt) latestUpdatedAt = updated;
    const cleanName = room.topicName?.trim();
    if (cleanName) topicNameSet.add(cleanName);
    const stopped =
      typeof room.stoppedThroughSequence === "number" &&
      room.stoppedThroughSequence > 0 &&
      room.stoppedThroughSequence >= (room.sequence ?? 0);
    if (Boolean(room.busy) && !stopped) {
      anyBusy = true;
      if (updated >= busyUpdatedAt) {
        busyUpdatedAt = updated;
        busyRoomId = room.roomId;
      }
    }
    const msgs = messagesByRoom?.[room.roomId] ?? [];
    const latestReplySeqByQuestion = new Map<string, number>();
    let latestAnsweredSeq = -1;
    for (const m of msgs) {
      if (m.roomId && m.roomId !== room.roomId) continue;
      if (m.botId && m.botId !== cleanId) continue;
      if (m.role !== "user" && typeof m.sequence === "number") {
        if (m.replyToMessageId) {
          latestReplySeqByQuestion.set(
            m.replyToMessageId,
            Math.max(m.sequence, latestReplySeqByQuestion.get(m.replyToMessageId) ?? 0),
          );
        }
        if (m.role === "bot" && (m.runStatus === "answered" || (!m.runStatus && m.sequence > latestAnsweredSeq))) {
          latestAnsweredSeq = Math.max(latestAnsweredSeq, m.sequence);
        }
      }
    }
    let roomFailures = 0;
    let roomFailCode: BotTurnFailureCode | undefined;
    let latestFailSeq = -1;
    for (const m of msgs) {
      if (m.roomId && m.roomId !== room.roomId) continue;
      if (m.botId && m.botId !== cleanId) continue;
      if (m.role !== "system" || (m.runStatus !== "failed" && m.runStatus !== "unverified")) continue;
      const seq = typeof m.sequence === "number" ? m.sequence : 0;
      if (m.replyToMessageId && (latestReplySeqByQuestion.get(m.replyToMessageId) ?? seq) > seq) continue;
      if (latestAnsweredSeq > seq) continue;
      roomFailures += 1;
      if (seq >= latestFailSeq) {
        latestFailSeq = seq;
        if (typeof m.failureCode === "string" && m.failureCode.trim()) {
          roomFailCode = m.failureCode.trim() as BotTurnFailureCode;
        }
      }
    }
    if (roomFailures > 0) {
      hasFailure = true;
      unresolvedFailureCount += roomFailures;
      if (updated >= failedUpdatedAt) {
        failedUpdatedAt = updated;
        failedRoomId = room.roomId;
        if (roomFailCode) failureCode = roomFailCode;
      }
    }
  }

  return {
    botId: cleanId,
    topicCount,
    anyBusy,
    busyRoomId,
    hasFailure,
    failedRoomId,
    ...(failureCode ? { failureCode } : {}),
    unresolvedFailureCount,
    needsAttention: hasFailure,
    latestUpdatedAt,
    topicNames: [...topicNameSet],
  };
}

export type MobileBotRoomRunStatus = "sent" | "answered" | "failed" | "stopped" | "unverified";

const asRec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function parseMobileBotRoom409Body(
  json: unknown,
  conflictFallback: string,
): { isBusy: true; activeRunId?: string } | { isBusy: false; code: string; message: string } {
  const rec = asRec(json);
  const errObj = asRec(rec?.error);
  const activeRunId = str(rec?.activeRunId) || str(errObj?.activeRunId) || undefined;
  if (rec?.error === "busy" || errObj?.code === "busy" || Boolean(activeRunId)) {
    return { isBusy: true, ...(activeRunId ? { activeRunId } : {}) };
  }
  return {
    isBusy: false,
    code: str(errObj?.code) || "conflict",
    message: str(errObj?.message) || str(rec?.error) || conflictFallback,
  };
}

export function normalizeMobileBotRoomRunStatus(raw: unknown): MobileBotRoomRunStatus | undefined {
  return raw === "sent" || raw === "answered" || raw === "failed" || raw === "stopped" || raw === "unverified"
    ? raw
    : undefined;
}
export function normalizeNeedsYouSource(raw: unknown, fallback?: { botId?: string; agentKey?: string }): NeedsYouSource {
  if (raw === "agent_blocked" || raw === "approval" || raw === "bot_decision" || raw === "handoff" || raw === "schedule") return raw;
  if (raw === "agent" || raw === "blocked_agent") return "agent_blocked";
  if (raw === "project_bot" || raw === "project_bot_item") return "bot_decision";
  if (raw === "assistant" || raw === "pending_action") return "approval";
  return fallback?.botId ? "bot_decision" : fallback?.agentKey ? "agent_blocked" : "approval";
}

const VALID_ROLE_KINDS = new Set<string>(BOT_ROLE_KINDS);
const VALID_TEMPLATE_IDS = new Set<string>(BOT_PRESET_TEMPLATES.map((t) => t.id));

export function normalizeMobileBotRoleKind(raw: unknown): BotRoleKind | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim();
  return t === "pm" ? "project" : t === "researcher" ? "specialist" : VALID_ROLE_KINDS.has(t) ? (t as BotRoleKind) : undefined;
}
export function normalizeMobileBotTemplateId(raw: unknown): BotTemplateId | undefined {
  return typeof raw === "string" && VALID_TEMPLATE_IDS.has(raw.trim()) ? (raw.trim() as BotTemplateId) : undefined;
}
/** Relay rejects client-supplied identity/sequence fields on room message POST. */
export function buildMobileBotRoomMessagePayload(text: string, requestId?: string): { text: string; requestId?: string } {
  const cleanReq = str(requestId);
  return cleanReq ? { text, requestId: cleanReq } : { text };
}
