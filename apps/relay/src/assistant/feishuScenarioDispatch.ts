/**
 * Group Arbitration Execution, Thread-Sticky Guarded Publishing, and Dual-Path
 * In-Thread Bot-to-Bot Collaboration (Path A Native Bot Event + Path B Internal Handoff).
 *
 * Extracted from `feishuScenario.ts` to keep scenario execution cohesive and <= 800 lines.
 */
import type { FeishuArbiterDecision, FeishuBotHandoffRecord } from "@herdr-pocket/protocol";
import type { FeishuBindingRecord, FeishuBindingStore, FeishuRoomPolicyRecord } from "./feishuBindingStore.ts";
import { FEISHU_THINKING_EMOJI, type FeishuApiClient, type FeishuBridgeManager, type FeishuReplyMessageResult } from "./feishuBridge.ts";
import type { FeishuGroupContextStore } from "./feishuGroupContext.ts";
import { FEISHU_EXTERNAL_BOT_MAX_STEPS, resolveEffectiveFeishuRoomPolicy } from "./feishuGroupPolicyHelpers.ts";
import type { FeishuLoopGuard } from "./feishuLoopGuard.ts";
import { FeishuProgressCardController } from "./feishuProgressCard.ts";
import type { ArbiterCandidatePublicCard, FeishuReplyArbiter } from "./feishuReplyArbiter.ts";

import { buildPhoneTeamTools } from "./phoneTeamTools.ts";
import { phonePartitionToken } from "./phoneReply.ts";
import type { BotCollaborationRuntime } from "./botCollaborationRuntime.ts";

const MAX_STAGE2_THREAD_CHUNKS = 3;

export interface FeishuHandoffTelemetry {
  nativeClaimed: number;
  internalClaimed: number;
  dedupedBlocked: number;
  chainDepthBlocked: number;
}

export interface FeishuScenarioDispatcherDeps {
  store: FeishuBindingStore;
  contextStore: FeishuGroupContextStore;
  loopGuard: FeishuLoopGuard;
  arbiter: FeishuReplyArbiter;
  phoneTeam?: BotCollaborationRuntime;
  feishuBridge: FeishuBridgeManager;
  telemetry: FeishuHandoffTelemetry;
  buildCandidateCard: (binding: FeishuBindingRecord, policy: FeishuRoomPolicyRecord, mentionedDirectly: boolean) => ArbiterCandidatePublicCard;
  trackAsync: (task: Promise<void>) => void;
  isClosed?: () => boolean;
  isSocialThreadTakenOver?: (scope: { assistantId: string; bindingId: string; roomId: string; externalThreadId?: string }) => boolean;
  isSocialMessageRecalled?: (scope: { bindingId: string; connectorId?: string; roomId: string; messageId: string }) => boolean;
  recordSocialFailure?: (input: {
    assistantId: string; bindingId: string; roomId: string; externalThreadId?: string;
    replyToMessageId: string; phase: "failed" | "unverified"; error?: string;
  }) => void;
  recordSocialActivity?: (input: {
    assistantId: string; bindingId: string; roomId: string; externalThreadId?: string;
    replyToMessageId: string; phase: "drafting" | "sending" | "reading" | "pending_approval"; detail?: string; settled?: boolean;
  }) => void;
  onRoomConcurrencyReleased?: (roomId: string) => void;
  progressDelayMs?: number;
  recordSocialOutbound?: (input: {
    assistantId: string; bindingId: string; connectorId: string; roomId: string; externalThreadId?: string;
    chatType: "group" | "thread" | "dm"; senderName: string; text: string; externalMessageId: string; replyToMessageId: string;
  }) => void;
  notifyOwnerEscalation?: (info: {
    bindingId: string;
    roomId: string;
    messageId: string;
    reason: string;
    draftText?: string;
    approvalId?: string;
  }) => Promise<void> | void;
}

export class FeishuScenarioDispatcher {
  private readonly deps: FeishuScenarioDispatcherDeps;

  constructor(deps: FeishuScenarioDispatcherDeps) {
    this.deps = deps;
  }

  private isSourceRecalled(binding: FeishuBindingRecord, roomId: string, targetMessageId: string, rootMessageId?: string): boolean {
    const ids = rootMessageId && rootMessageId !== targetMessageId ? [targetMessageId, rootMessageId] : [targetMessageId];
    for (const mid of ids) {
      if (!mid) continue;
      if (this.deps.contextStore.isMessageRecalled(binding.authDomain, roomId, mid)) return true;
      if (this.deps.isSocialMessageRecalled?.({ bindingId: binding.bindingId, connectorId: binding.connectorId, roomId, messageId: mid })) return true;
    }
    return false;
  }

  async executeArbitratedDecision(input: {
    decisionId: string;
    decision: FeishuArbiterDecision;
    candidatesByBindingId: Map<string, ArbiterCandidatePublicCard>;
    authDomain: string;
    roomId: string;
    threadId?: string;
    rootId?: string;
    messageId: string;
    senderId: string;
    senderLabel: string;
    text: string;
    onSideEffect?: (reason: string) => void;
  }): Promise<void | { keepPending?: boolean }> {
    const { decisionId, decision, candidatesByBindingId, authDomain, roomId, threadId, rootId, messageId, senderId, senderLabel, text, onSideEffect } = input;
    if (decision.action === "ignore") return;

    if (decision.action === "escalate_owner") {
      const speaker = (decision.speakerBindingId ? candidatesByBindingId.get(decision.speakerBindingId) : undefined) ?? candidatesByBindingId.values().next().value;
      if (!speaker) return;
      if (this.isSourceRecalled(speaker.binding, roomId, messageId, rootId)) return;
      const approval = this.deps.store.createPendingApproval({
        bindingId: speaker.binding.bindingId,
        roomId,
        targetMessageId: messageId,
        actionKind: "escalate_owner",
        draftText: text,
        reason: decision.reason,
      });
      await this.deps.notifyOwnerEscalation?.({
        bindingId: speaker.binding.bindingId,
        roomId,
        messageId,
        reason: decision.reason,
        approvalId: approval.approvalId,
      });
      return;
    }

    const speaker = decision.speakerBindingId ? candidatesByBindingId.get(decision.speakerBindingId) : undefined;
    if (!speaker) return;
    const speakerAssistantId = speaker.binding.targetKind === "project" && speaker.binding.botId ? speaker.binding.botId : "main";
    if (this.deps.isSocialThreadTakenOver?.({ assistantId: speakerAssistantId, bindingId: speaker.binding.bindingId, roomId, externalThreadId: threadId })) {
      return;
    }
    const api = this.deps.feishuBridge.getApiClient(speaker.binding.connectorId);
    if (!api) return;

    if (decision.action === "react_only" && decision.reaction) {
      if (this.isSourceRecalled(speaker.binding, roomId, messageId, rootId)) return;
      const recheck = this.deps.loopGuard.preSendRecheck({
        bindingId: speaker.binding.bindingId,
        expectedBindingVersion: speaker.binding.bindingVersion,
        roomId,
        rootMessageId: rootId ?? messageId,
        targetMessageId: messageId,
        ...(threadId ? { threadId } : {}),
      });
      if (!recheck.allowed) return;
      const rxBudget = this.deps.loopGuard.reserveOutboundBudget(speaker.binding, speaker.policy, roomId);
      if (!rxBudget.reserved) {
        this.deps.arbiter.metrics.budgetExhausted += 1;
        return;
      }
      const rxId = typeof api.addReaction === "function" ? await api.addReaction(messageId, decision.reaction).catch(() => "") : "";
      if (!rxId) {
        this.deps.loopGuard.releaseOutboundBudget(rxBudget.token);
        this.deps.recordSocialFailure?.({
          assistantId: speakerAssistantId,
          bindingId: speaker.binding.bindingId,
          roomId,
          ...(threadId ? { externalThreadId: threadId } : {}),
          replyToMessageId: messageId,
          phase: "failed",
          error: "feishu_reaction_denied",
        });
        return;
      }
      this.deps.store.recordRateEvent(speaker.binding.bindingId, roomId, "react");
      this.deps.loopGuard.releaseOutboundBudget(rxBudget.token);
      this.deps.feishuBridge.markRuntimeOutbound(speaker.binding.connectorId);
      return;
    }

    if (this.deps.isClosed?.()) return { keepPending: true };
    const slot = await this.deps.loopGuard.acquireOrWaitRoomConcurrency(roomId, {
      isCancelled: () => Boolean(this.deps.isClosed?.()),
    });
    if (!slot.acquired) {
      if (this.deps.isClosed?.()) return { keepPending: true };
      this.deps.arbiter.metrics.budgetExhausted += 1;
      return speaker.mentionedDirectly ? { keepPending: true } : undefined;
    }
    let thinkingReactionId = "";
    let activeBudgetToken: string | undefined;
    const warRoomEnabled =
      speaker.policy.scenario === "multi_bot_war_room" &&
      speaker.policy.allowBotToBotInThread &&
      speaker.binding.botToBotThreadEnabled;
    const pinInThread = Boolean(threadId) || warRoomEnabled;
    const isLiveAllowed = () =>
      !this.deps.isClosed?.() &&
      this.deps.loopGuard.preSendRecheck({
        bindingId: speaker.binding.bindingId,
        expectedBindingVersion: speaker.binding.bindingVersion,
        roomId,
        rootMessageId: rootId ?? messageId,
        targetMessageId: messageId,
        ...(threadId ? { threadId } : {}),
        ...(activeBudgetToken ? { excludeBudgetToken: activeBudgetToken } : {}),
      }).allowed &&
      !this.isSourceRecalled(speaker.binding, roomId, messageId, rootId) &&
      !this.deps.isSocialThreadTakenOver?.({ assistantId: speakerAssistantId, bindingId: speaker.binding.bindingId, roomId, externalThreadId: threadId });
    const progress = new FeishuProgressCardController({
      api,
      bindingId: speaker.binding.bindingId,
      messageId,
      ...(threadId ? { expectedThreadId: threadId } : {}),
      pinThread: pinInThread,
      assistantName: speaker.displayName,
      isAllowed: isLiveAllowed,
      ...(this.deps.progressDelayMs !== undefined ? { progressDelayMs: this.deps.progressDelayMs } : {}),
    });
    try {
      if (this.deps.isClosed?.()) return { keepPending: true };
      if (!isLiveAllowed()) return;
      this.deps.recordSocialActivity?.({
        assistantId: speakerAssistantId,
        bindingId: speaker.binding.bindingId,
        roomId,
        ...(threadId ? { externalThreadId: threadId } : {}),
        replyToMessageId: messageId,
        phase: "drafting",
      });
      thinkingReactionId = typeof api.addReaction === "function" ? await api.addReaction(messageId, FEISHU_THINKING_EMOJI).catch(() => "") : "";
      progress.armSlowProgress();

      const consultants = (decision.consultantBindingIds ?? [])
        .map((id) => candidatesByBindingId.get(id))
        .filter((c): c is ArbiterCandidatePublicCard => Boolean(c));

      const peersForHandoff = warRoomEnabled
        ? this.deps.store
            .listActiveRoomBindings(authDomain, roomId)
            .filter(
              (p) =>
                p.binding.bindingId !== speaker.binding.bindingId &&
                p.binding.botToBotThreadEnabled &&
                p.policy.allowBotToBotInThread &&
                p.policy.scenario === "multi_bot_war_room",
            )
            .map((p) => this.deps.buildCandidateCard(p.binding, p.policy, false))
        : [];

      const runtime = this.deps.phoneTeam;
      const binding = speaker.binding;
      const authorized = () => {
        const policy = resolveEffectiveFeishuRoomPolicy(this.deps.store, binding, roomId, Date.now()).policy;
        return Boolean(policy?.enabled && !policy.muted && policy.allowInternalConsult
          && this.deps.loopGuard.preSendRecheck({
            bindingId: binding.bindingId, expectedBindingVersion: binding.bindingVersion, roomId,
            rootMessageId: rootId ?? messageId, targetMessageId: messageId, ...(threadId ? { threadId } : {}),
          }).allowed && !this.isSourceRecalled(binding, roomId, messageId, rootId)
          && !this.deps.isSocialThreadTakenOver?.({ assistantId: "main", bindingId: binding.bindingId, roomId, externalThreadId: threadId }));
      };
      const partitionId = phonePartitionToken(authDomain, binding.bindingId, String(binding.bindingVersion),
        binding.connectorId, roomId, threadId || rootId || messageId);
      const phoneTeam = runtime && binding.targetKind === "main" && speaker.policy.allowInternalConsult && authorized()
        ? {
            authorized,
            tools: (signal: AbortSignal) => {
              const built = buildPhoneTeamTools(runtime, {
                assistantId:"main", source:"phone", partitionId, turnId:phonePartitionToken(partitionId, messageId),
                signal, authorized, originalText:text,
                forbiddenIds: [authDomain, binding.bindingId, binding.appId, binding.connectorId, senderId,
                  roomId, threadId ?? "", rootId ?? "", messageId],
              });
              return {
                tools: built.tools,
                execute: (name: string, args: Record<string, unknown>) => {
                  if (name === "phone_team_send") onSideEffect?.("tool_side_effect");
                  return built.execute(name, args);
                },
              };
            },
          } : undefined;
      const stage2 = await this.deps.arbiter.executeIsolatedStage2({
        speaker, phoneTeam,
        consultants,
        peersForHandoff,
        roomId,
        threadId,
        messageId,
        senderKind: "human",
        senderLabel,
        text,
      });

      if (this.deps.isClosed?.()) {
        progress.cancel();
        return;
      }

      const settleActivity = (phase: "reading" | "pending_approval" = "reading") => {
        this.deps.recordSocialActivity?.({
          assistantId: speakerAssistantId,
          bindingId: speaker.binding.bindingId,
          roomId,
          ...(threadId ? { externalThreadId: threadId } : {}),
          replyToMessageId: messageId,
          phase,
          settled: true,
        });
      };

      const stage2Error = (stage2 as { error?: string }).error;
      if (stage2.outcome === "silent" && stage2Error) {
        await progress.finalizeFailure({ rawError: stage2Error, sendTextFallback: speaker.mentionedDirectly });
        this.deps.recordSocialFailure?.({
          assistantId: speakerAssistantId,
          bindingId: speaker.binding.bindingId,
          roomId,
          ...(threadId ? { externalThreadId: threadId } : {}),
          replyToMessageId: messageId,
          phase: "failed",
          error: stage2Error,
        });
        return;
      }
      if (phoneTeam && !authorized()) {
        progress.cancel();
        settleActivity();
        return;
      }
      if (!isLiveAllowed()) {
        progress.cancel();
        settleActivity();
        return;
      }
      if (stage2.outcome === "silent") {
        await progress.finalizeSilent("silent");
        settleActivity();
        return;
      }

      if (stage2.outcome === "needs_approval") {
        await progress.finalizeSilent("pending_approval");
        const progressCardMessageId = progress.postedCardMessageId || undefined;
        const approval = this.deps.store.createPendingApproval({
          bindingId: speaker.binding.bindingId,
          roomId,
          targetMessageId: messageId,
          actionKind: "group_reply_commitment",
          draftText: stage2.text ?? "",
          reason: stage2.approvalReason ?? "needs_owner_confirmation",
          ...(progressCardMessageId ? { progressCardMessageId } : {}),
        });
        await this.deps.notifyOwnerEscalation?.({
          bindingId: speaker.binding.bindingId,
          roomId,
          messageId,
          reason: approval.reason,
          draftText: stage2.text,
          approvalId: approval.approvalId,
        });
        settleActivity("pending_approval");
        return;
      }

      const replyText = stage2.text?.trim() ?? "";
      if (!replyText) {
        await progress.finalizeSilent("empty");
        settleActivity();
        return;
      }

      this.deps.recordSocialActivity?.({
        assistantId: speakerAssistantId,
        bindingId: speaker.binding.bindingId,
        roomId,
        ...(threadId ? { externalThreadId: threadId } : {}),
        replyToMessageId: messageId,
        phase: "sending",
        detail: replyText.slice(0, 60),
      });
      const sendRes = await this.publishGuardedReply({
        decisionId,
        slotName: "public",
        speaker: speaker.binding,
        api,
        roomId,
        ...(threadId ? { threadId } : {}),
        targetMessageId: messageId,
        rootMessageId: rootId ?? messageId,
        replyInThread: pinInThread,
        text: replyText,
        progress,
        onBudgetToken: (token) => { activeBudgetToken = token; },
        onSideEffect,
      });
      if (!sendRes) return;

      const outThreadId = sendRes.threadId ?? threadId;
      // Passersby commenting inside an existing thread NEVER reset `stepsUsed` on the existing chain.
      if (warRoomEnabled && stage2.nextHandoff && outThreadId) {
        const rootMsgId = rootId ?? messageId;
        const existingByThread = this.deps.store.getCausalChainByThread(authDomain, roomId, outThreadId);
        const chain =
          existingByThread ??
          this.deps.store.ensureCausalChain({
            authDomain,
            roomId,
            rootMessageId: rootMsgId,
            threadId: outThreadId,
            authorizedHumanId: senderId,
            maxSteps: Math.min(speaker.binding.maxBotChainDepth, speaker.policy.maxBotChainDepth),
          });
        await this.initiateThreadHandoff({
          chainId: chain.chainId,
          rootMessageId: chain.rootMessageId,
          roomId,
          threadId: outThreadId,
          fromBinding: speaker.binding,
          recipientBindingId: stage2.nextHandoff.recipientBindingId,
          step: chain.stepsUsed + 1,
          inputVersion: 1,
          platformMessageId: sendRes.messageId,
          taskSummary: stage2.nextHandoff.taskSummary,
          artifactRef: stage2.nextHandoff.artifactRef,
        });
      }
    } finally {
      progress.cancel();
      if (thinkingReactionId && typeof api.deleteReaction === "function") void api.deleteReaction(messageId, thinkingReactionId).catch(() => {});
      this.deps.loopGuard.releaseRoomConcurrency(roomId);
      this.deps.onRoomConcurrencyReleased?.(roomId);
    }
  }

  async handleNativeBotGroupEvent(input: {
    recipientBinding: FeishuBindingRecord;
    recipientPolicy: FeishuRoomPolicyRecord;
    senderBinding: FeishuBindingRecord | null;
    roomId: string;
    threadId?: string;
    rootId?: string;
    messageId: string;
    text: string;
    mentionedBot: boolean;
  }): Promise<void> {
    const { recipientBinding, recipientPolicy, senderBinding, roomId, threadId, rootId, messageId, text, mentionedBot } = input;
    if (
      recipientPolicy.scenario !== "multi_bot_war_room" ||
      !recipientPolicy.allowBotToBotInThread ||
      !recipientBinding.botToBotThreadEnabled
    ) {
      return;
    }
    if (!threadId && !rootId) return;

    let ho = this.deps.store.findHandoffByPlatformMessage(roomId, messageId, recipientBinding.bindingId);
    if (!ho && threadId && senderBinding) {
      ho = this.deps.store.findPendingHandoffForThread(roomId, threadId, senderBinding.bindingId, recipientBinding.bindingId);
      if (ho) this.deps.store.linkHandoffPlatformMessage(ho.handoffId, messageId, threadId);
    }

    // Permitted multi-bot war-room: external bot explicitly `@mention`ing us gets a strictly
    // bounded, rate-limited, loop-safe turn (`<= FEISHU_EXTERNAL_BOT_MAX_STEPS = 2`); unmentioned
    // external bot posts are ALWAYS ignored and existing human causal chains are never reset.
    if (!ho && !senderBinding) {
      if (!mentionedBot) return;
      const existingChain =
        (threadId ? this.deps.store.getCausalChainByThread(recipientBinding.authDomain, roomId, threadId) : null) ??
        (rootId ? this.deps.store.getCausalChainByRoot(recipientBinding.authDomain, roomId, rootId) : null);
      if (existingChain) {
        const cap = this.deps.loopGuard.checkCausalChainCapacity(existingChain, recipientBinding, recipientPolicy);
        if (!cap.allowed || existingChain.stepsUsed >= FEISHU_EXTERNAL_BOT_MAX_STEPS) {
          this.deps.telemetry.chainDepthBlocked += 1;
          return;
        }
      }
      if (!this.deps.loopGuard.checkRateAndBudget(recipientBinding, recipientPolicy, roomId).allowed) return;
      const chain = existingChain ?? this.deps.store.ensureCausalChain({
        authDomain: recipientBinding.authDomain,
        roomId,
        rootMessageId: rootId ?? messageId,
        ...(threadId ? { threadId } : {}),
        authorizedHumanId: "external_bot_bounded",
        maxSteps: Math.min(FEISHU_EXTERNAL_BOT_MAX_STEPS, recipientBinding.maxBotChainDepth, recipientPolicy.maxBotChainDepth),
      });
      if (chain.stepsUsed >= Math.min(FEISHU_EXTERNAL_BOT_MAX_STEPS, chain.maxSteps)) {
        this.deps.telemetry.chainDepthBlocked += 1;
        return;
      }
      ho = this.deps.store.registerHandoff({
        chainId: chain.chainId,
        rootMessageId: chain.rootMessageId,
        roomId,
        ...(threadId || chain.threadId ? { threadId: threadId ?? chain.threadId } : {}),
        fromBindingId: "external_bot",
        recipientBindingId: recipientBinding.bindingId,
        step: chain.stepsUsed + 1,
        inputVersion: 1,
        platformMessageId: messageId,
        source: "native_bot_event",
        taskSummary: text.slice(0, 320),
      });
      await this.executeClaimedHandoff(ho, "native_bot_event");
      return;
    }

    // Unassigned internal bot summaries without explicit mention NEVER spawn new causal chains.
    if (!ho) {
      if (!senderBinding || !mentionedBot) return;
      const chain =
        (threadId ? this.deps.store.getCausalChainByThread(recipientBinding.authDomain, roomId, threadId) : null) ??
        (rootId ? this.deps.store.getCausalChainByRoot(recipientBinding.authDomain, roomId, rootId) : null);
      const cap = this.deps.loopGuard.checkCausalChainCapacity(chain, recipientBinding, recipientPolicy);
      if (!cap.allowed || !chain) {
        if (cap.reason === "causal_chain_depth_exhausted") this.deps.telemetry.chainDepthBlocked += 1;
        return;
      }
      ho = this.deps.store.registerHandoff({
        chainId: chain.chainId,
        rootMessageId: chain.rootMessageId,
        roomId,
        threadId: threadId ?? chain.threadId,
        fromBindingId: senderBinding.bindingId,
        recipientBindingId: recipientBinding.bindingId,
        step: chain.stepsUsed + 1,
        inputVersion: 1,
        platformMessageId: messageId,
        source: "native_bot_event",
        taskSummary: text.slice(0, 320),
      });
    }

    await this.executeClaimedHandoff(ho, "native_bot_event");
  }

  private async initiateThreadHandoff(input: {
    chainId: string;
    rootMessageId: string;
    roomId: string;
    threadId: string;
    fromBinding: FeishuBindingRecord;
    recipientBindingId: string;
    step: number;
    inputVersion: number;
    platformMessageId?: string;
    taskSummary: string;
    artifactRef?: string;
  }): Promise<void> {
    const partnerCheck = this.deps.loopGuard.preSendRecheck({
      bindingId: input.fromBinding.bindingId,
      expectedBindingVersion: input.fromBinding.bindingVersion,
      roomId: input.roomId,
      rootMessageId: input.rootMessageId,
      partnerBindingId: input.recipientBindingId,
      requireBotToBot: true,
    });
    if (!partnerCheck.allowed) return;

    const ho = this.deps.store.registerHandoff({
      chainId: input.chainId,
      rootMessageId: input.rootMessageId,
      roomId: input.roomId,
      threadId: input.threadId,
      fromBindingId: input.fromBinding.bindingId,
      recipientBindingId: input.recipientBindingId,
      step: input.step,
      inputVersion: input.inputVersion,
      ...(input.platformMessageId ? { platformMessageId: input.platformMessageId } : {}),
      source: "internal_handoff",
      taskSummary: input.taskSummary,
      ...(input.artifactRef ? { artifactRef: input.artifactRef } : {}),
    });

    this.deps.trackAsync(this.executeClaimedHandoff(ho, "internal_handoff"));
  }

  private async executeClaimedHandoff(
    ho: FeishuBotHandoffRecord,
    source: "native_bot_event" | "internal_handoff",
  ): Promise<void> {
    const recipient = this.deps.store.getBinding(ho.recipientBindingId);
    if (!recipient || recipient.status !== "active") return;
    const policy = resolveEffectiveFeishuRoomPolicy(this.deps.store, recipient, ho.roomId, Date.now()).policy;
    if (!policy || !policy.enabled || !policy.allowBotToBotInThread || policy.scenario !== "multi_bot_war_room") return;

    const claim = this.deps.loopGuard.claimHandoffSingleUse({
      handoffId: ho.handoffId,
      recipientBinding: recipient,
      policy,
      step: ho.step,
      inputVersion: ho.inputVersion,
      source,
    });
    if (!claim.allowed || !claim.chain) {
      if (claim.reason === "already_claimed") this.deps.telemetry.dedupedBlocked += 1;
      else if (claim.reason === "chain_exhausted") this.deps.telemetry.chainDepthBlocked += 1;
      return;
    }

    if (source === "native_bot_event") this.deps.telemetry.nativeClaimed += 1;
    else this.deps.telemetry.internalClaimed += 1;

    const api = this.deps.feishuBridge.getApiClient(recipient.connectorId);
    if (!api) {
      this.deps.store.completeHandoff(ho.handoffId, ho.recipientBindingId, ho.step, ho.inputVersion, "blocked");
      return;
    }

    const peers = this.deps.store
      .listActiveRoomBindings(recipient.authDomain, ho.roomId)
      .filter(
        (p) =>
          p.binding.bindingId !== recipient.bindingId &&
          p.binding.botToBotThreadEnabled &&
          p.policy.allowBotToBotInThread &&
          p.policy.scenario === "multi_bot_war_room",
      )
      .map((p) => this.deps.buildCandidateCard(p.binding, p.policy, false));

    const speakerCard = this.deps.buildCandidateCard(recipient, policy, true);
    const stage2 = await this.deps.arbiter.executeIsolatedStage2({
      speaker: speakerCard,
      consultants: [],
      peersForHandoff: peers,
      roomId: ho.roomId,
      threadId: ho.threadId,
      messageId: ho.platformMessageId ?? ho.rootMessageId,
      senderKind: "bot",
      senderLabel: `协作伙伴(${ho.fromBindingId})`,
      text: ho.taskSummary,
      handoffTaskSummary: ho.taskSummary,
    });

    if (stage2.outcome !== "draft" || !stage2.text?.trim()) {
      this.deps.store.completeHandoff(ho.handoffId, ho.recipientBindingId, ho.step, ho.inputVersion, "completed");
      return;
    }

    const sendRes = await this.publishGuardedReply({
      decisionId: `${ho.handoffId}_s${ho.step}`,
      slotName: "thread_handoff",
      speaker: recipient,
      api,
      roomId: ho.roomId,
      targetMessageId: ho.platformMessageId ?? ho.rootMessageId,
      rootMessageId: ho.rootMessageId,
      replyInThread: true,
      text: stage2.text.trim(),
      requireBotToBot: true,
    });
    this.deps.store.completeHandoff(ho.handoffId, ho.recipientBindingId, ho.step, ho.inputVersion, sendRes ? "completed" : "blocked");

    if (sendRes && stage2.nextHandoff && (sendRes.threadId ?? ho.threadId)) {
      const updatedChain = this.deps.store.getCausalChain(ho.chainId);
      const cap = this.deps.loopGuard.checkCausalChainCapacity(updatedChain, recipient, policy);
      if (cap.allowed && updatedChain) {
        await this.initiateThreadHandoff({
          chainId: updatedChain.chainId,
          rootMessageId: updatedChain.rootMessageId,
          roomId: ho.roomId,
          threadId: sendRes.threadId ?? ho.threadId!,
          fromBinding: recipient,
          recipientBindingId: stage2.nextHandoff.recipientBindingId,
          step: updatedChain.stepsUsed + 1,
          inputVersion: ho.inputVersion + 1,
          platformMessageId: sendRes.messageId,
          taskSummary: stage2.nextHandoff.taskSummary,
          artifactRef: stage2.nextHandoff.artifactRef,
        });
      } else if (cap.reason === "causal_chain_depth_exhausted") {
        this.deps.telemetry.chainDepthBlocked += 1;
      }
    }
  }

  private async publishGuardedReply(input: {
    decisionId: string;
    slotName: string;
    speaker: FeishuBindingRecord;
    api: FeishuApiClient;
    roomId: string;
    threadId?: string;
    targetMessageId: string;
    rootMessageId: string;
    replyInThread: boolean;
    text: string;
    requireBotToBot?: boolean;
    progress?: FeishuProgressCardController;
    onBudgetToken?: (token: string | undefined) => void;
    onSideEffect?: (reason: string) => void;
  }): Promise<FeishuReplyMessageResult | null> {
    const speakerAssistantId = input.speaker.targetKind === "project" && input.speaker.botId ? input.speaker.botId : "main";
    const scope = { assistantId: speakerAssistantId, bindingId: input.speaker.bindingId, roomId: input.roomId, externalThreadId: input.threadId };
    let budgetToken: string | undefined;
    const current = () => !this.deps.isClosed?.() && this.deps.loopGuard.preSendRecheck({
      bindingId: input.speaker.bindingId,
      expectedBindingVersion: input.speaker.bindingVersion,
      roomId: input.roomId,
      rootMessageId: input.rootMessageId,
      targetMessageId: input.targetMessageId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      requireBotToBot: input.requireBotToBot,
      ...(budgetToken ? { excludeBudgetToken: budgetToken } : {}),
    }).allowed && !this.isSourceRecalled(input.speaker, input.roomId, input.targetMessageId, input.rootMessageId)
      && !this.deps.isSocialThreadTakenOver?.(scope);
    if (!current()) return null;

    const qps = this.deps.loopGuard.checkAndReserveSharedRoomQps(input.roomId);
    if (!qps.allowed) await new Promise((r) => setTimeout(r, qps.retryAfterMs));
    if (!current()) return null;

    const livePol = resolveEffectiveFeishuRoomPolicy(this.deps.store, input.speaker, input.roomId, Date.now()).policy;
    const budget = this.deps.loopGuard.reserveOutboundBudget(input.speaker, livePol, input.roomId);
    if (!budget.reserved) {
      this.deps.arbiter.metrics.budgetExhausted += 1;
      this.deps.recordSocialActivity?.({ ...scope, replyToMessageId: input.targetMessageId, phase: "reading", settled: true });
      return null;
    }
    budgetToken = budget.token;
    input.onBudgetToken?.(budgetToken);
    const releaseBudget = () => {
      this.deps.loopGuard.releaseOutboundBudget(budgetToken);
      budgetToken = undefined;
      input.onBudgetToken?.(undefined);
    };

    const slotRes = this.deps.store.reservePublishSlot({
      decisionId: input.decisionId,
      slotName: input.slotName,
      bindingId: input.speaker.bindingId,
      roomId: input.roomId,
      targetMessageId: input.targetMessageId,
      replyInThread: input.replyInThread,
      text: input.text,
    });
    if (!slotRes.reserved && !slotRes.reusedUuid) { releaseBudget(); return null; }

    const fail = (phase: "failed" | "unverified", error?: string) => {
      this.deps.store.finalizePublishSlot(slotRes.slot.slotKey, phase === "unverified" ? "unknown" : "failed");
      if (phase === "unverified") input.onSideEffect?.("delivery_unknown");
      else releaseBudget();
      this.deps.recordSocialFailure?.({ ...scope, replyToMessageId: input.targetMessageId, phase, ...(error ? { error } : {}) });
      return null;
    };
    const controller = input.progress ?? new FeishuProgressCardController({
      api: input.api,
      bindingId: input.speaker.bindingId,
      messageId: input.targetMessageId,
      ...(input.threadId ? { expectedThreadId: input.threadId } : {}),
      pinThread: input.replyInThread,
      assistantName: input.speaker.feishuName || "助理",
      isAllowed: current,
      progressDelayMs: -1,
    });
    const receipt = await controller.finalizeAnswer({
      text: input.text,
      active: current,
      maxChunks: MAX_STAGE2_THREAD_CHUNKS,
      uuidForChunk: (i) => (i === 0 ? slotRes.slot.requestUuid : `${slotRes.slot.requestUuid}_c${i}`),
    });
    if (!receipt.ok || !receipt.externalMessageId) {
      if (receipt.suppressed) {
        releaseBudget();
        this.deps.store.finalizePublishSlot(slotRes.slot.slotKey, "failed");
        this.deps.recordSocialActivity?.({ ...scope, replyToMessageId: input.targetMessageId, phase: "reading", settled: true });
        return null;
      }
      return fail(receipt.unverified ? "unverified" : "failed", receipt.error);
    }
    const firstResult: FeishuReplyMessageResult = {
      messageId: receipt.externalMessageId,
      ...(receipt.externalThreadId ? { threadId: receipt.externalThreadId } : {}),
    };
    this.deps.store.finalizePublishSlot(slotRes.slot.slotKey, "sent", firstResult.messageId, firstResult.threadId);
    this.deps.store.recordRateEvent(input.speaker.bindingId, input.roomId, input.requireBotToBot ? "handoff" : "reply");
    releaseBudget();
    this.deps.feishuBridge.markRuntimeOutbound(input.speaker.connectorId);

    const policy = resolveEffectiveFeishuRoomPolicy(this.deps.store, input.speaker, input.roomId, Date.now()).policy;
    const card = policy ? this.deps.buildCandidateCard(input.speaker, policy, false) : null;
    const senderLabel = card?.displayName ?? input.speaker.feishuName ?? input.speaker.bindingId;
    this.deps.contextStore.recordMessage({
      authDomain: input.speaker.authDomain,
      roomId: input.roomId,
      threadId: input.threadId || firstResult.threadId,
      rootId: input.rootMessageId,
      parentId: input.targetMessageId,
      messageId: firstResult.messageId,
      senderKind: "bot",
      senderId: input.speaker.botOpenId || input.speaker.appId,
      senderLabel,
      senderAppId: input.speaker.appId,
      text: input.text,
      visibleToBindingId: input.speaker.bindingId,
    });
    this.deps.recordSocialOutbound?.({
      assistantId: speakerAssistantId,
      bindingId: input.speaker.bindingId,
      connectorId: input.speaker.connectorId,
      roomId: input.roomId,
      ...(input.threadId ? { externalThreadId: input.threadId } : {}),
      chatType: input.threadId ? "thread" : "group",
      senderName: senderLabel,
      text: input.text,
      externalMessageId: firstResult.messageId,
      replyToMessageId: input.targetMessageId,
    });
    return firstResult;
  }
}
