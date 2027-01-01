/**
 * Hostd-side Cedar WASM Guard, offline Ed25519 capability ticket verifier, and
 * independent per-node `DEK_node` keyring.
 *
 * CRITICAL SECURITY INVARIANT:
 * Every node in the 5-tier asset tree gets its own CSPRNG `randomBytes(32)` AES-256-GCM DEK.
 * Child DEKs are NEVER HKDF-derived from parent DEKs — so sharing a Device DEK can never
 * mathematically unlock a child Space excluded via Cedar `forbid`.
 */
import { randomBytes } from "node:crypto";
import * as cedar from "@cedar-policy/cedar-wasm/nodejs";
import {
  REDACTION_PROFILE_FIELDS,
  SHARE_ALL_ACTIONS,
  TEA_AES_IV_BYTES,
  TEA_AES_KEY_BYTES,
  TEA_X25519_KEY_BYTES,
  assetUriToCedarEntity,
  parseAssetUri,
  parentAssetUri,
  stricterRedactionProfile,
  verifyShareCapabilityTicket,
  wrapNodeDekEnvelope,
  type AssetUri,
  type RedactionProfile,
  type ShareAction,
  type ShareCapabilityTicket,
  type ShareGrant,
  type ShareKeyEnvelope,
  type SharePrincipalUri,
} from "@herdr-pocket/protocol";

export const HOST_CEDAR_SCHEMA = `
namespace Atmamis {
  entity Server;
  entity Account in [Server];
  entity Device in [Account];
  entity Space in [Device];
  entity Agent in [Space];
  entity Assistant in [Account, Space];

  action "asset.view" appliesTo {
    principal: [Account],
    resource: [Server, Account, Device, Space, Agent, Assistant],
    context: { now: datetime, revocationEpoch: Long, redactionLevel: String }
  };
  action "agent.observe" appliesTo {
    principal: [Account],
    resource: [Server, Account, Device, Space, Agent, Assistant],
    context: { now: datetime, revocationEpoch: Long, redactionLevel: String }
  };
  action "agent.chat" appliesTo {
    principal: [Account],
    resource: [Server, Account, Device, Space, Agent, Assistant],
    context: { now: datetime, revocationEpoch: Long, redactionLevel: String }
  };
  action "agent.operate" appliesTo {
    principal: [Account],
    resource: [Server, Account, Device, Space, Agent, Assistant],
    context: { now: datetime, revocationEpoch: Long, redactionLevel: String }
  };
}
`.trim();

function cedarEntityLit(type: string, id: string): string {
  return `${type}::${JSON.stringify(id)}`;
}

export function buildHostGrantCedarPolicy(params: {
  readonly grantId: string;
  readonly granteePrincipal: SharePrincipalUri;
  readonly effect: "permit" | "forbid";
  readonly resourceUri: AssetUri;
  readonly actions: readonly ShareAction[];
  readonly minRevocationEpoch: number;
  readonly expiresAtMs: number | null;
}): string {
  const res = assetUriToCedarEntity(params.resourceUri);
  const pLit = cedarEntityLit("Atmamis::Account", params.granteePrincipal);
  const rLit = cedarEntityLit(res.type, res.id);
  const idAnno = `@id(${JSON.stringify(params.grantId)})`;
  if (params.effect === "forbid") {
    return `${idAnno}\nforbid(\n  principal == ${pLit},\n  action,\n  resource in ${rLit}\n);`;
  }
  const acts = params.actions.length > 0 ? params.actions : SHARE_ALL_ACTIONS;
  const actionLine =
    acts.length === 1
      ? `  action == ${cedarEntityLit("Atmamis::Action", acts[0]!)},`
      : `  action in [${acts.map((a) => cedarEntityLit("Atmamis::Action", a)).join(", ")}],`;
  const conds = [`context.revocationEpoch >= ${Math.max(0, Math.floor(params.minRevocationEpoch))}`];
  if (params.expiresAtMs !== null && Number.isFinite(params.expiresAtMs)) {
    conds.push(`context.now < datetime(${JSON.stringify(new Date(params.expiresAtMs).toISOString())})`);
  }
  return `${idAnno}\npermit(\n  principal == ${pLit},\nactionLinePlaceholder\n  resource in ${rLit}\n) when {\n  ${conds.join(" &&\n  ")}\n};`.replace(
    "actionLinePlaceholder",
    actionLine,
  );
}

export function validateHostCedarPolicies(
  policyMap: Readonly<Record<string, string>>,
): { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[] } {
  if (Object.keys(policyMap).length === 0) return { ok: true };
  const result = cedar.validate({
    validationSettings: { mode: "strict" },
    schema: HOST_CEDAR_SCHEMA,
    policies: { staticPolicies: { ...policyMap } },
  });
  if (result.type === "failure") return { ok: false, errors: result.errors.map((e) => e.message) };
  if (result.validationErrors.length > 0) {
    return { ok: false, errors: result.validationErrors.map((e) => `${e.policyId}: ${e.error.message}`) };
  }
  return { ok: true };
}

function buildEntities(assetUris: readonly string[], principals: readonly string[]) {
  const map = new Map<string, { uid: { type: string; id: string }; attrs: Record<string, never>; parents: Array<{ type: string; id: string }> }>();
  const ensure = (type: string, id: string, parent?: { type: string; id: string }) => {
    const key = `${type}::${id}`;
    let node = map.get(key);
    if (!node) {
      node = { uid: { type, id }, attrs: {}, parents: [] };
      map.set(key, node);
    }
    if (parent && !node.parents.some((p) => p.type === parent.type && p.id === parent.id)) {
      node.parents.push(parent);
    }
  };
  for (const principal of principals) {
    const idx = principal.indexOf(":");
    const serverId = idx > 0 ? principal.slice(0, idx) : "srv_default";
    ensure("Atmamis::Server", serverId);
    ensure("Atmamis::Account", principal, { type: "Atmamis::Server", id: serverId });
  }
  for (const rawUri of assetUris) {
    let cur: string | null = parseAssetUri(rawUri).uri;
    while (cur) {
      const entity = assetUriToCedarEntity(cur);
      const parentUri = parentAssetUri(cur);
      if (parentUri) {
        const parsed = parseAssetUri(cur);
        const parentEnt =
          parsed.kind === "assistant" && !parsed.spaceId
            ? assetUriToCedarEntity(`asset://${parsed.serverId}/${parsed.accountId}`)
            : assetUriToCedarEntity(parentUri);
        ensure(entity.type, entity.id, parentEnt);
      } else {
        ensure(entity.type, entity.id);
      }
      cur = parentUri;
    }
  }
  return [...map.values()];
}

export interface HostCedarEval {
  readonly decision: "ALLOW" | "DENY";
  readonly matchedPolicyIds: readonly string[];
  readonly redactionProfile: RedactionProfile;
  readonly inheritedFromUri: AssetUri | null;
  readonly blockedByUri: AssetUri | null;
  readonly expiresAtMs: number | null;
}

export function evaluateHostCedarDecision(params: {
  readonly grants: readonly ShareGrant[];
  readonly principal: SharePrincipalUri;
  readonly action: ShareAction;
  readonly resourceUri: AssetUri;
  readonly currentRevocationEpoch: number;
  readonly nowMs?: number;
  readonly extraAssetUris?: readonly string[];
}): HostCedarEval {
  const nowMs = params.nowMs ?? Date.now();
  const active = params.grants.filter((g) => g.revokedAtMs === null);
  const policyMap: Record<string, string> = {};
  const assetUris = [params.resourceUri, ...(params.extraAssetUris ?? [])];
  const principals = [params.principal];
  for (const g of active) {
    policyMap[g.grantId] = g.cedarPolicyText;
    assetUris.push(g.resourceUri);
    principals.push(g.granteePrincipal);
  }
  if (Object.keys(policyMap).length === 0) {
    return { decision: "DENY", matchedPolicyIds: [], redactionProfile: "metadata_only", inheritedFromUri: null, blockedByUri: null, expiresAtMs: null };
  }
  const res = cedar.isAuthorized({
    principal: { type: "Atmamis::Account", id: params.principal },
    action: { type: "Atmamis::Action", id: params.action },
    resource: assetUriToCedarEntity(params.resourceUri),
    context: {
      now: { __extn: { fn: "datetime", arg: new Date(nowMs).toISOString() } },
      revocationEpoch: Math.max(0, Math.floor(params.currentRevocationEpoch)),
      redactionLevel: "masked_secrets",
    },
    schema: HOST_CEDAR_SCHEMA,
    entities: buildEntities(assetUris, principals),
    policies: { staticPolicies: policyMap },
  });
  if (res.type === "failure") {
    return { decision: "DENY", matchedPolicyIds: [], redactionProfile: "metadata_only", inheritedFromUri: null, blockedByUri: null, expiresAtMs: null };
  }
  const matchedIds = [...res.response.diagnostics.reason];
  const byId = new Map(active.map((g) => [g.grantId, g]));
  const matched = matchedIds.map((id) => byId.get(id)).filter((g): g is ShareGrant => Boolean(g));
  if (res.response.decision === "deny") {
    const f = matched.find((g) => g.effect === "forbid");
    return { decision: "DENY", matchedPolicyIds: matchedIds, redactionProfile: "metadata_only", inheritedFromUri: null, blockedByUri: f?.resourceUri ?? null, expiresAtMs: f?.expiresAtMs ?? null };
  }
  let profile: RedactionProfile = "full";
  let inheritedFrom: AssetUri | null = null;
  let expiresAtMs: number | null = null;
  for (const g of matched) {
    if (g.effect !== "permit") continue;
    profile = stricterRedactionProfile(profile, g.redactionProfile);
    if (!inheritedFrom || g.resourceUri.length > inheritedFrom.length) inheritedFrom = g.resourceUri;
    if (g.expiresAtMs !== null) expiresAtMs = expiresAtMs === null ? g.expiresAtMs : Math.min(expiresAtMs, g.expiresAtMs);
  }
  return { decision: "ALLOW", matchedPolicyIds: matchedIds, redactionProfile: matched.length > 0 ? profile : "metadata_only", inheritedFromUri: inheritedFrom, blockedByUri: null, expiresAtMs };
}

/** Authorizes an incoming direct/P2P capability ticket offline with zero Relay round-trips. */
export function verifyIncomingShareTicket(params: {
  readonly ticket: ShareCapabilityTicket;
  readonly expectedIssuerPublicKey?: string;
  readonly currentRevocationEpoch: number;
  readonly requiredAction: ShareAction;
  readonly nowMs?: number;
}): { readonly ok: true; readonly redactionProfile: RedactionProfile; readonly allowedFields: readonly string[] } | { readonly ok: false; readonly reason: string } {
  const check = verifyShareCapabilityTicket(params.ticket, {
    expectedIssuerPublicKey: params.expectedIssuerPublicKey,
    minRevocationEpoch: params.currentRevocationEpoch,
    nowMs: params.nowMs,
    requiredAction: params.requiredAction,
  });
  if (!check.ok) return check;
  return {
    ok: true,
    redactionProfile: params.ticket.redactionProfile,
    allowedFields: REDACTION_PROFILE_FIELDS[params.ticket.redactionProfile].allowed,
  };
}

interface NodeDekEntry {
  readonly resourceUri: AssetUri;
  readonly keyEpoch: number;
  readonly dek: Uint8Array;
}

/**
 * Independent per-node AES-256-GCM DEK manager.
 * Every node generates a fresh CSPRNG `randomBytes(32)` key — NEVER derived from parent DEK!
 */
export class NodeDekKeyring {
  private readonly keys = new Map<AssetUri, NodeDekEntry>();

  /** Returns the current independent DEK for `resourceUri`, generating one if absent. */
  getOrCreate(resourceUri: AssetUri): NodeDekEntry {
    const existing = this.keys.get(resourceUri);
    if (existing) return existing;
    const entry: NodeDekEntry = {
      resourceUri,
      keyEpoch: 1,
      dek: new Uint8Array(randomBytes(TEA_AES_KEY_BYTES)),
    };
    this.keys.set(resourceUri, entry);
    return entry;
  }

  get(resourceUri: AssetUri): NodeDekEntry | null {
    return this.keys.get(resourceUri) ?? null;
  }

  /** Rotates `resourceUri` to a brand-new random DEK and increments `keyEpoch` (forward secrecy). */
  rotate(resourceUri: AssetUri): NodeDekEntry {
    const prev = this.keys.get(resourceUri);
    const next: NodeDekEntry = {
      resourceUri,
      keyEpoch: (prev?.keyEpoch ?? 0) + 1,
      dek: new Uint8Array(randomBytes(TEA_AES_KEY_BYTES)),
    };
    this.keys.set(resourceUri, next);
    return next;
  }

  /**
   * Wraps independent DEKs strictly for nodes evaluated as `ALLOW` by Cedar.
   * Any excluded subtree node (`DENY` / `forbid`) is skipped so its DEK never leaves `hostd`.
   */
  wrapAllowedNodes(params: {
    readonly grantId: string;
    readonly granteePrincipal: SharePrincipalUri;
    readonly granteeDeviceId: string;
    readonly granteeDhPublicKey32: Uint8Array;
    readonly granterSignSeed32: Uint8Array;
    readonly candidateUris: readonly AssetUri[];
    readonly grants: readonly ShareGrant[];
    readonly currentRevocationEpoch: number;
    readonly requiredAction?: ShareAction;
    readonly nowMs?: number;
  }): { readonly envelopes: readonly ShareKeyEnvelope[]; readonly skippedDeniedUris: readonly AssetUri[] } {
    const action = params.requiredAction ?? "asset.view";
    const envelopes: ShareKeyEnvelope[] = [];
    const skipped: AssetUri[] = [];
    for (const uri of params.candidateUris) {
      const outcome = evaluateHostCedarDecision({
        grants: params.grants,
        principal: params.granteePrincipal,
        action,
        resourceUri: uri,
        currentRevocationEpoch: params.currentRevocationEpoch,
        nowMs: params.nowMs,
        extraAssetUris: params.candidateUris,
      });
      if (outcome.decision !== "ALLOW") {
        skipped.push(uri);
        continue;
      }
      const entry = this.getOrCreate(uri);
      envelopes.push(
        wrapNodeDekEnvelope({
          grantId: params.grantId,
          resourceUri: uri,
          keyEpoch: entry.keyEpoch,
          granteeDeviceId: params.granteeDeviceId,
          granteeDhPublicKey32: params.granteeDhPublicKey32,
          nodeDek32: entry.dek,
          granterSignSeed32: params.granterSignSeed32,
          ephemeralDhPrivateKey32: new Uint8Array(randomBytes(TEA_X25519_KEY_BYTES)),
          nonce12: new Uint8Array(randomBytes(TEA_AES_IV_BYTES)),
        }),
      );
    }
    return { envelopes, skippedDeniedUris: skipped };
  }
}
