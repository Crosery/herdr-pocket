/**
 * T-072 Feishu Multi-Assistant Scenario Coordinator.
 *
 * Orchestrates per-assistant QR provisioning, honest identity drift probing & sync,
 * binding/policy management, group discovery/invite, and ACK-before-inference inbound
 * interception (delegating group execution & bot-to-bot handoffs to `FeishuScenarioDispatcher`).
 */
import { createHash } from "node:crypto";
import {
  FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH,
  buildFeishuConsoleUrl,
  computeFeishuIdentitySyncStates,
  isFeishuScenarioMode,
  isFeishuTargetKind,
  maskFeishuAppId,
  type FeishuBotIdentityView,
  type FeishuChannelRegion,
  type FeishuGroupCapability,
  type FeishuProvisionAttemptView,
  type FeishuRoomPolicyView,
  type FeishuScenarioMode,
  type FeishuTargetKind,
  type SocialPhoneMessageAttachment,
} from "@herdr-pocket/protocol";
import {
  FeishuBindingStore,
  FeishuBindingStoreError,
  buildFeishuAuthDomain,
  type FeishuBindingRecord,
  type FeishuRoomPolicyRecord,
} from "./feishuBindingStore.ts";
import {
  type FeishuBridgeInboundRequest,
  type FeishuBridgeInterceptContext,
  type FeishuBridgeManager,
  type FeishuChatSummary,
} from "./feishuBridge.ts";
import {
  buildFeishuCandidateCard,
  decodeFeishuRecalledEvent,
  dispatchProjectDirectFeishuReply,
  inviteFeishuBotsToGroup,
  isDirectFeishuSendAllowed,
  parseFeishuInboundContent,
  resolveFeishuSenderBinding,
  sendFeishuDirectReply,
  shouldDeferToMentionedDirectSibling,
  type FeishuProjectBotSummary,
  type FeishuScenarioCoordinatorDeps,
  type ParsedFeishuInboundContent,
} from "./feishuScenarioDirect.ts";
import {
  FeishuGroupContextStore,
  decodeFeishuEventSender,
  extractStructuredMentions,
  validateFeishuEventReceiverHeader,
  type DecodedFeishuSender,
} from "./feishuGroupContext.ts";
import { FeishuLoopGuard } from "./feishuLoopGuard.ts";
import {
  FeishuReplyArbiter,
  type ArbiterCandidatePublicCard,
} from "./feishuReplyArbiter.ts";
import { FeishuScenarioDispatcher, type FeishuHandoffTelemetry } from "./feishuScenarioDispatch.ts";
import type { ProvisionedConnectorPayload } from "./socialProvision.ts";

export type { FeishuHandoffTelemetry } from "./feishuScenarioDispatch.ts";
export type { FeishuProjectBotSummary, FeishuScenarioCoordinatorDeps } from "./feishuScenarioDirect.ts";

const AVATAR_FINGERPRINT_TIMEOUT_MS = 4_000;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

export class FeishuScenarioCoordinator {
  readonly store: FeishuBindingStore;
  readonly contextStore: FeishuGroupContextStore;
  readonly loopGuard: FeishuLoopGuard;
  readonly arbiter: FeishuReplyArbiter;
  readonly handoffTelemetry: FeishuHandoffTelemetry = {
    nativeClaimed: 0,
    internalClaimed: 0,
    dedupedBlocked: 0,
    chainDepthBlocked: 0,
  };
  private readonly dispatcher: FeishuScenarioDispatcher;
  private readonly deps: FeishuScenarioCoordinatorDeps;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly activeAsyncTasks = new Set<Promise<void>>();
  private closed = false;

  constructor(deps: FeishuScenarioCoordinatorDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.contextStore = new FeishuGroupContextStore({ now: this.now });
    this.loopGuard = new FeishuLoopGuard({
      store: this.store,
      contextStore: this.contextStore,
      getLiveProjectBotGenerationUid: (botId) => this.deps.getProjectBotGenerationUid(botId),
      getBindingDailyTurnLimit: (b) => (b.targetKind === "project" && b.botId ? this.deps.getProjectBot(b.botId)?.dailyTurnLimit ?? 0 : 0),
      now: this.now,
    });
    this.arbiter = new FeishuReplyArbiter({
      store: this.store,
      contextStore: this.contextStore,
      resolveArbiterLlm: deps.resolveArbiterLlm,
      resolveExecutorLlm: deps.resolveExecutorLlm,
      probeModelCapability: deps.probeModelCapability,
      deadlineMs: deps.arbiterDeadlineMs,
      coalesceWindowMs: deps.arbiterCoalesceMs,
      now: this.now,
    });
    this.dispatcher = new FeishuScenarioDispatcher({
      store: this.store,
      contextStore: this.contextStore,
      loopGuard: this.loopGuard,
      arbiter: this.arbiter,
      feishuBridge: deps.feishuBridge,
      telemetry: this.handoffTelemetry,
      buildCandidateCard: (b, p, m) => this.buildCandidateCard(b, p, m),
      trackAsync: (task) => this.trackAsync(task),
      isSocialThreadTakenOver: deps.isSocialThreadTakenOver,
      isSocialMessageRecalled: deps.isSocialMessageRecalled,
      recordSocialOutbound: deps.recordSocialOutbound,
      notifyOwnerEscalation: deps.notifyOwnerEscalation,
    });
  }

  close(): void {
    this.closed = true;
    this.arbiter.close();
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
    actor?: string;
  }): Promise<FeishuProvisionAttemptView> {
    if (!isFeishuTargetKind(input.targetKind)) {
      throw new FeishuBindingStoreError(400, "bad_request", "targetKind 仅支持 main 或 project");
    }
    const region: FeishuChannelRegion = input.region === "lark" ? "lark" : "feishu";
    const scenario: FeishuScenarioMode = isFeishuScenarioMode(input.scenario) ? input.scenario : "owner_dm";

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
      includeBotEvents: scenario === "multi_bot_war_room",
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
    const groupMsgCapability: FeishuGroupCapability = requestedScopes.includes("im:message.group_msg.include_bot:read")
      ? "include_bot"
      : requestedScopes.includes("im:message.group_msg")
        ? "full"
        : "unknown";

    const pending = this.store.createBinding({
      authDomain,
      targetKind: target.targetKind,
      ...(target.targetBotId ? { botId: target.targetBotId } : {}),
      ...(target.botGeneration !== undefined ? { botGeneration: target.botGeneration } : {}),
      botGenerationUid: target.botGenerationUid ?? (target.targetKind === "main" ? "main" : ""),
      connectorId,
      region: cred.region,
      appId: cred.appId,
      ...(cred.botOpenId ? { botOpenId: cred.botOpenId } : {}),
      ...(cred.botName ? { feishuName: cred.botName } : {}),
      ...(payload.feishuAvatarUrl ? { feishuAvatarUrl: payload.feishuAvatarUrl } : {}),
      groupMsgCapability,
      requestedScopes,
      defaultScenario: scenario,
      pureLlmReplyEnabled: scenario === "work_group_oncall" || scenario === "multi_bot_war_room",
      botToBotThreadEnabled: scenario === "multi_bot_war_room",
      maxBotChainDepth: FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH,
      status: "pending",
      ...(cred.botName || cred.botOpenId ? { lastProbedAt: this.now() } : {}),
    });

    const liveGenUid = target.targetKind === "project" && target.targetBotId
      ? this.deps.getProjectBotGenerationUid(target.targetBotId) ?? undefined
      : "main";
    return this.store.activateBinding(pending.bindingId, pending.bindingVersion, liveGenUid);
  }

  buildBindingView(binding: FeishuBindingRecord): FeishuBotIdentityView {
    const main = this.deps.getMainAssistantInfo();
    const project = binding.targetKind === "project" && binding.botId ? this.deps.getProjectBot(binding.botId) : null;
    const assistantName = binding.targetKind === "project" ? (project?.name ?? binding.botId ?? "项目助理") : main.name;
    const assistantAvatarId = binding.targetKind === "project" ? project?.avatarId : main.avatarId;
    const syncStates = computeFeishuIdentitySyncStates({
      assistantName,
      feishuName: binding.feishuName,
      assistantAvatarId,
      baselineAssistantAvatarId: binding.baselineAssistantAvatarId,
      feishuAvatarUrl: binding.feishuAvatarUrl,
      feishuAvatarFingerprint: binding.feishuAvatarFingerprint,
      baselineFeishuAvatarFingerprint: binding.baselineFeishuAvatarFingerprint,
      groupMsgCapability: binding.groupMsgCapability,
      defaultScenario: binding.defaultScenario,
      pureLlmReplyEnabled: binding.pureLlmReplyEnabled,
      botToBotThreadEnabled: binding.botToBotThreadEnabled,
      lastProbedAt: binding.lastProbedAt,
    });
    return {
      connectorId: binding.connectorId,
      bindingId: binding.bindingId,
      bindingVersion: binding.bindingVersion,
      targetKind: binding.targetKind,
      ...(binding.botId ? { botId: binding.botId } : {}),
      botGeneration: binding.botGeneration,
      region: binding.region,
      ...(maskFeishuAppId(binding.appId) ? { appIdHint: maskFeishuAppId(binding.appId) } : {}),
      ...(binding.botOpenId ? { botOpenId: binding.botOpenId } : {}),
      ...(binding.feishuName ? { feishuName: binding.feishuName } : {}),
      ...(binding.feishuAvatarUrl ? { feishuAvatarUrl: binding.feishuAvatarUrl } : {}),
      assistantName,
      ...(assistantAvatarId ? { assistantAvatarId } : {}),
      syncStates,
      ...(buildFeishuConsoleUrl(binding.region, binding.appId) ? { consoleUrl: buildFeishuConsoleUrl(binding.region, binding.appId) } : {}),
      groupMsgCapability: binding.groupMsgCapability,
      defaultScenario: binding.defaultScenario,
      pureLlmReplyEnabled: binding.pureLlmReplyEnabled,
      botToBotThreadEnabled: binding.botToBotThreadEnabled,
      maxBotChainDepth: binding.maxBotChainDepth,
      ...(binding.lastProbedAt !== undefined ? { lastProbedAt: binding.lastProbedAt } : {}),
      status: binding.status,
    };
  }

  /** Automatically revokes project bindings whose bot was deleted or replaced with a new generation UUID. */
  reconcileStaleProjectBindings(): number {
    let revoked = 0;
    for (const binding of this.store.listBindings()) {
      if (binding.targetKind !== "project") continue;
      const liveBot = binding.botId ? this.deps.getProjectBot(binding.botId) : null;
      const liveGenUid = binding.botId ? this.deps.getProjectBotGenerationUid(binding.botId) : null;
      const stale = !binding.botId || !liveBot || !liveGenUid || (Boolean(binding.botGenerationUid) && binding.botGenerationUid !== liveGenUid);
      if (!stale) continue;
      this.store.revokeBinding(binding.bindingId);
      this.deps.socialProvisioner.cancelByTarget("project", binding.botId);
      this.deps.feishuBridge.disconnectConnector(binding.connectorId);
      revoked += 1;
    }
    return revoked;
  }

  /** Automatically backfills pre-existing `feishu` social connectors into active `main` bindings (never resurrects revoked ones). */
  syncLegacyFeishuConnectors(): number {
    const configured = this.deps.listConfiguredFeishuConnectors?.() ?? [];
    let created = 0;
    for (const c of configured) {
      if (!c.enabled) continue;
      if (this.store.hasConnectorHistoryOrRevocation(c.id)) continue;
      const secret = this.deps.getConnectorSecret(c.id);
      if (!secret?.appId) continue;
      const region: FeishuChannelRegion = secret.region === "lark" || c.region === "lark" ? "lark" : "feishu";
      if (this.store.getActiveBindingByApp(region, secret.appId)) continue;
      try {
        this.store.createBinding({
          authDomain: buildFeishuAuthDomain(region),
          targetKind: "main",
          botGenerationUid: "main",
          connectorId: c.id,
          region,
          appId: secret.appId,
          ...(secret.botOpenId ? { botOpenId: secret.botOpenId } : {}),
          ...(secret.botName || c.botName || c.label ? { feishuName: secret.botName || c.botName || c.label } : {}),
          groupMsgCapability: "unknown",
          defaultScenario: "owner_dm",
          pureLlmReplyEnabled: false,
          botToBotThreadEnabled: false,
          maxBotChainDepth: FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH,
          status: "active",
        });
        created += 1;
      } catch {
        // Ignore uniqueness conflict when another assistant already owns this appId.
      }
    }
    return created;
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
    return {
      bindingId: p.bindingId,
      roomId: p.roomId,
      ...(p.roomName ? { roomName: p.roomName } : {}),
      scenario: p.scenario,
      pureLlmEnabled: p.pureLlmEnabled,
      allowBotToBotInThread: p.allowBotToBotInThread,
      allowInternalConsult: p.allowInternalConsult,
      maxBotChainDepth: p.maxBotChainDepth,
      cooldownMs: p.cooldownMs,
      hourlyMax: p.hourlyMax,
      ...(p.quietStartHour !== undefined ? { quietStartHour: p.quietStartHour } : {}),
      ...(p.quietEndHour !== undefined ? { quietEndHour: p.quietEndHour } : {}),
      enabled: p.enabled,
      updatedAt: p.updatedAt,
    };
  }

  async syncBinding(
    bindingId: string,
    direction: "probe" | "pull_to_assistant",
    actor: string,
  ): Promise<{ binding: FeishuBotIdentityView; updatedAssistant?: { name?: string } }> {
    this.reconcileStaleProjectBindings();
    const existing = this.store.getBinding(bindingId);
    if (!existing || existing.status === "revoked") {
      throw new FeishuBindingStoreError(404, "not_found", `飞书绑定「${bindingId}」不存在或已撤销`);
    }
    const api = this.deps.feishuBridge.getApiClient(existing.connectorId);
    if (!api) throw new FeishuBindingStoreError(409, "conflict", "缺少该飞书绑定的有效凭证，无法探测资料");

    const info = await api.getBotInfo();
    const liveRemoteName = info.appName?.trim() || "";
    const avatarUrl = info.avatarUrl ?? existing.feishuAvatarUrl;
    const avatarFp = avatarUrl ? await this.computeAvatarFingerprintBestEffort(avatarUrl) : undefined;
    const currentAvatarId = existing.targetKind === "project" && existing.botId
      ? this.deps.getProjectBot(existing.botId)?.avatarId
      : this.deps.getMainAssistantInfo().avatarId;
    const baselineAvatarPatch =
      avatarFp && !existing.baselineFeishuAvatarFingerprint
        ? {
            baselineFeishuAvatarFingerprint: avatarFp,
            ...(currentAvatarId ? { baselineAssistantAvatarId: currentAvatarId } : {}),
          }
        : {};
    const updated = this.store.updateBinding(bindingId, {
      ...(info.openId ? { botOpenId: info.openId } : {}),
      feishuName: liveRemoteName,
      ...(avatarUrl ? { feishuAvatarUrl: avatarUrl } : {}),
      feishuAvatarFingerprint: avatarFp ?? "",
      ...baselineAvatarPatch,
      lastProbedAt: this.now(),
      bumpVersion: false,
    });

    const sec = this.deps.getConnectorSecret(existing.connectorId);
    if (sec && (info.openId || liveRemoteName)) {
      this.deps.saveConnectorSecret(
        existing.connectorId,
        { ...sec, ...(info.openId ? { botOpenId: info.openId } : {}), ...(liveRemoteName ? { botName: liveRemoteName } : {}) },
        "feishu-sync",
      );
    }

    let updatedAssistant: { name?: string } | undefined;
    if (direction === "pull_to_assistant" && liveRemoteName) {
      if (updated.targetKind === "main") this.deps.updateMainAssistantName(liveRemoteName, actor);
      else if (updated.botId) this.deps.updateProjectBotName(updated.botId, liveRemoteName);
      updatedAssistant = { name: liveRemoteName };
    }
    return { binding: this.buildBindingView(updated), ...(updatedAssistant ? { updatedAssistant } : {}) };
  }

  private async computeAvatarFingerprintBestEffort(avatarUrl: string): Promise<string | undefined> {
    try {
      const parsed = new URL(avatarUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
      const res = await this.fetchImpl(avatarUrl, { method: "GET", signal: AbortSignal.timeout(AVATAR_FINGERPRINT_TIMEOUT_MS) });
      if (!res.ok) return undefined;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > AVATAR_MAX_BYTES) return undefined;
      return createHash("sha256").update(buf).digest("hex").slice(0, 32);
    } catch {
      return undefined;
    }
  }

  patchBinding(bindingId: string, patch: {
    defaultScenario?: FeishuScenarioMode; pureLlmReplyEnabled?: boolean; botToBotThreadEnabled?: boolean; maxBotChainDepth?: number;
  }): FeishuBotIdentityView {
    this.reconcileStaleProjectBindings();
    const existing = this.store.getBinding(bindingId);
    if (!existing || existing.status === "revoked") throw new FeishuBindingStoreError(404, "not_found", `飞书绑定「${bindingId}」不存在或已撤销`);
    return this.buildBindingView(this.store.updateBinding(bindingId, patch));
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
        return false;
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
    const parsed = parseFeishuInboundContent(
      msgType, rawContent, ctx.botOpenId || binding.botOpenId || "",
      Array.isArray(msg.mentions) ? (msg.mentions as Array<{ key?: string; id?: { open_id?: string } }>) : undefined,
    );

    const receipt = this.store.recordInboxReceipt({
      authDomain: binding.authDomain, bindingId: binding.bindingId, bindingVersion: binding.bindingVersion,
      roomId: chatId, messageId, ...(threadId ? { threadId } : {}), senderKind: sender.kind,
      senderId: sender.senderId, mentionedBot: parsed.mentionedBot,
    });
    ctx.markInbound();
    if (!receipt.inserted) return true;

    if (this.isBindingMessageRecalled(binding, chatId, messageId)) {
      this.store.markInboxReceiptProcessed(receipt.receiptKey);
      return true;
    }

    const receivedAt = this.now();
    setImmediate(() => {
      if (this.closed) {
        this.store.releaseInboxReceiptInFlight(receipt.receiptKey);
        return;
      }
      this.trackAsync(this.processInboundPostAck({
        receiptKey: receipt.receiptKey,
        binding, ctx, sender, messageId, chatId, threadId, rootId, parentId, chatType,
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
    receiptKey: string;
    binding: FeishuBindingRecord; ctx: FeishuBridgeInterceptContext; sender: DecodedFeishuSender;
    messageId: string; chatId: string; threadId?: string; rootId?: string; parentId?: string; chatType: string;
    parsed: ParsedFeishuInboundContent; mentions: ReturnType<typeof extractStructuredMentions>; receivedAt: number;
  }): Promise<void> {
    const { receiptKey, binding, ctx, sender, messageId, chatId, threadId, rootId, parentId, chatType, parsed, mentions, receivedAt } = input;
    let completedCleanly = false;
    try {
      await this.runInboundPostAck({ binding, ctx, sender, messageId, chatId, threadId, rootId, parentId, chatType, parsed, mentions, receivedAt });
      completedCleanly = !this.closed;
    } finally {
      if (completedCleanly) this.store.markInboxReceiptProcessed(receiptKey);
      else this.store.releaseInboxReceiptInFlight(receiptKey);
    }
  }

  private async runInboundPostAck(input: {
    binding: FeishuBindingRecord; ctx: FeishuBridgeInterceptContext; sender: DecodedFeishuSender;
    messageId: string; chatId: string; threadId?: string; rootId?: string; parentId?: string; chatType: string;
    parsed: ParsedFeishuInboundContent; mentions: ReturnType<typeof extractStructuredMentions>; receivedAt: number;
  }): Promise<void> {
    const { binding, ctx, sender, messageId, chatId, threadId, rootId, parentId, chatType, parsed, mentions, receivedAt } = input;
    const { mentionedBot, displayText, modelText, attachments } = parsed;
    if (!displayText && attachments.length === 0 && !mentionedBot && mentions.length === 0) return;
    if (this.isBindingMessageRecalled(binding, chatId, messageId)) return;
    if (this.store.isKillSwitched(binding.bindingId, chatId).disabled) return;
    const effectiveModelText = modelText || displayText;

    if (chatType === "p2p") {
      if (sender.kind !== "human" || !sender.openId) return;
      const isVerifiedOwner = Boolean(ctx.ownerOpenId && sender.openId === ctx.ownerOpenId);
      if (!isVerifiedOwner && !ctx.allowedOpenIds?.includes(sender.openId)) return;
      if (binding.targetKind === "main" && this.deps.onAskMainOwnerDm) {
        await this.replyViaMainAssistant({ ask: this.deps.onAskMainOwnerDm, binding, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, messageId, isGroup: false, mentionedBot: false, text: effectiveModelText, displayText, attachments });
      } else if (binding.targetKind === "project" && binding.botId) {
        await this.replyViaProjectDirect({ binding, botId: binding.botId, policy: null, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, messageId, isGroup: false, mentionedBot: false, text: effectiveModelText, displayText, attachments });
      }
      return;
    }

    const policy = this.store.getRoomPolicy(binding.bindingId, chatId);
    const isVerifiedOwner = Boolean(sender.kind === "human" && sender.openId && ctx.ownerOpenId && sender.openId === ctx.ownerOpenId);
    const isAllowedHuman = isVerifiedOwner || Boolean(sender.kind === "human" && sender.openId && ctx.allowedOpenIds?.includes(sender.openId));

    if (!policy) {
      if (mentionedBot && isAllowedHuman && sender.openId) {
        if (binding.targetKind === "main" && this.deps.onAskMainGroupMention) {
          await this.replyViaMainAssistant({ ask: this.deps.onAskMainGroupMention, binding, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, ...(threadId ? { threadId } : {}), messageId, isGroup: true, mentionedBot: true, text: effectiveModelText, displayText, attachments });
          return;
        }
        if (binding.targetKind === "project" && binding.botId) {
          await this.replyViaProjectDirect({ binding, botId: binding.botId, policy: null, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, ...(threadId ? { threadId } : {}), messageId, isGroup: true, mentionedBot: true, text: effectiveModelText, displayText, attachments });
          return;
        }
      }
      this.arbiter.metrics.noPermission += 1;
      if (mentionedBot) this.deps.onEvent?.("info", "feishu group mention ignored: room policy not configured", { bindingId: binding.bindingId, targetKind: binding.targetKind, roomId: chatId, isAllowedHuman });
      return;
    }
    if (!policy.enabled || policy.muted) {
      this.arbiter.metrics.noPermission += 1;
      if (mentionedBot) this.deps.onEvent?.("info", policy.muted ? "feishu group mention ignored: room muted" : "feishu group mention ignored: room policy disabled", { bindingId: binding.bindingId, roomId: chatId });
      return;
    }
    if (sender.kind === "bot" && binding.groupMsgCapability !== "include_bot") {
      this.store.updateBinding(binding.bindingId, { groupMsgCapability: "include_bot", bumpVersion: false });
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
    if (!this.loopGuard.checkSelfFilter(binding, sender, senderBinding?.bindingId).allowed) return;
    if (sender.kind === "unknown") return;

    if (sender.kind === "bot") {
      await this.dispatcher.handleNativeBotGroupEvent({
        recipientBinding: binding, recipientPolicy: policy, senderBinding,
        roomId: chatId, threadId, rootId, messageId, text: effectiveModelText, mentionedBot,
      });
      return;
    }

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

    if (this.deps.isSocialThreadTakenOver?.({ assistantId, bindingId: binding.bindingId, roomId: chatId, externalThreadId: threadId })) {
      recordConfiguredInbound();
      return;
    }

    const mentionedOpenIds = new Set(mentions.map((m) => m.openId).filter((id): id is string => Boolean(id)));
    if (shouldDeferToMentionedDirectSibling({ store: this.store, authDomain: binding.authDomain, roomId: chatId, mentionedOpenIds, selfMentioned: mentionedBot })) {
      return;
    }

    if ((policy.scenario === "quiet_observer" || !policy.pureLlmEnabled || !binding.pureLlmReplyEnabled) && !mentionedBot) {
      this.arbiter.metrics.noPermission += 1;
      return;
    }
    if (!this.loopGuard.checkRateAndBudget(binding, policy, chatId, { now: receivedAt }).allowed) {
      this.arbiter.metrics.budgetExhausted += 1;
      return;
    }

    // Pure ACP mode (no standalone HTTP arbiter LLM): still serve direct authorized `@mention` on main & project assistants.
    if (mentionedBot && isAllowedHuman && sender.openId && !this.deps.resolveArbiterLlm()) {
      if (binding.targetKind === "main" && this.deps.onAskMainGroupMention) {
        await this.replyViaMainAssistant({ ask: this.deps.onAskMainGroupMention, binding, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, ...(threadId ? { threadId } : {}), messageId, isGroup: true, mentionedBot: true, text: effectiveModelText, displayText, attachments });
        return;
      }
      if (binding.targetKind === "project" && binding.botId) {
        await this.replyViaProjectDirect({ binding, botId: binding.botId, policy, ctx, senderOpenId: sender.openId, isOwner: isVerifiedOwner, chatId, ...(threadId ? { threadId } : {}), messageId, isGroup: true, mentionedBot: true, text: effectiveModelText, displayText, attachments });
        return;
      }
    }

    recordConfiguredInbound();

    const expectedEligible = this.store.listActiveRoomBindings(binding.authDomain, chatId).filter(
      (p) => (p.policy.scenario !== "quiet_observer" && p.policy.pureLlmEnabled && p.binding.pureLlmReplyEnabled) ||
        Boolean(p.binding.botOpenId && mentionedOpenIds.has(p.binding.botOpenId)),
    ).length;

    this.arbiter.submitGroupMessage({
      authDomain: binding.authDomain, roomId: chatId, ...(threadId ? { threadId } : {}),
      ...(rootId ? { rootId } : {}), ...(parentId ? { parentId } : {}), messageId,
      senderKind: sender.kind, senderId: sender.senderId, senderLabel, text: effectiveModelText, mentions,
      candidate: this.buildCandidateCard(binding, policy, mentionedBot),
      expectedEligibleCount: Math.max(1, expectedEligible), receivedAt,
      onResolved: ({ decisionId, decision, candidatesByBindingId }) =>
        this.dispatcher.executeArbitratedDecision({
          decisionId, decision, candidatesByBindingId, authDomain: binding.authDomain,
          roomId: chatId, threadId, rootId, messageId, senderId: sender.senderId, senderLabel, text: effectiveModelText,
        }),
    });
  }

  private async replyViaProjectDirect(input: {
    binding: FeishuBindingRecord; botId: string; policy: FeishuRoomPolicyRecord | null; ctx: FeishuBridgeInterceptContext;
    senderOpenId: string; isOwner: boolean; chatId: string; threadId?: string; messageId: string; isGroup: boolean;
    mentionedBot: boolean; text: string; displayText?: string; attachments?: SocialPhoneMessageAttachment[];
  }): Promise<void> {
    await dispatchProjectDirectFeishuReply({
      deps: this.deps, store: this.store, binding: input.binding, botId: input.botId, policy: input.policy,
      chatId: input.chatId, messageId: input.messageId, isGroup: input.isGroup, nowMs: this.now(),
      isMessageRecalled: () => this.isBindingMessageRecalled(input.binding, input.chatId, input.messageId),
      executeStage2: (synthPolicy) => this.arbiter.executeIsolatedStage2({
        speaker: this.buildCandidateCard(input.binding, synthPolicy, input.mentionedBot), consultants: [], peersForHandoff: [],
        roomId: input.chatId, threadId: input.threadId, messageId: input.messageId, senderKind: "human",
        senderLabel: input.isOwner ? "主人" : `群成员(${input.senderOpenId})`, text: input.text,
      }),
      sendDirect: (ask) => this.replyViaMainAssistant({ ...input, ask }),
    });
  }

  private async replyViaMainAssistant(input: {
    ask: (req: FeishuBridgeInboundRequest) => Promise<string>;
    binding: FeishuBindingRecord; ctx: FeishuBridgeInterceptContext; senderOpenId: string; isOwner: boolean;
    chatId: string; threadId?: string; messageId: string; isGroup: boolean; mentionedBot: boolean;
    text: string; displayText?: string; attachments?: SocialPhoneMessageAttachment[];
  }): Promise<void> {
    await sendFeishuDirectReply({
      ...input,
      preSendCheck: () => isDirectFeishuSendAllowed({
        store: this.store, binding: input.binding, roomId: input.chatId, threadId: input.threadId,
        isMessageRecalled: () => this.isBindingMessageRecalled(input.binding, input.chatId, input.messageId),
        isSocialThreadTakenOver: this.deps.isSocialThreadTakenOver,
      }),
      onEvent: this.deps.onEvent,
    });
  }

  private resolveSenderBinding(authDomain: string, sender: DecodedFeishuSender): FeishuBindingRecord | null {
    return resolveFeishuSenderBinding(this.store, authDomain, sender);
  }

  private buildCandidateCard(binding: FeishuBindingRecord, policy: FeishuRoomPolicyRecord, mentionedDirectly: boolean): ArbiterCandidatePublicCard {
    return buildFeishuCandidateCard(this.deps, binding, policy, mentionedDirectly);
  }
}
