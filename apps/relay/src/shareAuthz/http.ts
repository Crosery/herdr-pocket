/**
 * HTTP route handler for Relay `/v1/share/*` asset-sharing authorization endpoints.
 *
 * Control-plane only (`canDecryptE2eeContent: false`): stores Cedar policies and opaque
 * wrapped per-node DEK envelopes. Broadcasts `share.revoked` / `share.updated` frames on
 * every mutation so Relay and `hostd` cut revoked streams in <500ms.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  normalizeRedactionProfile,
  parseShareTtlMs,
  type Device,
  type ShareAction,
  type ShareRole,
  type ShareServerFrame,
} from "@herdr-pocket/protocol";
import { ShareAuthzError, ShareAuthzStore } from "./store.ts";
import { getCedarRuntimeInfo } from "./cedarPdp.ts";

const VALID_ROLES = new Set<ShareRole>(["observe", "collaborate", "operate"]);
const VALID_ACTIONS = new Set<ShareAction>(["asset.view", "agent.observe", "agent.chat", "agent.operate"]);

export async function handleShareAuthzHttp(params: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  url: URL;
  auth: Device;
  shareAuthz: ShareAuthzStore;
  readJson: (req: IncomingMessage, maxBytes: number) => Promise<Record<string, unknown> | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  broadcastShareFrame?: (frame: ShareServerFrame) => void;
  onRevokeCutStreams?: (info: { grantId: string; granteePrincipal: string; resourceUri: string; revocationEpoch: number }) => void;
}): Promise<boolean> {
  const { req, res, path, url, auth, shareAuthz, readJson, sendJson } = params;
  if (!path.startsWith("/v1/share/")) return false;

  const ownerPrincipalDefault =
    typeof req.headers["x-atmamis-principal"] === "string" && req.headers["x-atmamis-principal"].includes(":")
      ? req.headers["x-atmamis-principal"]
      : `srv_local:${auth.id}`;

  try {
    if (path === "/v1/share/health" && req.method === "GET") {
      sendJson(res, 200, { ok: true, cedar: getCedarRuntimeInfo(), authPlane: "control_plane", canDecryptE2eeContent: false });
      return true;
    }

    if (path === "/v1/share/grants" && req.method === "GET") {
      const directionRaw = url.searchParams.get("direction") ?? "all";
      const direction = directionRaw === "in" || directionRaw === "out" ? directionRaw : "all";
      const peer = url.searchParams.get("peer") ?? undefined;
      const activeOnly = url.searchParams.get("activeOnly") === "1" || url.searchParams.get("activeOnly") === "true";
      const principal = url.searchParams.get("principal") ?? undefined;
      sendJson(res, 200, { grants: shareAuthz.listGrants({ principal, direction, peer, activeOnly }) });
      return true;
    }

    if (path === "/v1/share/grant" && req.method === "POST") {
      const body = (await readJson(req, 32 * 1024)) ?? {};
      const roleRaw = typeof body.role === "string" ? body.role : "observe";
      if (!VALID_ROLES.has(roleRaw as ShareRole)) {
        throw new ShareAuthzError(400, "invalid_role", `无效角色: ${roleRaw}`);
      }
      const redactionProfile = normalizeRedactionProfile(typeof body.redact === "string" ? body.redact : typeof body.redactionProfile === "string" ? body.redactionProfile : undefined);
      const expiresAtMs =
        typeof body.expiresAtMs === "number"
          ? body.expiresAtMs
          : typeof body.ttl === "string"
            ? parseShareTtlMs(body.ttl)
            : null;
      const excludeUris = Array.isArray(body.exclude)
        ? body.exclude.filter((x): x is string => typeof x === "string")
        : [];
      const out = shareAuthz.createGrant({
        ownerPrincipal: typeof body.ownerPrincipal === "string" ? body.ownerPrincipal : ownerPrincipalDefault,
        granteePrincipal: String(body.to ?? body.granteePrincipal ?? ""),
        resourceUri: String(body.resourceUri ?? ""),
        role: roleRaw as ShareRole,
        redactionProfile,
        expiresAtMs,
        excludeUris,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      params.broadcastShareFrame?.({
        type: "share.updated",
        ownerPrincipal: out.grant.ownerPrincipal,
        granteePrincipal: out.grant.granteePrincipal,
        revocationEpoch: out.revocationEpoch,
        tsMs: Date.now(),
      });
      sendJson(res, 201, out);
      return true;
    }

    if (path === "/v1/share/deny" && req.method === "POST") {
      const body = (await readJson(req, 16 * 1024)) ?? {};
      const out = shareAuthz.createDeny({
        ownerPrincipal: typeof body.ownerPrincipal === "string" ? body.ownerPrincipal : ownerPrincipalDefault,
        granteePrincipal: String(body.to ?? body.granteePrincipal ?? ""),
        resourceUri: String(body.resourceUri ?? ""),
        reason: typeof body.reason === "string" ? body.reason : undefined,
        rotateKeys: body.rotateKeys !== false,
      });
      params.onRevokeCutStreams?.({
        grantId: out.denyGrant.grantId,
        granteePrincipal: out.denyGrant.granteePrincipal,
        resourceUri: out.denyGrant.resourceUri,
        revocationEpoch: out.revocationEpoch,
      });
      params.broadcastShareFrame?.({
        type: "share.revoked",
        grantId: out.denyGrant.grantId,
        ownerPrincipal: out.denyGrant.ownerPrincipal,
        granteePrincipal: out.denyGrant.granteePrincipal,
        resourceUri: out.denyGrant.resourceUri,
        revocationEpoch: out.revocationEpoch,
        rotatedResources: [out.denyGrant.resourceUri],
        tsMs: Date.now(),
      });
      sendJson(res, 201, out);
      return true;
    }

    const revokeMatch = /^\/v1\/share\/grants\/([A-Za-z0-9_-]{6,64})\/revoke$/.exec(path);
    if (revokeMatch && req.method === "POST") {
      const body = (await readJson(req, 8 * 1024)) ?? {};
      const out = shareAuthz.revokeGrant({
        grantId: revokeMatch[1]!,
        actorPrincipal: typeof body.actorPrincipal === "string" ? body.actorPrincipal : ownerPrincipalDefault,
        rotateKeys: body.rotateKeys !== false,
      });
      params.onRevokeCutStreams?.({
        grantId: out.grant.grantId,
        granteePrincipal: out.grant.granteePrincipal,
        resourceUri: out.grant.resourceUri,
        revocationEpoch: out.revocationEpoch,
      });
      params.broadcastShareFrame?.({
        type: "share.revoked",
        grantId: out.grant.grantId,
        ownerPrincipal: out.grant.ownerPrincipal,
        granteePrincipal: out.grant.granteePrincipal,
        resourceUri: out.grant.resourceUri,
        revocationEpoch: out.revocationEpoch,
        rotatedResources: out.rotatedResources,
        tsMs: Date.now(),
      });
      sendJson(res, 200, out);
      return true;
    }

    if (path === "/v1/share/explain" && req.method === "GET") {
      const resourceUri = url.searchParams.get("resourceUri") ?? "";
      const principal = url.searchParams.get("as") ?? "";
      const actionRaw = url.searchParams.get("action") ?? "agent.observe";
      if (!VALID_ACTIONS.has(actionRaw as ShareAction)) {
        throw new ShareAuthzError(400, "invalid_action", `无效操作: ${actionRaw}`);
      }
      sendJson(res, 200, shareAuthz.explain({ resourceUri, principal, action: actionRaw as ShareAction }));
      return true;
    }

    if (path === "/v1/share/casl-snapshot" && req.method === "POST") {
      const body = (await readJson(req, 64 * 1024)) ?? {};
      const resourceUris = Array.isArray(body.resourceUris)
        ? body.resourceUris.filter((x): x is string => typeof x === "string")
        : [];
      const snap = shareAuthz.compileCaslSnapshot({
        principal: String(body.principal ?? ""),
        resourceUris,
      });
      sendJson(res, 200, snap);
      return true;
    }

    if (path === "/v1/share/envelopes" && req.method === "POST") {
      const body = (await readJson(req, 32 * 1024)) ?? {};
      const saved = shareAuthz.storeKeyEnvelope(body.envelope ?? body);
      sendJson(res, 201, { ok: true, envelope: saved });
      return true;
    }

    if (path === "/v1/share/envelopes" && req.method === "GET") {
      const granteeDeviceId = url.searchParams.get("deviceId") ?? auth.id;
      const resourceUri = url.searchParams.get("resourceUri") ?? undefined;
      sendJson(res, 200, { envelopes: shareAuthz.listEnvelopesForDevice(granteeDeviceId, resourceUri) });
      return true;
    }

    if (path === "/v1/share/audit" && req.method === "GET") {
      const sinceRaw = url.searchParams.get("sinceMs");
      const limitRaw = url.searchParams.get("limit");
      sendJson(res, 200, {
        entries: shareAuthz.queryAudit({
          sinceMs: sinceRaw ? Number(sinceRaw) : undefined,
          grantId: url.searchParams.get("grant") ?? undefined,
          peer: url.searchParams.get("peer") ?? undefined,
          limit: limitRaw ? Number(limitRaw) : undefined,
        }),
      });
      return true;
    }

    sendJson(res, 404, { error: "not_found", message: `未知分享权限接口: ${path}` });
    return true;
  } catch (err) {
    if (err instanceof ShareAuthzError) {
      sendJson(res, err.status, { error: err.code, message: err.message });
      return true;
    }
    const msg = err instanceof Error ? err.message : "share_authz_error";
    sendJson(res, 400, { error: "bad_request", message: msg });
    return true;
  }
}
