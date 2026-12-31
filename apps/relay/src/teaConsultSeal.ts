/**
 * Vault-sealed persistence helpers for `tea_consults` (`question` & `reply`).
 *
 * Shift Left Layer 1 invariant:
 * - Every newly persisted `tea_consults` question/reply is sealed with the Relay's
 *   AES-256-GCM `Sealer` (`<db>.key`) before touching SQLite — zero plaintext at rest.
 * - Backward-compatible reader seamlessly opens both `sealed:v1:{...}` envelopes and
 *   legacy pre-upgrade plaintext rows without migration downtime.
 */
import type { Sealer } from "./assistant/configstore.ts";

export const SEALED_CONSULT_PREFIX = "sealed:v1:";
export const CORRUPT_SEALED_CONSULT_PLACEHOLDER = "[密文已失效]";

interface SealedPayload {
  iv: string;
  tag: string;
  data: string;
}

function isSealedPayload(val: unknown): val is SealedPayload {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  return typeof obj.iv === "string" && typeof obj.tag === "string" && typeof obj.data === "string";
}

/** True when a raw SQLite column value is stored as a vault-sealed envelope. */
export function isSealedConsultText(stored: string | null | undefined): boolean {
  return typeof stored === "string" && stored.startsWith(SEALED_CONSULT_PREFIX);
}

/** Encrypts consult content into a `sealed:v1:` AES-256-GCM envelope for SQLite storage. */
export function sealConsultText(sealer: Sealer, plain: string): string {
  return SEALED_CONSULT_PREFIX + JSON.stringify(sealer.seal(plain));
}

/**
 * Opens a stored consult column value.
 * - `null` stays `null`.
 * - `sealed:v1:` payloads are decrypted with `sealer.open(...)` (fail-closed placeholder on key mismatch/corruption).
 * - Legacy plaintext rows (pre-hardening) are returned verbatim for backward compatibility.
 */
export function openConsultText(sealer: Sealer, stored: string | null): string | null {
  if (stored === null) return null;
  if (!stored.startsWith(SEALED_CONSULT_PREFIX)) return stored;
  try {
    const parsed: unknown = JSON.parse(stored.slice(SEALED_CONSULT_PREFIX.length));
    if (!isSealedPayload(parsed)) return CORRUPT_SEALED_CONSULT_PLACEHOLDER;
    const opened = sealer.open(parsed);
    return opened == null ? CORRUPT_SEALED_CONSULT_PLACEHOLDER : opened;
  } catch {
    return CORRUPT_SEALED_CONSULT_PLACEHOLDER;
  }
}
