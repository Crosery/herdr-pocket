/**
 * Layer 4 — Three-Tier Structured Persistent Memory & Nightly Silent Self-Consolidation.
 *
 * Persists three durable tiers in Relay SQLite (AES-256-GCM sealed):
 * 1. `owner_rules` (owner preferences & hard rules, priority-ranked, key-deduped)
 * 2. `profiles` (people & project dossiers, merged by entity key)
 * 3. `daily_notes` (daily interaction takeaways archived by `YYYY-MM-DD`)
 *
 * Security & Idempotency Invariants:
 * - Auto-generated `mem_key` values use SHA-256 digests (`<prefix>:h_<hex>`) so plaintext
 *   memory content NEVER leaks into unencrypted SQLite index columns.
 * - `runNightlyMemoryConsolidation()` marks promoted `daily_notes` `archived = 1` so Day 2+
 *   runs never re-promote the same note or inflate `mentionCount`, respects Relay's active
 *   IANA timezone, enforces same-day watermark idempotency, and emits `0` user notifications.
 * - `buildStablePromptBlock()` caches revision-frozen, `escapeTagPayload`-sanitized rules &
 *   profiles for direct injection into `compileSystemPrompt` without hurting prefix caching.
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ASSISTANT_FIVE_LAYER_LIMITS, DAILY_NOTE_RETENTION_DAYS, diffCalendarDaysUtc, isValidCalendarDateKey,
  type MemoryConsolidationResult, type StructuredMemoryEntry, type StructuredMemoryTier,
} from "@herdr-pocket/protocol";
import type { Sealer } from "./configstore.ts";
import { MemoryDismissals } from "./memoryDismissals.ts";
import { escapeTagPayload } from "./promptCompiler.ts";
import { formatLocalDateTime } from "./scheduledDispatch.ts";
import { zonedDateKey } from "./timezone.ts";

export { DAILY_NOTE_RETENTION_DAYS };

const VALID_TIERS = new Set<StructuredMemoryTier>(["owner_rules", "profiles", "daily_notes"]);
const MAX_KEY_CHARS = 96;
const MAX_CONTENT_CHARS = 2_000;
const MAX_SOURCE_CHARS = 80;
const MAX_TAGS = 12;
const MAX_TAG_CHARS = 32;
const ENTRY_ID_HEX_CHARS = 12;
const AUTO_KEY_HASH_HEX_CHARS = 16;
const DEFAULT_RULE_PRIORITY = 50;
const MIN_PRIORITY = 1;
const MAX_PRIORITY = 100;
const DEFAULT_CONFIDENCE = 0.8;
const PROMOTED_PROFILE_MIN_CONFIDENCE = 0.8;
const PROMOTED_RULE_MIN_CONFIDENCE = 0.85;
const CONFIDENCE_ROUND_DECIMALS = 3;
const LOW_VALUE_NOISE_CONFIDENCE_THRESHOLD = 0.3;
const NOISE_NOTE_RETENTION_DAYS = 1;
const REPEATED_PATTERN_MIN_MENTIONS = 2;
const PROMPT_MAX_OWNER_RULES = 12;
const PROMPT_MAX_PROFILES = 8;
const PROMPT_ENTRY_MAX_CHARS = 180;

const OWNER_RULE_TAGS = new Set(["rule", "owner_rule", "preference", "hard_rule", "红线", "偏好", "规则"]);
const PROFILE_TAGS = new Set(["profile", "person", "project", "entity", "人物", "项目", "档案"]);
const NOISE_TAGS = new Set(["noise", "transient", "temp", "ephemeral", "噪音", "临时"]);
const OWNER_RULE_SIGNAL_RE =
  /(?:^(?:偏好|红线|规则|原则|要求)[：:]|(?:以后都|一律|严禁|绝不要|不要再|必须先|优先用|always\s+use|never\s+use|hard\s+rule|prefer\s+))/i;
const PROFILE_SIGNAL_RE =
  /(?:^(?:person|project|人物|项目|协作者|同事)[：:]|(?:负责|维护|仓库|repo|maintainer|owner\s+of|主导))/i;

interface StructuredMemoryDbRow {
  id: string; tier: string; mem_key: string; date_key: string | null;
  priority: number; archived: number; payload: string; created_at: number; updated_at: number;
}
export interface StructuredMemoryStoreOptions { now?: () => number; tzOffsetMinutes?: number }
export interface UpsertStructuredMemoryInput {
  explicitRemember?: boolean;
  tier: StructuredMemoryTier; key?: string; content: string; priority?: number;
  tags?: string[]; dateKey?: string; source?: string; confidence?: number;
}
export interface StructuredMemoryListFilter {
  tier?: StructuredMemoryTier; dateKey?: string; query?: string; includeArchived?: boolean; limit?: number;
}
export interface NightlyConsolidationOptions {
  nowMs?: number; dateKey?: string; retentionDays?: number; tzOffsetMinutes?: number; force?: boolean;
}

function hashContentKey(prefix: string, content: string): string {
  const digest = createHash("sha256").update(content.trim().toLowerCase(), "utf8").digest("hex").slice(0, AUTO_KEY_HASH_HEX_CHARS);
  return `${prefix}:h_${digest}`;
}

function normalizeExplicitKey(raw: string, prefix: string, content: string): string {
  const clean = raw.trim().toLowerCase().replace(/[\r\n\t]+/g, " ").replace(/\s+/g, "-")
    .replace(/[^a-z0-9\u4e00-\u9fff._:-]/g, "").slice(0, MAX_KEY_CHARS);
  return clean || hashContentKey(prefix, content);
}

function normalizeTags(raw?: readonly string[]): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const t = item.trim().slice(0, MAX_TAG_CHARS);
    const low = t.toLowerCase();
    if (!t || seen.has(low)) continue;
    seen.add(low);
    out.push(t);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

const mergeTags = (a: readonly string[], b: readonly string[]): string[] => normalizeTags([...a, ...b]);
const clampPriority = (raw?: number): number =>
  typeof raw === "number" && Number.isFinite(raw) ? Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, Math.round(raw))) : DEFAULT_RULE_PRIORITY;
const clampConfidence = (raw?: number): number =>
  typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.min(1, Number(raw.toFixed(CONFIDENCE_ROUND_DECIMALS)))) : DEFAULT_CONFIDENCE;

function mergeProfileContent(existing: string, incoming: string): string {
  const prev = existing.trim();
  const next = incoming.trim();
  if (!prev) return next;
  if (!next || prev.includes(next)) return prev;
  if (next.includes(prev)) return next;
  const combined = `${prev}；${next}`;
  return combined.length <= MAX_CONTENT_CHARS ? combined : combined.slice(0, MAX_CONTENT_CHARS);
}

function inferProfileKeyFromNote(entry: StructuredMemoryEntry): string {
  if (/^(?:person|project):/i.test(entry.key)) return entry.key.toLowerCase();
  const tagged = /^(?:人物|项目|person|project)[：:]\s*([^\s，,。；;:：]{1,32})/i.exec(entry.content);
  if (tagged?.[1]) {
    const prefix = /^(?:项目|project)/i.test(entry.content) ? "project" : "person";
    return normalizeExplicitKey(`${prefix}:${tagged[1]}`, prefix, entry.content);
  }
  return hashContentKey("profile", entry.content);
}

function inferRuleKeyFromNote(entry: StructuredMemoryEntry): string {
  if (/^rule:/i.test(entry.key)) return entry.key.toLowerCase();
  if (/^[a-z0-9._:-]{3,48}$/i.test(entry.key) && !entry.key.startsWith("note:h_")) return `rule:${entry.key}`;
  return hashContentKey("rule", entry.content);
}

export class StructuredMemoryStore {
  private readonly db: DatabaseSync;
  private readonly sealer: Sealer;
  private readonly dismissals: MemoryDismissals;
  private readonly now: () => number;
  private readonly explicitTzOffsetMinutes?: number;
  private revision = 0;
  private promptBlockCache?: { revision: number; dismissed: string; text: string };

  constructor(db: DatabaseSync, sealer: Sealer, opts: StructuredMemoryStoreOptions = {}) {
    this.db = db;
    this.sealer = sealer;
    this.dismissals = new MemoryDismissals(db, sealer);
    this.now = opts.now ?? (() => Date.now());
    this.explicitTzOffsetMinutes =
      typeof opts.tzOffsetMinutes === "number" && Number.isInteger(opts.tzOffsetMinutes)
        ? opts.tzOffsetMinutes
        : undefined;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_structured_memory (
        id TEXT PRIMARY KEY, tier TEXT NOT NULL, mem_key TEXT NOT NULL, date_key TEXT,
        priority INTEGER NOT NULL DEFAULT 50, archived INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assistant_structured_memory_tier_key ON assistant_structured_memory (tier, mem_key);
      CREATE INDEX IF NOT EXISTS assistant_structured_memory_tier_date ON assistant_structured_memory (tier, date_key);
      CREATE TABLE IF NOT EXISTS assistant_memory_consolidation_runs (
        date_key TEXT PRIMARY KEY, ran_at INTEGER NOT NULL, result_json TEXT NOT NULL
      );
    `);
  }

  private resolveDateKey(epochMs: number, tzOffsetOverride?: number): string {
    const tz = tzOffsetOverride ?? this.explicitTzOffsetMinutes;
    if (typeof tz === "number" && Number.isInteger(tz)) return formatLocalDateTime(epochMs, tz).dateKey;
    return zonedDateKey(epochMs);
  }

  private bumpRevision(): void {
    this.revision += 1;
    this.promptBlockCache = undefined;
  }

  getRevision(): number { return this.revision; }

  private runImmediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const res = fn(); this.db.exec("COMMIT"); return res; }
    catch (err) { try { this.db.exec("ROLLBACK"); } catch { /* ignore */ } throw err; }
  }

  private sealEntry(entry: StructuredMemoryEntry): string {
    return JSON.stringify(this.sealer.seal(JSON.stringify(entry)));
  }

  private openEntry(row: StructuredMemoryDbRow): StructuredMemoryEntry | null {
    try {
      const plain = this.sealer.open(JSON.parse(row.payload) as { iv: string; tag: string; data: string });
      if (!plain) return null;
      const parsed = JSON.parse(plain) as StructuredMemoryEntry;
      return {
        ...parsed, id: row.id, tier: row.tier as StructuredMemoryTier, key: row.mem_key,
        ...(row.date_key ? { dateKey: row.date_key } : {}),
        priority: Number(row.priority), archived: Boolean(row.archived),
        createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      };
    } catch { return null; }
  }

  private saveEntryUnlocked(entry: StructuredMemoryEntry): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO assistant_structured_memory
         (id, tier, mem_key, date_key, priority, archived, payload, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(entry.id, entry.tier, entry.key, entry.dateKey ?? null, entry.priority, entry.archived ? 1 : 0, this.sealEntry(entry), entry.createdAt, entry.updatedAt);
  }

  private findActiveByTierAndKeyUnlocked(tier: StructuredMemoryTier, key: string, dateKey?: string): StructuredMemoryEntry | null {
    const row = (
      dateKey
        ? this.db.prepare("SELECT * FROM assistant_structured_memory WHERE tier = ? AND mem_key = ? AND date_key = ? AND archived = 0 LIMIT 1").get(tier, key, dateKey)
        : this.db.prepare("SELECT * FROM assistant_structured_memory WHERE tier = ? AND mem_key = ? AND archived = 0 LIMIT 1").get(tier, key)
    ) as unknown as StructuredMemoryDbRow | undefined;
    return row ? this.openEntry(row) : null;
  }

  private enforceTierCapUnlocked(tier: StructuredMemoryTier, dateKey?: string): void {
    if (tier === "owner_rules") {
      const n = Number((this.db.prepare("SELECT COUNT(*) AS n FROM assistant_structured_memory WHERE tier = 'owner_rules' AND archived = 0").get() as { n: number }).n);
      if (n > ASSISTANT_FIVE_LAYER_LIMITS.maxOwnerRules) {
        this.db.prepare("DELETE FROM assistant_structured_memory WHERE id IN (SELECT id FROM assistant_structured_memory WHERE tier = 'owner_rules' AND archived = 0 ORDER BY priority ASC, updated_at ASC LIMIT ?)").run(n - ASSISTANT_FIVE_LAYER_LIMITS.maxOwnerRules);
      }
    } else if (tier === "profiles") {
      const n = Number((this.db.prepare("SELECT COUNT(*) AS n FROM assistant_structured_memory WHERE tier = 'profiles' AND archived = 0").get() as { n: number }).n);
      if (n > ASSISTANT_FIVE_LAYER_LIMITS.maxProfiles) {
        this.db.prepare("DELETE FROM assistant_structured_memory WHERE id IN (SELECT id FROM assistant_structured_memory WHERE tier = 'profiles' AND archived = 0 ORDER BY updated_at ASC LIMIT ?)").run(n - ASSISTANT_FIVE_LAYER_LIMITS.maxProfiles);
      }
    } else if (tier === "daily_notes" && dateKey) {
      const n = Number((this.db.prepare("SELECT COUNT(*) AS n FROM assistant_structured_memory WHERE tier = 'daily_notes' AND date_key = ?").get(dateKey) as { n: number }).n);
      if (n > ASSISTANT_FIVE_LAYER_LIMITS.maxDailyNotesPerDay) {
        this.db.prepare("DELETE FROM assistant_structured_memory WHERE id IN (SELECT id FROM assistant_structured_memory WHERE tier = 'daily_notes' AND date_key = ? ORDER BY updated_at ASC LIMIT ?)").run(dateKey, n - ASSISTANT_FIVE_LAYER_LIMITS.maxDailyNotesPerDay);
      }
    }
  }

  upsert(input: UpsertStructuredMemoryInput): StructuredMemoryEntry {
    if (!VALID_TIERS.has(input?.tier)) throw new Error(`不支持的结构化记忆分层：${String(input?.tier)}`);
    const content = typeof input.content === "string" ? input.content.trim().slice(0, MAX_CONTENT_CHARS) : "";
    if (!content) throw new Error("记忆内容不能为空");
    const now = this.now();
    const tags = normalizeTags(input.tags);
    const priority = clampPriority(input.priority);
    const confidence = clampConfidence(input.confidence);
    const source = typeof input.source === "string" && input.source.trim() ? input.source.trim().slice(0, MAX_SOURCE_CHARS) : undefined;
    const dateKey = input.tier === "daily_notes"
      ? (input.dateKey && isValidCalendarDateKey(input.dateKey) ? input.dateKey.trim() : this.resolveDateKey(now))
      : undefined;
    const prefix = input.tier === "owner_rules" ? "rule" : input.tier === "profiles" ? "profile" : "note";
    // Never leak plaintext `content` into unencrypted `mem_key`: auto-generated keys use SHA-256 digests.
    const key = typeof input.key === "string" && input.key.trim()
      ? normalizeExplicitKey(input.key, prefix, content)
      : hashContentKey(prefix, content);
    const entry = this.runImmediate(() => {
      this.dismissals.admit(content, "global", input.explicitRemember === true);
      return this.upsertUnlocked({ tier: input.tier, key, content, priority, tags, dateKey, source, confidence, now });
    });
    if (input.tier === "owner_rules" || input.tier === "profiles") this.bumpRevision();
    return entry;
  }

  private upsertUnlocked(params: {
    tier: StructuredMemoryTier; key: string; content: string; priority: number; tags: string[];
    dateKey?: string; source?: string; confidence: number; now: number;
  }): StructuredMemoryEntry {
    const existing = this.findActiveByTierAndKeyUnlocked(params.tier, params.key, params.dateKey);
    if (existing) {
      const updated: StructuredMemoryEntry = {
        ...existing,
        content: params.tier === "profiles" ? mergeProfileContent(existing.content, params.content) : params.content,
        priority: Math.max(existing.priority, params.priority),
        tags: mergeTags(existing.tags, params.tags),
        confidence: Math.max(existing.confidence, params.confidence),
        mentionCount: existing.mentionCount + 1,
        ...(params.source ? { source: params.source } : {}),
        updatedAt: params.now,
      };
      this.saveEntryUnlocked(updated);
      return updated;
    }
    const entry: StructuredMemoryEntry = {
      id: `smem_${randomUUID().replace(/-/g, "").slice(0, ENTRY_ID_HEX_CHARS)}`,
      tier: params.tier, key: params.key, content: params.content, priority: params.priority, tags: params.tags,
      ...(params.dateKey ? { dateKey: params.dateKey } : {}),
      ...(params.source ? { source: params.source } : {}),
      confidence: params.confidence, mentionCount: 1, createdAt: params.now, updatedAt: params.now, archived: false,
    };
    this.saveEntryUnlocked(entry);
    this.enforceTierCapUnlocked(params.tier, params.dateKey);
    return entry;
  }

  upsertOwnerRule(input: Omit<UpsertStructuredMemoryInput, "tier">): StructuredMemoryEntry { return this.upsert({ ...input, tier: "owner_rules" }); }
  upsertProfile(input: Omit<UpsertStructuredMemoryInput, "tier">): StructuredMemoryEntry { return this.upsert({ ...input, tier: "profiles" }); }
  appendDailyNote(input: Omit<UpsertStructuredMemoryInput, "tier">): StructuredMemoryEntry { return this.upsert({ ...input, tier: "daily_notes" }); }

  list(filter: StructuredMemoryListFilter = {}): StructuredMemoryEntry[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.tier && VALID_TIERS.has(filter.tier)) { where.push("tier = ?"); args.push(filter.tier); }
    if (filter.dateKey && isValidCalendarDateKey(filter.dateKey)) { where.push("date_key = ?"); args.push(filter.dateKey.trim()); }
    if (!filter.includeArchived) where.push("archived = 0");
    const sql = `SELECT * FROM assistant_structured_memory ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY priority DESC, updated_at DESC`;
    let entries = (this.db.prepare(sql).all(...args) as unknown as StructuredMemoryDbRow[])
      .map((r) => this.openEntry(r))
      .filter((e): e is StructuredMemoryEntry => e !== null);
    if (typeof filter.query === "string" && filter.query.trim()) {
      const q = filter.query.trim().toLowerCase();
      entries = entries.filter((e) => e.key.toLowerCase().includes(q) || e.content.toLowerCase().includes(q) || e.tags.some((t) => t.toLowerCase().includes(q)));
    }
    if (typeof filter.limit === "number" && Number.isFinite(filter.limit) && filter.limit > 0) entries = entries.slice(0, Math.floor(filter.limit));
    return entries;
  }

  delete(id: string): boolean {
    const clean = typeof id === "string" ? id.trim() : "";
    if (!clean) return false;
    const deleted = Number(this.db.prepare("DELETE FROM assistant_structured_memory WHERE id = ?").run(clean).changes ?? 0) > 0;
    if (deleted) this.bumpRevision();
    return deleted;
  }

  /** Returns true when `content` matches a dismissed/forgotten global memory signature. */
  isDismissed(content: string): boolean {
    return this.dismissals.has(content, "global");
  }

  /** Updates an existing structured entry's content in place (used to keep owner_rules synced on mesh fact edits). */
  replaceEntryContent(id: string, nextContent: string): boolean {
    const cleanId = typeof id === "string" ? id.trim() : "";
    const content = typeof nextContent === "string" ? nextContent.trim().slice(0, MAX_CONTENT_CHARS) : "";
    if (!cleanId || !content) return false;
    const changed = this.runImmediate(() => {
      const row = this.db
        .prepare("SELECT * FROM assistant_structured_memory WHERE id = ? LIMIT 1")
        .get(cleanId) as unknown as StructuredMemoryDbRow | undefined;
      if (!row) return false;
      const entry = this.openEntry(row);
      if (!entry) return false;
      if (entry.content === content) return false;
      this.saveEntryUnlocked({ ...entry, content, updatedAt: this.now() });
      return true;
    });
    if (changed) this.bumpRevision();
    return changed;
  }

  getLastConsolidationDateKey(): string | null {
    const row = this.db.prepare("SELECT date_key FROM assistant_memory_consolidation_runs ORDER BY date_key DESC LIMIT 1").get() as { date_key: string } | undefined;
    return row?.date_key ?? null;
  }

  /**
   * Builds a revision-frozen, `escapeTagPayload`-sanitized static prompt block containing
   * durable `owner_rules` and `profiles` for `compileSystemPrompt` (zero timestamps/IDs,
   * preserving prefix KV-cache stability).
   */
  buildStablePromptBlock(opts: {
    maxRules?: number; maxProfiles?: number;
    excludeFact?: (text: string, key: string) => boolean;
  } = {}): string {
    const useDefaults = !opts.excludeFact && opts.maxRules === undefined && opts.maxProfiles === undefined;
    const dismissed = this.dismissals.revision;
    if (useDefaults && this.promptBlockCache?.revision === this.revision && this.promptBlockCache.dismissed === dismissed) {
      return this.promptBlockCache.text;
    }
    // Stop as soon as the budget is filled: the caller may reserve a deduplication key in the predicate.
    const select = (tier: StructuredMemoryTier, limit: number) => {
      const selected: StructuredMemoryEntry[] = [];
      for (const entry of this.list({ tier })) {
        if (selected.length >= limit) break;
        if (this.dismissals.has(entry.content, "global") || opts.excludeFact?.(entry.content, entry.key)) continue;
        selected.push(entry);
      }
      return selected;
    };
    const rules = select("owner_rules", opts.maxRules ?? PROMPT_MAX_OWNER_RULES);
    const profiles = select("profiles", opts.maxProfiles ?? PROMPT_MAX_PROFILES);
    if (rules.length === 0 && profiles.length === 0) {
      if (useDefaults) this.promptBlockCache = { revision: this.revision, dismissed, text: "" };
      return "";
    }
    const lines: string[] = [];
    if (rules.length > 0) {
      lines.push("【主人规则与偏好】");
      for (const r of rules) {
        const body = escapeTagPayload(r.content.replace(/[\r\n]+/g, " ").trim().slice(0, PROMPT_ENTRY_MAX_CHARS));
        lines.push(`- ${body}`);
      }
    }
    if (profiles.length > 0) {
      lines.push("【人物与项目档案】");
      for (const p of profiles) {
        const body = escapeTagPayload(p.content.replace(/[\r\n]+/g, " ").trim().slice(0, PROMPT_ENTRY_MAX_CHARS));
        lines.push(`- ${body}`);
      }
    }
    const text = lines.join("\n");
    if (useDefaults) this.promptBlockCache = { revision: this.revision, dismissed, text };
    return text;
  }

  /** Nightly silent self-consolidation: distills unpromoted notes -> rules/profiles, archives promoted notes, prunes stale noise, 0 notifications. */
  runNightlyMemoryConsolidation(opts: NightlyConsolidationOptions = {}): MemoryConsolidationResult {
    const nowMs = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : this.now();
    const dateKey = opts.dateKey && isValidCalendarDateKey(opts.dateKey)
      ? opts.dateKey.trim()
      : this.resolveDateKey(nowMs, opts.tzOffsetMinutes);
    const retentionDays = typeof opts.retentionDays === "number" && Number.isInteger(opts.retentionDays) && opts.retentionDays >= 1
      ? opts.retentionDays : DAILY_NOTE_RETENTION_DAYS;

    const result = this.runImmediate(() => {
      if (!opts.force) {
        const existingRun = this.db.prepare("SELECT date_key FROM assistant_memory_consolidation_runs WHERE date_key = ?").get(dateKey) as { date_key: string } | undefined;
        if (existingRun) {
          return { dateKey, skipped: true, processedNotes: 0, promotedRules: 0, updatedProfiles: 0, prunedNotes: 0, notificationsSent: 0 as const, ranAt: nowMs };
        }
      }

      const noteRows = this.db.prepare("SELECT * FROM assistant_structured_memory WHERE tier = 'daily_notes' ORDER BY date_key ASC, created_at ASC").all() as unknown as StructuredMemoryDbRow[];
      const notes = noteRows.map((r) => this.openEntry(r)).filter((e): e is StructuredMemoryEntry => e !== null);
      let processedNotes = 0, promotedRules = 0, updatedProfiles = 0, prunedNotes = 0;

      const keyDaySpread = new Map<string, Set<string>>();
      for (const n of notes) {
        if (!n.dateKey || n.archived || this.dismissals.has(n.content)) continue;
        const set = keyDaySpread.get(n.key) ?? new Set<string>();
        set.add(n.dateKey);
        keyDaySpread.set(n.key, set);
      }

      const deleteStmt = this.db.prepare("DELETE FROM assistant_structured_memory WHERE id = ?");
      const archiveStmt = this.db.prepare("UPDATE assistant_structured_memory SET archived = 1, updated_at = ? WHERE id = ?");
      for (const note of notes) {
        const ageDays = note.dateKey ? diffCalendarDaysUtc(dateKey, note.dateKey) : 0;
        const lowerTags = new Set(note.tags.map((t) => t.toLowerCase()));
        const isNoise = note.confidence < LOW_VALUE_NOISE_CONFIDENCE_THRESHOLD || [...lowerTags].some((t) => NOISE_TAGS.has(t));

        if ((ageDays !== null && ageDays > retentionDays) || (isNoise && (ageDays === null || ageDays >= NOISE_NOTE_RETENTION_DAYS))) {
          deleteStmt.run(note.id);
          prunedNotes += 1;
          continue;
        }
        if (note.archived || isNoise || this.dismissals.has(note.content)) continue;
        processedNotes += 1;

        const isProfile = [...lowerTags].some((t) => PROFILE_TAGS.has(t)) || PROFILE_SIGNAL_RE.test(note.content);
        const isRule =
          [...lowerTags].some((t) => OWNER_RULE_TAGS.has(t)) ||
          OWNER_RULE_SIGNAL_RE.test(note.content) ||
          note.mentionCount >= REPEATED_PATTERN_MIN_MENTIONS ||
          (keyDaySpread.get(note.key)?.size ?? 0) >= REPEATED_PATTERN_MIN_MENTIONS;

        if (isProfile) {
          this.upsertUnlocked({
            tier: "profiles", key: inferProfileKeyFromNote(note), content: note.content,
            priority: note.priority, tags: mergeTags(note.tags, ["consolidated"]),
            source: `nightly:${dateKey}`, confidence: Math.max(note.confidence, PROMOTED_PROFILE_MIN_CONFIDENCE), now: nowMs,
          });
          archiveStmt.run(nowMs, note.id);
          updatedProfiles += 1;
        } else if (isRule) {
          this.upsertUnlocked({
            tier: "owner_rules", key: inferRuleKeyFromNote(note), content: note.content,
            priority: Math.max(note.priority, DEFAULT_RULE_PRIORITY), tags: mergeTags(note.tags, ["consolidated"]),
            source: `nightly:${dateKey}`, confidence: Math.max(note.confidence, PROMOTED_RULE_MIN_CONFIDENCE), now: nowMs,
          });
          archiveStmt.run(nowMs, note.id);
          promotedRules += 1;
        }
      }

      const out: MemoryConsolidationResult = {
        dateKey, skipped: false, processedNotes, promotedRules, updatedProfiles, prunedNotes, notificationsSent: 0, ranAt: nowMs,
      };
      this.db.prepare("INSERT OR REPLACE INTO assistant_memory_consolidation_runs (date_key, ran_at, result_json) VALUES (?, ?, ?)").run(dateKey, nowMs, JSON.stringify(out));
      return out;
    });
    if (result.promotedRules > 0 || result.updatedProfiles > 0) this.bumpRevision();
    return result;
  }
}
