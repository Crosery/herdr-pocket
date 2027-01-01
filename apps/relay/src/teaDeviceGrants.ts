/**
 * Zero-Knowledge Relay storage and HTTP route handler for asymmetric (X25519 + Ed25519)
 * Tea House device key grants (`tea_device_grants`).
 *
 * Stores ONLY requester X25519 public keys and opaque Ed25519-signed AES-256-GCM envelopes.
 * Plaintext private keys and vaultSyncKeys NEVER touch Relay memory, HTTP bodies, or SQLite.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import {
  TEA_DEFAULT_ACCOUNT_ID,
  TEA_DEVICE_GRANT_FORBIDDEN_FIELDS,
  TEA_DEVICE_GRANT_MAX_ENVELOPE_BYTES,
  TEA_DEVICE_GRANT_MAX_PENDING_PER_ACCOUNT,
  TEA_DEVICE_GRANT_MIN_TTL_MS,
  TEA_DEVICE_GRANT_TTL_MS,
  bytesToBase64Url,
  isValidTeaX25519PublicKey,
  normalizeTeaAccountId,
  verifyTeaDeviceKeyGrantSignature,
  type Device,
  type ServerFrame,
  type TeaDeviceGrantPendingResponse,
  type TeaDeviceGrantRequestRecord,
  type TeaDeviceGrantRequestResponse,
  type TeaDeviceGrantStatusResponse,
  type TeaDeviceKeyGrantEnvelope,
} from "@herdr-pocket/protocol";
import { TeaHttpError } from "./teaHttpError.ts";

interface GrantRow {
  request_id: string;
  account_id: string;
  identity_id: string;
  requester_device_id: string;
  requester_dh_public_key: string;
  granter_device_id: string | null;
  envelope_json: string | null;
  status: string;
  created_at: number;
  expires_at: number;
  fulfilled_at: number | null;
  consumed_at: number | null;
}

const REQUEST_ID_RE = /^tdg_[A-Za-z0-9_-]{12,64}$/;
const FORBIDDEN_SET = new Set<string>(TEA_DEVICE_GRANT_FORBIDDEN_FIELDS);
const MAX_SECRET_SCAN_DEPTH = 16;
const MAX_SECRET_SCAN_NODES = 1_024;

function assertNoForbiddenSecrets(root: unknown): void {
  if (!root || typeof root !== "object") return;
  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.depth > MAX_SECRET_SCAN_DEPTH || ++visited > MAX_SECRET_SCAN_NODES) {
      throw new TeaHttpError(400, "payload_too_complex", "授钥请求结构过于复杂，已拒绝");
    }
    const { node, depth } = cur;
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const item = node[i];
        if (item && typeof item === "object") stack.push({ node: item, depth: depth + 1 });
      }
      continue;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_SET.has(k)) {
        throw new TeaHttpError(400, "forbidden_plaintext_field", `授钥接口禁止明文字段 ${k}`);
      }
      if (v && typeof v === "object") stack.push({ node: v, depth: depth + 1 });
    }
  }
}

function sanitizeGrantEnvelopeWhitelist(raw: unknown): TeaDeviceKeyGrantEnvelope | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  if (
    src.version !== 1 ||
    typeof src.requestId !== "string" ||
    typeof src.accountId !== "string" ||
    typeof src.requesterDeviceId !== "string" ||
    typeof src.requesterDhPublicKey !== "string" ||
    typeof src.granterIdentityId !== "string" ||
    typeof src.ephemeralDhPublicKey !== "string" ||
    typeof src.nonce !== "string" ||
    typeof src.ciphertext !== "string" ||
    typeof src.aad !== "string" ||
    typeof src.signature !== "string"
  ) {
    return null;
  }
  return {
    version: 1,
    requestId: src.requestId,
    accountId: src.accountId,
    requesterDeviceId: src.requesterDeviceId,
    requesterDhPublicKey: src.requesterDhPublicKey,
    granterIdentityId: src.granterIdentityId,
    ephemeralDhPublicKey: src.ephemeralDhPublicKey,
    nonce: src.nonce,
    ciphertext: src.ciphertext,
    aad: src.aad,
    signature: src.signature,
  };
}

export class TeaDeviceGrantStore {
  private readonly db: DatabaseSync;
  private readonly runInTx: <T>(fn: () => T) => T;

  constructor(db: DatabaseSync, runInTx: <T>(fn: () => T) => T) {
    this.db = db;
    this.runInTx = runInTx;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tea_device_grants (
        request_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        identity_id TEXT NOT NULL,
        requester_device_id TEXT NOT NULL,
        requester_dh_public_key TEXT NOT NULL,
        granter_device_id TEXT,
        envelope_json TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        fulfilled_at INTEGER,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS tea_device_grants_account_status
        ON tea_device_grants (account_id, status, expires_at);
      CREATE INDEX IF NOT EXISTS tea_device_grants_expires
        ON tea_device_grants (expires_at);
    `);
  }

  private hasDevicesTable(): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'devices'").get(),
    );
  }

  pruneExpired(now = Date.now()): void {
    this.db.prepare("DELETE FROM tea_device_grants WHERE expires_at <= ?").run(now);
  }

  clearForAccount(accountId: string): number {
    return Number(this.db.prepare("DELETE FROM tea_device_grants WHERE account_id = ?").run(accountId).changes);
  }

  requestGrant(params: {
    requesterDeviceId: string;
    requesterDeviceName?: string;
    accountId?: string;
    requesterDhPublicKey: unknown;
    ttlMs?: unknown;
    onlineViewerDeviceIds: ReadonlySet<string>;
    now?: number;
  }): {
    response: TeaDeviceGrantRequestResponse;
    grant: TeaDeviceGrantRequestRecord;
    notifyDevices: string[];
  } {
    if (!isValidTeaX25519PublicKey(params.requesterDhPublicKey)) {
      throw new TeaHttpError(400, "invalid_dh_public_key", "请提供有效的 32 字节 X25519 临时公钥");
    }
    const now = params.now ?? Date.now();
    const binding = this.db
      .prepare("SELECT account_id, identity_id FROM tea_device_bindings WHERE device_id = ?")
      .get(params.requesterDeviceId) as { account_id: string; identity_id: string } | undefined;
    const accountId =
      params.accountId !== undefined
        ? normalizeTeaAccountId(params.accountId)
        : (binding?.account_id ?? TEA_DEFAULT_ACCOUNT_ID);
    if (binding && binding.account_id !== accountId) {
      throw new TeaHttpError(403, "vault_account_mismatch", "当前设备已绑定其他账号，禁止发起该账号的授钥请求");
    }
    const rawTtl = typeof params.ttlMs === "number" && Number.isFinite(params.ttlMs)
      ? Math.floor(params.ttlMs)
      : TEA_DEVICE_GRANT_TTL_MS;
    const ttlMs = Math.max(TEA_DEVICE_GRANT_MIN_TTL_MS, Math.min(TEA_DEVICE_GRANT_TTL_MS, rawTtl));

    return this.runInTx(() => {
      this.pruneExpired(now);
      const vaultRow = this.db
        .prepare("SELECT identity_id FROM tea_device_vault WHERE account_id = ?")
        .get(accountId) as { identity_id: string } | undefined;
      const idRow = vaultRow
        ? (this.db.prepare("SELECT identity_id FROM tea_identities WHERE identity_id = ?").get(vaultRow.identity_id) as { identity_id: string } | undefined)
        : (this.db.prepare("SELECT identity_id FROM tea_identities WHERE account_id = ? ORDER BY updated_at DESC LIMIT 1").get(accountId) as { identity_id: string } | undefined);
      if (!idRow) {
        throw new TeaHttpError(404, "tea_identity_not_found", "该账号尚未创建伙伴身份，无需授钥");
      }
      const pendingRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM tea_device_grants WHERE account_id = ? AND status = 'pending' AND expires_at > ?")
        .get(accountId, now) as { cnt: number };
      if (Number(pendingRow?.cnt ?? 0) >= TEA_DEVICE_GRANT_MAX_PENDING_PER_ACCOUNT) {
        throw new TeaHttpError(429, "too_many_pending_grants", "当前账号待处理设备授钥请求已达上限，请稍后再试");
      }

      const requestId = `tdg_${bytesToBase64Url(randomBytes(16))}`;
      const expiresAt = now + ttlMs;
      this.db
        .prepare(
          `INSERT INTO tea_device_grants
           (request_id, account_id, identity_id, requester_device_id, requester_dh_public_key, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(requestId, accountId, idRow.identity_id, params.requesterDeviceId, params.requesterDhPublicKey as string, now, expiresAt);

      const boundRows = this.db
        .prepare(
          `SELECT device_id FROM tea_device_bindings
           WHERE identity_id = ? AND account_id = ? AND device_id != ?
           ORDER BY bound_at ASC`,
        )
        .all(idRow.identity_id, accountId, params.requesterDeviceId) as Array<{ device_id: string }>;
      const notifyDevices = boundRows
        .map((r) => r.device_id)
        .filter((id) => params.onlineViewerDeviceIds.has(id));

      const onlineBoundDeviceNames: string[] = [];
      if (notifyDevices.length > 0 && this.hasDevicesTable()) {
        const ph = notifyDevices.map(() => "?").join(",");
        const nameRows = this.db
          .prepare(`SELECT id, name FROM devices WHERE id IN (${ph})`)
          .all(...notifyDevices) as Array<{ id: string; name: string | null }>;
        const byId = new Map(nameRows.map((r) => [r.id, (r.name ?? "").trim()]));
        const seen = new Set<string>();
        for (const id of notifyDevices) {
          const nm = byId.get(id) ?? "";
          if (nm && !seen.has(nm)) {
            seen.add(nm);
            onlineBoundDeviceNames.push(nm);
          }
        }
      }

      const grant: TeaDeviceGrantRequestRecord = {
        requestId,
        accountId,
        identityId: idRow.identity_id,
        requesterDeviceId: params.requesterDeviceId,
        ...(params.requesterDeviceName?.trim() ? { requesterDeviceName: params.requesterDeviceName.trim() } : {}),
        requesterDhPublicKey: params.requesterDhPublicKey as string,
        createdAt: now,
        expiresAt,
      };
      return {
        response: {
          requestId,
          expiresAt,
          onlineBoundDeviceCount: notifyDevices.length,
          onlineBoundDeviceNames,
        },
        grant,
        notifyDevices,
      };
    });
  }

  listPendingForGranter(params: {
    granterDeviceId: string;
    accountId: string;
    identityId: string;
    now?: number;
  }): TeaDeviceGrantPendingResponse {
    const now = params.now ?? Date.now();
    this.pruneExpired(now);
    const hasDev = this.hasDevicesTable();
    const rows = this.db
      .prepare(
        hasDev
          ? `SELECT g.*, d.name AS requester_device_name
             FROM tea_device_grants g
             LEFT JOIN devices d ON d.id = g.requester_device_id
             WHERE g.account_id = ? AND g.identity_id = ? AND g.status = 'pending'
               AND g.expires_at > ? AND g.requester_device_id != ?
             ORDER BY g.created_at ASC LIMIT ?`
          : `SELECT g.*, NULL AS requester_device_name
             FROM tea_device_grants g
             WHERE g.account_id = ? AND g.identity_id = ? AND g.status = 'pending'
               AND g.expires_at > ? AND g.requester_device_id != ?
             ORDER BY g.created_at ASC LIMIT ?`,
      )
      .all(
        params.accountId,
        params.identityId,
        now,
        params.granterDeviceId,
        TEA_DEVICE_GRANT_MAX_PENDING_PER_ACCOUNT,
      ) as unknown as Array<GrantRow & { requester_device_name: string | null }>;
    return {
      grants: rows.map((r) => ({
        requestId: r.request_id,
        accountId: r.account_id,
        identityId: r.identity_id,
        requesterDeviceId: r.requester_device_id,
        ...(r.requester_device_name?.trim() ? { requesterDeviceName: r.requester_device_name.trim() } : {}),
        requesterDhPublicKey: r.requester_dh_public_key,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
      })),
    };
  }

  fulfillGrant(params: {
    requestId: string;
    granterDeviceId: string;
    granterAccountId: string;
    granterIdentityId: string;
    granterSignPublicKey: string;
    envelope: unknown;
    now?: number;
  }): { requestId: string; requesterDeviceId: string; envelope: TeaDeviceKeyGrantEnvelope } {
    if (!REQUEST_ID_RE.test(params.requestId)) {
      throw new TeaHttpError(400, "invalid_request_id", "无效的授钥请求 ID");
    }
    assertNoForbiddenSecrets(params.envelope);
    const cleanEnvelope = sanitizeGrantEnvelopeWhitelist(params.envelope);
    const serialized = cleanEnvelope ? JSON.stringify(cleanEnvelope) : "";
    if (!cleanEnvelope || Buffer.byteLength(serialized, "utf8") > TEA_DEVICE_GRANT_MAX_ENVELOPE_BYTES) {
      throw new TeaHttpError(400, "invalid_grant_envelope", "授钥密文包格式无效或超出大小限制");
    }
    const now = params.now ?? Date.now();
    return this.runInTx(() => {
      const row = this.db
        .prepare("SELECT * FROM tea_device_grants WHERE request_id = ?")
        .get(params.requestId) as GrantRow | undefined;
      if (!row) throw new TeaHttpError(404, "grant_not_found", "未找到对应的设备授钥请求");
      if (row.expires_at <= now) {
        this.db.prepare("DELETE FROM tea_device_grants WHERE request_id = ?").run(params.requestId);
        throw new TeaHttpError(410, "grant_expired", "设备授钥请求已过期");
      }
      if (row.requester_device_id === params.granterDeviceId) {
        throw new TeaHttpError(403, "self_grant_forbidden", "禁止发起设备向自身授钥");
      }
      if (row.account_id !== params.granterAccountId || row.identity_id !== params.granterIdentityId) {
        throw new TeaHttpError(403, "grant_account_mismatch", "当前设备无权为该账号或身份授钥");
      }
      if (row.status !== "pending") {
        throw new TeaHttpError(409, "grant_already_fulfilled", "该授钥请求已被处理");
      }
      const sigOk = verifyTeaDeviceKeyGrantSignature({
        requestId: row.request_id,
        accountId: row.account_id,
        requesterDeviceId: row.requester_device_id,
        requesterDhPublicKey: row.requester_dh_public_key,
        expectedGranterIdentityId: row.identity_id,
        expectedGranterSignPublicKey: params.granterSignPublicKey,
        envelope: cleanEnvelope,
      });
      if (!sigOk) {
        throw new TeaHttpError(400, "invalid_grant_signature", "授钥密文包 Ed25519 签名或绑定字段校验失败");
      }
      const updated = this.db
        .prepare(
          `UPDATE tea_device_grants
           SET status = 'fulfilled', granter_device_id = ?, envelope_json = ?, fulfilled_at = ?
           WHERE request_id = ? AND status = 'pending'`,
        )
        .run(params.granterDeviceId, serialized, now, params.requestId);
      if (Number(updated.changes) === 0) {
        throw new TeaHttpError(409, "grant_already_fulfilled", "该授钥请求已被处理");
      }
      return { requestId: row.request_id, requesterDeviceId: row.requester_device_id, envelope: cleanEnvelope };
    });
  }

  consumeOrPollGrant(params: {
    requestId: string;
    requesterDeviceId: string;
    now?: number;
  }): TeaDeviceGrantStatusResponse {
    if (!REQUEST_ID_RE.test(params.requestId)) {
      throw new TeaHttpError(400, "invalid_request_id", "无效的授钥请求 ID");
    }
    const now = params.now ?? Date.now();
    return this.runInTx(() => {
      const row = this.db
        .prepare("SELECT * FROM tea_device_grants WHERE request_id = ?")
        .get(params.requestId) as GrantRow | undefined;
      if (!row) throw new TeaHttpError(404, "grant_not_found", "未找到对应的设备授钥请求");
      if (row.requester_device_id !== params.requesterDeviceId) {
        throw new TeaHttpError(403, "grant_requester_mismatch", "仅请求发起设备可读取该授钥结果");
      }
      if (row.expires_at <= now) {
        this.db.prepare("DELETE FROM tea_device_grants WHERE request_id = ?").run(params.requestId);
        throw new TeaHttpError(410, "grant_expired", "设备授钥请求已过期");
      }
      if (row.status === "consumed") {
        throw new TeaHttpError(410, "grant_already_consumed", "该授钥密文已被单次取走，禁止重放");
      }
      if (row.status === "pending") {
        return { requestId: row.request_id, status: "pending", expiresAt: row.expires_at };
      }
      if (row.status === "fulfilled" && row.envelope_json) {
        const envelope = JSON.parse(row.envelope_json) as TeaDeviceKeyGrantEnvelope;
        // Single-use consume: immediately wipe ciphertext from SQLite!
        this.db
          .prepare("UPDATE tea_device_grants SET status = 'consumed', envelope_json = NULL, consumed_at = ? WHERE request_id = ?")
          .run(now, params.requestId);
        return { requestId: row.request_id, status: "fulfilled", expiresAt: row.expires_at, envelope };
      }
      throw new TeaHttpError(410, "grant_already_consumed", "该授钥密文已失效");
    });
  }
}

export async function handleTeaDeviceGrantHttp(params: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  auth: Device;
  grants: TeaDeviceGrantStore;
  requireBoundIdentity: (deviceId: string) => { accountId: string; identityId: string; signPublicKey: string };
  onlineViewerDeviceIds: () => ReadonlySet<string>;
  sendToViewerDevices: (deviceIds: readonly string[], frame: ServerFrame) => void;
  readJson: (req: IncomingMessage, maxBytes: number) => Promise<Record<string, unknown> | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}): Promise<boolean> {
  const { req, res, path, auth, grants, readJson, sendJson } = params;
  if (path === "/v1/tea/device-grants/request" && req.method === "POST") {
    const body = (await readJson(req, 16 * 1024)) ?? {};
    assertNoForbiddenSecrets(body);
    const out = grants.requestGrant({
      requesterDeviceId: auth.id,
      requesterDeviceName: auth.name,
      accountId: typeof body.accountId === "string" ? body.accountId : undefined,
      requesterDhPublicKey: body.requesterDhPublicKey,
      ttlMs: body.ttlMs,
      onlineViewerDeviceIds: params.onlineViewerDeviceIds(),
    });
    if (out.notifyDevices.length > 0) {
      params.sendToViewerDevices(out.notifyDevices, {
        type: "tea_event",
        event: { kind: "device_key_grant_requested", grant: out.grant },
      });
    }
    sendJson(res, 200, out.response);
    return true;
  }
  if (path === "/v1/tea/device-grants/pending" && req.method === "GET") {
    const caller = params.requireBoundIdentity(auth.id);
    sendJson(res, 200, grants.listPendingForGranter({
      granterDeviceId: auth.id,
      accountId: caller.accountId,
      identityId: caller.identityId,
    }));
    return true;
  }
  const fulfillMatch = /^\/v1\/tea\/device-grants\/([A-Za-z0-9_-]{12,72})\/fulfill$/.exec(path);
  if (fulfillMatch && req.method === "POST") {
    const caller = params.requireBoundIdentity(auth.id);
    const body = (await readJson(req, 32 * 1024)) ?? {};
    assertNoForbiddenSecrets(body);
    const out = grants.fulfillGrant({
      requestId: fulfillMatch[1]!,
      granterDeviceId: auth.id,
      granterAccountId: caller.accountId,
      granterIdentityId: caller.identityId,
      granterSignPublicKey: caller.signPublicKey,
      envelope: body.envelope,
    });
    params.sendToViewerDevices([out.requesterDeviceId], {
      type: "tea_event",
      event: { kind: "device_key_grant_fulfilled", requestId: out.requestId, envelope: out.envelope },
    });
    sendJson(res, 200, { ok: true, requestId: out.requestId });
    return true;
  }
  const statusMatch = /^\/v1\/tea\/device-grants\/([A-Za-z0-9_-]{12,72})$/.exec(path);
  if (statusMatch && req.method === "GET") {
    sendJson(res, 200, grants.consumeOrPollGrant({
      requestId: statusMatch[1]!,
      requesterDeviceId: auth.id,
    }));
    return true;
  }
  return false;
}
