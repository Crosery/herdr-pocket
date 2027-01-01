/**
 * SQLite persistence store for Atmamis 5-tier Asset Sharing Authorization.
 *
 * Uses existing Node 24 `node:sqlite` (`DatabaseSync`) with exactly 4 lightweight tables:
 * 1. `share_grants` — Cedar permit/forbid rules + metadata + TTL + revoked timestamp
 * 2. `share_revocation_epochs` — monotonic per-owner epoch for O(1) instant revocation
 * 3. `share_key_envelopes` — opaque X25519+Ed25519 wrapped per-node DEKs (zero plaintext keys!)
 * 4. `share_audit_log` — append-only authorization, exclusion, revoke, and rotation log
 */
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  REDACTION_PROFILE_FIELDS,
  SHARE_FORBIDDEN_PLAINTEXT_FIELDS,
  SHARE_MAX_ENVELOPE_BYTES,
  SHARE_ROLE_ACTIONS,
  bytesToBase64Url,
  isAssetUriDescendantOrEqual,
  parseAssetUri,
  parseSharePrincipal,
  type AssetUri,
  type CaslRawRule,
  type RedactionProfile,
  type ShareAction,
  type ShareAuditEntry,
  type ShareEffect,
  type ShareExplainResult,
  type ShareGrant,
  type ShareKeyEnvelope,
  type SharePrincipalUri,
  type ShareRole,
} from "@herdr-pocket/protocol";
import {
  buildGrantCedarPolicy,
  compileCaslRules,
  evaluateCedarDecision,
  validateCedarPolicies,
} from "./cedarPdp.ts";

interface GrantRow {
  grant_id: string;
  owner_principal: string;
  grantee_principal: string;
  effect: string;
  resource_uri: string;
  actions_json: string;
  role: string | null;
  redaction_profile: string;
  min_revocation_epoch: number;
  expires_at_ms: number | null;
  cedar_policy_text: string;
  reason: string | null;
  created_at_ms: number;
  revoked_at_ms: number | null;
}

interface AuditRow {
  seq: number;
  ts_ms: number;
  actor_principal: string;
  event_kind: string;
  grant_id: string | null;
  resource_uri: string;
  cedar_policy_ids_json: string;
  decision: string;
  detail: string | null;
}

const FORBIDDEN_FIELDS = new Set<string>(SHARE_FORBIDDEN_PLAINTEXT_FIELDS);
const MAX_SCAN_DEPTH = 12;
const MAX_SCAN_NODES = 512;

export class ShareAuthzError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ShareAuthzError";
    this.status = status;
    this.code = code;
  }
}

function assertZeroKnowledgePayload(root: unknown): void {
  if (!root || typeof root !== "object") return;
  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.depth > MAX_SCAN_DEPTH || ++visited > MAX_SCAN_NODES) {
      throw new ShareAuthzError(400, "payload_too_complex", "分享密钥信封结构过于复杂，已拒绝");
    }
    if (!cur.node || typeof cur.node !== "object") continue;
    if (Array.isArray(cur.node)) {
      for (const item of cur.node) {
        if (item && typeof item === "object") stack.push({ node: item, depth: cur.depth + 1 });
      }
      continue;
    }
    for (const [k, v] of Object.entries(cur.node as Record<string, unknown>)) {
      if (FORBIDDEN_FIELDS.has(k)) {
        throw new ShareAuthzError(400, "forbidden_plaintext_key", `零知识中继禁止提交明文字段: ${k}`);
      }
      if (v && typeof v === "object") stack.push({ node: v, depth: cur.depth + 1 });
    }
  }
}

function whitelistKeyEnvelope(raw: unknown): ShareKeyEnvelope {
  assertZeroKnowledgePayload(raw);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ShareAuthzError(400, "invalid_envelope", "无效的加密密钥信封");
  }
  const s = raw as Record<string, unknown>;
  if (
    s.version !== 1 ||
    typeof s.grantId !== "string" ||
    typeof s.resourceUri !== "string" ||
    typeof s.keyEpoch !== "number" ||
    !Number.isInteger(s.keyEpoch) ||
    s.keyEpoch < 1 ||
    typeof s.granteeDeviceId !== "string" ||
    typeof s.granteeDhPublicKey !== "string" ||
    typeof s.granterSignPublicKey !== "string" ||
    typeof s.ephemeralDhPublicKey !== "string" ||
    typeof s.nonce !== "string" ||
    typeof s.ciphertext !== "string" ||
    typeof s.aad !== "string" ||
    typeof s.signature !== "string"
  ) {
    throw new ShareAuthzError(400, "invalid_envelope", "加密密钥信封字段缺失或类型非法");
  }
  const parsedUri = parseAssetUri(s.resourceUri).uri;
  const clean: ShareKeyEnvelope = {
    version: 1,
    grantId: s.grantId,
    resourceUri: parsedUri,
    keyEpoch: s.keyEpoch,
    granteeDeviceId: s.granteeDeviceId,
    granteeDhPublicKey: s.granteeDhPublicKey,
    granterSignPublicKey: s.granterSignPublicKey,
    ephemeralDhPublicKey: s.ephemeralDhPublicKey,
    nonce: s.nonce,
    ciphertext: s.ciphertext,
    aad: s.aad,
    signature: s.signature,
  };
  if (Buffer.byteLength(JSON.stringify(clean), "utf8") > SHARE_MAX_ENVELOPE_BYTES) {
    throw new ShareAuthzError(400, "envelope_too_large", "加密密钥信封超出大小限制");
  }
  return clean;
}

function rowToGrant(row: GrantRow): ShareGrant {
  return {
    grantId: row.grant_id,
    ownerPrincipal: row.owner_principal as SharePrincipalUri,
    granteePrincipal: row.grantee_principal as SharePrincipalUri,
    effect: row.effect === "forbid" ? "forbid" : "permit",
    resourceUri: row.resource_uri as AssetUri,
    actions: JSON.parse(row.actions_json) as ShareAction[],
    ...(row.role ? { role: row.role as ShareRole } : {}),
    redactionProfile: row.redaction_profile as RedactionProfile,
    minRevocationEpoch: row.min_revocation_epoch,
    expiresAtMs: row.expires_at_ms,
    cedarPolicyText: row.cedar_policy_text,
    ...(row.reason ? { reason: row.reason } : {}),
    createdAtMs: row.created_at_ms,
    revokedAtMs: row.revoked_at_ms,
  };
}

function newGrantId(effect: ShareEffect): string {
  const prefix = effect === "forbid" ? "shf_" : "shg_";
  return `${prefix}${bytesToBase64Url(randomBytes(9))}`;
}

export class ShareAuthzStore {
  private readonly db: DatabaseSync;
  private readonly runInTx: <T>(fn: () => T) => T;

  constructor(db: DatabaseSync, runInTx?: <T>(fn: () => T) => T) {
    this.db = db;
    this.runInTx =
      runInTx ??
      ((fn) => {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const out = fn();
          this.db.exec("COMMIT");
          return out;
        } catch (err) {
          this.db.exec("ROLLBACK");
          throw err;
        }
      });
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS share_grants (
        grant_id TEXT PRIMARY KEY,
        owner_principal TEXT NOT NULL,
        grantee_principal TEXT NOT NULL,
        effect TEXT NOT NULL CHECK (effect IN ('permit', 'forbid')),
        resource_uri TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        role TEXT,
        redaction_profile TEXT NOT NULL,
        min_revocation_epoch INTEGER NOT NULL DEFAULT 1,
        expires_at_ms INTEGER,
        cedar_policy_text TEXT NOT NULL,
        reason TEXT,
        created_at_ms INTEGER NOT NULL,
        revoked_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_share_grants_owner_peer
        ON share_grants (owner_principal, grantee_principal, revoked_at_ms);
      CREATE INDEX IF NOT EXISTS idx_share_grants_grantee
        ON share_grants (grantee_principal, revoked_at_ms);

      CREATE TABLE IF NOT EXISTS share_revocation_epochs (
        owner_principal TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL DEFAULT 1,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS share_key_envelopes (
        grant_id TEXT NOT NULL,
        resource_uri TEXT NOT NULL,
        key_epoch INTEGER NOT NULL,
        grantee_device_id TEXT NOT NULL,
        wrapped_dek_envelope_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (grant_id, resource_uri, key_epoch, grantee_device_id)
      );
      CREATE INDEX IF NOT EXISTS idx_share_envelopes_resource
        ON share_key_envelopes (resource_uri, grantee_device_id, key_epoch);

      CREATE TABLE IF NOT EXISTS share_audit_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL,
        actor_principal TEXT NOT NULL,
        event_kind TEXT NOT NULL,
        grant_id TEXT,
        resource_uri TEXT NOT NULL,
        cedar_policy_ids_json TEXT NOT NULL,
        decision TEXT NOT NULL,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_share_audit_ts ON share_audit_log (ts_ms DESC);
    `);
  }

  getRevocationEpoch(ownerPrincipal: SharePrincipalUri | string): number {
    const row = this.db
      .prepare("SELECT epoch FROM share_revocation_epochs WHERE owner_principal = ?")
      .get(ownerPrincipal) as { epoch: number } | undefined;
    return row ? Number(row.epoch) : 1;
  }

  private ensureRevocationEpoch(ownerPrincipal: SharePrincipalUri, nowMs: number): number {
    const existing = this.db
      .prepare("SELECT epoch FROM share_revocation_epochs WHERE owner_principal = ?")
      .get(ownerPrincipal) as { epoch: number } | undefined;
    if (existing) return Number(existing.epoch);
    this.db
      .prepare("INSERT INTO share_revocation_epochs (owner_principal, epoch, updated_at_ms) VALUES (?, 1, ?)")
      .run(ownerPrincipal, nowMs);
    return 1;
  }

  private bumpRevocationEpoch(ownerPrincipal: SharePrincipalUri, nowMs: number): number {
    const next = this.ensureRevocationEpoch(ownerPrincipal, nowMs) + 1;
    this.db
      .prepare("UPDATE share_revocation_epochs SET epoch = ?, updated_at_ms = ? WHERE owner_principal = ?")
      .run(next, nowMs, ownerPrincipal);
    return next;
  }

  appendAudit(entry: {
    readonly actorPrincipal: SharePrincipalUri;
    readonly eventKind: ShareAuditEntry["eventKind"];
    readonly grantId: string | null;
    readonly resourceUri: AssetUri;
    readonly cedarPolicyIds: readonly string[];
    readonly decision: ShareAuditEntry["decision"];
    readonly detail?: string;
    readonly tsMs?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO share_audit_log
         (ts_ms, actor_principal, event_kind, grant_id, resource_uri, cedar_policy_ids_json, decision, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.tsMs ?? Date.now(),
        entry.actorPrincipal,
        entry.eventKind,
        entry.grantId,
        entry.resourceUri,
        JSON.stringify(entry.cedarPolicyIds),
        entry.decision,
        entry.detail ?? null,
      );
  }

  /** Creates a Cedar-validated permit grant plus optional child `forbid` exclusions atomically. */
  createGrant(params: {
    readonly ownerPrincipal: string;
    readonly granteePrincipal: string;
    readonly resourceUri: string;
    readonly role: ShareRole;
    readonly redactionProfile: RedactionProfile;
    readonly expiresAtMs?: number | null;
    readonly excludeUris?: readonly string[];
    readonly reason?: string;
    readonly nowMs?: number;
  }): { readonly grant: ShareGrant; readonly exclusions: readonly ShareGrant[]; readonly revocationEpoch: number } {
    const owner = parseSharePrincipal(params.ownerPrincipal).uri;
    const grantee = parseSharePrincipal(params.granteePrincipal).uri;
    const resourceUri = parseAssetUri(params.resourceUri).uri;
    const actions = SHARE_ROLE_ACTIONS[params.role];
    const nowMs = params.nowMs ?? Date.now();
    const expiresAtMs = params.expiresAtMs ?? null;
    const excludes = (params.excludeUris ?? []).map((u) => parseAssetUri(u).uri);

    for (const ex of excludes) {
      if (!isAssetUriDescendantOrEqual(ex, resourceUri)) {
        throw new ShareAuthzError(400, "exclude_outside_scope", `排除节点必须位于授权资源子树内: ${ex}`);
      }
    }

    return this.runInTx(() => {
      const epoch = this.ensureRevocationEpoch(owner, nowMs);
      const grantId = newGrantId("permit");
      const policyText = buildGrantCedarPolicy({
        grantId,
        granteePrincipal: grantee,
        effect: "permit",
        resourceUri,
        actions,
        minRevocationEpoch: epoch,
        expiresAtMs,
      });

      const policyMap: Record<string, string> = { [grantId]: policyText };
      const exDrafts: Array<{ id: string; uri: AssetUri; policy: string }> = [];
      for (const exUri of excludes) {
        const exId = newGrantId("forbid");
        const exPolicy = buildGrantCedarPolicy({
          grantId: exId,
          granteePrincipal: grantee,
          effect: "forbid",
          resourceUri: exUri,
          actions,
          minRevocationEpoch: epoch,
          expiresAtMs: null,
        });
        policyMap[exId] = exPolicy;
        exDrafts.push({ id: exId, uri: exUri, policy: exPolicy });
      }

      const validation = validateCedarPolicies(policyMap);
      if (!validation.ok) {
        throw new ShareAuthzError(400, "cedar_validation_failed", validation.errors.join("; "));
      }

      const insert = this.db.prepare(
        `INSERT INTO share_grants
         (grant_id, owner_principal, grantee_principal, effect, resource_uri, actions_json, role,
          redaction_profile, min_revocation_epoch, expires_at_ms, cedar_policy_text, reason, created_at_ms, revoked_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      );

      insert.run(
        grantId, owner, grantee, "permit", resourceUri, JSON.stringify(actions), params.role,
        params.redactionProfile, epoch, expiresAtMs, policyText, params.reason ?? null, nowMs,
      );
      const grant: ShareGrant = {
        grantId, ownerPrincipal: owner, granteePrincipal: grantee, effect: "permit", resourceUri,
        actions, role: params.role, redactionProfile: params.redactionProfile, minRevocationEpoch: epoch,
        expiresAtMs, cedarPolicyText: policyText, ...(params.reason ? { reason: params.reason } : {}),
        createdAtMs: nowMs, revokedAtMs: null,
      };
      this.appendAudit({
        actorPrincipal: owner, eventKind: "grant", grantId, resourceUri,
        cedarPolicyIds: [grantId], decision: "APPLIED",
        detail: `to=${grantee} role=${params.role} redact=${params.redactionProfile}`, tsMs: nowMs,
      });

      const exclusions: ShareGrant[] = [];
      for (const ex of exDrafts) {
        insert.run(
          ex.id, owner, grantee, "forbid", ex.uri, JSON.stringify(actions), null,
          "metadata_only", epoch, null, ex.policy, "excluded_by_grant", nowMs,
        );
        exclusions.push({
          grantId: ex.id, ownerPrincipal: owner, granteePrincipal: grantee, effect: "forbid",
          resourceUri: ex.uri, actions, redactionProfile: "metadata_only", minRevocationEpoch: epoch,
          expiresAtMs: null, cedarPolicyText: ex.policy, reason: "excluded_by_grant",
          createdAtMs: nowMs, revokedAtMs: null,
        });
        this.appendAudit({
          actorPrincipal: owner, eventKind: "deny", grantId: ex.id, resourceUri: ex.uri,
          cedarPolicyIds: [ex.id], decision: "DENY", detail: `to=${grantee} excluded_by_grant`, tsMs: nowMs,
        });
      }

      return { grant, exclusions, revocationEpoch: epoch };
    });
  }

  /** Appends an explicit Cedar `forbid` rule that mathematically overrides any parent `permit`. */
  createDeny(params: {
    readonly ownerPrincipal: string;
    readonly granteePrincipal: string;
    readonly resourceUri: string;
    readonly reason?: string;
    readonly rotateKeys?: boolean;
    readonly nowMs?: number;
  }): { readonly denyGrant: ShareGrant; readonly revocationEpoch: number; readonly invalidatedEnvelopes: number } {
    const owner = parseSharePrincipal(params.ownerPrincipal).uri;
    const grantee = parseSharePrincipal(params.granteePrincipal).uri;
    const resourceUri = parseAssetUri(params.resourceUri).uri;
    const nowMs = params.nowMs ?? Date.now();

    return this.runInTx(() => {
      const epoch = params.rotateKeys
        ? this.bumpRevocationEpoch(owner, nowMs)
        : this.ensureRevocationEpoch(owner, nowMs);
      const grantId = newGrantId("forbid");
      const policyText = buildGrantCedarPolicy({
        grantId, granteePrincipal: grantee, effect: "forbid", resourceUri,
        actions: SHARE_ROLE_ACTIONS.operate, minRevocationEpoch: epoch, expiresAtMs: null,
      });
      const validation = validateCedarPolicies({ [grantId]: policyText });
      if (!validation.ok) {
        throw new ShareAuthzError(400, "cedar_validation_failed", validation.errors.join("; "));
      }
      this.db
        .prepare(
          `INSERT INTO share_grants
           (grant_id, owner_principal, grantee_principal, effect, resource_uri, actions_json, role,
            redaction_profile, min_revocation_epoch, expires_at_ms, cedar_policy_text, reason, created_at_ms, revoked_at_ms)
           VALUES (?, ?, ?, 'forbid', ?, ?, NULL, 'metadata_only', ?, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          grantId, owner, grantee, resourceUri, JSON.stringify(SHARE_ROLE_ACTIONS.operate),
          epoch, policyText, params.reason ?? "explicit_deny", nowMs,
        );

      // Remove any wrapped envelopes at or beneath the denied subtree.
      const envRows = this.db
        .prepare("SELECT rowid, resource_uri FROM share_key_envelopes")
        .all() as Array<{ rowid: number; resource_uri: string }>;
      let invalidated = 0;
      const del = this.db.prepare("DELETE FROM share_key_envelopes WHERE rowid = ?");
      for (const r of envRows) {
        if (isAssetUriDescendantOrEqual(r.resource_uri, resourceUri)) {
          del.run(r.rowid);
          invalidated += 1;
        }
      }

      this.appendAudit({
        actorPrincipal: owner, eventKind: "deny", grantId, resourceUri,
        cedarPolicyIds: [grantId], decision: "DENY",
        detail: params.reason ?? `to=${grantee}`, tsMs: nowMs,
      });

      const denyGrant: ShareGrant = {
        grantId, ownerPrincipal: owner, granteePrincipal: grantee, effect: "forbid",
        resourceUri, actions: SHARE_ROLE_ACTIONS.operate, redactionProfile: "metadata_only",
        minRevocationEpoch: epoch, expiresAtMs: null, cedarPolicyText: policyText,
        reason: params.reason ?? "explicit_deny", createdAtMs: nowMs, revokedAtMs: null,
      };
      return { denyGrant, revocationEpoch: epoch, invalidatedEnvelopes: invalidated };
    });
  }

  /**
   * Two-step atomic instant revocation:
   * marks grant revoked, increments `revocation_epoch` for O(1) cutover,
   * deletes stale key envelopes, and returns rotated resource URIs.
   */
  revokeGrant(params: {
    readonly grantId: string;
    readonly actorPrincipal: string;
    readonly rotateKeys?: boolean;
    readonly nowMs?: number;
  }): {
    readonly grant: ShareGrant;
    readonly revocationEpoch: number;
    readonly rotatedResources: readonly AssetUri[];
    readonly deletedEnvelopes: number;
  } {
    const actor = parseSharePrincipal(params.actorPrincipal).uri;
    const nowMs = params.nowMs ?? Date.now();
    return this.runInTx(() => {
      const row = this.db
        .prepare("SELECT * FROM share_grants WHERE grant_id = ?")
        .get(params.grantId) as GrantRow | undefined;
      if (!row) {
        throw new ShareAuthzError(404, "grant_not_found", `未找到授权记录: ${params.grantId}`);
      }
      if (row.owner_principal !== actor) {
        throw new ShareAuthzError(403, "not_grant_owner", "仅资产拥有者可撤销此授权");
      }
      if (row.revoked_at_ms === null) {
        this.db.prepare("UPDATE share_grants SET revoked_at_ms = ? WHERE grant_id = ?").run(nowMs, params.grantId);
      }
      const nextEpoch = this.bumpRevocationEpoch(actor, nowMs);

      // Collect wrapped resources before deleting so callers can rotate their DEK_node immediately.
      const resRows = this.db
        .prepare("SELECT DISTINCT resource_uri FROM share_key_envelopes WHERE grant_id = ?")
        .all(params.grantId) as Array<{ resource_uri: string }>;
      const rotated = new Set<AssetUri>([row.resource_uri as AssetUri]);
      for (const r of resRows) rotated.add(r.resource_uri as AssetUri);
      const deleted = Number(
        this.db.prepare("DELETE FROM share_key_envelopes WHERE grant_id = ?").run(params.grantId).changes,
      );

      this.appendAudit({
        actorPrincipal: actor, eventKind: "revoke", grantId: params.grantId,
        resourceUri: row.resource_uri as AssetUri, cedarPolicyIds: [params.grantId],
        decision: "APPLIED", detail: `epoch=${nextEpoch} rotateKeys=${params.rotateKeys !== false}`, tsMs: nowMs,
      });
      if (params.rotateKeys !== false) {
        this.appendAudit({
          actorPrincipal: actor, eventKind: "rotate_keys", grantId: params.grantId,
          resourceUri: row.resource_uri as AssetUri, cedarPolicyIds: [params.grantId],
          decision: "APPLIED", detail: `rotated=${rotated.size} epoch=${nextEpoch}`, tsMs: nowMs,
        });
      }

      return {
        grant: { ...rowToGrant(row), revokedAtMs: row.revoked_at_ms ?? nowMs },
        revocationEpoch: nextEpoch,
        rotatedResources: [...rotated],
        deletedEnvelopes: deleted,
      };
    });
  }

  /** Lists grants filtered by owner/grantee direction, peer principal, and active status. */
  listGrants(filter?: {
    readonly principal?: string;
    readonly direction?: "in" | "out" | "all";
    readonly peer?: string;
    readonly activeOnly?: boolean;
  }): ShareGrant[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    const dir = filter?.direction ?? "all";
    if (filter?.principal) {
      if (dir === "out") {
        clauses.push("owner_principal = ?");
        args.push(filter.principal);
      } else if (dir === "in") {
        clauses.push("grantee_principal = ?");
        args.push(filter.principal);
      } else {
        clauses.push("(owner_principal = ? OR grantee_principal = ?)");
        args.push(filter.principal, filter.principal);
      }
    }
    if (filter?.peer) {
      clauses.push("(owner_principal = ? OR grantee_principal = ?)");
      args.push(filter.peer, filter.peer);
    }
    if (filter?.activeOnly) {
      clauses.push("revoked_at_ms IS NULL");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM share_grants ${where} ORDER BY created_at_ms DESC`)
      .all(...args) as unknown as GrantRow[];
    return rows.map(rowToGrant);
  }

  /** Stores an opaque X25519+Ed25519 wrapped per-node DEK envelope after zero-knowledge checks. */
  storeKeyEnvelope(rawEnvelope: unknown, nowMs: number = Date.now()): ShareKeyEnvelope {
    const clean = whitelistKeyEnvelope(rawEnvelope);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO share_key_envelopes
         (grant_id, resource_uri, key_epoch, grantee_device_id, wrapped_dek_envelope_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(clean.grantId, clean.resourceUri, clean.keyEpoch, clean.granteeDeviceId, JSON.stringify(clean), nowMs);
    return clean;
  }

  getLatestKeyEpoch(resourceUri: AssetUri | string): number {
    const row = this.db
      .prepare("SELECT MAX(key_epoch) AS ep FROM share_key_envelopes WHERE resource_uri = ?")
      .get(resourceUri) as { ep: number | null } | undefined;
    return Number(row?.ep ?? 1);
  }

  listEnvelopesForDevice(granteeDeviceId: string, resourceUri?: string): ShareKeyEnvelope[] {
    const rows = resourceUri
      ? (this.db
          .prepare("SELECT wrapped_dek_envelope_json FROM share_key_envelopes WHERE grantee_device_id = ? AND resource_uri = ? ORDER BY key_epoch DESC")
          .all(granteeDeviceId, resourceUri) as Array<{ wrapped_dek_envelope_json: string }>)
      : (this.db
          .prepare("SELECT wrapped_dek_envelope_json FROM share_key_envelopes WHERE grantee_device_id = ? ORDER BY key_epoch DESC")
          .all(granteeDeviceId) as Array<{ wrapped_dek_envelope_json: string }>);
    return rows.map((r) => JSON.parse(r.wrapped_dek_envelope_json) as ShareKeyEnvelope);
  }

  /** Calls Cedar PDP to explain a decision, matched policies, redaction mask, and CASL rules. */
  explain(params: {
    readonly resourceUri: string;
    readonly principal: string;
    readonly action?: ShareAction;
    readonly nowMs?: number;
    readonly extraAssetUris?: readonly string[];
  }): ShareExplainResult {
    const resourceUri = parseAssetUri(params.resourceUri).uri;
    const principal = parseSharePrincipal(params.principal).uri;
    const action: ShareAction = params.action ?? "agent.observe";
    const activeGrants = this.listGrants({ activeOnly: true });
    // Compute the owner epoch matching grants covering this resource; default 1.
    const matchingOwner = activeGrants.find((g) => isAssetUriDescendantOrEqual(resourceUri, g.resourceUri))?.ownerPrincipal;
    const revocationEpoch = matchingOwner ? this.getRevocationEpoch(matchingOwner) : 1;
    const outcome = evaluateCedarDecision({
      grants: activeGrants,
      principal,
      action,
      resourceUri,
      currentRevocationEpoch: revocationEpoch,
      nowMs: params.nowMs,
      extraAssetUris: params.extraAssetUris,
    });
    const fieldSpec = REDACTION_PROFILE_FIELDS[outcome.redactionProfile];
    const caslRules = compileCaslRules([{ resourceUri, action, outcome }]);
    return {
      decision: outcome.decision,
      resourceUri,
      principal,
      action,
      matchedPolicyIds: outcome.matchedPolicyIds,
      inheritedFromUri: outcome.inheritedFromUri,
      blockedByUri: outcome.blockedByUri,
      redactionProfile: outcome.redactionProfile,
      revocationEpoch,
      keyEpoch: this.getLatestKeyEpoch(resourceUri),
      allowedFields: fieldSpec.allowed,
      deniedFields: fieldSpec.denied,
      caslRules,
      expiresAtMs: outcome.expiresAtMs,
    };
  }

  /** Compiles a batch CASL `RawRule[]` snapshot across all requested resource URIs for a grantee. */
  compileCaslSnapshot(params: {
    readonly principal: string;
    readonly resourceUris: readonly string[];
    readonly actions?: readonly ShareAction[];
    readonly nowMs?: number;
  }): { readonly principal: SharePrincipalUri; readonly rules: readonly CaslRawRule[]; readonly revocationEpoch: number } {
    const principal = parseSharePrincipal(params.principal).uri;
    const actions = params.actions ?? SHARE_ROLE_ACTIONS.operate;
    const activeGrants = this.listGrants({ activeOnly: true });
    const owners = new Set(activeGrants.map((g) => g.ownerPrincipal));
    let maxEpoch = 1;
    for (const o of owners) maxEpoch = Math.max(maxEpoch, this.getRevocationEpoch(o));

    const evaluations: Array<{ resourceUri: AssetUri; action: ShareAction; outcome: ReturnType<typeof evaluateCedarDecision> }> = [];
    for (const rawUri of params.resourceUris) {
      const resourceUri = parseAssetUri(rawUri).uri;
      const owner = activeGrants.find((g) => isAssetUriDescendantOrEqual(resourceUri, g.resourceUri))?.ownerPrincipal;
      const epoch = owner ? this.getRevocationEpoch(owner) : 1;
      for (const action of actions) {
        const outcome = evaluateCedarDecision({
          grants: activeGrants,
          principal,
          action,
          resourceUri,
          currentRevocationEpoch: epoch,
          nowMs: params.nowMs,
          extraAssetUris: params.resourceUris,
        });
        evaluations.push({ resourceUri, action, outcome });
      }
    }
    return { principal, rules: compileCaslRules(evaluations), revocationEpoch: maxEpoch };
  }

  queryAudit(filter?: {
    readonly sinceMs?: number;
    readonly grantId?: string;
    readonly peer?: string;
    readonly limit?: number;
  }): ShareAuditEntry[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.sinceMs !== undefined) {
      clauses.push("ts_ms >= ?");
      args.push(filter.sinceMs);
    }
    if (filter?.grantId) {
      clauses.push("grant_id = ?");
      args.push(filter.grantId);
    }
    if (filter?.peer) {
      clauses.push("(actor_principal = ? OR detail LIKE ?)");
      args.push(filter.peer, `%${filter.peer}%`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, Math.floor(filter?.limit ?? 50)));
    args.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM share_audit_log ${where} ORDER BY seq DESC LIMIT ?`)
      .all(...args) as unknown as AuditRow[];
    return rows.map((r) => ({
      seq: Number(r.seq),
      tsMs: Number(r.ts_ms),
      actorPrincipal: r.actor_principal as SharePrincipalUri,
      eventKind: r.event_kind as ShareAuditEntry["eventKind"],
      grantId: r.grant_id,
      resourceUri: r.resource_uri as AssetUri,
      cedarPolicyIds: JSON.parse(r.cedar_policy_ids_json) as string[],
      decision: r.decision as ShareAuditEntry["decision"],
      ...(r.detail ? { detail: r.detail } : {}),
    }));
  }
}
