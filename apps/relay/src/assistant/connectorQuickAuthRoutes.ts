/**
 * Viewer-only HTTP route dispatcher for all Connector Setup Card & Zero-Friction
 * Quick-Auth endpoints:
 * - `POST /v1/assistant/connectors/setup-card`
 * - `POST /v1/assistant/connectors/quick-auth/start`
 * - `GET  /v1/assistant/connectors/quick-auth/:id`
 * - `POST /v1/assistant/connectors/quick-auth/:id/cancel`
 * - `POST /v1/assistant/connectors/discover`
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizeConnectorKind, type RpcErrorCode } from "@herdr-pocket/protocol";
import { ConfigError } from "./configContract.ts";
import type { ConnectorQuickAuthManager } from "./connectorQuickAuth.ts";
import type { ConnectorSetupFlow } from "./connectorSetupFlow.ts";

const QUICK_AUTH_POLL_RE = /^\/v1\/assistant\/connectors\/quick-auth\/(cqa_[A-Za-z0-9_-]{4,36})$/;
const QUICK_AUTH_CANCEL_RE = /^\/v1\/assistant\/connectors\/quick-auth\/(cqa_[A-Za-z0-9_-]{4,36})\/cancel$/;
const SETUP_CARD_MAX_BODY_BYTES = 16 * 1024;
const QUICK_AUTH_MAX_BODY_BYTES = 8 * 1024;

export interface ConnectorQuickAuthRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  actorName: string;
  connectorSetupFlow: ConnectorSetupFlow;
  connectorQuickAuth: ConnectorQuickAuthManager;
  readJson: (req: IncomingMessage, maxBytes: number) => Promise<Record<string, unknown> | null | undefined>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}

function resolveBaseOrigin(req: IncomingMessage): string | undefined {
  const host = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
  if (!host || /[\r\n\s/\\@?#]/.test(host)) return undefined;
  const protoHeader = typeof req.headers["x-forwarded-proto"] === "string" ? req.headers["x-forwarded-proto"].split(",")[0]?.trim().toLowerCase() : "";
  const isLoopbackHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host);
  const proto = protoHeader === "https" || protoHeader === "http" ? protoHeader : (isLoopbackHost ? "http" : "https");
  try {
    const parsed = new URL(`${proto}://${host}`);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") return undefined;
    const defaultPort = proto === "https" ? "443" : "80";
    const normHost = host.toLowerCase();
    if (parsed.host.toLowerCase() !== normHost && `${parsed.hostname.toLowerCase()}:${defaultPort}` !== normHost) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/** Handles connector setup-card, quick-auth, and auto-discovery routes; returns true if matched. */
export async function handleConnectorQuickAuthRoutes(deps: ConnectorQuickAuthRouteDeps): Promise<boolean> {
  const { req, res, path, actorName, connectorSetupFlow, connectorQuickAuth, readJson, sendJson, sendError } = deps;

  if (req.method === "POST" && path === "/v1/assistant/connectors/setup-card") {
    try {
      const result = await connectorSetupFlow.submitSetupCard((await readJson(req, SETUP_CARD_MAX_BODY_BYTES)) ?? {}, actorName);
      sendJson(res, result.ok ? 200 : 400, result.ok ? result : { ...result, error: { code: "bad_request", message: result.message } });
    } catch (err) {
      if (err instanceof ConfigError) sendError(res, err.status, err.code, err.message);
      else throw err;
    }
    return true;
  }

  if (req.method === "POST" && path === "/v1/assistant/connectors/quick-auth/start") {
    try {
      const body = (await readJson(req, QUICK_AUTH_MAX_BODY_BYTES)) ?? {};
      const kind = normalizeConnectorKind(body.connectorKind ?? body.kind);
      if (!kind) {
        sendError(res, 400, "bad_request", "暂不支持该外部连接类型的快捷授权");
        return true;
      }
      const setupId = typeof body.setupId === "string" && body.setupId.trim() ? body.setupId.trim().slice(0, 64) : undefined;
      const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 64) : undefined;
      const source = body.source === "settings" ? "settings" : "inline_card";
      const view = await connectorQuickAuth.startQuickAuth({
        connectorKind: kind,
        actor: actorName,
        ...(setupId ? { setupId } : {}),
        ...(label ? { label } : {}),
        source,
        ...(resolveBaseOrigin(req) ? { baseOrigin: resolveBaseOrigin(req) } : {}),
      });
      if (view.signingSecret) res.setHeader("cache-control", "no-store");
      sendJson(res, 200, view);
    } catch (err) {
      if (err instanceof ConfigError) sendError(res, err.status, err.code, err.message);
      else throw err;
    }
    return true;
  }

  const pollMatch = QUICK_AUTH_POLL_RE.exec(path);
  if (pollMatch && req.method === "GET") {
    const view = connectorQuickAuth.poll(pollMatch[1]!);
    if (!view) sendError(res, 404, "not_found", "快捷授权会话不存在或已过期");
    else sendJson(res, 200, view);
    return true;
  }

  const cancelMatch = QUICK_AUTH_CANCEL_RE.exec(path);
  if (cancelMatch && req.method === "POST") {
    const view = connectorQuickAuth.cancel(cancelMatch[1]!);
    if (!view) sendError(res, 404, "not_found", "快捷授权会话不存在或已过期");
    else sendJson(res, 200, view);
    return true;
  }

  if (req.method === "POST" && path === "/v1/assistant/connectors/discover") {
    try {
      const body = (await readJson(req, QUICK_AUTH_MAX_BODY_BYTES)) ?? {};
      const result = await connectorQuickAuth.discoverConnector(body, actorName);
      sendJson(res, result.ok ? 200 : 400, result.ok ? result : { ...result, error: { code: "bad_request", message: result.message } });
    } catch (err) {
      if (err instanceof ConfigError) sendError(res, err.status, err.code, err.message);
      else throw err;
    }
    return true;
  }

  return false;
}
