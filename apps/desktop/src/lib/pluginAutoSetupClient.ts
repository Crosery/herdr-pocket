/**
 * Typed HTTP client for deterministic in-place plugin guided setup matching
 * `packages/protocol/src/pluginSetup.ts`:
 * - POST /v1/assistant/plugins/:pluginId/setup/diagnose  (strict keys: `{ deviceId? }`)
 * - POST /v1/assistant/plugins/:pluginId/setup/prepare   (strict keys: `{ goal, deviceId?, includeLiveProbe? }`)
 * - POST /v1/assistant/plugins/:pluginId/setup/apply     (strict keys: `{ planId, planRev, requestId, confirmStepIds, deviceId? }`)
 *
 * Gracefully degrades on HTTP 404 (older relay) by synthesizing a local read-only
 * diagnosis from existing plugin health without crashing, and exposes typed 409
 * expiration/revision conflicts so UI prompts regeneration rather than silent retry.
 */
import type { OfficialAssistantPluginCatalogEntry } from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { getActiveToken, restRequest } from "./relay";
import { settingsStore } from "./store";
import {
  resolvePluginAutoReuseState,
  resolvePluginOptionalEnhancement,
  type AssistantPluginConfigWithReuse,
  type AssistantPluginHealthWithReuse,
  type PluginOptionalEnhancement,
  type PluginVerificationLevel,
} from "./pluginZeroBurdenHelper";

export type PluginSetupGoal = "configure" | "configure_and_enable";

export type PluginSetupReadiness = "ready" | "needs_config" | "error";

export type PluginSetupConfigSource = "assistant" | "manual" | "local_runtime" | "defaults";

export type PluginSetupStepKind =
  | "inherit_assistant"
  | "enable_plugin"
  | "live_probe"
  | "request_secret"
  | "local_runtime";

export interface PluginSetupDiagnosis {
  pluginId: string;
  readiness: PluginSetupReadiness;
  verificationLevel: PluginVerificationLevel;
  evidence?: "model_catalog";
  checkedAt: number;
  enabled: boolean;
  installed?: boolean;
  deviceId?: string;
  configSource: PluginSetupConfigSource;
  missingRequired: string[];
  optionalEnhancements: PluginOptionalEnhancement[];
  canReuseAssistant: boolean;
  needsHumanSecret: boolean;
  needsLocalRuntime: boolean;
  summary: string;
  /** Client-only marker when synthesized locally because the relay returned HTTP 404 or demo mode is active. */
  legacyFallback?: boolean;
}

export type PluginSetupPlanStep = {
  id: string;
  title: string;
  mayIncurCost?: boolean;
} & (
  | { kind: "inherit_assistant"; safeAuto: true; requiresHuman?: false }
  | { kind: "enable_plugin" | "live_probe" | "request_secret" | "local_runtime"; safeAuto: false; requiresHuman: true }
);

export interface PluginSetupPlan {
  planId: string;
  planRev: number;
  expiresAt: number;
  steps: PluginSetupPlanStep[];
  canAutoApply: boolean;
  diagnosis?: PluginSetupDiagnosis;
  /** Client-only marker when synthesized locally because the relay returned HTTP 404 or demo mode is active. */
  legacyFallback?: boolean;
}

export interface PluginSetupApplyRequest {
  planId: string;
  planRev: number;
  requestId: string;
  confirmStepIds: string[];
  deviceId?: string;
}

export interface PluginSetupApplyResult {
  ok: boolean;
  changed: boolean;
  pluginId: string;
  enabled: boolean;
  appliedStepIds: string[];
  diagnosis: PluginSetupDiagnosis;
  summary: string;
}

export interface PluginSetupContextInput {
  deviceId?: string;
  entry?: OfficialAssistantPluginCatalogEntry;
  enabled?: boolean;
  savedConfig?: AssistantPluginConfigWithReuse;
  fallbackHealth?: AssistantPluginHealthWithReuse;
}

export class PluginSetupConflictError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly isExpiredOrConflict = true;

  constructor(message: string, code = "conflict", httpStatus = 409) {
    super(message);
    this.name = "PluginSetupConflictError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const SETUP_API_TIMEOUT_MS = 20_000;
const FALLBACK_PLAN_TTL_MS = 5 * 60_000;
/** Strict token contract shared with relay `pluginSetup.ts` validation. */
export const PLUGIN_SETUP_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;
export const PLUGIN_SETUP_TOKEN_MAX_LEN = 128;
export const PLUGIN_SETUP_MAX_CONFIRM_STEPS = 3;

const CONFIRMABLE_APPLY_KINDS = new Set<PluginSetupStepKind>(["inherit_assistant", "enable_plugin", "live_probe"]);

let setupRequestSeq = 0;

/** Validates token fields (`planId`, `requestId`, `deviceId`, `confirmStepIds[*]`) against the strict protocol regex. */
export function isValidPluginSetupToken(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= PLUGIN_SETUP_TOKEN_MAX_LEN &&
    PLUGIN_SETUP_TOKEN_RE.test(raw)
  );
}

/** Returns true only for step kinds that can be submitted in `apply.confirmStepIds` (never secret/runtime guidance steps). */
export function isPluginSetupStepApplicable(step: Pick<PluginSetupPlanStep, "kind">): boolean {
  return CONFIRMABLE_APPLY_KINDS.has(step.kind);
}

/** Deduplicates and validates `confirmStepIds`, strictly capping at 3 valid tokens. */
export function sanitizeConfirmStepIds(ids: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const clean = raw.trim();
    if (!isValidPluginSetupToken(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= PLUGIN_SETUP_MAX_CONFIRM_STEPS) break;
  }
  return out;
}

function sanitizeOptionalDeviceId(deviceId?: string): string | undefined {
  const clean = typeof deviceId === "string" ? deviceId.trim() : "";
  return isValidPluginSetupToken(clean) ? clean : undefined;
}

function readHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const rec = err as { httpStatus?: unknown; status?: unknown };
  if (typeof rec.httpStatus === "number") return rec.httpStatus;
  if (typeof rec.status === "number") return rec.status;
  return undefined;
}

function readErrorCode(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const rec = err as { code?: unknown };
  return typeof rec.code === "string" ? rec.code : "";
}

function isNotFoundError(err: unknown): boolean {
  return readHttpStatus(err) === 404 || readErrorCode(err) === "not_found";
}

function isConflictOrExpiredError(err: unknown): boolean {
  const status = readHttpStatus(err);
  const code = readErrorCode(err).toLowerCase();
  const msg = err instanceof Error ? err.message.toLowerCase() : "";
  return (
    status === 409 ||
    status === 410 ||
    code.includes("conflict") ||
    code.includes("expired") ||
    code.includes("stale") ||
    msg.includes("expired") ||
    msg.includes("已过期") ||
    msg.includes("冲突")
  );
}

async function pluginSetupApi<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("尚未连接中转服务器");
  const token = getActiveToken() ?? undefined;
  return restRequest<T>(server, path, {
    method: "POST",
    token,
    timeoutMs: SETUP_API_TIMEOUT_MS,
    body: JSON.stringify(body),
  });
}

/** Synthesizes a local read-only diagnosis from existing health/config when an older relay returns 404 or in demo mode. */
export function synthesizeLocalPluginSetupDiagnosis(
  pluginId: string,
  ctx?: PluginSetupContextInput,
): PluginSetupDiagnosis {
  const health = ctx?.fallbackHealth ?? ctx?.savedConfig?.health;
  const entry = ctx?.entry;
  const fields = entry?.configFields ?? [];
  const autoReuse = resolvePluginAutoReuseState({ ...(ctx?.savedConfig ?? {}), health }, fields);
  const missingRequired: string[] = [];
  let needsHumanSecret = false;

  for (const field of fields) {
    if (!field.required) continue;
    if (field.type === "secret") {
      if (ctx?.savedConfig?.secrets?.[field.key]?.set !== true && !autoReuse.autoReusing) {
        missingRequired.push(field.label);
        needsHumanSecret = true;
      }
    } else {
      const val = ctx?.savedConfig?.values?.[field.key];
      if (val === undefined || val === null || String(val).trim() === "") {
        missingRequired.push(field.label);
      }
    }
  }

  if (health?.state === "needs_config" && fields.some((f) => f.type === "secret")) {
    const anySecretSet = fields.some((f) => f.type === "secret" && ctx?.savedConfig?.secrets?.[f.key]?.set === true);
    if (!anySecretSet && !autoReuse.autoReusing) needsHumanSecret = true;
  }

  const opt = resolvePluginOptionalEnhancement(health);
  const optionalEnhancements: PluginOptionalEnhancement[] = opt
    ? [{ dependencyId: opt.dependencyId, label: opt.label, ...(opt.mayIncurCost ? { mayIncurCost: true } : {}) }]
    : [];
  const needsLocalRuntime = health?.repairAction === "install_opencu";
  const verificationLevel: PluginVerificationLevel =
    health?.verificationLevel ??
    (entry?.supportsLocalFallback && health?.ok !== false
      ? "local_ready"
      : autoReuse.autoReusing
        ? "static_config"
        : "unverified");
  const readiness: PluginSetupReadiness =
    health?.state === "error"
      ? "error"
      : health?.state === "needs_config" || missingRequired.length > 0
        ? "needs_config"
        : "ready";
  const configSource: PluginSetupConfigSource = needsLocalRuntime
    ? "local_runtime"
    : autoReuse.hasCustomOverride
      ? "manual"
      : autoReuse.autoReusing
        ? "assistant"
        : "defaults";
  const cleanDeviceId = sanitizeOptionalDeviceId(ctx?.deviceId);
  const summary =
    health?.message ||
    (needsHumanSecret
      ? "当前扩展需要单独密钥，可在下方密封框直接保存"
      : autoReuse.autoReusing
        ? "可复用小羊当前模型参数，保存或启用后可再执行联网测试"
        : "已基于当前本地状态生成诊断视图（中继端暂未开启自动向导接口）");

  return {
    pluginId,
    readiness,
    verificationLevel,
    checkedAt: Date.now(),
    enabled: ctx?.enabled === true,
    ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
    configSource,
    missingRequired,
    optionalEnhancements,
    canReuseAssistant: autoReuse.autoReusing || Boolean(health?.inheritedFromAssistant),
    needsHumanSecret,
    needsLocalRuntime,
    summary,
    legacyFallback: true,
  };
}

/** Synthesizes a non-destructive local plan preview when an older relay returns 404 or in demo mode. */
export function synthesizeLocalPluginSetupPlan(
  pluginId: string,
  goal: PluginSetupGoal,
  diagnosis: PluginSetupDiagnosis,
  enabled?: boolean,
): PluginSetupPlan {
  const steps: PluginSetupPlanStep[] = [];
  if (diagnosis.canReuseAssistant) {
    steps.push({
      id: "inherit-assistant",
      kind: "inherit_assistant",
      title: "复用小羊当前主模型，无需重复填写接口与密钥",
      safeAuto: true,
      requiresHuman: false,
    });
  }
  if (goal === "configure_and_enable" && enabled !== true) {
    steps.push({
      id: "enable-plugin",
      kind: "enable_plugin",
      title: "启用当前扩展能力",
      safeAuto: false,
      requiresHuman: true,
    });
  }
  if (diagnosis.needsHumanSecret) {
    steps.push({
      id: "request-secret",
      kind: "request_secret",
      title: "在下方密封密钥框填写所需密钥",
      safeAuto: false,
      requiresHuman: true,
    });
  }
  if (diagnosis.needsLocalRuntime) {
    steps.push({
      id: "local-runtime",
      kind: "local_runtime",
      title: "安装本机桌面操控运行时",
      safeAuto: false,
      requiresHuman: true,
    });
  }
  return {
    planId: `local-${pluginId}-${Date.now()}`,
    planRev: 1,
    expiresAt: Date.now() + FALLBACK_PLAN_TTL_MS,
    steps,
    canAutoApply: false,
    diagnosis,
    legacyFallback: true,
  };
}

export function isPluginSetupPlanExpired(
  plan: Pick<PluginSetupPlan, "expiresAt"> | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!plan || typeof plan.expiresAt !== "number" || !Number.isFinite(plan.expiresAt) || plan.expiresAt <= 0) {
    return false;
  }
  return nowMs >= plan.expiresAt;
}

export function createPluginSetupRequestId(pluginId: string, planId: string, planRev: number): string {
  setupRequestSeq += 1;
  const safePlugin = pluginId.replace(/[^A-Za-z0-9:._-]/g, "-").slice(0, 32) || "plugin";
  const safePlan = planId.replace(/[^A-Za-z0-9:._-]/g, "-").slice(0, 48) || "plan";
  const rev = Math.max(1, Math.floor(Number.isFinite(planRev) ? planRev : 1));
  return `req_${safePlugin}_${safePlan}_r${rev}_${Date.now().toString(36)}_${setupRequestSeq}`.slice(
    0,
    PLUGIN_SETUP_TOKEN_MAX_LEN,
  );
}

export async function diagnosePluginSetup(
  pluginId: string,
  ctx?: PluginSetupContextInput,
): Promise<PluginSetupDiagnosis> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    return synthesizeLocalPluginSetupDiagnosis(pluginId, ctx);
  }
  try {
    const cleanDeviceId = sanitizeOptionalDeviceId(ctx?.deviceId);
    const body: Record<string, unknown> = cleanDeviceId ? { deviceId: cleanDeviceId } : {};
    return await pluginSetupApi<PluginSetupDiagnosis>(
      `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/setup/diagnose`,
      body,
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      return synthesizeLocalPluginSetupDiagnosis(pluginId, ctx);
    }
    throw err;
  }
}

export async function preparePluginSetup(
  pluginId: string,
  opts: PluginSetupContextInput & {
    goal: PluginSetupGoal;
    includeLiveProbe?: boolean;
    fallbackDiagnosis?: PluginSetupDiagnosis;
  },
): Promise<PluginSetupPlan> {
  const server = settingsStore.get().server;
  const fallbackDiag = opts.fallbackDiagnosis ?? synthesizeLocalPluginSetupDiagnosis(pluginId, opts);
  if (!server || isMockServer(server)) {
    return synthesizeLocalPluginSetupPlan(pluginId, opts.goal, fallbackDiag, opts.enabled);
  }
  try {
    const cleanDeviceId = sanitizeOptionalDeviceId(opts.deviceId);
    const body: Record<string, unknown> = {
      goal: opts.goal,
      ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
      ...(typeof opts.includeLiveProbe === "boolean" ? { includeLiveProbe: opts.includeLiveProbe } : {}),
    };
    return await pluginSetupApi<PluginSetupPlan>(
      `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/setup/prepare`,
      body,
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      return synthesizeLocalPluginSetupPlan(pluginId, opts.goal, fallbackDiag, opts.enabled);
    }
    throw err;
  }
}

export async function applyPluginSetup(
  pluginId: string,
  req: PluginSetupApplyRequest,
): Promise<PluginSetupApplyResult> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const diag = synthesizeLocalPluginSetupDiagnosis(pluginId);
    return {
      ok: true,
      changed: false,
      pluginId,
      enabled: false,
      appliedStepIds: [],
      diagnosis: diag,
      summary: "当前为演示或旧版中继模式，请使用下方开关或密封密钥框手动完成设置。",
    };
  }
  if (!isValidPluginSetupToken(req.planId)) {
    throw new Error("方案标识无效，请重新生成方案");
  }
  if (!Number.isInteger(req.planRev) || req.planRev < 1) {
    throw new Error("方案版本号无效，请重新生成方案");
  }
  const safeRequestId = isValidPluginSetupToken(req.requestId)
    ? req.requestId
    : createPluginSetupRequestId(pluginId, req.planId, req.planRev);
  const safeConfirmStepIds = sanitizeConfirmStepIds(req.confirmStepIds);
  const cleanDeviceId = sanitizeOptionalDeviceId(req.deviceId);

  try {
    const body: Record<string, unknown> = {
      planId: req.planId,
      planRev: req.planRev,
      requestId: safeRequestId,
      confirmStepIds: safeConfirmStepIds,
      ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
    };
    return await pluginSetupApi<PluginSetupApplyResult>(
      `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/setup/apply`,
      body,
    );
  } catch (err) {
    if (isConflictOrExpiredError(err)) {
      throw new PluginSetupConflictError(
        err instanceof Error && err.message ? err.message : "设置方案已过期或版本已变更，请重新生成方案",
        readErrorCode(err) || "plan_conflict",
        readHttpStatus(err) ?? 409,
      );
    }
    throw err;
  }
}
