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
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;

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

  const learningFor = (pluginId: string) => {
    const saved = capabilityLearner.getPluginLearning(pluginId);
    if (!catalogService.isInherited(pluginId)) return saved;
    const catalog = catalogService.getCatalog(pluginId);
    const profiles = catalog ? capabilityLearner.buildPreviewProfiles(pluginId, catalog) : [];
    return { ...saved, profiles, usage: [], updatedAt: catalog?.fetchedAt ?? 0 };
  };

  const modelsMatch = PLUGIN_MODELS_ROUTE_RE.exec(path);
  if (modelsMatch) {
    const pluginId = modelsMatch[1]!;
    if (!catalogService.resolveDynamicModelField(pluginId)) {
      sendError(res, HTTP_NOT_FOUND, "not_found", `插件「${pluginId}」不支持动态模型列表`);
      return true;
    }

    if (req.method === "GET") {
      const stale = catalogService.isStale(pluginId);
      if (stale) catalogService.refreshIfStale(pluginId);
      const learning = learningFor(pluginId);
      const payload: PluginModelsApiResponse = {
        pluginId,
        catalog: catalogService.getCatalog(pluginId),
        profiles: learning.profiles,
        usage: learning.usage,
        stale,
        refreshing: catalogService.isRefreshing(pluginId),
      };
      sendJson(res, HTTP_OK, payload);
      return true;
    }

    if (req.method === "POST") {
      const rawBody = await readJson(req, PLUGIN_MODELS_MAX_BODY_BYTES);
      const draft = parseDraftRequest(rawBody);
      try {
        const fetched = await catalogService.fetchModelsWithMeta(pluginId, { draft, force: true });
        const learning = learningFor(pluginId);
        // Ephemeral unsaved draft previews NEVER mutate persisted learning state or assistant memory.
        // Non-ephemeral fetches skip re-profiling when `onCatalogUpdated` already profiled once.
        const profiles = fetched.ephemeral
          ? capabilityLearner.buildPreviewProfiles(pluginId, fetched.snapshot)
          : fetched.profiledByHook
            ? learning.profiles
            : capabilityLearner.profilePluginCatalog(pluginId, fetched.snapshot, {
                reason: "手动拉取上游模型更新档案",
              });
        const payload: PluginModelsApiResponse = {
          pluginId,
          catalog: fetched.snapshot,
          profiles,
          usage: learning.usage,
          stale: false,
          refreshing: false,
        };
        sendJson(res, HTTP_OK, payload);
      } catch (err) {
        if (err instanceof PluginModelFetchError) {
          const rpcCode: RpcErrorCode =
            err.code === "not_found" ? "not_found" : err.code === "bad_request" ? "bad_request" : "internal";
          sendError(res, err.status, rpcCode, err.message);
        } else {
          sendError(res, HTTP_BAD_GATEWAY, "internal", err instanceof Error ? err.message : "拉取上游模型列表失败");
        }
      }
      return true;
    }
  }

  const learningMatch = PLUGIN_LEARNING_ROUTE_RE.exec(path);
  if (learningMatch) {
    const pluginId = learningMatch[1]!;
    if (req.method === "GET") {
      sendJson(res, HTTP_OK, learningFor(pluginId));
      return true;
    }
    if (req.method === "DELETE") {
      const reset = capabilityLearner.resetPluginLearning(pluginId);
      sendJson(res, HTTP_OK, { ok: true, ...reset });
      return true;
    }
  }

  return false;
}
