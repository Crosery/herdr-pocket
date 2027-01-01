/**
 * Declarative Self-Registering App Capability Registry (`AppCapabilityRegistry`).
 *
 * Zero-secondary-config extensibility:
 * Calling `registerCapabilityModule(module)` once anywhere at runtime immediately
 * exposes the new domain & actions to:
 *  - `app_capabilities_list` (progressive disclosure: concise summary -> on-demand schema)
 *  - `app_capabilities_invoke` (schema validation + Risk-Tiered Owner Authority + audit + vault redaction)
 *  - Dynamic compact prompt index (`buildCompactPromptIndex`, cache-stable & byte-bounded)
 *  - All channels (desktop, mobile, Feishu DM/group, companion phone, voice)
 */
import { randomUUID } from "node:crypto";
import type { ToolDef } from "../llmTypes.ts";
import { evaluateCapabilityAuthority, isChannelAllowedForCapability } from "./authority.ts";
import type {
  AppCapabilityServices,
  CapabilityActionSpec,
  CapabilityAuditEntry,
  CapabilityCallerContext,
  CapabilityModule,
} from "./types.ts";

export const APP_CAPABILITIES_LIST_TOOL = "app_capabilities_list";
export const APP_CAPABILITIES_INVOKE_TOOL = "app_capabilities_invoke";

export const APP_CAPABILITY_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  APP_CAPABILITIES_LIST_TOOL,
]);

export const APP_CAPABILITY_TOOL_DEFS: readonly ToolDef[] = [
  {
    name: APP_CAPABILITIES_LIST_TOOL,
    description:
      "渐进式发现本软件全部已注册功能域与能力（协作助理、飞书、空间/Agent、任务、双层记忆、额度切号与价格、插件技能、设备浏览器、伙伴设置及动态注册扩展）。不传参数返回紧凑域摘要；传 domain 或 action 获取完整参数 Schema。",
    input_schema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "可选：按功能域 ID 筛选（如 assistants / feishu / tasks / memory）" },
        action: { type: "string", description: "可选：指定动作名以获取完整 inputSchema" },
        includeSchema: { type: "boolean", description: "可选：是否展开完整参数 Schema（传 domain/action 时默认 true）" },
      },
    },
  },
  {
    name: APP_CAPABILITIES_INVOKE_TOOL,
    description:
      "统一调度执行本软件任意已注册功能域动作（自动完成参数校验、风险分级机主鉴权与审计）。不确定参数结构时先调 app_capabilities_list(domain) 获取 Schema。",
    input_schema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "目标功能域 ID（如 assistants、feishu、spaces_agents、tasks、memory 等）" },
        action: { type: "string", description: "目标动作名（如 list、create、send_text、status 等）" },
        args: { type: "object", description: "动作参数对象（按该动作的 inputSchema 传入）" },
      },
      required: ["domain", "action"],
    },
  },
];

export const APP_CAPABILITY_TOOL_NAMES: ReadonlySet<string> = new Set(
  APP_CAPABILITY_TOOL_DEFS.map((t) => t.name),
);

const MAX_AUDIT_ENTRIES = 200;
const DEFAULT_PROMPT_INDEX_MAX_BYTES = 1_100;
const MODULE_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const CAPABILITY_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;

/** Shared global module store so runtime `registerCapabilityModule()` propagates to every live Assistant. */
const globalModulesById = new Map<string, CapabilityModule>();

function validateModuleContract(mod: CapabilityModule): void {
  if (!mod || typeof mod !== "object") throw new Error("CapabilityModule must be an object");
  if (!MODULE_ID_RE.test(mod.id)) throw new Error(`Invalid capability module id: ${mod.id}`);
  if (!CAPABILITY_ID_RE.test(mod.domain)) throw new Error(`Invalid capability domain: ${mod.domain}`);
  if (!mod.title?.trim() || !mod.summary?.trim()) {
    throw new Error(`Capability module ${mod.id} requires non-empty title and summary`);
  }
  if (!Array.isArray(mod.actions) || mod.actions.length === 0) {
    throw new Error(`Capability module ${mod.id} must declare at least one action`);
  }
  const seen = new Set<string>();
  for (const act of mod.actions) {
    if (!CAPABILITY_ID_RE.test(act.name)) {
      throw new Error(`Invalid action name "${act.name}" in capability domain "${mod.domain}"`);
    }
    if (seen.has(act.name)) {
      throw new Error(`Duplicate action name "${act.name}" in capability domain "${mod.domain}"`);
    }
    if (act.risk !== "read" && act.risk !== "write" && act.risk !== "destructive") {
      throw new Error(`Invalid risk "${String(act.risk)}" on ${mod.domain}.${act.name}`);
    }
    if (typeof act.execute !== "function") {
      throw new Error(`Action ${mod.domain}.${act.name} requires an execute function`);
    }
    seen.add(act.name);
  }
}

/**
 * Globally registers a `CapabilityModule` across all active `AppCapabilityRegistry` instances.
 * Returns a disposer function that cleanly unregisters the module.
 */
export function registerCapabilityModule(module: CapabilityModule): () => void {
  validateModuleContract(module);
  globalModulesById.set(module.id, module);
  return () => {
    if (globalModulesById.get(module.id) === module) {
      globalModulesById.delete(module.id);
    }
  };
}

export function unregisterCapabilityModule(idOrDomain: string): boolean {
  const key = idOrDomain.trim();
  if (!key) return false;
  if (globalModulesById.delete(key)) return true;
  let removed = false;
  for (const [id, mod] of globalModulesById.entries()) {
    if (mod.domain === key) {
      globalModulesById.delete(id);
      removed = true;
    }
  }
  return removed;
}

export function listGlobalCapabilityModules(): readonly CapabilityModule[] {
  return [...globalModulesById.values()];
}

function validateArgsAgainstSchema(
  schema: Record<string, unknown>,
  rawArgs: Record<string, unknown>,
): string | null {
  const required = Array.isArray(schema.required)
    ? schema.required.filter((k): k is string => typeof k === "string")
    : [];
  for (const key of required) {
    const val = rawArgs[key];
    if (val === undefined || val === null || (typeof val === "string" && !val.trim())) {
      return `缺少必填参数：${key}`;
    }
  }
  const props =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : null;
  if (!props) return null;
  for (const [key, val] of Object.entries(rawArgs)) {
    if (val === undefined || val === null) continue;
    const prop = props[key];
    if (!prop || typeof prop !== "object") continue;
    const expectedType = typeof prop.type === "string" ? prop.type : undefined;
    if (expectedType === "string" && typeof val !== "string") return `参数 ${key} 必须是字符串`;
    if (expectedType === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
      return `参数 ${key} 必须是有效数字`;
    }
    if (expectedType === "boolean" && typeof val !== "boolean") return `参数 ${key} 必须是布尔值`;
    if (expectedType === "array" && !Array.isArray(val)) return `参数 ${key} 必须是数组`;
    if (expectedType === "object" && (typeof val !== "object" || Array.isArray(val))) {
      return `参数 ${key} 必须是对象`;
    }
    if (Array.isArray(prop.enum) && prop.enum.length > 0 && !prop.enum.includes(val)) {
      return `参数 ${key} 取值无效，可选：${prop.enum.join(" / ")}`;
    }
  }
  return null;
}

export interface CapabilityListSummaryEntry {
  readonly id: string;
  readonly domain: string;
  readonly title: string;
  readonly summary: string;
  readonly actions: Array<{
    readonly name: string;
    readonly title: string;
    readonly description: string;
    readonly risk: CapabilityActionSpec["risk"];
    readonly ownerOnly: boolean;
    readonly inputSchema?: Record<string, unknown>;
  }>;
}

export interface CapabilityInvokeResponse {
  readonly ok: boolean;
  readonly domain: string;
  readonly action: string;
  readonly risk?: CapabilityActionSpec["risk"];
  readonly title?: string;
  readonly summary?: string;
  readonly data?: unknown;
  readonly errorCode?: string;
  readonly error?: string;
  readonly auditId: string;
}

export class AppCapabilityRegistry {
  private readonly instanceModulesById = new Map<string, CapabilityModule>();
  private readonly auditEntries: CapabilityAuditEntry[] = [];
  private readonly services: AppCapabilityServices;

  constructor(services: AppCapabilityServices, initialModules: readonly CapabilityModule[] = []) {
    this.services = services;
    for (const mod of initialModules) {
      this.registerModule(mod);
    }
  }

  registerModule(module: CapabilityModule): () => void {
    validateModuleContract(module);
    this.instanceModulesById.set(module.id, module);
    return () => {
      if (this.instanceModulesById.get(module.id) === module) {
        this.instanceModulesById.delete(module.id);
      }
    };
  }

  /** Resolves effective modules (instance modules + live global modules; global overrides same id). */
  listModules(): CapabilityModule[] {
    const merged = new Map<string, CapabilityModule>();
    for (const mod of this.instanceModulesById.values()) merged.set(mod.domain, mod);
    for (const mod of globalModulesById.values()) merged.set(mod.domain, mod);
    return [...merged.values()].sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));
  }

  getModule(domain: string): CapabilityModule | undefined {
    const key = domain.trim().toLowerCase();
    for (const mod of globalModulesById.values()) {
      if (mod.domain.toLowerCase() === key || mod.id.toLowerCase() === key) return mod;
    }
    for (const mod of this.instanceModulesById.values()) {
      if (mod.domain.toLowerCase() === key || mod.id.toLowerCase() === key) return mod;
    }
    return undefined;
  }

  listCapabilities(opts: {
    domain?: string;
    action?: string;
    includeSchema?: boolean;
    caller?: CapabilityCallerContext;
  } = {}): { domains: CapabilityListSummaryEntry[]; totalDomains: number; totalActions: number } {
    const domainFilter = opts.domain?.trim().toLowerCase() || "";
    const actionFilter = opts.action?.trim().toLowerCase() || "";
    const expandSchema = opts.includeSchema ?? Boolean(domainFilter || actionFilter);

    const allMods = this.listModules();
    const matchedMods = domainFilter
      ? allMods.filter((m) => m.domain.toLowerCase() === domainFilter || m.id.toLowerCase() === domainFilter)
      : allMods;

    const domains: CapabilityListSummaryEntry[] = [];
    let totalActions = 0;

    for (const mod of matchedMods) {
      const actions = mod.actions
        .filter((act) => {
          if (actionFilter && act.name.toLowerCase() !== actionFilter) return false;
          if (opts.caller) {
            if (!isChannelAllowedForCapability(act.channels, opts.caller.channel, opts.caller.chatType)) {
              return false;
            }
            const isTrustedOwner = opts.caller.verifiedOwner && opts.caller.senderRole === "owner" && !opts.caller.isExternal;
            if (!isTrustedOwner && (act.ownerOnly || act.risk !== "read")) return false;
          }
          return true;
        })
        .map((act) => ({
          name: act.name,
          title: act.title,
          description: act.description,
          risk: act.risk,
          ownerOnly: act.ownerOnly,
          ...(expandSchema ? { inputSchema: act.inputSchema } : {}),
        }));
      if (actionFilter && actions.length === 0) continue;
      totalActions += actions.length;
      domains.push({
        id: mod.id,
        domain: mod.domain,
        title: mod.title,
        summary: mod.summary,
        actions,
      });
    }
    return { domains, totalDomains: domains.length, totalActions };
  }

  async invokeCapability(
    input: { domain?: string; action?: string; args?: Record<string, unknown> },
    caller: CapabilityCallerContext,
    opts?: { signal?: AbortSignal },
  ): Promise<{ response: CapabilityInvokeResponse; step: string }> {
    const t0 = this.services.now();
    const auditId = `cap_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const domain = typeof input.domain === "string" ? input.domain.trim() : "";
    const actionName = typeof input.action === "string" ? input.action.trim() : "";
    const rawArgs =
      input.args && typeof input.args === "object" && !Array.isArray(input.args)
        ? { ...input.args }
        : {};

    const record = (entry: Omit<CapabilityAuditEntry, "auditId" | "ts" | "durationMs">): void => {
      const full: CapabilityAuditEntry = {
        auditId,
        ts: this.services.now(),
        durationMs: Math.max(0, this.services.now() - t0),
        ...entry,
      };
      this.auditEntries.push(full);
      if (this.auditEntries.length > MAX_AUDIT_ENTRIES) {
        this.auditEntries.splice(0, this.auditEntries.length - MAX_AUDIT_ENTRIES);
      }
      this.services.onAudit?.(full);
    };

    const mod = domain ? this.getModule(domain) : undefined;
    if (!mod) {
      const err = `未找到已注册的功能域「${domain || "(空)"}」，可先调用 app_capabilities_list 查看全部域。`;
      record({
        domain: domain || "unknown",
        action: actionName || "unknown",
        risk: "read",
        channel: caller.channel,
        chatType: caller.chatType,
        senderRole: caller.senderRole,
        verifiedOwner: caller.verifiedOwner,
        allowed: false,
        ok: false,
        decisionCode: "domain_not_found",
        actor: caller.actor,
        error: err,
      });
      return {
        response: { ok: false, domain, action: actionName, errorCode: "domain_not_found", error: err, auditId },
        step: "未找到对应能力域",
      };
    }

    const act = mod.actions.find((a) => a.name === actionName);
    if (!act) {
      const available = mod.actions.map((a) => a.name).join("、");
      const err = `功能域「${mod.domain}」不包含动作「${actionName || "(空)"}」，可用动作：${available}。`;
      record({
        domain: mod.domain,
        action: actionName || "unknown",
        risk: "read",
        channel: caller.channel,
        chatType: caller.chatType,
        senderRole: caller.senderRole,
        verifiedOwner: caller.verifiedOwner,
        allowed: false,
        ok: false,
        decisionCode: "action_not_found",
        actor: caller.actor,
        error: err,
      });
      return {
        response: { ok: false, domain: mod.domain, action: actionName, errorCode: "action_not_found", error: err, auditId },
        step: `未找到能力动作 ${mod.domain}.${actionName}`,
      };
    }

    const decision = evaluateCapabilityAuthority(act, caller);
    if (!decision.allowed) {
      record({
        domain: mod.domain,
        action: act.name,
        risk: act.risk,
        channel: caller.channel,
        chatType: caller.chatType,
        senderRole: caller.senderRole,
        verifiedOwner: caller.verifiedOwner,
        allowed: false,
        ok: false,
        decisionCode: decision.code,
        actor: caller.actor,
        error: decision.reason,
      });
      return {
        response: {
          ok: false,
          domain: mod.domain,
          action: act.name,
          risk: act.risk,
          title: act.title,
          errorCode: decision.code,
          error: decision.reason,
          auditId,
        },
        step: `拒绝未授权能力 ${act.title}`,
      };
    }

    const validationError = validateArgsAgainstSchema(act.inputSchema, rawArgs);
    if (validationError) {
      record({
        domain: mod.domain,
        action: act.name,
        risk: act.risk,
        channel: caller.channel,
        chatType: caller.chatType,
        senderRole: caller.senderRole,
        verifiedOwner: caller.verifiedOwner,
        allowed: true,
        ok: false,
        decisionCode: "invalid_args",
        actor: caller.actor,
        error: validationError,
      });
      return {
        response: {
          ok: false,
          domain: mod.domain,
          action: act.name,
          risk: act.risk,
          title: act.title,
          errorCode: "invalid_args",
          error: validationError,
          auditId,
        },
        step: `参数校验失败（${act.title}）`,
      };
    }

    try {
      const execResult = await act.execute(
        { caller, services: this.services, signal: opts?.signal },
        rawArgs,
      );
      const ok = execResult.ok !== false;
      const scrubbedData = this.services.vault
        ? this.services.vault.redactValue(execResult.data)
        : execResult.data;
      const scrubbedSummary = this.services.vault
        ? this.services.vault.redactString(execResult.summary)
        : execResult.summary;
      const scrubbedError = execResult.error
        ? (this.services.vault ? this.services.vault.redactString(execResult.error) : execResult.error)
        : undefined;

      record({
        domain: mod.domain,
        action: act.name,
        risk: act.risk,
        channel: caller.channel,
        chatType: caller.chatType,
        senderRole: caller.senderRole,
        verifiedOwner: caller.verifiedOwner,
        allowed: true,
        ok,
        decisionCode: decision.code,
        actor: caller.actor,
        ...(scrubbedError ? { error: scrubbedError } : {}),
      });

      return {
        response: {
          ok,
          domain: mod.domain,
          action: act.name,
          risk: act.risk,
          title: act.title,
          summary: scrubbedSummary,
          ...(scrubbedData !== undefined ? { data: scrubbedData } : {}),
          ...(scrubbedError ? { error: scrubbedError } : {}),
          ...(execResult.errorCode ? { errorCode: execResult.errorCode } : {}),
          auditId,
        },
        step: execResult.step ?? act.title,
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = this.services.vault ? this.services.vault.redactString(rawMsg) : rawMsg;
      record({
        domain: mod.domain,
        action: act.name,
        risk: act.risk,
        channel: caller.channel,
        chatType: caller.chatType,
        senderRole: caller.senderRole,
        verifiedOwner: caller.verifiedOwner,
        allowed: true,
        ok: false,
        decisionCode: "execution_error",
        actor: caller.actor,
        error: safeMsg,
      });
      return {
        response: {
          ok: false,
          domain: mod.domain,
          action: act.name,
          risk: act.risk,
          title: act.title,
          errorCode: "execution_error",
          error: safeMsg,
          auditId,
        },
        step: `执行失败（${act.title}）`,
      };
    }
  }

  /** Handles `app_capabilities_list` and `app_capabilities_invoke` tool calls directly. */
  async executeTool(
    name: string,
    rawInput: Record<string, unknown>,
    caller: CapabilityCallerContext,
    opts?: { signal?: AbortSignal },
  ): Promise<{ out: string; step: string } | null> {
    if (name === APP_CAPABILITIES_LIST_TOOL) {
      const listed = this.listCapabilities({
        ...(typeof rawInput.domain === "string" ? { domain: rawInput.domain } : {}),
        ...(typeof rawInput.action === "string" ? { action: rawInput.action } : {}),
        ...(typeof rawInput.includeSchema === "boolean" ? { includeSchema: rawInput.includeSchema } : {}),
        caller,
      });
      return {
        out: JSON.stringify(listed),
        step: `查看软件能力目录（${listed.totalDomains} 个域 / ${listed.totalActions} 项能力）`,
      };
    }
    if (name === APP_CAPABILITIES_INVOKE_TOOL) {
      const { response, step } = await this.invokeCapability(
        {
          domain: typeof rawInput.domain === "string" ? rawInput.domain : undefined,
          action: typeof rawInput.action === "string" ? rawInput.action : undefined,
          args:
            rawInput.args && typeof rawInput.args === "object" && !Array.isArray(rawInput.args)
              ? (rawInput.args as Record<string, unknown>)
              : undefined,
        },
        caller,
        opts,
      );
      return { out: JSON.stringify(response), step };
    }
    return null;
  }

  /**
   * Builds a compact, deterministic, byte-bounded prompt index of registered domains.
   * Injected into `compileStaticPrefix` (and owner phone prompts) so every newly registered
   * module is auto-discoverable without touching static prompt templates or breaching budgets.
   */
  buildCompactPromptIndex(opts: { maxBytes?: number } = {}): string {
    const maxBytes = Math.max(256, Math.floor(opts.maxBytes ?? DEFAULT_PROMPT_INDEX_MAX_BYTES));
    const mods = this.listModules();
    if (mods.length === 0) return "";
    const header = "# Capabilities (app_capabilities_list/invoke): ";
    const entries: string[] = [];
    let usedBytes = Buffer.byteLength(header, "utf8");
    for (const mod of mods) {
      const seg = `${mod.domain}[${mod.actions.map((a) => a.name).join(",")}]`;
      const sep = entries.length > 0 ? "; " : "";
      const segBytes = Buffer.byteLength(`${sep}${seg}`, "utf8");
      if (usedBytes + segBytes > maxBytes) break;
      entries.push(seg);
      usedBytes += segBytes;
    }
    return entries.length > 0 ? `${header}${entries.join("; ")}` : "";
  }

  listAuditEntries(limit = 50): readonly CapabilityAuditEntry[] {
    const cap = Math.max(1, Math.min(MAX_AUDIT_ENTRIES, Math.floor(limit)));
    return this.auditEntries.slice(-cap);
  }

  /** Creates a lightweight tool adapter for owner turns inside `draftPhoneReply` (Feishu / companion phone). */
  createPhoneAdapter(caller: CapabilityCallerContext): {
    tools: ToolDef[];
    promptIndex: string;
    execute: (name: string, input: Record<string, unknown>, signal?: AbortSignal) => Promise<{ out: string; step: string }>;
  } {
    const phoneCaller: CapabilityCallerContext = { ...caller, humanApproved: false };
    return {
      tools: [...APP_CAPABILITY_TOOL_DEFS],
      promptIndex: this.buildCompactPromptIndex(),
      execute: async (name, input, signal) => {
        const res = await this.executeTool(name, input, phoneCaller, { signal });
        return res ?? { out: JSON.stringify({ ok: false, error: `unsupported capability tool ${name}` }), step: "能力调用失败" };
      },
    };
  }
}
