import { PhoneTurnTracker, isReservedPhoneBinding, phoneConsultGrant, validateBridgeIdentity } from "./phoneIdentity.ts";
import type { PhoneThreadFilter } from "./socialPhonePages.ts";
import { SocialPhoneAvatarEnricher } from "./socialPhoneAvatarEnrich.ts";
/**
 * Real Backend Coordinator for the isolated Assistant External IM Phone ("助理的手机").
 *
 * Composes `SocialPhoneStore` (isolated SQLite tables), live channel bridge adapters
 * (`feishu`, `wechat`, `qq`, `dingtalk`, `wecom`), `FeishuScenarioCoordinator` bindings &
 * pending approvals, real main + project assistant identities, and live `social_phone_event`
 * WebSocket broadcasts to connected viewers.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  SOCIAL_PHONE_ACTIVITY_WINDOW,
  SOCIAL_PHONE_PROTOCOL_VERSION,
  maskFeishuAppId,
  socialPhoneChannelLabel,
  type AssistantConnectorConfig,
  type AssistantItem,
  type ServerFrame,
  type SocialPhoneAccount,
  type SocialPhoneActivityEvent,
  type SocialPhoneActivityPhase,
  type SocialPhoneAssistantIdentity,
  type SocialPhoneChannel,
  type SocialPhoneDeliveryState,
  type SocialPhoneStateResponse,
  type SocialPhoneThread,
} from "@herdr-pocket/protocol";
import { awaitBridgeReceipt } from "./bridgeReplySemantics.ts";
import type { Store } from "../store.ts";
import type { BridgeInput, ChannelAssistant, InboundChannelMessage } from "./channelAssistant.ts";
import type { FeishuScenarioCoordinator } from "./feishuScenario.ts";
import { ChannelContextBoundarySeam } from "./channelContextBoundary.ts";
import {
  SocialPhoneStore,
  SocialPhoneStoreError,
  type SocialPhonePromotionRecord,
} from "./socialPhoneStore.ts";
import {
  assertActiveSocialOutboundBinding,
  inferConnectorChannel,
  checkedApprovalTarget,
  resolveFeishuTopicReplyTarget,
  settleFeishuApprovalCard,
  type SocialPhoneApprovalOutcome,
  type SocialPhoneBridgeAdapter,
  type SocialPhoneDeliveryOutcome,
} from "./socialPhoneOutboundGuard.ts";

export type { SocialPhoneApprovalOutcome, SocialPhoneBridgeAdapter, SocialPhoneDeliveryOutcome };

export const SOCIAL_PHONE_DEFAULT_DELIVERY_TIMEOUT_MS = 12_000;
const MAX_RECENT_ACTIVITY_EVENTS = 64;
const MAX_PROMOTE_EXCERPT_CHARS = 2_000;

export interface SocialPhoneServiceDeps {
  db: DatabaseSync | Store;
  getAssistant: () => ChannelAssistant;
  getMainAssistantName: () => string;
  getEnrichedConnectors: () => AssistantConnectorConfig[];
  pairedOwnerId?: (channel: SocialPhoneChannel, connectorId: string) => string | undefined;
  getFeishuScenario?: () => FeishuScenarioCoordinator | undefined;
  getBridges: () => Partial<Record<SocialPhoneChannel, SocialPhoneBridgeAdapter | undefined>>;
  toViewers: (frame: ServerFrame) => void;
  deliveryTimeoutMs?: number;
  /** Relay bridges own a single-use delivery handle. A draft without that handle is not sent. */
  requireDelivery?: boolean;
  onEvent?: (ev: { kind: string; level: "info" | "warn" | "error"; msg: string; data?: Record<string, unknown> }) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class SocialPhoneService {
  readonly store: SocialPhoneStore;
  readonly turns = new PhoneTurnTracker();
  readonly avatars: SocialPhoneAvatarEnricher;
  private readonly contextBoundary: ChannelContextBoundarySeam;
  private readonly deps: SocialPhoneServiceDeps;
  private readonly now: () => number;
  private readonly defaultDeliveryTimeoutMs: number;
  private readonly recentActivity: SocialPhoneActivityEvent[] = [];
  private readonly opSeq = new Map<string, number>();
  private readonly inFlightExternalKeys = new Set<string>();

  constructor(deps: SocialPhoneServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.defaultDeliveryTimeoutMs = deps.deliveryTimeoutMs ?? SOCIAL_PHONE_DEFAULT_DELIVERY_TIMEOUT_MS;
    this.store = new SocialPhoneStore(deps.db, { now: this.now });
    this.avatars = new SocialPhoneAvatarEnricher({ fetchImpl: deps.fetchImpl, now: this.now });
    this.contextBoundary = new ChannelContextBoundarySeam({ threadReader: this.store });
  }

  /** Emits a monotonic `social_phone_event` WS frame to all connected viewers. */
  emitActivity(input: {
    turnId?: string;
    settled?: boolean;
    opId?: string;
    assistantId?: string;
    channel: SocialPhoneChannel;
    threadId: string;
    phase: SocialPhoneActivityPhase;
    targetLabel: string;
    detail?: string;
  }): SocialPhoneActivityEvent {
    const opId = input.opId?.trim() || `spop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const seq = (this.opSeq.get(opId) ?? 0) + 1;
    this.opSeq.set(opId, seq);
    if (this.opSeq.size > SOCIAL_PHONE_ACTIVITY_WINDOW) {
      const oldest = this.opSeq.keys().next().value;
      if (oldest) this.opSeq.delete(oldest);
    }
    const event: SocialPhoneActivityEvent = {
      opId,
      ...(input.turnId ? {turnId:input.turnId} : {}),
      ...(input.settled ? {settled:true} : {}),
      seq,
      assistantId: (input.assistantId ?? "main").trim() || "main",
      channel: input.channel,
      threadId: input.threadId,
      phase: input.phase,
      targetLabel: input.targetLabel.trim().slice(0, 80) || socialPhoneChannelLabel(input.channel),
      ...(input.detail?.trim() ? { detail: input.detail.trim().slice(0, 140) } : {}),
      ts: this.now(),
    };
    this.recentActivity.push(event);
    if (this.recentActivity.length > MAX_RECENT_ACTIVITY_EVENTS) {
      this.recentActivity.splice(0, this.recentActivity.length - MAX_RECENT_ACTIVITY_EVENTS);
    }
    this.deps.toViewers({ type: "social_phone_event", event });
    return event;
  }

  /** Records an inbound bridge event and executes assistant auto-reply unless the thread is taken over. */
  async handleBridgeInbound(input: BridgeInput): Promise<string> {
    const assistant = this.deps.getAssistant();
    const bindingId = this.resolveFeishuBindingId(input.channel, input.connectorId, input.bindingId) ?? input.connectorId ?? "default";
    const assistantId = input.assistantId ?? this.resolveAssistantIdForBinding(input.channel, bindingId);
    const scenario = this.deps.getFeishuScenario?.();
    if (!validateBridgeIdentity(input, assistantId, bindingId, scenario)) return "";
    const consult = phoneConsultGrant(input, assistantId, bindingId, scenario);
    const chatType = input.chatType ?? (input.origin.chatType === "group" || input.origin.chatType === "thread" ? input.origin.chatType : "dm");
    const targetLabel = input.title?.trim() || input.senderName?.trim() || `${socialPhoneChannelLabel(input.channel)}${chatType === "dm" ? "私聊" : "群聊"}`;
    const opId = `spop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    const inboxText = input.displayText ?? input.text ?? "";
    const hasContent = Boolean(inboxText.trim() || input.text?.trim() || input.attachments?.length);
    const isSourceRecalled = () =>
      Boolean(
        input.externalMessageId?.trim() &&
          this.store.isMessageRecalled({
            channel: input.channel, bindingId, connectorId: input.connectorId,
            roomId: input.roomId, externalMessageId: input.externalMessageId.trim(),
          }),
      );
    let threadId = input.roomId;
    let recordedInboundId: string | undefined;
    let inFlightKey: string | undefined;
    if (hasContent) {
      const extKey = input.externalMessageId?.trim()
        ? JSON.stringify([assistantId,bindingId,input.channel,input.roomId,input.externalThreadId,input.externalMessageId.trim()])
        : undefined;
      if (extKey && this.inFlightExternalKeys.has(extKey)) return "";
      const recorded = this.store.recordMessage({
        assistantId, bindingId, connectorId: input.connectorId, channel: input.channel,
        roomId: input.roomId, externalThreadId: input.externalThreadId, chatType, title: targetLabel,
        ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
        senderKind: "external", senderId: input.senderId,
        senderName: input.senderName?.trim() || (input.senderRole === "owner" ? "主人" : "联系人"),
        ...(input.senderAvatarUrl ? { senderAvatarUrl: input.senderAvatarUrl } : {}),
        text: inboxText, attachments: input.attachments, externalMessageId: input.externalMessageId,
        inboundPending: true,
      });
      if (recorded.deduplicated || isSourceRecalled()) return "";
      threadId = recorded.thread.id;
      recordedInboundId = recorded.message.id;
      if (extKey) { inFlightKey = extKey; this.inFlightExternalKeys.add(extKey); }
      this.scheduleAvatarBackfill([recorded.thread]);
    } else if (isSourceRecalled()) {
      return "";
    }

    const lease = this.turns.begin({threadId,channel:input.channel,bindingId,roomId:input.roomId,externalMessageId:input.externalMessageId});
    const startedAt = this.now();
    const traceId = input.traceId?.trim() || `tr_sp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const turnId = input.externalMessageId ? JSON.stringify([threadId, input.externalMessageId]) : opId;
    const emitDelivery = (level: "info" | "warn" | "error", outcome: string, extra?: Record<string, unknown>) => {
      this.deps.onEvent?.({
        kind: "social.delivery", level, msg: `social ${input.channel} ${outcome}`,
        data: { traceId, channel: input.channel, chatType, assistantId, bindingId, threadId, ms: Math.max(0, this.now() - startedAt), outcome, ...extra },
      });
    };
    const settle = () => this.emitActivity({ opId, turnId, assistantId, channel: input.channel, threadId, phase: "reading", targetLabel, settled: true });
    const markInboundDone = () => { if (recordedInboundId) this.store.setInboundProcessingState(recordedInboundId, "done"); };
    const markInboundFailed = (err: unknown) => {
      if (recordedInboundId) this.store.setInboundProcessingState(recordedInboundId, "failed", err instanceof Error ? err.message : String(err));
    };

    try {
      this.emitActivity({
        opId, turnId, assistantId, channel: input.channel, threadId, phase: "reading", targetLabel,
        detail: input.text?.trim().slice(0, 60) || (input.attachments?.length ? "[图片消息]" : undefined),
      });
      const isTakenOver = () => lease.signal.aborted ||
        this.store.isThreadTakenOver({ threadId, assistantId, bindingId, channel: input.channel, roomId: input.roomId, externalThreadId: input.externalThreadId });
      // Persistent per-thread owner takeover pauses assistant auto-reply cleanly.
      if (isTakenOver() || (assistantId !== "main" && !input.askOverride)) { markInboundDone(); settle(); emitDelivery("info", "suppressed", { reason: isTakenOver() ? "taken_over" : "non_main_without_override" }); return ""; }

      this.emitActivity({ opId, turnId, assistantId, channel: input.channel, threadId, phase: "drafting", targetLabel });
      const priorPartitionContext = !input.askOverride
        ? this.contextBoundary.prepareInboundContext({
            assistantId, bindingId, channel: input.channel, roomId: input.roomId, externalThreadId: input.externalThreadId,
            chatType, senderRole: input.senderRole, senderId: input.senderId, senderName: input.senderName,
            connectorId: input.connectorId, socialPhoneThreadId: threadId,
            excludeMessageId: recordedInboundId, excludeExternalMessageId: input.externalMessageId,
          })
        : undefined;
      const ingestPayload: InboundChannelMessage = {
        text: input.text ?? "", origin: input.origin, senderRole: input.senderRole, isMentioned: input.isMentioned,
        ...(input.bypassSideJudge ? { bypassSideJudge: true } : {}),
        ...(input.inboundImages?.length ? { inboundImages: input.inboundImages } : {}),
      };
      Object.defineProperty(ingestPayload, "traceId", { value: traceId });
      if (priorPartitionContext) {
        Object.defineProperties(ingestPayload, {
          priorPartitionContext: {value: priorPartitionContext},
          phoneActive: {value: () => !isTakenOver() && !isSourceRecalled()},
          phoneConsultAllowed: {value: consult}, phoneSignal:{value:lease.signal},
        });
      }
      const rawReply = input.askOverride
        ? await input.askOverride().catch((error) => {
            markInboundFailed(error);
            emitDelivery("error", "generation_failed", { errorCode: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120) });
            this.emitActivity({ opId, turnId, assistantId, channel: input.channel, threadId, phase: "failed", targetLabel });
            throw error;
          })
        : (await assistant.ingestChannelMessage(ingestPayload).catch((error) => {
            markInboundFailed(error);
            emitDelivery("error", "generation_failed", { errorCode: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120) });
            this.emitActivity({ opId, turnId, assistantId, channel: input.channel, threadId, phase: "failed", targetLabel });
            throw error;
          })).reply;

      // Re-verify takeover & source recall AFTER async generation so either aborts outbound send!
      if (isTakenOver() || isSourceRecalled()) { markInboundDone(); settle(); emitDelivery("info", "suppressed", { reason: isTakenOver() ? "taken_over" : "recalled" }); return ""; }
      const reply = rawReply?.trim() ?? "";
      if (!reply) { markInboundDone(); settle(); emitDelivery("warn", "empty_reply", { reason: "empty_reply" }); return ""; }

      this.emitActivity({ opId, turnId, assistantId, channel: input.channel, threadId, phase: "sending", targetLabel, detail: reply.slice(0, 60) });
      // Fence a crash after the provider accepts but before we can persist its receipt.
      if (recordedInboundId) this.store.setInboundProcessingState(recordedInboundId, "unverified");
      const delivery = input.deliverReply
        ? await awaitBridgeReceipt(input.channel, this.defaultDeliveryTimeoutMs, active =>
            input.deliverReply!(reply, () => active() && !isTakenOver() && !isSourceRecalled()))
        : {ok: !this.deps.requireDelivery, error: "missing_bridge_delivery"};
      if (delivery.suppressed) { markInboundDone(); settle(); emitDelivery("info", "suppressed", { reason: "delivery_suppressed" }); return ""; }
      if (!delivery.ok) {
        if (recordedInboundId) this.store.setInboundProcessingState(recordedInboundId, delivery.unverified ? "unverified" : "delivery_failed", delivery.error);
        emitDelivery(delivery.unverified ? "warn" : "error", delivery.unverified ? "unverified" : "delivery_failed", { ...(delivery.error ? { errorCode: delivery.error.slice(0, 120) } : {}) });
        this.emitActivity({
          opId, turnId, assistantId, channel: input.channel, threadId,
          phase: delivery.unverified ? "unverified" : "failed", targetLabel, detail: delivery.error?.slice(0, 60),
        });
        return "";
      }
      const externalReplyId = delivery.externalMessageId;
      markInboundDone();
      this.store.recordMessage({
        threadId, assistantId, bindingId, connectorId: input.connectorId, channel: input.channel,
        roomId: input.roomId, externalThreadId: input.externalThreadId, chatType, title: targetLabel,
        senderKind: "assistant", senderName: this.resolveAssistantName(assistantId), text: reply,
        ...(externalReplyId ? { externalMessageId: externalReplyId } : {}),
        replyToMessageId: input.externalMessageId, deliveryState: "sent", statusTag: "自动回复",
      });
      emitDelivery("info", "sent", { ...(externalReplyId ? { externalMessageId: externalReplyId } : {}) });
      this.emitActivity({ opId, turnId, assistantId, channel: input.channel, threadId, phase: "sent", targetLabel, detail: reply.slice(0, 60) });
      return reply;
    } finally {
      lease.release();
      if (inFlightKey) this.inFlightExternalKeys.delete(inFlightKey);
    }
  }

  /** Persists a scoped channel recall tombstone, redacts phone display content, and invalidates pending approvals. */
  handleChannelMessageRecalled(input: {
    channel: SocialPhoneChannel;
    bindingId?: string;
    connectorId?: string;
    roomId: string;
    externalMessageId: string;
    recallType?: string;
    recalledAt?: number;
  }): { affectedThreadIds: string[]; invalidatedApprovalIds: string[] } {
    const bindingId = this.resolveFeishuBindingId(input.channel, input.connectorId, input.bindingId) ?? input.connectorId ?? "default";
    this.turns.recall({...input,bindingId});
    return this.store.recordRecalledMessage({ ...input, bindingId });
  }

  /** Syncs a newly created Feishu pending approval immediately and pushes a `pending_approval` WS frame. */
  onFeishuEscalation(info: { bindingId: string; roomId: string; messageId: string; reason: string; draftText?: string; approvalId?: string }): void {
    this.syncFeishuApprovals();
    const approval = info.approvalId ? this.store.getApproval(info.approvalId) : null;
    this.emitActivity({
      assistantId: approval?.assistantId ?? this.resolveAssistantIdForBinding("feishu", info.bindingId),
      channel: "feishu",
      threadId: approval?.threadId ?? info.roomId,
      phase: "pending_approval",
      targetLabel: approval?.identityLine || "飞书群待确认",
      detail: info.reason,
    });
  }

  getState(filter?: PhoneThreadFilter): SocialPhoneStateResponse {
    this.syncFeishuApprovals();
    const assistant = this.deps.getAssistant();
    const connectors = this.deps.getEnrichedConnectors();
    const connectorById = new Map(connectors.map((c) => [c.id, c] as const));
    const bindings = this.deps.getFeishuScenario?.()?.store.listBindings({includeRevoked:true}) ?? [];
    const reserved = new Set(bindings.filter(isReservedPhoneBinding).map(b => b.bindingId));

    const accounts: SocialPhoneAccount[] = [];
    const seenFeishuConnectors = new Set<string>();

    for (const b of bindings) {
      seenFeishuConnectors.add(b.connectorId);
      if (b.status === "revoked" || reserved.has(b.bindingId)) continue;
      const conn = connectorById.get(b.connectorId);
      const assistantId = b.targetKind === "project" && b.botId ? b.botId : "main";
      accounts.push({
        id: b.bindingId,
        assistantId,
        bindingId: b.bindingId,
        connectorId: b.connectorId,
        channel: "feishu",
        channelLabel: socialPhoneChannelLabel("feishu"),
        botName: b.feishuName || conn?.botName || conn?.label || "飞书助理",
        ...(b.feishuAvatarUrl ? { avatarUrl: b.feishuAvatarUrl } : {}),
        ...(b.appId ? { appIdMasked: maskFeishuAppId(b.appId) } : {}),
        liveState: conn?.liveState ?? (b.status === "active" ? "connected" : "connecting"),
        ownerPaired: conn?.ownerPaired,
        enabled: conn ? conn.enabled !== false : b.status === "active",
        scenario: b.defaultScenario,
        updatedAt: b.updatedAt,
      });
    }

    for (const conn of connectors) {
      const ch = inferConnectorChannel(conn);
      if (!ch) continue;
      if (ch === "feishu" && seenFeishuConnectors.has(conn.id)) continue;
      accounts.push({
        id: conn.id,
        assistantId: "main",
        connectorId: conn.id,
        channel: ch,
        channelLabel: socialPhoneChannelLabel(ch),
        botName: conn.botName || conn.label || `${socialPhoneChannelLabel(ch)}助理`,
        liveState: conn.liveState ?? (conn.enabled === false ? "paused" : "connecting"),
        ownerPaired: conn.ownerPaired,
        enabled: conn.enabled !== false,
        updatedAt: this.now(),
      });
    }

    const mainSettings = assistant.settings();
    const mainAccounts = accounts.filter((a) => a.assistantId === "main");
    const assistants: SocialPhoneAssistantIdentity[] = [
      {
        id: "main",
        kind: "main",
        name: mainSettings.customName || this.deps.getMainAssistantName() || "Atmamis 助理",
        roleLabel: "主助理",
        ...(mainSettings.avatarId ? { avatarId: mainSettings.avatarId } : {}),
        generation: 1,
        connectedChannels: [...new Set(mainAccounts.filter((a) => a.enabled).map((a) => a.channel))],
        accounts: mainAccounts,
      },
    ];

    for (const bot of assistant.projectBots.store.listBots()) {
      if (bot.projectId.toLowerCase() === "main") continue;
      const botAccounts = accounts.filter((a) => a.assistantId === bot.projectId);
      const genUid = assistant.projectBots.store.collaboration.generation(bot.projectId) ?? undefined;
      const feishuAvatar = botAccounts.find((a) => a.avatarUrl)?.avatarUrl;
      assistants.push({
        id: bot.projectId,
        kind: "project",
        name: bot.name,
        roleLabel: bot.specialty?.trim() || bot.roleKind?.trim() || "项目协作助理",
        ...(feishuAvatar ? { avatarUrl: feishuAvatar } : {}),
        ...(bot.avatarId ? { avatarId: bot.avatarId } : {}),
        ...(bot.color ? { color: bot.color } : {}),
        generation: 1,
        ...(genUid ? { generationUid: genUid } : {}),
        connectedChannels: [...new Set(botAccounts.filter((a) => a.enabled).map((a) => a.channel))],
        accounts: botAccounts,
      });
    }

    const scope = reserved.size ? { ...filter, excludedFeishuBindings: [...reserved] } : filter;
    const rooms = this.store.listThreads(scope);
    const nextThreadPages = this.store.nextThreadPages(rooms, scope).filter(p => assistants.some(a => a.id === p.assistantId));
    const threads = rooms.filter(t => t.channel !== "feishu" || !reserved.has(t.bindingId));
    const approvals = this.store.listApprovals({ assistantId: filter?.assistantId, channel: filter?.channel })
      .filter(a => a.channel !== "feishu" || !reserved.has(a.bindingId));
    const onlineChannels = new Set(
      accounts.filter((a) => a.enabled && a.liveState === "connected").map((a) => a.channel),
    );

    this.scheduleAvatarBackfill(threads);
    return this.avatars.decorateState({
      ok: true,
      version: SOCIAL_PHONE_PROTOCOL_VERSION,
      assistants,
      accounts,
      threads,
      ...(nextThreadPages.length ? { nextThreadPages } : {}),
      approvals,
      recentActivity: this.recentActivity.filter(ev => (!filter?.assistantId || ev.assistantId === filter.assistantId)
        && (!filter?.channel || ev.channel === filter.channel)).map(ev=>({...ev,isReplay:true})),
      onlineChannelCount: onlineChannels.size,
      generatedAt: this.now(),
    });
  }

  /** Triggers non-blocking Feishu avatar/title backfill for newly recorded threads. */
  triggerAvatarBackfill(threads: readonly SocialPhoneThread[]): void {
    const scenario = this.deps.getFeishuScenario?.();
    if (!scenario) return;
    this.avatars.scheduleBackfill({ store: this.store, scenario, getUserAccessToken: (cid) => scenario.resolveUserAccessTokenForConnector(cid) }, threads);
  }

  private decorateSingleThread(thread: SocialPhoneThread): SocialPhoneThread {
    const rawAccountAvatar =
      thread.channel === "feishu"
        ? this.deps.getFeishuScenario?.()?.store.getBinding(thread.bindingId)?.feishuAvatarUrl
        : undefined;
    return this.avatars.decorateThread(thread, undefined, rawAccountAvatar);
  }

  private scheduleAvatarBackfill(threads: readonly SocialPhoneThread[]): void { this.triggerAvatarBackfill(threads); }

  pairedOwnerId(account:SocialPhoneAccount) {
    return this.deps.pairedOwnerId?.(account.channel,account.connectorId);
  }

  appAccountActive(account:SocialPhoneAccount, thread?:SocialPhoneThread) {
    const conn = this.deps.getEnrichedConnectors().find(c => c.id === account.connectorId);
    if (account.assistantId !== "main" || !conn?.enabled || conn.liveState !== "connected"
      || conn.ownerPaired === false || inferConnectorChannel(conn) !== account.channel) return false;
    if (thread && (thread.assistantId !== "main" || thread.bindingId !== account.id || thread.connectorId !== conn.id)) return false;
    if (account.channel !== "feishu") return true;
    const store = this.deps.getFeishuScenario?.()?.store;
    const binding = store?.getBinding(account.id);
    if (!store || !binding || binding.status !== "active" || binding.targetKind !== "main" || binding.connectorId !== conn.id) return false;
    if (!thread) return true;
    const policy = store.getRoomPolicy(account.id, thread.roomId);
    return !store.isKillSwitched(account.id,thread.roomId).disabled && (!policy || policy.enabled && !policy.muted);
  }

  private scopedThread(threadId: string) {
    const thread = this.store.getThread(threadId);
    if (thread?.channel === "feishu" && isReservedPhoneBinding(this.deps.getFeishuScenario?.()?.store.getBinding(thread.bindingId))) {
      throw new SocialPhoneStoreError(409, "conflict", "历史项目身份与主助理冲突，已隔离该会话");
    }
    return thread;
  }

  /** Sends a REAL owner reply through the bound channel adapter; `takeOver` defaults to true for API compatibility and may be set false for one-off replies without muting auto-reply. */
  async replyToThread(input: {
    threadId: string;
    text: string;
    replyToMessageId?: string;
    takeOver?: boolean;
    actor?: string;
    timeoutMs?: number;
  }): Promise<SocialPhoneDeliveryOutcome> {
    const clean = input.text.trim();
    if (!clean) throw new SocialPhoneStoreError(400, "bad_request", "回复内容不能为空");
    const thread = this.scopedThread(input.threadId);
    if (!thread) throw new SocialPhoneStoreError(404, "not_found", "未找到该外部会话");

    const opId = `spop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const actor = input.actor?.trim() || "你";
    const connectorId = assertActiveSocialOutboundBinding({
      thread,
      connectorId: this.resolveConnectorIdForThread(thread),
      scenario: this.deps.getFeishuScenario?.(),
      connectors: this.deps.getEnrichedConnectors(),
    });
    const shouldTakeOver = input.takeOver !== false;
    const replyTarget = resolveFeishuTopicReplyTarget(this.store, thread, input.replyToMessageId);
    if (shouldTakeOver) this.turns.takeover(thread.id);
    this.emitActivity({
      opId, assistantId: thread.assistantId, channel: thread.channel, threadId: thread.id,
      phase: "sending", targetLabel: thread.title, detail: clean.slice(0, 60),
    });
    const delivery = await this.dispatchRealSend(
      thread.channel,
      {
        text: clean,
        threadId: thread.roomId,
        ...(replyTarget.expectedExternalThreadId ? { expectedExternalThreadId: replyTarget.expectedExternalThreadId } : {}),
        ...(replyTarget.replyToMessageId ? { replyToMessageId: replyTarget.replyToMessageId } : {}),
        ...(replyTarget.replyInThread ? { replyInThread: true } : {}),
        chatType: thread.chatType,
        ...(connectorId ? { connectorId } : {}),
        humanConfirmed: true,
      },
      input.timeoutMs ?? this.defaultDeliveryTimeoutMs,
    );

    if (delivery.deliveryState === "failed") {
      this.emitActivity({ opId, assistantId: thread.assistantId, channel: thread.channel, threadId: thread.id, phase: "failed", targetLabel: thread.title, detail: delivery.error });
      return { ok: false, deliveryState: "failed", error: delivery.error ?? `${thread.channel}_send_failed`, thread: this.decorateSingleThread(thread) };
    }
    const statusTag = delivery.deliveryState === "unverified" ? "发送结果待确认" : "你代发";
    const recorded = this.store.recordMessage({
      threadId: thread.id, assistantId: thread.assistantId, bindingId: thread.bindingId, connectorId,
      channel: thread.channel, roomId: thread.roomId, externalThreadId: thread.externalThreadId,
      chatType: thread.chatType, title: thread.title, senderKind: "owner_takeover", senderName: actor, text: clean,
      externalMessageId: delivery.externalMessageId,
      replyToMessageId: replyTarget.replyToMessageId,
      deliveryState: delivery.deliveryState,
      deliveryError: delivery.error,
      statusTag,
      setTakenOver: shouldTakeOver,
      ...(shouldTakeOver ? { takenOverBy: actor } : {}),
    });

    this.emitActivity({
      opId,
      turnId: JSON.stringify([thread.id, recorded.message.externalMessageId || recorded.message.id]),
      assistantId: thread.assistantId, channel: thread.channel, threadId: thread.id,
      phase: delivery.deliveryState, targetLabel: thread.title,
      detail: delivery.deliveryState === "unverified" ? "发送超时，结果待确认" : clean.slice(0, 60),
    });

    return {
      ok: delivery.deliveryState === "sent",
      deliveryState: delivery.deliveryState,
      ...(delivery.error ? { error: delivery.error } : {}),
      ...(delivery.externalMessageId ? { externalMessageId: delivery.externalMessageId } : {}),
      thread: this.decorateSingleThread(recorded.thread),
      message: recorded.message,
    };
  }

  setTakeover(threadId: string, takenOver?: boolean, actor = "owner"): SocialPhoneThread {
    this.scopedThread(threadId);
    const next = this.store.setTakeover(threadId, takenOver, actor);
    if (next.takenOver) this.turns.takeover(threadId);
    return this.decorateSingleThread(next);
  }

  markThreadRead(threadId: string, visibleMessageIds: readonly string[] = []): SocialPhoneThread {
    this.scopedThread(threadId);
    return this.decorateSingleThread(this.store.markThreadRead(threadId, visibleMessageIds));
  }

  earlierMessages(threadId: string, before: string, assistantId: string, generationUid?: string): SocialPhoneThread {
    const thread = this.scopedThread(threadId);
    if (!before || !thread || thread.assistantId !== assistantId) {
      throw new SocialPhoneStoreError(404, "not_found", "未找到该外部会话");
    }
    const state = this.getState({ assistantId, limit: 1, summary: true });
    const owner = state.assistants.filter(a => a.id === assistantId);
    const account = state.accounts.filter(a => a.assistantId === assistantId && a.channel === thread.channel &&
      (a.bindingId || a.id) === thread.bindingId && (!thread.connectorId || a.connectorId === thread.connectorId));
    if (owner.length !== 1 || account.length !== 1 || (assistantId !== "main" &&
      (!generationUid || owner[0]?.generationUid !== generationUid || account[0]?.ownerPaired === false))) {
      throw new SocialPhoneStoreError(409, "conflict", "手机归属已变更，请刷新后重新打开");
    }
    return this.decorateSingleThread(this.store.getThread(threadId, undefined, before)!);
  }

  /** Idempotently resolves a pending approval with atomic CAS single-send guarantee via REAL channel delivery. */
  async resolveApproval(input: {
    approvalId: string;
    action: "approve" | "edit_and_send" | "reject";
    text?: string;
    expectedVersion?: number;
    actor?: string;
    timeoutMs?: number;
  }): Promise<SocialPhoneApprovalOutcome> {
    this.syncFeishuApprovals();
    const actor = input.actor?.trim() || "owner";
    const pending = this.store.getApproval(input.approvalId);
    if (pending) this.scopedThread(pending.threadId);
    let target: ReturnType<typeof checkedApprovalTarget> | undefined;
    const claim = this.store.claimApprovalForResolution({
      approvalId: input.approvalId,
      action: input.action,
      expectedVersion: input.expectedVersion,
      actor,
      finalText: input.text,
      beforeSend:approval => {
        const thread = this.scopedThread(approval.threadId);
        if (!thread) throw new SocialPhoneStoreError(404,"not_found","未找到审批对应的会话");
        target = checkedApprovalTarget({
          approval, thread, store:this.store, scenario:this.deps.getFeishuScenario?.(),
          connectorId:this.resolveConnectorIdForThread(thread, approval.bindingId), connectors:this.deps.getEnrichedConnectors(),
        });
      },
    });

    const thread = this.store.getThread(claim.approval.threadId);
    if (!thread) throw new SocialPhoneStoreError(404, "not_found", "未找到审批对应的会话");

    if (!claim.claimed) {
      const unverified = claim.approval.resolved === "unverified" || claim.approval.deliveryState === "unverified";
      return {
        ok: !unverified,
        idempotent: true,
        deliveryState: claim.approval.deliveryState,
        ...(unverified ? { error: "delivery_unverified" } : {}),
        approval: claim.approval,
        thread: this.decorateSingleThread(thread),
      };
    }

    if (input.action === "reject") {
      await settleFeishuApprovalCard({ approval: claim.approval, outcome: "rejected", scenario: this.deps.getFeishuScenario?.(), connectorId: this.resolveConnectorIdForThread(thread, claim.approval.bindingId), assistantName: this.resolveAssistantName(claim.approval.assistantId) });
      return { ok: true, approval: claim.approval, thread: this.decorateSingleThread(thread) };
    }

    const textToSend = (claim.approval.finalText ?? claim.approval.draftText).trim();
    const opId = `spop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.emitActivity({
      opId,
      assistantId: claim.approval.assistantId,
      channel: claim.approval.channel,
      threadId: thread.id,
      phase: "sending",
      targetLabel: thread.title,
      detail: textToSend.slice(0, 60),
    });

    if (!target) throw new SocialPhoneStoreError(409,"conflict","没有可核实的回复目标");
    this.turns.takeover(thread.id);
    const delivery = await this.dispatchRealSend(
      claim.approval.channel, { text:textToSend, ...target },
      input.timeoutMs ?? this.defaultDeliveryTimeoutMs,
    );

    const finalized = this.store.finalizeApprovalDelivery({
      approvalId: input.approvalId,
      action: input.action,
      deliveryState: delivery.deliveryState,
      externalMessageId: delivery.externalMessageId,
      error: delivery.error,
      actor,
    });
    if (delivery.deliveryState !== "failed") {
      await settleFeishuApprovalCard({ approval: finalized.approval, outcome: delivery.deliveryState, scenario: this.deps.getFeishuScenario?.(), connectorId: this.resolveConnectorIdForThread(finalized.thread, finalized.approval.bindingId), assistantName: this.resolveAssistantName(finalized.approval.assistantId) });
    }

    this.emitActivity({
      opId,
      assistantId: claim.approval.assistantId,
      channel: claim.approval.channel,
      threadId: thread.id,
      phase: delivery.deliveryState,
      targetLabel: thread.title,
      detail: delivery.error ?? textToSend.slice(0, 60),
    });

    return {
      ok: delivery.deliveryState === "sent",
      deliveryState: delivery.deliveryState,
      ...(delivery.error ? { error: delivery.error } : {}),
      approval: finalized.approval,
      thread: this.decorateSingleThread(finalized.thread),
      ...(finalized.message ? { message: finalized.message } : {}),
    };
  }

  /** Explicitly appends ONLY the owner-confirmed excerpt to main assistant chat (never leaks full isolated history). */
  promoteThreadToMainChat(input: {
    threadId: string;
    confirmed: boolean;
    excerpt?: string;
    messageIds?: string[];
    note?: string;
    actor?: string;
  }): { item: AssistantItem; promotion: SocialPhonePromotionRecord; thread: SocialPhoneThread } {
    if (input.confirmed !== true) {
      throw new SocialPhoneStoreError(400, "bad_request", "带到主对话前必须由主人明确确认（confirmed=true）");
    }
    const thread = this.scopedThread(input.threadId);
    if (!thread) throw new SocialPhoneStoreError(404, "not_found", "未找到该外部会话");

    let excerpt = (input.excerpt ?? "").trim();
    if (!excerpt && Array.isArray(input.messageIds) && input.messageIds.length > 0) {
      const want = new Set(input.messageIds);
      excerpt = thread.messages
        .filter((m) => want.has(m.id))
        .map((m) => `${m.senderName}: ${m.text || (m.attachments?.length ? "[图片]" : "")}`)
        .join("\n")
        .trim();
    }
    excerpt = excerpt.slice(0, MAX_PROMOTE_EXCERPT_CHARS);
    if (!excerpt) {
      throw new SocialPhoneStoreError(400, "bad_request", "必须指定要带到主对话的摘录内容");
    }

    const actor = input.actor?.trim() || "owner";
    const item = this.deps.getAssistant().appendPromotedSocialExcerpt({
      threadId: thread.id,
      channelLabel: thread.channelLabel,
      title: thread.title,
      excerpt,
      note: input.note,
      actor,
    });
    const promotion = this.store.recordPromotion({
      threadId: thread.id,
      assistantItemId: item.id,
      excerpt,
      promotedBy: actor,
    });
    return { item, promotion, thread: this.decorateSingleThread(thread) };
  }

  private async dispatchRealSend(
    channel: SocialPhoneChannel,
    opts: Parameters<SocialPhoneBridgeAdapter["sendOutbound"]>[0],
    timeoutMs: number,
  ): Promise<{ deliveryState: SocialPhoneDeliveryState; externalMessageId?: string; error?: string }> {
    const adapter = this.deps.getBridges()[channel];
    if (!adapter) return { deliveryState: "failed", error: `${channel}_adapter_unavailable` };
    const receipt = await awaitBridgeReceipt(channel, Math.max(50, Math.min(timeoutMs, 60_000)), () => adapter.sendOutbound(opts));
    return { deliveryState: receipt.ok ? "sent" : receipt.unverified ? "unverified" : "failed", externalMessageId: receipt.externalMessageId, error: receipt.error };
  }

  private syncFeishuApprovals(): void {
    const scenario = this.deps.getFeishuScenario?.();
    this.store.syncFeishuPendingApprovals((bindingId) => {
      const b = scenario?.store.getBinding(bindingId);
      if (!b || isReservedPhoneBinding(b)) return null;
      return { assistantId: b.targetKind === "project" && b.botId ? b.botId : "main", connectorId: b.connectorId, botName: b.feishuName };
    });
  }

  private resolveFeishuBindingId(channel: SocialPhoneChannel, connectorId?: string, explicit?: string): string | undefined {
    if (explicit?.trim()) return explicit.trim();
    return channel === "feishu" && connectorId ? this.deps.getFeishuScenario?.()?.store.getBindingByConnector(connectorId)?.bindingId : undefined;
  }

  private resolveAssistantIdForBinding(channel: SocialPhoneChannel, bindingId: string): string {
    if (channel !== "feishu") return "main";
    const b = this.deps.getFeishuScenario?.()?.store.getBinding(bindingId);
    return b && b.targetKind === "project" && b.botId ? b.botId : "main";
  }

  private resolveAssistantName(assistantId: string): string {
    const assistant = this.deps.getAssistant();
    if (assistantId !== "main") { const bot = assistant.projectBots.store.getBot(assistantId); if (bot?.name) return bot.name; }
    return assistant.settings().customName || this.deps.getMainAssistantName() || "助理";
  }

  private resolveConnectorIdForThread(thread: SocialPhoneThread, bindingId?: string): string | undefined {
    if (thread.connectorId) return thread.connectorId;
    return thread.channel === "feishu" ? this.deps.getFeishuScenario?.()?.store.getBinding(bindingId ?? thread.bindingId)?.connectorId : undefined;
  }
}
