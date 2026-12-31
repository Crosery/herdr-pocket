/**
 * Dedicated SQLite persistence store for Companion Phone Memos (`assistant_memos`).
 *
 * Strictly separated from `assistant_memories` (`memory_nodes.fact`, 480-char normalized facts):
 * - Preserves 100% verbatim user content (emojis, symbols, checklists, multiline text up to 32K chars).
 * - Maintains per-memo monotonic optimistic `version` + bounded pre-edit `previousVersions` history.
 * - Persists a monotonic store-wide `revision` in SQLite so reopening handles never resets revision to 0.
 * - Enforces version & state fencing on EVERY mutation (update, softDelete, restore, restoreVersion, purge).
 * - Supports idempotent create via `requestId` and safe soft delete (`deleted_at` ->「最近删除」).
 * - Defaults every manual note to `aiReferenceEnabled = false` so casual notes never trigger actions.
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ASSISTANT_MEMO_MAX_REVISIONS,
  advanceAssistantMemoClauseTimes,
  deriveAssistantMemoClauseTimesMap,
  deriveMemoTitleAndExcerpt,
  initAssistantMemoClauseTimes,
  searchAssistantMemos,
  selectAssistantReferenceableMemos,
  validateAssistantMemoContent,
  type AssistantMemoAiScope,
  type AssistantMemoCreateInput,
  type AssistantMemoListResponse,
  type AssistantMemoPatchInput,
  type AssistantMemoRecord,
  type AssistantMemoRevision,
} from "@herdr-pocket/protocol";

export class MemoStoreError extends Error {
  readonly status: number;
  readonly code: string;
  readonly current?: AssistantMemoRecord;
  constructor(status: number, code: string, message: string, current?: AssistantMemoRecord) {
    super(message);
    this.status = status;
    this.code = code;
    this.current = current;
  }
}

interface RawMemoRow {
  id: string;
  assistant_id: string;
  assistant_generation_uid?: string | null;
  project_id: string | null;
  project_generation_uid?: string | null;
  request_id: string | null;
  content: string;
  pinned: number;
  ai_reference_enabled: number;
  ai_scope: string;
  expires_at: number | null;
  linked_memory_node_id: string | null;
  version: number;
  previous_versions_json: string;
  created_at: number;
  updated_at: number;
  content_updated_at?: number | null;
  clause_times_json?: string | null;
  deleted_at: number | null;
}

function normalizeAiScope(raw: unknown, assistantId: string, projectId?: string | null): AssistantMemoAiScope {
  if (raw === "global" || raw === "project" || raw === "assistant") return raw;
  if (projectId) return "project";
  return assistantId === "main" ? "assistant" : "assistant";
}

function parseRevisions(raw: string): AssistantMemoRevision[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is AssistantMemoRevision => Boolean(x && typeof x === "object" && typeof (x as AssistantMemoRevision).content === "string" && typeof (x as AssistantMemoRevision).version === "number"))
      .slice(-ASSISTANT_MEMO_MAX_REVISIONS);
  } catch {
    return [];
  }
}

function parseClauseTimes(raw: string | null | undefined): Record<string, number> | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k && typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function rowToRecord(row: RawMemoRow): AssistantMemoRecord {
  const { title } = deriveMemoTitleAndExcerpt(row.content);
  const previousVersions = parseRevisions(row.previous_versions_json);
  const clauseUpdatedAt = parseClauseTimes(row.clause_times_json);
  return {
    id: row.id,
    assistantId: row.assistant_id,
    ...(row.assistant_generation_uid ? { assistantGenerationUid: row.assistant_generation_uid } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.project_generation_uid ? { projectGenerationUid: row.project_generation_uid } : {}),
    content: row.content,
    title,
    pinned: row.pinned === 1,
    aiReferenceEnabled: row.ai_reference_enabled === 1,
    aiScope: normalizeAiScope(row.ai_scope, row.assistant_id, row.project_id),
    expiresAt: row.expires_at,
    linkedMemoryNodeId: row.linked_memory_node_id,
    version: row.version,
    previousVersions,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    contentUpdatedAt: row.content_updated_at ?? (previousVersions.length > 0 ? row.updated_at : row.created_at),
    ...(clauseUpdatedAt ? { clauseUpdatedAt } : {}),
    deletedAt: row.deleted_at,
  };
}

export class AssistantMemoStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private resolveAssistantGeneration?: (assistantId: string) => string | null;
  private checkRetiredGeneration?: (assistantId: string, excludeGen: string | null) => boolean;

  constructor(db: DatabaseSync, opts?: { now?: () => number; resolveAssistantGeneration?: (assistantId: string) => string | null; hasRetiredGeneration?: (assistantId: string, excludeGen: string | null) => boolean }) {
    this.db = db;
    this.now = opts?.now ?? (() => Date.now());
    this.resolveAssistantGeneration = opts?.resolveAssistantGeneration;
    this.checkRetiredGeneration = opts?.hasRetiredGeneration;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_memo_meta (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO assistant_memo_meta (key, value) VALUES ('revision', 0);
      CREATE TABLE IF NOT EXISTS assistant_memos (
        id TEXT PRIMARY KEY,
        assistant_id TEXT NOT NULL,
        assistant_generation_uid TEXT,
        project_id TEXT,
        project_generation_uid TEXT,
        request_id TEXT,
        content TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        ai_reference_enabled INTEGER NOT NULL DEFAULT 0,
        ai_scope TEXT NOT NULL DEFAULT 'assistant',
        expires_at INTEGER,
        linked_memory_node_id TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        previous_versions_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        content_updated_at INTEGER,
        clause_times_json TEXT,
        deleted_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_memos_scope ON assistant_memos(assistant_id, deleted_at, pinned DESC, updated_at DESC);
      CREATE TABLE IF NOT EXISTS assistant_memo_clause_supersessions (
        memo_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        clause_text TEXT NOT NULL,
        replacement_fact TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (memo_id, content_hash, clause_text)
      );
    `);
    const cols = this.db.prepare("PRAGMA table_info(assistant_memos)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "assistant_generation_uid")) {
      this.db.exec("ALTER TABLE assistant_memos ADD COLUMN assistant_generation_uid TEXT;");
    }
    if (!cols.some((c) => c.name === "project_generation_uid")) {
      this.db.exec("ALTER TABLE assistant_memos ADD COLUMN project_generation_uid TEXT;");
    }
    if (!cols.some((c) => c.name === "request_id")) {
      this.db.exec("ALTER TABLE assistant_memos ADD COLUMN request_id TEXT;");
    }
    if (!cols.some((c) => c.name === "content_updated_at")) {
      this.db.exec("ALTER TABLE assistant_memos ADD COLUMN content_updated_at INTEGER;");
    }
    if (!cols.some((c) => c.name === "clause_times_json")) {
      this.db.exec("ALTER TABLE assistant_memos ADD COLUMN clause_times_json TEXT;");
    }
    this.db.exec("DROP INDEX IF EXISTS idx_assistant_memos_req;");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_assistant_memos_req_gen ON assistant_memos(assistant_id, COALESCE(assistant_generation_uid, ''), request_id) WHERE request_id IS NOT NULL;");
  }

  /** Binds the authoritative live specialist incarnation resolver so list/create/recall/mutations cannot inherit replaced projectIds. */
  bindGenerationResolver(
    resolver: (assistantId: string) => string | null,
    hasRetired?: (assistantId: string, excludeGen: string | null) => boolean,
  ): void {
    this.resolveAssistantGeneration = resolver;
    if (hasRetired) this.checkRetiredGeneration = hasRetired;
  }

  private hasRetiredGenerationFor(assistantId: string, liveGen: string | null): boolean {
    if (this.checkRetiredGeneration?.(assistantId, liveGen)) return true;
    const row = liveGen
      ? this.db.prepare("SELECT 1 FROM assistant_memos WHERE (assistant_id = ? AND assistant_generation_uid IS NOT NULL AND assistant_generation_uid != ?) OR (project_id = ? AND project_generation_uid IS NOT NULL AND project_generation_uid != ?) LIMIT 1").get(assistantId, liveGen, assistantId, liveGen)
      : this.db.prepare("SELECT 1 FROM assistant_memos WHERE (assistant_id = ? AND assistant_generation_uid IS NOT NULL) OR (project_id = ? AND project_generation_uid IS NOT NULL) LIMIT 1").get(assistantId, assistantId);
    return Boolean(row);
  }

  private resolveLiveGeneration(assistantId: string): string | null | undefined {
    const clean = assistantId.trim();
    if (!clean || clean === "main") return null;
    if (!this.resolveAssistantGeneration) return undefined;
    const g = this.resolveAssistantGeneration(clean);
    return typeof g === "string" && g.trim() ? g.trim() : null;
  }

  private assertGenerationFence(existing: AssistantMemoRecord, expectedGenerationUid: string | undefined): void {
    if (existing.assistantId === "main") return;
    if (expectedGenerationUid !== undefined) {
      const clean = expectedGenerationUid.trim() || null;
      if ((existing.assistantGenerationUid ?? null) !== clean) {
        throw new MemoStoreError(409, "generation_mismatch", "该专项助理已变更或重建，已阻止跨代修改", existing);
      }
    }
    const liveGen = this.resolveLiveGeneration(existing.assistantId);
    if (liveGen !== undefined && (!liveGen || existing.assistantGenerationUid !== liveGen)) {
      throw new MemoStoreError(409, "generation_mismatch", "该专项助理已停用或重建，历史代次备忘录仅可只读查看或复制到当前助理，不可原地修改", existing);
    }
  }

  getRevision(): number {
    const row = this.db.prepare("SELECT value FROM assistant_memo_meta WHERE key = 'revision'").get() as { value: number } | undefined;
    return typeof row?.value === "number" && Number.isFinite(row.value) ? row.value : 0;
  }

  private bumpRevision(): number {
    this.db.prepare("UPDATE assistant_memo_meta SET value = value + 1 WHERE key = 'revision'").run();
    return this.getRevision();
  }

  private assertExpectedVersion(existing: AssistantMemoRecord, expectedVersion: number | undefined, msg: string): void {
    if (expectedVersion !== undefined && expectedVersion !== existing.version) {
      throw new MemoStoreError(409, "version_conflict", msg, existing);
    }
  }

  private contentHash(content: string): string {
    return createHash("sha256").update(content).digest("hex").slice(0, 32);
  }

  private extractStandaloneClauses(content: string): Set<string> {
    const out = new Set<string>();
    for (const sent of content.split(/[。！？!?;；\r\n]+/)) {
      const s = sent.trim();
      if (!s) continue;
      out.add(s);
      const parts = s.split(/[,，]+/).map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        for (const p of parts) out.add(p);
      }
    }
    return out;
  }

  private pruneMissingSupersededClauses(memoId: string, content: string): void {
    const present = this.extractStandaloneClauses(content);
    const rows = this.db
      .prepare("SELECT clause_text FROM assistant_memo_clause_supersessions WHERE memo_id = ?")
      .all(memoId) as Array<{ clause_text: string }>;
    for (const row of rows) {
      if (!present.has(row.clause_text)) {
        this.db
          .prepare("DELETE FROM assistant_memo_clause_supersessions WHERE memo_id = ? AND clause_text = ?")
          .run(memoId, row.clause_text);
      }
    }
  }

  /**
   * Records a clause-level supersession bound to `(memo.id, exact standalone clauseText)`.
   * Preserves the user's handwritten note verbatim, survives unrelated edits (checklist toggle,
   * appending lines, reordering, pinning, or time), and automatically expires if the user
   * rewrites or removes that exact clause.
   */
  recordSupersededClause(memo: AssistantMemoRecord, clauseText: string, replacementFact: string): void {
    const cleanClause = clauseText.trim();
    if (!cleanClause || !this.extractStandaloneClauses(memo.content).has(cleanClause)) return;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO assistant_memo_clause_supersessions (memo_id, content_hash, clause_text, replacement_fact, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(memo.id, this.contentHash(cleanClause), cleanClause, replacementFact.trim().slice(0, 320), this.now());
  }

  /** Lists active superseded clauses that STILL appear verbatim as standalone clauses in `memo.content`. */
  listSupersededClauses(memo: AssistantMemoRecord): string[] {
    const present = this.extractStandaloneClauses(memo.content);
    const rows = this.db
      .prepare(
        `SELECT DISTINCT clause_text FROM assistant_memo_clause_supersessions WHERE memo_id = ? ORDER BY created_at ASC`,
      )
      .all(memo.id) as Array<{ clause_text: string }>;
    return rows.map((r) => r.clause_text).filter((c) => Boolean(c) && present.has(c));
  }

  /** Projects a memo's content for AI prompt/recall by marking ONLY verbatim superseded standalone clauses inline. */
  projectContentForAi(memo: AssistantMemoRecord): string {
    const clauses = this.listSupersededClauses(memo);
    if (clauses.length === 0) return memo.content;
    let projected = memo.content;
    for (const clause of clauses) {
      const marker = `[已失效·已被更正，不应采用：${clause}]`;
      if (projected.includes(marker)) continue;
      const escaped = clause.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(^|[。！？!?;；,，\\r\\n]\\s*)${escaped}(?=\\s*(?:$|[。！？!?;；,，\\r\\n]))`);
      if (re.test(projected)) {
        projected = projected.replace(re, `$1${marker}`);
      }
    }
    return projected;
  }

  get(id: string): AssistantMemoRecord | null {
    const cleanId = id.trim();
    if (!cleanId) return null;
    const row = this.db.prepare("SELECT * FROM assistant_memos WHERE id = ?").get(cleanId) as RawMemoRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** Looks up the active verbatim memo bound 1:1 to a unified cloud memory node. */
  findByLinkedMemoryNodeId(memoryNodeId: string): AssistantMemoRecord | null {
    const cleanId = memoryNodeId.trim();
    if (!cleanId) return null;
    const row = this.db
      .prepare("SELECT * FROM assistant_memos WHERE linked_memory_node_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1")
      .get(cleanId) as RawMemoRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** Binds or clears the 1:1 link between a verbatim memo and its canonical unified memory node. */
  setLinkedMemoryNodeId(memoId: string, memoryNodeId: string | null): void {
    const cleanMemoId = memoId.trim();
    if (!cleanMemoId) return;
    this.db
      .prepare("UPDATE assistant_memos SET linked_memory_node_id = ? WHERE id = ?")
      .run(memoryNodeId?.trim() || null, cleanMemoId);
  }

  list(filter?: { assistantId?: string; assistantGenerationUid?: string | null; includeAllGenerations?: boolean; includeDeleted?: boolean; deletedOnly?: boolean; q?: string }): AssistantMemoListResponse {
    const cleanAssistant = filter?.assistantId?.trim() || undefined;
    let targetGen: string | null | undefined;
    if (cleanAssistant && cleanAssistant !== "main" && !filter?.includeAllGenerations) {
      targetGen = filter?.assistantGenerationUid !== undefined ? filter.assistantGenerationUid : this.resolveLiveGeneration(cleanAssistant);
      if (targetGen === null) return { memos: [], revision: this.getRevision() };
    }
    const rows = this.db
      .prepare("SELECT * FROM assistant_memos ORDER BY pinned DESC, updated_at DESC")
      .all() as unknown as RawMemoRow[];
    const all = rows.map(rowToRecord);
    const hits = searchAssistantMemos(all, filter?.q ?? "", {
      assistantId: cleanAssistant,
      ...(targetGen !== undefined ? { assistantGenerationUid: targetGen } : {}),
      includeDeleted: filter?.includeDeleted,
      deletedOnly: filter?.deletedOnly,
    });
    return { memos: hits.map((h) => h.memo), revision: this.getRevision() };
  }

  listReferenceableForAssistant(ctx: {
    assistantId: string;
    assistantGenerationUid?: string | null;
    projectId?: string | null;
    projectGenerationUid?: string | null;
    nowMs?: number;
    isExternalGroup?: boolean;
    speakerRole?: "owner" | "external" | "system";
    query?: string;
    limit?: number;
  }): AssistantMemoRecord[] {
    const cleanAssistant = (ctx.assistantId || "main").trim() || "main";
    const targetGen =
      cleanAssistant === "main"
        ? undefined
        : ctx.assistantGenerationUid !== undefined
          ? ctx.assistantGenerationUid
          : this.resolveLiveGeneration(cleanAssistant);
    if (cleanAssistant !== "main" && targetGen === null) return [];
    const projGen =
      ctx.projectId && ctx.projectId.trim()
        ? ctx.projectGenerationUid !== undefined
          ? ctx.projectGenerationUid
          : this.resolveLiveGeneration(ctx.projectId)
        : undefined;
    const rows = this.db
      .prepare("SELECT * FROM assistant_memos WHERE deleted_at IS NULL AND ai_reference_enabled = 1 ORDER BY pinned DESC, updated_at DESC")
      .all() as unknown as RawMemoRow[];
    return selectAssistantReferenceableMemos(rows.map(rowToRecord), {
      assistantId: cleanAssistant,
      ...(targetGen !== undefined ? { assistantGenerationUid: targetGen } : {}),
      projectId: ctx.projectId,
      ...(projGen !== undefined ? { projectGenerationUid: projGen } : {}),
      nowMs: ctx.nowMs ?? this.now(),
      isExternalGroup: ctx.isExternalGroup,
      speakerRole: ctx.speakerRole,
      query: ctx.query,
      limit: ctx.limit,
    });
  }

  create(input: AssistantMemoCreateInput, _savedBy?: string): { memo: AssistantMemoRecord; revision: number; deduplicated?: boolean } {
    const check = validateAssistantMemoContent(input.content);
    if (!check.ok) throw new MemoStoreError(400, check.code, check.message);
    const assistantId = (input.assistantId ?? "main").trim() || "main";
    const requestedGen = typeof input.assistantGenerationUid === "string" && input.assistantGenerationUid.trim() ? input.assistantGenerationUid.trim() : undefined;
    const requestedProjGen = typeof input.projectGenerationUid === "string" && input.projectGenerationUid.trim() ? input.projectGenerationUid.trim() : undefined;
    const requestId = typeof input.requestId === "string" && input.requestId.trim() ? input.requestId.trim().slice(0, 128) : null;
    let genUid: string | null = null;
    if (assistantId !== "main") {
      // Preserve lost-ACK retry idempotency across pre-generation schema upgrades without silently adopting legacy rows.
      if (requestId && !requestedGen) {
        const legacyDup = this.db
          .prepare("SELECT * FROM assistant_memos WHERE assistant_id = ? AND assistant_generation_uid IS NULL AND request_id = ?")
          .get(assistantId, requestId) as RawMemoRow | undefined;
        if (legacyDup) {
          return { memo: rowToRecord(legacyDup), revision: this.getRevision(), deduplicated: true };
        }
      }
      const liveGen = this.resolveLiveGeneration(assistantId);
      if (liveGen !== undefined) {
        if (!liveGen) throw new MemoStoreError(409, "assistant_not_found", "该专项助理不存在或已停用，无法新建备忘录");
        if (requestedGen && requestedGen !== liveGen) throw new MemoStoreError(409, "generation_mismatch", "该专项助理已变更或重建，请刷新后再保存");
        if (!requestedGen && this.hasRetiredGenerationFor(assistantId, liveGen)) {
          throw new MemoStoreError(409, "generation_mismatch", "该专项助理已重建，请刷新当前席位后再保存备忘录");
        }
        genUid = liveGen;
      } else {
        genUid = requestedGen ?? null;
      }
    }
    if (requestId) {
      const dup = this.db
        .prepare("SELECT * FROM assistant_memos WHERE assistant_id = ? AND COALESCE(assistant_generation_uid, '') = ? AND request_id = ?")
        .get(assistantId, genUid ?? "", requestId) as RawMemoRow | undefined;
      if (dup) {
        return { memo: rowToRecord(dup), revision: this.getRevision(), deduplicated: true };
      }
    }
    const projectId = input.projectId?.trim() || (assistantId !== "main" ? assistantId : null);
    const aiReferenceEnabled = input.aiReferenceEnabled === true;
    const aiScope = normalizeAiScope(input.aiScope, assistantId, projectId);
    let projectGenUid: string | null = null;
    if (projectId) {
      if (assistantId !== "main" && projectId === assistantId) {
        projectGenUid = genUid;
      } else {
        const liveProjGen = this.resolveLiveGeneration(projectId);
        if (liveProjGen !== undefined) {
          if (aiScope === "project" && !liveProjGen) throw new MemoStoreError(409, "assistant_not_found", "目标专项助理不存在或已停用，无法按项目范围授权");
          if (requestedProjGen && requestedProjGen !== liveProjGen) throw new MemoStoreError(409, "generation_mismatch", "目标专项助理已重建，请刷新后再保存项目备忘录");
          projectGenUid = liveProjGen;
        } else {
          projectGenUid = requestedProjGen ?? null;
        }
      }
    }
    const expiresAt = typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt) ? Math.floor(input.expiresAt) : null;
    const now = this.now();
    const id = `memo_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
    const clauseTimesJson = JSON.stringify(initAssistantMemoClauseTimes(check.content, now));
    this.db
      .prepare(
        `INSERT INTO assistant_memos (
          id, assistant_id, assistant_generation_uid, project_id, project_generation_uid, request_id, content, pinned, ai_reference_enabled, ai_scope,
          expires_at, linked_memory_node_id, version, previous_versions_json, created_at, updated_at, content_updated_at, clause_times_json, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, '[]', ?, ?, ?, ?, NULL)`,
      )
      .run(id, assistantId, genUid, projectId, projectGenUid, requestId, check.content, input.pinned ? 1 : 0, aiReferenceEnabled ? 1 : 0, aiScope, expiresAt, now, now, now, clauseTimesJson);
    const revision = this.bumpRevision();
    return { memo: this.get(id)!, revision };
  }

  update(id: string, patch: AssistantMemoPatchInput, savedBy?: string): { memo: AssistantMemoRecord; revision: number } {
    const existing = this.get(id);
    if (!existing) throw new MemoStoreError(404, "not_found", "未找到这条备忘录");
    this.assertGenerationFence(existing, patch.expectedGenerationUid);
    if (existing.deletedAt != null) throw new MemoStoreError(409, "deleted", "这条备忘录已在最近删除中，请先恢复再编辑", existing);
    if (existing.assistantId !== "main" && patch.aiReferenceEnabled === true) {
      const liveGen = this.resolveLiveGeneration(existing.assistantId);
      if (liveGen !== undefined && (!liveGen || existing.assistantGenerationUid !== liveGen)) {
        throw new MemoStoreError(409, "generation_mismatch", "历史代次备忘录仅可查看或复制找回，不能授权给当前新助理", existing);
      }
    }
    this.assertExpectedVersion(existing, patch.expectedVersion, "这条备忘录已在另一端更新，请先核对最新内容");
    let nextContent = existing.content;
    let nextRevisions = existing.previousVersions;
    if (patch.content !== undefined) {
      const check = validateAssistantMemoContent(patch.content);
      if (!check.ok) throw new MemoStoreError(400, check.code, check.message);
      if (check.content !== existing.content) {
        nextRevisions = [
          ...existing.previousVersions,
          { version: existing.version, content: existing.content, savedAt: existing.contentUpdatedAt ?? existing.createdAt, ...(savedBy ? { savedBy } : {}) },
        ].slice(-ASSISTANT_MEMO_MAX_REVISIONS);
      }
      nextContent = check.content;
    }
    const nextPinned = patch.pinned !== undefined ? Boolean(patch.pinned) : existing.pinned;
    const nextAiRef = patch.aiReferenceEnabled !== undefined ? Boolean(patch.aiReferenceEnabled) : existing.aiReferenceEnabled;
    const nextProjectId = patch.projectId === null ? null : patch.projectId !== undefined ? (patch.projectId.trim() || null) : (existing.projectId ?? null);
    const nextAiScope = patch.aiScope !== undefined ? normalizeAiScope(patch.aiScope, existing.assistantId, nextProjectId) : existing.aiScope;
    let nextProjectGenUid: string | null = nextProjectId ? (existing.projectGenerationUid ?? null) : null;
    if (nextProjectId && nextProjectId !== existing.projectId) {
      const liveProjGen = this.resolveLiveGeneration(nextProjectId);
      if (liveProjGen !== undefined) {
        if (nextAiScope === "project" && !liveProjGen) throw new MemoStoreError(409, "assistant_not_found", "目标专项助理不存在或已停用", existing);
        nextProjectGenUid = liveProjGen;
      } else {
        nextProjectGenUid = patch.projectGenerationUid?.trim() || null;
      }
    }
    const nextExpiresAt = patch.expiresAt === null ? null : typeof patch.expiresAt === "number" && Number.isFinite(patch.expiresAt) ? Math.floor(patch.expiresAt) : (existing.expiresAt ?? null);
    const nextVersion = existing.version + 1;
    const now = this.now();
    const contentChanged = nextContent !== existing.content;
    const nextContentUpdatedAt = contentChanged ? now : (existing.contentUpdatedAt ?? existing.createdAt);
    const prevClauseMap = existing.clauseUpdatedAt ?? deriveAssistantMemoClauseTimesMap(existing);
    const nextClauseTimes = contentChanged
      ? advanceAssistantMemoClauseTimes(existing.content, nextContent, prevClauseMap, now, existing.contentUpdatedAt ?? existing.createdAt)
      : prevClauseMap;
    this.db
      .prepare(
        `UPDATE assistant_memos
         SET content = ?, pinned = ?, ai_reference_enabled = ?, ai_scope = ?, project_id = ?, project_generation_uid = ?,
             expires_at = ?, version = ?, previous_versions_json = ?, updated_at = ?, content_updated_at = ?, clause_times_json = ?
         WHERE id = ?`,
      )
      .run(nextContent, nextPinned ? 1 : 0, nextAiRef ? 1 : 0, nextAiScope, nextProjectId, nextProjectGenUid, nextExpiresAt, nextVersion, JSON.stringify(nextRevisions), now, nextContentUpdatedAt, JSON.stringify(nextClauseTimes), existing.id);
    if (contentChanged) this.pruneMissingSupersededClauses(existing.id, nextContent);
    const revision = this.bumpRevision();
    return { memo: this.get(existing.id)!, revision };
  }

  restoreVersion(id: string, targetVersion: number, savedBy?: string, expectedVersion?: number, expectedGenerationUid?: string): { memo: AssistantMemoRecord; revision: number } {
    const existing = this.get(id);
    if (!existing) throw new MemoStoreError(404, "not_found", "未找到这条备忘录");
    this.assertGenerationFence(existing, expectedGenerationUid);
    if (existing.deletedAt != null) throw new MemoStoreError(409, "deleted", "请先从最近删除中恢复这条备忘录", existing);
    this.assertExpectedVersion(existing, expectedVersion, "这条备忘录已有更新版本，请先刷新再决定是否回退");
    const target = existing.previousVersions.find((v) => v.version === targetVersion);
    if (!target) throw new MemoStoreError(404, "version_not_found", "未找到该历史版本", existing);
    return this.update(id, { expectedVersion: existing.version, ...(expectedGenerationUid !== undefined ? { expectedGenerationUid } : {}), content: target.content }, savedBy);
  }

  softDelete(id: string, expectedVersion?: number, expectedGenerationUid?: string): { memo: AssistantMemoRecord; revision: number } {
    const existing = this.get(id);
    if (!existing) throw new MemoStoreError(404, "not_found", "未找到这条备忘录");
    this.assertGenerationFence(existing, expectedGenerationUid);
    this.assertExpectedVersion(existing, expectedVersion, "这条备忘录已在另一端修改，已阻止基于旧版本的删除");
    if (existing.deletedAt != null) return { memo: existing, revision: this.getRevision() };
    const now = this.now();
    // Soft delete preserves verbatim content + versions in「最近删除」while immediately cutting off AI reference.
    this.db
      .prepare("UPDATE assistant_memos SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?")
      .run(now, now, existing.id);
    const revision = this.bumpRevision();
    return { memo: this.get(existing.id)!, revision };
  }

  restoreDeleted(id: string, expectedVersion?: number, expectedGenerationUid?: string): { memo: AssistantMemoRecord; revision: number } {
    const existing = this.get(id);
    if (!existing) throw new MemoStoreError(404, "not_found", "未找到这条备忘录");
    this.assertGenerationFence(existing, expectedGenerationUid);
    this.assertExpectedVersion(existing, expectedVersion, "这条备忘录状态已变更，请先刷新后再恢复");
    if (existing.deletedAt == null) {
      throw new MemoStoreError(409, "not_deleted", "这条备忘录不在最近删除中", existing);
    }
    const now = this.now();
    this.db
      .prepare("UPDATE assistant_memos SET deleted_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?")
      .run(now, existing.id);
    const revision = this.bumpRevision();
    return { memo: this.get(existing.id)!, revision };
  }

  purgeDeleted(id: string, expectedVersion?: number, expectedGenerationUid?: string): { deleted: boolean; revision: number } {
    const existing = this.get(id);
    if (!existing) return { deleted: false, revision: this.getRevision() };
    this.assertGenerationFence(existing, expectedGenerationUid);
    if (existing.deletedAt == null) {
      throw new MemoStoreError(409, "not_in_trash", "这条备忘录已不在最近删除中，禁止永久删除", existing);
    }
    this.assertExpectedVersion(existing, expectedVersion, "这条备忘录版本已变更，已阻止永久删除");
    this.db.prepare("DELETE FROM assistant_memos WHERE id = ?").run(existing.id);
    const revision = this.bumpRevision();
    return { deleted: true, revision };
  }
}
