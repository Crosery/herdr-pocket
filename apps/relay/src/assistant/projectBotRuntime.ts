/**
 * Orchestrates Project Manager lifecycle, Attributed Proxy Card routing from Chief Assistant,
 * unbypassable 6-element alignment validation, idempotent Hand-to-Bot session handover,
 * and atomic TOCTOU-safe read-only Advisor consultations.
 */
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  PROJECT_BOT_LIMITS, extractMentionedBotIds, formatProjectProxyMarker, isPseudoConfirmationText, isValidProjectItemStatus,
  validateProjectAlignmentSpec,
  type AdvisorRecommendationTable, type AdvisorRiskTier, type AdvisorTriggerKind,
  type ProjectAlignmentSpec, type ProjectAlignmentValidationResult, type ProjectBotOverviewSnapshot,
  type ProjectHandoverMessage, type ProjectItemCardKind,
  type ProjectItemRecord, type ProjectItemReply, type ProjectItemStatus,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import { MAX_AUTO_PREMISE_ATTACKS, consultAdvisorEngine, evaluateAdvisorTriggerPolicy } from "./advisorEngine.ts";
import type { ProjectBotRecord, CollabBotProfilePatch } from "@herdr-pocket/protocol";
import { collabBotModel } from "./collabBotModelResolver.ts";
import { CollabBotRoutines } from "./collabBotRoutines.ts";
import { BotCollaborationRuntime } from "./botCollaborationRuntime.ts";
import type { CollaborationServices } from "./collaborationServices.ts";
import type { BotExecution } from "./botCollaborationStore.ts";
import type { Llm } from "./llmTypes.ts";
import {
  ProjectBotStore, ProjectBotStoreError,
  type CreateProjectBotInput, type CreateProjectItemInput, type UpdateProjectBotPatch,
} from "./projectBotStore.ts";

const REPLY_ID_HEX_CHARS = 10;
const ROUTING_TITLE_MAX_CHARS = 72;
const HANDOVER_TITLE_MAX_CHARS = 48;
const HANDOVER_TITLE_PREFIX_RE = /^(?:接管(?:会话)?[：:]\s*)+/;

export interface ReplyProjectItemInput {
  requestId?: string; actor?: string; mode?: ProjectItemReply["mode"]; text?: string;
  alignment?: Partial<ProjectAlignmentSpec>; nextStatus?: ProjectItemStatus;
}
export interface ReplyProjectItemResult {
  item: ProjectItemRecord; validation?: ProjectAlignmentValidationResult; peerBotsWoken: 0; execution?: BotExecution;
}
export interface HandToBotInput {
  title?: string; summary?: string; sourceSessionKey: string; sourceAgentKey?: string;
  messages: ProjectHandoverMessage[]; alignment?: Partial<ProjectAlignmentSpec>;
  status?: ProjectItemStatus; cardKind?: ProjectItemCardKind;
}
export interface HandToBotResult { item: ProjectItemRecord; preservedMessageCount: number; deduplicated?: boolean; }
export interface ProjectAdvisorConsultRequest {
  itemId?: string; trigger?: AdvisorTriggerKind; riskTier?: AdvisorRiskTier;
  explicitUserAsk?: boolean; question: string; options?: string[]; contextSummary?: string;
}
export interface ProjectAdvisorConsultResponse {
  table: AdvisorRecommendationTable; isolated: true; pollutedExecutionThread: false; readOnly: true; item?: ProjectItemRecord;
}
export interface MainAssistantProjectRouteResult {
  routed: true; bot: ProjectBotRecord; item: ProjectItemRecord; receiptText: string;
  proxyMarker: string; codebaseIngestedIntoMain: false;
}
export interface ProjectBotRuntimeOptions {
  collaboration?: CollaborationServices;
  store: Store | ProjectBotStore; now?: () => number; getAdvisorLlm?: () => Llm | undefined;
}

function sanitizeHandoverMessages(raw: unknown): ProjectHandoverMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ProjectHandoverMessage[] = [];
  for (let i = 0; i < raw.length && out.length < PROJECT_BOT_LIMITS.maxHandoverMessages; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const text = typeof rec.text === "string" ? rec.text : "";
    const role = rec.role === "user" || rec.role === "assistant" || rec.role === "system" ? rec.role : "user";
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `hm_${i + 1}`;
    const ts = typeof rec.ts === "number" && Number.isFinite(rec.ts) ? Math.trunc(rec.ts) : Date.now();
    out.push({ id, role, text, ts });
  }
  return out;
}

function mergeHandoverMessages(
  existing: readonly ProjectHandoverMessage[] | undefined,
  incoming: readonly ProjectHandoverMessage[],
): ProjectHandoverMessage[] {
  const merged: ProjectHandoverMessage[] = [];
  const seen = new Set<string>();
  for (const m of [...(existing ?? []), ...incoming]) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    merged.push(m);
    if (merged.length >= PROJECT_BOT_LIMITS.maxHandoverMessages) break;
  }
  return merged;
}

function stripHandoverPrefix(raw: string): string {
  return raw.trim().replace(HANDOVER_TITLE_PREFIX_RE, "").trim();
}

export class ProjectBotRuntime {
  readonly store: ProjectBotStore;
  readonly collaboration: BotCollaborationRuntime;
  private readonly now: () => number;
  private readonly getAdvisorLlm?: () => Llm | undefined;
  readonly routines: CollabBotRoutines;
  private readonly services: CollaborationServices;
  private overviewLlmCalls = 0;

  constructor(opts: ProjectBotRuntimeOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.store = opts.store instanceof ProjectBotStore ? opts.store : new ProjectBotStore(opts.store, { now: this.now });
    this.getAdvisorLlm = opts.getAdvisorLlm;
    this.services = opts.collaboration ?? {};
    this.collaboration = new BotCollaborationRuntime(this.store, { ...this.services, onClose: () => {
      this.routines.close();
      this.services.onClose?.();
    } }, this.now);
    this.routines = new CollabBotRoutines(this.collaboration, this.now);
    this.routines.refresh();
  }

  getOverviewLlmCalls(): number { return this.overviewLlmCalls; }
  collabProviders() { return this.services.models?.providerLabels?.() ?? []; }
  /** Resolves an isolated LLM (including ACP-backed follow-main or pinned model) for a project bot. */
  resolveBotLlm(projectId: string): Llm | null {
    const bot = this.store.getBot(projectId);
    if (!bot || bot.enabled === false) return null;
    if (this.services.models) {
      try { return collabBotModel(bot, this.services.models, randomUUID()); } catch { return null; }
    }
    return this.getAdvisorLlm?.() ?? null;
  }
  listBots(): { bots: ProjectBotRecord[]; activeProjectId: string | null } { return { bots: this.store.listBots(), activeProjectId: this.store.getActiveProjectId() }; }
  getBot(projectId: string): ProjectBotRecord | null { return this.store.getBot(projectId); }
  createBot(input: CreateProjectBotInput): ProjectBotRecord { return this.store.createBot(input); }
  updateBot(projectId: string, patch: UpdateProjectBotPatch): { bot: ProjectBotRecord; activeProjectId: string | null } {
    const { bot, activeProjectId } = this.updateCollabBot(projectId, patch);
    return { bot, activeProjectId };
  }

  updateCollabBot(projectId: string, patch: UpdateProjectBotPatch, privatePatch?: CollabBotProfilePatch) {
    const store = this.store.collaboration;
    const active = store.activeExecutions().filter(run => run.projectId === projectId && run.jobId);
    const result = store.atomic(() => {
      const profile = store.archives.edit(projectId, privatePatch ?? { revision: store.archives.read(projectId).revision });
      if (privatePatch && ["soul", "memory", "notes", "routines"].some(k => Object.hasOwn(privatePatch, k))) store.fenceBot(projectId);
      const updated = this.store.updateBot(projectId, patch);
      if (patch.handoffGrants !== undefined) this.collaboration.updateGrants(projectId);
      return { bot: updated, profile, activeProjectId: this.store.getActiveProjectId() };
    });
    this.collaboration.cancelRevoked();
    for (const run of active) if (store.execution(run.itemId)?.status === "stopped") this.collaboration.bridge.engine.cancel(run.jobId!);
    if (this.services.onRoomChange) {
      for (const room of store.listRooms("direct", projectId)) this.services.onRoomChange(room.roomId);
    }
    this.routines.refresh();
    return result;
  }
  switchActiveProject(projectId: string | null): { activeProjectId: string | null; clearedGrantCount: number } { return this.store.switchActiveProject(projectId); }
  deleteBot(projectId: string): boolean {
    const removed = this.collaboration.deleteBot(projectId);
    if (removed) this.routines.refresh();
    return removed;
  }
  /** Reads SQLite directly for 60-second cross-project overview with strictly 0 LLM invocations. */
  getOverviewSnapshot(): ProjectBotOverviewSnapshot { return this.store.getOverviewSnapshot(); }
  listItems(projectId: string, status?: ProjectItemStatus): ProjectItemRecord[] { return this.store.listItems(projectId, status); }
  getItem(projectId: string, itemId: string): ProjectItemRecord { return this.store.getItemScoped(projectId, itemId); }
  createItem(projectId: string, input: CreateProjectItemInput): ProjectItemRecord { return this.store.createItem(projectId, input); }

  /**
   * Routes a Proxy Card reply back to the originating Project Manager.
   * Unbypassably enforces strict projectId isolation (403), 6-element alignment with non-empty `outOfScope`
   * across ALL modes for non-canceled `pm_alignment` transitions, and rejects pseudo-confirmations.
   */
  replyToItem(projectId: string, itemId: string, input: ReplyProjectItemInput): ReplyProjectItemResult {
    const existing = this.store.getItemScoped(projectId, itemId);
    const mode: ProjectItemReply["mode"] = input.mode ?? "custom_reply";
    const replyText = typeof input.text === "string" ? input.text.trim() : "";
    if (replyText.length > PROJECT_BOT_LIMITS.maxFieldChars ||
      Object.values(input.alignment ?? {}).some(value => typeof value !== "string" || value.trim().length > PROJECT_BOT_LIMITS.maxFieldChars)) {
      throw new ProjectBotStoreError(400, "bad_request", "回复或对齐内容过长或格式错误，未派发");
    }
    const nextStatus: ProjectItemStatus =
      input.nextStatus && isValidProjectItemStatus(input.nextStatus)
        ? input.nextStatus
        : mode === "accept_all" || existing.status === "needs_you" ? "working" : existing.status;

    if (nextStatus !== "canceled" && replyText && isPseudoConfirmationText(replyText)) {
      throw new ProjectBotStoreError(
        400, "bad_request",
        "不能使用「随便 / 看着办 / 都行 / 你定」等模糊回复确认需求，请明确边界与不做范围",
        { reason: "pseudo_confirmation_rejected" },
      );
    }

    const mergedAlignment: Partial<ProjectAlignmentSpec> = { ...existing.alignment, ...(input.alignment ?? {}) };
    const shouldValidateAlignment = existing.cardKind === "pm_alignment" && nextStatus !== "canceled";

    let validation: ProjectAlignmentValidationResult | undefined;
    if (shouldValidateAlignment) {
      validation = validateProjectAlignmentSpec(mergedAlignment);
      if (!validation.ok) {
        throw new ProjectBotStoreError(400, "bad_request", validation.errorMessage ?? "需求对齐 6 要素未完整填写", { validation });
      }
    }

    const reply: ProjectItemReply = {
      id: `rep_${randomUUID().replace(/-/g, "").slice(0, REPLY_ID_HEX_CHARS)}`,
      actor: input.actor?.trim() || "owner",
      mode,
      text: replyText || (mode === "accept_all" ? "确认 6 要素对齐，按方案推进。" : "已更新对齐内容。"),
      ...(input.alignment ? { alignment: input.alignment } : {}),
      createdAt: this.now(),
    };
    if (mode === "accept_all" && nextStatus !== "working") throw new ProjectBotStoreError(400, "bad_request", "采纳方案必须派发执行");
    if (mode === "system") throw new ProjectBotStoreError(400, "bad_request", "请使用用户回复方式");
    const launch = nextStatus === "working" && (mode === "accept_all" || input.nextStatus === "working" || existing.status !== "working");
    if (launch && mode !== "accept_all" && !replyText && !input.alignment) {
      throw new ProjectBotStoreError(400, "bad_request", "请明确回复或采纳方案");
    }
    if (launch && ["done", "canceled"].includes(existing.status)) throw new ProjectBotStoreError(409, "conflict", "事项已结束");
    const { item, peerBotsWoken, run, duplicate } = this.store.collaboration.atomic(() => {
      const previous = launch && input.requestId && this.store.collaboration.executionByRequest(itemId, input.requestId);
      if (previous) {
        const prior = existing.replies.find(r => r.id === previous.replyId);
        if (!prior || prior.text !== reply.text || prior.mode !== mode || !isDeepStrictEqual(prior.alignment, reply.alignment)) {
          throw new ProjectBotStoreError(409, "conflict", "请求标识已被其他派发使用");
        }
        return { item: existing, peerBotsWoken: 0 as const, run: previous, duplicate: true };
      }
      const saved = this.store.saveItemMutation(projectId, itemId, {
        status: nextStatus, alignment: mergedAlignment, appendReply: reply,
      });
      const run = launch ? this.collaboration.bridge.reserve(saved.item, reply, input.requestId) : undefined;
      return { ...saved, run, duplicate: false };
    });
    if (nextStatus !== "working") this.collaboration.bridge.stopItem(itemId);
    const execution = duplicate ? run : run && this.collaboration.bridge.launch(run, item, reply);
    if (execution?.status === "failed") throw new ProjectBotStoreError(409, "conflict", execution.error!, { execution });
    return { item, ...(validation ? { validation } : {}), peerBotsWoken, execution };
  }

  /** An accepted host write is not a completed task. Never turn RPC failures into successful approvals. */
  async replyWithReceipt(projectId: string, itemId: string, input: ReplyProjectItemInput): Promise<ReplyProjectItemResult> {
    const result = this.replyToItem(projectId, itemId, input);
    if (!result.execution?.agentKey) return result;
    const execution = await this.collaboration.bridge.waitForHost(result.execution);
    if (execution.status !== "sent") {
      throw new ProjectBotStoreError(409, "conflict", execution.error ?? "未确认会话接收任务", { execution });
    }
    return { ...result, item: this.getItem(projectId, itemId), execution };
  }

  /** Losslessly & idempotently hands over a managed session into a project item, enforcing cross-project 403 isolation. */
  handToBot(projectId: string, input: HandToBotInput): HandToBotResult {
    const bot = this.store.getBot(projectId);
    if (!bot) throw new ProjectBotStoreError(404, "not_found", `协作助理「${projectId}」不存在`);
    const sourceSessionKey = typeof input.sourceSessionKey === "string" ? input.sourceSessionKey.trim() : "";
    if (!sourceSessionKey) throw new ProjectBotStoreError(400, "bad_request", "移交接管需要提供有效的当前会话");
    const messages = sanitizeHandoverMessages(input.messages);
    if (messages.length === 0) throw new ProjectBotStoreError(400, "bad_request", "移交接管的会话消息不能为空");

    const existing = this.store.findItemBySourceSessionKey(sourceSessionKey);
    if (existing) {
      if (existing.projectId !== projectId) {
        throw new ProjectBotStoreError(403, "forbidden", "该会话已归属其他协作助理，禁止跨项目接管");
      }
      const mergedMessages = mergeHandoverMessages(existing.handoverMessages, messages);
      const summary = input.summary?.trim() || `已从当前会话无损同步 ${mergedMessages.length} 条上下文消息给协作助理「${bot.name}」继续跟进。`;
      const { item } = this.store.saveItemMutation(projectId, existing.itemId, {
        summary,
        ...(input.alignment ? { alignment: input.alignment } : {}),
        ...(input.sourceAgentKey?.trim() ? { sourceAgentKey: input.sourceAgentKey.trim() } : {}),
        handoverMessages: mergedMessages,
      });
      return { item, preservedMessageCount: item.handoverMessages?.length ?? 0, deduplicated: true };
    }

    const lastUser = [...messages].reverse().find((m) => m.role === "user")?.text.trim();
    const cleanedTitle = input.title ? stripHandoverPrefix(input.title) : "";
    const title = cleanedTitle
      ? `接管会话：${cleanedTitle.slice(0, HANDOVER_TITLE_MAX_CHARS)}`
      : lastUser ? `接管会话：${stripHandoverPrefix(lastUser).slice(0, HANDOVER_TITLE_MAX_CHARS)}` : "接管当前会话";
    const summary = input.summary?.trim() || `已从当前会话无损移交 ${messages.length} 条上下文消息给协作助理「${bot.name}」继续跟进。`;
    const item = this.store.createItem(projectId, {
      title, summary, status: input.status ?? "needs_you", cardKind: input.cardKind ?? "pm_alignment",
      alignment: input.alignment, sourceSessionKey, sourceAgentKey: input.sourceAgentKey?.trim() || undefined, handoverMessages: messages,
    });
    return { item, preservedMessageCount: item.handoverMessages?.length ?? 0, deduplicated: false };
  }

  /** Runs an isolated, strictly read-only Advisor consultation with atomic SQLite `attack_premise` slot reservation. */
  async consultAdvisor(projectId: string, req: ProjectAdvisorConsultRequest): Promise<ProjectAdvisorConsultResponse> {
    const bot = this.store.getBot(projectId);
    if (!bot) throw new ProjectBotStoreError(404, "not_found", `协作助理「${projectId}」不存在`);
    if (bot.enabled === false) throw new ProjectBotStoreError(409, "conflict", "这位协作助理已停用");
    if (!bot.advisorEnabled) throw new ProjectBotStoreError(400, "bad_request", `项目「${bot.name}」当前未启用只读顾问`);
    const generation = this.store.collaboration.generation(projectId);
    const item = req.itemId ? this.store.getItemScoped(projectId, req.itemId) : undefined;
    const trigger: AdvisorTriggerKind = req.trigger ?? (req.options?.length ? "pm_tradeoff" : "direct_mention");
    const riskTier: AdvisorRiskTier = req.riskTier ?? "T2";
    const explicitUserAsk = req.explicitUserAsk ?? (trigger === "direct_mention");

    const decision = evaluateAdvisorTriggerPolicy({
      trigger, riskTier, explicitUserAsk,
      premiseAttackCount: item?.premiseAttackCount ?? 0,
      sameErrorFailureCount: item?.sameErrorFailureCount ?? 0,
      reviewRounds: item?.reviewRounds ?? 0,
    });
    if (!decision.allowed) {
      const isLowRiskAutoBlock = decision.reason === "t0_t1_no_auto_trigger";
      throw new ProjectBotStoreError(
        isLowRiskAutoBlock ? 403 : 409,
        isLowRiskAutoBlock ? "forbidden" : "conflict",
        decision.message ?? "当前条件不满足顾问触发规则",
        { blockedReason: decision.reason },
      );
    }

    let reservedPremiseCount: number | undefined;
    if (item && trigger === "attack_premise") {
      const slot = this.store.tryReservePremiseAttack(projectId, item.itemId, MAX_AUTO_PREMISE_ATTACKS);
      if (!slot.reserved) {
        throw new ProjectBotStoreError(
          409, "conflict",
          `单事项自动前提质疑已达上限（${MAX_AUTO_PREMISE_ATTACKS} 次），请交由人工拍板`,
          { blockedReason: "premise_attack_cap_reached" },
        );
      }
      reservedPremiseCount = slot.premiseAttackCount;
    }

    let result;
    try {
      const models = this.services.models;
      if (bot.executionMode && bot.executionMode !== "follow_main" && !models) throw new ProjectBotStoreError(409, "conflict", "所选模型尚未配置");
      if (models || this.getAdvisorLlm) this.store.collaboration.atomic(() => this.store.collaboration.archives.reserve(projectId, this.now()));
      result = await consultAdvisorEngine({
        bot, item, trigger, riskTier, explicitUserAsk, question: req.question,
        options: req.options, contextSummary: req.contextSummary,
        ...(reservedPremiseCount !== undefined ? { premiseAttackCountOverride: reservedPremiseCount } : {}),
        llm: models ? collabBotModel(bot, models, randomUUID()) : this.getAdvisorLlm?.(),
      });
    } catch (err) {
      this.store.collaboration.atomic(() => {
        if (item && reservedPremiseCount !== undefined && this.store.collaboration.generation(projectId) === generation) {
          this.store.releasePremiseAttack(projectId, item.itemId);
        }
      });
      throw err;
    }

    const updatedItem = this.store.collaboration.atomic(() => {
      if (this.store.collaboration.generation(projectId) !== generation) {
        throw new ProjectBotStoreError(409, "conflict", "咨询期间原项目已移除，结果已丢弃");
      }
      return item && this.store.saveItemMutation(projectId, item.itemId, { advisorTable: result.table }).item;
    });
    return { table: result.table, isolated: true, pollutedExecutionThread: false, readOnly: true, ...(updatedItem ? { item: updatedItem } : {}) };
  }

  /**
   * Detects explicit single-project intent in Chief Assistant messages and proxies it via an
   * Attributed Proxy Card without ingesting single-project codebase details into Chief Assistant context.
   */
  tryRouteMainAssistantMessage(userText: string): MainAssistantProjectRouteResult | null {
    const text = userText.trim();
    if (!text) return null;
    const bots = this.store.listBots();
    if (bots.length === 0) return null;
    const lower = text.toLowerCase();
    const direct = extractMentionedBotIds(text, bots);
    const matches = new Set(direct);
    const marked = /(?:项目[:：]\s*|#|(?:在|给|项目)\s+)/gu;
    // Prefer complete explicit targets. A short prefix or a second project is never an implicit grant.
    for (const marker of lower.matchAll(marked)) {
      const rest = lower.slice(marker.index + marker[0].length);
      for (const bot of bots) {
        const label = marker[0] === "#" ? bot.projectId :
          marker[0].startsWith("项目:") || marker[0].startsWith("项目：") ? bot.name :
          basename(bot.repoPath.replace(/\/+$/, ""));
        if (!label || !rest.startsWith(label.toLowerCase()) || /^[\p{L}\p{N}_-]/u.test(rest.slice(label.length))) continue;
        matches.add(bot.projectId);
      }
    }
    if (!matches.size && lower.includes("项目经理")) {
      for (const bot of bots) {
        if ([bot.name.toLowerCase(), bot.projectId].some(label =>
          lower.includes(label + "项目经理") || lower.includes("项目经理 " + label + " ") || lower.endsWith("项目经理 " + label)
        )) matches.add(bot.projectId);
      }
    }
    const matched = matches.size === 1 ? bots.find(bot => matches.has(bot.projectId)) : undefined;
    if (!matched) return null;
    const item = this.store.createItem(matched.projectId, {
      title: text.replace(/\s+/g, " ").slice(0, ROUTING_TITLE_MAX_CHARS),
      summary: `由主助理代理转交，待与协作助理「${matched.name}」补齐 6 要素（含不做范围）。`,
      status: "needs_you", cardKind: "pm_alignment",
      alignment: { goal: text.slice(0, PROJECT_BOT_LIMITS.maxFieldChars) },
    });
    return {
      routed: true, bot: matched, item,
      receiptText: `已转交协作助理「${matched.name}」处理（主助理未读取该仓库细节），请在下方代理卡确认边界或咨询只读顾问。`,
      proxyMarker: formatProjectProxyMarker(matched.projectId, item.itemId),
      codebaseIngestedIntoMain: false,
    };
  }
}
