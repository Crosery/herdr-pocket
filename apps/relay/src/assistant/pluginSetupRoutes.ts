/** Viewer settings routes. There is intentionally no assistant tool or chat entry point. */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  parsePluginSetupApplyRequest, parsePluginSetupDiagnoseRequest, parsePluginSetupPrepareRequest,
  type AssistantPluginConfigPatch, type AssistantPluginHealth, type Device, type RpcErrorCode,
} from "@herdr-pocket/protocol";
import { DEFAULT_MAX_HTTP_JSON_BODY, extractBearerToken } from "../httpAuth.ts";
import { ConfigError } from "./configstore.ts";
import { normalizePlugins } from "./plugins.ts";
import { applyPluginSetup, preparePluginSetup } from "./pluginSetupPlan.ts";
import { CATALOG_PROOF_SUMMARY, catalogEvidence, observeSetup, type PluginSetupContext } from "./pluginSetupState.ts";

interface PluginSetupRoutes extends Omit<PluginSetupContext, "scope" | "actor" | "reauthorize"> {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  auth: Device | "admin";
  authenticate: () => Device | "admin" | null;
  onConfigSaved: (pluginId: string) => void;
  readJson: (req: IncomingMessage, limit: number) => Promise<Record<string, unknown> | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}

const PLUGIN_ACTION = /^\/v1\/assistant\/plugins\/([a-z][a-z0-9-]{1,47})\/(config|test|setup\/(?:diagnose|prepare|apply))$/;

function recheck(deps: PluginSetupRoutes) {
  const { auth } = deps;
  const current = deps.authenticate();
  if (current === "admin" && auth === "admin") return;
  if (current && current !== "admin" && auth !== "admin" && auth.kind === "viewer" &&
      current.kind === "viewer" && current.id === auth.id && current.createdAt === auth.createdAt) return;
  throw new ConfigError(401, "unauthorized", "设备权限已失效");
}

function interactive(deps: PluginSetupRoutes): PluginSetupContext {
  const bearer = extractBearerToken(deps.req);
  if (!bearer) throw new ConfigError(401, "unauthorized", "请从已登录的插件详情确认");
  const { auth, config, store, assistant, runtime, catalogService, devices, readComputerUse } = deps;
  const actor = auth === "admin" ? "admin" : auth.id;
  const scope = config.hmacAnchor(JSON.stringify(["plugin-setup/session", actor, bearer]));
  return { scope, actor, config, store, assistant, runtime, catalogService, devices, readComputerUse, reauthorize: () => recheck(deps) };
}

function requireInput<T>(parsed: T | null): T {
  if (!parsed) throw new ConfigError(400, "bad_request", "插件设置请求无效，请使用详情中的选项");
  return parsed;
}

function legacyPatch(body: Record<string, unknown>): AssistantPluginConfigPatch {
  const map = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if ((body.values !== undefined && !map(body.values)) || (body.secrets !== undefined && !map(body.secrets))) {
    throw new ConfigError(400, "bad_request", "插件参数格式无效");
  }
  return {
    ...(map(body.values) ? { values: body.values as AssistantPluginConfigPatch["values"] } : {}),
    ...(map(body.secrets) ? { secrets: body.secrets as AssistantPluginConfigPatch["secrets"] } : {}),
  };
}

async function dispatch(deps: PluginSetupRoutes, id: string, action: string, body: Record<string, unknown>) {
  if (action === "setup/diagnose") {
    const request = requireInput(parsePluginSetupDiagnoseRequest(body));
    return (await observeSetup(interactive(deps), id, request.deviceId)).diagnosis;
  }
  if (action === "setup/prepare") {
    return preparePluginSetup(interactive(deps), id, requireInput(parsePluginSetupPrepareRequest(body)));
  }
  if (action === "setup/apply") {
    return applyPluginSetup(interactive(deps), id, requireInput(parsePluginSetupApplyRequest(body)));
  }
  if (action === "test" && Object.hasOwn(body, "planId")) {
    const input = requireInput(parsePluginSetupApplyRequest(body));
    const result = await applyPluginSetup(interactive(deps), id, input, "test");
    const { readiness, verificationLevel, evidence, checkedAt } = result.diagnosis;
    return { ok: result.ok, state: readiness, verificationLevel, evidence, checkedAt, message: result.summary } satisfies AssistantPluginHealth;
  }
  const { assistant, runtime, config, auth } = deps;
  const enabled = normalizePlugins(assistant.settings().plugins);
  const patch = legacyPatch(body);
  if (action === "config") {
    const saved = config.savePluginConfig(id, patch, auth === "admin" ? "admin" : auth.id);
    const health = await runtime.healthCheck(id, enabled);
    recheck(deps);
    deps.onConfigSaved(id);
    return { config: { ...saved, health }, health };
  }
  // Compatibility draft checks never grant network access or mutate stored settings.
  const values = Object.fromEntries(Object.entries(patch.values ?? {}).filter(
    (pair): pair is [string, string | number | boolean] => ["string", "number", "boolean"].includes(typeof pair[1]),
  ));
  const secrets = Object.fromEntries(Object.entries(patch.secrets ?? {}).filter(
    (pair): pair is [string, string] => typeof pair[1] === "string" && !!pair[1].trim(),
  ));
  return runtime.healthCheck(id, enabled, { values, secrets });
}

export async function handlePluginSetupRoutes(deps: PluginSetupRoutes): Promise<boolean> {
  const { req, res, path, sendJson, sendError } = deps;
  const list = path === "/v1/assistant/plugins/configs" && req.method === "GET";
  const match = req.method === "POST" && PLUGIN_ACTION.exec(path);
  if (!list && !match) return false;
  try {
    recheck(deps);
    if (match) {
      const raw = await deps.readJson(req, DEFAULT_MAX_HTTP_JSON_BODY);
      const empty = !req.headers["transfer-encoding"] && !Number(req.headers["content-length"] ?? 0);
      const body = raw ?? requireInput(empty && ["test", "setup/diagnose"].includes(match[2]!) ? {} : null);
      recheck(deps);
      const payload = await dispatch(deps, match[1]!, match[2]!, body);
      recheck(deps);
      sendJson(res, 200, payload);
    } else {
      const enabled = normalizePlugins(deps.assistant.settings().plugins);
      const configs = deps.config.getPluginConfigViews();
      const health: Record<string, AssistantPluginHealth> = {};
      const viewer = extractBearerToken(req) ? interactive(deps) : undefined;
      for (const { manifest } of deps.runtime.listPlugins()) {
        const current = await deps.runtime.healthCheck(manifest.id, enabled);
        const proof = viewer && current.ok && catalogEvidence(viewer, manifest.id);
        health[manifest.id] = proof ? { ...current, ...proof, message: CATALOG_PROOF_SUMMARY } : current;
      }
      recheck(deps);
      sendJson(res, 200, { configs, health });
    }
  } catch (error) {
    if (error instanceof ConfigError) sendError(res, error.status, error.code, error.message);
    else sendError(res, 500, "internal", "未能完成插件设置，请读取当前状态");
  }
  return true;
}
