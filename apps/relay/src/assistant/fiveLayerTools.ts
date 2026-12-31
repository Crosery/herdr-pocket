/**
 * Unified 5-Layer Private Assistant Tool Catalog, LLM Sub-Agent Runner & Guarded Router.
 *
 * All registered LLM tool names strictly obey `/^[a-zA-Z0-9_-]{1,64}$/` (pure snake_case,
 * compatible with Anthropic, OpenAI, and Gemini tool APIs) and pass through single-point
 * Layer-5 `evaluateSafetyBoundary` + `RuntimeVaultInjector` execution.
 */
import type {
  AssistantConditionOperator,
  AssistantManagedServiceSpec,
  AssistantServiceActionResult,
  AssistantServiceListResult,
  AssistantServiceLogsResult,
  AssistantServiceRegisterResult,
  SafetyBoundaryApprovalCard,
  SafetyBoundaryDecision,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import type { Sealer } from "./configstore.ts";
import { CollabBotCrudScope, type CollabBotTurnAuthority } from "./collabBotCrudTools.ts";
import { COLLAB_BOT_TOOL_NAMES, COLLAB_BOT_TOOLS } from "./collabBotToolCatalog.ts";
import { EventHooksStore } from "./eventHooks.ts";
import type { Llm, ToolDef } from "./llm.ts";
import { directProgress, projectReadTools, resolveProjectRead } from "./projectProgress.ts";
import { directSystem, linkedSpacesSystemNote, subagentMessages } from "./roomContext.ts";
import { markRoomProjectRead, roomTextStream } from "./botRoomLive.ts";
import {
  RuntimeVaultInjector,
  SafetyApprovalStore,
  evaluateSafetyBoundary,
} from "./safetyBoundary.ts";
import { createNightlyConsolidationScheduler } from "./scheduledDispatch.ts";
import { SkillPlaybookRegistry } from "./skillPlaybooks.ts";
import { StructuredMemoryStore } from "./structuredMemory.ts";
import { AssistantSubagentEngine, type SubagentRunnerFn } from "./subagentEngine.ts";
import type { MailboxEntry, TurnMailbox } from "./turnMailbox.ts";

const SUBAGENT_LLM_MAX_TOKENS = 1_200;
const SUBAGENT_PROGRESS_STARTED_PCT = 25;
const SUBAGENT_PROGRESS_DONE_PCT = 100;

const S = (description?: string) => (description ? { type: "string", description } : { type: "string" });
const N = (description?: string) => (description ? { type: "number", description } : { type: "number" });
const B = (description?: string) => (description ? { type: "boolean", description } : { type: "boolean" });
const SA = (description?: string) =>
  description ? { type: "array", items: { type: "string" }, description } : { type: "array", items: { type: "string" } };
const OBJ = (properties: Record<string, unknown>, required?: string[]): Record<string, unknown> =>
  required?.length ? { type: "object", properties, required } : { type: "object", properties };

export const FIVE_LAYER_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "assistant_service_list", "collab_bot_list",
  "assistant_service_logs",
  "subagent_status",
  "subagent_collect",
  "skill_list",
  "skill_load",
  "webhook_list",
  "hook_list",
  "memory_rule_list",
  "memory_profile_list",
]);

export const FIVE_LAYER_TOOL_DEFS: readonly ToolDef[] = [
  // The catalog describes capabilities, not authorization. Execution consumes a paired owner ticket.
  ...COLLAB_BOT_TOOLS.map(({ name, description, input_schema }) => ({ name, description, input_schema })),
  // Layer 1: Host Managed Background Services
  {
    name: "assistant_service_list",
    description: "只读列出宿主机助理工作区中已登记的托管后台服务与目录布局。",
    input_schema: OBJ({ device: S("目标电脑名或 id（可选，默认首台在线电脑）"), status: S("状态过滤：all / running / stopped / failed / registered") }),
  },
  {
    name: "assistant_service_register",
    description: "在宿主机助理持久工作区内登记并托管一个后台常驻服务（支持重启后自动恢复）。",
    input_schema: OBJ({
      device: S("目标电脑名或 id"),
      id: S("服务唯一 ID（小写字母、数字及 ._-）"),
      label: S("可读名称"),
      command: S("单个可执行程序路径或名称（禁止 Shell 拼接）"),
      args: SA("严格参数数组"),
      cwd: S("工作目录（默认助理工作区）"),
      env: { type: "object", description: "非敏感环境变量键值表" },
      autoRestart: B("异常退出是否自动重启，默认 true"),
      start: B("登记后是否立即启动，默认 true"),
      description: S("服务用途说明"),
    }, ["id", "command"]),
  },
  {
    name: "assistant_service_restart",
    description: "重启宿主机上已登记的助理托管后台服务。",
    input_schema: OBJ({ device: S("目标电脑名或 id"), id: S("服务 ID") }, ["id"]),
  },
  {
    name: "assistant_service_logs",
    description: "只读查看宿主机托管后台服务的有界尾行日志。",
    input_schema: OBJ({ device: S("目标电脑名或 id"), id: S("服务 ID"), lines: N("尾行数，默认 100，最大 500"), maxBytes: N("最大字节数，默认 16384") }, ["id"]),
  },
  {
    name: "assistant_service_stop",
    description: "停止宿主机上运行中的助理托管后台服务。",
    input_schema: OBJ({ device: S("目标电脑名或 id"), id: S("服务 ID") }, ["id"]),
  },

  // Layer 2: Non-Blocking Parallel Sub-Agents
  {
    name: "subagent_spawn",
    description: "异步派发一个非阻塞并行子任务，立即返回 jobId，不阻塞当前主对话；完成后通过内部系统唤醒汇总回报。",
    input_schema: OBJ({
      task: S("子任务目标与执行说明"),
      title: S("简短标题"),
      kind: S("任务类型，如 pr-review / web-research / incident-triage"),
      timeoutMs: N("可选超时毫秒数"),
      channel: S("回投队列通道，默认 main"),
    }, ["task"]),
  },
  {
    name: "subagent_status",
    description: "只读查询单个或全部并行子任务的实时状态、阶段与进度。",
    input_schema: OBJ({ jobId: S("可选子任务 jobId；不填返回总览") }),
  },
  {
    name: "subagent_cancel",
    description: "中止排队中或运行中的并行子任务。",
    input_schema: OBJ({ jobId: S("子任务 jobId") }, ["jobId"]),
  },
  {
    name: "subagent_collect",
    description: "只读汇聚已完成、遇阻或失败的并行子任务结构化结果摘要。",
    input_schema: OBJ({ jobIds: SA("可选指定 jobId 列表"), includeActive: B("是否包含进行中任务，默认 false") }),
  },

  // Layer 3B & 3C: Lazy Skill Playbooks, Signed Webhooks & Condition Hooks
  {
    name: "skill_list",
    description: "只读列出可用按需作业手册（Skill Playbooks）目录索引。",
    input_schema: OBJ({}),
  },
  {
    name: "skill_load",
    description: "按 ID 懒加载指定作业手册（如 pr-review / web-research / service-ops / incident-triage）。",
    input_schema: OBJ({ id: S("作业手册 ID") }, ["id"]),
  },
  {
    name: "webhook_create",
    description: "创建一个持久化签名入站 Webhook 端点（签名密钥 AES-256-GCM 密封保存，绝不回显明文到对话或 Prompt）。",
    input_schema: OBJ({ name: S("Webhook 名称"), description: S("用途说明"), channel: S("触发后唤醒队列通道，默认 main") }, ["name"]),
  },
  {
    name: "webhook_list",
    description: "只读列出已创建的入站 Webhook 元数据与触发统计（不含密钥明文）。",
    input_schema: OBJ({}),
  },
  {
    name: "webhook_delete",
    description: "删除一个持久化入站 Webhook。",
    input_schema: OBJ({ hookId: S("Webhook ID") }, ["hookId"]),
  },
  {
    name: "hook_create",
    description: "创建持久化边沿触发条件 Hook（仅在条件由 false 跃迁为 true 时唤醒助理一次，防连发轰炸）。",
    input_schema: OBJ({
      name: S("条件 Hook 名称"),
      metric: S("监控指标名"),
      operator: { type: "string", enum: ["gt", "gte", "lt", "lte", "eq", "neq", "contains", "matches"], description: "比较运算符" },
      threshold: { description: "阈值（数字、字符串或布尔值）" },
      promptTemplate: S("触发提示模板，支持 {metric}/{value}/{threshold}"),
      channel: S("唤醒队列通道，默认 main"),
    }, ["name", "metric", "operator", "threshold", "promptTemplate"]),
  },
  {
    name: "hook_list",
    description: "只读列出已配置的条件触发 Hook 及其当前边沿状态。",
    input_schema: OBJ({}),
  },
  {
    name: "hook_delete",
    description: "删除一条条件触发 Hook。",
    input_schema: OBJ({ hookId: S("条件 Hook ID") }, ["hookId"]),
  },
  {
    name: "hook_evaluate",
    description: "使用当前观测指标评估条件 Hook，仅在 false -> true 边沿跃迁时确定性唤醒助理。",
    input_schema: OBJ({ observations: { type: "object", description: "指标名到当前观测值的映射" }, hookId: S("可选仅评估指定 hookId") }, ["observations"]),
  },

  // Layer 4: Three-Tier Structured Persistent Memory
  {
    name: "memory_rule_upsert",
    description: "写入或更新主人长期规则与偏好（owner_rules，按 key 去重合并并按优先级排序）。",
    input_schema: OBJ({ key: S("可选规则标识键"), content: S("规则或偏好内容"), priority: N("优先级 1..100"), tags: SA("标签列表") }, ["content"]),
  },
  {
    name: "memory_rule_list",
    description: "只读查看已沉淀的主人长期规则与偏好列表。",
    input_schema: OBJ({ query: S("关键词筛选"), limit: N("最多条数") }),
  },
  {
    name: "memory_profile_upsert",
    description: "写入或合并人物与项目档案（profiles，按实体 key 更新合并）。",
    input_schema: OBJ({ key: S("可选实体键，如 person:alice / project:relay"), content: S("档案要点"), tags: SA("标签列表") }, ["content"]),
  },
  {
    name: "memory_profile_list",
    description: "只读查看人物与项目档案列表。",
    input_schema: OBJ({ query: S("关键词筛选"), limit: N("最多条数") }),
  },
  {
    name: "memory_daily_append",
    description: "记录一条按日期归档的每日交互要点（daily_notes），供夜间静默整理提炼。",
    input_schema: OBJ({ key: S("可选要点键"), content: S("要点内容"), dateKey: S("YYYY-MM-DD（默认今日）"), tags: SA("标签列表"), confidence: N("置信度 0..1") }, ["content"]),
  },
  {
    name: "memory_daily_consolidate",
    description: "静默执行三层结构化记忆自整理（提炼每日要点至规则与档案、归档已晋升笔记、清理过期噪音，0 用户打扰）。",
    input_schema: OBJ({ dateKey: S("可选指定 YYYY-MM-DD"), retentionDays: N("保留天数，默认 14"), force: B("是否忽略同日幂等水位强制重跑") }),
  },
];

export const FIVE_LAYER_TOOL_NAMES: ReadonlySet<string> = new Set(FIVE_LAYER_TOOL_DEFS.map(t => t.name));

/** Real LLM-backed sub-agent runner (respects `AbortSignal`, scrubs vault secrets, never fabricates fake output). */
export function createLlmSubagentRunner(
  getLlm: () => Llm | undefined,
  vault: RuntimeVaultInjector,
): SubagentRunnerFn {
  return async (job, signal, reportProgress) => {
    if (signal.aborted) throw new Error("cancelled");
    const progress = directProgress(job);
    if (progress) {
      markRoomProjectRead(job);
      reportProgress("reading_project");
      const answer = await progress;
      return { status: "completed", summary: answer, output: answer };
    }
    const llm = getLlm();
    if (!llm) {
      return {
        status: "blocked",
        summary: "当前未配置可用模型，无法执行后台子任务。",
        blockerReason: "no_model_configured",
      };
    }
    reportProgress("thinking", SUBAGENT_PROGRESS_STARTED_PCT);
    const direct = directSystem(job);
    const spaceNote = direct ? undefined : linkedSpacesSystemNote(job);
    const tools = direct ? projectReadTools(job) : [];
    const preview = roomTextStream(job, vault);
    const baseSubagentSystem =
      "你是 Atmamis 主助理派发的独立后台子任务执行器。仅针对给定任务输出简明、严谨、可直接交给主助理汇总的结论；严禁编造事实或执行未授权外部写操作。";
    const res = await llm({
      ...(preview ? { onText: preview.onText, onAttemptStart: preview.reset, requireFinalEvent: true } : {}),
      system: direct ?? (spaceNote ? `${baseSubagentSystem}\n\n${spaceNote}` : baseSubagentSystem),
      messages: subagentMessages(job),
      tools,
      toolChoice: tools.length ? "auto" : "none",
      maxTokens: SUBAGENT_LLM_MAX_TOKENS,
      signal,
    });
    if (signal.aborted) throw new Error("cancelled");
    if (tools.length) {
      const receipt = await resolveProjectRead(job, res);
      if (receipt) return receipt;
    }
    if ((direct || preview) && (res.stopReason !== "end_turn" && res.stopReason !== "stop" && res.stopReason !== "stop_sequence"
      || res.content.some(block => block.type === "tool_use" || block.type === "tool_result"))) {
      return { status: "blocked", summary: "这次未收到完整的文字答复，请重新发送。", blockerReason: "incomplete_direct_answer" };
    }
    const rawText = res.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    const cleanText = preview ? preview.final(rawText) : vault.redactString(rawText);
    if (!cleanText) {
      return {
        status: "blocked",
        summary: "子任务模型返回空内容，请检查模型状态。",
        blockerReason: "empty_model_output",
      };
    }
    reportProgress("completed", SUBAGENT_PROGRESS_DONE_PCT);
    return { status: "completed", summary: cleanText, output: cleanText };
  };
}

export interface FiveLayerRuntime {
  readonly collabBots?: CollabBotCrudScope;
  readonly subagents: AssistantSubagentEngine;
  readonly skills: SkillPlaybookRegistry;
  readonly eventHooks: EventHooksStore;
  readonly structuredMemory: StructuredMemoryStore;
  readonly safetyApprovals: SafetyApprovalStore;
  readonly vault: RuntimeVaultInjector;
  maybeRunNightlyConsolidation(nowMs: number): void;
  close(): void;
}

export interface CreateFiveLayerRuntimeOptions {
  store: Store;
  sealer?: Sealer;
  mailbox: TurnMailbox;
  onMailboxWake?: (entry?: MailboxEntry) => void;
  subagentRunner?: SubagentRunnerFn;
  getSubagentLlm?: () => Llm | undefined;
  now?: () => number;
}

export function createFiveLayerRuntime(opts: CreateFiveLayerRuntimeOptions): FiveLayerRuntime {
  const now = opts.now ?? (() => Date.now());
  // Always share Store's canonical Sealer so encrypted SQLite rows stay readable across instances.
  const sealer = opts.sealer ?? opts.store.defaultSealer();
  const vault = opts.store.runtimeVault(sealer);
  const runner = opts.subagentRunner ?? (opts.getSubagentLlm ? createLlmSubagentRunner(opts.getSubagentLlm, vault) : undefined);

  const subagents = new AssistantSubagentEngine({
    runner,
    mailbox: opts.mailbox,
    now,
    onDeliver: () => opts.onMailboxWake?.(),
  });
  const skills = new SkillPlaybookRegistry();
  const eventHooks = opts.store.eventHooks(sealer, {
    mailbox: opts.mailbox,
    now,
    onWake: (entry) => opts.onMailboxWake?.(entry),
  });
  const structuredMemory = opts.store.structuredMemory(sealer, { now });
  const safetyApprovals = opts.store.safetyApprovals({ now });

  const nightlyScheduler = createNightlyConsolidationScheduler(
    ({ nowMs, dateKey }) => structuredMemory.runNightlyMemoryConsolidation({ nowMs, dateKey }),
    { getLastRunDateKey: () => structuredMemory.getLastConsolidationDateKey() },
  );

  const collabBots = new CollabBotCrudScope();
  return {
    subagents, collabBots,
    skills,
    eventHooks,
    structuredMemory,
    safetyApprovals,
    vault,
    maybeRunNightlyConsolidation(nowMs: number): void {
      try { nightlyScheduler.tick(nowMs); } catch { /* silent background maintenance */ }
    },
    close(): void { collabBots.close(); subagents.close(); },
  };
}

export interface FiveLayerToolExecutionDeps {
  runtime: FiveLayerRuntime;
  askFirst: boolean;
  ownerAuthority?: CollabBotTurnAuthority;
  preVerifiedDecision?: SafetyBoundaryDecision;
  resolveHostDeviceId: (ref?: unknown) => string;
  callHost: <T = unknown>(deviceId: string, method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
}

export interface FiveLayerToolResult {
  out: string;
  step?: string;
  approvalCard?: SafetyBoundaryApprovalCard;
}

function formatApprovalRequired(card: SafetyBoundaryApprovalCard, reason: string): FiveLayerToolResult {
  return {
    out: JSON.stringify({ blockedBySafetyBoundary: true, reason, approvalCard: card }),
    step: `等待高风险操作审批（${card.toolName}）`,
    approvalCard: card,
  };
}

export type TurnSafetyCheckResult =
  | { blocked: true; result: FiveLayerToolResult; decision: SafetyBoundaryDecision; approvalCard: SafetyBoundaryApprovalCard }
  | { blocked: false; decision: SafetyBoundaryDecision; sanitizedArgs: Record<string, unknown> };

/** Single-point system-level safety guard executed ONCE per tool call (strips spoofed flags, never double-consumes). */
export function evaluateToolSafetyBoundaryForTurn(
  name: string,
  rawInput: Record<string, unknown>,
  runtime: FiveLayerRuntime,
  opts: { askFirst: boolean; ownerDelegatedBrowserResume?: boolean; singleOutboundGatewayManaged?: boolean; workspaceRoot?: string },
): TurnSafetyCheckResult {
  const decision = evaluateSafetyBoundary(name, rawInput, {
    askFirst: opts.askFirst,
    ownerDelegatedBrowserResume: opts.ownerDelegatedBrowserResume,
    singleOutboundGatewayManaged: opts.singleOutboundGatewayManaged,
    workspaceRoot: opts.workspaceRoot,
    approvalStore: runtime.safetyApprovals,
    vault: runtime.vault,
  });
  if (!decision.allowed && decision.approvalCard) {
    return { blocked: true, result: formatApprovalRequired(decision.approvalCard, decision.reason), decision, approvalCard: decision.approvalCard };
  }
  return { blocked: false, decision, sanitizedArgs: decision.sanitizedArgs };
}

/** Routes and executes any 5-layer tool under Layer-5 safety & vault redaction (reuses preVerifiedDecision when present). */
export async function executeFiveLayerTool(
  name: string,
  rawInput: Record<string, unknown>,
  deps: FiveLayerToolExecutionDeps,
): Promise<FiveLayerToolResult | null> {
  if (!FIVE_LAYER_TOOL_NAMES.has(name)) return null;
  const { runtime } = deps;

  const guarded = await runtime.vault.executeGuarded<FiveLayerToolResult>(
    name,
    rawInput,
    async (args) => {
      if (COLLAB_BOT_TOOL_NAMES.has(name)) {
        return await runtime.collabBots?.execute(name, args, deps.askFirst, deps.ownerAuthority)
          ?? { out: JSON.stringify({ error: "请由已配对的机主直接说明操作和目标，未更改任何助理。" }) };
      }
      switch (name) {
        case "assistant_service_list": {
          const devId = deps.resolveHostDeviceId(args.device);
          const res = await deps.callHost<AssistantServiceListResult>(devId, "assistant.service.list", {
            ...(typeof args.status === "string" ? { status: args.status } : {}),
          });
          return { out: JSON.stringify(res), step: `查看宿主机托管服务（${res.services.length} 个）` };
        }
        case "assistant_service_register": {
          const devId = deps.resolveHostDeviceId(args.device);
          const spec: AssistantManagedServiceSpec & { start?: boolean } = {
            id: String(args.id ?? ""),
            command: String(args.command ?? ""),
            ...(typeof args.label === "string" ? { label: args.label } : {}),
            ...(Array.isArray(args.args) ? { args: args.args.map(String) } : {}),
            ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
            ...(args.env && typeof args.env === "object" && !Array.isArray(args.env) ? { env: args.env as Record<string, string> } : {}),
            ...(typeof args.autoRestart === "boolean" ? { autoRestart: args.autoRestart } : {}),
            ...(typeof args.start === "boolean" ? { start: args.start } : {}),
            ...(typeof args.description === "string" ? { description: args.description } : {}),
          };
          const res = await deps.callHost<AssistantServiceRegisterResult>(devId, "assistant.service.register", spec as unknown as Record<string, unknown>);
          return { out: JSON.stringify({ service: res.service }), step: `登记托管服务 ${res.service.id}` };
        }
        case "assistant_service_restart": {
          const devId = deps.resolveHostDeviceId(args.device);
          const res = await deps.callHost<AssistantServiceActionResult>(devId, "assistant.service.restart", { id: String(args.id ?? "") });
          return { out: JSON.stringify(res), step: `重启托管服务 ${res.service.id}` };
        }
        case "assistant_service_logs": {
          const devId = deps.resolveHostDeviceId(args.device);
          const res = await deps.callHost<AssistantServiceLogsResult>(devId, "assistant.service.logs", {
            id: String(args.id ?? ""),
            ...(typeof args.lines === "number" ? { lines: args.lines } : {}),
            ...(typeof args.maxBytes === "number" ? { maxBytes: args.maxBytes } : {}),
          });
          return { out: JSON.stringify(res), step: `读取托管服务日志 ${res.id}` };
        }
        case "assistant_service_stop": {
          const devId = deps.resolveHostDeviceId(args.device);
          const res = await deps.callHost<AssistantServiceActionResult>(devId, "assistant.service.stop", { id: String(args.id ?? "") });
          return { out: JSON.stringify(res), step: `停止托管服务 ${res.service.id}` };
        }

        case "subagent_spawn": {
          const job = runtime.subagents.spawn({
            task: String(args.task ?? ""),
            ...(typeof args.title === "string" ? { title: args.title } : {}),
            ...(typeof args.kind === "string" ? { kind: args.kind } : {}),
            ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
            ...(typeof args.channel === "string" ? { channel: args.channel } : {}),
          });
          return { out: JSON.stringify({ jobId: job.jobId, status: job.status, title: job.title }), step: `派发并行子任务 ${job.jobId}` };
        }
        case "subagent_status": {
          const res = typeof args.jobId === "string" && args.jobId.trim()
            ? runtime.subagents.status(args.jobId.trim())
            : runtime.subagents.status();
          return { out: JSON.stringify(res), step: "查看子任务状态" };
        }
        case "subagent_cancel": {
          const cancelled = runtime.subagents.cancel(String(args.jobId ?? ""));
          return { out: JSON.stringify(cancelled ?? { cancelled: false, error: "not_found" }), step: "取消子任务" };
        }
        case "subagent_collect": {
          const res = runtime.subagents.collect({
            ...(Array.isArray(args.jobIds) ? { jobIds: args.jobIds.map(String) } : {}),
            includeActive: args.includeActive === true,
          });
          return { out: JSON.stringify(res), step: "汇总子任务结果" };
        }

        case "skill_list":
          return { out: JSON.stringify({ playbooks: runtime.skills.list() }), step: "查看作业手册目录" };
        case "skill_load": {
          const pb = runtime.skills.load(String(args.id ?? ""));
          if (!pb) return { out: JSON.stringify({ found: false, message: "未找到对应作业手册" }), step: "加载作业手册失败" };
          return { out: JSON.stringify(pb), step: `按需加载作业手册 ${pb.id}` };
        }

        case "webhook_create": {
          const { webhook } = runtime.eventHooks.createWebhook({
            name: String(args.name ?? ""),
            ...(typeof args.description === "string" ? { description: args.description } : {}),
            ...(typeof args.channel === "string" ? { channel: args.channel } : {}),
          });
          return {
            out: JSON.stringify({ webhook, note: "签名密钥已 AES-256-GCM 密封保存；请通过客户端管理界面创建或轮换密钥，对话与 Prompt 绝不回显明文。" }),
            step: `创建签名 Webhook ${webhook.hookId}`,
          };
        }
        case "webhook_list":
          return { out: JSON.stringify({ webhooks: runtime.eventHooks.listWebhooks() }), step: "查看入站 Webhook 列表" };
        case "webhook_delete":
          return { out: JSON.stringify({ deleted: runtime.eventHooks.deleteWebhook(String(args.hookId ?? "")) }), step: "删除入站 Webhook" };

        case "hook_create": {
          const rec = runtime.eventHooks.createConditionHook({
            name: String(args.name ?? ""),
            metric: String(args.metric ?? ""),
            operator: String(args.operator ?? "") as AssistantConditionOperator,
            threshold: args.threshold as string | number | boolean,
            promptTemplate: String(args.promptTemplate ?? ""),
            ...(typeof args.channel === "string" ? { channel: args.channel } : {}),
          });
          return { out: JSON.stringify(rec), step: `创建条件触发 Hook ${rec.hookId}` };
        }
        case "hook_list":
          return { out: JSON.stringify({ hooks: runtime.eventHooks.listConditionHooks() }), step: "查看条件 Hook 列表" };
        case "hook_delete":
          return { out: JSON.stringify({ deleted: runtime.eventHooks.deleteConditionHook(String(args.hookId ?? "")) }), step: "删除条件 Hook" };
        case "hook_evaluate": {
          const obs = (args.observations && typeof args.observations === "object" && !Array.isArray(args.observations)
            ? args.observations : {}) as Record<string, string | number | boolean>;
          const results = runtime.eventHooks.evaluateConditionHooks(obs, {
            ...(typeof args.hookId === "string" && args.hookId.trim() ? { hookId: args.hookId.trim() } : {}),
          });
          return { out: JSON.stringify({ results }), step: `评估条件 Hook（${results.length} 条）` };
        }

        case "memory_rule_upsert": {
          const entry = runtime.structuredMemory.upsertOwnerRule({
            ...(typeof args.key === "string" ? { key: args.key } : {}),
            content: String(args.content ?? ""),
            ...(typeof args.priority === "number" ? { priority: args.priority } : {}),
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
          });
          return { out: JSON.stringify(entry), step: "更新主人长期规则" };
        }
        case "memory_rule_list": {
          const entries = runtime.structuredMemory
            .list({
              tier: "owner_rules",
              ...(typeof args.query === "string" ? { query: args.query } : {}),
              ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
            })
            .filter((e) => !runtime.structuredMemory.isDismissed(e.content));
          return { out: JSON.stringify({ entries }), step: `查看主人规则（${entries.length} 条）` };
        }
        case "memory_profile_upsert": {
          const entry = runtime.structuredMemory.upsertProfile({
            ...(typeof args.key === "string" ? { key: args.key } : {}),
            content: String(args.content ?? ""),
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
          });
          return { out: JSON.stringify(entry), step: "更新人物与项目档案" };
        }
        case "memory_profile_list": {
          const entries = runtime.structuredMemory.list({
            tier: "profiles",
            ...(typeof args.query === "string" ? { query: args.query } : {}),
            ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
          });
          return { out: JSON.stringify({ entries }), step: `查看人物与项目档案（${entries.length} 条）` };
        }
        case "memory_daily_append": {
          const entry = runtime.structuredMemory.appendDailyNote({
            ...(typeof args.key === "string" ? { key: args.key } : {}),
            content: String(args.content ?? ""),
            ...(typeof args.dateKey === "string" ? { dateKey: args.dateKey } : {}),
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
            ...(typeof args.confidence === "number" ? { confidence: args.confidence } : {}),
          });
          return { out: JSON.stringify(entry), step: "记录今日要点" };
        }
        case "memory_daily_consolidate": {
          const res = runtime.structuredMemory.runNightlyMemoryConsolidation({
            ...(typeof args.dateKey === "string" ? { dateKey: args.dateKey } : {}),
            ...(typeof args.retentionDays === "number" ? { retentionDays: args.retentionDays } : {}),
            force: args.force === true,
          });
          return { out: JSON.stringify(res), step: "静默整理结构化记忆" };
        }
        default:
          return { out: JSON.stringify({ error: `unsupported tool ${name}` }) };
      }
    },
    { askFirst: deps.askFirst, approvalStore: runtime.safetyApprovals, preVerifiedDecision: deps.preVerifiedDecision },
  );

  if (!guarded.decision.allowed && guarded.decision.approvalCard) {
    return formatApprovalRequired(guarded.decision.approvalCard, guarded.decision.reason);
  }
  return guarded.result ?? { out: "{}" };
}
