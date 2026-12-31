/**
 * Offline SQLite FTS5 Hybrid Retrieval Engine for Unified Memory (= Memo).
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync(":memory:")`) FTS5 virtual table:
 * - Zero external dependencies and zero native C++ addons.
 * - Zero plaintext written to disk: persistent storage remains AES-256-GCM sealed in
 *   the primary relay DB while this ephemeral in-memory SQLite FTS5 index delivers
 *   sub-millisecond BM25 full-text search across English identifiers and CJK bigrams.
 * - Hybrid ranking fuses weighted SQLite FTS5 `bm25()`, exponential recency decay,
 *   Tier-1 Core / pinned weighting, category/tag match bonus, and recall utility.
 */
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import {
  UNIFIED_MEMORY_CATEGORY_META,
  type UnifiedMemoryCategory,
  type UnifiedMemoryOrigin,
} from "@herdr-pocket/protocol";

export interface FtsIndexDocument {
  id: string;
  scope: string;
  category: UnifiedMemoryCategory;
  origin: UnifiedMemoryOrigin;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  recallCount: number;
  usefulCount: number;
  updatedAt: number;
}

export interface FtsHybridSearchOptions {
  scopes?: readonly string[];
  category?: UnifiedMemoryCategory;
  origin?: UnifiedMemoryOrigin;
  limit?: number;
  nowMs?: number;
}

export interface FtsHybridHit {
  id: string;
  score: number;
  bm25Score: number;
  recencyScore: number;
  pinBoost: number;
  categoryBoost: number;
  matchedTerms: string[];
}

export interface FtsHybridSearchResult {
  hits: FtsHybridHit[];
  queryMs: number;
  engine: "sqlite-fts5";
}

// ---------------------------------------------------------------------------
// Documented Hybrid Retrieval Weights & Constants
// ---------------------------------------------------------------------------

const MS_PER_DAY = 86_400_000;
const HYBRID_WEIGHT_BM25 = 0.58;
const HYBRID_WEIGHT_RECENCY = 0.18;
const HYBRID_PIN_BOOST = 0.14;
const HYBRID_CATEGORY_TAG_BOOST = 0.12;
const HYBRID_MAX_RECALL_UTILITY_BOOST = 0.08;
const HYBRID_RECALL_UTILITY_SCALE = 0.025;
/** Column weights for SQLite `bm25(unified_memory_fts, ...)` across (id, scope, cat, origin, title, content, tags, cjk_tokens). */
const BM25_WEIGHT_TITLE = 2.0;
const BM25_WEIGHT_CONTENT = 1.0;
const BM25_WEIGHT_TAGS = 1.6;
const BM25_WEIGHT_CJK = 1.25;
const DEFAULT_SEARCH_LIMIT = 24;
const MAX_QUERY_TERMS = 12;

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_.:/-]*/gi;
const CJK_STOP_CHARS = new Set([
  "的", "了", "在", "是", "我", "有", "和", "就", "人", "都", "一", "个", "上", "也",
  "很", "到", "说", "要", "去", "你", "会", "着", "看", "好", "这", "那", "吗", "呢",
  "吧", "啊", "哦", "嘛", "呀", "啦", "把", "被", "让", "给", "从", "对", "与", "及",
]);

/**
 * Produces space-separated CJK bigrams (plus unigrams for 1-char CJK runs) and normalized
 * ASCII tokens so SQLite FTS5 `unicode61` indexes Chinese phrases with full BM25 IDF scoring.
 */
export function buildFtsCjkTokens(text: string): string {
  if (!text) return "";
  const tokens: string[] = [];
  for (const m of text.matchAll(CJK_RUN_RE)) {
    const chars = [...m[0]];
    if (chars.length === 1) {
      tokens.push(chars[0]!);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.push(`${chars[i]}${chars[i + 1]}`);
    }
    // Include single characters for short 2-3 char runs so single-character lookups still match.
    if (chars.length <= 3) {
      for (const ch of chars) {
        if (!CJK_STOP_CHARS.has(ch)) tokens.push(ch);
      }
    }
  }
  return tokens.join(" ");
}

/** Extracts clean, FTS5-safe query terms across ASCII words and CJK bigrams/characters. */
export function extractFtsQueryTerms(rawQuery: string): {
  asciiTerms: string[];
  cjkBigrams: string[];
  cjkSingleChars: string[];
  allDisplayTerms: string[];
} {
  const clean = (rawQuery ?? "").trim();
  if (!clean) return { asciiTerms: [], cjkBigrams: [], cjkSingleChars: [], allDisplayTerms: [] };

  const asciiSet = new Set<string>();
  for (const m of clean.toLowerCase().matchAll(ASCII_TOKEN_RE)) {
    const tok = m[0].replace(/^[_.:/-]+|[_.:/-]+$/g, "");
    if (tok.length >= 1) asciiSet.add(tok);
  }

  const bigramSet = new Set<string>();
  const singleSet = new Set<string>();
  for (const m of clean.matchAll(CJK_RUN_RE)) {
    const chars = [...m[0]];
    if (chars.length === 1) {
      singleSet.add(chars[0]!);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bg = `${chars[i]}${chars[i + 1]}`;
      if (CJK_STOP_CHARS.has(chars[i]!) && CJK_STOP_CHARS.has(chars[i + 1]!)) continue;
      bigramSet.add(bg);
    }
    if (bigramSet.size === 0) {
      for (const ch of chars) singleSet.add(ch);
    }
  }

  const asciiTerms = [...asciiSet].slice(0, MAX_QUERY_TERMS);
  const cjkBigrams = [...bigramSet].slice(0, MAX_QUERY_TERMS);
  const cjkSingleChars = [...singleSet].slice(0, MAX_QUERY_TERMS);
  const allDisplayTerms = [...asciiTerms, ...cjkBigrams, ...cjkSingleChars].slice(0, MAX_QUERY_TERMS);
  return { asciiTerms, cjkBigrams, cjkSingleChars, allDisplayTerms };
}

function quoteFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function buildFtsMatchExpression(
  terms: { asciiTerms: string[]; cjkBigrams: string[]; cjkSingleChars: string[] },
  mode: "AND" | "OR",
): string {
  const parts: string[] = [];
  for (const tok of terms.asciiTerms) {
    // Prefix search for tokens >= 3 chars improves incremental typing UX in the phone search bar.
    parts.push(tok.length >= 3 && /^[a-z0-9]+$/.test(tok) ? `${quoteFtsToken(tok)}*` : quoteFtsToken(tok));
  }
  for (const bg of terms.cjkBigrams) {
    parts.push(`cjk_tokens:${quoteFtsToken(bg)}`);
  }
  if (parts.length === 0) {
    for (const ch of terms.cjkSingleChars) {
      parts.push(`cjk_tokens:${quoteFtsToken(ch)}`);
    }
  }
  if (parts.length === 0) return "";
  return parts.join(` ${mode} `);
}

export class UnifiedMemoryFtsIndex {
  private readonly db: DatabaseSync;
  private readonly docs = new Map<string, FtsIndexDocument>();

  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(`
      CREATE VIRTUAL TABLE unified_memory_fts USING fts5(
        id UNINDEXED,
        scope UNINDEXED,
        category UNINDEXED,
        origin UNINDEXED,
        title,
        content,
        tags,
        cjk_tokens,
        tokenize='unicode61 remove_diacritics 2'
      );
    `);
  }

  get size(): number {
    return this.docs.size;
  }

  /** Atomically replaces the entire in-memory FTS5 index from the current decrypted document set. */
  rebuild(documents: readonly FtsIndexDocument[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM unified_memory_fts");
      this.docs.clear();
      const insert = this.db.prepare(
        `INSERT INTO unified_memory_fts (id, scope, category, origin, title, content, tags, cjk_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const doc of documents) {
        this.insertDocRow(insert, doc);
        this.docs.set(doc.id, doc);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  /** Incrementally inserts or updates one document in the FTS5 index. */
  upsert(doc: FtsIndexDocument): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM unified_memory_fts WHERE id = ?").run(doc.id);
      const insert = this.db.prepare(
        `INSERT INTO unified_memory_fts (id, scope, category, origin, title, content, tags, cjk_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      this.insertDocRow(insert, doc);
      this.docs.set(doc.id, doc);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  remove(id: string): void {
    if (!this.docs.has(id)) return;
    this.db.prepare("DELETE FROM unified_memory_fts WHERE id = ?").run(id);
    this.docs.delete(id);
  }

  private insertDocRow(
    stmt: ReturnType<DatabaseSync["prepare"]>,
    doc: FtsIndexDocument,
  ): void {
    const catLabel = UNIFIED_MEMORY_CATEGORY_META[doc.category].label;
    const tagsText = [catLabel, ...doc.tags].filter(Boolean).join(" ");
    const cjkSource = `${doc.title} ${doc.content} ${tagsText}`;
    stmt.run(
      doc.id,
      doc.scope,
      doc.category,
      doc.origin,
      doc.title,
      doc.content,
      tagsText,
      buildFtsCjkTokens(cjkSource),
    );
  }

  /**
   * Executes weighted SQLite FTS5 BM25 retrieval fused with exponential recency decay,
   * pinned/Core weighting, category/tag match bonus, and recall utility.
   */
  search(rawQuery: string, opts: FtsHybridSearchOptions = {}): FtsHybridSearchResult {
    const started = performance.now();
    const cleanQuery = (rawQuery ?? "").trim();
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? DEFAULT_SEARCH_LIMIT)));
    const nowMs = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const scopeSet = opts.scopes?.length ? new Set(opts.scopes) : null;

    if (!cleanQuery || this.docs.size === 0) {
      return { hits: [], queryMs: Number((performance.now() - started).toFixed(3)), engine: "sqlite-fts5" };
    }

    const terms = extractFtsQueryTerms(cleanQuery);
    const andExpr = buildFtsMatchExpression(terms, "AND");
    const orExpr = buildFtsMatchExpression(terms, "OR");

    const runFtsQuery = (expr: string, cap: number): Array<{ id: string; rawBm25: number }> => {
      if (!expr) return [];
      try {
        const sql = `
          SELECT id, bm25(
            unified_memory_fts,
            0.0, 0.0, 0.0, 0.0,
            ${BM25_WEIGHT_TITLE}, ${BM25_WEIGHT_CONTENT}, ${BM25_WEIGHT_TAGS}, ${BM25_WEIGHT_CJK}
          ) AS raw_bm25
          FROM unified_memory_fts
          WHERE unified_memory_fts MATCH ?
          ORDER BY raw_bm25 ASC
          LIMIT ?
        `;
        const rows = this.db.prepare(sql).all(expr, cap) as Array<{ id: string; raw_bm25: number }>;
        return rows.map((r) => ({ id: r.id, rawBm25: Number(r.raw_bm25) || 0 }));
      } catch {
        return [];
      }
    };

    const rawCandidateCap = Math.max(limit * 4, 48);
    const byId = new Map<string, number>();
    for (const row of runFtsQuery(andExpr, rawCandidateCap)) {
      byId.set(row.id, Math.abs(row.rawBm25));
    }
    // Broaden with OR when strict AND yields fewer than `limit` matches, preserving AND precision bonus.
    if (byId.size < limit && orExpr && orExpr !== andExpr) {
      for (const row of runFtsQuery(orExpr, rawCandidateCap)) {
        const mag = Math.abs(row.rawBm25);
        if (!byId.has(row.id)) byId.set(row.id, mag * 0.72);
      }
    }

    // Fallback for single-character CJK or exact symbol substrings not indexed by unicode61.
    const cleanLower = cleanQuery.toLowerCase();
    if (byId.size === 0) {
      for (const doc of this.docs.values()) {
        const hay = `${doc.title}\n${doc.content}\n${doc.tags.join(" ")}`.toLowerCase();
        if (hay.includes(cleanLower)) {
          byId.set(doc.id, 0.85);
        }
      }
    }

    const hits: FtsHybridHit[] = [];
    for (const [id, bm25Mag] of byId.entries()) {
      const doc = this.docs.get(id);
      if (!doc) continue;
      if (scopeSet && !scopeSet.has(doc.scope)) continue;
      if (opts.category && doc.category !== opts.category && !(opts.category === "core" && doc.pinned)) continue;
      if (opts.origin && doc.origin !== opts.origin) continue;

      const bm25Score = bm25Mag > 0 ? bm25Mag / (1 + bm25Mag) : 0.25;
      const halfLifeDays = UNIFIED_MEMORY_CATEGORY_META[doc.category].halfLifeDays;
      const ageDays = Math.max(0, (nowMs - doc.updatedAt) / MS_PER_DAY);
      const recencyScore = Math.exp((-Math.LN2 * ageDays) / halfLifeDays);
      const pinBoost = doc.pinned ? HYBRID_PIN_BOOST : 0;

      const catMeta = UNIFIED_MEMORY_CATEGORY_META[doc.category];
      const tagHit =
        doc.tags.some((t) => cleanLower.includes(t.toLowerCase()) || t.toLowerCase().includes(cleanLower)) ||
        cleanLower.includes(catMeta.shortLabel.toLowerCase()) ||
        cleanLower.includes(catMeta.label.toLowerCase());
      const categoryBoost = tagHit ? HYBRID_CATEGORY_TAG_BOOST : 0;

      const utilityBoost = Math.min(
        HYBRID_MAX_RECALL_UTILITY_BOOST,
        Math.log1p(Math.max(0, doc.recallCount) + Math.max(0, doc.usefulCount)) * HYBRID_RECALL_UTILITY_SCALE,
      );

      // Exact phrase match bonus keeps verbatim substring queries cleanly at the top.
      const docLower = `${doc.title}\n${doc.content}`.toLowerCase();
      const phraseBonus = docLower.includes(cleanLower) ? 0.12 : 0;

      const score = Number(
        (
          HYBRID_WEIGHT_BM25 * bm25Score +
          HYBRID_WEIGHT_RECENCY * recencyScore +
          pinBoost +
          categoryBoost +
          utilityBoost +
          phraseBonus
        ).toFixed(4),
      );

      const matchedTerms = terms.allDisplayTerms.filter((t) => docLower.includes(t) || doc.tags.some((tag) => tag.toLowerCase().includes(t)));
      hits.push({
        id,
        score,
        bm25Score: Number(bm25Score.toFixed(4)),
        recencyScore: Number(recencyScore.toFixed(4)),
        pinBoost,
        categoryBoost,
        matchedTerms: matchedTerms.length > 0 ? matchedTerms : [cleanQuery],
      });
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const docA = this.docs.get(a.id);
      const docB = this.docs.get(b.id);
      return Number(docB?.pinned ?? false) - Number(docA?.pinned ?? false) || (docB?.updatedAt ?? 0) - (docA?.updatedAt ?? 0);
    });

    return {
      hits: hits.slice(0, limit),
      queryMs: Number((performance.now() - started).toFixed(3)),
      engine: "sqlite-fts5",
    };
  }

  close(): void {
    this.docs.clear();
    try {
      this.db.close();
    } catch {
      // ignore close errors on already-closed memory DB
    }
  }
}
