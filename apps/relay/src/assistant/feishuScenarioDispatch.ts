/**
 * Group Arbitration Execution, Thread-Sticky Guarded Publishing, and Dual-Path
 * In-Thread Bot-to-Bot Collaboration (Path A Native Bot Event + Path B Internal Handoff).
 *
 * Extracted from `feishuScenario.ts` to keep scenario execution cohesive and <= 800 lines.
 */
import type { FeishuArbiterDecision, FeishuBotHandoffRecord } from "@herdr-pocket/protocol";
import type { FeishuBindingRecord, FeishuBindingStore, FeishuRoomPolicyRecord } from "./feishuBindingStore.ts";
import { splitFeishuReplyChunks, type FeishuApiClient, type FeishuBridgeManager, type FeishuReplyMessageResult } from "./feishuBridge.ts";
import type { FeishuGroupContextStore } from "./feishuGroupContext.ts";
import type { FeishuLoopGuard } from "./feishuLoopGuard.ts";
import type { ArbiterCandidatePublicCard, FeishuReplyArbiter } from "./feishuReplyArbiter.ts";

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
  feishuBridge: FeishuBridgeManager;
  telemetry: FeishuHandoffTelemetry;
  buildCandidateCard: (binding: FeishuBindingRecord, policy: FeishuRoomPolicyRecord, mentionedDirectly: boolean) => ArbiterCandidatePublicCard;
  trackAsync: (task: Promise<void>) => void;
  isSocialThreadTakenOver?: (scope: { assistantId: string; bindingId: string; roomId: string; externalThreadId?: string }) => boolean;
  isSocialMessageRecalled?: (scope: { bindingId: string; connectorId?: string; roomId: string; messageId: string }) => boolean;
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
  }): Promise<void> {
    const { decisionId, decision, candidatesByBindingId, authDomain, roomId, threadId, rootId, messageId, senderId, senderLabel, text } = input;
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
      });
      if (!recheck.allowed) return;
      await api.addReaction(messageId, decision.reaction);
      this.deps.store.recordRateEvent(speaker.binding.bindingId, roomId, "react");
      this.deps.feishuBridge.markRuntimeOutbound(speaker.binding.connectorId);
      return;
    }

    if (!this.deps.loopGuard.acquireRoomConcurrency(roomId)) {
      this.deps.arbiter.metrics.budgetExhausted += 1;
      return;
    }
    try {
      const consultants = (decision.consultantBindingIds ?? [])
        .map((id) => candidatesByBindingId.get(id))
        .filter((c): c is ArbiterCandidatePublicCard => Boolean(c));

      const warRoomEnabled =
        speaker.policy.scenario === "multi_bot_war_room" &&
        speaker.policy.allowBotToBotInThread &&
        speaker.binding.botToBotThreadEnabled;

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

      const stage2 = await this.deps.arbiter.executeIsolatedStage2({
        speaker,
        consultants,
        peersForHandoff,
        roomId,
        threadId,
        messageId,
        senderKind: "human",
        senderLabel,
        text,
      });

      if (stage2.outcome === "silent") return;
      if (this.isSourceRecalled(speaker.binding, roomId, messageId, rootId)) return;

      if (stage2.outcome === "needs_approval") {
        const approval = this.deps.store.createPendingApproval({
          bindingId: speaker.binding.bindingId,
          roomId,
          targetMessageId: messageId,
          actionKind: "group_reply_commitment",
          draftText: stage2.text ?? "",
          reason: stage2.approvalReason ?? "needs_owner_confirmation",
        });
        await this.deps.notifyOwnerEscalation?.({
          bindingId: speaker.binding.bindingId,
          roomId,
          messageId,
          reason: approval.reason,
          draftText: stage2.text,
          approvalId: approval.approvalId,
        });
        return;
      }

      const replyText = stage2.text?.trim() ?? "";
      if (!replyText) return;

      const pinInThread = Boolean(threadId) || warRoomEnabled;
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
      this.deps.loopGuard.releaseRoomConcurrency(roomId);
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

    // Unassigned external bots & ordinary bot summaries NEVER spawn new causal chains.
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
    const policy = this.deps.store.getRoomPolicy(recipient.bindingId, ho.roomId);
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
  }): Promise<FeishuReplyMessageResult | null> {
    const preSend = this.deps.loopGuard.preSendRecheck({
      bindingId: input.speaker.bindingId,
      expectedBindingVersion: input.speaker.bindingVersion,
      roomId: input.roomId,
      rootMessageId: input.rootMessageId,
      requireBotToBot: input.requireBotToBot,
    });
    if (!preSend.allowed) return null;
    if (this.isSourceRecalled(input.speaker, input.roomId, input.targetMessageId, input.rootMessageId)) return null;
    const speakerAssistantId = input.speaker.targetKind === "project" && input.speaker.botId ? input.speaker.botId : "main";
    if (this.deps.isSocialThreadTakenOver?.({ assistantId: speakerAssistantId, bindingId: input.speaker.bindingId, roomId: input.roomId, ...(input.threadId ? { externalThreadId: input.threadId } : {}) })) {
      return null;
    }

    const qps = this.deps.loopGuard.checkAndReserveSharedRoomQps(input.roomId);
    if (!qps.allowed) await new Promise((r) => setTimeout(r, qps.retryAfterMs));

    const slotRes = this.deps.store.reservePublishSlot({
      decisionId: input.decisionId,
      slotName: input.slotName,
      bindingId: input.speaker.bindingId,
      roomId: input.roomId,
      targetMessageId: input.targetMessageId,
      replyInThread: input.replyInThread,
      text: input.text,
    });
    if (!slotRes.reserved && !slotRes.reusedUuid) return null;

    const chunks = splitFeishuReplyChunks(input.text).slice(0, MAX_STAGE2_THREAD_CHUNKS);
    let firstResult: FeishuReplyMessageResult | null = null;
    try {
      for (let i = 0; i < chunks.length; i += 1) {
        const res = await input.api.replyTextMessage(input.targetMessageId, chunks[i]!, {
          ...(input.replyInThread ? { replyInThread: true } : {}),
          uuid: i === 0 ? slotRes.slot.requestUuid : `${slotRes.slot.requestUuid}_c${i}`,
        });
        const chunkMid = typeof res?.messageId === "string" ? res.messageId.trim() : "";
        if (!chunkMid) {
          this.deps.store.finalizePublishSlot(slotRes.slot.slotKey, "failed");
          return null;
        }
        if (i === 0) firstResult = { ...res, messageId: chunkMid };
      }
      if (!firstResult?.messageId) {
        this.deps.store.finalizePublishSlot(slotRes.slot.slotKey, "failed");
        return null;
      }
      this.deps.store.finalizePublishSlot(slotRes.slot.slotKey, "sent", firstResult.messageId, firstResult.threadId);
      this.deps.store.recordRateEvent(input.speaker.bindingId, input.roomId, input.requireBotToBot ? "handoff" : "reply");
      this.deps.feishuBridge.markRuntimeOutbound(input.speaker.connectorId);

      const policy = this.deps.store.getRoomPolicy(input.speaker.bindingId, input.roomId);
      const card = policy ? this.deps.buildCandidateCard(input.speaker, policy, false) : null;
      const senderLabel = card?.displayName ?? input.speaker.feishuName ?? input.speaker.bindingId;
      this.deps.contextStore.recordMessage({
        authDomain: input.speaker.authDomain,
        roomId: input.roomId,
        ...(firstResult.threadId ? { threadId: firstResult.threadId } : {}),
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
    } catch {
      this.deps.store.finalizePublishSlot(slotRes.slot.slotKey, "failed");
      return null;
    }
  }
}
