/**
 * Local `node:sqlite` store for `hostd` & `atma share` CLI.
 *
 * Uses the exact same 4 tables as Relay (`share_grants`, `share_revocation_epochs`,
 * `share_key_envelopes`, `share_audit_log`) so `atma share` works deterministically
 * both locally and alongside a Relay server.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  REDACTION_PROFILE_FIELDS,
  SHARE_ROLE_ACTIONS,
  bytesToBase64Url,
  isAssetUriDescendantOrEqual,
  parseAssetUri,
  parseSharePrincipal,
  type AssetUri,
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
  buildHostGrantCedarPolicy,
  evaluateHostCedarDecision,
  validateHostCedarPolicies,
} from "./cedarGuard.ts";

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

function newId(effect: ShareEffect): string {
  return `${effect === "forbid" ? "shf_" : "shg_"}${bytesToBase64Url(randomBytes(9))}`;
}

function rowToGrant(r: GrantRow): ShareGrant {
  return {
    grantId: r.grant_id,
    ownerPrincipal: r.owner_principal as SharePrincipalUri,
    granteePrincipal: r.grantee_principal as SharePrincipalUri,
    effect: r.effect === "forbid" ? "forbid" : "permit",
    resourceUri: r.resource_uri as AssetUri,
    actions: JSON.parse(r.actions_json) as ShareAction[],
    ...(r.role ? { role: r.role as ShareRole } : {}),
    redactionProfile: r.redaction_profile as RedactionProfile,
    minRevocationEpoch: r.min_revocation_epoch,
    expiresAtMs: r.expires_at_ms,
    cedarPolicyText: r.cedar_policy_text,
    ...(r.reason ? { reason: r.reason } : {}),
    createdAtMs: r.created_at_ms,
    revokedAtMs: r.revoked_at_ms,
  };
}

export class HostShareStore {
  private readonly db: DatabaseSync;

  constructor(dbPathOrInstance: string | DatabaseSync) {
    if (typeof dbPathOrInstance === "string") {
      if (dbPathOrInstance !== ":memory:") {
        mkdirSync(dirname(dbPathOrInstance), { recursive: true });
      }
      this.db = new DatabaseSync(dbPathOrInstance);
    } else {
      this.db = dbPathOrInstance;
    }
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  private runInTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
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
    `);
  }

  getRevocationEpoch(owner: SharePrincipalUri | string): number {
    const row = this.db
      .prepare("SELECT epoch FROM share_revocation_epochs WHERE owner_principal = ?")
      .get(owner) as { epoch: number } | undefined;
    return row ? Number(row.epoch) : 1;
  }

  private ensureEpoch(owner: SharePrincipalUri, nowMs: number): number {
    const row = this.db
      .prepare("SELECT epoch FROM share_revocation_epochs WHERE owner_principal = ?")
      .get(owner) as { epoch: number } | undefined;
    if (row) return Number(row.epoch);
    this.db
      .prepare("INSERT INTO share_revocation_epochs (owner_principal, epoch, updated_at_ms) VALUES (?, 1, ?)")
      .run(owner, nowMs);
    return 1;
  }

  private bumpEpoch(owner: SharePrincipalUri, nowMs: number): number {
    const next = this.ensureEpoch(owner, nowMs) + 1;
    this.db
      .prepare("UPDATE share_revocation_epochs SET epoch = ?, updated_at_ms = ? WHERE owner_principal = ?")
      .run(next, nowMs, owner);
    return next;
  }

  private audit(entry: {
    actor: SharePrincipalUri;
    kind: ShareAuditEntry["eventKind"];
    grantId: string | null;
    uri: AssetUri;
    policyIds: readonly string[];
    decision: ShareAuditEntry["decision"];
    detail?: string;
    tsMs?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO share_audit_log
         (ts_ms, actor_principal, event_kind, grant_id, resource_uri, cedar_policy_ids_json, decision, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.tsMs ?? Date.now(),
        entry.actor,
        entry.kind,
        entry.grantId,
        entry.uri,
        JSON.stringify(entry.policyIds),
        entry.decision,
        entry.detail ?? null,
      );
  }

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
        throw new Error(`排除节点必须位于授权资源子树内: ${ex}`);
      }
    }

    return this.runInTx(() => {
      const epoch = this.ensureEpoch(owner, nowMs);
      const grantId = newId("permit");
      const policy = buildHostGrantCedarPolicy({
        grantId, granteePrincipal: grantee, effect: "permit", resourceUri,
        actions, minRevocationEpoch: epoch, expiresAtMs,
      });
      const policyMap: Record<string, string> = { [grantId]: policy };
      const exList: Array<{ id: string; uri: AssetUri; policy: string }> = [];
      for (const exUri of excludes) {
        const id = newId("forbid");
        const p = buildHostGrantCedarPolicy({
          grantId: id, granteePrincipal: grantee, effect: "forbid", resourceUri: exUri,
          actions, minRevocationEpoch: epoch, expiresAtMs: null,
        });
        policyMap[id] = p;
        exList.push({ id, uri: exUri, policy: p });
      }
      const check = validateHostCedarPolicies(policyMap);
      if (!check.ok) throw new Error(`Cedar 校验失败: ${check.errors.join("; ")}`);

      const ins = this.db.prepare(
        `INSERT INTO share_grants
         (grant_id, owner_principal, grantee_principal, effect, resource_uri, actions_json, role,
          redaction_profile, min_revocation_epoch, expires_at_ms, cedar_policy_text, reason, created_at_ms, revoked_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      );
      ins.run(
        grantId, owner, grantee, "permit", resourceUri, JSON.stringify(actions), params.role,
        params.redactionProfile, epoch, expiresAtMs, policy, params.reason ?? null, nowMs,
      );
      const grant: ShareGrant = {
        grantId, ownerPrincipal: owner, granteePrincipal: grantee, effect: "permit", resourceUri,
        actions, role: params.role, redactionProfile: params.redactionProfile, minRevocationEpoch: epoch,
        expiresAtMs, cedarPolicyText: policy, ...(params.reason ? { reason: params.reason } : {}),
        createdAtMs: nowMs, revokedAtMs: null,
      };
      this.audit({ actor: owner, kind: "grant", grantId, uri: resourceUri, policyIds: [grantId], decision: "APPLIED", detail: `to=${grantee} role=${params.role} redact=${params.redactionProfile}`, tsMs: nowMs });

      const exclusions: ShareGrant[] = [];
      for (const ex of exList) {
        ins.run(ex.id, owner, grantee, "forbid", ex.uri, JSON.stringify(actions), null, "metadata_only", epoch, null, ex.policy, "excluded_by_grant", nowMs);
        exclusions.push({
          grantId: ex.id, ownerPrincipal: owner, granteePrincipal: grantee, effect: "forbid", resourceUri: ex.uri,
          actions, redactionProfile: "metadata_only", minRevocationEpoch: epoch, expiresAtMs: null,
          cedarPolicyText: ex.policy, reason: "excluded_by_grant", createdAtMs: nowMs, revokedAtMs: null,
        });
        this.audit({ actor: owner, kind: "deny", grantId: ex.id, uri: ex.uri, policyIds: [ex.id], decision: "DENY", detail: `to=${grantee} excluded_by_grant`, tsMs: nowMs });
      }
      return { grant, exclusions, revocationEpoch: epoch };
    });
  }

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
      const epoch = params.rotateKeys ? this.bumpEpoch(owner, nowMs) : this.ensureEpoch(owner, nowMs);
      const grantId = newId("forbid");
      const policy = buildHostGrantCedarPolicy({
        grantId, granteePrincipal: grantee, effect: "forbid", resourceUri,
        actions: SHARE_ROLE_ACTIONS.operate, minRevocationEpoch: epoch, expiresAtMs: null,
      });
      const check = validateHostCedarPolicies({ [grantId]: policy });
      if (!check.ok) throw new Error(`Cedar 校验失败: ${check.errors.join("; ")}`);
      this.db
        .prepare(
          `INSERT INTO share_grants
           (grant_id, owner_principal, grantee_principal, effect, resource_uri, actions_json, role,
            redaction_profile, min_revocation_epoch, expires_at_ms, cedar_policy_text, reason, created_at_ms, revoked_at_ms)
           VALUES (?, ?, ?, 'forbid', ?, ?, NULL, 'metadata_only', ?, NULL, ?, ?, ?, NULL)`,
        )
        .run(grantId, owner, grantee, resourceUri, JSON.stringify(SHARE_ROLE_ACTIONS.operate), epoch, policy, params.reason ?? "explicit_deny", nowMs);

      const envRows = this.db.prepare("SELECT rowid, resource_uri FROM share_key_envelopes").all() as Array<{ rowid: number; resource_uri: string }>;
      let invalidated = 0;
      const del = this.db.prepare("DELETE FROM share_key_envelopes WHERE rowid = ?");
      for (const r of envRows) {
        if (isAssetUriDescendantOrEqual(r.resource_uri, resourceUri)) {
          del.run(r.rowid);
          invalidated += 1;
        }
      }
      this.audit({ actor: owner, kind: "deny", grantId, uri: resourceUri, policyIds: [grantId], decision: "DENY", detail: params.reason ?? `to=${grantee}`, tsMs: nowMs });
      return {
        denyGrant: {
          grantId, ownerPrincipal: owner, granteePrincipal: grantee, effect: "forbid", resourceUri,
          actions: SHARE_ROLE_ACTIONS.operate, redactionProfile: "metadata_only", minRevocationEpoch: epoch,
          expiresAtMs: null, cedarPolicyText: policy, reason: params.reason ?? "explicit_deny",
          createdAtMs: nowMs, revokedAtMs: null,
        },
        revocationEpoch: epoch,
        invalidatedEnvelopes: invalidated,
      };
    });
  }

  revokeGrant(params: {
    readonly grantId: string;
    readonly actorPrincipal?: string;
    readonly rotateKeys?: boolean;
    readonly nowMs?: number;
  }): { readonly grant: ShareGrant; readonly revocationEpoch: number; readonly rotatedResources: readonly AssetUri[] } {
    const nowMs = params.nowMs ?? Date.now();
    return this.runInTx(() => {
      const row = this.db.prepare("SELECT * FROM share_grants WHERE grant_id = ?").get(params.grantId) as GrantRow | undefined;
      if (!row) throw new Error(`未找到授权记录: ${params.grantId}`);
      const actor = (params.actorPrincipal ? parseSharePrincipal(params.actorPrincipal).uri : (row.owner_principal as SharePrincipalUri));
      if (row.revoked_at_ms === null) {
        this.db.prepare("UPDATE share_grants SET revoked_at_ms = ? WHERE grant_id = ?").run(nowMs, params.grantId);
      }
      const nextEpoch = this.bumpEpoch(actor, nowMs);
      const envRes = this.db.prepare("SELECT DISTINCT resource_uri FROM share_key_envelopes WHERE grant_id = ?").all(params.grantId) as Array<{ resource_uri: string }>;
      const rotated = new Set<AssetUri>([row.resource_uri as AssetUri]);
      for (const r of envRes) rotated.add(r.resource_uri as AssetUri);
      this.db.prepare("DELETE FROM share_key_envelopes WHERE grant_id = ?").run(params.grantId);
      this.audit({ actor, kind: "revoke", grantId: params.grantId, uri: row.resource_uri as AssetUri, policyIds: [params.grantId], decision: "APPLIED", detail: `epoch=${nextEpoch}`, tsMs: nowMs });
      if (params.rotateKeys !== false) {
        this.audit({ actor, kind: "rotate_keys", grantId: params.grantId, uri: row.resource_uri as AssetUri, policyIds: [params.grantId], decision: "APPLIED", detail: `rotated=${rotated.size} epoch=${nextEpoch}`, tsMs: nowMs });
      }
      return { grant: { ...rowToGrant(row), revokedAtMs: row.revoked_at_ms ?? nowMs }, revocationEpoch: nextEpoch, rotatedResources: [...rotated] };
    });
  }

  storeEnvelope(env: ShareKeyEnvelope, nowMs: number = Date.now()): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO share_key_envelopes
         (grant_id, resource_uri, key_epoch, grantee_device_id, wrapped_dek_envelope_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(env.grantId, env.resourceUri, env.keyEpoch, env.granteeDeviceId, JSON.stringify(env), nowMs);
  }

  listGrants(filter?: { readonly direction?: "in" | "out" | "all"; readonly principal?: string; readonly peer?: string; readonly activeOnly?: boolean }): ShareGrant[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    const dir = filter?.direction ?? "all";
    if (filter?.principal) {
      if (dir === "out") { clauses.push("owner_principal = ?"); args.push(filter.principal); }
      else if (dir === "in") { clauses.push("grantee_principal = ?"); args.push(filter.principal); }
      else { clauses.push("(owner_principal = ? OR grantee_principal = ?)"); args.push(filter.principal, filter.principal); }
    }
    if (filter?.peer) { clauses.push("(owner_principal = ? OR grantee_principal = ?)"); args.push(filter.peer, filter.peer); }
    if (filter?.activeOnly) clauses.push("revoked_at_ms IS NULL");
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM share_grants ${where} ORDER BY created_at_ms DESC`).all(...args) as unknown as GrantRow[];
    return rows.map(rowToGrant);
  }

  explain(params: { readonly resourceUri: string; readonly principal: string; readonly action?: ShareAction; readonly nowMs?: number }): ShareExplainResult {
    const resourceUri = parseAssetUri(params.resourceUri).uri;
    const principal = parseSharePrincipal(params.principal).uri;
    const action: ShareAction = params.action ?? "agent.observe";
    const active = this.listGrants({ activeOnly: true });
    const owner = active.find((g) => isAssetUriDescendantOrEqual(resourceUri, g.resourceUri))?.ownerPrincipal;
    const epoch = owner ? this.getRevocationEpoch(owner) : 1;
    const outcome = evaluateHostCedarDecision({ grants: active, principal, action, resourceUri, currentRevocationEpoch: epoch, nowMs: params.nowMs });
    const fields = REDACTION_PROFILE_FIELDS[outcome.redactionProfile];
    return {
      decision: outcome.decision,
      resourceUri,
      principal,
      action,
      matchedPolicyIds: outcome.matchedPolicyIds,
      inheritedFromUri: outcome.inheritedFromUri,
      blockedByUri: outcome.blockedByUri,
      redactionProfile: outcome.redactionProfile,
      revocationEpoch: epoch,
      keyEpoch: 1,
      allowedFields: fields.allowed,
      deniedFields: fields.denied,
      caslRules: [],
      expiresAtMs: outcome.expiresAtMs,
    };
  }

  queryAudit(filter?: { readonly sinceMs?: number; readonly grantId?: string; readonly peer?: string; readonly limit?: number }): ShareAuditEntry[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.sinceMs !== undefined) { clauses.push("ts_ms >= ?"); args.push(filter.sinceMs); }
    if (filter?.grantId) { clauses.push("grant_id = ?"); args.push(filter.grantId); }
    if (filter?.peer) { clauses.push("(actor_principal = ? OR detail LIKE ?)"); args.push(filter.peer, `%${filter.peer}%`); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, Math.floor(filter?.limit ?? 50)));
    args.push(limit);
    const rows = this.db.prepare(`SELECT * FROM share_audit_log ${where} ORDER BY seq DESC LIMIT ?`).all(...args) as unknown as AuditRow[];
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
