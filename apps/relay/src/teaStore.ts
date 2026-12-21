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
  normalizeTeaAccountId,
  normalizeTeaBio,
  normalizeTeaProfilePatch,
  normalizeTeaSpecialties,
  normalizeTeaStatusText,
  normalizeTeaTitle,
  verifyTeaDeviceBindProof,
  type TeaBootstrapResponse,
  type TeaCatchupResponse,
  type TeaDeviceVaultRecord,
  type TeaEncryptedMessageEnvelope,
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

  constructor(db: DatabaseSync) {
    this.db = db;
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
    `);

    // Idempotent schema migrations for databases created before kdf/handshake_mac/profile columns existed.
    this.ensureColumn("tea_device_vault", "kdf", "TEXT NOT NULL DEFAULT 'pbkdf2-sha256'");
    this.ensureColumn("tea_device_vault", "kdf_iterations", `INTEGER NOT NULL DEFAULT ${TEA_VAULT_PBKDF2_ITERATIONS}`);
    this.ensureColumn("tea_invites", "handshake_mac", "TEXT NOT NULL DEFAULT ''");
    // User-authored personal status / signature line (Wave 7 real user profile).
    this.ensureColumn("tea_identities", "status_text", "TEXT NOT NULL DEFAULT ''");
    // Public privacy-safe capability card for Assistant Social Consultation Circle.
    this.ensureColumn("tea_identities", "specialties_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("tea_identities", "bio", "TEXT NOT NULL DEFAULT ''");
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
    return {
      identityId: row.identity_id,
      accountId: row.account_id,
      displayName: row.display_name,
      ...(row.avatar_id ? { avatarId: row.avatar_id } : {}),
      ...(row.status_text ? { statusText: row.status_text } : {}),
      ...(specialties.length > 0 ? { specialties } : {}),
      ...(bio ? { bio } : {}),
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
      throw new TeaHttpError(400, "tea_identity_required", "请先初始化茶会加密身份");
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
      throw new TeaHttpError(400, "invalid_key_material", "茶会身份公钥或签名证明格式无效");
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
      throw new TeaHttpError(403, "invalid_proof", "茶会身份签名校验失败，拒绝绑定设备");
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
        vault: null,
        identity: null,
        hasSocialData: false,
        peerCount: 0,
        roomCount: 0,
        groupCount: 0,
        messageCount: 0,
        boundDeviceNames: [],
      };
    }
    if (binding && vaultRow.identity_id !== binding.identity_id) {
      throw new TeaHttpError(403, "vault_account_mismatch", "当前设备已绑定其他茶会身份，禁止读取该密钥保险箱");
    }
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
      throw new TeaHttpError(400, "confirm_reset_required", "重置茶会身份必须显式确认 confirmReset: true");
    }

    const binding = this.db
      .prepare("SELECT account_id, identity_id FROM tea_device_bindings WHERE device_id = ?")
      .get(deviceId) as { account_id: string; identity_id: string } | undefined;
    const accountId =
      params.accountId !== undefined
        ? normalizeTeaAccountId(params.accountId)
        : (binding?.account_id ?? TEA_DEFAULT_ACCOUNT_ID);
    if (binding && binding.account_id !== accountId) {
      throw new TeaHttpError(403, "vault_account_mismatch", "当前设备已绑定其他账号，禁止重置该账号茶会身份");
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
        cleared.bindings += Number(
          this.db
            .prepare(`DELETE FROM tea_device_bindings WHERE account_id = ? OR identity_id IN (${ph})`)
            .run(accountId, ...identityIds).changes,
        );
        cleared.vaults += Number(
          this.db
            .prepare(`DELETE FROM tea_device_vault WHERE account_id = ? OR identity_id IN (${ph})`)
            .run(accountId, ...identityIds).changes,
        );
        cleared.identities += Number(
          this.db
            .prepare(`DELETE FROM tea_identities WHERE account_id = ? OR identity_id IN (${ph})`)
            .run(accountId, ...identityIds).changes,
        );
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
        throw new TeaHttpError(409, "vault_identity_conflict", "该账号已绑定其他茶会身份");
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
                i.display_name, i.avatar_id, i.specialties_json, i.bio, i.sign_public_key, i.dh_public_key, i.fingerprint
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
      return {
        identityId: m.identity_id,
        displayName: m.display_name,
        ...(m.avatar_id ? { avatarId: m.avatar_id } : {}),
        ...(specialties.length > 0 ? { specialties } : {}),
        ...(bio ? { bio } : {}),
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

    return {
      id: roomRow.id,
      kind: roomRow.kind as "dm" | "group",
      title,
      createdBy: roomRow.created_by,
      lastSeq: roomRow.last_seq,
      createdAt: roomRow.created_at,
      updatedAt: roomRow.updated_at,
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
                i.display_name, i.avatar_id, i.status_text, i.specialties_json, i.bio, i.sign_public_key, i.dh_public_key, i.fingerprint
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
      sign_public_key: string;
      dh_public_key: string;
      fingerprint: string;
    }>;

    const peers: TeaPeerView[] = peerRows.map((p) => {
      const specialties = this.parseSpecialtiesJson(p.specialties_json);
      const bio = p.bio ? normalizeTeaBio(p.bio) : "";
      return {
        peerIdentityId: p.peer_identity_id,
        displayName: p.display_name,
        ...(p.avatar_id ? { avatarId: p.avatar_id } : {}),
        ...(p.status_text ? { statusText: p.status_text } : {}),
        ...(specialties.length > 0 ? { specialties } : {}),
        ...(bio ? { bio } : {}),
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
        throw new TeaHttpError(404, "not_room_member", "当前不在该茶会房间中");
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
        throw new TeaHttpError(404, "room_not_found", "茶会房间不存在");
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
      throw new TeaHttpError(404, "room_not_found", "茶会房间不存在");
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
      question: row.question,
      reply: row.reply,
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
      .run(consultId, roomId, requester.identityId, target.identityId, cleanQ, now);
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
      .run(cleanReply, now, consultId);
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
}
