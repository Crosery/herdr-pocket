/**
 * Zero-Knowledge SQLite storage for Herdr Pocket Tea House.
 *
 * Stores ONLY public identities, opaque AES-256-GCM encrypted key vaults, SHA-256 invite token hashes,
 * membership metadata, X25519-wrapped group sender keys, and opaque AES-256-GCM message ciphertexts.
 * Plaintext messages and private keys NEVER touch Relay storage.
 */
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  TEA_DEFAULT_ACCOUNT_ID,
  TEA_DEFAULT_CATCHUP_LIMIT,
  TEA_FALLBACK_DISPLAY_NAME,
  TEA_FEDERATION_HUB_WATCH_RETENTION_MS,
  TEA_FEDERATION_MAX_CLOCK_SKEW_MS,
  TEA_FEDERATION_MAX_SYNC_ROOMS,
  TEA_FEDERATION_NONCE_TTL_MS,
  TEA_INVITE_MIN_TTL_MS,
  TEA_INVITE_TTL_MS,
  TEA_MAX_CATCHUP_LIMIT,
  TEA_MAX_CIPHERTEXT_BYTES,
  TEA_MAX_GROUP_MEMBERS,
  TEA_MESSAGE_RETENTION_MS,
  TEA_VAULT_PBKDF2_ITERATIONS,
  bytesToBase64Url,
  computeTeaFingerprint,
  deriveTeaIdentityId,
  deterministicTeaDmRoomId,
  generateTeaFederationKeyPair,
  isSameTeaRelayBaseUrl,
  normalizeTeaAccountId,
  normalizeTeaBio,
  normalizeTeaProfilePatch,
  normalizeTeaRelayBaseUrl,
  normalizeTeaSpecialties,
  normalizeTeaStatusText,
  normalizeTeaTitle,
  verifyTeaDeviceBindProof,
  verifyTeaFederationAcceptProof,
  verifyTeaFederationDelegation,
  verifyTeaFederationHubInviteProof,
  verifyTeaMessageEnvelopeSignature,
  verifyTeaSenderKeyWrapSignature,
  type TeaBootstrapResponse,
  type TeaCatchupResponse,
  type TeaDeviceVaultRecord,
  type TeaEncryptedMessageEnvelope,
  type TeaFederationDelegationCert,
  type TeaFederationKeyPair,
  type TeaIdentityResetResponse,
  type TeaInviteCreated,
  type TeaInviteKind,
  type TeaInvitePreview,
  type TeaMemberRole,
  type TeaMessageKind,
  type TeaPeerView,
  type TeaPublicIdentity,
  type TeaRoomMemberView,
  type TeaRoomSummary,
  type TeaSenderKeyWrapEnvelope,
  type TeaVaultGetResponse,
} from "@herdr-pocket/protocol";
import { Sealer } from "./assistant/configstore.ts";
import { openConsultText, sealConsultText } from "./teaConsultSeal.ts";
import { TeaDeviceGrantStore } from "./teaDeviceGrants.ts";

export class TeaHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface IdentityRow {
  identity_id: string;
  account_id: string;
  display_name: string;
  avatar_id: string | null;
  status_text: string | null;
  specialties_json: string | null;
  bio: string | null;
  home_relay_url: string | null;
  federation_pubkey: string | null;
  delegation_cert_json: string | null;
  sign_public_key: string;
  dh_public_key: string;
  fingerprint: string;
  created_at: number;
  updated_at: number;
}

interface VaultRow {
  account_id: string;
  identity_id: string;
  version: number;
  salt: string;
  iv: string;
  ciphertext: string;
  aad: string;
  kdf: string;
  kdf_iterations: number;
  updated_at: number;
}

interface InviteRow {
  token_hash: string;
  kind: string;
  room_id: string | null;
  room_title: string | null;
  handshake_mac: string;
  creator_identity_id: string;
  created_at: number;
  expires_at: number;
  consumed_at: number | null;
  consumed_by_identity_id: string | null;
}

interface RoomRow {
  id: string;
  kind: string;
  title: string;
  created_by: string;
  last_seq: number;
  created_at: number;
  updated_at: number;
  origin_relay_url: string | null;
  origin_federation_pubkey: string | null;
  remote_pull_seq: number | null;
}

interface RoomMemberRow {
  room_id: string;
  identity_id: string;
  role: string;
  joined_at: number;
  left_at: number | null;
  key_epoch: number;
  sender_key_wraps_json: string;
  display_name: string;
  avatar_id: string | null;
  specialties_json: string | null;
  bio: string | null;
  home_relay_url: string | null;
  sign_public_key: string;
  dh_public_key: string;
  fingerprint: string;
}

export interface TeaPeerConsultRecord {
  consultId: string;
  roomId: string;
  requesterIdentityId: string;
  requesterDisplayName: string;
  targetIdentityId: string;
  targetDisplayName: string;
  question: string;
  reply: string | null;
  status: "pending" | "answered";
  createdAt: number;
  repliedAt: number | null;
}

interface ConsultRow {
  consult_id: string;
  room_id: string;
  requester_identity_id: string;
  target_identity_id: string;
  question: string;
  reply: string | null;
  status: string;
  created_at: number;
  replied_at: number | null;
}

interface MessageRow {
  room_id: string;
  room_seq: number;
  msg_id: string;
  sender_identity_id: string;
  sender_device_id: string;
  kind: string;
  key_epoch: number;
  nonce: string;
  ciphertext: string;
  signature: string;
  aad: string;
  created_at: number;
  expires_at: number;
}

type StoredSenderKeyWrapsByEpoch = Record<string, Record<string, TeaSenderKeyWrapEnvelope>>;

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function isBase64UrlToken(s: unknown, minLen: number, maxLen: number): s is string {
  return typeof s === "string" && s.length >= minLen && s.length <= maxLen && /^[A-Za-z0-9_-]+$/.test(s);
}

export class TeaStore {
  private readonly db: DatabaseSync;
  private readonly sealer: Sealer;
  readonly deviceGrants: TeaDeviceGrantStore;
  private cachedFederationKeys: TeaFederationKeyPair | null = null;

  constructor(db: DatabaseSync, sealer?: Sealer) {
    this.db = db;
    this.sealer = sealer ?? new Sealer(null);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tea_identities (
        identity_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        avatar_id TEXT,
        sign_public_key TEXT NOT NULL,
        dh_public_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tea_identities_account ON tea_identities (account_id);

      CREATE TABLE IF NOT EXISTS tea_device_vault (
        account_id TEXT PRIMARY KEY,
        identity_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        salt TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        aad TEXT NOT NULL,
        kdf TEXT NOT NULL DEFAULT 'pbkdf2-sha256',
        kdf_iterations INTEGER NOT NULL DEFAULT 100000,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tea_device_bindings (
        device_id TEXT PRIMARY KEY,
        identity_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        bound_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tea_device_bindings_identity ON tea_device_bindings (identity_id);

      CREATE TABLE IF NOT EXISTS tea_invites (
        token_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        room_id TEXT,
        room_title TEXT,
        handshake_mac TEXT NOT NULL DEFAULT '',
        creator_identity_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        consumed_by_identity_id TEXT
      );
      CREATE INDEX IF NOT EXISTS tea_invites_expires ON tea_invites (expires_at);

      CREATE TABLE IF NOT EXISTS tea_peers (
        owner_identity_id TEXT NOT NULL,
        peer_identity_id TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT '在线',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner_identity_id, peer_identity_id)
      );

      CREATE TABLE IF NOT EXISTS tea_rooms (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        created_by TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tea_room_members (
        room_id TEXT NOT NULL,
        identity_id TEXT NOT NULL,
        role TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        left_at INTEGER,
        key_epoch INTEGER NOT NULL DEFAULT 0,
        sender_key_wraps_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (room_id, identity_id)
      );
      CREATE INDEX IF NOT EXISTS tea_room_members_identity ON tea_room_members (identity_id, left_at);

      CREATE TABLE IF NOT EXISTS tea_messages (
        room_id TEXT NOT NULL,
        room_seq INTEGER NOT NULL,
        msg_id TEXT NOT NULL,
        sender_identity_id TEXT NOT NULL,
        sender_device_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        key_epoch INTEGER NOT NULL DEFAULT 0,
        nonce TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        signature TEXT NOT NULL,
        aad TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (room_id, room_seq),
        UNIQUE (room_id, msg_id)
      );
      CREATE INDEX IF NOT EXISTS tea_messages_expires ON tea_messages (expires_at);

      CREATE TABLE IF NOT EXISTS tea_consults (
        consult_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        requester_identity_id TEXT NOT NULL,
        target_identity_id TEXT NOT NULL,
        question TEXT NOT NULL,
        reply TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        replied_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS tea_consults_participants ON tea_consults (requester_identity_id, target_identity_id, created_at);

      CREATE TABLE IF NOT EXISTS tea_federation_keys (
        key_id TEXT PRIMARY KEY,
        sign_public_key TEXT NOT NULL,
        sign_private_key_enc TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tea_federation_nonces (
        nonce_key TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tea_federation_nonces_expires ON tea_federation_nonces (expires_at);

      CREATE TABLE IF NOT EXISTS tea_federation_hub_watches (
        hub_relay_url TEXT NOT NULL,
        member_identity_id TEXT NOT NULL,
        hub_federation_pubkey TEXT NOT NULL,
        delegation_cert_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        poll_until INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (hub_relay_url, member_identity_id)
      );
      CREATE INDEX IF NOT EXISTS tea_federation_hub_watches_expires ON tea_federation_hub_watches (expires_at);
    `);

    // Idempotent schema migrations for databases created before kdf/handshake_mac/profile/federation columns existed.
    this.ensureColumn("tea_device_vault", "kdf", "TEXT NOT NULL DEFAULT 'pbkdf2-sha256'");
    this.ensureColumn("tea_device_vault", "kdf_iterations", `INTEGER NOT NULL DEFAULT ${TEA_VAULT_PBKDF2_ITERATIONS}`);
    this.ensureColumn("tea_invites", "handshake_mac", "TEXT NOT NULL DEFAULT ''");
    // User-authored personal status / signature line (Wave 7 real user profile).
    this.ensureColumn("tea_identities", "status_text", "TEXT NOT NULL DEFAULT ''");
    // Public privacy-safe capability card for Assistant Social Consultation Circle.
    this.ensureColumn("tea_identities", "specialties_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("tea_identities", "bio", "TEXT NOT NULL DEFAULT ''");
    // Cross-Relay zero-knowledge federation columns.
    this.ensureColumn("tea_identities", "home_relay_url", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tea_identities", "federation_pubkey", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tea_identities", "delegation_cert_json", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tea_rooms", "origin_relay_url", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tea_rooms", "origin_federation_pubkey", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tea_rooms", "remote_pull_seq", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("tea_federation_hub_watches", "poll_until", "INTEGER NOT NULL DEFAULT 0");
    this.deviceGrants = new TeaDeviceGrantStore(this.db, (fn) => this.runInTx(fn));
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private runInTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private parseSpecialtiesJson(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return normalizeTeaSpecialties(parsed) ?? [];
    } catch {
      return [];
    }
  }

  private mapIdentity(row: IdentityRow): TeaPublicIdentity {
    const specialties = this.parseSpecialtiesJson(row.specialties_json);
    const bio = row.bio ? normalizeTeaBio(row.bio) : "";
    const homeRelayUrl = row.home_relay_url ? normalizeTeaRelayBaseUrl(row.home_relay_url) : null;
    return {
      identityId: row.identity_id,
      accountId: row.account_id,
      displayName: row.display_name,
      ...(row.avatar_id ? { avatarId: row.avatar_id } : {}),
      ...(row.status_text ? { statusText: row.status_text } : {}),
      ...(specialties.length > 0 ? { specialties } : {}),
      ...(bio ? { bio } : {}),
      ...(homeRelayUrl ? { homeRelayUrl } : {}),
      signPublicKey: row.sign_public_key,
      dhPublicKey: row.dh_public_key,
      fingerprint: row.fingerprint,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapVault(row: VaultRow): TeaDeviceVaultRecord {
    return {
      accountId: row.account_id,
      identityId: row.identity_id,
      version: row.version,
      salt: row.salt,
      iv: row.iv,
      ciphertext: row.ciphertext,
      aad: row.aad,
      kdf: "pbkdf2-sha256",
      kdfIterations:
        Number.isInteger(row.kdf_iterations) && row.kdf_iterations >= TEA_VAULT_PBKDF2_ITERATIONS
          ? row.kdf_iterations
          : TEA_VAULT_PBKDF2_ITERATIONS,
      updatedAt: row.updated_at,
    };
  }

  private mapMessage(row: MessageRow): TeaEncryptedMessageEnvelope {
    return {
      roomId: row.room_id,
      roomSeq: row.room_seq,
      msgId: row.msg_id,
      senderIdentityId: row.sender_identity_id,
      senderDeviceId: row.sender_device_id,
      kind: row.kind as TeaMessageKind,
      keyEpoch: row.key_epoch,
      nonce: row.nonce,
      ciphertext: row.ciphertext,
      signature: row.signature,
      aad: row.aad,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  getIdentityById(identityId: string): TeaPublicIdentity | null {
    const row = this.db
      .prepare("SELECT * FROM tea_identities WHERE identity_id = ?")
      .get(identityId) as IdentityRow | undefined;
    return row ? this.mapIdentity(row) : null;
  }

  getBoundIdentityForDevice(deviceId: string): TeaPublicIdentity | null {
    const row = this.db
      .prepare(
        `SELECT i.* FROM tea_device_bindings b
         JOIN tea_identities i ON i.identity_id = b.identity_id
         WHERE b.device_id = ?`,
      )
      .get(deviceId) as IdentityRow | undefined;
    return row ? this.mapIdentity(row) : null;
  }

  requireBoundIdentity(deviceId: string): TeaPublicIdentity {
    const id = this.getBoundIdentityForDevice(deviceId);
    if (!id) {
      throw new TeaHttpError(400, "tea_identity_required", "请先初始化伙伴加密身份");
    }
    return id;
  }

  devicesForIdentities(identityIds: readonly string[]): string[] {
    const unique = [...new Set(identityIds.filter(Boolean))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT DISTINCT device_id FROM tea_device_bindings WHERE identity_id IN (${placeholders})`)
      .all(...unique) as Array<{ device_id: string }>;
    return rows.map((r) => r.device_id);
  }

  unlinkDevice(deviceId: string): void {
    this.db.prepare("DELETE FROM tea_device_bindings WHERE device_id = ?").run(deviceId);
  }

  registerIdentityAndBindDevice(params: {
    deviceId: string;
    accountId?: string;
    /** Explicit display name. Omitted = keep the stored profile (or use the fallback for a new identity). */
    displayName?: string;
    /** Name used ONLY when inserting a brand-new identity without an explicit display name. */
    fallbackDisplayName?: string;
    avatarId?: string;
    statusText?: string;
    specialties?: string[];
    bio?: string;
    signPublicKey: string;
    dhPublicKey: string;
    proofSignature: string;
  }): { identity: TeaPublicIdentity; vault: TeaDeviceVaultRecord | null } {
    if (
      !isBase64UrlToken(params.signPublicKey, 40, 64) ||
      !isBase64UrlToken(params.dhPublicKey, 40, 64) ||
      !isBase64UrlToken(params.proofSignature, 80, 128)
    ) {
      throw new TeaHttpError(400, "invalid_key_material", "伙伴身份公钥或签名证明格式无效");
    }
    const identityId = deriveTeaIdentityId(params.signPublicKey, params.dhPublicKey);
    const verified = verifyTeaDeviceBindProof(
      identityId,
      params.deviceId,
      params.signPublicKey,
      params.dhPublicKey,
      params.proofSignature,
    );
    if (!verified) {
      throw new TeaHttpError(403, "invalid_proof", "伙伴身份签名校验失败，拒绝绑定设备");
    }

    const accountId = normalizeTeaAccountId(params.accountId);
    const explicitName = normalizeTeaTitle(params.displayName) || null;
    const insertName =
      explicitName || normalizeTeaTitle(params.fallbackDisplayName) || TEA_FALLBACK_DISPLAY_NAME;
    const statusText = params.statusText !== undefined ? normalizeTeaStatusText(params.statusText) : null;
    const specialtiesJson =
      params.specialties !== undefined ? JSON.stringify(normalizeTeaSpecialties(params.specialties) ?? []) : null;
    const bio = params.bio !== undefined ? normalizeTeaBio(params.bio) : null;
    const avatarId = typeof params.avatarId === "string" && params.avatarId.trim() ? params.avatarId.trim().slice(0, 64) : null;
    const fingerprint = computeTeaFingerprint(params.signPublicKey, params.dhPublicKey);
    const now = Date.now();

    return this.runInTx(() => {
      const existing = this.db
        .prepare("SELECT * FROM tea_identities WHERE identity_id = ?")
        .get(identityId) as IdentityRow | undefined;
      if (existing) {
        this.db
          .prepare(
            `UPDATE tea_identities
             SET display_name = COALESCE(?, display_name), avatar_id = COALESCE(?, avatar_id),
                 status_text = COALESCE(?, status_text), specialties_json = COALESCE(?, specialties_json),
                 bio = COALESCE(?, bio), updated_at = ?
             WHERE identity_id = ?`,
          )
          .run(explicitName, avatarId, statusText, specialtiesJson, bio, now, identityId);
      } else {
        this.db
          .prepare(
            `INSERT INTO tea_identities
             (identity_id, account_id, display_name, avatar_id, status_text, specialties_json, bio, sign_public_key, dh_public_key, fingerprint, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            identityId,
            accountId,
            insertName,
            avatarId,
            statusText ?? "",
            specialtiesJson ?? "[]",
            bio ?? "",
            params.signPublicKey,
            params.dhPublicKey,
            fingerprint,
            now,
            now,
          );
      }

      this.db
        .prepare(
          `INSERT OR REPLACE INTO tea_device_bindings (device_id, identity_id, account_id, bound_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(params.deviceId, identityId, accountId, now);

      const idRow = this.db
        .prepare("SELECT * FROM tea_identities WHERE identity_id = ?")
        .get(identityId) as unknown as IdentityRow;
      const vaultRow = this.db
        .prepare("SELECT * FROM tea_device_vault WHERE account_id = ?")
        .get(accountId) as VaultRow | undefined;
      return {
        identity: this.mapIdentity(idRow),
        vault: vaultRow ? this.mapVault(vaultRow) : null,
      };
    });
  }

  /**
   * Edits the caller's own profile (display name / personal status / built-in avatar) and
   * returns every viewer device that must refresh: the caller's sibling devices, its peers and
   * all co-members of rooms it is (or was) in. The device-bound identity is the only writable
   * one, so a device can never rename another user.
   */
  updateIdentityProfile(
    deviceId: string,
    rawPatch: unknown,
  ): { identity: TeaPublicIdentity; notifyDevices: string[] } {
    const caller = this.requireBoundIdentity(deviceId);
    const patch = normalizeTeaProfilePatch(rawPatch);
    if (!patch) {
      throw new TeaHttpError(400, "invalid_profile", "请填写有效的显示名称、个人状态或内置头像");
    }
    const specialtiesJson = patch.specialties !== undefined ? JSON.stringify(patch.specialties) : null;
    const bio = patch.bio !== undefined ? patch.bio : null;
    const now = Date.now();
    return this.runInTx(() => {
      this.db
        .prepare(
          `UPDATE tea_identities
           SET display_name = COALESCE(?, display_name), avatar_id = COALESCE(?, avatar_id),
               status_text = COALESCE(?, status_text), specialties_json = COALESCE(?, specialties_json),
               bio = COALESCE(?, bio), updated_at = ?
           WHERE identity_id = ?`,
        )
        .run(
          patch.displayName ?? null,
          patch.avatarId ?? null,
          patch.statusText ?? null,
          specialtiesJson,
          bio,
          now,
          caller.identityId,
        );
      const row = this.db
        .prepare("SELECT * FROM tea_identities WHERE identity_id = ?")
        .get(caller.identityId) as unknown as IdentityRow;
      const related = this.db
        .prepare(
          `SELECT owner_identity_id AS id FROM tea_peers WHERE peer_identity_id = ?
           UNION SELECT peer_identity_id AS id FROM tea_peers WHERE owner_identity_id = ?
           UNION SELECT m2.identity_id AS id FROM tea_room_members m1
             JOIN tea_room_members m2 ON m2.room_id = m1.room_id
             WHERE m1.identity_id = ? AND m2.left_at IS NULL`,
        )
        .all(caller.identityId, caller.identityId, caller.identityId) as Array<{ id: string }>;
      return {
        identity: this.mapIdentity(row),
        notifyDevices: this.devicesForIdentities([caller.identityId, ...related.map((r) => r.id)]),
      };
    });
  }

  private listBoundDeviceNames(identityId: string, accountId: string): string[] {
    const hasDevicesTable = Boolean(
      this.db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'devices'")
        .get(),
    );
    if (!hasDevicesTable) return [];
    const rows = this.db
      .prepare(
        `SELECT d.name AS name
         FROM tea_device_bindings b
         JOIN devices d ON d.id = b.device_id
         WHERE b.identity_id = ? OR b.account_id = ?
         ORDER BY b.bound_at ASC, d.created_at ASC`,
      )
      .all(identityId, accountId) as Array<{ name: string | null }>;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const row of rows) {
      const name = typeof row.name === "string" ? row.name.trim() : "";
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
    return out;
  }

  getVault(
    deviceId: string,
    accountIdRaw?: string,
  ): TeaVaultGetResponse {
    const binding = this.db
      .prepare("SELECT account_id, identity_id FROM tea_device_bindings WHERE device_id = ?")
      .get(deviceId) as { account_id: string; identity_id: string } | undefined;
    const accountId =
      accountIdRaw !== undefined
        ? normalizeTeaAccountId(accountIdRaw)
        : (binding?.account_id ?? TEA_DEFAULT_ACCOUNT_ID);
    if (binding && binding.account_id !== accountId) {
      throw new TeaHttpError(403, "vault_account_mismatch", "当前设备已绑定其他账号，禁止读取该密钥保险箱");
    }
    const vaultRow = this.db
      .prepare("SELECT * FROM tea_device_vault WHERE account_id = ?")
      .get(accountId) as VaultRow | undefined;
    if (!vaultRow) {
      return {
        vault: null, identity: null, accountId,
        hasSocialData: false,
        peerCount: 0,
        roomCount: 0,
        groupCount: 0,
        messageCount: 0,
        boundDeviceNames: [],
      };
    }
    const staleDeviceBinding = Boolean(binding && vaultRow.identity_id !== binding.identity_id);
    const idRow = this.db
      .prepare("SELECT * FROM tea_identities WHERE identity_id = ?")
      .get(vaultRow.identity_id) as IdentityRow | undefined;

    const targetId = vaultRow.identity_id;
    const now = Date.now();
    const peerRow = this.db
      .prepare(
        `SELECT COUNT(DISTINCT CASE WHEN owner_identity_id = ? THEN peer_identity_id ELSE owner_identity_id END) AS cnt
         FROM tea_peers
         WHERE owner_identity_id = ? OR peer_identity_id = ?`,
      )
      .get(targetId, targetId, targetId) as { cnt: number } | undefined;
    const roomRow = this.db
      .prepare(
        `SELECT
           COUNT(DISTINCT m.room_id) AS room_cnt,
           COUNT(DISTINCT CASE WHEN r.kind = 'group' THEN m.room_id END) AS group_cnt
         FROM tea_room_members m
         JOIN tea_rooms r ON r.id = m.room_id
         WHERE m.identity_id = ? AND m.left_at IS NULL`,
      )
      .get(targetId) as { room_cnt: number; group_cnt: number } | undefined;
    const msgRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM tea_messages
         WHERE (
           sender_identity_id = ?
           OR room_id IN (SELECT room_id FROM tea_room_members WHERE identity_id = ? AND left_at IS NULL)
         ) AND expires_at > ?`,
      )
      .get(targetId, targetId, now) as { cnt: number } | undefined;

    const peerCount = Number(peerRow?.cnt ?? 0);
    const roomCount = Number(roomRow?.room_cnt ?? 0);
    const groupCount = Number(roomRow?.group_cnt ?? 0);
    const messageCount = Number(msgRow?.cnt ?? 0);
    const hasSocialData = peerCount > 0 || roomCount > 0 || messageCount > 0;
    const boundDeviceNames = this.listBoundDeviceNames(targetId, accountId);

    return {
      vault: this.mapVault(vaultRow),
      identity: idRow ? this.mapIdentity(idRow) : null,
      accountId, ...(staleDeviceBinding ? { staleDeviceBinding: true } : {}),
      hasSocialData,
      peerCount,
      roomCount,
      groupCount,
      messageCount,
      boundDeviceNames,
    };
  }

  /**
   * Atomically wipes all Tea House records scoped to a single account so a paired viewer device
   * can cleanly re-initialize a fresh client-generated E2EE identity & vault without leaving
   * orphan rows or affecting other accounts on the same Relay.
   */
  resetAccountIdentity(
    deviceId: string,
    params: { accountId?: string; confirmReset: unknown },
  ): {
    accountId: string;
    resetAt: number;
    accountDevices: string[];
    otherAccountBoundDevices: ReadonlySet<string>;
    peerRemovedNotifications: Array<{ targetDevices: string[]; peerIdentityId: string; roomId?: string }>;
    groupMemberLeftNotifications: Array<{ targetDevices: string[]; roomId: string }>;
    cleared: TeaIdentityResetResponse["cleared"];
  } {
    if (params.confirmReset !== true) {
      throw new TeaHttpError(400, "confirm_reset_required", "重置伙伴身份必须显式确认 confirmReset: true");
    }

    const binding = this.db
      .prepare("SELECT account_id, identity_id FROM tea_device_bindings WHERE device_id = ?")
      .get(deviceId) as { account_id: string; identity_id: string } | undefined;
    const accountId =
      params.accountId !== undefined
        ? normalizeTeaAccountId(params.accountId)
        : (binding?.account_id ?? TEA_DEFAULT_ACCOUNT_ID);
    if (binding && binding.account_id !== accountId) {
      throw new TeaHttpError(403, "vault_account_mismatch", "当前设备已绑定其他账号，禁止重置该账号伙伴身份");
    }

    const resetAt = Date.now();

    return this.runInTx(() => {
      const otherBoundRows = this.db
        .prepare("SELECT DISTINCT device_id FROM tea_device_bindings WHERE account_id != ?")
        .all(accountId) as Array<{ device_id: string }>;
      const otherAccountBoundDevices = new Set(otherBoundRows.map((r) => r.device_id));

      const idSet = new Set<string>();
      for (const r of this.db
        .prepare("SELECT identity_id FROM tea_identities WHERE account_id = ?")
        .all(accountId) as Array<{ identity_id: string }>) {
        idSet.add(r.identity_id);
      }
      for (const r of this.db
        .prepare("SELECT identity_id FROM tea_device_vault WHERE account_id = ?")
        .all(accountId) as Array<{ identity_id: string }>) {
        idSet.add(r.identity_id);
      }
      for (const r of this.db
        .prepare("SELECT identity_id FROM tea_device_bindings WHERE account_id = ?")
        .all(accountId) as Array<{ identity_id: string }>) {
        idSet.add(r.identity_id);
      }
      const identityIds = [...idSet];

      const accountDeviceSet = new Set<string>();
      for (const r of this.db
        .prepare("SELECT DISTINCT device_id FROM tea_device_bindings WHERE account_id = ?")
        .all(accountId) as Array<{ device_id: string }>) {
        accountDeviceSet.add(r.device_id);
      }
      for (const devId of this.devicesForIdentities(identityIds)) {
        accountDeviceSet.add(devId);
      }

      const peerRemovedNotifications: Array<{ targetDevices: string[]; peerIdentityId: string; roomId?: string }> = [];
      const groupMemberLeftNotifications: Array<{ targetDevices: string[]; roomId: string }> = [];
      const cleared: TeaIdentityResetResponse["cleared"] = {
        identities: 0,
        vaults: 0,
        bindings: 0,
        peers: 0,
        rooms: 0,
        roomMembers: 0,
        messages: 0,
        invites: 0,
        consults: 0,
      };

      if (identityIds.length > 0) {
        const ph = identityIds.map(() => "?").join(",");

        // Capture former peer relationships so external peers can refresh cleanly after reset.
        const peerLinks = this.db
          .prepare(
            `SELECT owner_identity_id, peer_identity_id
             FROM tea_peers
             WHERE owner_identity_id IN (${ph}) OR peer_identity_id IN (${ph})`,
          )
          .all(...identityIds, ...identityIds) as Array<{
          owner_identity_id: string;
          peer_identity_id: string;
        }>;
        const notifiedPairKeys = new Set<string>();
        for (const link of peerLinks) {
          const resetId = idSet.has(link.owner_identity_id) ? link.owner_identity_id : link.peer_identity_id;
          const externalPeerId = resetId === link.owner_identity_id ? link.peer_identity_id : link.owner_identity_id;
          if (idSet.has(externalPeerId)) continue;
          const pairKey = `${resetId}::${externalPeerId}`;
          if (notifiedPairKeys.has(pairKey)) continue;
          notifiedPairKeys.add(pairKey);
          const targetDevices = this.devicesForIdentities([externalPeerId]);
          if (targetDevices.length > 0) {
            peerRemovedNotifications.push({
              targetDevices,
              peerIdentityId: resetId,
              roomId: deterministicTeaDmRoomId(resetId, externalPeerId),
            });
          }
        }

        // Collect all rooms touched by this account's identities.
        const relatedRooms = this.db
          .prepare(
            `SELECT DISTINCT r.id, r.kind
             FROM tea_rooms r
             LEFT JOIN tea_room_members m ON m.room_id = r.id
             WHERE r.created_by IN (${ph}) OR m.identity_id IN (${ph})`,
          )
          .all(...identityIds, ...identityIds) as Array<{ id: string; kind: string }>;

        const dmRoomIds = relatedRooms.filter((r) => r.kind === "dm").map((r) => r.id);
        const groupRoomIds = relatedRooms.filter((r) => r.kind !== "dm").map((r) => r.id);

        // 1v1 DM rooms involving the reset identity are wiped completely.
        if (dmRoomIds.length > 0) {
          const dmPh = dmRoomIds.map(() => "?").join(",");
          cleared.messages += Number(
            this.db.prepare(`DELETE FROM tea_messages WHERE room_id IN (${dmPh})`).run(...dmRoomIds).changes,
          );
          cleared.roomMembers += Number(
            this.db.prepare(`DELETE FROM tea_room_members WHERE room_id IN (${dmPh})`).run(...dmRoomIds).changes,
          );
          cleared.rooms += Number(
            this.db.prepare(`DELETE FROM tea_rooms WHERE id IN (${dmPh})`).run(...dmRoomIds).changes,
          );
        }

        // Remove this account's membership and authored messages from any group rooms,
        // and wipe any group rooms that have zero remaining active members.
        cleared.messages += Number(
          this.db.prepare(`DELETE FROM tea_messages WHERE sender_identity_id IN (${ph})`).run(...identityIds).changes,
        );
        cleared.roomMembers += Number(
          this.db.prepare(`DELETE FROM tea_room_members WHERE identity_id IN (${ph})`).run(...identityIds).changes,
        );

        for (const grpId of groupRoomIds) {
          const remaining = this.db
            .prepare("SELECT COUNT(*) AS cnt FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
            .get(grpId) as { cnt: number };
          if (Number(remaining.cnt) === 0) {
            cleared.invites += Number(
              this.db.prepare("DELETE FROM tea_invites WHERE room_id = ?").run(grpId).changes,
            );
            cleared.messages += Number(
              this.db.prepare("DELETE FROM tea_messages WHERE room_id = ?").run(grpId).changes,
            );
            cleared.roomMembers += Number(
              this.db.prepare("DELETE FROM tea_room_members WHERE room_id = ?").run(grpId).changes,
            );
            cleared.rooms += Number(
              this.db.prepare("DELETE FROM tea_rooms WHERE id = ?").run(grpId).changes,
            );
          } else {
            // Remaining external members must ONLY receive tea_room_update(member_left), NEVER peer_removed(grpId).
            const remainingMembers = this.db
              .prepare("SELECT identity_id FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
              .all(grpId) as Array<{ identity_id: string }>;
            const targetDevices = this.devicesForIdentities(remainingMembers.map((m) => m.identity_id));
            if (targetDevices.length > 0) {
              groupMemberLeftNotifications.push({
                targetDevices,
                roomId: grpId,
              });
            }
          }
        }

        cleared.peers += Number(
          this.db
            .prepare(`DELETE FROM tea_peers WHERE owner_identity_id IN (${ph}) OR peer_identity_id IN (${ph})`)
            .run(...identityIds, ...identityIds).changes,
        );
        cleared.invites += Number(
          this.db
            .prepare(`DELETE FROM tea_invites WHERE creator_identity_id IN (${ph}) OR consumed_by_identity_id IN (${ph})`)
            .run(...identityIds, ...identityIds).changes,
        );
        cleared.consults += Number(
          this.db
            .prepare(`DELETE FROM tea_consults WHERE requester_identity_id IN (${ph}) OR target_identity_id IN (${ph})`)
            .run(...identityIds, ...identityIds).changes,
        );
        cleared.bindings += Number(this.db.prepare(`DELETE FROM tea_device_bindings WHERE account_id = ? OR identity_id IN (${ph})`).run(accountId, ...identityIds).changes);
        cleared.vaults += Number(this.db.prepare(`DELETE FROM tea_device_vault WHERE account_id = ? OR identity_id IN (${ph})`).run(accountId, ...identityIds).changes);
        cleared.identities += Number(this.db.prepare(`DELETE FROM tea_identities WHERE account_id = ? OR identity_id IN (${ph})`).run(accountId, ...identityIds).changes);
      } else {
        cleared.bindings += Number(
          this.db.prepare("DELETE FROM tea_device_bindings WHERE account_id = ?").run(accountId).changes,
        );
        cleared.vaults += Number(
          this.db.prepare("DELETE FROM tea_device_vault WHERE account_id = ?").run(accountId).changes,
        );
        cleared.identities += Number(
          this.db.prepare("DELETE FROM tea_identities WHERE account_id = ?").run(accountId).changes,
        );
      }
      this.deviceGrants.clearForAccount(accountId);

      return {
        accountId,
        resetAt,
        accountDevices: [...accountDeviceSet],
        otherAccountBoundDevices,
        peerRemovedNotifications,
        groupMemberLeftNotifications,
        cleared,
      };
    });
  }

  putVault(
    deviceId: string,
    params: {
      accountId?: string;
      identityId: string;
      version: number;
      salt: string;
      iv: string;
      ciphertext: string;
      aad: string;
      kdf?: string;
      kdfIterations?: number;
    },
  ): { vault: TeaDeviceVaultRecord; notifyDevices: string[]; otherAccountBoundDevices: ReadonlySet<string> } {
    const caller = this.requireBoundIdentity(deviceId);
    const accountId = normalizeTeaAccountId(params.accountId ?? caller.accountId);
    if (caller.accountId !== accountId) {
      throw new TeaHttpError(403, "vault_account_mismatch", "当前设备无权写入其他账号的密钥保险箱");
    }
    if (caller.identityId !== params.identityId) {
      throw new TeaHttpError(403, "identity_mismatch", "当前设备无权更新其他身份的密钥保险箱");
    }
    const kdf = params.kdf ?? "pbkdf2-sha256";
    const kdfIterations = params.kdfIterations ?? TEA_VAULT_PBKDF2_ITERATIONS;
    if (
      kdf !== "pbkdf2-sha256" ||
      !Number.isInteger(kdfIterations) ||
      kdfIterations < TEA_VAULT_PBKDF2_ITERATIONS
    ) {
      throw new TeaHttpError(400, "invalid_vault_kdf", "加密密钥保险箱 KDF 强度不足");
    }
    if (
      !Number.isInteger(params.version) ||
      params.version < 1 ||
      !isBase64UrlToken(params.salt, 16, 64) ||
      !isBase64UrlToken(params.iv, 12, 32) ||
      !isBase64UrlToken(params.ciphertext, 32, TEA_MAX_CIPHERTEXT_BYTES) ||
      typeof params.aad !== "string" ||
      params.aad.length === 0 ||
      params.aad.length > 256
    ) {
      throw new TeaHttpError(400, "invalid_vault_envelope", "加密密钥保险箱格式无效");
    }
    const now = Date.now();
    const vault = this.runInTx(() => {
      const existing = this.db
        .prepare("SELECT * FROM tea_device_vault WHERE account_id = ?")
        .get(accountId) as VaultRow | undefined;
      if (existing && existing.identity_id !== caller.identityId) {
        throw new TeaHttpError(409, "vault_identity_conflict", "该账号已绑定其他伙伴身份");
      }
      this.db
        .prepare(
          `INSERT OR REPLACE INTO tea_device_vault
           (account_id, identity_id, version, salt, iv, ciphertext, aad, kdf, kdf_iterations, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          accountId,
          caller.identityId,
          params.version,
          params.salt,
          params.iv,
          params.ciphertext,
          params.aad,
          kdf,
          kdfIterations,
          now,
        );
      const saved = this.db
        .prepare("SELECT * FROM tea_device_vault WHERE account_id = ?")
        .get(accountId) as unknown as VaultRow;
      return this.mapVault(saved);
    });
    const notifyDevices = this.devicesForIdentities([caller.identityId]).filter((d) => d !== deviceId);
    const otherBoundRows = this.db
      .prepare("SELECT DISTINCT device_id FROM tea_device_bindings WHERE account_id != ?")
      .all(accountId) as Array<{ device_id: string }>;
    const otherAccountBoundDevices = new Set(otherBoundRows.map((r) => r.device_id));
    return { vault, notifyDevices, otherAccountBoundDevices };
  }

  private buildRoomSummary(roomRow: RoomRow, viewerIdentityId: string): TeaRoomSummary {
    const memberRows = this.db
      .prepare(
        `SELECT m.room_id, m.identity_id, m.role, m.joined_at, m.left_at, m.key_epoch, m.sender_key_wraps_json,
                i.display_name, i.avatar_id, i.specialties_json, i.bio, i.home_relay_url, i.sign_public_key, i.dh_public_key, i.fingerprint
         FROM tea_room_members m
         JOIN tea_identities i ON i.identity_id = m.identity_id
         WHERE m.room_id = ?
         ORDER BY m.joined_at ASC, m.identity_id ASC`,
      )
      .all(roomRow.id) as unknown as RoomMemberRow[];

    const members: TeaRoomMemberView[] = memberRows.map((m) => {
      let wrapsForViewer:
        | Array<{ keyEpoch: number; wrap: TeaSenderKeyWrapEnvelope; recipientIdentityIds: string[] }>
        | undefined;
      if (roomRow.kind === "group" && m.sender_key_wraps_json && m.sender_key_wraps_json !== "{}") {
        try {
          const parsed = JSON.parse(m.sender_key_wraps_json) as StoredSenderKeyWrapsByEpoch;
          const matched: Array<{
            keyEpoch: number;
            wrap: TeaSenderKeyWrapEnvelope;
            recipientIdentityIds: string[];
          }> = [];
          for (const [epochStr, byRecipient] of Object.entries(parsed)) {
            const epoch = Number(epochStr);
            const wrap = byRecipient?.[viewerIdentityId];
            if (Number.isInteger(epoch) && epoch > 0 && wrap) {
              matched.push({
                keyEpoch: epoch,
                wrap,
                recipientIdentityIds: Object.keys(byRecipient).sort(),
              });
            }
          }
          if (matched.length > 0) {
            matched.sort((a, b) => a.keyEpoch - b.keyEpoch);
            wrapsForViewer = matched;
          }
        } catch {
          // ignore corrupted json
        }
      }
      const specialties = this.parseSpecialtiesJson(m.specialties_json);
      const bio = m.bio ? normalizeTeaBio(m.bio) : "";
      const homeRelayUrl = m.home_relay_url ? normalizeTeaRelayBaseUrl(m.home_relay_url) : null;
      return {
        identityId: m.identity_id,
        displayName: m.display_name,
        ...(m.avatar_id ? { avatarId: m.avatar_id } : {}),
        ...(specialties.length > 0 ? { specialties } : {}),
        ...(bio ? { bio } : {}),
        ...(homeRelayUrl ? { homeRelayUrl } : {}),
        signPublicKey: m.sign_public_key,
        dhPublicKey: m.dh_public_key,
        fingerprint: m.fingerprint,
        role: m.role as TeaMemberRole,
        joinedAt: m.joined_at,
        leftAt: m.left_at,
        keyEpoch: m.key_epoch,
        ...(wrapsForViewer ? { senderKeyWraps: wrapsForViewer } : {}),
      };
    });

    let title = roomRow.title;
    if (roomRow.kind === "dm") {
      const peer = members.find((m) => m.identityId !== viewerIdentityId);
      if (peer) title = peer.displayName;
    }

    const originRelayUrl = roomRow.origin_relay_url ? normalizeTeaRelayBaseUrl(roomRow.origin_relay_url) : null;
    const isFederated = Boolean(originRelayUrl || members.some((m) => Boolean(m.homeRelayUrl)));

    return {
      id: roomRow.id,
      kind: roomRow.kind as "dm" | "group",
      title,
      createdBy: roomRow.created_by,
      lastSeq: roomRow.last_seq,
      createdAt: roomRow.created_at,
      updatedAt: roomRow.updated_at,
      ...(originRelayUrl ? { originRelayUrl } : {}),
      ...(isFederated ? { federated: true } : {}),
      members,
    };
  }

  getBootstrap(deviceId: string): TeaBootstrapResponse {
    const identity = this.getBoundIdentityForDevice(deviceId);
    if (!identity) {
      return { identity: null, peers: [], rooms: [] };
    }
    const peerRows = this.db
      .prepare(
        `SELECT p.peer_identity_id, p.pinned, p.status, p.created_at, p.updated_at,
                i.display_name, i.avatar_id, i.status_text, i.specialties_json, i.bio, i.home_relay_url, i.sign_public_key, i.dh_public_key, i.fingerprint
         FROM tea_peers p
         JOIN tea_identities i ON i.identity_id = p.peer_identity_id
         WHERE p.owner_identity_id = ?
         ORDER BY p.pinned DESC, p.updated_at DESC`,
      )
      .all(identity.identityId) as unknown as Array<{
      peer_identity_id: string;
      pinned: number;
      status: string;
      created_at: number;
      updated_at: number;
      display_name: string;
      avatar_id: string | null;
      status_text: string | null;
      specialties_json: string | null;
      bio: string | null;
      home_relay_url: string | null;
      sign_public_key: string;
      dh_public_key: string;
      fingerprint: string;
    }>;

    const peers: TeaPeerView[] = peerRows.map((p) => {
      const specialties = this.parseSpecialtiesJson(p.specialties_json);
      const bio = p.bio ? normalizeTeaBio(p.bio) : "";
      const homeRelayUrl = p.home_relay_url ? normalizeTeaRelayBaseUrl(p.home_relay_url) : null;
      return {
        peerIdentityId: p.peer_identity_id,
        displayName: p.display_name,
        ...(p.avatar_id ? { avatarId: p.avatar_id } : {}),
        ...(p.status_text ? { statusText: p.status_text } : {}),
        ...(specialties.length > 0 ? { specialties } : {}),
        ...(bio ? { bio } : {}),
        ...(homeRelayUrl ? { homeRelayUrl } : {}),
        signPublicKey: p.sign_public_key,
        dhPublicKey: p.dh_public_key,
        fingerprint: p.fingerprint,
        pinned: Boolean(p.pinned),
        status: p.status,
        createdAt: p.created_at,
        updatedAt: p.updated_at,
      };
    });

    const roomRows = this.db
      .prepare(
        `SELECT r.* FROM tea_rooms r
         JOIN tea_room_members m ON m.room_id = r.id
         WHERE m.identity_id = ? AND m.left_at IS NULL
         ORDER BY r.updated_at DESC`,
      )
      .all(identity.identityId) as unknown as RoomRow[];

    const rooms = roomRows.map((r) => this.buildRoomSummary(r, identity.identityId));
    return { identity, peers, rooms };
  }

  setPeerPinned(
    deviceId: string,
    peerIdentityId: string,
    pinned: boolean,
  ): { peer: TeaPeerView; notifyDevices: string[] } {
    const caller = this.requireBoundIdentity(deviceId);
    const now = Date.now();
    const res = this.db
      .prepare("UPDATE tea_peers SET pinned = ?, updated_at = ? WHERE owner_identity_id = ? AND peer_identity_id = ?")
      .run(pinned ? 1 : 0, now, caller.identityId, peerIdentityId);
    if (Number(res.changes) === 0) {
      throw new TeaHttpError(404, "peer_not_found", "未找到该好友");
    }
    const boot = this.getBootstrap(deviceId);
    const peer = boot.peers.find((p) => p.peerIdentityId === peerIdentityId);
    if (!peer) throw new TeaHttpError(404, "peer_not_found", "未找到该好友");
    return { peer, notifyDevices: this.devicesForIdentities([caller.identityId]) };
  }

  /**
   * Atomically unlinks a bidirectional Tea Circle friend relationship and marks both
   * participants as left in their deterministic 1v1 DM room so neither side can push new
   * messages or consultations after removal.
   */
  removePeer(
    deviceId: string,
    peerIdentityId: string,
    now = Date.now(),
  ): { roomId: string; affectedIdentityIds: string[]; notifyDevices: string[] } {
    const caller = this.requireBoundIdentity(deviceId);
    if (!peerIdentityId || peerIdentityId === caller.identityId) {
      throw new TeaHttpError(400, "invalid_peer", "无效的好友标识");
    }
    return this.runInTx(() => {
      const link = this.db
        .prepare("SELECT 1 AS ok FROM tea_peers WHERE owner_identity_id = ? AND peer_identity_id = ?")
        .get(caller.identityId, peerIdentityId) as { ok: number } | undefined;
      if (!link) {
        throw new TeaHttpError(404, "peer_not_found", "未找到该好友");
      }
      this.db
        .prepare(
          `DELETE FROM tea_peers
           WHERE (owner_identity_id = ? AND peer_identity_id = ?)
              OR (owner_identity_id = ? AND peer_identity_id = ?)`,
        )
        .run(caller.identityId, peerIdentityId, peerIdentityId, caller.identityId);

      const dmRoomId = deterministicTeaDmRoomId(caller.identityId, peerIdentityId);
      this.db
        .prepare(
          `UPDATE tea_room_members
           SET left_at = COALESCE(left_at, ?)
           WHERE room_id = ? AND identity_id IN (?, ?)`,
        )
        .run(now, dmRoomId, caller.identityId, peerIdentityId);
      this.db.prepare("UPDATE tea_rooms SET updated_at = ? WHERE id = ?").run(now, dmRoomId);

      const affectedIdentityIds = [caller.identityId, peerIdentityId];
      return {
        roomId: dmRoomId,
        affectedIdentityIds,
        notifyDevices: this.devicesForIdentities(affectedIdentityIds),
      };
    });
  }

  createInvite(
    deviceId: string,
    params: { kind: TeaInviteKind; roomId?: string; ttlMs?: number; handshakeMac: string },
  ): TeaInviteCreated {
    const caller = this.requireBoundIdentity(deviceId);
    if (!isBase64UrlToken(params.handshakeMac, 40, 64)) {
      throw new TeaHttpError(400, "invalid_handshake_mac", "缺少有效的邀请握手校验码");
    }
    const kind: TeaInviteKind = params.kind === "group" ? "group" : "dm";
    let roomId: string | null = null;
    let roomTitle: string | null = null;

    if (kind === "group") {
      if (!params.roomId || typeof params.roomId !== "string") {
        throw new TeaHttpError(400, "room_id_required", "群聊邀请需要指定 roomId");
      }
      const membership = this.db
        .prepare(
          `SELECT r.id, r.title, r.kind FROM tea_rooms r
           JOIN tea_room_members m ON m.room_id = r.id
           WHERE r.id = ? AND m.identity_id = ? AND m.left_at IS NULL`,
        )
        .get(params.roomId, caller.identityId) as { id: string; title: string; kind: string } | undefined;
      if (!membership || membership.kind !== "group") {
        throw new TeaHttpError(403, "not_group_member", "仅群成员可创建该群聊的临时邀请链接");
      }
      roomId = membership.id;
      roomTitle = membership.title;
    }

    const rawTtl = typeof params.ttlMs === "number" && Number.isFinite(params.ttlMs) ? params.ttlMs : TEA_INVITE_TTL_MS;
    const ttlMs = Math.min(Math.max(Math.round(rawTtl), TEA_INVITE_MIN_TTL_MS), TEA_INVITE_TTL_MS);
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const token = `t_${bytesToBase64Url(randomBytes(18))}`;
    const tokenHash = sha256Hex(token);

    this.db
      .prepare(
        `INSERT INTO tea_invites
         (token_hash, kind, room_id, room_title, handshake_mac, creator_identity_id, created_at, expires_at, consumed_at, consumed_by_identity_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(tokenHash, kind, roomId, roomTitle, params.handshakeMac, caller.identityId, now, expiresAt);

    return {
      token,
      kind,
      ...(roomId ? { roomId } : {}),
      ...(roomTitle ? { roomTitle } : {}),
      handshakeMac: params.handshakeMac,
      createdAt: now,
      expiresAt,
      ttlMs,
      creator: caller,
    };
  }

  previewInvite(token: string, now = Date.now()): TeaInvitePreview {
    if (!isBase64UrlToken(token, 12, 96)) {
      throw new TeaHttpError(400, "invalid_token", "邀请链接口令格式无效");
    }
    const row = this.db
      .prepare("SELECT * FROM tea_invites WHERE token_hash = ?")
      .get(sha256Hex(token)) as InviteRow | undefined;
    if (!row) {
      throw new TeaHttpError(404, "invite_not_found", "未找到该临时邀请链接");
    }
    if (row.consumed_at !== null) {
      throw new TeaHttpError(410, "invite_consumed", "该临时邀请链接已被使用并自动失效");
    }
    if (row.expires_at <= now) {
      throw new TeaHttpError(410, "invite_expired", "该临时邀请链接已超过 15 分钟自动过期");
    }
    const creator = this.getIdentityById(row.creator_identity_id);
    if (!creator) {
      throw new TeaHttpError(404, "creator_not_found", "邀请发起方身份不存在");
    }
    return {
      token,
      kind: row.kind as TeaInviteKind,
      ...(row.room_id ? { roomId: row.room_id } : {}),
      ...(row.room_title ? { roomTitle: row.room_title } : {}),
      handshakeMac: row.handshake_mac,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      creator,
    };
  }

  revokeInvite(deviceId: string, token: string): void {
    const caller = this.requireBoundIdentity(deviceId);
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tea_invites
         SET consumed_at = COALESCE(consumed_at, ?)
         WHERE token_hash = ? AND creator_identity_id = ?`,
      )
      .run(now, sha256Hex(token), caller.identityId);
  }

  /**
   * Atomically consumes a single-use short-TTL invite using SQLite CAS inside `BEGIN IMMEDIATE`.
   * Under arbitrary concurrency (e.g. 16 simultaneous accepts), strictly ONE caller wins and
   * all remaining callers cleanly receive `410 invite_consumed`.
   */
  acceptInvite(
    deviceId: string,
    token: string,
    now = Date.now(),
  ): {
    room: TeaRoomSummary;
    peer: TeaPublicIdentity;
    inviteKind: TeaInviteKind;
    affectedIdentityIds: string[];
  } {
    if (!isBase64UrlToken(token, 12, 96)) {
      throw new TeaHttpError(400, "invalid_token", "邀请链接口令格式无效");
    }
    const acceptor = this.requireBoundIdentity(deviceId);
    const tokenHash = sha256Hex(token);

    return this.runInTx(() => {
      const existing = this.db
        .prepare("SELECT * FROM tea_invites WHERE token_hash = ?")
        .get(tokenHash) as InviteRow | undefined;
      if (!existing) {
        throw new TeaHttpError(404, "invite_not_found", "未找到该临时邀请链接");
      }
      if (existing.creator_identity_id === acceptor.identityId) {
        throw new TeaHttpError(400, "cannot_accept_own_invite", "不能接受自己发起的临时邀请链接");
      }

      // Atomic CAS: succeeds strictly once when unconsumed and unexpired.
      const cas = this.db
        .prepare(
          `UPDATE tea_invites
           SET consumed_at = ?, consumed_by_identity_id = ?
           WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ?`,
        )
        .run(now, acceptor.identityId, tokenHash, now);

      if (Number(cas.changes) !== 1) {
        const latest = this.db
          .prepare("SELECT consumed_at, expires_at FROM tea_invites WHERE token_hash = ?")
          .get(tokenHash) as { consumed_at: number | null; expires_at: number } | undefined;
        if (latest && latest.consumed_at !== null) {
          throw new TeaHttpError(410, "invite_consumed", "该临时邀请链接已被使用并自动失效");
        }
        throw new TeaHttpError(410, "invite_expired", "该临时邀请链接已过期");
      }

      const creator = this.getIdentityById(existing.creator_identity_id);
      if (!creator) {
        throw new TeaHttpError(404, "creator_not_found", "邀请发起方身份不存在");
      }

      // Bidirectional peer link between creator and acceptor
      const upsertPeer = this.db.prepare(
        `INSERT INTO tea_peers (owner_identity_id, peer_identity_id, pinned, status, created_at, updated_at)
         VALUES (?, ?, 0, '在线', ?, ?)
         ON CONFLICT(owner_identity_id, peer_identity_id) DO UPDATE SET updated_at = excluded.updated_at`,
      );
      upsertPeer.run(creator.identityId, acceptor.identityId, now, now);
      upsertPeer.run(acceptor.identityId, creator.identityId, now, now);

      let roomRow: RoomRow;
      let affectedIdentityIds: string[];

      if (existing.kind === "dm") {
        const dmRoomId = deterministicTeaDmRoomId(creator.identityId, acceptor.identityId);
        const curRoom = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(dmRoomId) as RoomRow | undefined;
        if (!curRoom) {
          this.db
            .prepare(
              `INSERT INTO tea_rooms (id, kind, title, created_by, last_seq, created_at, updated_at)
               VALUES (?, 'dm', ?, ?, 0, ?, ?)`,
            )
            .run(dmRoomId, creator.displayName, creator.identityId, now, now);
        } else {
          this.db.prepare("UPDATE tea_rooms SET updated_at = ? WHERE id = ?").run(now, dmRoomId);
        }
        const addMember = this.db.prepare(
          `INSERT INTO tea_room_members (room_id, identity_id, role, joined_at, left_at, key_epoch, sender_key_wraps_json)
           VALUES (?, ?, ?, ?, NULL, 0, '{}')
           ON CONFLICT(room_id, identity_id) DO UPDATE SET left_at = NULL`,
        );
        addMember.run(dmRoomId, creator.identityId, "owner", now);
        addMember.run(dmRoomId, acceptor.identityId, "member", now);
        roomRow = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(dmRoomId) as unknown as RoomRow;
        affectedIdentityIds = [creator.identityId, acceptor.identityId];
      } else {
        const groupId = existing.room_id;
        if (!groupId) {
          throw new TeaHttpError(404, "room_not_found", "群聊房间不存在");
        }
        const curRoom = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(groupId) as RoomRow | undefined;
        if (!curRoom || curRoom.kind !== "group") {
          throw new TeaHttpError(404, "room_not_found", "群聊房间不存在");
        }
        const activeCountRow = this.db
          .prepare("SELECT COUNT(*) AS cnt FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
          .get(groupId) as { cnt: number };
        if (activeCountRow.cnt >= TEA_MAX_GROUP_MEMBERS) {
          throw new TeaHttpError(400, "group_full", `群成员已达上限（${TEA_MAX_GROUP_MEMBERS} 人）`);
        }
        this.db
          .prepare(
            `INSERT INTO tea_room_members (room_id, identity_id, role, joined_at, left_at, key_epoch, sender_key_wraps_json)
             VALUES (?, ?, 'member', ?, NULL, 0, '{}')
             ON CONFLICT(room_id, identity_id) DO UPDATE SET left_at = NULL, joined_at = excluded.joined_at`,
          )
          .run(groupId, acceptor.identityId, now);
        this.db.prepare("UPDATE tea_rooms SET updated_at = ? WHERE id = ?").run(now, groupId);
        roomRow = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(groupId) as unknown as RoomRow;
        const memberRows = this.db
          .prepare("SELECT identity_id FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
          .all(groupId) as Array<{ identity_id: string }>;
        affectedIdentityIds = memberRows.map((r) => r.identity_id);
      }

      return {
        room: this.buildRoomSummary(roomRow, acceptor.identityId),
        peer: creator,
        inviteKind: existing.kind as TeaInviteKind,
        affectedIdentityIds,
      };
    });
  }

  createGroupRoom(
    deviceId: string,
    params: { title: string; memberIdentityIds: string[] },
  ): { room: TeaRoomSummary; affectedIdentityIds: string[] } {
    const owner = this.requireBoundIdentity(deviceId);
    const title = normalizeTeaTitle(params.title);
    if (!title) {
      throw new TeaHttpError(400, "invalid_title", "群聊名称不能为空");
    }
    const uniquePeers = [...new Set((params.memberIdentityIds ?? []).filter((id) => typeof id === "string" && id && id !== owner.identityId))];
    if (uniquePeers.length + 1 > TEA_MAX_GROUP_MEMBERS) {
      throw new TeaHttpError(400, "too_many_members", `群成员数量不能超过 ${TEA_MAX_GROUP_MEMBERS} 人`);
    }

    const now = Date.now();
    const roomId = `grp_${bytesToBase64Url(randomBytes(12))}`;

    return this.runInTx(() => {
      for (const peerId of uniquePeers) {
        if (!this.getIdentityById(peerId)) {
          throw new TeaHttpError(404, "member_not_found", `未找到群成员身份: ${peerId}`);
        }
        const activePeer = this.db
          .prepare("SELECT 1 AS ok FROM tea_peers WHERE owner_identity_id = ? AND peer_identity_id = ?")
          .get(owner.identityId, peerId) as { ok: number } | undefined;
        if (!activePeer) {
          const dmRoomId = deterministicTeaDmRoomId(owner.identityId, peerId);
          const unlinkedDm = this.db
            .prepare("SELECT 1 AS ok FROM tea_room_members WHERE room_id = ? AND left_at IS NOT NULL LIMIT 1")
            .get(dmRoomId) as { ok: number } | undefined;
          if (unlinkedDm) {
            throw new TeaHttpError(403, "peer_removed", "已解除好友关系，无法将对方拉入新群聊");
          }
        }
      }
      this.db
        .prepare(
          `INSERT INTO tea_rooms (id, kind, title, created_by, last_seq, created_at, updated_at)
           VALUES (?, 'group', ?, ?, 0, ?, ?)`,
        )
        .run(roomId, title, owner.identityId, now, now);

      const insertMember = this.db.prepare(
        `INSERT INTO tea_room_members (room_id, identity_id, role, joined_at, left_at, key_epoch, sender_key_wraps_json)
         VALUES (?, ?, ?, ?, NULL, 0, '{}')`,
      );
      insertMember.run(roomId, owner.identityId, "owner", now);
      for (const peerId of uniquePeers) {
        insertMember.run(roomId, peerId, "member", now);
      }

      const roomRow = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(roomId) as unknown as RoomRow;
      const affectedIdentityIds = [owner.identityId, ...uniquePeers];
      return {
        room: this.buildRoomSummary(roomRow, owner.identityId),
        affectedIdentityIds,
      };
    });
  }

  publishSenderKeys(
    deviceId: string,
    roomId: string,
    params: { keyEpoch: number; wraps: TeaSenderKeyWrapEnvelope[] },
  ): { room: TeaRoomSummary; affectedIdentityIds: string[] } {
    const caller = this.requireBoundIdentity(deviceId);
    if (!Number.isInteger(params.keyEpoch) || params.keyEpoch < 1 || !Array.isArray(params.wraps) || params.wraps.length === 0) {
      throw new TeaHttpError(400, "invalid_sender_keys", "群发送者密钥包裹参数无效");
    }
    for (const w of params.wraps) {
      if (
        typeof w?.recipientIdentityId !== "string" ||
        !isBase64UrlToken(w.nonce, 12, 32) ||
        !isBase64UrlToken(w.ciphertext, 32, 1024) ||
        !isBase64UrlToken(w.signature, 80, 128)
      ) {
        throw new TeaHttpError(400, "invalid_sender_key_wrap", "群发送者密钥包裹格式无效");
      }
    }
    const now = Date.now();

    return this.runInTx(() => {
      const roomRow = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(roomId) as RoomRow | undefined;
      if (!roomRow || roomRow.kind !== "group") {
        throw new TeaHttpError(404, "room_not_found", "群聊房间不存在");
      }
      const member = this.db
        .prepare("SELECT key_epoch, sender_key_wraps_json, left_at FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
        .get(roomId, caller.identityId) as { key_epoch: number; sender_key_wraps_json: string; left_at: number | null } | undefined;
      if (!member || member.left_at !== null) {
        throw new TeaHttpError(403, "not_room_member", "非群成员无法分发群发送者密钥");
      }
      if (params.keyEpoch <= member.key_epoch) {
        throw new TeaHttpError(409, "stale_key_epoch", "群密钥纪元必须严格递增，不可覆盖已提交纪元");
      }

      let stored: StoredSenderKeyWrapsByEpoch = {};
      try {
        stored = JSON.parse(member.sender_key_wraps_json || "{}") as StoredSenderKeyWrapsByEpoch;
      } catch {
        stored = {};
      }
      const epochMap: Record<string, TeaSenderKeyWrapEnvelope> = {};
      for (const w of params.wraps) {
        epochMap[w.recipientIdentityId] = {
          recipientIdentityId: w.recipientIdentityId,
          nonce: w.nonce,
          ciphertext: w.ciphertext,
          signature: w.signature,
        };
      }
      stored[String(params.keyEpoch)] = epochMap;

      this.db
        .prepare(
          `UPDATE tea_room_members
           SET key_epoch = ?, sender_key_wraps_json = ?
           WHERE room_id = ? AND identity_id = ?`,
        )
        .run(params.keyEpoch, JSON.stringify(stored), roomId, caller.identityId);
      this.db.prepare("UPDATE tea_rooms SET updated_at = ? WHERE id = ?").run(now, roomId);

      const updatedRoom = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(roomId) as unknown as RoomRow;
      const activeMembers = this.db
        .prepare("SELECT identity_id FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
        .all(roomId) as Array<{ identity_id: string }>;
      return {
        room: this.buildRoomSummary(updatedRoom, caller.identityId),
        affectedIdentityIds: activeMembers.map((m) => m.identity_id),
      };
    });
  }

  leaveRoom(deviceId: string, roomId: string): { affectedIdentityIds: string[] } {
    const caller = this.requireBoundIdentity(deviceId);
    const now = Date.now();
    return this.runInTx(() => {
      const member = this.db
        .prepare("SELECT left_at FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
        .get(roomId, caller.identityId) as { left_at: number | null } | undefined;
      if (!member || member.left_at !== null) {
        throw new TeaHttpError(404, "not_room_member", "当前不在该伙伴房间中");
      }
      this.db
        .prepare("UPDATE tea_room_members SET left_at = ? WHERE room_id = ? AND identity_id = ?")
        .run(now, roomId, caller.identityId);
      this.db.prepare("UPDATE tea_rooms SET updated_at = ? WHERE id = ?").run(now, roomId);
      const remaining = this.db
        .prepare("SELECT identity_id FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
        .all(roomId) as Array<{ identity_id: string }>;
      return {
        affectedIdentityIds: [caller.identityId, ...remaining.map((r) => r.identity_id)],
      };
    });
  }

  postEncryptedMessage(
    deviceId: string,
    roomId: string,
    params: {
      msgId: string;
      kind: TeaMessageKind;
      keyEpoch?: number;
      nonce: string;
      ciphertext: string;
      signature: string;
      aad: string;
    },
    now = Date.now(),
  ): {
    message: TeaEncryptedMessageEnvelope;
    deduplicated: boolean;
    affectedIdentityIds: string[];
  } {
    const caller = this.requireBoundIdentity(deviceId);
    if (!isBase64UrlToken(params.msgId, 8, 96)) {
      throw new TeaHttpError(400, "invalid_msg_id", "msgId 格式无效");
    }
    if (params.kind !== "dm" && params.kind !== "group" && params.kind !== "sender_key_dist") {
      throw new TeaHttpError(400, "invalid_kind", "消息类型无效");
    }
    if (
      !isBase64UrlToken(params.nonce, 12, 32) ||
      !isBase64UrlToken(params.ciphertext, 16, TEA_MAX_CIPHERTEXT_BYTES) ||
      !isBase64UrlToken(params.signature, 80, 128) ||
      typeof params.aad !== "string" ||
      params.aad.length === 0 ||
      params.aad.length > 512
    ) {
      throw new TeaHttpError(400, "invalid_cipher_envelope", "端到端密文信封格式无效");
    }
    const keyEpoch = Number.isInteger(params.keyEpoch) && (params.keyEpoch as number) >= 0 ? (params.keyEpoch as number) : 0;

    return this.runInTx(() => {
      const room = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(roomId) as RoomRow | undefined;
      if (!room) {
        throw new TeaHttpError(404, "room_not_found", "伙伴房间不存在");
      }
      const member = this.db
        .prepare("SELECT left_at FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
        .get(roomId, caller.identityId) as { left_at: number | null } | undefined;
      if (!member || member.left_at !== null) {
        throw new TeaHttpError(403, "not_room_member", "非房间成员禁止发送消息");
      }

      const kindMatchesRoom =
        (room.kind === "dm" && params.kind === "dm") ||
        (room.kind === "group" && (params.kind === "group" || params.kind === "sender_key_dist"));
      if (!kindMatchesRoom) {
        throw new TeaHttpError(400, "kind_mismatch", "消息加密类型与房间类型不匹配");
      }

      // Deterministic idempotent msgId deduplication (strictly scoped to the original sender).
      const existing = this.db
        .prepare("SELECT * FROM tea_messages WHERE room_id = ? AND msg_id = ?")
        .get(roomId, params.msgId) as MessageRow | undefined;
      const activeMembers = this.db
        .prepare("SELECT identity_id FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
        .all(roomId) as Array<{ identity_id: string }>;
      const affectedIdentityIds = activeMembers.map((m) => m.identity_id);

      if (existing) {
        if (existing.sender_identity_id !== caller.identityId) {
          throw new TeaHttpError(409, "msg_id_conflict", "msgId 已被其他成员占用");
        }
        return {
          message: this.mapMessage(existing),
          deduplicated: true,
          affectedIdentityIds,
        };
      }

      // Prune messages past 7-day offline retention.
      this.db.prepare("DELETE FROM tea_messages WHERE expires_at <= ?").run(now);

      const nextSeq = room.last_seq + 1;
      const expiresAt = now + TEA_MESSAGE_RETENTION_MS;
      this.db.prepare("UPDATE tea_rooms SET last_seq = ?, updated_at = ? WHERE id = ?").run(nextSeq, now, roomId);
      this.db
        .prepare(
          `INSERT INTO tea_messages
           (room_id, room_seq, msg_id, sender_identity_id, sender_device_id, kind, key_epoch, nonce, ciphertext, signature, aad, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          roomId,
          nextSeq,
          params.msgId,
          caller.identityId,
          deviceId,
          params.kind,
          keyEpoch,
          params.nonce,
          params.ciphertext,
          params.signature,
          params.aad,
          now,
          expiresAt,
        );

      const inserted = this.db
        .prepare("SELECT * FROM tea_messages WHERE room_id = ? AND room_seq = ?")
        .get(roomId, nextSeq) as unknown as MessageRow;
      return {
        message: this.mapMessage(inserted),
        deduplicated: false,
        affectedIdentityIds,
      };
    });
  }

  listRoomMessages(
    deviceId: string,
    roomId: string,
    sinceSeqRaw: number,
    limitRaw: number,
    now = Date.now(),
  ): TeaCatchupResponse {
    const caller = this.requireBoundIdentity(deviceId);
    const room = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(roomId) as RoomRow | undefined;
    if (!room) {
      throw new TeaHttpError(404, "room_not_found", "伙伴房间不存在");
    }
    const member = this.db
      .prepare("SELECT left_at FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
      .get(roomId, caller.identityId) as { left_at: number | null } | undefined;
    if (!member || member.left_at !== null) {
      throw new TeaHttpError(403, "not_room_member", "非房间成员无权拉取密文记录");
    }

    this.db.prepare("DELETE FROM tea_messages WHERE expires_at <= ?").run(now);

    const sinceSeq = Number.isFinite(sinceSeqRaw) && sinceSeqRaw > 0 ? Math.floor(sinceSeqRaw) : 0;
    const limit = Math.min(
      Math.max(Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : TEA_DEFAULT_CATCHUP_LIMIT, 1),
      TEA_MAX_CATCHUP_LIMIT,
    );

    const rows = this.db
      .prepare(
        `SELECT * FROM tea_messages
         WHERE room_id = ? AND room_seq > ? AND expires_at > ?
         ORDER BY room_seq ASC
         LIMIT ?`,
      )
      .all(roomId, sinceSeq, now, limit + 1) as unknown as MessageRow[];

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return {
      roomId,
      messages: slice.map((r) => this.mapMessage(r)),
      lastSeq: room.last_seq,
      hasMore,
    };
  }

  // -------------------------------------------------------------------------
  // Assistant-to-Assistant Social Consultation Circle Queries & Persistence
  // -------------------------------------------------------------------------

  hasAnyPeers(): boolean {
    const row = this.db.prepare("SELECT 1 AS ok FROM tea_peers LIMIT 1").get() as { ok: number } | undefined;
    return Boolean(row?.ok);
  }

  getPrimaryIdentity(): TeaPublicIdentity | null {
    const row = this.db
      .prepare("SELECT * FROM tea_identities ORDER BY created_at ASC, rowid ASC LIMIT 1")
      .get() as IdentityRow | undefined;
    return row ? this.mapIdentity(row) : null;
  }

  listPeersForIdentity(
    ownerIdentityId: string,
    onlineDeviceIds?: ReadonlySet<string>,
  ): Array<{
    peerIdentityId: string;
    displayName: string;
    online: boolean;
    statusText?: string;
    specialties: string[];
    bio?: string;
    roomId: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT p.peer_identity_id, i.display_name, i.status_text, i.specialties_json, i.bio
         FROM tea_peers p
         JOIN tea_identities i ON i.identity_id = p.peer_identity_id
         WHERE p.owner_identity_id = ?
         ORDER BY p.pinned DESC, p.updated_at DESC`,
      )
      .all(ownerIdentityId) as Array<{
      peer_identity_id: string;
      display_name: string;
      status_text: string | null;
      specialties_json: string | null;
      bio: string | null;
    }>;

    return rows.map((r) => {
      const devices = this.devicesForIdentities([r.peer_identity_id]);
      const online = onlineDeviceIds
        ? devices.some((d) => onlineDeviceIds.has(d))
        : devices.length > 0;
      const specialties = this.parseSpecialtiesJson(r.specialties_json);
      const bio = r.bio ? normalizeTeaBio(r.bio) : "";
      return {
        peerIdentityId: r.peer_identity_id,
        displayName: r.display_name,
        online,
        ...(r.status_text ? { statusText: r.status_text } : {}),
        specialties,
        ...(bio ? { bio } : {}),
        roomId: deterministicTeaDmRoomId(ownerIdentityId, r.peer_identity_id),
      };
    });
  }

  private mapConsult(row: ConsultRow): TeaPeerConsultRecord {
    const reqId = this.getIdentityById(row.requester_identity_id);
    const tgtId = this.getIdentityById(row.target_identity_id);
    return {
      consultId: row.consult_id,
      roomId: row.room_id,
      requesterIdentityId: row.requester_identity_id,
      requesterDisplayName: reqId?.displayName ?? "好友",
      targetIdentityId: row.target_identity_id,
      targetDisplayName: tgtId?.displayName ?? "好友",
      question: openConsultText(this.sealer, row.question) ?? "",
      reply: openConsultText(this.sealer, row.reply),
      status: row.status === "answered" ? "answered" : "pending",
      createdAt: row.created_at,
      repliedAt: row.replied_at,
    };
  }

  createPeerConsult(params: {
    requesterIdentityId: string;
    targetIdentityId: string;
    question: string;
  }): { record: TeaPeerConsultRecord; targetDevices: string[]; requesterDevices: string[] } {
    const requester = this.getIdentityById(params.requesterIdentityId);
    const target = this.getIdentityById(params.targetIdentityId);
    if (!requester || !target) {
      throw new TeaHttpError(404, "peer_not_found", "未找到对应的好友");
    }
    const peerLink = this.db
      .prepare("SELECT 1 AS ok FROM tea_peers WHERE owner_identity_id = ? AND peer_identity_id = ?")
      .get(requester.identityId, target.identityId) as { ok: number } | undefined;
    if (!peerLink) {
      throw new TeaHttpError(403, "not_peer", "只能向已添加的好友发起请教");
    }
    const cleanQ = params.question.trim().slice(0, 2000);
    if (!cleanQ) {
      throw new TeaHttpError(400, "invalid_question", "请教问题不能为空");
    }
    const now = Date.now();
    const consultId = `tc_${bytesToBase64Url(randomBytes(12))}`;
    const roomId = deterministicTeaDmRoomId(requester.identityId, target.identityId);
    this.db
      .prepare(
        `INSERT INTO tea_consults
         (consult_id, room_id, requester_identity_id, target_identity_id, question, reply, status, created_at, replied_at)
         VALUES (?, ?, ?, ?, ?, NULL, 'pending', ?, NULL)`,
      )
      .run(consultId, roomId, requester.identityId, target.identityId, sealConsultText(this.sealer, cleanQ), now);
    const row = this.db
      .prepare("SELECT * FROM tea_consults WHERE consult_id = ?")
      .get(consultId) as unknown as ConsultRow;
    return {
      record: this.mapConsult(row),
      targetDevices: this.devicesForIdentities([target.identityId]),
      requesterDevices: this.devicesForIdentities([requester.identityId]),
    };
  }

  answerPeerConsult(
    consultId: string,
    responderIdentityId: string,
    reply: string,
  ): { record: TeaPeerConsultRecord; notifyDevices: string[] } {
    const existing = this.db
      .prepare("SELECT * FROM tea_consults WHERE consult_id = ?")
      .get(consultId) as ConsultRow | undefined;
    if (!existing) {
      throw new TeaHttpError(404, "consult_not_found", "未找到该请教记录");
    }
    if (existing.target_identity_id !== responderIdentityId) {
      throw new TeaHttpError(403, "forbidden", "仅受邀方可以回复该请教");
    }
    const cleanReply = reply.trim().slice(0, 2000);
    if (!cleanReply) {
      throw new TeaHttpError(400, "invalid_reply", "回复内容不能为空");
    }
    const now = Date.now();
    this.db
      .prepare("UPDATE tea_consults SET reply = ?, status = 'answered', replied_at = ? WHERE consult_id = ?")
      .run(sealConsultText(this.sealer, cleanReply), now, consultId);
    const updated = this.db
      .prepare("SELECT * FROM tea_consults WHERE consult_id = ?")
      .get(consultId) as unknown as ConsultRow;
    return {
      record: this.mapConsult(updated),
      notifyDevices: this.devicesForIdentities([existing.requester_identity_id, existing.target_identity_id]),
    };
  }

  getPeerConsult(consultId: string): TeaPeerConsultRecord | null {
    const row = this.db
      .prepare("SELECT * FROM tea_consults WHERE consult_id = ?")
      .get(consultId) as ConsultRow | undefined;
    return row ? this.mapConsult(row) : null;
  }

  listPeerConsultsForIdentity(identityId: string, limit = 50): TeaPeerConsultRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const rows = this.db
      .prepare(
        `SELECT * FROM tea_consults
         WHERE requester_identity_id = ? OR target_identity_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(identityId, identityId, safeLimit) as unknown as ConsultRow[];
    return rows.map((r) => this.mapConsult(r));
  }

  // -------------------------------------------------------------------------
  // Cross-Relay Zero-Knowledge Federation Storage & Strict S2S Authorization
  // -------------------------------------------------------------------------

  /** Returns this Relay's persistent Ed25519 federation keypair (private key sealed via Sealer). */
  getOrCreateFederationKeyPair(): TeaFederationKeyPair {
    if (this.cachedFederationKeys) return this.cachedFederationKeys;
    const row = this.db
      .prepare("SELECT sign_public_key, sign_private_key_enc FROM tea_federation_keys WHERE key_id = 'default'")
      .get() as { sign_public_key: string; sign_private_key_enc: string } | undefined;
    if (row) {
      try {
        const sealed = JSON.parse(row.sign_private_key_enc) as { iv: string; tag: string; data: string };
        const opened = this.sealer.open(sealed);
        if (opened && isBase64UrlToken(opened, 40, 64)) {
          this.cachedFederationKeys = {
            signPublicKey: row.sign_public_key,
            signPrivateKey: opened,
          };
          return this.cachedFederationKeys;
        }
      } catch {
        // Fall through to regenerate if sealing key rotated or record damaged.
      }
    }
    const fresh = generateTeaFederationKeyPair();
    const sealedStr = JSON.stringify(this.sealer.seal(fresh.signPrivateKey));
    const now = Date.now();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO tea_federation_keys (key_id, sign_public_key, sign_private_key_enc, created_at)
         VALUES ('default', ?, ?, ?)`,
      )
      .run(fresh.signPublicKey, sealedStr, now);
    this.cachedFederationKeys = fresh;
    return fresh;
  }

  /** Atomically consumes a federation anti-replay nonce; returns false on replay. */
  consumeFederationNonce(pubKey: string, nonce: string, now = Date.now()): boolean {
    this.db.prepare("DELETE FROM tea_federation_nonces WHERE expires_at <= ?").run(now);
    const nonceKey = sha256Hex(`${pubKey}:${nonce}`);
    const res = this.db
      .prepare("INSERT OR IGNORE INTO tea_federation_nonces (nonce_key, expires_at) VALUES (?, ?)")
      .run(nonceKey, now + TEA_FEDERATION_NONCE_TTL_MS);
    return Number(res.changes) === 1;
  }

  private upsertRemoteIdentityRaw(params: {
    identity: {
      identityId: string;
      displayName: string;
      avatarId?: string;
      statusText?: string;
      specialties?: string[];
      bio?: string;
      signPublicKey: string;
      dhPublicKey: string;
    };
    homeRelayUrl: string;
    federationPubKey: string;
    delegationCert?: TeaFederationDelegationCert;
    now: number;
  }): TeaPublicIdentity {
    const id = params.identity;
    if (!isBase64UrlToken(id.signPublicKey, 40, 64) || !isBase64UrlToken(id.dhPublicKey, 40, 64)) {
      throw new TeaHttpError(400, "invalid_key_material", "远程身份公钥格式无效");
    }
    const derived = deriveTeaIdentityId(id.signPublicKey, id.dhPublicKey);
    if (derived !== id.identityId) {
      throw new TeaHttpError(400, "identity_key_mismatch", "远程身份标识与公钥不匹配");
    }
    let delegationCertJson = "";
    if (params.delegationCert) {
      const ok = verifyTeaFederationDelegation(params.delegationCert, {
        identityId: derived,
        signPublicKey: id.signPublicKey,
        relayFedSignPublicKey: params.federationPubKey,
      });
      if (!ok) {
        throw new TeaHttpError(403, "invalid_delegation_cert", "远程中继委托证明校验失败");
      }
      delegationCertJson = JSON.stringify(params.delegationCert);
    }

    const cleanHome = params.homeRelayUrl ? (normalizeTeaRelayBaseUrl(params.homeRelayUrl) ?? "") : "";
    const cleanFedPub = isBase64UrlToken(params.federationPubKey, 40, 64) ? params.federationPubKey : "";
    const displayName = normalizeTeaTitle(id.displayName, TEA_FALLBACK_DISPLAY_NAME) || TEA_FALLBACK_DISPLAY_NAME;
    const avatarId = typeof id.avatarId === "string" && id.avatarId.trim() ? id.avatarId.trim().slice(0, 64) : null;
    const statusText = normalizeTeaStatusText(id.statusText ?? "");
    const specialtiesJson = JSON.stringify(normalizeTeaSpecialties(id.specialties) ?? []);
    const bio = normalizeTeaBio(id.bio ?? "");
    const fingerprint = computeTeaFingerprint(id.signPublicKey, id.dhPublicKey);

    const existing = this.db
      .prepare("SELECT * FROM tea_identities WHERE identity_id = ?")
      .get(derived) as IdentityRow | undefined;
    if (existing) {
      // Never overwrite a locally-bound account's identity keys or local account_id.
      if (existing.sign_public_key !== id.signPublicKey || existing.dh_public_key !== id.dhPublicKey) {
        throw new TeaHttpError(409, "identity_key_conflict", "身份公钥与已存储记录不一致");
      }
      const isLocal = existing.account_id !== "remote";
      if (!isLocal) {
        this.db
          .prepare(
            `UPDATE tea_identities
             SET display_name = ?, avatar_id = COALESCE(?, avatar_id), status_text = ?,
                 specialties_json = ?, bio = ?,
                 home_relay_url = CASE WHEN ? != '' THEN ? ELSE home_relay_url END,
                 federation_pubkey = CASE WHEN ? != '' THEN ? ELSE federation_pubkey END,
                 delegation_cert_json = CASE WHEN ? != '' THEN ? ELSE delegation_cert_json END,
                 updated_at = ?
             WHERE identity_id = ?`,
          )
          .run(
            displayName,
            avatarId,
            statusText,
            specialtiesJson,
            bio,
            cleanHome,
            cleanHome,
            cleanFedPub,
            cleanFedPub,
            delegationCertJson,
            delegationCertJson,
            params.now,
            derived,
          );
      }
    } else {
      this.db
        .prepare(
          `INSERT INTO tea_identities
           (identity_id, account_id, display_name, avatar_id, status_text, specialties_json, bio,
            home_relay_url, federation_pubkey, delegation_cert_json,
            sign_public_key, dh_public_key, fingerprint, created_at, updated_at)
           VALUES (?, 'remote', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          derived,
          displayName,
          avatarId,
          statusText,
          specialtiesJson,
          bio,
          cleanHome,
          cleanFedPub,
          delegationCertJson,
          id.signPublicKey,
          id.dhPublicKey,
          fingerprint,
          params.now,
          params.now,
        );
    }

    const saved = this.db
      .prepare("SELECT * FROM tea_identities WHERE identity_id = ?")
      .get(derived) as unknown as IdentityRow;
    return this.mapIdentity(saved);
  }

  upsertRemoteIdentity(params: {
    identity: {
      identityId: string;
      displayName: string;
      avatarId?: string;
      statusText?: string;
      specialties?: string[];
      bio?: string;
      signPublicKey: string;
      dhPublicKey: string;
    };
    homeRelayUrl: string;
    federationPubKey: string;
    delegationCert?: TeaFederationDelegationCert;
    now?: number;
  }): TeaPublicIdentity {
    return this.runInTx(() => this.upsertRemoteIdentityRaw({ ...params, now: params.now ?? Date.now() }));
  }

  saveLocalIdentityDelegation(
    identityId: string,
    federationPubKey: string,
    delegationCert: TeaFederationDelegationCert,
  ): void {
    const idRow = this.db
      .prepare("SELECT * FROM tea_identities WHERE identity_id = ?")
      .get(identityId) as IdentityRow | undefined;
    if (!idRow) return;
    if (
      !verifyTeaFederationDelegation(delegationCert, {
        identityId,
        signPublicKey: idRow.sign_public_key,
        relayFedSignPublicKey: federationPubKey,
      })
    ) {
      throw new TeaHttpError(403, "invalid_delegation_cert", "本地中继委托证明校验失败");
    }
    this.db
      .prepare("UPDATE tea_identities SET federation_pubkey = ?, delegation_cert_json = ? WHERE identity_id = ?")
      .run(federationPubKey, JSON.stringify(delegationCert), identityId);
  }

  /**
   * Strictly verifies that `remoteFedPubKey` holds a stored, client-signed `delegationCert`
   * for `memberIdentityId`. Never accepts unverified or self-signed keys.
   */
  verifyAuthorizedMemberFederationKey(memberIdentityId: string, remoteFedPubKey: string): boolean {
    if (!isBase64UrlToken(remoteFedPubKey, 40, 64)) return false;
    const row = this.db
      .prepare("SELECT identity_id, sign_public_key, delegation_cert_json FROM tea_identities WHERE identity_id = ?")
      .get(memberIdentityId) as
      | { identity_id: string; sign_public_key: string; delegation_cert_json: string | null }
      | undefined;
    if (!row || !row.delegation_cert_json) return false;
    try {
      const cert = JSON.parse(row.delegation_cert_json) as TeaFederationDelegationCert;
      return verifyTeaFederationDelegation(cert, {
        identityId: row.identity_id,
        signPublicKey: row.sign_public_key,
        relayFedSignPublicKey: remoteFedPubKey,
      });
    } catch {
      return false;
    }
  }

  private isAuthorizedFederationRoomCaller(
    room: RoomRow,
    actorIdentityId: string,
    remoteFedPubKey: string,
  ): boolean {
    if (this.verifyAuthorizedMemberFederationKey(actorIdentityId, remoteFedPubKey)) {
      return true;
    }
    if (room.origin_federation_pubkey && room.origin_federation_pubkey === remoteFedPubKey) {
      return true;
    }
    return false;
  }

  /** True when this Relay itself issued `token` (used to short-circuit self-federation aliases). */
  hasLocalInviteToken(token: string): boolean {
    if (!isBase64UrlToken(token, 12, 96)) return false;
    const row = this.db
      .prepare("SELECT 1 AS ok FROM tea_invites WHERE token_hash = ?")
      .get(sha256Hex(token)) as { ok: number } | undefined;
    return Boolean(row);
  }

  /** True when a local account identity has persisted a client-signed federation delegation cert. */
  hasLocalDelegationCert(identityId: string): boolean {
    const row = this.db
      .prepare("SELECT delegation_cert_json FROM tea_identities WHERE identity_id = ? AND account_id != 'remote'")
      .get(identityId) as { delegation_cert_json: string | null } | undefined;
    return Boolean(row?.delegation_cert_json);
  }

  recordHubInviteWatch(params: {
    hubRelayUrl: string;
    memberIdentityId: string;
    hubFederationPubKey: string;
    delegationCert: TeaFederationDelegationCert;
    expiresAt: number;
    now?: number;
  }): void {
    const cleanHub = normalizeTeaRelayBaseUrl(params.hubRelayUrl);
    if (!cleanHub) return;
    const now = params.now ?? Date.now();
    // Decouple discovery retention (7 days, matching offline ciphertext retention) from the
    // short 15-minute invite TTL (`poll_until`) so a sleeping local Relay never loses an accepted
    // friend after waking up >15 minutes later while high-frequency active polling stays bounded.
    const pollUntil = Math.max(now, params.expiresAt);
    const retainUntil = Math.max(pollUntil, now + TEA_FEDERATION_HUB_WATCH_RETENTION_MS);
    this.db.prepare("DELETE FROM tea_federation_hub_watches WHERE expires_at <= ?").run(now);
    this.db
      .prepare(
        `INSERT INTO tea_federation_hub_watches
         (hub_relay_url, member_identity_id, hub_federation_pubkey, delegation_cert_json, expires_at, poll_until, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(hub_relay_url, member_identity_id) DO UPDATE SET
           hub_federation_pubkey = excluded.hub_federation_pubkey,
           delegation_cert_json = excluded.delegation_cert_json,
           expires_at = MAX(expires_at, excluded.expires_at),
           poll_until = MAX(poll_until, excluded.poll_until)`,
      )
      .run(
        cleanHub,
        params.memberIdentityId,
        params.hubFederationPubKey,
        JSON.stringify(params.delegationCert),
        retainUntil,
        pollUntil,
        now,
      );
  }

  listActiveHubWatches(
    identityId?: string,
    now = Date.now(),
    opts?: { pollingOnly?: boolean },
  ): Array<{
    hubRelayUrl: string;
    memberIdentityId: string;
    hubFederationPubKey: string;
  }> {
    this.db.prepare("DELETE FROM tea_federation_hub_watches WHERE expires_at <= ?").run(now);
    const pollingOnly = opts?.pollingOnly === true;
    const rows = identityId
      ? pollingOnly
        ? (this.db
            .prepare(
              `SELECT hub_relay_url, member_identity_id, hub_federation_pubkey
               FROM tea_federation_hub_watches
               WHERE member_identity_id = ? AND expires_at > ? AND poll_until > ?`,
            )
            .all(identityId, now, now) as Array<{
            hub_relay_url: string;
            member_identity_id: string;
            hub_federation_pubkey: string;
          }>)
        : (this.db
            .prepare(
              `SELECT hub_relay_url, member_identity_id, hub_federation_pubkey
               FROM tea_federation_hub_watches
               WHERE member_identity_id = ? AND expires_at > ?`,
            )
            .all(identityId, now) as Array<{
            hub_relay_url: string;
            member_identity_id: string;
            hub_federation_pubkey: string;
          }>)
      : pollingOnly
        ? (this.db
            .prepare(
              `SELECT hub_relay_url, member_identity_id, hub_federation_pubkey
               FROM tea_federation_hub_watches
               WHERE expires_at > ? AND poll_until > ?`,
            )
            .all(now, now) as Array<{
            hub_relay_url: string;
            member_identity_id: string;
            hub_federation_pubkey: string;
          }>)
        : (this.db
            .prepare(
              `SELECT hub_relay_url, member_identity_id, hub_federation_pubkey
               FROM tea_federation_hub_watches
               WHERE expires_at > ?`,
            )
            .all(now) as Array<{
            hub_relay_url: string;
            member_identity_id: string;
            hub_federation_pubkey: string;
          }>);
    return rows.map((r) => ({
      hubRelayUrl: r.hub_relay_url,
      memberIdentityId: r.member_identity_id,
      hubFederationPubKey: r.hub_federation_pubkey,
    }));
  }

  markRoomOriginRelay(roomId: string, originRelayUrl: string, originFederationPubKey: string): void {
    const cleanOrigin = normalizeTeaRelayBaseUrl(originRelayUrl) ?? "";
    if (!cleanOrigin) return;
    this.db
      .prepare("UPDATE tea_rooms SET origin_relay_url = ?, origin_federation_pubkey = ? WHERE id = ?")
      .run(cleanOrigin, originFederationPubKey, roomId);
  }

  getLocalGroupRoomForHubPublish(
    deviceId: string,
    roomId: string,
  ): {
    room: RoomRow;
    creatorWrapsByEpoch: Array<{ keyEpoch: number; wraps: TeaSenderKeyWrapEnvelope[] }>;
  } {
    const caller = this.requireBoundIdentity(deviceId);
    const room = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(roomId) as RoomRow | undefined;
    if (!room || room.kind !== "group") {
      throw new TeaHttpError(404, "room_not_found", "群聊房间不存在");
    }
    const member = this.db
      .prepare("SELECT left_at, sender_key_wraps_json FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
      .get(roomId, caller.identityId) as { left_at: number | null; sender_key_wraps_json: string } | undefined;
    if (!member || member.left_at !== null) {
      throw new TeaHttpError(403, "not_group_member", "仅群成员可创建该群聊的临时邀请链接");
    }
    const creatorWrapsByEpoch: Array<{ keyEpoch: number; wraps: TeaSenderKeyWrapEnvelope[] }> = [];
    try {
      const parsed = JSON.parse(member.sender_key_wraps_json || "{}") as StoredSenderKeyWrapsByEpoch;
      for (const [epochStr, byRecipient] of Object.entries(parsed)) {
        const keyEpoch = Number(epochStr);
        const wraps = Object.values(byRecipient ?? {});
        if (Number.isInteger(keyEpoch) && keyEpoch > 0 && wraps.length > 0) {
          creatorWrapsByEpoch.push({ keyEpoch, wraps });
        }
      }
      creatorWrapsByEpoch.sort((a, b) => a.keyEpoch - b.keyEpoch);
    } catch {
      // ignore invalid json
    }
    return { room, creatorWrapsByEpoch };
  }

  /**
   * Publishes a zero-knowledge ephemeral invite on a public rendezvous Hub Relay on behalf
   * of a remote/local Relay whose client signed `hubInviteProof` + `delegationCert`.
   */
  createHubFederatedInvite(params: {
    creator: {
      identityId: string;
      displayName: string;
      avatarId?: string;
      statusText?: string;
      specialties?: string[];
      bio?: string;
      signPublicKey: string;
      dhPublicKey: string;
    };
    kind: TeaInviteKind;
    roomId?: string;
    roomTitle?: string;
    ttlMs?: number;
    handshakeMac: string;
    hubInviteProof: string;
    delegationCert: TeaFederationDelegationCert;
    creatorRelayFedPubKey: string;
    creatorHomeRelayUrl: string;
    timestampMs: number;
    nonce: string;
    initialSenderKeys?: Array<{ keyEpoch: number; wraps: TeaSenderKeyWrapEnvelope[] }>;
    now?: number;
  }): TeaInviteCreated {
    if (!isBase64UrlToken(params.handshakeMac, 40, 64)) {
      throw new TeaHttpError(400, "invalid_handshake_mac", "缺少有效的邀请握手校验码");
    }
    const kind: TeaInviteKind = params.kind === "group" ? "group" : "dm";
    const rawTtl =
      typeof params.ttlMs === "number" && Number.isFinite(params.ttlMs) ? params.ttlMs : TEA_INVITE_TTL_MS;
    const ttlMs = Math.min(Math.max(Math.round(rawTtl), TEA_INVITE_MIN_TTL_MS), TEA_INVITE_TTL_MS);
    const now = params.now ?? Date.now();

    if (
      !Number.isSafeInteger(params.timestampMs) ||
      Math.abs(now - params.timestampMs) > TEA_FEDERATION_MAX_CLOCK_SKEW_MS
    ) {
      throw new TeaHttpError(401, "fed_clock_skew", "客户端邀请签发证明时间戳超出允许误差");
    }
    if (!isBase64UrlToken(params.nonce, 12, 96)) {
      throw new TeaHttpError(400, "invalid_nonce", "客户端邀请签发证明随机数格式无效");
    }

    if (
      !verifyTeaFederationDelegation(params.delegationCert, {
        identityId: params.creator.identityId,
        signPublicKey: params.creator.signPublicKey,
        relayFedSignPublicKey: params.creatorRelayFedPubKey,
      })
    ) {
      throw new TeaHttpError(403, "invalid_delegation_cert", "远程中继委托证明校验失败");
    }

    if (
      !verifyTeaFederationHubInviteProof({
        signature: params.hubInviteProof,
        creatorIdentityId: params.creator.identityId,
        creatorSignPublicKey: params.creator.signPublicKey,
        creatorDhPublicKey: params.creator.dhPublicKey,
        kind,
        roomId: params.roomId,
        handshakeMac: params.handshakeMac,
        ttlMs: params.ttlMs ?? TEA_INVITE_TTL_MS,
        timestampMs: params.timestampMs,
        nonce: params.nonce,
      })
    ) {
      throw new TeaHttpError(403, "invalid_hub_invite_proof", "客户端邀请签发证明校验失败");
    }

    return this.runInTx(() => {
      if (!this.consumeFederationNonce(`hub-invite:${params.creator.identityId}`, params.nonce, now)) {
        throw new TeaHttpError(409, "fed_nonce_replay", "检测到重复提交的客户端邀请签发证明");
      }
      const creatorPub = this.upsertRemoteIdentityRaw({
        identity: params.creator,
        homeRelayUrl: params.creatorHomeRelayUrl,
        federationPubKey: params.creatorRelayFedPubKey,
        delegationCert: params.delegationCert,
        now,
      });

      let roomId: string | null = null;
      let roomTitle: string | null = null;
      if (kind === "group") {
        if (!params.roomId || !/^grp_[A-Za-z0-9_-]{6,92}$/.test(params.roomId)) {
          throw new TeaHttpError(400, "invalid_room_id", "群聊房间标识无效");
        }
        roomId = params.roomId;
        roomTitle = normalizeTeaTitle(params.roomTitle, "伙伴群聊") || "伙伴群聊";
        const existingRoom = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(roomId) as RoomRow | undefined;
        if (existingRoom) {
          if (existingRoom.kind !== "group") {
            throw new TeaHttpError(400, "room_kind_mismatch", "房间类型不匹配");
          }
          const existingMember = this.db
            .prepare("SELECT left_at FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
            .get(roomId, creatorPub.identityId) as { left_at: number | null } | undefined;
          if (!existingMember || existingMember.left_at !== null) {
            throw new TeaHttpError(403, "not_group_member", "仅群成员可发布该群聊邀请");
          }
          roomTitle = existingRoom.title;
        } else {
          this.db
            .prepare(
              `INSERT INTO tea_rooms (id, kind, title, created_by, last_seq, created_at, updated_at, origin_relay_url, origin_federation_pubkey, remote_pull_seq)
               VALUES (?, 'group', ?, ?, 0, ?, ?, '', '', 0)`,
            )
            .run(roomId, roomTitle, creatorPub.identityId, now, now);
          this.db
            .prepare(
              `INSERT INTO tea_room_members (room_id, identity_id, role, joined_at, left_at, key_epoch, sender_key_wraps_json)
               VALUES (?, ?, 'owner', ?, NULL, 0, '{}')`,
            )
            .run(roomId, creatorPub.identityId, now);
        }

        if (Array.isArray(params.initialSenderKeys)) {
          for (const sk of params.initialSenderKeys) {
            if (!Number.isInteger(sk.keyEpoch) || sk.keyEpoch < 1 || !Array.isArray(sk.wraps)) continue;
            this.mergeVerifiedSenderKeyWrapsInTx(roomId, creatorPub.identityId, creatorPub.signPublicKey, sk.keyEpoch, sk.wraps, now);
          }
        }
      }

      const expiresAt = now + ttlMs;
      const token = `t_${bytesToBase64Url(randomBytes(18))}`;
      const tokenHash = sha256Hex(token);
      this.db
        .prepare(
          `INSERT INTO tea_invites
           (token_hash, kind, room_id, room_title, handshake_mac, creator_identity_id, created_at, expires_at, consumed_at, consumed_by_identity_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(tokenHash, kind, roomId, roomTitle, params.handshakeMac, creatorPub.identityId, now, expiresAt);

      return {
        token,
        kind,
        ...(roomId ? { roomId } : {}),
        ...(roomTitle ? { roomTitle } : {}),
        handshakeMac: params.handshakeMac,
        createdAt: now,
        expiresAt,
        ttlMs,
        creator: creatorPub,
      };
    });
  }

  /**
   * Atomically accepts a cross-Relay invite on the origin/hub Relay after verifying the
   * acceptor's Ed25519 `acceptProof` and Relay `delegationCert`.
   */
  acceptFederatedInvite(params: {
    token: string;
    originRelayUrl: string;
    acceptor: {
      identityId: string;
      displayName: string;
      avatarId?: string;
      statusText?: string;
      specialties?: string[];
      bio?: string;
      signPublicKey: string;
      dhPublicKey: string;
    };
    acceptProof: string;
    delegationCert: TeaFederationDelegationCert;
    acceptorRelayUrl: string;
    acceptorRelayFedPubKey: string;
    timestampMs: number;
    nonce: string;
    now?: number;
  }): {
    room: TeaRoomSummary;
    peer: TeaPublicIdentity;
    inviteKind: TeaInviteKind;
    affectedLocalIdentityIds: string[];
    remoteNotifyTargets: Array<{ relayUrl: string; federationPubKey: string }>;
  } {
    if (!isBase64UrlToken(params.token, 12, 96)) {
      throw new TeaHttpError(400, "invalid_token", "邀请链接口令格式无效");
    }
    const cleanOrigin = normalizeTeaRelayBaseUrl(params.originRelayUrl);
    if (!cleanOrigin) {
      throw new TeaHttpError(400, "invalid_origin_url", "邀请来源中继地址无效");
    }
    const cleanAcceptorRelay = params.acceptorRelayUrl
      ? (normalizeTeaRelayBaseUrl(params.acceptorRelayUrl) ?? "")
      : "";
    const now = params.now ?? Date.now();

    if (
      !Number.isSafeInteger(params.timestampMs) ||
      Math.abs(now - params.timestampMs) > TEA_FEDERATION_MAX_CLOCK_SKEW_MS
    ) {
      throw new TeaHttpError(401, "fed_clock_skew", "好友邀请接受证明时间戳超出允许误差");
    }
    if (!isBase64UrlToken(params.nonce, 12, 96)) {
      throw new TeaHttpError(400, "invalid_nonce", "好友邀请接受证明随机数格式无效");
    }

    if (
      !verifyTeaFederationDelegation(params.delegationCert, {
        identityId: params.acceptor.identityId,
        signPublicKey: params.acceptor.signPublicKey,
        relayFedSignPublicKey: params.acceptorRelayFedPubKey,
      })
    ) {
      throw new TeaHttpError(403, "invalid_delegation_cert", "远程中继委托证明校验失败");
    }

    if (
      !verifyTeaFederationAcceptProof({
        signature: params.acceptProof,
        token: params.token,
        originRelayUrl: cleanOrigin,
        acceptor: {
          identityId: params.acceptor.identityId,
          signPublicKey: params.acceptor.signPublicKey,
          dhPublicKey: params.acceptor.dhPublicKey,
        },
        acceptorRelayUrl: cleanAcceptorRelay,
        timestampMs: params.timestampMs,
        nonce: params.nonce,
      })
    ) {
      throw new TeaHttpError(403, "invalid_accept_proof", "好友邀请接受签名校验失败");
    }

    const tokenHash = sha256Hex(params.token);

    return this.runInTx(() => {
      if (!this.consumeFederationNonce(`accept:${params.acceptor.identityId}`, params.nonce, now)) {
        throw new TeaHttpError(409, "fed_nonce_replay", "检测到重复提交的好友邀请接受证明");
      }
      const existing = this.db
        .prepare("SELECT * FROM tea_invites WHERE token_hash = ?")
        .get(tokenHash) as InviteRow | undefined;
      if (!existing) {
        throw new TeaHttpError(404, "invite_not_found", "未找到该临时邀请链接");
      }
      if (existing.creator_identity_id === params.acceptor.identityId) {
        throw new TeaHttpError(400, "cannot_accept_own_invite", "不能接受自己发起的临时邀请链接");
      }

      // Atomic CAS: strictly ONE concurrent caller wins; all others get 410.
      const cas = this.db
        .prepare(
          `UPDATE tea_invites
           SET consumed_at = ?, consumed_by_identity_id = ?
           WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ?`,
        )
        .run(now, params.acceptor.identityId, tokenHash, now);
      if (Number(cas.changes) !== 1) {
        const latest = this.db
          .prepare("SELECT consumed_at, expires_at FROM tea_invites WHERE token_hash = ?")
          .get(tokenHash) as { consumed_at: number | null; expires_at: number } | undefined;
        if (latest && latest.consumed_at !== null) {
          throw new TeaHttpError(410, "invite_consumed", "该临时邀请链接已被使用并自动失效");
        }
        throw new TeaHttpError(410, "invite_expired", "该临时邀请链接已过期");
      }

      const creator = this.getIdentityById(existing.creator_identity_id);
      if (!creator) {
        throw new TeaHttpError(404, "creator_not_found", "邀请发起方身份不存在");
      }

      const acceptorPub = this.upsertRemoteIdentityRaw({
        identity: params.acceptor,
        homeRelayUrl: cleanAcceptorRelay,
        federationPubKey: params.acceptorRelayFedPubKey,
        delegationCert: params.delegationCert,
        now,
      });

      const upsertPeer = this.db.prepare(
        `INSERT INTO tea_peers (owner_identity_id, peer_identity_id, pinned, status, created_at, updated_at)
         VALUES (?, ?, 0, '在线', ?, ?)
         ON CONFLICT(owner_identity_id, peer_identity_id) DO UPDATE SET updated_at = excluded.updated_at`,
      );
      upsertPeer.run(creator.identityId, acceptorPub.identityId, now, now);
      upsertPeer.run(acceptorPub.identityId, creator.identityId, now, now);

      let roomRow: RoomRow;
      let affectedIdentityIds: string[];

      if (existing.kind === "dm") {
        const dmRoomId = deterministicTeaDmRoomId(creator.identityId, acceptorPub.identityId);
        const curRoom = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(dmRoomId) as RoomRow | undefined;
        if (!curRoom) {
          this.db
            .prepare(
              `INSERT INTO tea_rooms (id, kind, title, created_by, last_seq, created_at, updated_at, origin_relay_url, origin_federation_pubkey, remote_pull_seq)
               VALUES (?, 'dm', ?, ?, 0, ?, ?, '', '', 0)`,
            )
            .run(dmRoomId, creator.displayName, creator.identityId, now, now);
        } else {
          this.db.prepare("UPDATE tea_rooms SET updated_at = ? WHERE id = ?").run(now, dmRoomId);
        }
        const addMember = this.db.prepare(
          `INSERT INTO tea_room_members (room_id, identity_id, role, joined_at, left_at, key_epoch, sender_key_wraps_json)
           VALUES (?, ?, ?, ?, NULL, 0, '{}')
           ON CONFLICT(room_id, identity_id) DO UPDATE SET left_at = NULL`,
        );
        addMember.run(dmRoomId, creator.identityId, "owner", now);
        addMember.run(dmRoomId, acceptorPub.identityId, "member", now);
        roomRow = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(dmRoomId) as unknown as RoomRow;
        affectedIdentityIds = [creator.identityId, acceptorPub.identityId];
      } else {
        const groupId = existing.room_id;
        if (!groupId) {
          throw new TeaHttpError(404, "room_not_found", "群聊房间不存在");
        }
        const curRoom = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(groupId) as RoomRow | undefined;
        if (!curRoom || curRoom.kind !== "group") {
          throw new TeaHttpError(404, "room_not_found", "群聊房间不存在");
        }
        const activeCountRow = this.db
          .prepare("SELECT COUNT(*) AS cnt FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
          .get(groupId) as { cnt: number };
        if (activeCountRow.cnt >= TEA_MAX_GROUP_MEMBERS) {
          throw new TeaHttpError(400, "group_full", `群成员已达上限（${TEA_MAX_GROUP_MEMBERS} 人）`);
        }
        this.db
          .prepare(
            `INSERT INTO tea_room_members (room_id, identity_id, role, joined_at, left_at, key_epoch, sender_key_wraps_json)
             VALUES (?, ?, 'member', ?, NULL, 0, '{}')
             ON CONFLICT(room_id, identity_id) DO UPDATE SET left_at = NULL, joined_at = excluded.joined_at`,
          )
          .run(groupId, acceptorPub.identityId, now);
        this.db.prepare("UPDATE tea_rooms SET updated_at = ? WHERE id = ?").run(now, groupId);
        roomRow = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(groupId) as unknown as RoomRow;
        const memberRows = this.db
          .prepare("SELECT identity_id FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
          .all(groupId) as Array<{ identity_id: string }>;
        affectedIdentityIds = memberRows.map((r) => r.identity_id);
      }

      const remoteNotifyTargets = this.getRoomFederationPushTargetsInTx(
        roomRow.id,
        cleanAcceptorRelay || undefined,
        params.acceptorRelayFedPubKey,
      );

      return {
        room: this.buildRoomSummary(roomRow, acceptorPub.identityId),
        peer: creator,
        inviteKind: existing.kind as TeaInviteKind,
        affectedLocalIdentityIds: affectedIdentityIds,
        remoteNotifyTargets,
      };
    });
  }

  private mirrorRemoteRoomMembersAndWrapsInTx(
    room: TeaRoomSummary,
    localIdentityId: string,
    remoteRelayUrl: string,
    remoteFederationPubKey: string,
    now: number,
  ): boolean {
    let changed = false;
    const existingRoom = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(room.id) as RoomRow | undefined;
    if (!existingRoom) {
      this.db
        .prepare(
          `INSERT INTO tea_rooms
           (id, kind, title, created_by, last_seq, created_at, updated_at, origin_relay_url, origin_federation_pubkey, remote_pull_seq)
           VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 0)`,
        )
        .run(
          room.id,
          room.kind,
          normalizeTeaTitle(room.title, room.kind === "group" ? "伙伴群聊" : "好友") || "伙伴",
          room.createdBy,
          room.createdAt || now,
          now,
          remoteRelayUrl,
          remoteFederationPubKey,
        );
      changed = true;
    } else {
      const existingOrigin = normalizeTeaRelayBaseUrl(existingRoom.origin_relay_url);
      if (!existingOrigin || !isSameTeaRelayBaseUrl(existingOrigin, remoteRelayUrl)) {
        // Defense-in-depth: never let an external Hub or third-party Relay hijack a room
        // that is already locally owned (`origin_relay_url === ""`) or already pinned to a
        // different canonical origin Relay.
        return false;
      }
      if (
        existingRoom.origin_relay_url !== remoteRelayUrl ||
        (remoteFederationPubKey && existingRoom.origin_federation_pubkey !== remoteFederationPubKey)
      ) {
        this.db
          .prepare("UPDATE tea_rooms SET origin_relay_url = ?, origin_federation_pubkey = ?, updated_at = ? WHERE id = ?")
          .run(remoteRelayUrl, remoteFederationPubKey || existingRoom.origin_federation_pubkey, now, room.id);
        changed = true;
      }
    }

    for (const member of room.members) {
      if (member.identityId !== localIdentityId) {
        const memberHome = member.homeRelayUrl
          ? (normalizeTeaRelayBaseUrl(member.homeRelayUrl) ?? "")
          : "";
        this.upsertRemoteIdentityRaw({
          identity: {
            identityId: member.identityId,
            displayName: member.displayName,
            avatarId: member.avatarId,
            specialties: member.specialties,
            bio: member.bio,
            signPublicKey: member.signPublicKey,
            dhPublicKey: member.dhPublicKey,
          },
          homeRelayUrl: memberHome,
          federationPubKey: "",
          now,
        });
      }

      const curMem = this.db
        .prepare("SELECT left_at, key_epoch, sender_key_wraps_json FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
        .get(room.id, member.identityId) as
        | { left_at: number | null; key_epoch: number; sender_key_wraps_json: string }
        | undefined;
      if (!curMem) {
        this.db
          .prepare(
            `INSERT INTO tea_room_members (room_id, identity_id, role, joined_at, left_at, key_epoch, sender_key_wraps_json)
             VALUES (?, ?, ?, ?, ?, ?, '{}')`,
          )
          .run(
            room.id,
            member.identityId,
            member.role === "owner" ? "owner" : "member",
            member.joinedAt || now,
            member.leftAt ?? null,
            member.keyEpoch ?? 0,
          );
        changed = true;
      } else if (curMem.left_at !== (member.leftAt ?? null)) {
        this.db
          .prepare("UPDATE tea_room_members SET left_at = ? WHERE room_id = ? AND identity_id = ?")
          .run(member.leftAt ?? null, room.id, member.identityId);
        changed = true;
      }

      if (room.kind === "group" && member.senderKeyWraps?.length) {
        for (const entry of member.senderKeyWraps) {
          if (entry.wrap && Number.isInteger(entry.keyEpoch) && entry.keyEpoch > 0) {
            const merged = this.mergeVerifiedSenderKeyWrapsInTx(
              room.id,
              member.identityId,
              member.signPublicKey,
              entry.keyEpoch,
              [entry.wrap],
              now,
            );
            if (merged) changed = true;
          }
        }
      }
    }

    if (room.kind === "dm") {
      const counterpart = room.members.find((m) => m.identityId !== localIdentityId);
      if (counterpart) {
        const upsertPeer = this.db.prepare(
          `INSERT INTO tea_peers (owner_identity_id, peer_identity_id, pinned, status, created_at, updated_at)
           VALUES (?, ?, 0, '在线', ?, ?)
           ON CONFLICT(owner_identity_id, peer_identity_id) DO UPDATE SET updated_at = excluded.updated_at`,
        );
        upsertPeer.run(localIdentityId, counterpart.identityId, now, now);
        upsertPeer.run(counterpart.identityId, localIdentityId, now, now);
      }
    }

    return changed;
  }

  /**
   * Mirrors an accepted remote room + creator identity onto the acceptor's local Relay B.
   */
  recordAcceptedRemoteRoom(
    localDeviceId: string,
    params: {
      remoteRelayUrl: string;
      remoteFederationPubKey: string;
      room: TeaRoomSummary;
      peer: TeaPublicIdentity;
      localDelegationCert: TeaFederationDelegationCert;
      localFederationPubKey: string;
      now?: number;
    },
  ): { room: TeaRoomSummary; peer: TeaPublicIdentity; affectedLocalIdentityIds: string[] } {
    const caller = this.requireBoundIdentity(localDeviceId);
    const cleanRemote = normalizeTeaRelayBaseUrl(params.remoteRelayUrl);
    if (!cleanRemote) {
      throw new TeaHttpError(400, "invalid_relay_url", "远程中继地址无效");
    }
    const now = params.now ?? Date.now();

    return this.runInTx(() => {
      const savedPeer = this.upsertRemoteIdentityRaw({
        identity: {
          identityId: params.peer.identityId,
          displayName: params.peer.displayName,
          avatarId: params.peer.avatarId,
          statusText: params.peer.statusText,
          specialties: params.peer.specialties,
          bio: params.peer.bio,
          signPublicKey: params.peer.signPublicKey,
          dhPublicKey: params.peer.dhPublicKey,
        },
        homeRelayUrl: params.peer.homeRelayUrl || cleanRemote,
        federationPubKey: params.remoteFederationPubKey,
        now,
      });

      const upsertPeer = this.db.prepare(
        `INSERT INTO tea_peers (owner_identity_id, peer_identity_id, pinned, status, created_at, updated_at)
         VALUES (?, ?, 0, '在线', ?, ?)
         ON CONFLICT(owner_identity_id, peer_identity_id) DO UPDATE SET updated_at = excluded.updated_at`,
      );
      upsertPeer.run(caller.identityId, savedPeer.identityId, now, now);
      upsertPeer.run(savedPeer.identityId, caller.identityId, now, now);

      this.mirrorRemoteRoomMembersAndWrapsInTx(
        params.room,
        caller.identityId,
        cleanRemote,
        params.remoteFederationPubKey,
        now,
      );

      this.saveLocalIdentityDelegation(
        caller.identityId,
        params.localFederationPubKey,
        params.localDelegationCert,
      );

      const savedRoom = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(params.room.id) as unknown as RoomRow;
      return {
        room: this.buildRoomSummary(savedRoom, caller.identityId),
        peer: savedPeer,
        affectedLocalIdentityIds: [caller.identityId],
      };
    });
  }

  /**
   * Mirrors rooms discovered from a public rendezvous Hub Relay onto a local/NAT Relay.
   */
  syncDiscoveredHubRooms(params: {
    localIdentityId: string;
    hubRelayUrl: string;
    hubFederationPubKey: string;
    remoteRooms: readonly TeaRoomSummary[];
    now?: number;
  }): { updatedRoomIds: string[]; affectedLocalIdentityIds: string[] } {
    const cleanHub = normalizeTeaRelayBaseUrl(params.hubRelayUrl);
    if (!cleanHub || params.remoteRooms.length === 0) {
      return { updatedRoomIds: [], affectedLocalIdentityIds: [] };
    }
    const now = params.now ?? Date.now();
    return this.runInTx(() => {
      const updatedRoomIds: string[] = [];
      for (const room of params.remoteRooms) {
        const isMember = room.members.some((m) => m.identityId === params.localIdentityId && m.leftAt === null);
        if (!isMember) continue;
        const changed = this.mirrorRemoteRoomMembersAndWrapsInTx(
          room,
          params.localIdentityId,
          cleanHub,
          params.hubFederationPubKey,
          now,
        );
        if (changed) updatedRoomIds.push(room.id);
      }
      return {
        updatedRoomIds,
        affectedLocalIdentityIds: updatedRoomIds.length > 0 ? [params.localIdentityId] : [],
      };
    });
  }

  private mergeVerifiedSenderKeyWrapsInTx(
    roomId: string,
    senderIdentityId: string,
    senderSignPublicKey: string,
    keyEpoch: number,
    wraps: readonly TeaSenderKeyWrapEnvelope[],
    now: number,
  ): boolean {
    if (!Number.isInteger(keyEpoch) || keyEpoch < 1 || wraps.length === 0) return false;
    for (const w of wraps) {
      if (
        typeof w?.recipientIdentityId !== "string" ||
        !isBase64UrlToken(w.nonce, 12, 32) ||
        !isBase64UrlToken(w.ciphertext, 32, 1024) ||
        !isBase64UrlToken(w.signature, 80, 128)
      ) {
        throw new TeaHttpError(400, "invalid_sender_key_wrap", "群发送者密钥包裹格式无效");
      }
      const sigOk = verifyTeaSenderKeyWrapSignature({
        roomId,
        keyEpoch,
        senderIdentityId,
        senderSignPublicKey,
        wrap: w,
      });
      if (!sigOk) {
        throw new TeaHttpError(403, "invalid_sender_key_signature", "群发送者密钥包裹签名校验失败");
      }
    }

    const member = this.db
      .prepare("SELECT key_epoch, sender_key_wraps_json, left_at FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
      .get(roomId, senderIdentityId) as
      | { key_epoch: number; sender_key_wraps_json: string; left_at: number | null }
      | undefined;
    if (!member || member.left_at !== null) return false;

    let stored: StoredSenderKeyWrapsByEpoch = {};
    try {
      stored = JSON.parse(member.sender_key_wraps_json || "{}") as StoredSenderKeyWrapsByEpoch;
    } catch {
      stored = {};
    }
    const epochKey = String(keyEpoch);
    const existingEpochMap = stored[epochKey] ?? {};
    let changed = false;
    for (const w of wraps) {
      const prev = existingEpochMap[w.recipientIdentityId];
      if (!prev || prev.ciphertext !== w.ciphertext || prev.signature !== w.signature) {
        existingEpochMap[w.recipientIdentityId] = {
          recipientIdentityId: w.recipientIdentityId,
          nonce: w.nonce,
          ciphertext: w.ciphertext,
          signature: w.signature,
        };
        changed = true;
      }
    }
    stored[epochKey] = existingEpochMap;
    const nextEpoch = Math.max(member.key_epoch, keyEpoch);
    if (nextEpoch !== member.key_epoch) changed = true;

    if (changed) {
      this.db
        .prepare("UPDATE tea_room_members SET key_epoch = ?, sender_key_wraps_json = ? WHERE room_id = ? AND identity_id = ?")
        .run(nextEpoch, JSON.stringify(stored), roomId, senderIdentityId);
      this.db.prepare("UPDATE tea_rooms SET updated_at = ? WHERE id = ?").run(now, roomId);
    }
    return changed;
  }

  /**
   * Verifies and idempotently ingests an encrypted message envelope pushed or pulled from a
   * federated peer/origin/hub Relay.
   */
  ingestFederatedMessage(params: {
    roomId: string;
    envelope: TeaEncryptedMessageEnvelope;
    remoteFedPubKey: string;
    fromOriginPull?: boolean;
    now?: number;
  }): {
    message: TeaEncryptedMessageEnvelope;
    isDuplicate: boolean;
    affectedLocalIdentityIds: string[];
    forwardTargets: Array<{ relayUrl: string; federationPubKey: string }>;
  } {
    const env = params.envelope;
    if (!env || typeof env !== "object") {
      throw new TeaHttpError(400, "invalid_cipher_envelope", "端到端密文信封格式无效");
    }
    if (env.roomId !== params.roomId) {
      throw new TeaHttpError(400, "room_id_mismatch", "消息房间标识与目标房间不一致");
    }
    if (!isBase64UrlToken(env.msgId, 8, 96)) {
      throw new TeaHttpError(400, "invalid_msg_id", "msgId 格式无效");
    }
    if (env.kind !== "dm" && env.kind !== "group" && env.kind !== "sender_key_dist") {
      throw new TeaHttpError(400, "invalid_kind", "消息类型无效");
    }
    if (
      !isBase64UrlToken(env.nonce, 12, 32) ||
      !isBase64UrlToken(env.ciphertext, 16, TEA_MAX_CIPHERTEXT_BYTES) ||
      !isBase64UrlToken(env.signature, 80, 128) ||
      typeof env.aad !== "string" ||
      env.aad.length === 0 ||
      env.aad.length > 512 ||
      typeof env.senderDeviceId !== "string" ||
      !env.senderDeviceId
    ) {
      throw new TeaHttpError(400, "invalid_cipher_envelope", "端到端密文信封格式无效");
    }
    const keyEpoch = Number.isInteger(env.keyEpoch) && env.keyEpoch >= 0 ? env.keyEpoch : 0;
    const now = params.now ?? Date.now();

    return this.runInTx(() => {
      const room = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(params.roomId) as RoomRow | undefined;
      if (!room) {
        throw new TeaHttpError(404, "room_not_found", "伙伴房间不存在");
      }
      const member = this.db
        .prepare("SELECT left_at FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
        .get(params.roomId, env.senderIdentityId) as { left_at: number | null } | undefined;
      if (!member || member.left_at !== null) {
        throw new TeaHttpError(403, "not_room_member", "发送方不是该伙伴房间活跃成员");
      }
      if (!params.fromOriginPull && !this.isAuthorizedFederationRoomCaller(room, env.senderIdentityId, params.remoteFedPubKey)) {
        throw new TeaHttpError(403, "fed_unauthorized", "来源中继未获得该成员的合法委托授权");
      }

      const kindMatches =
        (room.kind === "dm" && env.kind === "dm") ||
        (room.kind === "group" && (env.kind === "group" || env.kind === "sender_key_dist"));
      if (!kindMatches) {
        throw new TeaHttpError(400, "kind_mismatch", "消息加密类型与房间类型不匹配");
      }

      const sender = this.getIdentityById(env.senderIdentityId);
      if (!sender) {
        throw new TeaHttpError(404, "sender_not_found", "未找到消息发送方身份");
      }
      const sigOk = verifyTeaMessageEnvelopeSignature({
        roomId: params.roomId,
        kind: env.kind,
        keyEpoch,
        msgId: env.msgId,
        senderIdentityId: env.senderIdentityId,
        senderDeviceId: env.senderDeviceId,
        senderSignPublicKey: sender.signPublicKey,
        nonce: env.nonce,
        ciphertext: env.ciphertext,
        signature: env.signature,
        aad: env.aad,
      });
      if (!sigOk) {
        throw new TeaHttpError(403, "invalid_message_signature", "跨中继消息 Ed25519 签名校验失败");
      }

      const activeMembers = this.db
        .prepare("SELECT identity_id FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
        .all(params.roomId) as Array<{ identity_id: string }>;
      const affectedLocalIdentityIds = activeMembers.map((m) => m.identity_id);

      if (params.fromOriginPull && Number.isInteger(env.roomSeq) && env.roomSeq > 0) {
        const nextPull = Math.max(room.remote_pull_seq ?? 0, env.roomSeq);
        if (nextPull !== (room.remote_pull_seq ?? 0)) {
          this.db.prepare("UPDATE tea_rooms SET remote_pull_seq = ? WHERE id = ?").run(nextPull, params.roomId);
        }
      }

      const existing = this.db
        .prepare("SELECT * FROM tea_messages WHERE room_id = ? AND msg_id = ?")
        .get(params.roomId, env.msgId) as MessageRow | undefined;
      if (existing) {
        if (existing.sender_identity_id !== env.senderIdentityId) {
          throw new TeaHttpError(409, "msg_id_conflict", "msgId 已被其他成员占用");
        }
        return {
          message: this.mapMessage(existing),
          isDuplicate: true,
          affectedLocalIdentityIds,
          forwardTargets: [],
        };
      }

      this.db.prepare("DELETE FROM tea_messages WHERE expires_at <= ?").run(now);
      const nextSeq = room.last_seq + 1;
      const createdAt = Number.isFinite(env.createdAt) && env.createdAt > 0 ? Math.min(env.createdAt, now + 60_000) : now;
      const expiresAt = Math.max(createdAt, now) + TEA_MESSAGE_RETENTION_MS;

      this.db.prepare("UPDATE tea_rooms SET last_seq = ?, updated_at = ? WHERE id = ?").run(nextSeq, now, params.roomId);
      this.db
        .prepare(
          `INSERT INTO tea_messages
           (room_id, room_seq, msg_id, sender_identity_id, sender_device_id, kind, key_epoch, nonce, ciphertext, signature, aad, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.roomId,
          nextSeq,
          env.msgId,
          env.senderIdentityId,
          env.senderDeviceId,
          env.kind,
          keyEpoch,
          env.nonce,
          env.ciphertext,
          env.signature,
          env.aad,
          createdAt,
          expiresAt,
        );

      const inserted = this.db
        .prepare("SELECT * FROM tea_messages WHERE room_id = ? AND room_seq = ?")
        .get(params.roomId, nextSeq) as unknown as MessageRow;

      // Forward to other publicly reachable remote Relays in this room (excluding sender's Relay)
      // when acting as an origin or rendezvous Hub Relay.
      const forwardTargets = params.fromOriginPull
        ? []
        : this.getRoomFederationPushTargetsInTx(params.roomId, undefined, params.remoteFedPubKey);

      return {
        message: this.mapMessage(inserted),
        isDuplicate: false,
        affectedLocalIdentityIds,
        forwardTargets,
      };
    });
  }

  /**
   * Verifies and ingests federated group Sender Key wraps pushed from a peer/origin/hub Relay.
   */
  ingestFederatedSenderKeys(params: {
    roomId: string;
    senderIdentityId: string;
    keyEpoch: number;
    wraps: readonly TeaSenderKeyWrapEnvelope[];
    remoteFedPubKey: string;
    now?: number;
  }): {
    changed: boolean;
    affectedLocalIdentityIds: string[];
    forwardTargets: Array<{ relayUrl: string; federationPubKey: string }>;
  } {
    const now = params.now ?? Date.now();
    return this.runInTx(() => {
      const room = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(params.roomId) as RoomRow | undefined;
      if (!room || room.kind !== "group") {
        throw new TeaHttpError(404, "room_not_found", "群聊房间不存在");
      }
      const member = this.db
        .prepare("SELECT left_at FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
        .get(params.roomId, params.senderIdentityId) as { left_at: number | null } | undefined;
      if (!member || member.left_at !== null) {
        throw new TeaHttpError(403, "not_room_member", "发送方不是该群聊活跃成员");
      }
      if (!this.isAuthorizedFederationRoomCaller(room, params.senderIdentityId, params.remoteFedPubKey)) {
        throw new TeaHttpError(403, "fed_unauthorized", "来源中继未获得该群成员的合法委托授权");
      }
      const sender = this.getIdentityById(params.senderIdentityId);
      if (!sender) {
        throw new TeaHttpError(404, "sender_not_found", "未找到群成员身份");
      }
      const changed = this.mergeVerifiedSenderKeyWrapsInTx(
        params.roomId,
        params.senderIdentityId,
        sender.signPublicKey,
        params.keyEpoch,
        params.wraps,
        now,
      );
      const activeMembers = this.db
        .prepare("SELECT identity_id FROM tea_room_members WHERE room_id = ? AND left_at IS NULL")
        .all(params.roomId) as Array<{ identity_id: string }>;
      const forwardTargets = changed
        ? this.getRoomFederationPushTargetsInTx(params.roomId, undefined, params.remoteFedPubKey)
        : [];
      return {
        changed,
        affectedLocalIdentityIds: activeMembers.map((m) => m.identity_id),
        forwardTargets,
      };
    });
  }

  /**
   * Authenticated NAT pull endpoint: strictly verifies `remoteFedPubKey` matches the stored
   * client-signed `delegationCert` for `memberIdentityId`, verifies room membership, and returns
   * encrypted envelopes after `sinceSeq` plus the latest room summary (including Sender Key wraps).
   */
  listFederatedRoomMessagesForMember(params: {
    roomId: string;
    memberIdentityId: string;
    remoteFedPubKey: string;
    sinceSeq: number;
    limit: number;
    now?: number;
  }): TeaCatchupResponse & { room: TeaRoomSummary } {
    if (!this.verifyAuthorizedMemberFederationKey(params.memberIdentityId, params.remoteFedPubKey)) {
      throw new TeaHttpError(403, "fed_unauthorized", "无权代表该成员拉取跨中继密文记录");
    }
    const room = this.db.prepare("SELECT * FROM tea_rooms WHERE id = ?").get(params.roomId) as RoomRow | undefined;
    if (!room) {
      throw new TeaHttpError(404, "room_not_found", "伙伴房间不存在");
    }
    const member = this.db
      .prepare("SELECT left_at FROM tea_room_members WHERE room_id = ? AND identity_id = ?")
      .get(params.roomId, params.memberIdentityId) as { left_at: number | null } | undefined;
    if (!member || member.left_at !== null) {
      throw new TeaHttpError(403, "not_room_member", "该成员不在目标伙伴房间中");
    }

    const now = params.now ?? Date.now();
    this.db.prepare("DELETE FROM tea_messages WHERE expires_at <= ?").run(now);
    const sinceSeq = Number.isFinite(params.sinceSeq) && params.sinceSeq > 0 ? Math.floor(params.sinceSeq) : 0;
    const limit = Math.min(
      Math.max(Number.isFinite(params.limit) && params.limit > 0 ? Math.floor(params.limit) : TEA_DEFAULT_CATCHUP_LIMIT, 1),
      TEA_MAX_CATCHUP_LIMIT,
    );

    const rows = this.db
      .prepare(
        `SELECT * FROM tea_messages
         WHERE room_id = ? AND room_seq > ? AND expires_at > ?
         ORDER BY room_seq ASC
         LIMIT ?`,
      )
      .all(params.roomId, sinceSeq, now, limit + 1) as unknown as MessageRow[];

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return {
      roomId: params.roomId,
      messages: slice.map((r) => this.mapMessage(r)),
      lastSeq: room.last_seq,
      hasMore,
      room: this.buildRoomSummary(room, params.memberIdentityId),
    };
  }

  /**
   * Authenticated Hub room discovery endpoint: strictly verifies `remoteFedPubKey` matches the
   * stored `delegationCert` for `memberIdentityId`, returning active rooms for that member.
   */
  listFederatedRoomsForMember(params: {
    memberIdentityId: string;
    remoteFedPubKey: string;
  }): { rooms: TeaRoomSummary[] } {
    if (!this.verifyAuthorizedMemberFederationKey(params.memberIdentityId, params.remoteFedPubKey)) {
      throw new TeaHttpError(403, "fed_unauthorized", "无权代表该成员查询会合房间列表");
    }
    const roomRows = this.db
      .prepare(
        `SELECT r.* FROM tea_rooms r
         JOIN tea_room_members m ON m.room_id = r.id
         WHERE m.identity_id = ? AND m.left_at IS NULL AND r.origin_relay_url = ''
         ORDER BY r.updated_at DESC
         LIMIT ?`,
      )
      .all(params.memberIdentityId, TEA_FEDERATION_MAX_SYNC_ROOMS) as unknown as RoomRow[];
    return {
      rooms: roomRows.map((r) => this.buildRoomSummary(r, params.memberIdentityId)),
    };
  }

  private getRoomFederationPushTargetsInTx(
    roomId: string,
    excludeRelayUrl?: string,
    excludeFedPubKey?: string,
  ): Array<{ relayUrl: string; federationPubKey: string }> {
    const out: Array<{ relayUrl: string; federationPubKey: string }> = [];
    const seenUrls = new Set<string>();
    const add = (rawUrl: string | null | undefined, fedPubKey: string | null | undefined) => {
      const clean = normalizeTeaRelayBaseUrl(rawUrl);
      if (!clean) return;
      if (excludeRelayUrl && isSameTeaRelayBaseUrl(clean, excludeRelayUrl)) return;
      if (excludeFedPubKey && fedPubKey && fedPubKey === excludeFedPubKey) return;
      if (seenUrls.has(clean)) return;
      seenUrls.add(clean);
      out.push({ relayUrl: clean, federationPubKey: fedPubKey ?? "" });
    };

    const room = this.db
      .prepare("SELECT origin_relay_url, origin_federation_pubkey FROM tea_rooms WHERE id = ?")
      .get(roomId) as { origin_relay_url: string | null; origin_federation_pubkey: string | null } | undefined;
    if (room?.origin_relay_url) {
      // Mirror/participant Relay: route exclusively through the canonical origin/hub Relay,
      // which authenticates our delegationCert and fans out to other remote members.
      add(room.origin_relay_url, room.origin_federation_pubkey);
      return out;
    }

    // Canonical origin/hub Relay: fan out to all publicly reachable remote member Relays.
    const memberRows = this.db
      .prepare(
        `SELECT i.home_relay_url, i.federation_pubkey
         FROM tea_room_members m
         JOIN tea_identities i ON i.identity_id = m.identity_id
         WHERE m.room_id = ? AND m.left_at IS NULL AND i.home_relay_url != ''`,
      )
      .all(roomId) as Array<{ home_relay_url: string; federation_pubkey: string }>;
    for (const row of memberRows) {
      add(row.home_relay_url, row.federation_pubkey);
    }
    return out;
  }

  listFederatedPeerTargetsForRoom(
    roomId: string,
    excludeRelayUrl?: string,
    excludeFedPubKey?: string,
  ): Array<{ relayUrl: string; federationPubKey: string }> {
    return this.getRoomFederationPushTargetsInTx(roomId, excludeRelayUrl, excludeFedPubKey);
  }

  listFederatedRoomsForIdentity(identityId?: string): Array<{
    roomId: string;
    originRelayUrl: string;
    originFederationPubKey: string;
    memberIdentityId: string;
    remotePullSeq: number;
  }> {
    const rows = identityId
      ? (this.db
          .prepare(
            `SELECT r.id AS room_id, r.origin_relay_url, r.origin_federation_pubkey, r.remote_pull_seq, m.identity_id AS member_identity_id
             FROM tea_rooms r
             JOIN tea_room_members m ON m.room_id = r.id
             WHERE m.identity_id = ? AND m.left_at IS NULL AND r.origin_relay_url != ''
             ORDER BY r.updated_at DESC
             LIMIT ?`,
          )
          .all(identityId, TEA_FEDERATION_MAX_SYNC_ROOMS) as Array<{
          room_id: string;
          origin_relay_url: string;
          origin_federation_pubkey: string;
          remote_pull_seq: number;
          member_identity_id: string;
        }>)
      : (this.db
          .prepare(
            `SELECT DISTINCT r.id AS room_id, r.origin_relay_url, r.origin_federation_pubkey, r.remote_pull_seq, m.identity_id AS member_identity_id
             FROM tea_rooms r
             JOIN tea_room_members m ON m.room_id = r.id
             JOIN tea_identities i ON i.identity_id = m.identity_id
             WHERE i.account_id != 'remote' AND m.left_at IS NULL AND r.origin_relay_url != ''
             ORDER BY r.updated_at DESC
             LIMIT ?`,
          )
          .all(TEA_FEDERATION_MAX_SYNC_ROOMS) as Array<{
          room_id: string;
          origin_relay_url: string;
          origin_federation_pubkey: string;
          remote_pull_seq: number;
          member_identity_id: string;
        }>);
    return rows.map((r) => ({
      roomId: r.room_id,
      originRelayUrl: r.origin_relay_url,
      originFederationPubKey: r.origin_federation_pubkey,
      memberIdentityId: r.member_identity_id,
      remotePullSeq: Number(r.remote_pull_seq ?? 0),
    }));
  }

  getFederatedRoomPullInfo(
    roomId: string,
    memberIdentityId: string,
  ): {
    roomId: string;
    originRelayUrl: string;
    originFederationPubKey: string;
    memberIdentityId: string;
    remotePullSeq: number;
  } | null {
    const row = this.db
      .prepare(
        `SELECT r.id AS room_id, r.origin_relay_url, r.origin_federation_pubkey, r.remote_pull_seq
         FROM tea_rooms r
         JOIN tea_room_members m ON m.room_id = r.id
         WHERE r.id = ? AND m.identity_id = ? AND m.left_at IS NULL AND r.origin_relay_url != ''`,
      )
      .get(roomId, memberIdentityId) as
      | { room_id: string; origin_relay_url: string; origin_federation_pubkey: string; remote_pull_seq: number }
      | undefined;
    if (!row) return null;
    return {
      roomId: row.room_id,
      originRelayUrl: row.origin_relay_url,
      originFederationPubKey: row.origin_federation_pubkey,
      memberIdentityId,
      remotePullSeq: Number(row.remote_pull_seq ?? 0),
    };
  }

  applyPulledRoomMetadata(params: {
    localIdentityId: string;
    remoteRoom: TeaRoomSummary;
    originRelayUrl: string;
    originFederationPubKey: string;
    now?: number;
  }): boolean {
    const cleanOrigin = normalizeTeaRelayBaseUrl(params.originRelayUrl);
    if (!cleanOrigin) return false;
    return this.runInTx(() =>
      this.mirrorRemoteRoomMembersAndWrapsInTx(
        params.remoteRoom,
        params.localIdentityId,
        cleanOrigin,
        params.originFederationPubKey,
        params.now ?? Date.now(),
      ),
    );
  }
}
