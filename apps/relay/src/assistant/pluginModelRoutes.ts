/**
 * Viewer-only HTTP route dispatcher for Plugin Dynamic Models & Assistant Capability Learning.
 * Extracted from `server.ts` to keep HTTP routing modular and strictly within file-size limits.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  PluginModelFetchDraftRequest,
  PluginModelsApiResponse,
  RpcErrorCode,
} from "@herdr-pocket/protocol";
import type { PluginCapabilityLearner } from "./pluginCapabilityLearner.ts";
import { PluginModelFetchError, type PluginModelCatalogService } from "./pluginModelCatalog.ts";

const PLUGIN_MODELS_ROUTE_RE = /^\/v1\/assistant\/plugins\/([a-z][a-z0-9-]{1,47})\/models$/;
const PLUGIN_LEARNING_ROUTE_RE = /^\/v1\/assistant\/plugins\/([a-z][a-z0-9-]{1,47})\/learning$/;
const PLUGIN_MODELS_MAX_BODY_BYTES = 32 * 1024;

export interface PluginModelRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  catalogService: PluginModelCatalogService;
  capabilityLearner: PluginCapabilityLearner;
  readJson: (req: IncomingMessage, maxBytes: number) => Promise<Record<string, unknown> | null | undefined>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}

function parseDraftRequest(body: Record<string, unknown> | null | undefined): PluginModelFetchDraftRequest {
  if (!body || typeof body !== "object") return {};
  const values =
    body.values && typeof body.values === "object" && !Array.isArray(body.values)
      ? (body.values as Record<string, string | number | boolean>)
      : undefined;
  const secrets =
    body.secrets && typeof body.secrets === "object" && !Array.isArray(body.secrets)
      ? Object.fromEntries(
          Object.entries(body.secrets as Record<string, unknown>).filter(
            ([, v]) => typeof v === "string" && v.trim().length > 0,
          ) as Array<[string, string]>,
        )
      : undefined;
  return {
    ...(values ? { values } : {}),
    ...(secrets && Object.keys(secrets).length > 0 ? { secrets } : {}),
    ...(body.force === true ? { force: true } : {}),
  };
}

/**
 * Handles:
 * - `GET  /v1/assistant/plugins/:id/models`
 * - `POST /v1/assistant/plugins/:id/models`
 * - `GET  /v1/assistant/plugins/:id/learning`
 * - `DELETE /v1/assistant/plugins/:id/learning`
 * Returns true if the request matched a plugin-model or learning route.
 */
export async function handlePluginModelRoutes(deps: PluginModelRouteDeps): Promise<boolean> {
  const { req, res, path, catalogService, capabilityLearner, readJson, sendJson, sendError } = deps;

  const modelsMatch = PLUGIN_MODELS_ROUTE_RE.exec(path);
  if (modelsMatch) {
    const pluginId = modelsMatch[1]!;
    if (!catalogService.resolveDynamicModelField(pluginId)) {
      sendError(res, 404, "not_found", `插件「${pluginId}」不支持动态模型列表`);
      return true;
    }

    if (req.method === "GET") {
      const stale = catalogService.isStale(pluginId);
      if (stale) {
        catalogService.refreshIfStale(pluginId);
      }
      const learning = capabilityLearner.getPluginLearning(pluginId);
      const payload: PluginModelsApiResponse = {
        pluginId,
        catalog: catalogService.getCatalog(pluginId),
        profiles: learning.profiles,
        usage: learning.usage,
        stale,
        refreshing: catalogService.isRefreshing(pluginId),
      };
      sendJson(res, 200, payload);
      return true;
    }

    if (req.method === "POST") {
      const rawBody = await readJson(req, PLUGIN_MODELS_MAX_BODY_BYTES);
      const draft = parseDraftRequest(rawBody);
      try {
        const catalog = await catalogService.fetchModels(pluginId, { draft, force: true });
        const profiles = capabilityLearner.profilePluginCatalog(pluginId, catalog, {
          reason: "手动拉取上游模型更新档案",
        });
        const learning = capabilityLearner.getPluginLearning(pluginId);
        const payload: PluginModelsApiResponse = {
          pluginId,
          catalog,
          profiles,
          usage: learning.usage,
          stale: false,
          refreshing: false,
        };
        sendJson(res, 200, payload);
      } catch (err) {
        if (err instanceof PluginModelFetchError) {
          const rpcCode: RpcErrorCode =
            err.code === "not_found" ? "not_found" : err.code === "bad_request" ? "bad_request" : "internal";
          sendError(res, err.status, rpcCode, err.message);
        } else {
          sendError(res, 502, "internal", err instanceof Error ? err.message : "拉取上游模型列表失败");
        }
      }
      return true;
    }
  }

  const learningMatch = PLUGIN_LEARNING_ROUTE_RE.exec(path);
  if (learningMatch) {
    const pluginId = learningMatch[1]!;
    if (req.method === "GET") {
      sendJson(res, 200, capabilityLearner.getPluginLearning(pluginId));
      return true;
    }
    if (req.method === "DELETE") {
      const reset = capabilityLearner.resetPluginLearning(pluginId);
      sendJson(res, 200, { ok: true, ...reset });
      return true;
    }
  }

  return false;
}
