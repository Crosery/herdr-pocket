import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ConfigError } from "./configContract.ts";
import type { Sealer } from "../sealer.ts";
import {
  detectNegationPolarity,
  extractDistinctiveIdentifiers,
  extractSemanticTokens,
  RECONCILE_NOOP_CONTAINMENT_MIN,
  RECONCILE_NOOP_JACCARD_MIN,
  RECONCILE_UPDATE_MIN_SHARED_TOKENS,
} from "./memoryPolicy.ts";
import { normalizeMemoryScope } from "./memoryMetadata.ts";

interface Signature {
  digest: string;
  terms: string[];
  identifiers: string[];
  negated?: boolean;
}
interface Dismissal extends Signature {
  scopeHash: string;
  memoryStatus: "forgotten";
  validity: "historical";
  at: number;
}

const fingerprint = (value: string) => createHash("sha256").update(value).digest("base64url");

function signature(fact: string): Signature {
  const text = fact.normalize("NFKC").toLowerCase().trim();
  return {
    digest: fingerprint(text.replace(/[\p{P}\p{Z}\s]/gu, "")),
    terms: [...extractSemanticTokens(text)].map(fingerprint),
    identifiers: [...extractDistinctiveIdentifiers(text)].map(fingerprint),
    negated: detectNegationPolarity(text),
  };
}

function matches(a: Signature, b: Signature): boolean {
  if (a.digest === b.digest) return true;
  if (a.negated !== undefined && b.negated !== undefined && a.negated !== b.negated) return false;
  if (a.identifiers.length && b.identifiers.length && !a.identifiers.some((id) => b.identifiers.includes(id)))
    return false;
  const terms = new Set(b.terms);
  const shared = a.terms.reduce((n, term) => n + Number(terms.has(term)), 0);
  if (shared < RECONCILE_UPDATE_MIN_SHARED_TOKENS) return false;
  return (
    shared / (a.terms.length + b.terms.length - shared) >= RECONCILE_NOOP_JACCARD_MIN ||
    shared / Math.min(a.terms.length, b.terms.length) >= RECONCILE_NOOP_CONTAINMENT_MIN
  );
}

/** A separate, sealed negative index: no fact, quote, tag, history, source or project name survives.
 * AUTOINCREMENT keeps the high-water mark unique across a removal followed by a new dismissal.
 * Reads inside a transaction never populate the cache, so rollback cannot expose tentative state.
 */
export class MemoryDismissals {
  private readonly db: DatabaseSync;
  private readonly sealer: Sealer;
  private cache?: { version: string; rows: Map<number, Dismissal> };

  constructor(db: DatabaseSync, sealer: Sealer) {
    this.db = db;
    this.sealer = sealer;
    db.exec(
      "CREATE TABLE IF NOT EXISTS assistant_memory_dismissals (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL)",
    );
  }

  private rows(): Map<number, Dismissal> {
    const { n, last } = this.db
      .prepare("SELECT COUNT(*) AS n, MAX(id) AS last FROM assistant_memory_dismissals")
      .get()!;
    const version = n + ":" + last;
    if (this.cache?.version === version) return this.cache.rows;
    const rows = new Map<number, Dismissal>();
    for (const row of this.db.prepare("SELECT id, payload FROM assistant_memory_dismissals").all()) {
      const text = this.sealer.open(JSON.parse(String(row.payload)));
      if (text === undefined) throw new ConfigError(500, "internal", "无法解密遗忘记录");
      rows.set(Number(row.id), JSON.parse(text) as Dismissal);
    }
    if (!this.db.isTransaction) this.cache = { version, rows };
    return rows;
  }

  get revision(): string {
    this.rows();
    return this.cache?.version ?? "";
  }

  remember(fact: string, scope: string, at: number): void {
    if (!fact.trim()) return;
    const payload: Dismissal = {
      memoryStatus: "forgotten",
      validity: "historical",
      at,
      scopeHash: fingerprint(normalizeMemoryScope(scope)),
      ...signature(fact),
    };
    this.db
      .prepare("INSERT INTO assistant_memory_dismissals(payload) VALUES (?)")
      .run(JSON.stringify(this.sealer.seal(JSON.stringify(payload))));
  }

  private matching(fact: string, scope?: string): number[] {
    const rows = this.rows();
    if (!rows.size || !fact.trim()) return [];
    const incoming = signature(fact);
    const local = scope && fingerprint(normalizeMemoryScope(scope));
    const global = fingerprint("global");
    const ids: number[] = [];
    for (const [id, row] of rows) {
      // A global opt-out also protects derived project and agent observations.
      if (local && row.scopeHash !== global && row.scopeHash !== local) continue;
      if (matches(incoming, row)) ids.push(id);
    }
    return ids;
  }

  has(fact: string, scope?: string): boolean {
    return this.matching(fact, scope).length > 0;
  }

  /** Must be called in the same transaction as the actual write. */
  admit(fact: string, scope: string, explicit: boolean): void {
    const ids = this.matching(fact, scope);
    if (!ids.length) return;
    if (!explicit) throw new ConfigError(409, "conflict", "已遗忘的记忆不能自动恢复");
    const rows = this.rows();
    const incomingDigest = signature(fact).digest;
    const exactIds = ids.filter((id) => rows.get(id)?.digest === incomingDigest);
    // When explicitly re-adding a fact that has exact-digest tombstone(s), remove ONLY those
    // exact tombstones so distinct-value sibling tombstones (e.g. old color vs new color) stay dismissed.
    const toRemove = exactIds.length > 0 ? exactIds : ids;
    const remove = this.db.prepare("DELETE FROM assistant_memory_dismissals WHERE id = ?");
    for (const id of toRemove) remove.run(id);
  }

  clear(): void {
    this.db.exec("DELETE FROM assistant_memory_dismissals");
  }
}
