/**
 * Single-assistant multi-session thread contract and deterministic hot/cold ranking.
 *
 * Ranking invariant (total order, reproducible on client & server):
 *   Bucket 0: `pinned`   — manually pinned non-archived threads (lastActiveAt desc)
 *   Bucket 1: `live`     — `running` or `needs_you` threads (needs_you first, then lastActiveAt desc)
 *   Bucket 2: `hot`      — active idle threads within `HOT_THREAD_WINDOW_MS` (48h), capped at `HOT_THREAD_CAP` (6), ranked by `heatScore` desc
 *   Bucket 3: `cold`     — remaining idle threads (> 48h or beyond hot cap), auto-folded by default
 *   Bucket 4: `archived` — archived threads, collapsed at the footer yet searchable on demand
 */

import { stripRawToolCallJson } from "./phoneFeedSanitizer.ts";

export type AssistantThreadStatus = "running" | "needs_you" | "idle" | "archived";
export type AssistantThreadTier = "pinned" | "live" | "hot" | "cold" | "archived";

/** Heat half-life (24h): each elapsed day halves recency score smoothly. */
export const THREAD_HEAT_HALF_LIFE_MS = 24 * 60 * 60 * 1000;
/** Recency cutoff (48h) separating recent hot threads from auto-folded cold threads. */
export const HOT_THREAD_WINDOW_MS = 48 * 60 * 60 * 1000;
/** Maximum visible threads in the uncollapsed "近期热聊" bucket before folding into "较早对话". */
export const HOT_THREAD_CAP = 6;
/** Maximum visible characters for an auto-derived thread title. */
export const THREAD_TITLE_MAX_CHARS = 24;
/** Maximum visible characters for a single-line thread preview. */
export const THREAD_PREVIEW_MAX_CHARS = 48;
/** Default primary thread id preserving seamless compatibility with legacy single-thread state. */
export const MAIN_ASSISTANT_THREAD_ID = "thr_main";

export interface AssistantThreadRecord {
  readonly id: string;
  readonly assistantId: string;
  readonly title: string;
  readonly preview: string;
  readonly pinned: boolean;
  readonly status: AssistantThreadStatus;
  readonly unreadCount: number;
  readonly messageCount: number;
  readonly recentTurns7d?: number;
  readonly lastActiveAt: number;
  readonly createdAt: number;
}

export interface AssistantThreadSummary extends AssistantThreadRecord {
  readonly heatScore: number;
  readonly tier: AssistantThreadTier;
}

export interface RankedAssistantThreads {
  readonly pinned: readonly AssistantThreadSummary[];
  readonly live: readonly AssistantThreadSummary[];
  readonly hot: readonly AssistantThreadSummary[];
  readonly cold: readonly AssistantThreadSummary[];
  readonly archived: readonly AssistantThreadSummary[];
  readonly ordered: readonly AssistantThreadSummary[];
}

/**
 * Deterministic half-life decay heat formula:
 *   heat(t, now) = 2^(-max(0, now - lastActiveAt) / 24h) * (1 + 0.15 * ln(1 + min(recentTurns7d, 50)))
 */
export function computeAssistantThreadHeat(
  thread: Pick<AssistantThreadRecord, "lastActiveAt" | "messageCount" | "recentTurns7d">,
  now: number,
): number {
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const safeLast = Number.isFinite(thread.lastActiveAt) ? thread.lastActiveAt : 0;
  const elapsedMs = Math.max(0, safeNow - safeLast);
  const decay = Math.pow(2, -elapsedMs / THREAD_HEAT_HALF_LIFE_MS);
  const rawTurns = thread.recentTurns7d ?? thread.messageCount ?? 0;
  const clampedTurns = Math.max(0, Math.min(50, Number.isFinite(rawTurns) ? rawTurns : 0));
  const engagementBoost = 1 + 0.15 * Math.log(1 + clampedTurns);
  return decay * engagementBoost;
}

function cmpDescByTimeThenId(a: AssistantThreadRecord, b: AssistantThreadRecord): number {
  if (b.lastActiveAt !== a.lastActiveAt) return b.lastActiveAt - a.lastActiveAt;
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  return a.id.localeCompare(b.id);
}

/**
 * Ranks all threads for an assistant into the 5 deterministic tiers:
 * `pinned > live > hot (<= 6 && <= 48h) > cold > archived`.
 */
export function rankAssistantThreads(
  threads: readonly AssistantThreadRecord[],
  now: number = Date.now(),
): RankedAssistantThreads {
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const pinnedRaw: AssistantThreadRecord[] = [];
  const liveRaw: AssistantThreadRecord[] = [];
  const idleRaw: Array<{ rec: AssistantThreadRecord; heat: number }> = [];
  const archivedRaw: AssistantThreadRecord[] = [];

  for (const rec of threads) {
    if (rec.status === "archived") {
      archivedRaw.push(rec);
    } else if (rec.pinned) {
      pinnedRaw.push(rec);
    } else if (rec.status === "running" || rec.status === "needs_you") {
      liveRaw.push(rec);
    } else {
      idleRaw.push({ rec, heat: computeAssistantThreadHeat(rec, safeNow) });
    }
  }

  pinnedRaw.sort(cmpDescByTimeThenId);
  liveRaw.sort((a, b) => {
    const aNeeds = a.status === "needs_you" ? 1 : 0;
    const bNeeds = b.status === "needs_you" ? 1 : 0;
    if (bNeeds !== aNeeds) return bNeeds - aNeeds;
    return cmpDescByTimeThenId(a, b);
  });
  idleRaw.sort((a, b) => {
    if (b.heat !== a.heat) return b.heat - a.heat;
    return cmpDescByTimeThenId(a.rec, b.rec);
  });
  archivedRaw.sort(cmpDescByTimeThenId);

  const pinned: AssistantThreadSummary[] = pinnedRaw.map((rec) => ({
    ...rec,
    heatScore: computeAssistantThreadHeat(rec, safeNow),
    tier: "pinned",
  }));

  const live: AssistantThreadSummary[] = liveRaw.map((rec) => ({
    ...rec,
    heatScore: computeAssistantThreadHeat(rec, safeNow),
    tier: "live",
  }));

  const hot: AssistantThreadSummary[] = [];
  const cold: AssistantThreadSummary[] = [];
  for (const { rec, heat } of idleRaw) {
    const ageMs = Math.max(0, safeNow - rec.lastActiveAt);
    if (ageMs <= HOT_THREAD_WINDOW_MS && hot.length < HOT_THREAD_CAP) {
      hot.push({ ...rec, heatScore: heat, tier: "hot" });
    } else {
      cold.push({ ...rec, heatScore: heat, tier: "cold" });
    }
  }

  const archived: AssistantThreadSummary[] = archivedRaw.map((rec) => ({
    ...rec,
    heatScore: computeAssistantThreadHeat(rec, safeNow),
    tier: "archived",
  }));

  return {
    pinned,
    live,
    hot,
    cold,
    archived,
    ordered: [...pinned, ...live, ...hot, ...cold, ...archived],
  };
}

/** Case-insensitive multi-term search across all threads (including cold & archived). */
export function filterAssistantThreads(
  threads: readonly AssistantThreadSummary[],
  query: string,
): AssistantThreadSummary[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...threads];
  return threads.filter((t) => {
    const hay = `${t.title} ${t.preview}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  });
}

/** Derives a crisp sanitized title (<= 24 chars) from a user's first message. */
export function deriveAssistantThreadTitle(rawText: string): string {
  const clean = stripRawToolCallJson(rawText).text.replace(/\s+/g, " ").trim();
  if (!clean) return "新对话";
  const chars = Array.from(clean);
  if (chars.length <= THREAD_TITLE_MAX_CHARS) return clean;
  return `${chars.slice(0, THREAD_TITLE_MAX_CHARS - 1).join("").trimEnd()}…`;
}

/** Derives a sanitized single-line preview (<= 48 chars) with zero raw tool JSON leakage. */
export function deriveAssistantThreadPreview(rawText: string): string {
  const clean = stripRawToolCallJson(rawText).text.replace(/\s+/g, " ").trim();
  if (!clean) return "暂无消息预览";
  const chars = Array.from(clean);
  if (chars.length <= THREAD_PREVIEW_MAX_CHARS) return clean;
  return `${chars.slice(0, THREAD_PREVIEW_MAX_CHARS - 1).join("").trimEnd()}…`;
}
