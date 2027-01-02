/**
 * T-072 Feishu Multi-Assistant Scenario Coordinator.
 *
 * Orchestrates per-assistant QR provisioning, honest identity drift probing & sync,
 * binding/policy management, group discovery/invite, and ACK-before-inference inbound
 * interception (delegating group execution & bot-to-bot handoffs to `FeishuScenarioDispatcher`).
 */
import {
  FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH, isFeishuScenarioMode, isFeishuTargetKind,
  type FeishuBotIdentityView, type FeishuChannelRegion, type FeishuGroupCapability,
  type FeishuProvisionAttemptView, type FeishuRoomPolicyView, type FeishuScenarioMode,
  type FeishuTargetKind, type SocialPhoneMessageAttachment,
} from "@herdr-pocket/protocol";
import {
  FeishuBindingStore, FeishuBindingStoreError, buildFeishuAuthDomain,
  type FeishuBindingRecord, type FeishuRoomPolicyRecord,
} from "./feishuBindingStore.ts";
import {
  type FeishuApiClient, type FeishuBridgeInboundRequest, type FeishuBridgeInterceptContext,
  type FeishuBridgeManager, type FeishuChatSummary,
} from "./feishuBridge.ts";
import {
  buildFeishuCandidateCard, decodeFeishuRecalledEvent, dispatchProjectDirectFeishuReply,
  hydrateFeishuScenarioInboundImages, inviteFeishuBotsToGroup, isDirectFeishuSendAllowed,
  parseFeishuInboundContent, resolveFeishuSenderBinding, sendFeishuDirectReply,
  shouldDeferToMentionedDirectSibling, type FeishuProjectBotSummary,
  type FeishuScenarioCoordinatorDeps, type ParsedFeishuInboundContent,
} from "./feishuScenarioDirect.ts";
import {
  FeishuGroupContextStore, decodeFeishuEventSender, extractStructuredMentions,
  validateFeishuEventReceiverHeader, type DecodedFeishuSender,
} from "./feishuGroupContext.ts";
import { FeishuLoopGuard } from "./feishuLoopGuard.ts";
import { FeishuReplyArbiter, type ArbiterCandidatePublicCard } from "./feishuReplyArbiter.ts";
import { FeishuScenarioDispatcher, type FeishuHandoffTelemetry } from "./feishuScenarioDispatch.ts";
import {
  FEISHU_PENDING_RESUME_BATCH_SIZE, FeishuBoundedMentionWaitQueue, FeishuDeferredIdentityQueue,
  backfillLegacyFeishuConnectors, buildFeishuBindingViewHelper, drainPendingFeishuInboxBatches,
  preparePendingFeishuInboxRow, reconcileDanglingFeishuPublishSlots, reconcileStaleFeishuProjectBindings,
  resolveEffectiveFeishuRoomPolicy, serializePendingInboundEnvelope, syncFeishuBindingHelper,
  toFeishuRoomPolicyViewHelper,
} from "./feishuGroupPolicyHelpers.ts";
import type { ProvisionedConnectorPayload } from "./socialProvision.ts";

export type { FeishuHandoffTelemetry } from "./feishuScenarioDispatch.ts";
export type { FeishuProjectBotSummary, FeishuScenarioCoordinatorDeps } from "./feishuScenarioDirect.ts";

interface DeferredInboundContext {
  receiptKey: string; bindingId: string; ctx: FeishuBridgeInterceptContext; sender: DecodedFeishuSender;
  messageId: string; chatId: string; threadId?: string; rootId?: string; parentId?: string; chatType: string;
  msgType: string; rawContent: string; rawMentions?: Array<{ key?: string; id?: { open_id?: string }; open_id?: string }>;
  mentions: ReturnType<typeof extractStructuredMentions>; receivedAt: number;
}

export class FeishuScenarioCoordinator {
  readonly store: FeishuBindingStore;
  readonly contextStore: FeishuGroupContextStore;
  readonly loopGuard: FeishuLoopGuard;
  readonly arbiter: FeishuReplyArbiter;
  readonly handoffTelemetry: FeishuHandoffTelemetry = { nativeClaimed: 0, internalClaimed: 0, dedupedBlocked: 0, chainDepthBlocked: 0 };
  private readonly dispatcher: FeishuScenarioDispatcher;
  private readonly deps: FeishuScenarioCoordinatorDeps;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly activeAsyncTasks = new Set<Promise<void>>();
  private readonly deferredIdentity: FeishuDeferredIdentityQueue<DeferredInboundContext>;
  private readonly mentionWaitQueue = new FeishuBoundedMentionWaitQueue();
  private readonly unsubscribeBotIdentity?: () => void;
  private closed = false;

  constructor(deps: FeishuScenarioCoordinatorDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.deferredIdentity = new FeishuDeferredIdentityQueue<DeferredInboundContext>(this.now);
    this.contextStore = new FeishuGroupContextStore({ now: this.now });
    this.loopGuard = new FeishuLoopGuard({
      store: this.store, contextStore: this.contextStore,
      getLiveProjectBotGenerationUid: (botId) => this.deps.getProjectBotGenerationUid(botId),
      getBindingDailyTurnLimit: (b) => (b.targetKind === "project" && b.botId ? this.deps.getProjectBot(b.botId)?.dailyTurnLimit ?? 0 : 0),
      now: this.now,
    });
    this.arbiter = new FeishuReplyArbiter({
      store: this.store, contextStore: this.contextStore,
      resolveArbiterLlm: deps.resolveArbiterLlm, resolveExecutorLlm: deps.resolveExecutorLlm,
      probeModelCapability: deps.probeModelCapability, deadlineMs: deps.arbiterDeadlineMs,
      coalesceWindowMs: deps.arbiterCoalesceMs, now: this.now,
    });
    this.dispatcher = new FeishuScenarioDispatcher({
      store: this.store, contextStore: this.contextStore, loopGuard: this.loopGuard, arbiter: this.arbiter,
      phoneTeam: deps.phoneTeam, feishuBridge: deps.feishuBridge, telemetry: this.handoffTelemetry,
      buildCandidateCard: (b, p, m) => this.buildCandidateCard(b, p, m), trackAsync: (task) => this.trackAsync(task),
      isClosed: () => this.closed, isSocialThreadTakenOver: deps.isSocialThreadTakenOver, isSocialMessageRecalled: deps.isSocialMessageRecalled,
      recordSocialOutbound: deps.recordSocialOutbound, recordSocialFailure: deps.recordSocialFailure,
      recordSocialActivity: deps.recordSocialActivity, notifyOwnerEscalation: deps.notifyOwnerEscalation,
      progressDelayMs: deps.progressDelayMs, onRoomConcurrencyReleased: (rid) => this.drainMentionWaitQueue(rid),
    });
    this.unsubscribeBotIdentity = deps.feishuBridge?.addBotIdentityListener?.((cid, info) => {
      this.notifyBotIdentityResolved(cid, info.openId, info.appName, info.avatarUrl);
    });
    // Resume any durable ACKed-before-shutdown pending receipts cleanly on next tick (after caller wires SocialPhone/bridge).
    setImmediate(() => { if (!this.closed) this.resumePendingInboxReceipts(); });
  }

  /** Replays durable `status='pending'` inbox receipts in bounded keyset-cursor pages without head-of-line blocking or spinning. */
  resumePendingInboxReceipts(filterBindingId?: string): Promise<number> {
    if (this.closed) return Promise.resolve(0);
    const run = drainPendingFeishuInboxBatches({
      isClosed: () => this.closed,
      batchSize: FEISHU_PENDING_RESUME_BATCH_SIZE,
      fetchPage: (after) =>
        this.store.listPendingInboxReceipts(FEISHU_PENDING_RESUME_BATCH_SIZE, {
          ...(after ? { after } : {}),
          ...(filterBindingId ? { bindingId: filterBindingId } : {}),
        }),
      dispatchRow: (row) => {
        const prepared = preparePendingFeishuInboxRow({ row, store: this.store, deps: this.deps, now: this.now });
        return prepared ? this.processInboundPostAck(prepared) : null;
      },
      onComplete: !filterBindingId ? () => { reconcileDanglingFeishuPublishSlots(this.store, this.deps.recordSocialFailure); } : undefined,
    });
    this.trackAsync(run.then(() => {}));
    return run;
  }

  close(): void {
    this.closed = true;
    this.unsubscribeBotIdentity?.();
    this.deferredIdentity.clear();
    this.mentionWaitQueue.clear();
    this.loopGuard.cancelAllConcurrencyWaiters();
    this.arbiter.close();
  }

  getApiClientForConnector(connectorId: string): FeishuApiClient | null { return this.deps.feishuBridge?.getApiClient?.(connectorId) ?? null; }
  resolveUserAccessTokenForConnector(connectorId: string): Promise<string | undefined> {
    return this.deps.feishuBridge?.resolveUserAccessToken?.(connectorId) ?? Promise.resolve(undefined);
  }

  /** Called when real `botOpenId` is verified via `getBotInfo()`; drains cold-start deferred `@mention` events without name guessing. */
  notifyBotIdentityResolved(connectorId: string, openId: string, appName?: string, avatarUrl?: string): void {
    const cleanOpenId = openId.trim();
    if (this.closed || !cleanOpenId) return;
    const live = this.store.getBindingByConnector(connectorId);
    let updatedBinding = live;
    const cleanAvatar = avatarUrl?.trim() || "";
    if (live && live.status === "active" && (live.botOpenId !== cleanOpenId || (appName?.trim() && !live.feishuName) || (cleanAvatar && live.feishuAvatarUrl !== cleanAvatar))) {
      updatedBinding = this.store.updateBinding(live.bindingId, {
        botOpenId: cleanOpenId, ...(appName?.trim() && !live.feishuName ? { feishuName: appName.trim() } : {}),
        ...(cleanAvatar ? { feishuAvatarUrl: cleanAvatar } : {}), bumpVersion: false,
      });
    }
    const entries = this.deferredIdentity.drain(connectorId);
    if (!updatedBinding || updatedBinding.status !== "active") return;
    for (const item of entries) {
      const d = item.payload;
      if (this.isBindingMessageRecalled(updatedBinding, d.chatId, d.messageId)) { this.store.markInboxReceiptProcessed(d.receiptKey); continue; }
      if (!this.store.claimPendingInboxReceipt(d.receiptKey)) continue;
      const reparsed = parseFeishuInboundContent(d.msgType, d.rawContent, cleanOpenId, d.rawMentions);
      if (reparsed.mentionedBot) this.store.updateInboxReceiptMentioned(d.receiptKey, true);
      this.trackAsync(this.processInboundPostAck({
        receiptKey: d.receiptKey, binding: updatedBinding,
        ctx: { ...d.ctx, botOpenId: cleanOpenId, ...(appName?.trim() ? { botName: appName.trim() } : {}) },
        sender: d.sender, messageId: d.messageId, chatId: d.chatId, threadId: d.threadId, rootId: d.rootId,
        parentId: d.parentId, chatType: d.chatType, parsed: reparsed, mentions: d.mentions, receivedAt: d.receivedAt,
      }));
    }
    this.resumePendingInboxReceipts(updatedBinding.bindingId);
  }

  private drainMentionWaitQueue(roomId: string): void {
    if (this.closed || !this.loopGuard.hasRoomConcurrencyCapacity(roomId)) return;
    const next = this.mentionWaitQueue.shift(roomId);
    if (!next) return;
    this.trackAsync(next.run().finally(() => { this.drainMentionWaitQueue(roomId); }));
  }

  async waitIdle(): Promise<void> {
    await this.arbiter.waitIdle();
    while (this.activeAsyncTasks.size > 0) {
      await Promise.allSettled([...this.activeAsyncTasks]);
      await this.arbiter.waitIdle();
    }
  }

  private trackAsync(task: Promise<void>): void {
    const wrapped = task
      .catch((err) => {
        this.deps.onEvent?.("warn", "feishu scenario async task error", {
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => { this.activeAsyncTasks.delete(wrapped); });
    this.activeAsyncTasks.add(wrapped);
  }

  async beginProvision(input: {
    targetKind: FeishuTargetKind;
    botId?: string;
    region?: FeishuChannelRegion;
    name?: string;
    desc?: string;
    scenario?: FeishuScenarioMode;
    allowPeerDm?: boolean;
    includeBotEvents?: boolean;
    actor?: string;
  }): Promise<FeishuProvisionAttemptView> {
    if (!isFeishuTargetKind(input.targetKind)) {
      throw new FeishuBindingStoreError(400, "bad_request", "targetKind 仅支持 main 或 project");
    }
    const region: FeishuChannelRegion = input.region === "lark" ? "lark" : "feishu";
    const scenario: FeishuScenarioMode = isFeishuScenarioMode(input.scenario) ? input.scenario : "work_group_oncall";

    let targetBotId: string | undefined;
    let botGenerationUid = "main";
    let defaultName = this.deps.getMainAssistantInfo().name || "Atmamis 助理";
    let defaultDesc = "在飞书里直接对话的私人 AI 助理";

    if (input.targetKind === "project") {
      targetBotId = typeof input.botId === "string" ? input.botId.trim() : "";
      if (!targetBotId) throw new FeishuBindingStoreError(400, "bad_request", "绑定项目助理时必须提供 botId");
      const bot = this.deps.getProjectBot(targetBotId);
      if (!bot) throw new FeishuBindingStoreError(404, "not_found", `项目助理「${targetBotId}」不存在`);
      botGenerationUid = this.deps.getProjectBotGenerationUid(targetBotId) ?? "";
      defaultName = bot.name || targetBotId;
      defaultDesc = bot.specialty || `项目助理「${bot.name}」的独立飞书机器人`;
    }

    const authDomain = buildFeishuAuthDomain(region);
    const botGeneration = this.store.allocateNextBotGeneration(authDomain, input.targetKind, targetBotId ?? "");

    return this.deps.socialProvisioner.beginReady("feishu", input.actor ?? "user", undefined, {
      targetKind: input.targetKind,
      ...(targetBotId ? { targetBotId } : {}),
      botGeneration,
      botGenerationUid,
      region,
      name: input.name?.trim() || defaultName,
      desc: input.desc?.trim() || defaultDesc,
      scenario,
      ...(typeof input.allowPeerDm === "boolean" ? { allowPeerDm: input.allowPeerDm } : {}),
      includeBotEvents: input.includeBotEvents ?? true,
    });
  }

  completeProvisionedBinding(connectorId: string, payload: ProvisionedConnectorPayload): FeishuBindingRecord | null {
    if (payload.kind !== "feishu" || payload.credentials?.kind !== "feishu") return null;
    const target = payload.target;
    if (!target?.targetKind) return null;

    const cred = payload.credentials;
    if (target.targetKind === "project") {
      const bid = target.targetBotId?.trim() ?? "";
      const liveBot = bid ? this.deps.getProjectBot(bid) : null;
      const liveGenUid = bid ? this.deps.getProjectBotGenerationUid(bid) : null;
      if (!liveBot || !liveGenUid) {
        throw new FeishuBindingStoreError(409, "conflict", "扫码保存期间目标项目助理已被删除，已中止绑定");
      }
      if (target.botGenerationUid && target.botGenerationUid !== liveGenUid) {
        throw new FeishuBindingStoreError(409, "conflict", "目标项目助理代次已变更，拒绝将旧扫码结果错绑到新代次");
      }
    }

    const scenario: FeishuScenarioMode = isFeishuScenarioMode(target.scenario) ? target.scenario : "owner_dm";
    const authDomain = buildFeishuAuthDomain(cred.region);
    const requestedScopes = payload.requestedScopes ?? [];
    const targetBotId = target.targetKind === "project" ? (target.targetBotId?.trim() ?? "") : "";
    const existingAppOwner = this.store.getActiveBindingByApp(cred.region, cred.appId);
    if (existingAppOwner) {
      const sameTarget = existingAppOwner.connectorId === connectorId && existingAppOwner.targetKind === target.targetKind && (existingAppOwner.botId ?? "") === targetBotId;
      if (!sameTarget) {
        throw new FeishuBindingStoreError(409, "conflict", `该飞书应用（${cred.appId}）已绑定到其他助理，禁止抢绑；请先解绑原助理再迁移。`);
      }
      // Idempotent same-app / same-target re-provision: refresh metadata in-place while preserving bindingId & room policies.
      return this.store.updateBinding(existingAppOwner.bindingId, {
        ...(cred.botOpenId ? { botOpenId: cred.botOpenId } : {}),
        ...(cred.botName ? { feishuName: cred.botName } : {}),
        ...(payload.feishuAvatarUrl ? { feishuAvatarUrl: payload.feishuAvatarUrl } : {}),
        ...(cred.botName || cred.botOpenId ? { lastProbedAt: this.now() } : {}),
        bumpVersion: false,
      });
    }
    // Never treat requested scopes as granted; group capability upgrades honestly from observed events.
    const groupMsgCapability: FeishuGroupCapability = "unknown";

    const pending = this.store.createBinding({
      authDomain, targetKind: target.targetKind,
      ...(target.targetBotId ? { botId: target.targetBotId } : {}),
      ...(target.botGeneration !== undefined ? { botGeneration: target.botGeneration } : {}),
      botGenerationUid: target.botGenerationUid ?? (target.targetKind === "main" ? "main" : ""),
      connectorId, region: cred.region, appId: cred.appId,
      ...(cred.botOpenId ? { botOpenId: cred.botOpenId } : {}),
      ...(cred.botName ? { feishuName: cred.botName } : {}),
      ...(payload.feishuAvatarUrl ? { feishuAvatarUrl: payload.feishuAvatarUrl } : {}),
      groupMsgCapability, requestedScopes, defaultScenario: scenario,
      allowPeerDm: target.allowPeerDm === true,
      pureLlmReplyEnabled: scenario === "work_group_oncall" || scenario === "multi_bot_war_room",
      botToBotThreadEnabled: scenario === "multi_bot_war_room",
      maxBotChainDepth: FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH, status: "pending",
      ...(cred.botName || cred.botOpenId ? { lastProbedAt: this.now() } : {}),
    });

    const liveGenUid = target.targetKind === "project" && target.targetBotId
      ? this.deps.getProjectBotGenerationUid(target.targetBotId) ?? undefined : "main";
    return this.store.activateBinding(pending.bindingId, pending.bindingVersion, liveGenUid);
  }

  buildBindingView(binding: FeishuBindingRecord): FeishuBotIdentityView { return buildFeishuBindingViewHelper(this.deps, binding); }

  /** Automatically revokes project bindings whose bot was deleted or replaced with a new generation UUID. */
  reconcileStaleProjectBindings(): number { return reconcileStaleFeishuProjectBindings(this.store, this.deps); }

  /** Automatically backfills pre-existing `feishu` social connectors into active `main` bindings (never resurrects revoked ones). */
  syncLegacyFeishuConnectors(): number {
    return backfillLegacyFeishuConnectors(this.store, this.deps, buildFeishuAuthDomain, FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH);
  }

  listBindingsAndPolicies(): { bindings: FeishuBotIdentityView[]; roomPolicies: FeishuRoomPolicyView[] } {
    this.reconcileStaleProjectBindings();
    this.syncLegacyFeishuConnectors();
    return {
      bindings: this.store.listBindings().map((b) => this.buildBindingView(b)),
      roomPolicies: this.store.listRoomPolicies().map((p) => this.toRoomPolicyView(p)),
    };
  }

  private toRoomPolicyView(p: FeishuRoomPolicyRecord): FeishuRoomPolicyView {
    return toFeishuRoomPolicyViewHelper(p);
  }

  async syncBinding(bindingId: string, direction: "probe" | "pull_to_assistant", actor: string): Promise<{ binding: FeishuBotIdentityView; updatedAssistant?: { name?: string } }> {
    this.reconcileStaleProjectBindings();
    return syncFeishuBindingHelper({ store: this.store, deps: this.deps, fetchImpl: this.fetchImpl, now: this.now, bindingId, direction, actor });
  }

  patchBinding(bindingId: string, patch: {
    defaultScenario?: FeishuScenarioMode; allowPeerDm?: boolean; pureLlmReplyEnabled?: boolean; botToBotThreadEnabled?: boolean; maxBotChainDepth?: number;
  }): FeishuBotIdentityView {
    this.reconcileStaleProjectBindings();
    const existing = this.store.getBinding(bindingId);
    if (!existing || existing.status === "revoked") throw new FeishuBindingStoreError(404, "not_found", `飞书绑定「${bindingId}」不存在或已撤销`);
    // Switching back to `owner_dm` clears residual group-reply switches unless explicitly overridden.
    const normalizedPatch = patch.defaultScenario === "owner_dm"
      ? {
          ...patch,
          pureLlmReplyEnabled: patch.pureLlmReplyEnabled ?? false,
          botToBotThreadEnabled: patch.botToBotThreadEnabled ?? false,
        }
      : patch;
    return this.buildBindingView(this.store.updateBinding(bindingId, normalizedPatch));
  }

  revokeBinding(bindingId: string): { revoked: true } {
    const existing = this.store.getBinding(bindingId);
    if (!existing) throw new FeishuBindingStoreError(404, "not_found", `飞书绑定「${bindingId}」不存在`);
    this.store.revokeBinding(bindingId);
    this.deps.socialProvisioner.cancelByTarget(existing.targetKind, existing.botId);
    this.deps.feishuBridge.disconnectConnector(existing.connectorId);
    return { revoked: true };
  }

  upsertRoomPolicy(roomId: string, input: {
    bindingId: string; roomName?: string; scenario: FeishuScenarioMode; pureLlmEnabled: boolean; allowBotToBotInThread: boolean;
    allowInternalConsult?: boolean; maxBotChainDepth?: number; cooldownMs?: number; hourlyMax?: number;
    quietStartHour?: number; quietEndHour?: number; enabled?: boolean;
  }): FeishuRoomPolicyView {
    return this.toRoomPolicyView(this.store.upsertRoomPolicy({ ...input, roomId }));
  }

  deleteRoomPolicy(roomId: string, bindingId: string): { deleted: boolean } {
    const existing = this.store.getBinding(bindingId);
    if (!existing || existing.status === "revoked") throw new FeishuBindingStoreError(404, "not_found", `飞书绑定「${bindingId}」不存在或已撤销`);
    return { deleted: this.store.deleteRoomPolicy(bindingId, roomId) };
  }

  async listGroups(bindingId?: string): Promise<Array<{ chatId: string; name: string; memberCount?: number }>> {
    const target = bindingId
      ? this.store.getBinding(bindingId)
      : this.store.listBindings().find((b) => b.status === "active") ?? null;
    if (!target || target.status !== "active") return [];
    const api = this.deps.feishuBridge.getApiClient(target.connectorId);
    if (!api) return [];
    const chats: FeishuChatSummary[] = await api.listChats();
    return chats.map((c) => ({ chatId: c.chatId, name: c.name, ...(c.memberCount !== undefined ? { memberCount: c.memberCount } : {}) }));
  }

  async inviteBotsToGroup(chatId: string, bindingIds: readonly string[]): Promise<{ invited: string[]; failed: Array<{ bindingId: string; error: string }> }> {
    return inviteFeishuBotsToGroup({ store: this.store, feishuBridge: this.deps.feishuBridge, chatId, bindingIds });
  }

  /** Synchronously commits durable inbox receipt and returns true BEFORE any network/LLM call so WS ACK stays fast. */
  handleBridgeInbound(ctx: FeishuBridgeInterceptContext): boolean {
    if (this.closed) return false;
    const binding = this.store.getBindingByConnector(ctx.connectorId);
    if (!binding || binding.status !== "active") return false;
    if (binding.targetKind === "project") {
      const liveBot = binding.botId ? this.deps.getProjectBot(binding.botId) : null;
      const liveGenUid = binding.botId ? this.deps.getProjectBotGenerationUid(binding.botId) : null;
      if (!liveBot || !liveGenUid || (binding.botGenerationUid && binding.botGenerationUid !== liveGenUid)) {
        this.store.revokeBinding(binding.bindingId);
        this.deps.feishuBridge.disconnectConnector(binding.connectorId);
        return true; // Never fall back to the main DM handler for a stale project binding.
      }
    }

    const hdrCheck = validateFeishuEventReceiverHeader(ctx.payload, ctx.appId);
    if (!hdrCheck.ok) {
      this.deps.onEvent?.("warn", "feishu event receiver app_id mismatch", { connectorId: ctx.connectorId, expectedAppId: ctx.appId, receiverAppId: hdrCheck.receiverAppId });
      return true;
    }
    if (ctx.eventType === "im.message.recalled_v1") {
      const recalled = decodeFeishuRecalledEvent(ctx.payload);
      if (recalled) {
        this.contextStore.markMessageRecalled(binding.authDomain, recalled.chatId, recalled.messageId);
        this.deps.onSocialMessageRecalled?.({
          bindingId: binding.bindingId,
          connectorId: binding.connectorId,
          roomId: recalled.chatId,
          externalMessageId: recalled.messageId,
          ...(recalled.recallType ? { recallType: recalled.recallType } : {}),
          ...(recalled.recallTimeMs !== undefined ? { recalledAt: recalled.recallTimeMs } : {}),
        });
      }
      return true;
    }
    if (ctx.eventType === "card.action.trigger") {
      this.deps.onEvent?.("info", "feishu scenario card.action.trigger delegated", { bindingId: binding.bindingId, connectorId: ctx.connectorId });
      return false;
    }
    if (ctx.eventType !== "im.message.receive_v1") return true;

    const sender = decodeFeishuEventSender(ctx.payload.sender);
    const msg = (ctx.payload.message && typeof ctx.payload.message === "object" ? ctx.payload.message : {}) as Record<string, unknown>;
    const messageId = typeof msg.message_id === "string" ? msg.message_id.trim() : "";
    const chatId = typeof msg.chat_id === "string" ? msg.chat_id.trim() : "";
    const threadId = typeof msg.thread_id === "string" && msg.thread_id.trim() ? msg.thread_id.trim() : undefined;
    const rootId = typeof msg.root_id === "string" && msg.root_id.trim() ? msg.root_id.trim() : undefined;
    const parentId = typeof msg.parent_id === "string" && msg.parent_id.trim() ? msg.parent_id.trim() : undefined;
    const chatType = typeof msg.chat_type === "string" ? msg.chat_type : "p2p";
    // Before owner pairing completes, hand p2p DMs back to FeishuBridgeManager so manual pairing codes work.
    if (chatType === "p2p" && !ctx.ownerOpenId) return false;
    const msgType = typeof msg.message_type === "string" ? msg.message_type : "text";
    const rawContent = typeof msg.content === "string" ? msg.content : "";
    if (!messageId || !chatId) return true;

    const mentions = extractStructuredMentions(msg.mentions);
    const rawMentions = Array.isArray(msg.mentions) ? (msg.mentions as Array<{ key?: string; id?: { open_id?: string }; open_id?: string }>) : undefined;
    const effectiveBotOpenId = (ctx.botOpenId || binding.botOpenId || "").trim();
    if (effectiveBotOpenId && !binding.botOpenId) {
      this.store.updateBinding(binding.bindingId, { botOpenId: effectiveBotOpenId, bumpVersion: false });
    }
    const parsed = parseFeishuInboundContent(msgType, rawContent, effectiveBotOpenId, rawMentions);

    const receivedAt = this.now();
    const pendingPayloadJson = serializePendingInboundEnvelope({
      connectorId: ctx.connectorId, region: ctx.region, appId: ctx.appId,
      ...(effectiveBotOpenId ? { botOpenId: effectiveBotOpenId } : {}), ...(ctx.botName ? { botName: ctx.botName } : {}),
      ...(ctx.ownerOpenId ? { ownerOpenId: ctx.ownerOpenId } : {}),
      ...(ctx.allowedOpenIds?.length ? { allowedOpenIds: [...ctx.allowedOpenIds] } : {}),
      eventType: ctx.eventType, payload: ctx.payload, receivedAt,
    });
    const receipt = this.store.recordInboxReceipt({
      authDomain: binding.authDomain, bindingId: binding.bindingId, bindingVersion: binding.bindingVersion,
      roomId: chatId, messageId, ...(threadId ? { threadId } : {}), senderKind: sender.kind,
      senderId: sender.senderId, mentionedBot: parsed.mentionedBot, ...(pendingPayloadJson ? { pendingPayloadJson } : {}),
    });
    ctx.markInbound();
    if (!receipt.inserted) return true;
    if (parsed.mentionedBot) this.store.updateInboxReceiptMentioned(receipt.receiptKey, true);

    if (this.isBindingMessageRecalled(binding, chatId, messageId)) {
      this.store.markInboxReceiptProcessed(receipt.receiptKey);
      return true;
    }

    // Cold-start unknown botOpenId: NEVER guess by name and NEVER mark structured `@` as permanently processed.
    if (!effectiveBotOpenId && chatType !== "p2p" && parsed.mentionedOpenIds.length > 0) {
      this.store.releaseInboxReceiptInFlight(receipt.receiptKey);
      this.deferredIdentity.enqueue(ctx.connectorId, {
        receiptKey: receipt.receiptKey, messageId,
        payload: { receiptKey: receipt.receiptKey, bindingId: binding.bindingId, ctx, sender, messageId, chatId, threadId, rootId, parentId, chatType, msgType, rawContent, rawMentions, mentions, receivedAt },
      });
      void this.deps.feishuBridge?.ensureBotIdentity?.(ctx.connectorId);
      return true;
    }

    setImmediate(() => {
      if (this.closed) { this.store.releaseInboxReceiptInFlight(receipt.receiptKey); return; }
      this.trackAsync(this.processInboundPostAck({
        receiptKey: receipt.receiptKey, binding, ctx, sender, messageId, chatId, threadId, rootId, parentId, chatType,
        parsed, mentions, receivedAt,
      }));
    });
    return true;
  }

  /** Checks both in-memory group context and durable SQLite tombstones strictly scoped to `(binding, roomId, messageId)`. */
  isMessageRecalled(bindingId: string, roomId: string, messageId: string): boolean {
    const binding = this.store.getBinding(bindingId);
    if (!binding) return false;
    return this.isBindingMessageRecalled(binding, roomId, messageId);
  }

  private isBindingMessageRecalled(binding: FeishuBindingRecord, roomId: string, messageId: string): boolean {
    if (!roomId || !messageId) return false;
    if (this.contextStore.isMessageRecalled(binding.authDomain, roomId, messageId)) return true;
    return this.deps.isSocialMessageRecalled?.({ bindingId: binding.bindingId, connectorId: binding.connectorId, roomId, messageId }) === true;
  }

  private async processInboundPostAck(input: {
    receiptKey: string; binding: FeishuBindingRecord; ctx: FeishuBridgeInterceptContext; sender: DecodedFeishuSender;
    messageId: string; chatId: string; threadId?: string; rootId?: string; parentId?: string; chatType: string;
    parsed: ParsedFeishuInboundContent; mentions: ReturnType<typeof extractStructuredMentions>; receivedAt: number;
  }): Promise<void> {
    let completedCleanly = false;
    try { const done = await this.runInboundPostAck(input); completedCleanly = done && !this.closed; }
    finally {
      if (completedCleanly) this.store.markInboxReceiptProcessed(input.receiptKey);
      else this.store.releaseInboxReceiptInFlight(input.receiptKey);
    }
  }

  private async runInboundPostAck(input: {
    receiptKey: string;
    binding: FeishuBindingRecord; ctx: FeishuBridgeInterceptContext; sender: DecodedFeishuSender;
    messageId: string; chatId: string; threadId?: string; rootId?: string; parentId?: string; chatType: string;
    parsed: ParsedFeishuInboundContent; mentions: ReturnType<typeof extractStructuredMentions>; receivedAt: number;
  }): Promise<boolean> {
    const { receiptKey, binding, ctx, sender, messageId, chatId, threadId, rootId, parentId, chatType, parsed, mentions, receivedAt } = input;
    const { mentionedBot, displayText, modelText, attachments } = parsed;
    if (!displayText && attachments.length === 0 && !mentionedBot && mentions.length === 0) return true;
    if (this.closed || this.isBindingMessageRecalled(binding, chatId, messageId) || this.store.isKillSwitched(binding.bindingId, chatId).disabled) return true;
    if (this.store.findInboxReplayBarrier({ receiptKey, bindingId: binding.bindingId, roomId: chatId, messageId })) return true;
    if (this.store.hasOwnerHandledTarget({ bindingId: binding.bindingId, roomId: chatId, messageId, ...(threadId ? { threadId } : {}) })) return true;
    const { effectiveModelText, inboundImages } = await hydrateFeishuScenarioInboundImages({ api: ctx.api, messageId, parsed, bindingId: binding.bindingId, chatId, onEvent: this.deps.onEvent });
    const imgOpt = inboundImages.length ? { inboundImages } : {};

    if (chatType === "p2p") {
      if (sender.kind !== "human" || !sender.openId) return true;
      const isVerifiedOwner = Boolean(ctx.ownerOpenId && sender.openId === ctx.ownerOpenId);
      const dmAllowed = isVerifiedOwner || Boolean(ctx.allowedOpenIds?.includes(sender.openId)) || binding.allowPeerDm;
      if (!dmAllowed) {
        this.arbiter.metrics.noPermission += 1;
        this.deps.onEvent?.("info", "feishu peer dm ignored: allowPeerDm disabled", { bindingId: binding.bindingId, targetKind: binding.targetKind, roomId: chatId });
        return true;
      }
      if (binding.targetKind === "main" && this.deps.onAskMainOwnerDm) {
        await this.replyViaMainAssistant({ receiptKey, ask: this.deps.onAskMainOwnerDm, binding, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, messageId, isGroup: false, mentionedBot: false, text: effectiveModelText, displayText, attachments, ...imgOpt });
      } else if (binding.targetKind === "project" && binding.botId) {
        await this.replyViaProjectDirect({ receiptKey, binding, botId: binding.botId, policy: null, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, messageId, isGroup: false, mentionedBot: false, text: effectiveModelText, displayText, attachments, ...imgOpt });
      }
      return true;
    }

    // Upgrade observed group message capability strictly from real delivered events (never requested scopes).
    const nextCap: FeishuGroupCapability | null =
      sender.kind === "bot" && binding.groupMsgCapability !== "include_bot" ? "include_bot"
      : sender.kind === "human" && !mentionedBot && binding.groupMsgCapability !== "include_bot" && binding.groupMsgCapability !== "full" ? "full"
      : sender.kind === "human" && mentionedBot && binding.groupMsgCapability === "unknown" ? "mention_only"
      : null;
    if (nextCap) this.store.updateBinding(binding.bindingId, { groupMsgCapability: nextCap, bumpVersion: false });

    const { policy } = resolveEffectiveFeishuRoomPolicy(this.store, binding, chatId, receivedAt);
    const isVerifiedOwner = Boolean(sender.kind === "human" && sender.openId && ctx.ownerOpenId && sender.openId === ctx.ownerOpenId);
    const isAllowedHuman = isVerifiedOwner || Boolean(sender.kind === "human" && sender.openId && ctx.allowedOpenIds?.includes(sender.openId));

    if (!policy) {
      if (mentionedBot && isAllowedHuman && sender.openId && (parsed.hasProseContent || attachments.length > 0)) {
        const unconfiguredAssistantId = binding.targetKind === "project" && binding.botId ? binding.botId : "main";
        if (this.deps.isSocialThreadTakenOver?.({ assistantId: unconfiguredAssistantId, bindingId: binding.bindingId, roomId: chatId, externalThreadId: threadId })) {
          this.deps.recordSocialInbound?.({
            assistantId: unconfiguredAssistantId, bindingId: binding.bindingId, connectorId: binding.connectorId, roomId: chatId,
            ...(threadId ? { externalThreadId: threadId } : {}), chatType: threadId ? "thread" : "group",
            senderId: sender.openId, senderName: isVerifiedOwner ? "群内主人" : `群成员(${sender.senderId || "unknown"})`,
            text: displayText, ...(attachments.length > 0 ? { attachments } : {}), externalMessageId: messageId,
          });
          this.deps.onEvent?.("info", "feishu group mention suppressed: thread taken over by owner", {
            bindingId: binding.bindingId, roomId: chatId, ...(threadId ? { threadId } : {}), isOwner: isVerifiedOwner,
          });
          return true;
        }
        if (binding.targetKind === "main" && this.deps.onAskMainGroupMention) {
          await this.replyViaMainAssistant({ receiptKey, ask: this.deps.onAskMainGroupMention, binding, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, ...(threadId ? { threadId } : {}), messageId, isGroup: true, mentionedBot: true, text: effectiveModelText, displayText, attachments, ...imgOpt });
          return true;
        }
        if (binding.targetKind === "project" && binding.botId) {
          await this.replyViaProjectDirect({ receiptKey, binding, botId: binding.botId, policy: null, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, ...(threadId ? { threadId } : {}), messageId, isGroup: true, mentionedBot: true, text: effectiveModelText, displayText, attachments, ...imgOpt });
          return true;
        }
      }
      this.arbiter.metrics.noPermission += 1;
      if (mentionedBot) this.deps.onEvent?.("info", "feishu group mention ignored: room policy not configured", { bindingId: binding.bindingId, targetKind: binding.targetKind, roomId: chatId, isAllowedHuman });
      return true;
    }
    if (!policy.enabled || policy.muted) {
      this.arbiter.metrics.noPermission += 1;
      if (mentionedBot) this.deps.onEvent?.("info", policy.muted ? "feishu group mention ignored: room muted" : "feishu group mention ignored: room policy disabled", { bindingId: binding.bindingId, roomId: chatId });
      return true;
    }

    const senderBinding = this.resolveSenderBinding(binding.authDomain, sender);
    const senderLabel = senderBinding
      ? this.buildCandidateCard(senderBinding, policy, false).displayName
      : sender.kind === "bot"
        ? `外部机器人(${sender.senderId || "unknown"})`
        : sender.openId && sender.openId === ctx.ownerOpenId ? "群内主人" : `群成员(${sender.senderId || "unknown"})`;

    this.contextStore.recordMessage({
      authDomain: binding.authDomain, roomId: chatId, ...(threadId ? { threadId } : {}),
      ...(rootId ? { rootId } : {}), ...(parentId ? { parentId } : {}), messageId,
      senderKind: sender.kind, senderId: sender.senderId, senderLabel,
      ...(sender.appId ? { senderAppId: sender.appId } : {}), text: effectiveModelText, mentions,
      visibleToBindingId: binding.bindingId, createdAt: receivedAt,
    });

    const assistantId = binding.targetKind === "project" && binding.botId ? binding.botId : "main";
    if (!this.loopGuard.checkSelfFilter(binding, sender, senderBinding?.bindingId).allowed) return true;
    if (sender.kind === "unknown") return true;

    const recordConfiguredInbound = () => {
      if (displayText || attachments.length > 0) {
        this.deps.recordSocialInbound?.({
          assistantId, bindingId: binding.bindingId, connectorId: binding.connectorId, roomId: chatId,
          ...(threadId ? { externalThreadId: threadId } : {}), chatType: threadId ? "thread" : "group",
          senderId: sender.openId ?? sender.senderId, senderName: senderLabel, text: displayText,
          ...(attachments.length > 0 ? { attachments } : {}), externalMessageId: messageId,
        });
      }
    };

    if (!parsed.hasProseContent && attachments.length === 0 && !mentionedBot) {
      recordConfiguredInbound();
      return true;
    }

    if (sender.kind === "bot") {
      if (!senderBinding && mentionedBot && policy.scenario === "multi_bot_war_room" && policy.allowBotToBotInThread && binding.botToBotThreadEnabled) {
        recordConfiguredInbound();
      }
      await this.dispatcher.handleNativeBotGroupEvent({
        recipientBinding: binding, recipientPolicy: policy, senderBinding,
        roomId: chatId, threadId, rootId, messageId, text: effectiveModelText, mentionedBot,
      });
      return true;
    }

    if (this.deps.isSocialThreadTakenOver?.({ assistantId, bindingId: binding.bindingId, roomId: chatId, externalThreadId: threadId })) {
      recordConfiguredInbound();
      if (mentionedBot) this.deps.onEvent?.("info", "feishu group mention suppressed: thread taken over by owner", { bindingId: binding.bindingId, roomId: chatId, ...(threadId ? { threadId } : {}) });
      return true;
    }

    const mentionedOpenIds = new Set(mentions.map((m) => m.openId).filter((id): id is string => Boolean(id)));
    if (shouldDeferToMentionedDirectSibling({ store: this.store, authDomain: binding.authDomain, roomId: chatId, mentionedOpenIds, selfMentioned: mentionedBot })) {
      recordConfiguredInbound();
      return true;
    }

    if ((policy.scenario === "quiet_observer" || !policy.pureLlmEnabled || !binding.pureLlmReplyEnabled) && !mentionedBot) {
      recordConfiguredInbound();
      this.arbiter.metrics.noPermission += 1;
      return true;
    }
    // Explicit human `@mention` bypasses autonomous room cooldown while preserving hourly/daily/QPS/concurrency caps.
    const rateVerdict = this.loopGuard.checkRateAndBudget(binding, policy, chatId, { now: receivedAt, bypassCooldown: mentionedBot });
    if (!rateVerdict.allowed) {
      recordConfiguredInbound();
      if (mentionedBot && rateVerdict.reason === "room_concurrency_limit_reached") {
        let queuedCompleted = true;
        const enq = this.mentionWaitQueue.enqueue(chatId, {
          senderKey: `${sender.senderId}:${threadId ?? ""}`, messageId,
          run: async () => {
            const liveB = this.store.getBinding(binding.bindingId);
            if (!liveB || liveB.status !== "active" || liveB.bindingVersion !== binding.bindingVersion) return;
            queuedCompleted = await this.runInboundPostAck({ receiptKey, binding: liveB, ctx, sender, messageId, chatId, threadId, rootId, parentId, chatType, parsed, mentions, receivedAt: this.now() });
          },
        });
        if (enq.queued) { await enq.done; return queuedCompleted; }
        this.arbiter.metrics.budgetExhausted += 1;
        return false;
      }
      this.arbiter.metrics.budgetExhausted += 1;
      return true;
    }

    // Pure ACP mode (no standalone HTTP arbiter LLM): serve explicit human `@mention`s with strict owner/external isolation.
    if (mentionedBot && sender.kind === "human" && sender.openId && !this.deps.resolveArbiterLlm()) {
      if (binding.targetKind === "main" && this.deps.onAskMainGroupMention) {
        await this.replyViaMainAssistant({ receiptKey, ask: this.deps.onAskMainGroupMention, binding, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, ...(threadId ? { threadId } : {}), messageId, isGroup: true, mentionedBot: true, text: effectiveModelText, displayText, attachments, ...imgOpt });
        return true;
      }
      if (binding.targetKind === "project" && binding.botId) {
        await this.replyViaProjectDirect({ receiptKey, binding, botId: binding.botId, policy, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, ...(threadId ? { threadId } : {}), messageId, isGroup: true, mentionedBot: true, text: effectiveModelText, displayText, attachments, ...imgOpt });
        return true;
      }
    }

    recordConfiguredInbound();

    const mentionedDomainBindings = this.store.listBindings({ authDomain: binding.authDomain }).filter(
      (b) => b.status === "active" && Boolean(b.botOpenId && mentionedOpenIds.has(b.botOpenId)),
    );
    const expectedEligible = mentionedDomainBindings.length > 0
      ? mentionedDomainBindings.filter((b) => Boolean(resolveEffectiveFeishuRoomPolicy(this.store, b, chatId, receivedAt).policy?.enabled)).length
      : this.store.listActiveRoomBindings(binding.authDomain, chatId).filter(
          (p) => p.policy.scenario !== "quiet_observer" && p.policy.pureLlmEnabled && p.binding.pureLlmReplyEnabled,
        ).length;

    let keepReceiptPending = false;
    await this.arbiter.submitGroupMessage({
      authDomain: binding.authDomain, roomId: chatId, ...(threadId ? { threadId } : {}),
      ...(rootId ? { rootId } : {}), ...(parentId ? { parentId } : {}), messageId,
      senderKind: sender.kind, senderId: sender.senderId, senderLabel, text: effectiveModelText, mentions,
      candidate: this.buildCandidateCard(binding, policy, mentionedBot),
      expectedEligibleCount: Math.max(1, expectedEligible), receivedAt,
      onFailed: ({ reason }) => {
        if (mentionedBot) {
          this.deps.recordSocialFailure?.({
            assistantId, bindingId: binding.bindingId, roomId: chatId, ...(threadId ? { externalThreadId: threadId } : {}),
            replyToMessageId: messageId, phase: "failed", error: reason,
          });
        }
      },
      onResolved: async ({ decisionId, decision, candidatesByBindingId }) => {
        const res = await this.dispatcher.executeArbitratedDecision({
          decisionId, decision, candidatesByBindingId, authDomain: binding.authDomain,
          roomId: chatId, threadId, rootId, messageId, senderId: sender.senderId, senderLabel, text: effectiveModelText,
          onSideEffect: (reason) => this.store.markInboxReceiptNoBlindReplay(receiptKey, reason),
        });
        if (res?.keepPending) keepReceiptPending = true;
        return res;
      },
    });
    return !keepReceiptPending;
  }

  private isDirectAllowed(input: { binding: FeishuBindingRecord; chatId: string; threadId?: string; messageId: string; isGroup: boolean }, excludeBudgetToken?: string): boolean {
    const now = this.now();
    return !this.closed && isDirectFeishuSendAllowed({
      store: this.store, binding: input.binding, roomId: input.chatId, threadId: input.threadId,
      messageId: input.messageId, isGroup: input.isGroup, now,
      extraRoomHourlyUsed: input.isGroup ? this.loopGuard.countReservedRoomBudgetSince(input.chatId, now - 3_600_000, excludeBudgetToken) : 0,
      isMessageRecalled: () => this.isBindingMessageRecalled(input.binding, input.chatId, input.messageId),
      isSocialThreadTakenOver: this.deps.isSocialThreadTakenOver,
    });
  }

  private async replyViaProjectDirect(input: {
    receiptKey?: string; binding: FeishuBindingRecord; botId: string; policy: FeishuRoomPolicyRecord | null; ctx: FeishuBridgeInterceptContext;
    senderOpenId: string; isOwner: boolean; chatId: string; threadId?: string; messageId: string; isGroup: boolean;
    mentionedBot: boolean; text: string; displayText?: string; attachments?: SocialPhoneMessageAttachment[]; inboundImages?: ReadonlyArray<{ mimeType: string; data: string }>;
  }): Promise<void> {
    await dispatchProjectDirectFeishuReply({
      deps: this.deps, store: this.store, binding: input.binding, botId: input.botId, policy: input.policy,
      chatId: input.chatId, messageId: input.messageId, isGroup: input.isGroup, nowMs: this.now(),
      isMessageRecalled: () => this.isBindingMessageRecalled(input.binding, input.chatId, input.messageId),
      isSendAllowed: () => this.isDirectAllowed(input),
      executeStage2: (synthPolicy) => this.arbiter.executeIsolatedStage2({
        speaker: this.buildCandidateCard(input.binding, synthPolicy, input.mentionedBot), consultants: [], peersForHandoff: [],
        roomId: input.chatId, threadId: input.threadId, messageId: input.messageId, senderKind: "human",
        senderLabel: input.isOwner ? "主人" : `群成员(${input.senderOpenId})`, text: input.text,
      }),
      sendDirect: (ask) => this.replyViaMainAssistant({ ...input, ask }),
    });
  }

  private async replyViaMainAssistant(input: {
    receiptKey?: string; ask: (req: FeishuBridgeInboundRequest) => Promise<string>;
    binding: FeishuBindingRecord; ctx: FeishuBridgeInterceptContext; senderOpenId: string; isOwner: boolean;
    chatId: string; threadId?: string; messageId: string; isGroup: boolean; mentionedBot: boolean;
    text: string; displayText?: string; attachments?: SocialPhoneMessageAttachment[]; inboundImages?: ReadonlyArray<{ mimeType: string; data: string }>;
  }): Promise<void> {
    const assistantName = input.binding.targetKind === "project" && input.binding.botId
      ? (this.deps.getProjectBot(input.binding.botId)?.name || input.binding.feishuName)
      : (this.deps.getMainAssistantInfo().name || input.binding.feishuName);
    const rk = input.receiptKey;
    await sendFeishuDirectReply({
      ...input, ...(assistantName ? { assistantName } : {}), ...(this.deps.progressDelayMs !== undefined ? { progressDelayMs: this.deps.progressDelayMs } : {}),
      onBeforeSend: rk ? () => this.store.markInboxReceiptNoBlindReplay(rk, "send_started") : undefined,
      onAfterSent: input.isGroup ? () => this.store.recordRateEvent(input.binding.bindingId, input.chatId, "reply") : undefined,
      onDeliveryUnverified: rk ? () => this.store.markInboxReceiptNoBlindReplay(rk, "delivery_unknown") : undefined,
      reserveSendBudget: input.isGroup ? () => this.loopGuard.reserveOutboundBudget(input.binding, this.store.getRoomPolicy(input.binding.bindingId, input.chatId), input.chatId) : undefined,
      releaseSendBudget: input.isGroup ? (t) => this.loopGuard.releaseOutboundBudget(t) : undefined,
      preSendCheck: (t) => this.isDirectAllowed(input, t),
      onEvent: this.deps.onEvent,
    });
  }

  private resolveSenderBinding(authDomain: string, sender: DecodedFeishuSender): FeishuBindingRecord | null { return resolveFeishuSenderBinding(this.store, authDomain, sender); }
  private buildCandidateCard(binding: FeishuBindingRecord, policy: FeishuRoomPolicyRecord, mentionedDirectly: boolean): ArbiterCandidatePublicCard { return buildFeishuCandidateCard(this.deps, binding, policy, mentionedDirectly); }
}
