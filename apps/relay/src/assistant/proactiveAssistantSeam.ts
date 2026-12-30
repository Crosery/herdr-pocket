/**
 * ProactiveAssistantSeam — Minimal, zero-conflict integration seam for `assistant.ts`.
 *
 * Composes all seven code-enforced proactive anti-spam & follow-through invariants behind
 * six narrow entry points so the sole integrator of `assistant.ts` can wire it in ~20 lines:
 *   1. `beginTurn(turnId)` — starts per-turn `ProactiveEvidenceLedger` + tool receipt buffer.
 *   2. `commitTurnRound(turnId)` — advances two-phase evidence commitment between model rounds.
 *   3. `recordToolExecution(turnId, info)` — records source reads, disposition checks, and real
 *      tool execution receipts (driving both Read-Before-Notify and Promise Follow-Through).
 *   4. `dispatchProactiveOutreach(request)` — atomically enforces Invariants #1-#5 before
 *      invoking `SingleOutboundGateway` with strictly single-channel Wave 1 + ordered waves.
 *   5. `recordOwnerResolution(event)` — enforces Invariant #5 (cross-surface dedup & instant
 *      stop across Desktop, App, QQ, WeChat, Feishu, WeCom, DingTalk).
 *   6. `gateReplyAndPromises(turnId, input)` & `handleModelFailure(input)` — enforces
 *      Invariant #6 (no unverified "已查看/已处理/已搞定" + promise deadlines) & Invariant #7
 *      (fail-closed model/ACP fault guard + deterministic single-channel true-P0 fallback).
 */
import type {
  AssistantOrigin,
  AssistantOriginChannel,
  AssistantReachoutChannel,
  OwnerActivitySnapshot,
} from "@herdr-pocket/protocol";
import {
  ProactiveEvidenceLedger,
  READ_INSPECTION_TOOLS,
  evaluateProactiveGate,
  type EvidenceReceipt,
  type EvidenceSourceKind,
  type ProactiveDispositionState,
  type RecordDispositionCheckInput,
  type RecordSourceReadInput,
} from "./proactiveEvidenceGate.ts";
import {
  evaluateInboundTurnOutreachGuard,
  type InboundOutreachGuardReason,
  type InboundTurnOutreachContext,
  type InboundTurnOutreachGuardResult,
} from "./inboundTurnOutreachGuard.ts";
export {
  evaluateInboundTurnOutreachGuard,
  type InboundOutreachGuardReason,
  type InboundTurnOutreachContext,
  type InboundTurnOutreachGuardResult,
} from "./inboundTurnOutreachGuard.ts";
import {
  CrossSurfaceIncidentLedger,
  ProactiveDeliveryArbiter,
  classifyModelOrRuntimeFault,
  computeIncidentFingerprint,
  type ModelFaultFallbackResult,
  type ModelFaultMetric,
  type OwnerCrossSurfaceResolutionInput,
  type OwnerCrossSurfaceResolutionResult,
  type SingleChannelSelectionPlan,
  type SystemVerifiedP0Evidence,
} from "./proactiveDeliveryArbiter.ts";
import {
  evaluateChannelEscalationPolicy,
  type ChannelEscalationDecision,
  type EscalationPriority,
} from "./channelEscalationPolicy.ts";
import {
  NON_FULFILLMENT_TOOLS,
  PERSISTENT_FOLLOWUP_TOOLS,
  ProactivePromiseLedger,
  createToolExecutionReceipt,
  detectImmediateLookPromise,
  type PersistedCommitmentRef,
  type PromiseRecord,
  type ReplyClaimGateResult,
  type ToolExecutionReceipt,
  type ToolReceiptKind,
} from "./proactivePromiseLedger.ts";
import { evaluateOutboundDecisionAndCopyGate } from "./proactiveOutboundCopyGuard.ts";
import {
  isMemoryOutcomeToolName,
  resolveMemoryOutcomeReplyGuard,
  type MemoryToolOutcomeRecord,
} from "./memoryLifecycleGuard.ts";
import type {
  NotifyOwnerRequest,
  OutboundDispatchResult,
  SingleOutboundGateway,
} from "./outboundGateway.ts";

/** Bounded number of concurrent/recent turn contexts kept in memory. */
const MAX_ACTIVE_TURN_CONTEXTS = 128;

interface TurnSeamState {
  readonly turnId: string;
  readonly ledger: ProactiveEvidenceLedger;
  readonly toolReceipts: ToolExecutionReceipt[];
  readonly persistedCommitments: PersistedCommitmentRef[];
  readonly memoryToolRecords: MemoryToolOutcomeRecord[];
  unbackedLookPromiseCount: number;
  roundCount: number;
  readonly createdAt: number;
}

export interface ProactiveSeamOptions {
  gateway: SingleOutboundGateway;
  incidentLedger?: CrossSurfaceIncidentLedger;
  promiseLedger?: ProactivePromiseLedger;
  getOwnerActivity?: () => OwnerActivitySnapshot | null | undefined;
  getConfiguredPriority?: () => readonly AssistantReachoutChannel[];
  getOwnerNames?: () => readonly string[];
  emergencyCooldownMs?: number;
  emergencyMaxPerWindow?: number;
  emergencyWindowMs?: number;
  now?: () => number;
  onFaultMetric?: (metric: ModelFaultMetric) => void;
}

export interface ProactiveOutreachRequest {
  turnId?: string;
  explicitReceipt?: EvidenceReceipt | null;
  dedupKey: string;
  incidentKey?: string;
  title: string;
  summary: string;
  /** Optional external-IM-specific text separated from short TTS `summary` and private `details`. */
  externalImText?: string;
  actionHint?: string;
  origin?: AssistantOrigin;
  eventAt?: number;
  speakerRole?: "owner" | "external" | "system";
  alreadyRepliedInOrigin?: boolean;
  alreadyHandled?: boolean;
  isUnchangedState?: boolean;
  originCanDirectReply?: boolean;
  explicitUrgent?: boolean;
  requiresOwnerDecision?: boolean;
  priority?: EscalationPriority;
  routineCompletion?: boolean;
  escalateBackup?: boolean;
  systemVerifiedEmergency?: boolean;
  /** Opt-in ONLY for system-verified true P0 emergency chasing across backup IMs after Wave 1 succeeds. */
  allowEmergencyMultiChannelChase?: boolean;
  explicitChannel?: AssistantReachoutChannel;
  activePocketDelayMs?: number;
  awayWaveDelayMs?: number;
  agent?: string;
  taskId?: string;
  /** Optional interactive inbound-turn context enforced even on non-`woken` turns. */
  inboundTurn?: InboundTurnOutreachContext;
}

export interface ProactiveOutreachOutcome {
  readonly disposition: ProactiveDispositionState;
  readonly suppressedByCrossSurfaceLedger?: boolean;
  readonly channelPlan?: SingleChannelSelectionPlan;
  readonly escalationDecision?: ChannelEscalationDecision;
  readonly dispatchResult?: OutboundDispatchResult;
}

function inferSourceKindForTool(toolName: string): EvidenceSourceKind {
  if (toolName === "read_logs") return "log_read";
  if (toolName === "read_agent" || toolName === "read_session" || toolName === "search_sessions") {
    return "agent_events";
  }
  if (toolName === "list_tasks" || toolName === "list_calendar_tasks") return "task_state";
  if (toolName === "read_channel_messages" || toolName === "read_thread_history") return "thread_history";
  if (toolName === "check_owner_disposition") return "owner_activity";
  return "tool_query";
}

export class ProactiveAssistantSeam {
  readonly gateway: SingleOutboundGateway;
  readonly incidentLedger: CrossSurfaceIncidentLedger;
  readonly promiseLedger: ProactivePromiseLedger;
  readonly arbiter: ProactiveDeliveryArbiter;
  private readonly getOwnerActivity?: () => OwnerActivitySnapshot | null | undefined;
  private readonly getConfiguredPriority?: () => readonly AssistantReachoutChannel[];
  private readonly getOwnerNames?: () => readonly string[];
  private readonly now: () => number;
  private readonly turns = new Map<string, TurnSeamState>();

  constructor(opts: ProactiveSeamOptions) {
    this.gateway = opts.gateway;
    this.now = opts.now ?? Date.now;
    this.getOwnerActivity = opts.getOwnerActivity;
    this.getConfiguredPriority = opts.getConfiguredPriority;
    this.getOwnerNames = opts.getOwnerNames;
    this.incidentLedger = opts.incidentLedger ?? new CrossSurfaceIncidentLedger({ now: this.now });
    this.promiseLedger = opts.promiseLedger ?? new ProactivePromiseLedger({ now: this.now });
    this.arbiter = new ProactiveDeliveryArbiter({
      gateway: opts.gateway,
      incidentLedger: this.incidentLedger,
      getOwnerActivity: opts.getOwnerActivity,
      getConfiguredPriority: opts.getConfiguredPriority,
      emergencyCooldownMs: opts.emergencyCooldownMs,
      emergencyMaxPerWindow: opts.emergencyMaxPerWindow,
      emergencyWindowMs: opts.emergencyWindowMs,
      now: this.now,
      onFaultMetric: opts.onFaultMetric,
    });
  }

  /** Hook 1: Initializes isolated evidence & receipt state for a turn. */
  beginTurn(turnId: string): ProactiveEvidenceLedger {
    const ledger = new ProactiveEvidenceLedger(turnId, { now: this.now });
    this.turns.set(turnId, {
      turnId,
      ledger,
      toolReceipts: [],
      persistedCommitments: [],
      memoryToolRecords: [],
      unbackedLookPromiseCount: 0,
      roundCount: 1,
      createdAt: this.now(),
    });
    while (this.turns.size > MAX_ACTIVE_TURN_CONTEXTS) {
      const oldest = this.turns.keys().next().value;
      if (oldest) this.turns.delete(oldest);
      else break;
    }
    return ledger;
  }

  /** Hook 2: Commits completed round observations before the next model round starts. */
  commitTurnRound(turnId: string): void {
    const state = this.turns.get(turnId);
    if (!state) return;
    state.ledger.commitRound();
    state.roundCount += 1;
  }

  /** Releases turn state once a turn has fully concluded. */
  endTurn(turnId: string): void {
    this.turns.delete(turnId);
  }

  /** Records pre-fetched source context (immediate) or round tool reads into the turn ledger. */
  recordSourceContext(turnId: string, input: RecordSourceReadInput, opts?: { immediate?: boolean }): void {
    const state = this.ensureTurn(turnId);
    state.ledger.recordSourceRead(input, opts);
  }

  /** Records an explicit prior-disposition / owner-read-or-reply check into the turn ledger. */
  recordPriorDisposition(
    turnId: string,
    input: RecordDispositionCheckInput,
    opts?: { immediate?: boolean },
  ): void {
    const state = this.ensureTurn(turnId);
    state.ledger.recordPriorDispositionCheck(input, opts);
  }

  /** Hook 3: Records a real tool execution into BOTH the evidence gate and promise ledger. */
  recordToolExecution(
    turnId: string,
    input: {
      toolName: string;
      ok: boolean;
      outputSummary?: string;
      targetId?: string;
      channel?: AssistantOriginChannel;
      threadId?: string;
      ownerAlreadyRepliedAfter?: boolean;
      ownerReadAt?: number;
      alreadyHandled?: boolean;
      checkedPriorDisposition?: boolean;
      promiseId?: string;
      persistedCommitment?: PersistedCommitmentRef;
      immediate?: boolean;
    },
  ): ToolExecutionReceipt {
    const state = this.ensureTurn(turnId);
    const kind: ToolReceiptKind = READ_INSPECTION_TOOLS.has(input.toolName) ? "read" : "action";
    const receipt = createToolExecutionReceipt({
      toolName: input.toolName,
      kind,
      ok: input.ok,
      target: input.targetId,
      summary: input.outputSummary,
      executedAt: this.now(),
    });

    if (isMemoryOutcomeToolName(input.toolName)) {
      state.memoryToolRecords.push({
        toolName: input.toolName,
        ok: Boolean(input.ok),
        output: input.outputSummary ?? "",
      });
    }

    if (receipt.ok) {
      state.toolReceipts.push(receipt);
      if (input.persistedCommitment?.id?.trim()) {
        state.persistedCommitments.push({ ...input.persistedCommitment, toolName: input.toolName });
      } else if (PERSISTENT_FOLLOWUP_TOOLS.has(input.toolName) && input.targetId?.trim()) {
        const refKind: PersistedCommitmentRef["kind"] =
          input.toolName === "remind" || input.toolName === "create_reminder"
            ? "reminder"
            : input.toolName === "send_to_agent"
              ? "delegation"
              : input.toolName === "register_side_hook"
                ? "side_hook"
                : "task";
        state.persistedCommitments.push({ kind: refKind, id: input.targetId.trim(), toolName: input.toolName });
      }
      if (READ_INSPECTION_TOOLS.has(input.toolName)) {
        state.ledger.recordSourceRead(
          {
            sourceId: input.targetId || `${input.toolName}:${receipt.receiptId}`,
            kind: inferSourceKindForTool(input.toolName),
            content: input.outputSummary,
            channel: input.channel,
            threadId: input.threadId,
            observedAt: receipt.executedAt,
            ownerAlreadyRepliedAfter: input.ownerAlreadyRepliedAfter,
            ownerReadAt: input.ownerReadAt,
            alreadyHandled: input.alreadyHandled,
            checkedPriorDisposition: input.checkedPriorDisposition,
          },
          { immediate: input.immediate },
        );
      } else if (!NON_FULFILLMENT_TOOLS.has(input.toolName)) {
        state.ledger.recordVerifiedAction(
          {
            toolName: input.toolName,
            kind: "verified_tool_execution",
            ok: true,
            targetId: input.targetId,
            recordedAt: receipt.executedAt,
          },
          { immediate: input.immediate },
        );
      }

      if (input.promiseId) {
        this.promiseLedger.attachToolReceipt(input.promiseId, receipt);
      } else {
        for (const open of this.promiseLedger.listOpen()) {
          if (open.expectedTools.length === 0 || open.expectedTools.includes(input.toolName)) {
            this.promiseLedger.attachToolReceipt(open.promiseId, receipt);
          }
        }
      }
    }

    return receipt;
  }

  /** Issues the current committed `EvidenceReceipt` for a turn. */
  issueTurnReceipt(turnId: string): EvidenceReceipt | null {
    const state = this.turns.get(turnId);
    return state ? state.ledger.issueReceipt(this.now()) : null;
  }

  /**
   * Hook 4: Single authoritative entry point for proactive owner outreach.
   * Atomically executes Invariants #1 (Read-Before-Notify), #2 (Quiet-by-Default),
   * #3 (Origin-First), #4 (Single Best-Channel), and #5 (Cross-Surface Dedup & Ack-Stop).
   */
  async dispatchProactiveOutreach(request: ProactiveOutreachRequest): Promise<ProactiveOutreachOutcome> {
    const receipt =
      request.explicitReceipt !== undefined
        ? request.explicitReceipt
        : request.turnId
          ? this.issueTurnReceipt(request.turnId)
          : null;

    const fingerprint = computeIncidentFingerprint({
      dedupKey: request.dedupKey,
      title: request.title,
      summary: request.summary,
      sourceChannel: request.origin?.channel,
      threadId: request.origin?.threadId,
    });
    const incidentKey = request.incidentKey?.trim() || request.dedupKey;

    // Cross-surface dedup / resolved check BEFORE evaluating or dispatching.
    const crossCheck = this.incidentLedger.checkSuppression({
      incidentKey,
      dedupKey: request.dedupKey,
      fingerprint,
    });
    if (crossCheck.suppressed) {
      return {
        disposition: {
          state: "quiet_suppressed",
          reason: crossCheck.reason === "resolved_or_acked" ? "already_handled" : "unchanged_state",
          detail:
            crossCheck.reason === "resolved_or_acked"
              ? `事件 ${incidentKey} 已在 ${crossCheck.entry?.resolvedSurface ?? "其他端"} 确认或处置，全局停追`
              : `事件 ${incidentKey} 相同内容指纹已跨端去重，不重复发送`,
          externalAllowed: false,
        },
        suppressedByCrossSurfaceLedger: true,
      };
    }

    if (request.inboundTurn) {
      const inboundGuard = evaluateInboundTurnOutreachGuard({
        inboundTurn: request.inboundTurn,
        requestedUrgency: request.explicitUrgent ? "urgent" : "normal",
        requestedChannels: request.explicitChannel ? [request.explicitChannel] : undefined,
        title: request.title,
        summary: request.externalImText ?? request.summary,
        actionHint: request.actionHint,
        systemVerifiedEmergency: request.systemVerifiedEmergency,
      });
      if (!inboundGuard.allowed) {
        return {
          disposition: {
            state: "quiet_suppressed",
            reason:
              inboundGuard.reason === "owner_no_action_needed" || inboundGuard.reason === "resolved_or_no_action_needed"
                ? "already_handled"
                : "no_new_owner_decision",
            detail: inboundGuard.detail || "入站回合外发门控拦截，禁止跨端通知主人",
            externalAllowed: false,
          },
        };
      }
    }

    const disposition = evaluateProactiveGate({
      text: request.summary,
      title: request.title,
      origin: request.origin,
      eventAt: request.eventAt,
      receipt,
      speakerRole: request.speakerRole,
      ownerNames: this.getOwnerNames?.(),
      alreadyRepliedInOrigin: request.alreadyRepliedInOrigin,
      alreadyHandled: request.alreadyHandled,
      isUnchangedState: request.isUnchangedState,
      originCanDirectReply: request.originCanDirectReply,
      explicitUrgent: request.explicitUrgent,
      requiresOwnerDecision: request.requiresOwnerDecision,
      systemVerifiedEmergency: request.systemVerifiedEmergency,
    });

    if (disposition.state !== "escalate_single_channel") {
      return { disposition };
    }

    const copyGate = evaluateOutboundDecisionAndCopyGate({
      title: request.title,
      body: request.externalImText ?? request.summary,
      actionHint: request.actionHint,
      urgency: disposition.urgency,
      origin: request.origin,
      systemVerifiedEmergency: request.systemVerifiedEmergency,
    });
    if (!copyGate.allowed) {
      return {
        disposition: {
          state: "quiet_suppressed",
          reason: "no_new_owner_decision",
          detail: copyGate.detail || "外发决策与文案卫生闸拦截，不向外部渠道推送",
          externalAllowed: false,
        },
      };
    }

    const channelPlan = this.arbiter.planSingleChannelDelivery({
      urgency: disposition.urgency,
      sourceChannel: request.origin?.channel,
      explicitChannel: request.explicitChannel,
      activePocketDelayMs: request.activePocketDelayMs,
      awayWaveDelayMs: request.awayWaveDelayMs,
      systemVerifiedEmergency: request.systemVerifiedEmergency,
      allowEmergencyMultiChannelChase: request.allowEmergencyMultiChannelChase,
    });
    const escalationDecision = evaluateChannelEscalationPolicy({
      urgency: disposition.urgency,
      priority: request.priority,
      requiresOwnerDecision: request.requiresOwnerDecision,
      routineCompletion: request.routineCompletion,
      escalateBackupOverride: request.escalateBackup,
      systemVerifiedEmergency: request.systemVerifiedEmergency,
      allowEmergencyMultiChannelChase: request.allowEmergencyMultiChannelChase,
      sourceChannel: request.origin?.channel,
      explicitChannel: request.explicitChannel,
      boundChannels: this.gateway.availableChannels(),
      configuredPriority: this.getConfiguredPriority?.(),
      ownerActivity: this.getOwnerActivity?.() ?? null,
      activePocketDelayMs: request.activePocketDelayMs,
      unreadWindowMs: request.awayWaveDelayMs,
    });

    if (escalationDecision.mode === "silent_today_feed") {
      return {
        disposition: {
          state: "quiet_suppressed",
          reason: "non_urgent_guard",
          detail: "低价值常规完成事件默认静默沉淀到今日动态，不发送外部 IM 打扰",
          externalAllowed: false,
        },
        channelPlan,
        escalationDecision,
      };
    }

    const wave1Targets: AssistantReachoutChannel[] = [
      ...escalationDecision.localWave1Channels,
      ...(escalationDecision.externalWave1Channel ? [escalationDecision.externalWave1Channel] : []),
    ];

    // Wave 1 is strictly single-channel; timed backup escalation (QQ <-> WeChat) arms only
    // when high-priority / approval / verified P0 requires unread follow-up, and cancels on Ack-Stop.
    const notifyReq: NotifyOwnerRequest = {
      urgency: disposition.urgency,
      channels: wave1Targets,
      userExplicitDualChannel: false,
      escalateBackup: escalationDecision.escalateBackup,
      ...(escalationDecision.followupWaves.length > 0
        ? {
            followupWaves: escalationDecision.followupWaves.map((step) => ({
              delayMs: step.delayMs,
              channels: [step.channel],
            })),
          }
        : escalationDecision.failoverBackupChannels.length > 0
          ? {
              followupWaves: escalationDecision.failoverBackupChannels.map((ch) => ({
                delayMs: escalationDecision.unreadWindowMs,
                channels: [ch],
              })),
            }
          : {}),
      sourceChannel: request.origin?.channel,
      dedupKey: request.dedupKey,
      incidentKey,
      stateFingerprint: fingerprint,
      title: request.title,
      summary: request.summary,
      ...(request.externalImText ? { externalImText: request.externalImText } : {}),
      actionHint: request.actionHint,
      sender: request.origin?.sender,
      threadId: request.origin?.threadId,
      space: request.origin?.space,
      agent: request.agent,
      taskId: request.taskId,
      evidenceReceipt: disposition.receipt,
      requireEvidenceReceipt: true,
      systemVerifiedEmergency: request.systemVerifiedEmergency,
      ...(escalationDecision.allowTimedBackupEscalation
        ? escalationDecision.allowMultiChannelChase
          ? { allowEmergencyMultiChannelChase: true }
          : {}
        : { allowEmergencyMultiChannelChase: false }),
    };

    const dispatchResult = await this.gateway.notifyOwner(notifyReq);
    if (dispatchResult.status === "sent") {
      this.incidentLedger.recordDelivery({
        incidentKey: dispatchResult.incidentKey,
        dedupKey: request.dedupKey,
        fingerprint,
        surfaces: dispatchResult.deliveredChannels,
        sourceChannel: request.origin?.channel,
        threadId: request.origin?.threadId,
      });
    }

    return {
      disposition,
      channelPlan,
      escalationDecision,
      dispatchResult,
    };
  }

  /** Hook 4b: Evaluates the code-level inbound-turn outreach guard for non-`woken` interactive turns. */
  evaluateInboundTurnOutreach(input: {
    inboundTurn: InboundTurnOutreachContext;
    requestedUrgency: "normal" | "urgent";
    requestedChannels?: readonly AssistantReachoutChannel[];
    title: string;
    summary: string;
    actionHint?: string;
    systemVerifiedEmergency?: boolean;
  }): InboundTurnOutreachGuardResult {
    return evaluateInboundTurnOutreachGuard(input);
  }

  /** Hook 5: Records owner read/reply/ack/disposal on ANY surface -> instant global stop. */
  recordOwnerResolution(input: OwnerCrossSurfaceResolutionInput): OwnerCrossSurfaceResolutionResult {
    return this.incidentLedger.recordOwnerResolution(input, this.gateway);
  }

  /** Hook 6a: Gates reply claims against domain-matched tool receipts & persisted commitment IDs. */
  gateReplyAndPromises(
    turnId: string,
    input: {
      text: string;
      ownerSurface: AssistantOriginChannel;
      threadId?: string;
      persistedCommitments?: readonly PersistedCommitmentRef[];
      round?: number;
      expectedToolsForNewPromise?: readonly string[];
      deadlineMs?: number;
      autoRegisterPromise?: boolean;
    },
  ): ReplyClaimGateResult & { expiredPromises: PromiseRecord[] } {
    const state = this.ensureTurn(turnId);
    const memGuardFallback = resolveMemoryOutcomeReplyGuard(input.text, state.memoryToolRecords);
    if (memGuardFallback) {
      const expiredPromises = this.promiseLedger.sweepDuePromises(this.now());
      return {
        allowed: false,
        violation: "domain_tool_receipt_mismatch",
        claimedDomain: "generic",
        safeFallbackText: memGuardFallback,
        expiredPromises,
      };
    }
    const mergedPersisted = [
      ...state.persistedCommitments,
      ...(input.persistedCommitments ?? []),
    ];
    const gate = this.promiseLedger.gateReplyClaims({
      text: input.text,
      turnReceipts: state.toolReceipts,
      ownerSurface: input.ownerSurface,
      threadId: input.threadId,
      persistedCommitments: mergedPersisted,
      priorUnbackedLookPromises: state.unbackedLookPromiseCount,
      round: input.round ?? state.roundCount,
      expectedToolsForNewPromise: input.expectedToolsForNewPromise,
      deadlineMs: input.deadlineMs,
      autoRegisterPromise: input.autoRegisterPromise,
    });
    if (
      detectImmediateLookPromise(input.text) &&
      state.toolReceipts.filter((r) => r.ok && !NON_FULFILLMENT_TOOLS.has(r.toolName)).length === 0
    ) {
      state.unbackedLookPromiseCount += 1;
    }
    const expiredPromises = this.promiseLedger.sweepDuePromises(this.now());
    return { ...gate, expiredPromises };
  }

  /** Hook 6b: Handles LLM/ACP/429/timeout/empty/garbled failure fail-closed + optional true P0 fallback. */
  async handleModelFailure(input: {
    error?: unknown;
    rawOutput?: string;
    isAcp?: boolean;
    occasion: string;
    systemEmergency?: SystemVerifiedP0Evidence | null;
  }): Promise<ModelFaultFallbackResult | null> {
    const fault = classifyModelOrRuntimeFault({
      error: input.error,
      rawOutput: input.rawOutput,
      isAcp: input.isAcp,
    });
    if (!fault.isFault) return null;
    return this.arbiter.handleModelFault({
      fault,
      occasion: input.occasion,
      systemEmergency: input.systemEmergency,
    });
  }

  getFaultMetrics(): readonly ModelFaultMetric[] {
    return this.arbiter.getFaultMetrics();
  }

  private ensureTurn(turnId: string): TurnSeamState {
    const existing = this.turns.get(turnId);
    if (existing) return existing;
    this.beginTurn(turnId);
    return this.turns.get(turnId)!;
  }
}
