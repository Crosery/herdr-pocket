/**
 * Unified 5-Layer Private Assistant Tool Catalog, Runtime Wiring & Guarded Router.
 *
 * Centralizes tool definitions and guarded execution for:
 * - Layer 1: `assistant.service.list / register / restart / logs / stop`
 * - Layer 2: `subagent.spawn / status / cancel / collect`
 * - Layer 3B/3C: `skill.list / load`, `webhook.create / list / delete`, `hook.create_condition / list / delete / evaluate`
 * - Layer 4: `memory.structured.upsert / list / consolidate`
 * - Layer 5: All tool executions pass through `evaluateSafetyBoundary` + `RuntimeVaultInjector`
 */
import type {
  AssistantConditionOperator,
  AssistantManagedServiceSpec,
  AssistantServiceActionResult,
  AssistantServiceListResult,
  AssistantServiceLogsResult,
  AssistantServiceRegisterResult,
  SafetyBoundaryApprovalCard,
  StructuredMemoryTier,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import { Sealer } from "./configstore.ts";
import { EventHooksStore } from "./eventHooks.ts";
import type { ToolDef } from "./llm.ts";
import { RuntimeVaultInjector, SafetyApprovalStore, evaluateSafetyBoundary } from "./safetyBoundary.ts";
import { createNightlyConsolidationScheduler } from "./scheduledDispatch.ts";
import { SkillPlaybookRegistry } from "./skillPlaybooks.ts";
import { StructuredMemoryStore } from "./structuredMemory.ts";
import { AssistantSubagentEngine, type SubagentRunnerFn } from "./subagentEngine.ts";
import type { MailboxEntry, TurnMailbox } from "./turnMailbox.ts";

const S = (description?: string) => (description ? { type: "string", description } : { type: "string" });
const N = (description?: string) => (description ? { type: "number", description } : { type: "number" });
const B = (description?: string) => (description ? { type: "boolean", description } : { type: "boolean" });
const SA = (description?: string) =>
  description ? { type: "array", items: { type: "string" }, description } : { type: "array", items: { type: "string" } };
const OBJ = (properties: Record<string, unknown>, required?: string[]): Record<string, unknown> =>
  required?.length ? { type: "object", properties, required } : { type: "object", properties };

export const FIVE_LAYER_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "assistant.service.list",
  "assistant.service.logs",
  "subagent.status",
  "subagent.collect",
  "skill.list",
  "skill.load",
  "webhook.list",
  "hook.list",
  "memory.structured.list",
]);

export const FIVE_LAYER_TOOL_DEFS: readonly ToolDef[] = [
  // Layer 1: Host Managed Services
  {
    name: "assistant.service.list",
    description: "只读列出宿主机助理工作区中已登记的托管后台服务与目录布局。",
    input_schema: OBJ({ device: S("目标电脑名或 id（可选，默认首台在线电脑）"), status: S("状态过滤：all / running / stopped / failed / registered") }),
  },
  {
    name: "assistant.service.register",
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
    name: "assistant.service.restart",
    description: "重启宿主机上已登记的助理托管后台服务。",
    input_schema: OBJ({ device: S("目标电脑名或 id"), id: S("服务 ID") }, ["id"]),
  },
  {
    name: "assistant.service.logs",
    description: "只读查看宿主机托管后台服务的有界尾行日志。",
    input_schema: OBJ({ device: S("目标电脑名或 id"), id: S("服务 ID"), lines: N("尾行数，默认 100，最大 500"), maxBytes: N("最大字节数，默认 16384") }, ["id"]),
  },
  {
    name: "assistant.service.stop",
    description: "停止宿主机上运行中的助理托管后台服务。",
    input_schema: OBJ({ device: S("目标电脑名或 id"), id: S("服务 ID") }, ["id"]),
  },

  // Layer 2: Non-Blocking Parallel Sub-Agents
  {
    name: "subagent.spawn",
    description: "异步派发一个非阻塞并行子任务，立即返回 jobId，不阻塞当前主对话；完成后自动汇总回投主对话队列。",
    input_schema: OBJ({
      task: S("子任务目标与执行说明"),
      title: S("简短标题"),
      kind: S("任务类型，如 pr-review / web-research / incident-triage"),
      timeoutMs: N("可选超时毫秒数"),
      channel: S("回投队列通道，默认 main"),
    }, ["task"]),
  },
  {
    name: "subagent.status",
    description: "只读查询单个或全部并行子任务的实时状态、阶段与进度。",
    input_schema: OBJ({ jobId: S("可选子任务 jobId；不填返回总览") }),
  },
  {
    name: "subagent.cancel",
    description: "中止排队中或运行中的并行子任务。",
    input_schema: OBJ({ jobId: S("子任务 jobId") }, ["jobId"]),
  },
  {
    name: "subagent.collect",
    description: "只读汇聚已完成、遇阻或失败的并行子任务结构化结果摘要。",
    input_schema: OBJ({ jobIds: SA("可选指定 jobId 列表"), includeActive: B("是否包含进行中任务，默认 false") }),
  },

  // Layer 3B & 3C: Lazy Skill Playbooks, Signed Webhooks & Condition Hooks
  {
    name: "skill.list",
    description: "只读列出可用按需作业手册（Skill Playbooks）目录索引。",
    input_schema: OBJ({}),
  },
  {
    name: "skill.load",
    description: "按 ID 懒加载指定作业手册（如 pr-review / web-research / service-ops / incident-triage）。",
    input_schema: OBJ({ id: S("作业手册 ID") }, ["id"]),
  },
  {
    name: "webhook.create",
    description: "创建一个持久化签名入站 Webhook 端点（签名密钥 AES-256-GCM 密封保存，绝不回显明文到对话或 Prompt）。",
    input_schema: OBJ({ name: S("Webhook 名称"), description: S("用途说明"), channel: S("触发后唤醒队列通道，默认 main") }, ["name"]),
  },
  {
    name: "webhook.list",
    description: "只读列出已创建的入站 Webhook 元数据与触发统计（不含密钥明文）。",
    input_schema: OBJ({}),
  },
  {
    name: "webhook.delete",
    description: "删除一个持久化入站 Webhook。",
    input_schema: OBJ({ hookId: S("Webhook ID") }, ["hookId"]),
  },
  {
    name: "hook.create_condition",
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
    name: "hook.list",
    description: "只读列出已配置的条件触发 Hook 及其当前边沿状态。",
    input_schema: OBJ({}),
  },
  {
    name: "hook.delete",
    description: "删除一条条件触发 Hook。",
    input_schema: OBJ({ hookId: S("条件 Hook ID") }, ["hookId"]),
  },
  {
    name: "hook.evaluate",
    description: "使用当前观测指标评估条件 Hook，仅在 false -> true 边沿跃迁时确定性唤醒助理。",
    input_schema: OBJ({ observations: { type: "object", description: "指标名到当前观测值的映射" }, hookId: S("可选仅评估指定 hookId") }, ["observations"]),
  },

  // Layer 4: Three-Tier Structured Persistent Memory
  {
    name: "memory.structured.upsert",
    description: "写入或合并三层结构化持久记忆（owner_rules / profiles / daily_notes）。",
    input_schema: OBJ({
      tier: { type: "string", enum: ["owner_rules", "profiles", "daily_notes"], description: "记忆层级" },
      key: S("去重/实体键"),
      content: S("记忆内容"),
      priority: N("优先级 1..100"),
      tags: SA("标签列表"),
      dateKey: S("daily_notes 对应 YYYY-MM-DD"),
      confidence: N("置信度 0..1"),
    }, ["tier", "content"]),
  },
  {
    name: "memory.structured.list",
    description: "只读查询三层结构化持久记忆（主人规则、人物/项目档案、每日要点）。",
    input_schema: OBJ({
      tier: { type: "string", enum: ["owner_rules", "profiles", "daily_notes"] },
      dateKey: S("按 YYYY-MM-DD 过滤"),
      query: S("关键词筛选"),
      limit: N("最多条数"),
    }),
  },
  {
    name: "memory.structured.consolidate",
    description: "静默执行三层结构化记忆自整理（提炼每日要点至规则与档案、清理过期临时噪音，0 用户打扰）。",
    input_schema: OBJ({ dateKey: S("可选指定 YYYY-MM-DD"), retentionDays: N("保留天数，默认 14"), force: B("是否忽略同日幂等水位强制重跑") }),
  },
];

export const FIVE_LAYER_TOOL_NAMES: ReadonlySet<string> = new Set(FIVE_LAYER_TOOL_DEFS.map((t) => t.name));

export interface FiveLayerRuntime {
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
  now?: () => number;
}

export function createFiveLayerRuntime(opts: CreateFiveLayerRuntimeOptions): FiveLayerRuntime {
  const now = opts.now ?? (() => Date.now());
  const sealer = opts.sealer ?? new Sealer(null);
  const subagents = new AssistantSubagentEngine({
    runner: opts.subagentRunner,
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
  const vault = opts.store.runtimeVault(sealer);

  const nightlyScheduler = createNightlyConsolidationScheduler(
    ({ nowMs, dateKey }) => structuredMemory.runNightlyMemoryConsolidation({ nowMs, dateKey }),
    { getLastRunDateKey: () => structuredMemory.getLastConsolidationDateKey() },
  );

  return {
    subagents,
    skills,
    eventHooks,
    structuredMemory,
    safetyApprovals,
    vault,
    maybeRunNightlyConsolidation(nowMs: number): void {
      try {
        nightlyScheduler.tick(nowMs);
      } catch {
        // Silent background maintenance must never interrupt active assistant turns.
      }
    },
    close(): void {
      subagents.close();
    },
  };
}

export interface FiveLayerToolExecutionDeps {
  runtime: FiveLayerRuntime;
  askFirst: boolean;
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
    out: JSON.stringify({
      blockedBySafetyBoundary: true,
      reason,
      approvalCard: card,
    }),
    step: `等待高风险操作审批（${card.toolName}）`,
    approvalCard: card,
  };
}

/** System-level safety guard usable for ANY tool call inside `Assistant.tool()`. */
export function checkToolSafetyBoundary(
  name: string,
  rawInput: Record<string, unknown>,
  runtime: FiveLayerRuntime,
  askFirst: boolean,
): FiveLayerToolResult | null {
  const decision = evaluateSafetyBoundary(name, rawInput, {
    askFirst,
    approvalStore: runtime.safetyApprovals,
    vault: runtime.vault,
  });
  if (!decision.allowed && decision.approvalCard) {
    return formatApprovalRequired(decision.approvalCard, decision.reason);
  }
  return null;
}

/** Routes and executes any 5-layer tool under unbypassable Layer-5 safety & vault redaction. */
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
      switch (name) {
        case "assistant.service.list": {
          const devId = deps.resolveHostDeviceId(args.device);
          const res = await deps.callHost<AssistantServiceListResult>(devId, "assistant.service.list", {
            ...(typeof args.status === "string" ? { status: args.status } : {}),
          });
          return { out: JSON.stringify(res), step: `查看宿主机托管服务（${res.services.length} 个）` };
        }
        case "assistant.service.register": {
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
        case "assistant.service.restart": {
          const devId = deps.resolveHostDeviceId(args.device);
          const res = await deps.callHost<AssistantServiceActionResult>(devId, "assistant.service.restart", { id: String(args.id ?? "") });
          return { out: JSON.stringify(res), step: `重启托管服务 ${res.service.id}` };
        }
        case "assistant.service.logs": {
          const devId = deps.resolveHostDeviceId(args.device);
          const res = await deps.callHost<AssistantServiceLogsResult>(devId, "assistant.service.logs", {
            id: String(args.id ?? ""),
            ...(typeof args.lines === "number" ? { lines: args.lines } : {}),
            ...(typeof args.maxBytes === "number" ? { maxBytes: args.maxBytes } : {}),
          });
          return { out: JSON.stringify(res), step: `读取托管服务日志 ${res.id}` };
        }
        case "assistant.service.stop": {
          const devId = deps.resolveHostDeviceId(args.device);
          const res = await deps.callHost<AssistantServiceActionResult>(devId, "assistant.service.stop", { id: String(args.id ?? "") });
          return { out: JSON.stringify(res), step: `停止托管服务 ${res.service.id}` };
        }

        case "subagent.spawn": {
          const job = runtime.subagents.spawn({
            task: String(args.task ?? ""),
            ...(typeof args.title === "string" ? { title: args.title } : {}),
            ...(typeof args.kind === "string" ? { kind: args.kind } : {}),
            ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
            ...(typeof args.channel === "string" ? { channel: args.channel } : {}),
          });
          return { out: JSON.stringify({ jobId: job.jobId, status: job.status, title: job.title }), step: `派发并行子任务 ${job.jobId}` };
        }
        case "subagent.status": {
          const res = typeof args.jobId === "string" && args.jobId.trim()
            ? runtime.subagents.status(args.jobId.trim())
            : runtime.subagents.status();
          return { out: JSON.stringify(res), step: "查看子任务状态" };
        }
        case "subagent.cancel": {
          const cancelled = runtime.subagents.cancel(String(args.jobId ?? ""));
          return { out: JSON.stringify(cancelled ?? { cancelled: false, error: "not_found" }), step: "取消子任务" };
        }
        case "subagent.collect": {
          const res = runtime.subagents.collect({
            ...(Array.isArray(args.jobIds) ? { jobIds: args.jobIds.map(String) } : {}),
            includeActive: args.includeActive === true,
          });
          return { out: JSON.stringify(res), step: "汇总子任务结果" };
        }

        case "skill.list":
          return { out: JSON.stringify({ playbooks: runtime.skills.list() }), step: "查看作业手册目录" };
        case "skill.load": {
          const pb = runtime.skills.load(String(args.id ?? ""));
          if (!pb) return { out: JSON.stringify({ found: false, message: "未找到对应作业手册" }), step: "加载作业手册失败" };
          return { out: JSON.stringify(pb), step: `按需加载作业手册 ${pb.id}` };
        }

        case "webhook.create": {
          // Plaintext signing secret stays sealed and is NEVER emitted into LLM tool output/prompt!
          const { webhook } = runtime.eventHooks.createWebhook({
            name: String(args.name ?? ""),
            ...(typeof args.description === "string" ? { description: args.description } : {}),
            ...(typeof args.channel === "string" ? { channel: args.channel } : {}),
          });
          return {
            out: JSON.stringify({ webhook, note: "签名密钥已 AES-256-GCM 密封保存，不会输出到对话历史或模型上下文。" }),
            step: `创建签名 Webhook ${webhook.hookId}`,
          };
        }
        case "webhook.list":
          return { out: JSON.stringify({ webhooks: runtime.eventHooks.listWebhooks() }), step: "查看入站 Webhook 列表" };
        case "webhook.delete":
          return { out: JSON.stringify({ deleted: runtime.eventHooks.deleteWebhook(String(args.hookId ?? "")) }), step: "删除入站 Webhook" };

        case "hook.create_condition": {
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
        case "hook.list":
          return { out: JSON.stringify({ hooks: runtime.eventHooks.listConditionHooks() }), step: "查看条件 Hook 列表" };
        case "hook.delete":
          return { out: JSON.stringify({ deleted: runtime.eventHooks.deleteConditionHook(String(args.hookId ?? "")) }), step: "删除条件 Hook" };
        case "hook.evaluate": {
          const obs = (args.observations && typeof args.observations === "object" && !Array.isArray(args.observations)
            ? args.observations : {}) as Record<string, string | number | boolean>;
          const results = runtime.eventHooks.evaluateConditionHooks(obs, {
            ...(typeof args.hookId === "string" && args.hookId.trim() ? { hookId: args.hookId.trim() } : {}),
          });
          return { out: JSON.stringify({ results }), step: `评估条件 Hook（${results.length} 条）` };
        }

        case "memory.structured.upsert": {
          const entry = runtime.structuredMemory.upsert({
            tier: String(args.tier ?? "") as StructuredMemoryTier,
            ...(typeof args.key === "string" ? { key: args.key } : {}),
            content: String(args.content ?? ""),
            ...(typeof args.priority === "number" ? { priority: args.priority } : {}),
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
            ...(typeof args.dateKey === "string" ? { dateKey: args.dateKey } : {}),
            ...(typeof args.confidence === "number" ? { confidence: args.confidence } : {}),
          });
          return { out: JSON.stringify(entry), step: `更新结构化记忆（${entry.tier}）` };
        }
        case "memory.structured.list": {
          const entries = runtime.structuredMemory.list({
            ...(typeof args.tier === "string" ? { tier: args.tier as StructuredMemoryTier } : {}),
            ...(typeof args.dateKey === "string" ? { dateKey: args.dateKey } : {}),
            ...(typeof args.query === "string" ? { query: args.query } : {}),
            ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
          });
          return { out: JSON.stringify({ entries }), step: `读取结构化记忆（${entries.length} 条）` };
        }
        case "memory.structured.consolidate": {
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
    { askFirst: deps.askFirst, approvalStore: runtime.safetyApprovals },
  );

  if (!guarded.decision.allowed && guarded.decision.approvalCard) {
    return formatApprovalRequired(guarded.decision.approvalCard, guarded.decision.reason);
  }
  return guarded.result ?? { out: "{}" };
}
