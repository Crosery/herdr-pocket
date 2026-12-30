/**
 * Persistent delegated follow-through commitments, isolated wake budget pools,
 * deterministic repeated-notice-body suppression, and internal TurnMailbox
 * follow-through handoff hooks for the Personal Assistant.
 */
import { randomUUID } from "node:crypto";
import type { Notice, NoticeVerdict } from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import { hashWakeContent, normalizeNoticeTextForDedup } from "./quietRuns.ts";
import { clip, oneLine } from "./speech.ts";
import type { MailboxEntry, TurnMailbox } from "./turnMailbox.ts";

/** SQLite setting key storing persisted user-delegated follow-through commitments. */
export const SETTING_DELEGATED_COMMITMENTS = "assistant.delegated_commitments_v1";
/** SQLite setting key storing persisted deterministic repeated-notice-body dedup entries. */
export const SETTING_NOTICE_BODY_DEDUP = "assistant.notice_body_dedup_v1";
/** SQLite setting key storing central emit() backstop dedup entries. */
export const SETTING_NOTICE_DEDUP_STATE = "assistant.notice_dedup_v1";

/** Maximum retained delegated commitments persisted in SQLite. */
export const MAX_DELEGATED_COMMITMENTS = 128;
/** Maximum concurrent active commitments kept per target agent key. */
export const MAX_ACTIVE_COMMITMENTS_PER_AGENT = 3;
/** Maximum bounded LRU entries retained for notice body & backstop deduplication. */
export const MAX_NOTICE_BODY_DEDUP_ENTRIES = 512;
export const MAX_NOTICE_DEDUP_ENTRIES = 512;

/** Character caps for persisted user request / delegated instruction text and wake prompt sections. */
export const COMMITMENT_TEXT_MAX_CHARS = 600;
export const FOLLOW_THROUGH_CONTEXT_MAX_CHARS = 1200;

/** Isolated wake budget defaults: ambient background pool vs reserved user-delegated pool. */
export const BACKGROUND_WAKES_PER_HOUR_DEFAULT = 30;
export const BACKGROUND_WAKES_PER_DAY_DEFAULT = 200;
export const USER_DELEGATED_WAKES_PER_HOUR = 60;
export const USER_DELEGATED_WAKES_PER_DAY = 400;

/** Sliding-window durations for hourly and daily wake quotas. */
export const WAKE_WINDOW_HOUR_MS = 60 * 60 * 1000;
export const WAKE_WINDOW_DAY_MS = 24 * 60 * 60 * 1000;

/** Multi-source read-only research round ceiling when the assistant wakes up to verify an agent. */
export const WAKE_TOOL_ROUNDS = 6;

/** Dedicated internal routine channel in TurnMailbox (never writes synthetic user bubbles to `main`). */
export const FOLLOW_THROUGH_MAILBOX_CHANNEL = "routine:followthrough";
export const FOLLOW_THROUGH_SAVE_HASH_PREFIX = "followthrough:";
/** Upper bound on follow-through mailbox entries drained in a single pass. */
export const MAX_FOLLOW_THROUGH_DRAIN_PER_PASS = 64;
/** Bounded in-memory audit log of settled internal follow-through mailbox deliveries. */
export const MAX_FOLLOW_THROUGH_AUDITS = 128;

const COMMITMENT_ID_HEX_LEN = 12;

export type DelegatedCommitmentStatus = "watching" | "paused_blocked" | "completed" | "cancelled";

export interface DelegatedCommitment {
  commitmentId: string;
  agentKey: string;
  agentHandle: string;
  userOriginalRequest: string;
  delegatedText: string;
  reminderId?: string;
  status: DelegatedCommitmentStatus;
  createdAt: number;
  updatedAt: number;
  lastPausedNoticeHash?: string;
  pauseCount: number;
  lastObservedEventId?: string;
}

export type WakeBudgetPool = "background" | "user_delegated";

export interface WakeBudgetGateOptions {
  now?: () => number;
  backgroundPerHour?: number;
  backgroundPerDay?: number;
  userDelegatedPerHour?: number;
  userDelegatedPerDay?: number;
}

export interface NoticeBodyDedupEntry {
  scopeKey: string;
  interactionToken: string;
  lastEventId: string;
  normalizedBodyHash: string;
  noticeId: string;
  updatedAt: number;
}

export interface NoticeBodyDedupCheckInput {
  scopeKey: string;
  interactionToken: string;
  lastEventId: string;
  body: string;
  details?: string;
}

export interface NoticeDedupEntry {
  textHash: string;
  stateFingerprint: string;
  noticeId: string;
}

export interface RegisterCommitmentInput {
  agentKey: string;
  agentHandle: string;
  userOriginalRequest: string;
  delegatedText: string;
  reminderId?: string;
  mergeExisting?: boolean;
}

export interface DelegatedFollowUpEnqueueInput {
  turnMailbox: TurnMailbox;
  commitment: DelegatedCommitment;
  notice: Notice;
  summaryText: string;
}

export interface DelegatedFollowUpEnqueueResult {
  enqueued: boolean;
  entryId?: string;
  deduplicated?: boolean;
  reason?: string;
}

export interface DelegatedFollowUpAuditRecord {
  entryId: string;
  commitmentId?: string;
  agentKey?: string;
  noticeId?: string;
  verdict?: string;
  summary: string;
  settledAt: number;
}

export interface WakeBudgetLease {
  readonly pool: WakeBudgetPool;
  readonly ts: number;
  /** Refunds this reserved budget slot when a wake was suppressed, skipped, empty, timed out, or cancelled. */
  release: () => void;
  /** Marks this budget slot permanently committed (delivered to user). */
  commit: () => void;
}

/**
 * Isolated two-pool wake rate limiter.
 * Ambient `background` storms can exhaust the background ceiling without ever starving
 * `user_delegated` follow-through wakes. Explicit zero ceilings (`0`) are respected by both pools.
 * Supports lease-based reserve/commit/release so suppressed bare-stopped or cancelled wakes
 * never consume user-visible budget.
 */
export class WakeBudgetGate {
  private readonly now: () => number;
  private readonly backgroundPerHour?: number;
  private readonly backgroundPerDay?: number;
  private readonly userDelegatedPerHour: number;
  private readonly userDelegatedPerDay: number;
  private backgroundTimes: number[] = [];
  private userDelegatedTimes: number[] = [];

  constructor(opts: WakeBudgetGateOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.backgroundPerHour = opts.backgroundPerHour;
    this.backgroundPerDay = opts.backgroundPerDay;
    this.userDelegatedPerHour = opts.userDelegatedPerHour ?? USER_DELEGATED_WAKES_PER_HOUR;
    this.userDelegatedPerDay = opts.userDelegatedPerDay ?? USER_DELEGATED_WAKES_PER_DAY;
  }

  canConsume(pool: WakeBudgetPool): boolean {
    if (this.backgroundPerHour === 0 || this.backgroundPerDay === 0) return false;
    const t = this.now();
    if (pool === "user_delegated") {
      this.userDelegatedTimes = this.userDelegatedTimes.filter((x) => x <= t && t - x < WAKE_WINDOW_DAY_MS);
      if (this.userDelegatedTimes.length >= this.userDelegatedPerDay) return false;
      const inHour = this.userDelegatedTimes.filter((x) => x <= t && t - x < WAKE_WINDOW_HOUR_MS).length;
      return inHour < this.userDelegatedPerHour;
    }
    const hourCap = this.backgroundPerHour ?? BACKGROUND_WAKES_PER_HOUR_DEFAULT;
    const dayCap = this.backgroundPerDay ?? BACKGROUND_WAKES_PER_DAY_DEFAULT;
    this.backgroundTimes = this.backgroundTimes.filter((x) => x <= t && t - x < WAKE_WINDOW_DAY_MS);
    if (this.backgroundTimes.length >= dayCap) return false;
    const inHour = this.backgroundTimes.filter((x) => x <= t && t - x < WAKE_WINDOW_HOUR_MS).length;
    return inHour < hourCap;
  }

  acquireLease(pool: WakeBudgetPool): WakeBudgetLease | null {
    if (!this.canConsume(pool)) return null;
    const t = this.now();
    const list = pool === "user_delegated" ? this.userDelegatedTimes : this.backgroundTimes;
    list.push(t);
    let settled = false;
    return {
      pool,
      ts: t,
      commit: () => {
        settled = true;
      },
      release: () => {
        if (settled) return;
        settled = true;
        const target = pool === "user_delegated" ? this.userDelegatedTimes : this.backgroundTimes;
        const idx = target.lastIndexOf(t);
        if (idx >= 0) target.splice(idx, 1);
      },
    };
  }

  tryConsume(pool: WakeBudgetPool): boolean {
    const lease = this.acquireLease(pool);
    if (!lease) return false;
    lease.commit();
    return true;
  }

  snapshot(): {
    backgroundHour: number;
    backgroundDay: number;
    userDelegatedHour: number;
    userDelegatedDay: number;
  } {
    const t = this.now();
    const bgDay = this.backgroundTimes.filter((x) => x <= t && t - x < WAKE_WINDOW_DAY_MS);
    const udDay = this.userDelegatedTimes.filter((x) => x <= t && t - x < WAKE_WINDOW_DAY_MS);
    return {
      backgroundHour: bgDay.filter((x) => x <= t && t - x < WAKE_WINDOW_HOUR_MS).length,
      backgroundDay: bgDay.length,
      userDelegatedHour: udDay.filter((x) => x <= t && t - x < WAKE_WINDOW_HOUR_MS).length,
      userDelegatedDay: udDay.length,
    };
  }
}

/**
 * Computes a deterministic content digest over user-visible notice prose (`body` + optional `details`),
 * intentionally ignoring `kind` (`reminder` vs `blocked` vs `done`) so cross-kind duplicate bursts
 * with identical text collapse reliably.
 */
export function computeNormalizedNoticeBodyHash(body: string, details?: string): string {
  const combined = details && details.trim() ? `${body}\n${details}` : body;
  const normalized = normalizeNoticeTextForDedup(combined);
  if (!normalized) return "";
  return hashWakeContent(normalized);
}

/**
 * Deterministic repeated-body suppression predicate keyed by
 * `(scopeKey, interactionToken, lastEventId, normalizedBodyHash)`.
 * Suppresses identical body bursts when neither user interaction nor agent event state advanced.
 */
export function shouldSuppressRepeatedNoticeBody(
  previous: NoticeBodyDedupEntry | undefined,
  next: NoticeBodyDedupCheckInput,
): { suppress: boolean; normalizedBodyHash: string } {
  const normalizedBodyHash = computeNormalizedNoticeBodyHash(next.body, next.details);
  if (!normalizedBodyHash || !previous) {
    return { suppress: false, normalizedBodyHash };
  }
  const suppress =
    previous.scopeKey === next.scopeKey &&
    previous.interactionToken === next.interactionToken &&
    previous.lastEventId === next.lastEventId &&
    previous.normalizedBodyHash === normalizedBodyHash;
  return { suppress, normalizedBodyHash };
}

/**
 * Renders active user-delegated follow-through commitments into a concise wake-prompt section
 * instructing autonomous multi-source read-only verification instead of relying on terminal text alone.
 */
export function buildFollowThroughPromptSection(
  commitments: readonly DelegatedCommitment[],
  mode: "blocked" | "finished",
): string | undefined {
  if (!commitments.length) return undefined;
  const lines: string[] = [];
  for (const c of commitments) {
    lines.push(`- 原始诉求：${clip(oneLine(c.userOriginalRequest), COMMITMENT_TEXT_MAX_CHARS)}`);
    if (c.delegatedText && oneLine(c.delegatedText) !== oneLine(c.userOriginalRequest)) {
      lines.push(`  转达指令：${clip(oneLine(c.delegatedText), COMMITMENT_TEXT_MAX_CHARS)}`);
    }
    if (c.pauseCount > 0) {
      lines.push(`  历史状态：此前已因阻塞或额度暂停过 ${c.pauseCount} 次，请结合最新状态核实。`);
    }
  }
  if (mode === "finished") {
    lines.push(
      "自主核验指引：请对照用户原始诉求核查交付物与结论；除 read_agent 外，可按需调用 list_files、read_file、search_sessions、read_session、read_logs、quotas、recall_memories 交叉查证工作区报告或会话结论。若尚未产出目标结果或仍在等恢复，请如实说明进展。",
    );
  } else {
    lines.push(
      "受阻核验指引：目标当前标为受阻/暂停，但存在未结案的用户委托；可按需调用只读工具（read_agent、list_files、read_file、read_session、quotas、read_logs 等）核实真实阻因及目标交付物是否已经生成。",
    );
  }
  return clip(lines.join("\n"), FOLLOW_THROUGH_CONTEXT_MAX_CHARS);
}

/**
 * Persists an idempotent internal follow-through handoff record in `TurnMailbox` on the
 * dedicated `routine:followthrough` channel (never writes synthetic `role: "user"` bubbles).
 */
export function enqueueDelegatedFollowUp(
  input: DelegatedFollowUpEnqueueInput,
): DelegatedFollowUpEnqueueResult {
  const cleanSummary = clip(oneLine(input.summaryText), COMMITMENT_TEXT_MAX_CHARS);
  if (!cleanSummary) {
    return { enqueued: false, reason: "empty_summary" };
  }
  const saveHash = `${FOLLOW_THROUGH_SAVE_HASH_PREFIX}${input.commitment.commitmentId}:${input.notice.id}`;
  try {
    const res = input.turnMailbox.enqueue({
      channel: FOLLOW_THROUGH_MAILBOX_CHANNEL,
      text: cleanSummary,
      saveHash,
      meta: {
        internalSystemFollowThrough: true,
        commitmentId: input.commitment.commitmentId,
        agentKey: input.commitment.agentKey,
        noticeId: input.notice.id,
        verdict: input.notice.verdict ?? "ok",
      },
    });
    return {
      enqueued: !res.deduplicated,
      entryId: res.entry.id,
      deduplicated: res.deduplicated,
    };
  } catch (err) {
    return {
      enqueued: false,
      reason: err instanceof Error ? err.message : "mailbox_error",
    };
  }
}

/**
 * Drains queued internal `routine:followthrough` mailbox entries via `claimNext` -> audit settle
 * -> `settleInFlight` (`markDone`), ensuring `totalQueued` drops back to 0 and history pruning runs
 * while NEVER creating synthetic `role: "user"` bubbles or throwing into caller wake paths.
 */
export function drainDelegatedFollowThroughMailbox(opts: {
  turnMailbox: TurnMailbox;
  followThrough: DelegatedFollowThroughStore;
  onSettled?: (record: DelegatedFollowUpAuditRecord, entry: MailboxEntry) => void;
  maxItems?: number;
}): number {
  const limit = Math.max(1, Math.min(opts.maxItems ?? MAX_FOLLOW_THROUGH_DRAIN_PER_PASS, MAX_FOLLOW_THROUGH_DRAIN_PER_PASS));
  let drained = 0;
  try {
    for (let i = 0; i < limit; i += 1) {
      const entry = opts.turnMailbox.claimNext(FOLLOW_THROUGH_MAILBOX_CHANNEL);
      if (!entry) break;
      try {
        const record = opts.followThrough.recordSettledAudit(entry);
        opts.onSettled?.(record, entry);
      } finally {
        opts.turnMailbox.settleInFlight(entry.id);
      }
      drained += 1;
    }
  } catch {
    // Non-fatal: mailbox drain errors must never disrupt assistant wake/shutdown paths.
  }
  return drained;
}

function isValidCommitmentStatus(raw: unknown): raw is DelegatedCommitmentStatus {
  return raw === "watching" || raw === "paused_blocked" || raw === "completed" || raw === "cancelled";
}

function isActiveCommitmentStatus(status: DelegatedCommitmentStatus): boolean {
  return status === "watching" || status === "paused_blocked";
}

/**
 * SQLite-backed persistence store for user-delegated follow-through commitments
 * and deterministic notice deduplication caches.
 */
export class DelegatedFollowThroughStore {
  private readonly store: Store;
  private readonly now: () => number;
  private commitments: DelegatedCommitment[] = [];
  private bodyDedup = new Map<string, NoticeBodyDedupEntry>();
  private backstopDedup = new Map<string, NoticeDedupEntry>();
  private settledAuditLog: DelegatedFollowUpAuditRecord[] = [];

  constructor(store: Store, opts: { now?: () => number } = {}) {
    this.store = store;
    this.now = opts.now ?? (() => Date.now());
    this.loadCommitments();
    this.loadBodyDedup();
    this.loadBackstopDedup();
  }

  private loadCommitments(): void {
    try {
      const raw = this.store.getSetting<unknown>(SETTING_DELEGATED_COMMITMENTS);
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const c = item as Partial<DelegatedCommitment>;
        if (typeof c.commitmentId !== "string" || !c.commitmentId || typeof c.agentKey !== "string" || !c.agentKey || typeof c.agentHandle !== "string" || typeof c.userOriginalRequest !== "string" || typeof c.delegatedText !== "string" || !isValidCommitmentStatus(c.status) || typeof c.createdAt !== "number" || typeof c.updatedAt !== "number") {
          continue;
        }
        this.commitments.push({
          commitmentId: c.commitmentId,
          agentKey: c.agentKey,
          agentHandle: c.agentHandle,
          userOriginalRequest: c.userOriginalRequest,
          delegatedText: c.delegatedText,
          ...(typeof c.reminderId === "string" && c.reminderId ? { reminderId: c.reminderId } : {}),
          status: c.status,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
          ...(typeof c.lastPausedNoticeHash === "string" && c.lastPausedNoticeHash ? { lastPausedNoticeHash: c.lastPausedNoticeHash } : {}),
          pauseCount: typeof c.pauseCount === "number" && Number.isFinite(c.pauseCount) && c.pauseCount >= 0 ? Math.floor(c.pauseCount) : 0,
          ...(typeof c.lastObservedEventId === "string" && c.lastObservedEventId ? { lastObservedEventId: c.lastObservedEventId } : {}),
        });
      }
      if (this.commitments.length > MAX_DELEGATED_COMMITMENTS) {
        this.commitments = this.commitments.slice(-MAX_DELEGATED_COMMITMENTS);
      }
    } catch {
      // Non-fatal: corrupt or inaccessible KV never blocks boot.
    }
  }

  private persistCommitments(): void {
    try {
      this.store.putSetting(SETTING_DELEGATED_COMMITMENTS, this.commitments);
    } catch {
      // Non-fatal during shutdown or closed DB.
    }
  }

  private loadBodyDedup(): void {
    try {
      const raw = this.store.getSetting<unknown>(SETTING_NOTICE_BODY_DEDUP);
      if (!Array.isArray(raw)) return;
      for (const entry of raw) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [scopeKey, val] = entry;
        if (typeof scopeKey !== "string" || !scopeKey || !val || typeof val !== "object") continue;
        const rec = val as Partial<NoticeBodyDedupEntry>;
        if (typeof rec.scopeKey !== "string" || typeof rec.interactionToken !== "string" || typeof rec.lastEventId !== "string" || typeof rec.normalizedBodyHash !== "string" || typeof rec.noticeId !== "string" || typeof rec.updatedAt !== "number") {
          continue;
        }
        this.bodyDedup.set(scopeKey, { scopeKey: rec.scopeKey, interactionToken: rec.interactionToken, lastEventId: rec.lastEventId, normalizedBodyHash: rec.normalizedBodyHash, noticeId: rec.noticeId, updatedAt: rec.updatedAt });
      }
      this.trimMap(this.bodyDedup, MAX_NOTICE_BODY_DEDUP_ENTRIES);
    } catch {
      // Non-fatal.
    }
  }

  private persistBodyDedup(): void {
    try {
      this.store.putSetting(SETTING_NOTICE_BODY_DEDUP, [...this.bodyDedup.entries()]);
    } catch {
      // Non-fatal.
    }
  }

  private loadBackstopDedup(): void {
    try {
      const raw = this.store.getSetting<unknown>(SETTING_NOTICE_DEDUP_STATE);
      if (!Array.isArray(raw)) return;
      for (const entry of raw) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [scopeKey, val] = entry;
        if (typeof scopeKey !== "string" || !scopeKey || !val || typeof val !== "object") continue;
        const rec = val as Partial<NoticeDedupEntry>;
        if (typeof rec.textHash !== "string" || typeof rec.stateFingerprint !== "string" || typeof rec.noticeId !== "string") {
          continue;
        }
        this.backstopDedup.set(scopeKey, { textHash: rec.textHash, stateFingerprint: rec.stateFingerprint, noticeId: rec.noticeId });
      }
      this.trimMap(this.backstopDedup, MAX_NOTICE_DEDUP_ENTRIES);
    } catch {
      // Non-fatal.
    }
  }

  private persistBackstopDedup(): void {
    try {
      this.store.putSetting(SETTING_NOTICE_DEDUP_STATE, [...this.backstopDedup.entries()]);
    } catch {
      // Non-fatal.
    }
  }

  private trimMap<K, V>(map: Map<K, V>, cap: number): void {
    while (map.size > cap) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  registerCommitment(input: RegisterCommitmentInput): DelegatedCommitment {
    const ts = this.now();
    const userOriginalRequest = clip(input.userOriginalRequest.trim() || input.delegatedText.trim(), COMMITMENT_TEXT_MAX_CHARS);
    const delegatedText = clip(input.delegatedText.trim() || userOriginalRequest, COMMITMENT_TEXT_MAX_CHARS);

    if (input.mergeExisting && input.reminderId) {
      const existing = [...this.commitments]
        .reverse()
        .find((c) => c.agentKey === input.agentKey && isActiveCommitmentStatus(c.status) && !c.reminderId);
      if (existing) {
        existing.reminderId = input.reminderId;
        existing.updatedAt = ts;
        if (input.agentHandle) existing.agentHandle = input.agentHandle;
        this.persistCommitments();
        return { ...existing };
      }
    }

    const commitment: DelegatedCommitment = {
      commitmentId: `cmt_${randomUUID().replace(/-/g, "").slice(0, COMMITMENT_ID_HEX_LEN)}`,
      agentKey: input.agentKey,
      agentHandle: input.agentHandle,
      userOriginalRequest,
      delegatedText,
      ...(input.reminderId ? { reminderId: input.reminderId } : {}),
      status: "watching",
      createdAt: ts,
      updatedAt: ts,
      pauseCount: 0,
    };
    this.commitments.push(commitment);

    // Keep per-agent active commitments bounded (oldest un-reminded entries superseded first).
    const activeForThisAgent = this.commitments.filter(
      (c) => c.agentKey === input.agentKey && isActiveCommitmentStatus(c.status),
    );
    if (activeForThisAgent.length > MAX_ACTIVE_COMMITMENTS_PER_AGENT) {
      const overflow = activeForThisAgent.length - MAX_ACTIVE_COMMITMENTS_PER_AGENT;
      for (let i = 0; i < overflow; i += 1) {
        activeForThisAgent[i]!.status = "cancelled";
        activeForThisAgent[i]!.updatedAt = ts;
      }
    }

    if (this.commitments.length > MAX_DELEGATED_COMMITMENTS) {
      const inactiveIdx = this.commitments.findIndex((c) => !isActiveCommitmentStatus(c.status));
      if (inactiveIdx >= 0) this.commitments.splice(inactiveIdx, 1);
      else this.commitments.shift();
    }
    this.persistCommitments();
    return { ...commitment };
  }

  activeForAgent(agentKey: string): DelegatedCommitment[] {
    return this.commitments
      .filter((c) => c.agentKey === agentKey && isActiveCommitmentStatus(c.status))
      .map((c) => ({ ...c }));
  }

  hasActiveForAgent(agentKey: string): boolean {
    return this.commitments.some((c) => c.agentKey === agentKey && isActiveCommitmentStatus(c.status));
  }

  listAll(): DelegatedCommitment[] {
    return this.commitments.map((c) => ({ ...c }));
  }

  /**
   * Computes a stable user-originated interaction token incorporating the latest commitment
   * identity (`commitmentId` + `reminderId`). Transient `onBlocked()` pause updates never
   * mutate these fields, so repeated pause bursts stay strictly deduplicated.
   */
  interactionTokenForAgent(agentKey: string, baseToken: string): string {
    for (let i = this.commitments.length - 1; i >= 0; i -= 1) {
      const c = this.commitments[i]!;
      if (c.agentKey === agentKey) {
        return `${baseToken}|${c.commitmentId}:${c.reminderId ?? ""}`;
      }
    }
    return baseToken;
  }

  /** Marks active commitments paused during a transient `blocked`/quota pause without destroying them. */
  markPausedBlocked(
    agentKey: string,
    opts: { noticeHash?: string; lastEventId?: string },
  ): DelegatedCommitment[] {
    const ts = this.now();
    const updated: DelegatedCommitment[] = [];
    for (const c of this.commitments) {
      if (c.agentKey !== agentKey || !isActiveCommitmentStatus(c.status)) continue;
      c.status = "paused_blocked";
      c.pauseCount += 1;
      if (opts.noticeHash) c.lastPausedNoticeHash = opts.noticeHash;
      if (opts.lastEventId) c.lastObservedEventId = opts.lastEventId;
      c.updatedAt = ts;
      updated.push({ ...c });
    }
    if (updated.length > 0) this.persistCommitments();
    return updated;
  }

  /**
   * Evaluates active commitments on `onStopped()`:
   * - Completes commitments only when a substantive delivery or non-quota terminal verdict is reached.
   * - Keeps commitments alive (`watching` or `paused_blocked`) while waiting for recovery, still
   *   running, making intermediate progress, or lacking a substantive outcome.
   */
  recordStoppedOutcome(
    agentKey: string,
    opts: {
      verdict: NoticeVerdict;
      lastEventId?: string;
      hasSubstantiveOutcome: boolean;
      isQuotaPause?: boolean;
    },
  ): { settled: DelegatedCommitment[]; keptWatching: DelegatedCommitment[] } {
    const ts = this.now();
    const shouldKeepAlive =
      opts.isQuotaPause === true ||
      opts.verdict === "paused" ||
      opts.verdict === "running" ||
      opts.verdict === "progress" ||
      (opts.verdict === "stopped" && !opts.hasSubstantiveOutcome);

    const settled: DelegatedCommitment[] = [];
    const keptWatching: DelegatedCommitment[] = [];
    let changed = false;

    for (const c of this.commitments) {
      if (c.agentKey !== agentKey || !isActiveCommitmentStatus(c.status)) continue;
      changed = true;
      if (opts.lastEventId) c.lastObservedEventId = opts.lastEventId;
      c.updatedAt = ts;
      if (shouldKeepAlive) {
        c.status = opts.verdict === "paused" || opts.isQuotaPause ? "paused_blocked" : "watching";
        keptWatching.push({ ...c });
      } else {
        c.status = "completed";
        settled.push({ ...c });
      }
    }
    if (changed) this.persistCommitments();
    return { settled, keptWatching };
  }

  cancelByReminderId(reminderId: string): boolean {
    const ts = this.now();
    let changed = false;
    for (const c of this.commitments) {
      if (c.reminderId === reminderId && isActiveCommitmentStatus(c.status)) {
        c.status = "cancelled";
        c.updatedAt = ts;
        changed = true;
      }
    }
    if (changed) this.persistCommitments();
    return changed;
  }

  checkNoticeBodyDedup(input: NoticeBodyDedupCheckInput): {
    suppress: boolean;
    normalizedBodyHash: string;
    priorNoticeId?: string;
  } {
    const previous = this.bodyDedup.get(input.scopeKey);
    const res = shouldSuppressRepeatedNoticeBody(previous, input);
    return {
      suppress: res.suppress,
      normalizedBodyHash: res.normalizedBodyHash,
      ...(res.suppress && previous ? { priorNoticeId: previous.noticeId } : {}),
    };
  }

  recordNoticeBodyDedup(entry: Omit<NoticeBodyDedupEntry, "updatedAt">): void {
    if (!entry.normalizedBodyHash) return;
    this.bodyDedup.delete(entry.scopeKey);
    this.bodyDedup.set(entry.scopeKey, { ...entry, updatedAt: this.now() });
    this.trimMap(this.bodyDedup, MAX_NOTICE_BODY_DEDUP_ENTRIES);
    this.persistBodyDedup();
  }

  getBackstopDedup(scopeKey: string): NoticeDedupEntry | undefined {
    return this.backstopDedup.get(scopeKey);
  }

  recordBackstopDedup(scopeKey: string, entry: NoticeDedupEntry): void {
    this.backstopDedup.delete(scopeKey);
    this.backstopDedup.set(scopeKey, entry);
    this.trimMap(this.backstopDedup, MAX_NOTICE_DEDUP_ENTRIES);
    this.persistBackstopDedup();
  }

  deleteBackstopDedup(scopeKey: string): boolean {
    if (!this.backstopDedup.delete(scopeKey)) return false;
    this.persistBackstopDedup();
    return true;
  }

  recordSettledAudit(entry: MailboxEntry): DelegatedFollowUpAuditRecord {
    const meta = entry.meta ?? {};
    const record: DelegatedFollowUpAuditRecord = {
      entryId: entry.id,
      ...(typeof meta.commitmentId === "string" ? { commitmentId: meta.commitmentId } : {}),
      ...(typeof meta.agentKey === "string" ? { agentKey: meta.agentKey } : {}),
      ...(typeof meta.noticeId === "string" ? { noticeId: meta.noticeId } : {}),
      ...(typeof meta.verdict === "string" ? { verdict: meta.verdict } : {}),
      summary: entry.text,
      settledAt: this.now(),
    };
    this.settledAuditLog.push(record);
    if (this.settledAuditLog.length > MAX_FOLLOW_THROUGH_AUDITS) {
      this.settledAuditLog.splice(0, this.settledAuditLog.length - MAX_FOLLOW_THROUGH_AUDITS);
    }
    return record;
  }

  settledAudits(): DelegatedFollowUpAuditRecord[] {
    return this.settledAuditLog.map((r) => ({ ...r }));
  }
}
