/**
 * Viewer-only HTTP route dispatcher for Social QR provisioning and Feishu Personal User OAuth.
 * Extracted from `server.ts` to keep HTTP routing modular and strictly within file-size limits.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  isFeishuScenarioMode,
  isFeishuTargetKind,
  sanitizeConnectorAuthScopesMode,
  type RpcErrorCode,
} from "@herdr-pocket/protocol";
import type { FeishuScenarioCoordinator } from "./feishuScenario.ts";
import type { FeishuOAuthRegion, FeishuUserOAuthManager } from "./feishuUserOAuth.ts";
import { isSocialQrPlatform, type SocialProvisioner } from "./socialProvision.ts";

const SOCIAL_PROVISION_POLL_RE = /^\/v1\/assistant\/social\/provision\/(sp_[A-Za-z0-9_-]{4,32})$/;
const SOCIAL_PROVISION_CANCEL_RE = /^\/v1\/assistant\/social\/provision\/(sp_[A-Za-z0-9_-]{4,32})\/cancel$/;
const FEISHU_USER_OAUTH_POLL_RE = /^\/v1\/assistant\/feishu\/user-oauth\/(fuo_[A-Za-z0-9_-]{4,32})$/;
const FEISHU_USER_OAUTH_CANCEL_RE = /^\/v1\/assistant\/feishu\/user-oauth\/(fuo_[A-Za-z0-9_-]{4,32})\/cancel$/;
const OAUTH_START_MAX_BODY_BYTES = 8 * 1024;

export interface SocialAndOAuthRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  actorName: string;
  socialProvisioner: SocialProvisioner;
  feishuUserOAuth: FeishuUserOAuthManager;
  feishuScenario?: FeishuScenarioCoordinator;
  readJson: (req: IncomingMessage, maxBytes: number) => Promise<Record<string, unknown> | null | undefined>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}

/** Handles `/v1/assistant/social/provision/*` and `/v1/assistant/feishu/user-oauth/*`; returns true if matched. */
export async function handleSocialProvisionAndFeishuOAuthRoutes(deps: SocialAndOAuthRouteDeps): Promise<boolean> {
  const { req, res, path, actorName, socialProvisioner, feishuUserOAuth, feishuScenario, readJson, sendJson, sendError } = deps;

  if (req.method === "POST" && path === "/v1/assistant/social/provision/start") {
    const body = (await readJson(req, OAUTH_START_MAX_BODY_BYTES)) ?? {};
    if (!isSocialQrPlatform(body.platform)) {
      sendError(res, 400, "bad_request", "暂不支持该平台的扫码接入");
      return true;
    }
    const startActor = body.source === "inline_card" ? "connector_setup_card" : actorName;
    if (body.platform === "feishu" && feishuScenario && (body.targetKind !== undefined || body.botId !== undefined || body.name !== undefined || body.scenario !== undefined)) {
      const view = await feishuScenario.beginProvision({
        targetKind: isFeishuTargetKind(body.targetKind) ? body.targetKind : "main",
        ...(typeof body.botId === "string" && body.botId.trim() ? { botId: body.botId.trim().slice(0, 64) } : {}),
        region: body.region === "lark" ? "lark" : "feishu",
        ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim().slice(0, 64) } : {}),
        ...(typeof body.desc === "string" && body.desc.trim() ? { desc: body.desc.trim().slice(0, 160) } : {}),
        ...(isFeishuScenarioMode(body.scenario) ? { scenario: body.scenario } : {}),
        actor: startActor,
      });
      sendJson(res, 200, view);
      return true;
    }
    const view = await socialProvisioner.beginReady(body.platform, startActor);
    sendJson(res, 200, view);
    return true;
  }

  const spPoll = SOCIAL_PROVISION_POLL_RE.exec(path);
  if (spPoll && req.method === "GET") {
    const view = socialProvisioner.poll(spPoll[1]!);
    if (!view) sendError(res, 404, "not_found", "扫码会话不存在或已过期");
    else sendJson(res, 200, view);
    return true;
  }

  const spCancel = SOCIAL_PROVISION_CANCEL_RE.exec(path);
  if (spCancel && req.method === "POST") {
    const view = socialProvisioner.cancel(spCancel[1]!);
    if (!view) sendError(res, 404, "not_found", "扫码会话不存在或已过期");
    else sendJson(res, 200, view);
    return true;
  }

  if (req.method === "POST" && path === "/v1/assistant/feishu/user-oauth/start") {
    const body = (await readJson(req, OAUTH_START_MAX_BODY_BYTES)) ?? {};
    const connectorId = typeof body.connectorId === "string" && body.connectorId.trim() ? body.connectorId.trim().slice(0, 64) : undefined;
    const region: FeishuOAuthRegion | undefined = body.region === "lark" ? "lark" : body.region === "feishu" ? "feishu" : undefined;
    const permissionMode = sanitizeConnectorAuthScopesMode(body.permissionMode) ?? "read_only";
    const view = await feishuUserOAuth.startReady({
      ...(connectorId ? { connectorId } : {}),
      ...(region ? { region } : {}),
      permissionMode,
      actor: actorName,
    });
    sendJson(res, 200, view);
    return true;
  }

  const fuoPoll = FEISHU_USER_OAUTH_POLL_RE.exec(path);
  if (fuoPoll && req.method === "GET") {
    const view = feishuUserOAuth.poll(fuoPoll[1]!);
    if (!view) sendError(res, 404, "not_found", "飞书个人授权会话不存在或已过期");
    else sendJson(res, 200, view);
    return true;
  }

  const fuoCancel = FEISHU_USER_OAUTH_CANCEL_RE.exec(path);
  if (fuoCancel && req.method === "POST") {
    const view = feishuUserOAuth.cancel(fuoCancel[1]!);
    if (!view) sendError(res, 404, "not_found", "飞书个人授权会话不存在或已过期");
    else sendJson(res, 200, view);
    return true;
  }

  return false;
}
