/**
 * Relay EventLog privacy redaction (M-01/M-02) and tiered SQLite retention policy (M-04).
 *
 * Security & retention invariants:
 * - Redacts credentials (`Bearer`/`Basic`/`hp_`/`hst_`/`sk-`/`herdr-auth.*`/`herdr-ticket.*`,
 *   query `token`/`ticket`/`secret`/etc., JSON secret fields) AND personal home-directory paths
 *   (`/Users/<user>`, `/home/<user>`, `C:\Users\<user>`, `C:/Users/<user>`, plus single- and
 *   double-URL-encoded `%2FUsers%2F<user>`, `%2Fhome%2F<user>`, `C%3A%5CUsers%5C<user>`).
 * - Preserves `warn`/`error` events and core metrics for the full 14-day window by pruning
 *   high-frequency low-value `debug`/`info` noise on a shorter 3-day TTL and 30% row sub-cap.
 */
import type { DatabaseSync } from "node:sqlite";
import { clipCodePoints as clipText } from "@herdr-pocket/protocol";

export const DEFAULT_EVENT_RETENTION_MS = 14 * 86_400_000;
export const DEFAULT_EVENT_MAX_ROWS = 500_000;
/** High-frequency routine debug/info telemetry expires after 3 days so warn/error keep full 14d. */
export const NOISY_INFO_RETENTION_MS = 3 * 86_400_000;
/** Noisy debug/info rows may occupy at most 30% of the global row cap. */
export const NOISY_INFO_MAX_ROW_RATIO = 0.3;

export const NOISY_INFO_EVENT_KINDS: readonly string[] = [
  "perf.rpc",
  "stream",
  "rpc.read",
  "ui.ime",
  "hc.false_working",
  "perf.click",
  "perf.key",
  "perf.frame",
  "perf.scroll",
  "device",
];

const NOISY_KINDS_SQL_LIST = NOISY_INFO_EVENT_KINDS.map((k) => `'${k}'`).join(", ");

const PLACEHOLDER_USER = "<redacted>";

/**
 * Strips credentials, stream tickets, subprotocol secrets, and personal home-directory usernames
 * (Unix, Linux, Windows, JSON-escaped Windows, and single/double URL-encoded forms).
 * Guaranteed idempotent (`redactSensitiveText(redactSensitiveText(s)) === redactSensitiveText(s)`).
 */
export function redactSensitiveText(s: string): string {
  if (!s) return s;
  return (
    s
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
      .replace(/\bhp_[A-Za-z0-9_-]{8,}/g, "hp_***")
      .replace(/\bhst_[A-Za-z0-9_-]{8,}/g, "hst_***")
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-***")
      .replace(/\b(herdr-(?:auth|ticket)\.)[A-Za-z0-9._~+/-]{6,}/gi, "$1***")
      .replace(/([?&](?:token|ticket|key|api_key|apikey|secret|password)=)[^&\s"']+/gi, "$1***")
      .replace(
        /("?\b(?:token|ticket|apiKey|api_key|secret|password|authorization|adminToken)"?\s*[:=]\s*"?)[^"\s,}]{6,}/gi,
        "$1***",
      )
      // Unix/macOS/Linux home paths: /Users/<user> and /home/<user> (preserving nested relative paths)
      .replace(/(\/(?:Users|home)\/)(?!<redacted>(?:[/?#"'`\s,;:)\\]|$))[^/\s"'`?,;:()[\]{}\\]+/gi, `$1${PLACEHOLDER_USER}`)
      // Windows JSON-escaped paths: C:\\Users\\<user>
      .replace(
        /([A-Za-z]:\\\\Users\\\\)(?!<redacted>(?:[\\/?#"'`\s,;:) ]|$))[^\\\s"'`?,;:()[\]{}]+/gi,
        `$1${PLACEHOLDER_USER}`,
      )
      // Windows backslash paths: C:\Users\<user>
      .replace(
        /([A-Za-z]:\\Users\\)(?!<redacted>(?:[\\/?#"'`\s,;:)]|$))[^\\\s"'`?,;:()[\]{}]+/gi,
        `$1${PLACEHOLDER_USER}`,
      )
      // Windows forward-slash paths: C:/Users/<user>
      .replace(
        /([A-Za-z]:\/Users\/)(?!<redacted>(?:[/?#"'`\s,;:)]|$))[^/\s"'`?,;:()[\]{}]+/gi,
        `$1${PLACEHOLDER_USER}`,
      )
      // Double-URL-encoded Unix/Linux paths: %252FUsers%252F<user> / %252Fhome%252F<user>
      .replace(
        /(%252[fF](?:Users|home)%252[fF])(?!%3Credacted%3E|<redacted>)(?:(?!(?:%252[fF]|%2[fF]|[/?#&\s"'`,;:)]))[^\s"'`&?#])+/gi,
        `$1${PLACEHOLDER_USER}`,
      )
      // Single-URL-encoded Unix/Linux paths: %2FUsers%2F<user> / %2Fhome%2F<user>
      .replace(
        /(%2[fF](?:Users|home)%2[fF])(?!%3Credacted%3E|<redacted>)(?:(?!(?:%2[fF]|[/?#&\s"'`,;:)]))[^\s"'`&?#])+/gi,
        `$1${PLACEHOLDER_USER}`,
      )
      // URL-encoded Windows paths: C%3A%5CUsers%5C<user> / C%3A%2FUsers%2F<user>
      .replace(
        /([A-Za-z]%3[aA](?:%5[cC]|%2[fF])Users(?:%5[cC]|%2[fF]))(?!%3Credacted%3E|<redacted>)(?:(?!(?:%5[cC]|%2[fF]|[/?#&\s"'`,;:)]))[^\s"'`&?#])+/gi,
        `$1${PLACEHOLDER_USER}`,
      )
  );
}

const SENSITIVE_DATA_KEY_RE =
  /^(?:token|ticket|apiKey|api_key|secret|password|authorization|adminToken|cookie|credential)$/i;

/** Recursively redacts and clips untrusted event `data` payloads prior to JSON packing. */
export function sanitizeEventDataValue(value: unknown, valueMax: number, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return clipText(redactSensitiveText(value), valueMax);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 6) return clipText(redactSensitiveText(String(value)), valueMax);
  if (Array.isArray(value)) {
    return value.slice(0, 32).map((item) => sanitizeEventDataValue(item, valueMax, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (SENSITIVE_DATA_KEY_RE.test(k)) {
        out[k] = "***";
      } else {
        out[k] = sanitizeEventDataValue(v, valueMax, depth + 1);
      }
    }
    return out;
  }
  return clipText(redactSensitiveText(String(value)), valueMax);
}

export interface TieredEventPruneOptions {
  nowMs: number;
  retentionMs?: number;
  noisyInfoRetentionMs?: number;
  maxRows?: number;
  noisyInfoMaxRows?: number;
}

export interface TieredEventPruneResult {
  expiredDeleted: number;
  noisyExpiredDeleted: number;
  noisyCapDeleted: number;
  infoCapDeleted: number;
  troubleCapDeleted: number;
}

/**
 * Executes tiered event retention so high-frequency `debug`/`info` noise never crowds out
 * 14-day `warn`/`error` records or core operational metrics.
 */
export function pruneEventsTieredSql(
  db: DatabaseSync,
  opts: TieredEventPruneOptions,
): TieredEventPruneResult {
  const retentionMs = Math.max(0, opts.retentionMs ?? DEFAULT_EVENT_RETENTION_MS);
  const noisyRetentionMs = Math.min(
    retentionMs,
    Math.max(0, opts.noisyInfoRetentionMs ?? NOISY_INFO_RETENTION_MS),
  );
  const maxRows = Math.max(0, Math.floor(opts.maxRows ?? DEFAULT_EVENT_MAX_ROWS));
  const noisyMaxRows =
    opts.noisyInfoMaxRows !== undefined
      ? Math.max(0, Math.floor(opts.noisyInfoMaxRows))
      : Math.floor(maxRows * NOISY_INFO_MAX_ROW_RATIO);

  const expiredCutoff = opts.nowMs - retentionMs;
  const noisyCutoff = opts.nowMs - noisyRetentionMs;

  const expiredDeleted = Number(
    db.prepare("DELETE FROM events WHERE ts < ?").run(expiredCutoff).changes,
  );
  const noisyExpiredDeleted = Number(
    db
      .prepare(
        `DELETE FROM events WHERE ts < ? AND level IN ('debug', 'info') AND kind IN (${NOISY_KINDS_SQL_LIST})`,
      )
      .run(noisyCutoff).changes,
  );

  let noisyCapDeleted = 0;
  if (noisyMaxRows === 0) {
    noisyCapDeleted = Number(
      db
        .prepare(`DELETE FROM events WHERE level IN ('debug', 'info') AND kind IN (${NOISY_KINDS_SQL_LIST})`)
        .run().changes,
    );
  } else {
    const noisyPivot = db
      .prepare(
        `SELECT id FROM events WHERE level IN ('debug', 'info') AND kind IN (${NOISY_KINDS_SQL_LIST}) ORDER BY id DESC LIMIT 1 OFFSET ?`,
      )
      .get(noisyMaxRows) as { id: number } | undefined;
    if (noisyPivot) {
      noisyCapDeleted = Number(
        db
          .prepare(
            `DELETE FROM events WHERE id <= ? AND level IN ('debug', 'info') AND kind IN (${NOISY_KINDS_SQL_LIST})`,
          )
          .run(noisyPivot.id).changes,
      );
    }
  }

  let infoCapDeleted = 0;
  let troubleCapDeleted = 0;

  const totalRow = db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number };
  let excess = Number(totalRow.n) - maxRows;
  if (excess > 0) {
    // Pass 1: trim oldest remaining debug/info rows first, keeping warn/error intact!
    infoCapDeleted = Number(
      db
        .prepare(
          `DELETE FROM events WHERE id IN (
            SELECT id FROM events WHERE level IN ('debug', 'info') ORDER BY id ASC LIMIT ?
          )`,
        )
        .run(excess).changes,
    );
    excess -= infoCapDeleted;
  }

  if (excess > 0) {
    // Pass 2: only if warn/error alone exceeds maxRows, trim oldest warn/error rows.
    troubleCapDeleted = Number(
      db
        .prepare(
          `DELETE FROM events WHERE id IN (
            SELECT id FROM events ORDER BY id ASC LIMIT ?
          )`,
        )
        .run(excess).changes,
    );
  }

  return {
    expiredDeleted,
    noisyExpiredDeleted,
    noisyCapDeleted,
    infoCapDeleted,
    troubleCapDeleted,
  };
}
