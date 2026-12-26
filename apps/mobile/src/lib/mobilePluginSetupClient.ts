/**
 * Typed Mobile HTTP client & DTO helpers for inline plugin setup cards matching
 * desktop `pluginAutoSetupClient.ts` and the strict allowlist protocol contract:
 * - POST /v1/assistant/plugins/:pluginId/setup/diagnose  (keys: `{ deviceId? }`)
 * - POST /v1/assistant/plugins/:pluginId/setup/prepare   (keys: `{ goal, deviceId?, includeLiveProbe? }`)
 * - POST /v1/assistant/plugins/:pluginId/setup/apply     (keys: `{ planId, planRev, requestId, confirmStepIds, deviceId? }`)
 *
 * Degrades gracefully on HTTP 404 (older relay) with a local read-only diagnosis, and
 * surfaces typed 409/410 conflicts so the UI prompts regeneration instead of silent retry.
 */
import * as protocolModule from "@herdr-pocket/protocol";
import {
  ACTION_CHAIN_PLUGIN_ID,
  ALL_ASSISTANT_PLUGIN_IDS,
  getOfficialAssistantPluginMeta,
  resolveRelaySubpathUrl,
  type AssistantItem,
  type OfficialAssistantPluginCatalogEntry,
} from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import {
  resolvePluginAutoReuseState,
  resolvePluginOptionalEnhancement,
  type MobilePluginConfigWithReuse,
  type MobilePluginHealthWithReuse,
  type MobilePluginOptionalEnhancement,
  type MobilePluginVerificationLevel,
} from "./mobilePluginZeroBurdenHelper";
import { useSettings } from "./store";

export type PluginSetupCard = {
  kind: "plugin_setup";
  pluginId: string;
  title: string;
  summary: string;
  mayIncurCost: boolean;
  verificationLevel: "unverified" | "static_config" | "local_ready" | "live_verified";
  goal: "configure" | "configure_and_enable";
} & (
  | { action: "sealed_secret"; requiresSealedSecret: true }
  | { action: "review" | "local_runtime" | "open_details"; requiresSealedSecret: false }
);

export type AssistantItemWithPluginSetupCard = AssistantItem & {
  setupCard?: PluginSetupCard;
};

const PLUGIN_SETUP_CARD_FIELDS = [
  "kind",
  "pluginId",
  "title",
  "summary",
  "verificationLevel",
  "goal",
  "action",
  "requiresSealedSecret",
  "mayIncurCost",
] as const;
const PLUGIN_SETUP_LOCAL_RUNTIME_IDS = new Set<string>(["computer-use", "ai-browser"]);
const PLUGIN_SETUP_CARD_IDS = new Set<string>([
  ...ALL_ASSISTANT_PLUGIN_IDS,
  "computer-use",
  "ai-browser",
  ACTION_CHAIN_PLUGIN_ID,
]);
const PROTOCOL_READ_PLUGIN_SETUP_CARD = (
  protocolModule as {
    readPluginSetupCard?: (item: { role?: unknown; setupCard?: unknown } | null | undefined) => PluginSetupCard | undefined;
  }
).readPluginSetupCard;

export function readMobilePluginSetupCard(
  item: { role?: unknown; setupCard?: unknown } | null | undefined,
): PluginSetupCard | undefined {
  if (typeof PROTOCOL_READ_PLUGIN_SETUP_CARD === "function") {
    return PROTOCOL_READ_PLUGIN_SETUP_CARD(item);
  }
  if (item?.role !== "assistant") return undefined;
  const raw = item.setupCard;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (
    keys.length !== PLUGIN_SETUP_CARD_FIELDS.length ||
    !keys.every((k) => (PLUGIN_SETUP_CARD_FIELDS as readonly string[]).includes(k))
  ) {
    return undefined;
  }
  const { kind, pluginId, title, summary, verificationLevel, goal, action, requiresSealedSecret, mayIncurCost } = rec;
  if (
    kind !== "plugin_setup" ||
    typeof pluginId !== "string" ||
    !PLUGIN_SETUP_CARD_IDS.has(pluginId) ||
    typeof title !== "string" ||
    !title.trim() ||
    typeof summary !== "string" ||
    !summary.trim() ||
    /[\u0000-\u001f\u007f]|:\/\//.test(title + summary) ||
    typeof mayIncurCost !== "boolean" ||
    (goal !== "configure" && goal !== "configure_and_enable") ||
    (verificationLevel !== "unverified" &&
      verificationLevel !== "static_config" &&
      verificationLevel !== "local_ready" &&
      verificationLevel !== "live_verified")
  ) {
    return undefined;
  }
  const base = { kind: "plugin_setup", pluginId, title, summary, verificationLevel, goal, mayIncurCost } as const;
  if (
    action === "sealed_secret" &&
    requiresSealedSecret === true &&
    getOfficialAssistantPluginMeta(pluginId)?.configFields?.some((f) => f.type === "secret")
  ) {
    return { ...base, action: "sealed_secret", requiresSealedSecret: true };
  }
  if (
    requiresSealedSecret === false &&
    (action === "review" ||
      action === "open_details" ||
      (action === "local_runtime" && PLUGIN_SETUP_LOCAL_RUNTIME_IDS.has(pluginId)))
  ) {
    return { ...base, action, requiresSealedSecret: false };
  }
  return undefined;
}

export function isSameMobilePluginSetupCard(a: PluginSetupCard | undefined, b: PluginSetupCard | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    a.pluginId === b.pluginId &&
    a.title === b.title &&
    a.summary === b.summary &&
    a.action === b.action &&
    a.requiresSealedSecret === b.requiresSealedSecret &&
    a.mayIncurCost === b.mayIncurCost &&
    a.verificationLevel === b.verificationLevel &&
    a.goal === b.goal
  );
}

export function normalizeAssistantItemSetupCard(item: AssistantItem): AssistantItem {
  if (!("setupCard" in item)) return item;
  const valid = readMobilePluginSetupCard(item);
  const copy: AssistantItemWithPluginSetupCard = { ...(item as AssistantItemWithPluginSetupCard) };
  if (valid) copy.setupCard = valid;
  else delete copy.setupCard;
  return copy;
}

export type MobilePluginSetupGoal = "configure" | "configure_and_enable";
export type MobilePluginSetupReadiness = "ready" | "needs_config" | "error";
export type MobilePluginSetupConfigSource = "assistant" | "manual" | "local_runtime" | "defaults";
export type MobilePluginSetupStepKind =
  | "inherit_assistant"
  | "enable_plugin"
  | "live_probe"
  | "request_secret"
  | "local_runtime";

export interface MobilePluginSetupDiagnosis {
  pluginId: string;
  readiness: MobilePluginSetupReadiness;
  verificationLevel: MobilePluginVerificationLevel;
  evidence?: "model_catalog";
  checkedAt: number;
  enabled: boolean;
  installed?: boolean;
  deviceId?: string;
  configSource: MobilePluginSetupConfigSource;
  missingRequired: string[];
  optionalEnhancements: MobilePluginOptionalEnhancement[];
  canReuseAssistant: boolean;
  needsHumanSecret: boolean;
  needsLocalRuntime: boolean;
  summary: string;
  legacyFallback?: boolean;
}

export type MobilePluginSetupPlanStep = {
  id: string;
  title: string;
  mayIncurCost?: boolean;
} & (
  | { kind: "inherit_assistant"; safeAuto: true; requiresHuman?: false }
  | { kind: "enable_plugin" | "live_probe" | "request_secret" | "local_runtime"; safeAuto: false; requiresHuman: true }
);

export interface MobilePluginSetupPlan {
  planId: string;
  planRev: number;
  expiresAt: number;
  steps: MobilePluginSetupPlanStep[];
  canAutoApply: boolean;
  diagnosis?: MobilePluginSetupDiagnosis;
  legacyFallback?: boolean;
}

export interface MobilePluginSetupApplyRequest {
  planId: string;
  planRev: number;
  requestId: string;
  confirmStepIds: string[];
  deviceId?: string;
}

export interface MobilePluginSetupApplyResult {
  ok: boolean;
  changed: boolean;
  pluginId: string;
  enabled: boolean;
  appliedStepIds: string[];
  diagnosis: MobilePluginSetupDiagnosis;
  summary: string;
}

export interface MobilePluginSetupClientOptions {
  fetchImpl?: typeof fetch;
  serverOverride?: string;
  tokenOverride?: string;
  signal?: AbortSignal;
}

export interface MobilePluginSetupContextInput extends MobilePluginSetupClientOptions {
  deviceId?: string;
  entry?: OfficialAssistantPluginCatalogEntry;
  enabled?: boolean;
  savedConfig?: MobilePluginConfigWithReuse;
  fallbackHealth?: MobilePluginHealthWithReuse;
}

export class MobilePluginSetupConflictError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly isExpiredOrConflict = true;

  constructor(message: string, code = "conflict", httpStatus = 409) {
    super(message);
    this.name = "MobilePluginSetupConflictError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

class MobilePluginSetupHttpError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  constructor(httpStatus: number, message: string, code = "") {
    super(message);
    this.name = "MobilePluginSetupHttpError";
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

const SETUP_API_TIMEOUT_MS = 20_000;
const FALLBACK_PLAN_TTL_MS = 5 * 60_000;
export const MOBILE_PLUGIN_SETUP_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;
export const MOBILE_PLUGIN_SETUP_TOKEN_MAX_LEN = 128;
export const MOBILE_PLUGIN_SETUP_MAX_CONFIRM_STEPS = 3;

const CONFIRMABLE_APPLY_KINDS = new Set<MobilePluginSetupStepKind>([
  "inherit_assistant",
  "enable_plugin",
  "live_probe",
]);

let mobileSetupRequestSeq = 0;

export function isValidMobilePluginSetupToken(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= MOBILE_PLUGIN_SETUP_TOKEN_MAX_LEN &&
    MOBILE_PLUGIN_SETUP_TOKEN_RE.test(raw)
  );
}

export function isMobilePluginSetupStepApplicable(step: Pick<MobilePluginSetupPlanStep, "kind">): boolean {
  return CONFIRMABLE_APPLY_KINDS.has(step.kind);
}

export function sanitizeMobileConfirmStepIds(ids: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const clean = raw.trim();
    if (!isValidMobilePluginSetupToken(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MOBILE_PLUGIN_SETUP_MAX_CONFIRM_STEPS) break;
  }
  return out;
}

function sanitizeOptionalDeviceId(deviceId?: string): string | undefined {
  const clean = typeof deviceId === "string" ? deviceId.trim() : "";
  return isValidMobilePluginSetupToken(clean) ? clean : undefined;
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof MobilePluginSetupHttpError && (err.httpStatus === 404 || err.code === "not_found");
}

function isConflictOrExpiredError(err: unknown): boolean {
  if (!(err instanceof MobilePluginSetupHttpError)) return false;
  const code = err.code.toLowerCase();
  const msg = err.message.toLowerCase();
  return (
    err.httpStatus === 409 ||
    err.httpStatus === 410 ||
    code.includes("conflict") ||
    code.includes("expired") ||
    code.includes("stale") ||
    msg.includes("expired") ||
    msg.includes("已过期") ||
    msg.includes("冲突")
  );
}

async function mobilePluginSetupApi<T>(
  path: string,
  body: Record<string, unknown>,
  opts: MobilePluginSetupClientOptions = {},
): Promise<T> {
  const server = opts.serverOverride ?? useSettings.getState().server;
  if (!server) throw new Error("尚未连接中转服务器");
  const url = resolveRelaySubpathUrl(server, path);
  if (!url) throw new Error("中转服务器地址无效");
  const token =
    opts.tokenOverride !== undefined
      ? opts.tokenOverride
      : await import("./auth").then((m) => m.loadToken());
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), SETUP_API_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      const rec = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
      const nestedErr = rec?.error && typeof rec.error === "object" ? (rec.error as Record<string, unknown>) : null;
      const code =
        (typeof nestedErr?.code === "string" && nestedErr.code) ||
        (typeof rec?.code === "string" && rec.code) ||
        (res.status === 404 ? "not_found" : "");
      const msg =
        (typeof nestedErr?.message === "string" && nestedErr.message) ||
        (typeof rec?.message === "string" && rec.message) ||
        (typeof rec?.error === "string" && rec.error) ||
        `请求失败（HTTP ${res.status}）`;
      throw new MobilePluginSetupHttpError(res.status, msg, code);
    }
    return parsed as T;
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener("abort", onExternalAbort);
  }
}

export function synthesizeLocalMobilePluginSetupDiagnosis(
  pluginId: string,
  ctx?: MobilePluginSetupContextInput,
): MobilePluginSetupDiagnosis {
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
  const optionalEnhancements: MobilePluginOptionalEnhancement[] = opt
    ? [{ dependencyId: opt.dependencyId, label: opt.label, ...(opt.mayIncurCost ? { mayIncurCost: true } : {}) }]
    : [];
  const needsLocalRuntime = health?.repairAction === "install_opencu";
  const verificationLevel: MobilePluginVerificationLevel =
    health?.verificationLevel ??
    (entry?.supportsLocalFallback && health?.ok !== false
      ? "local_ready"
      : autoReuse.autoReusing
        ? "static_config"
        : "unverified");
  const readiness: MobilePluginSetupReadiness =
    health?.state === "error"
      ? "error"
      : health?.state === "needs_config" || missingRequired.length > 0
        ? "needs_config"
        : "ready";
  const configSource: MobilePluginSetupConfigSource = needsLocalRuntime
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

export function synthesizeLocalMobilePluginSetupPlan(
  pluginId: string,
  goal: MobilePluginSetupGoal,
  diagnosis: MobilePluginSetupDiagnosis,
  enabled?: boolean,
): MobilePluginSetupPlan {
  const steps: MobilePluginSetupPlanStep[] = [];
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

export function isMobilePluginSetupPlanExpired(
  plan: Pick<MobilePluginSetupPlan, "expiresAt"> | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!plan || typeof plan.expiresAt !== "number" || !Number.isFinite(plan.expiresAt) || plan.expiresAt <= 0) {
    return false;
  }
  return nowMs >= plan.expiresAt;
}

export function createMobilePluginSetupRequestId(pluginId: string, planId: string, planRev: number): string {
  mobileSetupRequestSeq += 1;
  const safePlugin = pluginId.replace(/[^A-Za-z0-9:._-]/g, "-").slice(0, 32) || "plugin";
  const safePlan = planId.replace(/[^A-Za-z0-9:._-]/g, "-").slice(0, 48) || "plan";
  const rev = Math.max(1, Math.floor(Number.isFinite(planRev) ? planRev : 1));
  return `req_${safePlugin}_${safePlan}_r${rev}_${Date.now().toString(36)}_${mobileSetupRequestSeq}`.slice(
    0,
    MOBILE_PLUGIN_SETUP_TOKEN_MAX_LEN,
  );
}

export async function diagnoseMobilePluginSetup(
  pluginId: string,
  ctx?: MobilePluginSetupContextInput,
): Promise<MobilePluginSetupDiagnosis> {
  const server = ctx?.serverOverride ?? useSettings.getState().server;
  if (!server || isMockServer(server)) {
    return synthesizeLocalMobilePluginSetupDiagnosis(pluginId, ctx);
  }
  try {
    const cleanDeviceId = sanitizeOptionalDeviceId(ctx?.deviceId);
    const body: Record<string, unknown> = cleanDeviceId ? { deviceId: cleanDeviceId } : {};
    return await mobilePluginSetupApi<MobilePluginSetupDiagnosis>(
      `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/setup/diagnose`,
      body,
      ctx,
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      return synthesizeLocalMobilePluginSetupDiagnosis(pluginId, ctx);
    }
    throw err;
  }
}

export async function prepareMobilePluginSetup(
  pluginId: string,
  opts: MobilePluginSetupContextInput & {
    goal: MobilePluginSetupGoal;
    includeLiveProbe?: boolean;
    fallbackDiagnosis?: MobilePluginSetupDiagnosis;
  },
): Promise<MobilePluginSetupPlan> {
  const server = opts.serverOverride ?? useSettings.getState().server;
  const fallbackDiag = opts.fallbackDiagnosis ?? synthesizeLocalMobilePluginSetupDiagnosis(pluginId, opts);
  if (!server || isMockServer(server)) {
    return synthesizeLocalMobilePluginSetupPlan(pluginId, opts.goal, fallbackDiag, opts.enabled);
  }
  try {
    const cleanDeviceId = sanitizeOptionalDeviceId(opts.deviceId);
    const body: Record<string, unknown> = {
      goal: opts.goal,
      ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
      ...(typeof opts.includeLiveProbe === "boolean" ? { includeLiveProbe: opts.includeLiveProbe } : {}),
    };
    return await mobilePluginSetupApi<MobilePluginSetupPlan>(
      `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/setup/prepare`,
      body,
      opts,
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      return synthesizeLocalMobilePluginSetupPlan(pluginId, opts.goal, fallbackDiag, opts.enabled);
    }
    throw err;
  }
}

export async function applyMobilePluginSetup(
  pluginId: string,
  req: MobilePluginSetupApplyRequest,
  opts: MobilePluginSetupClientOptions = {},
): Promise<MobilePluginSetupApplyResult> {
  const server = opts.serverOverride ?? useSettings.getState().server;
  if (!server || isMockServer(server)) {
    const diag = synthesizeLocalMobilePluginSetupDiagnosis(pluginId);
    return {
      ok: true,
      changed: false,
      pluginId,
      enabled: false,
      appliedStepIds: [],
      diagnosis: diag,
      summary: "当前为演示或旧版中继模式，请使用扩展详情中的开关或密封密钥框手动完成设置。",
    };
  }
  if (!isValidMobilePluginSetupToken(req.planId)) {
    throw new Error("方案标识无效，请重新生成方案");
  }
  if (!Number.isInteger(req.planRev) || req.planRev < 1) {
    throw new Error("方案版本号无效，请重新生成方案");
  }
  const safeRequestId = isValidMobilePluginSetupToken(req.requestId)
    ? req.requestId
    : createMobilePluginSetupRequestId(pluginId, req.planId, req.planRev);
  const safeConfirmStepIds = sanitizeMobileConfirmStepIds(req.confirmStepIds);
  const cleanDeviceId = sanitizeOptionalDeviceId(req.deviceId);

  try {
    const body: Record<string, unknown> = {
      planId: req.planId,
      planRev: req.planRev,
      requestId: safeRequestId,
      confirmStepIds: safeConfirmStepIds,
      ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
    };
    return await mobilePluginSetupApi<MobilePluginSetupApplyResult>(
      `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/setup/apply`,
      body,
      opts,
    );
  } catch (err) {
    if (isConflictOrExpiredError(err)) {
      const httpErr = err as MobilePluginSetupHttpError;
      throw new MobilePluginSetupConflictError(
        httpErr.message || "设置方案已过期或版本已变更，请重新生成方案",
        httpErr.code || "plan_conflict",
        httpErr.httpStatus || 409,
      );
    }
    throw err;
  }
}
