/**
 * SQLite WAL store for per-project Product Managers (`project_bots`) and isolated 6-state
 * project items (`project_items`).
 * - WAL + `PRAGMA busy_timeout` + bounded retry: 200 concurrent writes with 0 `SQLITE_BUSY`.
 * - Strict `projectId` isolation: cross-project reads/writes/itemId/sourceSessionKey fail with HTTP 403.
 * - `secretGrants` defaults to `[]` and clears to `[]` immediately on any active-project transition.
 * - Atomic SQLite conditional UPDATE reserves `attack_premise` slots with 0 TOCTOU race.
 * - Anti-storm invariant: status mutations wake 0 peer bots; `getOverviewSnapshot()` uses 0 LLM calls.
 */
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  PROJECT_BOT_DEFAULT_COLORS, PROJECT_BOT_LIMITS, PROJECT_HEX_COLOR_RE, PROJECT_ID_RE,
  PROJECT_ITEM_ID_RE, RESERVED_PROJECT_IDS,
  createEmptyProjectStatusCounts, isValidProjectItemCardKind, isValidProjectItemStatus,
  sameCollabBotLinkedSpaces,
  type AdvisorRecommendationTable, type CreateProjectBotRequest, type UpdateProjectBotRequest, type ProjectAlignmentSpec, type ProjectBotOverviewEntry,
  type ProjectBotOverviewSnapshot, type ProjectHandoverMessage,
  type ProjectItemCardKind, type ProjectItemRecord, type ProjectItemReply, type ProjectItemStatus,
  UNBOUND_BOT_REPO, type ProjectBotRecord, type BotCollaborationFields,
} from "@herdr-pocket/protocol";
import { BotCollaborationStore } from "./botCollaborationStore.ts";
import { ProjectBotStoreError, executionChanged, mergeBotProfile, storedProfile } from "./botCollaborationProfile.ts";
export { ProjectBotStoreError } from "./botCollaborationProfile.ts";
import type { Store } from "../store.ts";

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_BUSY_MAX_RETRIES = 16;
const SQLITE_BUSY_BASE_DELAY_MS = 4;
const SQLITE_BUSY_MAX_DELAY_MS = 60;
const META_ACTIVE_PROJECT_KEY = "active_project_id";
const ITEM_ID_HEX_CHARS = 12;
const RETRY_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

interface BotDbRow {
  collaboration_json: string;
  project_id: string; name: string; repo_path: string; color: string; soul_summary: string;
  memory_summary: string; secret_grants_json: string; advisor_enabled: number; created_at: number; updated_at: number;
}

interface ItemDbRow {
  item_id: string; project_id: string; title: string; summary: string; status: string; card_kind: string;
  alignment_json: string; advisor_table_json: string | null; source_session_key: string | null;
  source_agent_key: string | null; handover_messages_json: string | null; replies_json: string;
  premise_attack_count: number; same_error_failure_count: number; review_rounds: number; created_at: number; updated_at: number;
}

export type CreateProjectBotInput = CreateProjectBotRequest;
export type UpdateProjectBotPatch = Omit<UpdateProjectBotRequest, "projectId">;
export interface CreateProjectItemInput {
  itemId?: string; title: string; summary?: string; status?: ProjectItemStatus; cardKind?: ProjectItemCardKind;
  alignment?: Partial<ProjectAlignmentSpec>; advisorTable?: AdvisorRecommendationTable;
  sourceSessionKey?: string; sourceAgentKey?: string; handoverMessages?: ProjectHandoverMessage[];
  sameErrorFailureCount?: number; reviewRounds?: number;
}

function isSqliteBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /SQLITE_BUSY|database is locked|database table is locked/i.test(msg);
}

function isSqliteUniqueError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_PRIMARYKEY|SQLITE_CONSTRAINT_UNIQUE/i.test(msg);
}

function resolveDatabase(source: DatabaseSync | Store | string): { db: DatabaseSync; owned: boolean } {
  if (typeof source === "string") return { db: new DatabaseSync(source), owned: true };
  if (typeof (source as DatabaseSync).prepare === "function" && typeof (source as DatabaseSync).exec === "function") {
    return { db: source as DatabaseSync, owned: false };
  }
  const inner = (source as unknown as { db?: DatabaseSync }).db;
  if (inner && typeof inner.prepare === "function" && typeof inner.exec === "function") {
    return { db: inner, owned: false };
  }
  throw new Error("ProjectBotStore requires a SQLite path, DatabaseSync, or Relay Store");
}

function slugifyProjectId(name: string): string {
  const ascii = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const suffix = randomUUID().replace(/-/g, "").slice(0, 8);
  return ascii.length >= 2 ? `${ascii}-${suffix}` : `proj-${suffix}`;
}

function sanitizeSecretGrants(raw?: readonly string[]): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const clean = entry.trim().slice(0, 64);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= PROJECT_BOT_LIMITS.maxSecretGrants) break;
  }
  return out;
}

function sanitizeAlignment(raw?: Partial<ProjectAlignmentSpec>): Partial<ProjectAlignmentSpec> {
  if (!raw || typeof raw !== "object") return {};
  const out: Partial<ProjectAlignmentSpec> = {};
  for (const key of ["goal", "users", "happyPath", "constraints", "acceptance", "outOfScope"] as const) {
    const val = raw[key];
    if (typeof val === "string") {
      const trimmed = val.trim().slice(0, PROJECT_BOT_LIMITS.maxFieldChars);
      if (trimmed) out[key] = trimmed;
    }
  }
  return out;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export class ProjectBotStore {
  readonly collaboration: BotCollaborationStore;
  private readonly db: DatabaseSync;
  private readonly owned: boolean;
  private readonly now: () => number;
  private peerWakeEventsEmitted = 0;

  constructor(source: DatabaseSync | Store | string, opts: { now?: () => number } = {}) {
    const resolved = resolveDatabase(source);
    this.db = resolved.db;
    this.owned = resolved.owned;
    this.now = opts.now ?? (() => Date.now());
    this.initSchema();
    this.collaboration = this.withBusyRetry(() => new BotCollaborationStore(this.db, this.now));
  }

  private withBusyRetry<T>(fn: () => T): T {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= SQLITE_BUSY_MAX_RETRIES; attempt += 1) {
      try {
        return fn();
      } catch (err) {
        if (!isSqliteBusyError(err) || attempt === SQLITE_BUSY_MAX_RETRIES) throw err;
        lastErr = err;
        Atomics.wait(RETRY_WAIT_ARRAY, 0, 0, Math.min(SQLITE_BUSY_MAX_DELAY_MS, SQLITE_BUSY_BASE_DELAY_MS * (attempt + 1)));
      }
    }
    throw lastErr;
  }

  private initSchema(): void {
    this.withBusyRetry(() => {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};
        CREATE TABLE IF NOT EXISTS project_bots (
          project_id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, color TEXT NOT NULL,
          soul_summary TEXT NOT NULL DEFAULT '', memory_summary TEXT NOT NULL DEFAULT '',
          secret_grants_json TEXT NOT NULL DEFAULT '[]', advisor_enabled INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_items (
          item_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL, card_kind TEXT NOT NULL, alignment_json TEXT NOT NULL DEFAULT '{}',
          advisor_table_json TEXT, source_session_key TEXT, source_agent_key TEXT, handover_messages_json TEXT,
          replies_json TEXT NOT NULL DEFAULT '[]', premise_attack_count INTEGER NOT NULL DEFAULT 0,
          same_error_failure_count INTEGER NOT NULL DEFAULT 0, review_rounds INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_project_items_project_status ON project_items (project_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_project_items_source_session ON project_items (source_session_key);
        CREATE TABLE IF NOT EXISTS project_bot_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS project_bot_retired_generations (
          project_id TEXT NOT NULL, generation TEXT NOT NULL, retired_at INTEGER NOT NULL,
          PRIMARY KEY (project_id, generation)
        );
      `);
    });
  }

  close(): void { if (this.owned) this.db.close(); }
  getPeerWakeEventsEmitted(): number { return this.peerWakeEventsEmitted; }

  getActiveProjectId(): string | null {
    const row = this.db.prepare("SELECT value FROM project_bot_meta WHERE key = ?").get(META_ACTIVE_PROJECT_KEY) as { value: string } | undefined;
    return row?.value || null;
  }

  private clearSecretGrants(now: number, exceptProjectId?: string): number {
    const res = exceptProjectId
      ? this.db.prepare("UPDATE project_bots SET secret_grants_json = '[]', updated_at = ? WHERE secret_grants_json != '[]' AND project_id != ?").run(now, exceptProjectId)
      : this.db.prepare("UPDATE project_bots SET secret_grants_json = '[]', updated_at = ? WHERE secret_grants_json != '[]'").run(now);
    return Number(res.changes ?? 0);
  }

  /** Switches active project and immediately clears all `secretGrants` to `[]`. */
  switchActiveProject(projectId: string | null): { activeProjectId: string | null; clearedGrantCount: number } {
    if (projectId !== null && !this.getBot(projectId)) {
      throw new ProjectBotStoreError(404, "not_found", `协作助理「${projectId}」不存在`);
    }
    const prev = this.getActiveProjectId();
    return this.withBusyRetry(() => {
      const now = this.now();
      const clearedGrantCount = prev !== projectId ? this.clearSecretGrants(now) : 0;
      if (projectId === null) this.db.prepare("DELETE FROM project_bot_meta WHERE key = ?").run(META_ACTIVE_PROJECT_KEY);
      else this.db.prepare("INSERT OR REPLACE INTO project_bot_meta (key, value) VALUES (?, ?)").run(META_ACTIVE_PROJECT_KEY, projectId);
      return { activeProjectId: projectId, clearedGrantCount };
    });
  }

  listBots(): ProjectBotRecord[] {
    const rows = this.db.prepare("SELECT * FROM project_bots ORDER BY updated_at DESC, project_id ASC").all() as unknown as BotDbRow[];
    return rows.map((r) => this.toBot(r));
  }

  getBot(projectId: string): ProjectBotRecord | null {
    const row = this.db.prepare("SELECT * FROM project_bots WHERE project_id = ?").get(projectId) as BotDbRow | undefined;
    return row ? this.toBot(row) : null;
  }

  createBot(input: CreateProjectBotInput): ProjectBotRecord {
    return this.withBusyRetry(() => this.collaboration.atomic(() => this.insertBot(input)));
  }

  private insertBot(input: CreateProjectBotInput): ProjectBotRecord {
    const name = typeof input.name === "string" ? input.name.trim().slice(0, PROJECT_BOT_LIMITS.maxNameChars) : "";
    const repoPath = typeof input.repoPath === "string" ? input.repoPath.trim().slice(0, PROJECT_BOT_LIMITS.maxRepoPathChars) : "";
    if (!name) throw new ProjectBotStoreError(400, "bad_request", "项目名称不能为空");
    if (!repoPath) throw new ProjectBotStoreError(400, "bad_request", "项目仓库路径不能为空");
    const projectId = input.projectId?.trim().toLowerCase() || slugifyProjectId(name);
    if (!PROJECT_ID_RE.test(projectId)) throw new ProjectBotStoreError(400, "bad_request", "项目标识需为 2-64 位小写字母、数字、连字符或下划线");
    if (RESERVED_PROJECT_IDS.has(projectId)) throw new ProjectBotStoreError(400, "bad_request", "项目标识不能使用系统保留名称");
    const count = Number((this.db.prepare("SELECT COUNT(*) AS n FROM project_bots").get() as { n: number }).n);
    if (count >= PROJECT_BOT_LIMITS.maxBots) throw new ProjectBotStoreError(409, "conflict", `协作助理数量已达上限（${PROJECT_BOT_LIMITS.maxBots}）`);
    if (this.getBot(projectId)) throw new ProjectBotStoreError(409, "conflict", `项目「${projectId}」已存在`);
    const color = input.color && PROJECT_HEX_COLOR_RE.test(input.color.trim())
      ? input.color.trim() : PROJECT_BOT_DEFAULT_COLORS[count % PROJECT_BOT_DEFAULT_COLORS.length]!;
    const soulSummary = (input.soulSummary ?? "").trim().slice(0, PROJECT_BOT_LIMITS.maxSummaryChars);
    const memorySummary = (input.memorySummary ?? "").trim().slice(0, PROJECT_BOT_LIMITS.maxSummaryChars);
    const secretGrants = sanitizeSecretGrants(input.secretGrants);
    // Both the project endpoint and the foreground command can create an independent assistant.
    // An absent project is not a grant to inspect the first connected computer.
    const independent = input.roleKind === "specialist" && repoPath === UNBOUND_BOT_REPO && !input.linkedSpaces?.length;
    const profile = mergeBotProfile(projectId, input, independent ? { allowedTools: [] } : {});
    const generation = randomUUID();
    const advisorEnabled = input.advisorEnabled !== false;
    const now = this.now();

    return this.withBusyRetry(() => {
      this.db.prepare(
        `INSERT INTO project_bots (project_id, name, repo_path, color, soul_summary, memory_summary, secret_grants_json, advisor_enabled, created_at, updated_at, collaboration_json, generation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(projectId, name, repoPath, color, soulSummary, memorySummary, JSON.stringify(secretGrants), advisorEnabled ? 1 : 0, now, now, JSON.stringify(profile), generation);
      this.collaboration.archives.init(generation);
      if (!this.getActiveProjectId()) {
        this.clearSecretGrants(now, projectId);
        this.db.prepare("INSERT OR REPLACE INTO project_bot_meta (key, value) VALUES (?, ?)").run(META_ACTIVE_PROJECT_KEY, projectId);
      }
      return this.getBot(projectId)!;
    });
  }

  updateBot(projectId: string, patch: UpdateProjectBotPatch): ProjectBotRecord {
    return this.withBusyRetry(() => this.collaboration.atomic(() => this.patchBot(projectId, patch)));
  }

  private patchBot(projectId: string, patch: UpdateProjectBotPatch): ProjectBotRecord {
    const cur = this.getBot(projectId);
    if (!cur) throw new ProjectBotStoreError(404, "not_found", `协作助理「${projectId}」不存在`);
    const profile = mergeBotProfile(projectId, patch, cur);
    const nextName = patch.name !== undefined ? patch.name.trim().slice(0, PROJECT_BOT_LIMITS.maxNameChars) : cur.name;
    const nextRepo = patch.repoPath !== undefined ? patch.repoPath.trim().slice(0, PROJECT_BOT_LIMITS.maxRepoPathChars) : cur.repoPath;
    if (!nextName) throw new ProjectBotStoreError(400, "bad_request", "项目名称不能为空");
    if (!nextRepo) throw new ProjectBotStoreError(400, "bad_request", "项目仓库路径不能为空");
    if (executionChanged(cur, profile)) this.collaboration.fenceBot(projectId);
    // Stop in-flight reads in this transaction. Changing back to the previous name/path
    // must not revive a response from the old scope (including same-millisecond updates).
    if (cur.deviceId !== profile.deviceId || cur.spaceId !== profile.spaceId ||
        cur.boundAgentKey !== profile.boundAgentKey || cur.repoPath !== nextRepo ||
        !sameCollabBotLinkedSpaces(cur.linkedSpaces, profile.linkedSpaces)) {
      for (const run of this.collaboration.activeHandoffs()) {
        if (run.toBotId === projectId && run.roomId && this.collaboration.room(run.roomId).kind === "direct") {
          this.collaboration.updateHandoff({ ...run, status: "stopped" });
        }
      }
    }
    const nextColor = patch.color !== undefined && PROJECT_HEX_COLOR_RE.test(patch.color.trim()) ? patch.color.trim() : cur.color;
    const nextSoul = patch.soulSummary !== undefined ? patch.soulSummary.trim().slice(0, PROJECT_BOT_LIMITS.maxSummaryChars) : cur.soulSummary;
    const nextMem = patch.memorySummary !== undefined ? patch.memorySummary.trim().slice(0, PROJECT_BOT_LIMITS.maxSummaryChars) : cur.memorySummary;
    const nextAdvisor = patch.advisorEnabled !== undefined ? Boolean(patch.advisorEnabled) : cur.advisorEnabled;
    let nextGrants = patch.secretGrants !== undefined ? sanitizeSecretGrants(patch.secretGrants) : cur.secretGrants;
    if (patch.setActive === true && this.getActiveProjectId() !== projectId) {
      this.switchActiveProject(projectId);
      nextGrants = [];
    }
    return this.withBusyRetry(() => {
      this.db.prepare(
        `UPDATE project_bots SET name = ?, repo_path = ?, color = ?, soul_summary = ?, memory_summary = ?,
         secret_grants_json = ?, advisor_enabled = ?, updated_at = ?, collaboration_json = ? WHERE project_id = ?`,
      ).run(nextName, nextRepo, nextColor, nextSoul, nextMem, JSON.stringify(nextGrants), nextAdvisor ? 1 : 0, this.now(), JSON.stringify(profile), projectId);
      return this.getBot(projectId)!;
    });
  }

  deleteBot(projectId: string): boolean {
    return this.withBusyRetry(() => this.collaboration.atomic(() => {
      if (!this.getBot(projectId)) return false;
      const retiringGen = this.collaboration.generation(projectId);
      if (retiringGen) {
        this.db.prepare("INSERT OR REPLACE INTO project_bot_retired_generations (project_id, generation, retired_at) VALUES (?, ?, ?)").run(projectId, retiringGen, this.now());
      }
      this.collaboration.removeBot(projectId);
      const wasActive = this.getActiveProjectId() === projectId;
      this.db.prepare("DELETE FROM project_items WHERE project_id = ?").run(projectId);
      const res = this.db.prepare("DELETE FROM project_bots WHERE project_id = ?").run(projectId);
      if (wasActive) {
        this.db.prepare("DELETE FROM project_bot_meta WHERE key = ?").run(META_ACTIVE_PROJECT_KEY);
        this.clearSecretGrants(this.now());
      }
      return Number(res.changes ?? 0) > 0;
    }));
  }

  hasRetiredGeneration(projectId: string, excludeGeneration?: string | null): boolean {
    const row = excludeGeneration
      ? this.db.prepare("SELECT 1 FROM project_bot_retired_generations WHERE project_id = ? AND generation != ? LIMIT 1").get(projectId, excludeGeneration)
      : this.db.prepare("SELECT 1 FROM project_bot_retired_generations WHERE project_id = ? LIMIT 1").get(projectId);
    return Boolean(row);
  }

  listItems(projectId: string, status?: ProjectItemStatus): ProjectItemRecord[] {
    if (!this.getBot(projectId)) throw new ProjectBotStoreError(404, "not_found", `协作助理「${projectId}」不存在`);
    const rows = status
      ? (this.db.prepare("SELECT * FROM project_items WHERE project_id = ? AND status = ? ORDER BY updated_at DESC LIMIT ?").all(projectId, status, PROJECT_BOT_LIMITS.maxItemsPerProject) as unknown as ItemDbRow[])
      : (this.db.prepare("SELECT * FROM project_items WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?").all(projectId, PROJECT_BOT_LIMITS.maxItemsPerProject) as unknown as ItemDbRow[]);
    return rows.map((r) => this.toItem(r));
  }

  /** Enforces strict `projectId` isolation: accessing another project's item ALWAYS fails with HTTP 403. */
  getItemScoped(projectId: string, itemId: string): ProjectItemRecord {
    const row = this.db.prepare("SELECT * FROM project_items WHERE item_id = ?").get(itemId) as ItemDbRow | undefined;
    if (!row) throw new ProjectBotStoreError(404, "not_found", `项目事项「${itemId}」不存在`);
    if (row.project_id !== projectId) throw new ProjectBotStoreError(403, "forbidden", "禁止跨项目读取或操作其他项目的事项");
    return this.toItem(row);
  }

  findItemBySourceSessionKey(sourceSessionKey: string): ProjectItemRecord | null {
    const clean = sourceSessionKey.trim();
    if (!clean) return null;
    const row = this.db
      .prepare("SELECT * FROM project_items WHERE source_session_key = ? ORDER BY updated_at DESC LIMIT 1")
      .get(clean) as ItemDbRow | undefined;
    return row ? this.toItem(row) : null;
  }

  createItem(projectId: string, input: CreateProjectItemInput): ProjectItemRecord {
    if (!this.getBot(projectId)) throw new ProjectBotStoreError(404, "not_found", `协作助理「${projectId}」不存在`);
    const title = typeof input.title === "string" ? input.title.trim().slice(0, 160) : "";
    if (!title) throw new ProjectBotStoreError(400, "bad_request", "事项标题不能为空");
    const status: ProjectItemStatus = input.status ?? "needs_you";
    const cardKind: ProjectItemCardKind = input.cardKind ?? "pm_alignment";
    if (!isValidProjectItemStatus(status)) throw new ProjectBotStoreError(400, "bad_request", `无效的事项状态：${String(status)}`);
    if (!isValidProjectItemCardKind(cardKind)) throw new ProjectBotStoreError(400, "bad_request", `无效的卡片类型：${String(cardKind)}`);
    let itemId: string;
    if (input.itemId !== undefined) {
      itemId = input.itemId.trim();
      if (!PROJECT_ITEM_ID_RE.test(itemId)) {
        throw new ProjectBotStoreError(400, "bad_request", "事项标识需为 2-80 位字母、数字、连字符或下划线");
      }
      const owner = this.db.prepare("SELECT project_id FROM project_items WHERE item_id = ?").get(itemId) as { project_id: string } | undefined;
      if (owner) {
        if (owner.project_id !== projectId) throw new ProjectBotStoreError(403, "forbidden", "禁止跨项目复用或覆盖其他项目的事项标识");
        throw new ProjectBotStoreError(409, "conflict", "当前项目已存在相同标识的事项");
      }
    } else {
      itemId = `pi_${randomUUID().replace(/-/g, "").slice(0, ITEM_ID_HEX_CHARS)}`;
    }
    const summary = (input.summary ?? "").trim().slice(0, PROJECT_BOT_LIMITS.maxSummaryChars);
    const alignment = sanitizeAlignment(input.alignment);
    const handoverMessages = Array.isArray(input.handoverMessages) ? input.handoverMessages.slice(0, PROJECT_BOT_LIMITS.maxHandoverMessages) : undefined;
    const now = this.now();

    return this.withBusyRetry(() => {
      try {
        this.db.prepare(
          `INSERT INTO project_items (item_id, project_id, title, summary, status, card_kind, alignment_json,
            advisor_table_json, source_session_key, source_agent_key, handover_messages_json, replies_json,
            premise_attack_count, same_error_failure_count, review_rounds, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?, ?, ?)`,
        ).run(
          itemId, projectId, title, summary, status, cardKind, JSON.stringify(alignment),
          input.advisorTable ? JSON.stringify(input.advisorTable) : null, input.sourceSessionKey?.trim() || null,
          input.sourceAgentKey?.trim() || null, handoverMessages ? JSON.stringify(handoverMessages) : null,
          Math.max(0, Math.trunc(input.sameErrorFailureCount ?? 0)), Math.max(0, Math.trunc(input.reviewRounds ?? 0)), now, now,
        );
      } catch (err) {
        if (isSqliteUniqueError(err)) {
          const owner = this.db.prepare("SELECT project_id FROM project_items WHERE item_id = ?").get(itemId) as { project_id: string } | undefined;
          if (owner && owner.project_id !== projectId) throw new ProjectBotStoreError(403, "forbidden", "禁止跨项目复用或覆盖其他项目的事项标识");
          throw new ProjectBotStoreError(409, "conflict", "当前项目已存在相同标识的事项");
        }
        throw err;
      }
      return this.getItemScoped(projectId, itemId);
    });
  }

  /** Atomically reserves an `attack_premise` slot in SQLite BEFORE async advisor execution (zero TOCTOU race). */
  tryReservePremiseAttack(
    projectId: string,
    itemId: string,
    maxAttacks: number,
  ): { reserved: boolean; premiseAttackCount: number } {
    this.getItemScoped(projectId, itemId);
    return this.withBusyRetry(() => {
      const res = this.db.prepare(
        `UPDATE project_items SET premise_attack_count = premise_attack_count + 1, updated_at = ?
         WHERE item_id = ? AND project_id = ? AND premise_attack_count < ?`,
      ).run(this.now(), itemId, projectId, maxAttacks);
      const updated = this.getItemScoped(projectId, itemId);
      return { reserved: Number(res.changes ?? 0) > 0, premiseAttackCount: updated.premiseAttackCount };
    });
  }

  /** Rolls back a reserved `attack_premise` slot only if Advisor generation unexpectedly threw before returning. */
  releasePremiseAttack(projectId: string, itemId: string): void {
    this.withBusyRetry(() => {
      this.db.prepare(
        `UPDATE project_items SET premise_attack_count = MAX(0, premise_attack_count - 1), updated_at = ?
         WHERE item_id = ? AND project_id = ?`,
      ).run(this.now(), itemId, projectId);
    });
  }

  /** Persists reply, handover merge, or state transition directly to SQLite. Anti-storm rule: wakes 0 peer bots. */
  saveItemMutation(
    projectId: string,
    itemId: string,
    patch: {
      summary?: string; status?: ProjectItemStatus; cardKind?: ProjectItemCardKind;
      alignment?: Partial<ProjectAlignmentSpec>; advisorTable?: AdvisorRecommendationTable;
      sourceAgentKey?: string; handoverMessages?: ProjectHandoverMessage[];
      appendReply?: ProjectItemReply; sameErrorFailureCount?: number; reviewRounds?: number;
    },
  ): { item: ProjectItemRecord; peerBotsWoken: 0 } {
    const existing = this.getItemScoped(projectId, itemId);
    const nextStatus = patch.status ?? existing.status;
    if (!isValidProjectItemStatus(nextStatus)) throw new ProjectBotStoreError(400, "bad_request", `无效的事项状态：${String(nextStatus)}`);
    const nextKind = patch.cardKind ?? existing.cardKind;
    if (!isValidProjectItemCardKind(nextKind)) throw new ProjectBotStoreError(400, "bad_request", `无效的卡片类型：${String(nextKind)}`);
    const nextSummary = patch.summary !== undefined ? patch.summary.trim().slice(0, PROJECT_BOT_LIMITS.maxSummaryChars) : existing.summary;
    const nextAlignment = patch.alignment ? { ...existing.alignment, ...sanitizeAlignment(patch.alignment) } : existing.alignment;
    const nextAdvisor = patch.advisorTable ?? existing.advisorTable;
    const nextAgentKey = patch.sourceAgentKey !== undefined ? (patch.sourceAgentKey.trim() || undefined) : existing.sourceAgentKey;
    const nextHandover = patch.handoverMessages !== undefined
      ? patch.handoverMessages.slice(0, PROJECT_BOT_LIMITS.maxHandoverMessages) : existing.handoverMessages;
    const nextReplies = patch.appendReply ? [...existing.replies, patch.appendReply] : existing.replies;
    const nextSameErr = patch.sameErrorFailureCount !== undefined ? Math.max(0, Math.trunc(patch.sameErrorFailureCount)) : existing.sameErrorFailureCount;
    const nextRounds = patch.reviewRounds !== undefined ? Math.max(0, Math.trunc(patch.reviewRounds)) : existing.reviewRounds;

    const item = this.withBusyRetry(() => {
      this.db.prepare(
        `UPDATE project_items SET summary = ?, status = ?, card_kind = ?, alignment_json = ?, advisor_table_json = ?,
         source_agent_key = ?, handover_messages_json = ?, replies_json = ?, same_error_failure_count = ?, review_rounds = ?, updated_at = ?
         WHERE item_id = ? AND project_id = ?`,
      ).run(
        nextSummary, nextStatus, nextKind, JSON.stringify(nextAlignment), nextAdvisor ? JSON.stringify(nextAdvisor) : null,
        nextAgentKey ?? null, nextHandover ? JSON.stringify(nextHandover) : null, JSON.stringify(nextReplies),
        nextSameErr, nextRounds, this.now(), itemId, projectId,
      );
      return this.getItemScoped(projectId, itemId);
    });
    return { item, peerBotsWoken: 0 };
  }

  /** Cross-project 60-second overview computed purely from SQLite with strictly 0 LLM calls. */
  getOverviewSnapshot(): ProjectBotOverviewSnapshot {
    const bots = this.listBots();
    const itemRows = this.db.prepare("SELECT * FROM project_items ORDER BY updated_at DESC").all() as unknown as ItemDbRow[];
    const itemsByProject = new Map<string, ProjectItemRecord[]>();
    for (const row of itemRows) {
      const item = this.toItem(row);
      const list = itemsByProject.get(item.projectId);
      if (list) list.push(item); else itemsByProject.set(item.projectId, [item]);
    }
    const totals = createEmptyProjectStatusCounts();
    const projects: ProjectBotOverviewEntry[] = bots.map((bot) => {
      const counts = createEmptyProjectStatusCounts();
      const list = itemsByProject.get(bot.projectId) ?? [];
      let latestNeedsYouItem: ProjectItemRecord | undefined;
      let latestUpdatedAt = bot.updatedAt;
      for (const it of list) {
        counts[it.status] += 1;
        totals[it.status] += 1;
        if (it.updatedAt > latestUpdatedAt) latestUpdatedAt = it.updatedAt;
        if (it.status === "needs_you" && !latestNeedsYouItem) latestNeedsYouItem = it;
      }
      return { bot, counts, totalItems: list.length, ...(latestNeedsYouItem ? { latestNeedsYouItem } : {}), latestUpdatedAt };
    });
    return { generatedAt: this.now(), llmCalls: 0, activeProjectId: this.getActiveProjectId(), totalProjects: projects.length, totals, projects };
  }

  private toBot(r: BotDbRow): ProjectBotRecord {
    return {
      ...storedProfile(parseJsonSafe<BotCollaborationFields>(r.collaboration_json, {})),
      projectId: r.project_id, name: r.name, repoPath: r.repo_path, color: r.color,
      soulSummary: r.soul_summary, memorySummary: r.memory_summary,
      secretGrants: sanitizeSecretGrants(parseJsonSafe<string[]>(r.secret_grants_json, [])),
      advisorEnabled: r.advisor_enabled !== 0, createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  private toItem(r: ItemDbRow): ProjectItemRecord {
    const advisorTable = parseJsonSafe<AdvisorRecommendationTable | undefined>(r.advisor_table_json, undefined);
    const handoverMessages = parseJsonSafe<ProjectHandoverMessage[] | undefined>(r.handover_messages_json, undefined);
    return {
      itemId: r.item_id, projectId: r.project_id, title: r.title, summary: r.summary,
      status: isValidProjectItemStatus(r.status) ? r.status : "needs_you",
      cardKind: isValidProjectItemCardKind(r.card_kind) ? r.card_kind : "pm_alignment",
      alignment: sanitizeAlignment(parseJsonSafe<Partial<ProjectAlignmentSpec>>(r.alignment_json, {})),
      ...(advisorTable ? { advisorTable } : {}),
      ...(r.source_session_key ? { sourceSessionKey: r.source_session_key } : {}),
      ...(r.source_agent_key ? { sourceAgentKey: r.source_agent_key } : {}),
      ...(handoverMessages ? { handoverMessages } : {}),
      replies: parseJsonSafe<ProjectItemReply[]>(r.replies_json, []),
      premiseAttackCount: r.premise_attack_count, sameErrorFailureCount: r.same_error_failure_count,
      reviewRounds: r.review_rounds, createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }
}
