/**
 * Viewer-only HTTP route dispatcher for `/v1/assistant/project-bots*`.
 * Mounted via a single delegation line in `apps/relay/src/server.ts`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  PROJECT_BOT_API_PREFIX, PROJECT_BOT_OVERVIEW_PATH, isValidProjectItemStatus,
  type AdvisorRiskTier, type AdvisorTriggerKind, type ProjectAlignmentSpec,
  type ProjectHandoverMessage, type ProjectItemCardKind, type ProjectItemReply,
  type ProjectItemStatus, type RpcErrorCode,
} from "@herdr-pocket/protocol";
import type { ProjectBotRuntime } from "./projectBotRuntime.ts";
import { ProjectBotStoreError, type UpdateProjectBotPatch } from "./projectBotStore.ts";
import { handleBotCollaborationRoutes } from "./botCollaborationRoutes.ts";
import { profilePatch, required } from "./botCollaborationProfile.ts";
import { MAX_PROJECT_BOT_BODY_BYTES } from "./botCollaborationRuntime.ts";

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_INTERNAL = 500;

const BOT_ID_RE = /^\/v1\/assistant\/project-bots\/([a-z0-9][a-z0-9_-]{1,63})$/;
const BOT_ITEMS_RE = /^\/v1\/assistant\/project-bots\/([a-z0-9][a-z0-9_-]{1,63})\/items$/;
const BOT_ITEM_ONE_RE = /^\/v1\/assistant\/project-bots\/([a-z0-9][a-z0-9_-]{1,63})\/items\/([a-zA-Z0-9_-]{2,80})$/;
const BOT_ITEM_REPLY_RE = /^\/v1\/assistant\/project-bots\/([a-z0-9][a-z0-9_-]{1,63})\/items\/([a-zA-Z0-9_-]{2,80})\/reply$/;
const BOT_HANDOVER_RE = /^\/v1\/assistant\/project-bots\/([a-z0-9][a-z0-9_-]{1,63})\/hand-to-bot$/;
const BOT_ADVISOR_RE = /^\/v1\/assistant\/project-bots\/([a-z0-9][a-z0-9_-]{1,63})\/advisor\/consult$/;

const VALID_TRIGGERS = new Set<AdvisorTriggerKind>(["direct_mention", "pm_tradeoff", "circuit_breaker", "one_way_door", "attack_premise"]);
const VALID_RISK_TIERS = new Set<AdvisorRiskTier>(["T0", "T1", "T2", "T3"]);

export interface ProjectBotRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  runtime: ProjectBotRuntime;
  actorName?: string;
  authorized?: () => boolean;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown> | null | undefined>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}

function parseQueryStatus(reqUrl: string | undefined): ProjectItemStatus | undefined {
  if (!reqUrl?.includes("?")) return undefined;
  try {
    const status = new URL(reqUrl, "http://localhost").searchParams.get("status");
    return status && isValidProjectItemStatus(status) ? status : undefined;
  } catch { return undefined; }
}

function asAlignment(raw: unknown): Partial<ProjectAlignmentSpec> | undefined {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<ProjectAlignmentSpec>) : undefined;
}

/** Rejects any `:projectId` write whose body carries a conflicting `projectId` with HTTP 403. */
function assertBodyProjectScope(urlProjectId: string, body: Record<string, unknown>): void {
  if (body.projectId === undefined || body.projectId === null) return;
  const candidate = typeof body.projectId === "string" ? body.projectId.trim().toLowerCase() : String(body.projectId).trim().toLowerCase();
  if (candidate !== urlProjectId) {
    throw new ProjectBotStoreError(HTTP_FORBIDDEN, "forbidden", "请求体中的项目标识与目标项目不一致，禁止跨项目写入");
  }
}

function botPatch(body: Record<string, unknown>): UpdateProjectBotPatch {
  return {
    ...profilePatch(body),
    ...(typeof body.name === "string" ? { name: body.name } : {}),
    ...(typeof body.repoPath === "string" ? { repoPath: body.repoPath } : {}),
    ...(typeof body.color === "string" ? { color: body.color } : {}),
    ...(typeof body.soulSummary === "string" ? { soulSummary: body.soulSummary } : {}),
    ...(typeof body.memorySummary === "string" ? { memorySummary: body.memorySummary } : {}),
    ...(Array.isArray(body.secretGrants) ? { secretGrants: body.secretGrants as string[] } : {}),
    ...(typeof body.advisorEnabled === "boolean" ? { advisorEnabled: body.advisorEnabled } : {}),
    ...(body.setActive === true ? { setActive: true } : {}),
  };
}

/** Handles all `/v1/assistant/project-bots*` endpoints. Returns true when matched. */
export async function handleProjectBotRoutes(deps: ProjectBotRouteDeps): Promise<boolean> {
  const { req, res, path, runtime, actorName, sendJson, sendError } = deps;
  const revoked = new Error("设备权限已失效");
  const readJson: ProjectBotRouteDeps["readJson"] = async (request, limit) => {
    const body = await deps.readJson(request, limit);
    if (deps.authorized && !deps.authorized()) throw revoked;
    if (!body && request.method !== "DELETE" && !path.endsWith("/stop")) {
      throw new ProjectBotStoreError(HTTP_BAD_REQUEST, "bad_request", "请提供有效的请求内容");
    }
    return body;
  };
  try {
    if (path !== PROJECT_BOT_API_PREFIX && !path.startsWith(`${PROJECT_BOT_API_PREFIX}/`)) {
      return await handleBotCollaborationRoutes({ ...deps, readJson });
    }
    if (path === PROJECT_BOT_OVERVIEW_PATH) {
      if (req.method !== "GET") { sendError(res, HTTP_METHOD_NOT_ALLOWED, "bad_request", "method not allowed"); return true; }
      sendJson(res, HTTP_OK, runtime.getOverviewSnapshot());
      return true;
    }

    if (path === PROJECT_BOT_API_PREFIX && req.method === "PATCH") {
      const body = (await readJson(req, MAX_PROJECT_BOT_BODY_BYTES)) ?? {};
      if (typeof body.projectId !== "string" || !BOT_ID_RE.test(PROJECT_BOT_API_PREFIX + "/" + body.projectId)) {
        throw new ProjectBotStoreError(HTTP_BAD_REQUEST, "bad_request", "请指定项目");
      }
      sendJson(res, HTTP_OK, runtime.updateBot(body.projectId, botPatch(body)));
      return true;
    }
    if (path === PROJECT_BOT_API_PREFIX) {
      if (req.method === "GET") { sendJson(res, HTTP_OK, runtime.listBots()); return true; }
      if (req.method === "POST") {
        const body = ((await readJson(req, MAX_PROJECT_BOT_BODY_BYTES)) ?? {}) as Record<string, unknown>;
        const bot = runtime.createBot({
          ...profilePatch(body),
          projectId: typeof body.projectId === "string" ? body.projectId : undefined,
          name: typeof body.name === "string" ? body.name : "",
          repoPath: typeof body.repoPath === "string" ? body.repoPath : "",
          color: typeof body.color === "string" ? body.color : undefined,
          soulSummary: typeof body.soulSummary === "string" ? body.soulSummary : undefined,
          memorySummary: typeof body.memorySummary === "string" ? body.memorySummary : undefined,
          secretGrants: Array.isArray(body.secretGrants) ? (body.secretGrants as string[]) : undefined,
          advisorEnabled: typeof body.advisorEnabled === "boolean" ? body.advisorEnabled : undefined,
        });
        sendJson(res, HTTP_CREATED, { bot });
        return true;
      }
      sendError(res, HTTP_METHOD_NOT_ALLOWED, "bad_request", "method not allowed");
      return true;
    }

    const botMatch = BOT_ID_RE.exec(path);
    if (botMatch) {
      const projectId = botMatch[1]!;
      if (req.method === "GET") {
        const bot = runtime.getBot(projectId);
        if (!bot) sendError(res, HTTP_NOT_FOUND, "not_found", `项目经理「${projectId}」不存在`);
        else sendJson(res, HTTP_OK, { bot });
        return true;
      }
      if (req.method === "PATCH") {
        const body = ((await readJson(req, MAX_PROJECT_BOT_BODY_BYTES)) ?? {}) as Record<string, unknown>;
        assertBodyProjectScope(projectId, body);
        sendJson(res, HTTP_OK, runtime.updateBot(projectId, botPatch(body)));
        return true;
      }
      if (req.method === "DELETE") {
        if (!runtime.deleteBot(projectId)) sendError(res, HTTP_NOT_FOUND, "not_found", `项目经理「${projectId}」不存在`);
        else sendJson(res, HTTP_OK, { ok: true, deleted: true });
        return true;
      }
      sendError(res, HTTP_METHOD_NOT_ALLOWED, "bad_request", "method not allowed");
      return true;
    }

    const itemsMatch = BOT_ITEMS_RE.exec(path);
    if (itemsMatch) {
      const projectId = itemsMatch[1]!;
      if (req.method === "GET") {
        sendJson(res, HTTP_OK, { projectId, items: runtime.listItems(projectId, parseQueryStatus(req.url)) });
        return true;
      }
      if (req.method === "POST") {
        const body = ((await readJson(req, MAX_PROJECT_BOT_BODY_BYTES)) ?? {}) as Record<string, unknown>;
        assertBodyProjectScope(projectId, body);
        const item = runtime.createItem(projectId, {
          itemId: typeof body.itemId === "string" ? body.itemId : undefined,
          title: typeof body.title === "string" ? body.title : "",
          summary: typeof body.summary === "string" ? body.summary : undefined,
          status: isValidProjectItemStatus(body.status) ? body.status : undefined,
          cardKind: typeof body.cardKind === "string" ? (body.cardKind as ProjectItemCardKind) : undefined,
          alignment: asAlignment(body.alignment),
          sameErrorFailureCount: typeof body.sameErrorFailureCount === "number" ? body.sameErrorFailureCount : undefined,
          reviewRounds: typeof body.reviewRounds === "number" ? body.reviewRounds : undefined,
        });
        sendJson(res, HTTP_CREATED, { item });
        return true;
      }
      sendError(res, HTTP_METHOD_NOT_ALLOWED, "bad_request", "method not allowed");
      return true;
    }

    const oneItemMatch = BOT_ITEM_ONE_RE.exec(path);
    if (oneItemMatch) {
      if (req.method !== "GET") { sendError(res, HTTP_METHOD_NOT_ALLOWED, "bad_request", "method not allowed"); return true; }
      const item = runtime.getItem(oneItemMatch[1]!, oneItemMatch[2]!);
      sendJson(res, HTTP_OK, { item, execution: runtime.store.collaboration.execution(item.itemId) });
      return true;
    }

    const replyMatch = BOT_ITEM_REPLY_RE.exec(path);
    if (replyMatch) {
      if (req.method !== "POST") { sendError(res, HTTP_METHOD_NOT_ALLOWED, "bad_request", "method not allowed"); return true; }
      const projectId = replyMatch[1]!;
      const body = ((await readJson(req, MAX_PROJECT_BOT_BODY_BYTES)) ?? {}) as Record<string, unknown>;
      assertBodyProjectScope(projectId, body);
      const mode: ProjectItemReply["mode"] =
        body.mode === "accept_all" || body.mode === "custom_reply" || body.mode === "advisor_decision" || body.mode === "system"
          ? body.mode : "custom_reply";
      // Server NEVER reads `validateAlignment` from client payloads to prevent alignment-gate bypass.
      sendJson(res, HTTP_OK, await runtime.replyWithReceipt(projectId, replyMatch[2]!, {
        requestId: body.requestId === undefined ? undefined : required(body.requestId),
        actor: actorName,
        mode,
        text: typeof body.text === "string" ? body.text : undefined,
        alignment: asAlignment(body.alignment),
        nextStatus: isValidProjectItemStatus(body.nextStatus) ? body.nextStatus : undefined,
      }));
      return true;
    }

    const handoverMatch = BOT_HANDOVER_RE.exec(path);
    if (handoverMatch) {
      if (req.method !== "POST") { sendError(res, HTTP_METHOD_NOT_ALLOWED, "bad_request", "method not allowed"); return true; }
      const projectId = handoverMatch[1]!;
      const body = ((await readJson(req, MAX_PROJECT_BOT_BODY_BYTES)) ?? {}) as Record<string, unknown>;
      assertBodyProjectScope(projectId, body);
      const out = runtime.handToBot(projectId, {
        title: typeof body.title === "string" ? body.title : undefined,
        summary: typeof body.summary === "string" ? body.summary : undefined,
        sourceSessionKey: typeof body.sourceSessionKey === "string" ? body.sourceSessionKey : "",
        sourceAgentKey: typeof body.sourceAgentKey === "string" ? body.sourceAgentKey : undefined,
        messages: Array.isArray(body.messages) ? (body.messages as ProjectHandoverMessage[]) : [],
        alignment: asAlignment(body.alignment),
        status: isValidProjectItemStatus(body.status) ? body.status : undefined,
        cardKind: typeof body.cardKind === "string" ? (body.cardKind as ProjectItemCardKind) : undefined,
      });
      sendJson(res, out.deduplicated ? HTTP_OK : HTTP_CREATED, out);
      return true;
    }

    const advisorMatch = BOT_ADVISOR_RE.exec(path);
    if (advisorMatch) {
      if (req.method !== "POST") { sendError(res, HTTP_METHOD_NOT_ALLOWED, "bad_request", "method not allowed"); return true; }
      const projectId = advisorMatch[1]!;
      const body = ((await readJson(req, MAX_PROJECT_BOT_BODY_BYTES)) ?? {}) as Record<string, unknown>;
      assertBodyProjectScope(projectId, body);
      const question = typeof body.question === "string" ? body.question.trim() : "";
      if (!question) { sendError(res, HTTP_BAD_REQUEST, "bad_request", "顾问咨询问题不能为空"); return true; }
      sendJson(res, HTTP_OK, await runtime.consultAdvisor(projectId, {
        itemId: typeof body.itemId === "string" ? body.itemId : undefined,
        trigger: typeof body.trigger === "string" && VALID_TRIGGERS.has(body.trigger as AdvisorTriggerKind) ? (body.trigger as AdvisorTriggerKind) : undefined,
        riskTier: typeof body.riskTier === "string" && VALID_RISK_TIERS.has(body.riskTier as AdvisorRiskTier) ? (body.riskTier as AdvisorRiskTier) : undefined,
        explicitUserAsk: typeof body.explicitUserAsk === "boolean" ? body.explicitUserAsk : undefined,
        question,
        options: Array.isArray(body.options) ? body.options.map((v) => String(v)) : undefined,
        contextSummary: typeof body.contextSummary === "string" ? body.contextSummary : undefined,
      }));
      return true;
    }

    sendError(res, HTTP_NOT_FOUND, "not_found", "not found");
    return true;
  } catch (err) {
    if (err === revoked) sendError(res, 401, "unauthorized", revoked.message);
    else if (err instanceof ProjectBotStoreError) {
      sendJson(res, err.status, { error: { code: err.code, message: err.message }, ...(err.details ?? {}) });
    } else {
      sendError(res, HTTP_INTERNAL, "internal", err instanceof Error ? err.message : "项目经理服务处理失败");
    }
    return true;
  }
}
