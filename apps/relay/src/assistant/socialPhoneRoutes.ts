/**
 * Authenticated Relay HTTP route dispatcher for `/v1/assistant/social-phone/*`.
 *
 * Routes:
 * - GET  /v1/assistant/social-phone/state
 * - POST /v1/assistant/social-phone/threads/:threadId/reply
 * - POST /v1/assistant/social-phone/threads/:threadId/takeover
 * - POST /v1/assistant/social-phone/threads/:threadId/promote
 * - POST /v1/assistant/social-phone/threads/:threadId/read
 * - POST /v1/assistant/social-phone/approvals/:approvalId
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { isSocialPhoneChannel, type RpcErrorCode } from "@herdr-pocket/protocol";
import { SOCIAL_PHONE_AVATAR_PATH_PREFIX } from "./feishuAvatarProfile.ts";
import type { SocialPhoneService } from "./socialPhoneService.ts";
import { SocialPhoneStoreError } from "./socialPhoneStore.ts";

const SOCIAL_PHONE_PREFIX = "/v1/assistant/social-phone";
const STATE_PATH = `${SOCIAL_PHONE_PREFIX}/state`;
const THREAD_REPLY_RE = /^\/v1\/assistant\/social-phone\/threads\/([^/]+)\/reply$/;
const THREAD_TAKEOVER_RE = /^\/v1\/assistant\/social-phone\/threads\/([^/]+)\/takeover$/;
const THREAD_PROMOTE_RE = /^\/v1\/assistant\/social-phone\/threads\/([^/]+)\/promote$/;
const THREAD_READ_RE = /^\/v1\/assistant\/social-phone\/threads\/([^/]+)\/read$/;
const THREAD_HISTORY_RE = /^\/v1\/assistant\/social-phone\/threads\/([^/]+)\/history$/;
const APPROVAL_ACTION_RE = /^\/v1\/assistant\/social-phone\/approvals\/([^/]+)$/;
const MAX_SOCIAL_PHONE_BODY_BYTES = 64 * 1024;

export interface SocialPhoneRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  actorName: string;
  service: SocialPhoneService;
  readJson: (req: IncomingMessage, maxBytes: number) => Promise<Record<string, unknown> | null | undefined>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function handleSocialPhonePublicAvatarRoute(deps: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  service: SocialPhoneService;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}): Promise<boolean> {
  const { req, res, path, service, sendError } = deps;
  if (!path.startsWith(SOCIAL_PHONE_AVATAR_PATH_PREFIX)) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendError(res, 405, "bad_request", "method not allowed");
    return true;
  }
  const key = path.slice(SOCIAL_PHONE_AVATAR_PATH_PREFIX.length);
  if (!key || key.includes("/")) {
    sendError(res, 404, "not_found", "not found");
    return true;
  }
  const hit = await service.avatars.proxy.readByKey(key);
  if (!hit) {
    sendError(res, 404, "not_found", "头像资源不存在或已过期");
    return true;
  }
  res.writeHead(200, {
    "Content-Type": hit.contentType,
    "Content-Length": hit.bytes.byteLength,
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(req.method === "HEAD" ? undefined : hit.bytes);
  return true;
}

export async function handleSocialPhoneRoutes(deps: SocialPhoneRouteDeps): Promise<boolean> {
  const { req, res, path, actorName, service, readJson, sendJson, sendError } = deps;
  if (path !== STATE_PATH && !path.startsWith(`${SOCIAL_PHONE_PREFIX}/`)) {
    return false;
  }

  try {
    // 1. GET /v1/assistant/social-phone/state
    if (path === STATE_PATH) {
      if (req.method !== "GET") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const parsed = new URL(req.url ?? path, "http://localhost");
      const assistantId = parsed.searchParams.get("assistantId")?.trim() || undefined;
      const rawChannel = parsed.searchParams.get("channel")?.trim() || undefined;
      const channel = rawChannel && isSocialPhoneChannel(rawChannel) ? rawChannel : undefined;
      const rawLimit = Number(parsed.searchParams.get("limit") ?? "");
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;
      const id = parsed.searchParams.get("beforeId");
      const before = id === null ? undefined : { id, at: Number(parsed.searchParams.get("beforeAt") ?? NaN) };
      const summary = parsed.searchParams.get("summary") === "1";
      sendJson(res, 200, service.getState({ assistantId, channel, limit, before, summary }));
      return true;
    }

    const history = THREAD_HISTORY_RE.exec(path);
    if (history) {
      if (req.method !== "GET") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const params = new URL(req.url ?? path, "http://localhost").searchParams;
      const thread = service.earlierMessages(decodeSegment(history[1]!), params.get("before") ?? "",
        params.get("assistantId") ?? "", params.get("generationUid") ?? undefined);
      sendJson(res, 200, { ok: true, thread });
      return true;
    }

    // 2. POST /v1/assistant/social-phone/threads/:threadId/reply
    const replyMatch = THREAD_REPLY_RE.exec(path);
    if (replyMatch) {
      if (req.method !== "POST") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const threadId = decodeSegment(replyMatch[1]!);
      const body = (await readJson(req, MAX_SOCIAL_PHONE_BODY_BYTES)) ?? {};
      const text = typeof body.text === "string" ? body.text : "";
      const replyToMessageId = typeof body.replyToMessageId === "string" ? body.replyToMessageId.trim() || undefined : undefined;
      const takeOver = typeof body.takeOver === "boolean" ? body.takeOver : undefined;
      const timeoutMs = typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined;
      const outcome = await service.replyToThread({
        threadId,
        text,
        replyToMessageId,
        ...(takeOver !== undefined ? { takeOver } : {}),
        actor: actorName,
        timeoutMs,
      });
      const status =
        outcome.deliveryState === "sent"
          ? 200
          : outcome.deliveryState === "unverified"
            ? 202
            : 502;
      sendJson(res, status, outcome);
      return true;
    }

    // 3. POST /v1/assistant/social-phone/threads/:threadId/takeover
    const takeoverMatch = THREAD_TAKEOVER_RE.exec(path);
    if (takeoverMatch) {
      if (req.method !== "POST") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const threadId = decodeSegment(takeoverMatch[1]!);
      const body = (await readJson(req, MAX_SOCIAL_PHONE_BODY_BYTES)) ?? {};
      const takenOver = typeof body.takenOver === "boolean" ? body.takenOver : undefined;
      const thread = service.setTakeover(threadId, takenOver, actorName);
      sendJson(res, 200, { ok: true, thread });
      return true;
    }

    // 4. POST /v1/assistant/social-phone/threads/:threadId/promote
    const promoteMatch = THREAD_PROMOTE_RE.exec(path);
    if (promoteMatch) {
      if (req.method !== "POST") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const threadId = decodeSegment(promoteMatch[1]!);
      const body = (await readJson(req, MAX_SOCIAL_PHONE_BODY_BYTES)) ?? {};
      const result = service.promoteThreadToMainChat({
        threadId,
        confirmed: body.confirmed === true,
        excerpt: typeof body.excerpt === "string" ? body.excerpt : undefined,
        messageIds: Array.isArray(body.messageIds)
          ? body.messageIds.filter((x): x is string => typeof x === "string")
          : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
        actor: actorName,
      });
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    // 5. POST /v1/assistant/social-phone/threads/:threadId/read
    const readMatch = THREAD_READ_RE.exec(path);
    if (readMatch) {
      if (req.method !== "POST") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const threadId = decodeSegment(readMatch[1]!);
      const body = (await readJson(req, MAX_SOCIAL_PHONE_BODY_BYTES)) ?? {};
      const visible = body.visibleMessageIds ?? [];
      if (!Array.isArray(visible) || !visible.every(id => typeof id === "string")) {
        sendError(res, 400, "bad_request", "已读消息范围无效");
        return true;
      }
      const thread = service.markThreadRead(threadId, visible);
      sendJson(res, 200, { ok: true, thread });
      return true;
    }

    // 6. POST /v1/assistant/social-phone/approvals/:approvalId
    const approvalMatch = APPROVAL_ACTION_RE.exec(path);
    if (approvalMatch) {
      if (req.method !== "POST") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const approvalId = decodeSegment(approvalMatch[1]!);
      const body = (await readJson(req, MAX_SOCIAL_PHONE_BODY_BYTES)) ?? {};
      const rawAction = typeof body.action === "string" ? body.action.trim() : "";
      if (rawAction !== "approve" && rawAction !== "edit_and_send" && rawAction !== "reject") {
        sendError(res, 400, "bad_request", "action 必须是 approve、edit_and_send 或 reject");
        return true;
      }
      const text = typeof body.text === "string" ? body.text : undefined;
      const expectedVersion = typeof body.version === "number" && Number.isInteger(body.version) ? body.version : undefined;
      const timeoutMs = typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined;
      const outcome = await service.resolveApproval({
        approvalId,
        action: rawAction,
        text,
        expectedVersion,
        actor: actorName,
        timeoutMs,
      });
      const status =
        outcome.ok
          ? 200
          : outcome.deliveryState === "unverified"
            ? 202
            : 502;
      sendJson(res, status, outcome);
      return true;
    }

    return false;
  } catch (err) {
    if (err instanceof SocialPhoneStoreError) {
      sendError(res, err.status, err.code, err.message);
      return true;
    }
    sendError(res, 400, "bad_request", err instanceof Error ? err.message : String(err));
    return true;
  }
}
