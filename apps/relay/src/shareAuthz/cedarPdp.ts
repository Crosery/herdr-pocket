/**
 * AWS Cedar WASM Policy Decision Point (PDP) for Atmamis 5-tier Asset Sharing.
 *
 * Uses `@cedar-policy/cedar-wasm/nodejs` (Apache-2.0) embedded in-process with zero
 * external daemons or databases.
 *
 * Guarantees:
 * - Strict Cedar Schema validation for `Server -> Account -> Device -> Space -> Agent / Assistant`.
 * - Transitive `resource in <Ancestor>` evaluation over full ancestor DAGs.
 * - Mathematical `forbid` supremacy regardless of policy insertion order.
 * - Native Cedar 4.x `datetime` TTL enforcement and `revocationEpoch` monotonicity.
 * - Exact `grantId` diagnostics via keyed `staticPolicies` records.
 * - Effective-decision projection into compact CASL `CaslRawRule[]` snapshots for all clients.
 */
import * as cedar from "@cedar-policy/cedar-wasm/nodejs";
import {
  REDACTION_PROFILE_FIELDS,
  SHARE_ALL_ACTIONS,
  assetUriToCedarEntity,
  parseAssetUri,
  parentAssetUri,
  stricterRedactionProfile,
  type AssetUri,
  type CaslRawRule,
  type RedactionProfile,
  type ShareAction,
  type ShareEffect,
  type ShareGrant,
  type SharePrincipalUri,
} from "@herdr-pocket/protocol";

export const ATMAMIS_CEDAR_SCHEMA = `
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

/** Formats a Cedar entity literal safely using JSON string escaping. */
function cedarEntityLiteral(type: string, id: string): string {
  return `${type}::${JSON.stringify(id)}`;
}

/** Generates a single strict-validated Cedar policy statement for a grant or forbid rule. */
export function buildGrantCedarPolicy(params: {
  readonly grantId: string;
  readonly granteePrincipal: SharePrincipalUri;
  readonly effect: ShareEffect;
  readonly resourceUri: AssetUri;
  readonly actions: readonly ShareAction[];
  readonly minRevocationEpoch: number;
  readonly expiresAtMs: number | null;
}): string {
  const res = assetUriToCedarEntity(params.resourceUri);
  const principalLit = cedarEntityLiteral("Atmamis::Account", params.granteePrincipal);
  const resourceLit = cedarEntityLiteral(res.type, res.id);
  const idAnno = `@id(${JSON.stringify(params.grantId)})`;

  if (params.effect === "forbid") {
    return [
      idAnno,
      `forbid(`,
      `  principal == ${principalLit},`,
      `  action,`,
      `  resource in ${resourceLit}`,
      `);`,
    ].join("\n");
  }

  const actions = params.actions.length > 0 ? params.actions : SHARE_ALL_ACTIONS;
  const actionClause =
    actions.length === 1
      ? `  action == ${cedarEntityLiteral("Atmamis::Action", actions[0]!)},`
      : `  action in [${actions.map((a) => cedarEntityLiteral("Atmamis::Action", a)).join(", ")}],`;
  const conditions: string[] = [`context.revocationEpoch >= ${Math.max(0, Math.floor(params.minRevocationEpoch))}`];
  if (params.expiresAtMs !== null && Number.isFinite(params.expiresAtMs)) {
    const iso = new Date(params.expiresAtMs).toISOString();
    conditions.push(`context.now < datetime(${JSON.stringify(iso)})`);
  }
  return [
    idAnno,
    `permit(`,
    `  principal == ${principalLit},`,
    actionClause,
    `  resource in ${resourceLit}`,
    `) when {`,
    `  ${conditions.join(" &&\n  ")}`,
    `};`,
  ].join("\n");
}

/** Validates a keyed Cedar policy map against `ATMAMIS_CEDAR_SCHEMA` in strict mode. */
export function validateCedarPolicies(
  policyMap: Readonly<Record<string, string>>,
): { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[] } {
  const keys = Object.keys(policyMap);
  if (keys.length === 0) return { ok: true };
  const result = cedar.validate({
    validationSettings: { mode: "strict" },
    schema: ATMAMIS_CEDAR_SCHEMA,
    policies: { staticPolicies: { ...policyMap } },
  });
  if (result.type === "failure") {
    return { ok: false, errors: result.errors.map((e) => e.message) };
  }
  if (result.validationErrors.length > 0) {
    return {
      ok: false,
      errors: result.validationErrors.map((e) => `${e.policyId}: ${e.error.message}`),
    };
  }
  return { ok: true };
}

interface CedarEntityJson {
  uid: { type: string; id: string };
  attrs: Record<string, never>;
  parents: Array<{ type: string; id: string }>;
}

/**
 * Builds the deduplicated Cedar entity DAG for all supplied asset URIs and principals.
 * Automatically synthesizes missing ancestor nodes so `in` closure always matches the URI tree.
 */
export function buildCedarEntities(params: {
  readonly assetUris: readonly string[];
  readonly principals: readonly string[];
}): CedarEntityJson[] {
  const map = new Map<string, CedarEntityJson>();

  const ensure = (type: string, id: string, parent?: { type: string; id: string }): void => {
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

  for (const principal of params.principals) {
    const colonIdx = principal.indexOf(":");
    const serverId = colonIdx > 0 ? principal.slice(0, colonIdx) : "srv_default";
    ensure("Atmamis::Server", serverId);
    ensure("Atmamis::Account", principal, { type: "Atmamis::Server", id: serverId });
  }

  for (const rawUri of params.assetUris) {
    let cur: string | null = parseAssetUri(rawUri).uri;
    while (cur) {
      const entity = assetUriToCedarEntity(cur);
      const parentUri = parentAssetUri(cur);
      if (parentUri) {
        const parsedCur = parseAssetUri(cur);
        // Assistants at depth 3 (server/account/assistant:id) attach directly to Account.
        const parentEntity =
          parsedCur.kind === "assistant" && !parsedCur.spaceId
            ? assetUriToCedarEntity(`asset://${parsedCur.serverId}/${parsedCur.accountId}`)
            : assetUriToCedarEntity(parentUri);
        ensure(entity.type, entity.id, parentEntity);
      } else {
        ensure(entity.type, entity.id);
      }
      cur = parentUri;
    }
  }

  return [...map.values()];
}

export interface CedarEvalOutcome {
  readonly decision: "ALLOW" | "DENY";
  readonly matchedPolicyIds: readonly string[];
  readonly errors: readonly string[];
  readonly redactionProfile: RedactionProfile;
  readonly inheritedFromUri: AssetUri | null;
  readonly blockedByUri: AssetUri | null;
  readonly expiresAtMs: number | null;
}

/** Evaluates a single `(principal, action, resourceUri)` request with Cedar WASM. */
export function evaluateCedarDecision(params: {
  readonly grants: readonly ShareGrant[];
  readonly principal: SharePrincipalUri;
  readonly action: ShareAction;
  readonly resourceUri: AssetUri;
  readonly currentRevocationEpoch: number;
  readonly nowMs?: number;
  readonly extraAssetUris?: readonly string[];
}): CedarEvalOutcome {
  const nowMs = params.nowMs ?? Date.now();
  const activeGrants = params.grants.filter((g) => g.revokedAtMs === null);
  const policyMap: Record<string, string> = {};
  const assetUris: string[] = [params.resourceUri, ...(params.extraAssetUris ?? [])];
  const principals: string[] = [params.principal];

  for (const g of activeGrants) {
    policyMap[g.grantId] = g.cedarPolicyText;
    assetUris.push(g.resourceUri);
    principals.push(g.granteePrincipal);
  }

  if (Object.keys(policyMap).length === 0) {
    return {
      decision: "DENY",
      matchedPolicyIds: [],
      errors: [],
      redactionProfile: "metadata_only",
      inheritedFromUri: null,
      blockedByUri: null,
      expiresAtMs: null,
    };
  }

  const entities = buildCedarEntities({ assetUris, principals });
  const resourceEntity = assetUriToCedarEntity(params.resourceUri);
  const res = cedar.isAuthorized({
    principal: { type: "Atmamis::Account", id: params.principal },
    action: { type: "Atmamis::Action", id: params.action },
    resource: resourceEntity,
    context: {
      now: { __extn: { fn: "datetime", arg: new Date(nowMs).toISOString() } },
      revocationEpoch: Math.max(0, Math.floor(params.currentRevocationEpoch)),
      redactionLevel: "masked_secrets",
    },
    schema: ATMAMIS_CEDAR_SCHEMA,
    entities,
    policies: { staticPolicies: policyMap },
  });

  if (res.type === "failure") {
    return {
      decision: "DENY",
      matchedPolicyIds: [],
      errors: res.errors.map((e) => e.message),
      redactionProfile: "metadata_only",
      inheritedFromUri: null,
      blockedByUri: null,
      expiresAtMs: null,
    };
  }

  const matchedIds = [...res.response.diagnostics.reason];
  const grantById = new Map(activeGrants.map((g) => [g.grantId, g]));
  const matchedGrants = matchedIds
    .map((id) => grantById.get(id))
    .filter((g): g is ShareGrant => Boolean(g));

  if (res.response.decision === "deny") {
    const forbidMatch = matchedGrants.find((g) => g.effect === "forbid");
    return {
      decision: "DENY",
      matchedPolicyIds: matchedIds,
      errors: res.response.diagnostics.errors.map((e) => e.error.message),
      redactionProfile: "metadata_only",
      inheritedFromUri: null,
      blockedByUri: forbidMatch?.resourceUri ?? null,
      expiresAtMs: forbidMatch?.expiresAtMs ?? null,
    };
  }

  // Allow: pick the strictest redaction profile and earliest TTL across matched permits.
  let effectiveProfile: RedactionProfile = "full";
  let inheritedFrom: AssetUri | null = null;
  let expiresAtMs: number | null = null;
  for (const g of matchedGrants) {
    if (g.effect !== "permit") continue;
    effectiveProfile = stricterRedactionProfile(effectiveProfile, g.redactionProfile);
    if (!inheritedFrom || g.resourceUri.length > inheritedFrom.length) {
      inheritedFrom = g.resourceUri;
    }
    if (g.expiresAtMs !== null) {
      expiresAtMs = expiresAtMs === null ? g.expiresAtMs : Math.min(expiresAtMs, g.expiresAtMs);
    }
  }
  return {
    decision: "ALLOW",
    matchedPolicyIds: matchedIds,
    errors: res.response.diagnostics.errors.map((e) => e.error.message),
    redactionProfile: matchedGrants.length > 0 ? effectiveProfile : "metadata_only",
    inheritedFromUri: inheritedFrom,
    blockedByUri: null,
    expiresAtMs,
  };
}

/**
 * Compiles effective Cedar decisions for a list of resource URIs into CASL `CaslRawRule[]`
 * consumed by Desktop, Mobile (Hermes), and HarmonyOS clients via `@casl/ability`.
 */
export function compileCaslRules(
  evaluations: ReadonlyArray<{
    readonly resourceUri: AssetUri;
    readonly action: ShareAction;
    readonly outcome: CedarEvalOutcome;
  }>,
): CaslRawRule[] {
  const rules: CaslRawRule[] = [];
  const seen = new Set<string>();

  for (const item of evaluations) {
    const parsed = parseAssetUri(item.resourceUri);
    const subject =
      parsed.kind === "server"
        ? "Server"
        : parsed.kind === "account"
          ? "Account"
          : parsed.kind === "device"
            ? "Device"
            : parsed.kind === "space"
              ? "Space"
              : parsed.kind === "assistant"
                ? "Assistant"
                : "Agent";
    const fieldSpec = REDACTION_PROFILE_FIELDS[item.outcome.redactionProfile];
    const cond = { uri: item.resourceUri };

    if (item.outcome.decision === "ALLOW") {
      const allowKey = `allow:${item.action}:${item.resourceUri}:${item.outcome.redactionProfile}`;
      if (!seen.has(allowKey)) {
        seen.add(allowKey);
        rules.push({
          action: item.action,
          subject,
          fields: [...fieldSpec.allowed],
          conditions: cond,
          reason: item.outcome.matchedPolicyIds.join(",") || "cedar_permit",
        });
      }
      if (fieldSpec.denied.length > 0) {
        const denyFieldsKey = `deny-fields:${item.action}:${item.resourceUri}:${item.outcome.redactionProfile}`;
        if (!seen.has(denyFieldsKey)) {
          seen.add(denyFieldsKey);
          rules.push({
            action: item.action,
            subject,
            fields: [...fieldSpec.denied],
            conditions: cond,
            inverted: true,
            reason: `redaction:${item.outcome.redactionProfile}`,
          });
        }
      }
    } else {
      const denyKey = `deny:${item.action}:${item.resourceUri}`;
      if (!seen.has(denyKey)) {
        seen.add(denyKey);
        rules.push({
          action: item.action,
          subject,
          conditions: cond,
          inverted: true,
          reason: item.outcome.blockedByUri
            ? `forbid:${item.outcome.blockedByUri}`
            : item.outcome.matchedPolicyIds.join(",") || "default_deny",
        });
      }
    }
  }

  return rules;
}

/** Returns the installed AWS Cedar WASM version string for diagnostics. */
export function getCedarRuntimeInfo(): { readonly sdkVersion: string; readonly langVersion: string } {
  return {
    sdkVersion: cedar.getCedarVersion(),
    langVersion: cedar.getCedarLangVersion(),
  };
}
