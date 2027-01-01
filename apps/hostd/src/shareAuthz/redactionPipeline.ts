/**
 * Source-side 4-tier RedactionPipeline executed in `hostd` BEFORE E2EE encryption.
 *
 * Preserves the zero-knowledge Relay boundary: the Relay never decrypts or runs regex
 * redaction on user content. Sensitive secrets, tokens, private keys, and local paths
 * are stripped at the producing computer according to the effective `RedactionProfile`.
 */
import { randomBytes } from "node:crypto";
import {
  REDACTION_PROFILE_FIELDS,
  TEA_AES_IV_BYTES,
  TEA_AES_KEY_BYTES,
  aes256GcmEncryptSync,
  bytesToBase64Url,
  teaUtf8Encode,
  type RedactionProfile,
} from "@herdr-pocket/protocol";
import { redactLine } from "../logbuf.ts";

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const ENV_SECRET_ASSIGN_RE = /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*)=([^\s"'`]+)/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

/** Scrubs credentials, private keys, JWTs, env secrets, and home paths from text. */
export function scrubSecretText(raw: string): string {
  return redactLine(raw)
    .replace(PEM_BLOCK_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(ENV_SECRET_ASSIGN_RE, "$1=[REDACTED]")
    .replace(JWT_RE, "[REDACTED_JWT]");
}

function redactRecursive(value: unknown, profile: RedactionProfile, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") {
    return profile === "full" ? value : scrubSecretText(value);
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, profile, depth + 1));
  }
  const denied = new Set(REDACTION_PROFILE_FIELDS[profile].denied);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (denied.has(k)) continue;
    out[k] = redactRecursive(v, profile, depth + 1);
  }
  return out;
}

export interface AssetPayloadSnapshot {
  readonly id: string;
  readonly uri: string;
  readonly kind: string;
  readonly name: string;
  readonly status?: string;
  readonly online?: boolean;
  readonly updatedAt?: number;
  readonly summary?: string;
  readonly lastEvent?: string;
  readonly messages?: readonly unknown[];
  readonly terminalRaw?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly apiKeys?: Readonly<Record<string, string>>;
  readonly tokens?: readonly string[];
  readonly privateKeys?: readonly string[];
  readonly fileContents?: Readonly<Record<string, string>>;
  readonly [extra: string]: unknown;
}

/**
 * Applies the 4-tier source-side redaction pipeline before encryption:
 * - `metadata_only`: keeps identity & status only (no summary, messages, terminal, cwd, secrets, files).
 * - `summary_only`: adds redacted `summary` & `lastEvent` (no raw transcripts, cwd, secrets, files).
 * - `masked_secrets`: keeps messages/terminal/files with all tokens, keys, paths, PEMs masked; strips `env`/`apiKeys`/`tokens`/`privateKeys`.
 * - `full`: preserves full payload for explicitly trusted `full` grants.
 */
export function redactAssetPayload(
  payload: AssetPayloadSnapshot,
  profile: RedactionProfile,
): Record<string, unknown> {
  const spec = REDACTION_PROFILE_FIELDS[profile];
  const allowed = new Set(spec.allowed);
  const denied = new Set(spec.denied);
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue;
    if (denied.has(key)) continue;
    if (!allowed.has(key)) continue;
    out[key] = redactRecursive(value, profile, 0);
  }

  return out;
}

export interface DualTrackEncryptedSnapshot {
  readonly resourceUri: string;
  readonly privateKeyEpoch: number;
  readonly sharedKeyEpoch: number;
  readonly sharedProfile: RedactionProfile;
  readonly vaultPrivate: {
    readonly nonce: string;
    readonly ciphertext: string;
    readonly aad: string;
  };
  readonly vaultShared: {
    readonly nonce: string;
    readonly ciphertext: string;
    readonly aad: string;
  };
}

/**
 * Produces dual-track AES-256-GCM ciphertexts for asynchronous Vault history:
 * - `vaultPrivate`: full plaintext sealed under `privateDek32` (never shared).
 * - `vaultShared`: source-redacted payload sealed under independent `sharedDek32`.
 */
export function encryptDualTrackSnapshot(params: {
  readonly payload: AssetPayloadSnapshot;
  readonly sharedProfile: RedactionProfile;
  readonly privateDek32: Uint8Array;
  readonly sharedDek32: Uint8Array;
  readonly privateKeyEpoch: number;
  readonly sharedKeyEpoch: number;
}): DualTrackEncryptedSnapshot {
  if (params.privateDek32.length !== TEA_AES_KEY_BYTES || params.sharedDek32.length !== TEA_AES_KEY_BYTES) {
    throw new RangeError("Dual-track DEKs must each be 32 random bytes");
  }
  const privAad = `atmamis.vault.private|${params.payload.uri}|${params.privateKeyEpoch}`;
  const privIv = randomBytes(TEA_AES_IV_BYTES);
  const privCt = aes256GcmEncryptSync(
    params.privateDek32,
    privIv,
    teaUtf8Encode(JSON.stringify(params.payload)),
    teaUtf8Encode(privAad),
  );

  const redacted = redactAssetPayload(params.payload, params.sharedProfile);
  const shareAad = `atmamis.vault.shared|${params.sharedProfile}|${params.payload.uri}|${params.sharedKeyEpoch}`;
  const shareIv = randomBytes(TEA_AES_IV_BYTES);
  const shareCt = aes256GcmEncryptSync(
    params.sharedDek32,
    shareIv,
    teaUtf8Encode(JSON.stringify(redacted)),
    teaUtf8Encode(shareAad),
  );

  return {
    resourceUri: params.payload.uri,
    privateKeyEpoch: params.privateKeyEpoch,
    sharedKeyEpoch: params.sharedKeyEpoch,
    sharedProfile: params.sharedProfile,
    vaultPrivate: {
      nonce: bytesToBase64Url(privIv),
      ciphertext: bytesToBase64Url(privCt),
      aad: privAad,
    },
    vaultShared: {
      nonce: bytesToBase64Url(shareIv),
      ciphertext: bytesToBase64Url(shareCt),
      aad: shareAad,
    },
  };
}
