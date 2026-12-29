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
  isSocialPhoneChannel,
  maskFeishuAppId,
  socialPhoneChannelLabel,
  type AssistantConnectorConfig,
  type AssistantItem,
  type AssistantOrigin,
  type ServerFrame,
  type SocialPhoneAccount,
  type SocialPhoneActivityEvent,
  type SocialPhoneActivityPhase,
  type SocialPhoneApproval,
  type SocialPhoneAssistantIdentity,
  type SocialPhoneChannel,
  type SocialPhoneDeliveryState,
  type SocialPhoneMessage,
  type SocialPhoneMessageAttachment,
  type SocialPhoneStateResponse,
  type SocialPhoneThread,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import type { Assistant } from "./assistant.ts";
import type { FeishuScenarioCoordinator } from "./feishuScenario.ts";
import {
  SocialPhoneStore,
  SocialPhoneStoreError,
  type SocialPhonePromotionRecord,
} from "./socialPhoneStore.ts";

export const SOCIAL_PHONE_DEFAULT_DELIVERY_TIMEOUT_MS = 12_000;
const MAX_RECENT_ACTIVITY_EVENTS = 64;
const MAX_PROMOTE_EXCERPT_CHARS = 2_000;

export interface SocialPhoneBridgeAdapter {
  sendOutbound: (opts: {
    text: string;
    threadId?: string;
    replyToMessageId?: string;
    chatType?: "dm" | "group" | "thread" | "system";
    connectorId?: string;
    humanConfirmed?: boolean;
  }) => Promise<{ ok: boolean; externalMessageId?: string; error?: string }>;
}

export interface SocialPhoneServiceDeps {
  db: DatabaseSync | Store;
  getAssistant: () => Assistant;
  getMainAssistantName: () => string;
  getEnrichedConnectors: () => AssistantConnectorConfig[];
  getFeishuScenario?: () => FeishuScenarioCoordinator | undefined;
  getBridges: () => Partial<Record<SocialPhoneChannel, SocialPhoneBridgeAdapter | undefined>>;
  toViewers: (frame: ServerFrame) => void;
  deliveryTimeoutMs?: number;
  now?: () => number;
}

export interface SocialPhoneDeliveryOutcome {
  ok: boolean;
  deliveryState: SocialPhoneDeliveryState;
  error?: string;
  externalMessageId?: string;
  thread: SocialPhoneThread;
  message?: SocialPhoneMessage;
}

export interface SocialPhoneApprovalOutcome {
  ok: boolean;
  idempotent?: boolean;
  deliveryState?: SocialPhoneDeliveryState;
  error?: string;
  approval: SocialPhoneApproval;
  thread: SocialPhoneThread;
  message?: SocialPhoneMessage;
}

function inferConnectorChannel(conn: AssistantConnectorConfig): SocialPhoneChannel | null {
  const ep = (conn.endpoint ?? "").toLowerCase();
  if (conn.kind === "wecom" || ep.startsWith("wecom://")) return "wecom";
  if (conn.kind === "dingtalk" || ep.startsWith("dingtalk://")) return "dingtalk";
  if (conn.kind === "feishu") return "feishu";
  if (conn.kind === "wechat") return "wechat";
  if (conn.kind === "qq" || ep.startsWith("qq://")) return "qq";
  return isSocialPhoneChannel(conn.kind) ? conn.kind : null;
}

export class SocialPhoneService {
  readonly store: SocialPhoneStore;
  private readonly deps: SocialPhoneServiceDeps;
  private readonly now: () => number;
  private readonly defaultDeliveryTimeoutMs: number;
  private readonly recentActivity: SocialPhoneActivityEvent[] = [];
  private readonly opSeq = new Map<string, number>();

  constructor(deps: SocialPhoneServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.defaultDeliveryTimeoutMs = deps.deliveryTimeoutMs ?? SOCIAL_PHONE_DEFAULT_DELIVERY_TIMEOUT_MS;
    this.store = new SocialPhoneStore(deps.db, { now: this.now });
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
  async handleBridgeInbound(input: {
    channel: SocialPhoneChannel;
    connectorId?: string;
    bindingId?: string;
    assistantId?: string;
    roomId: string;
    externalThreadId?: string;
    chatType?: "group" | "dm" | "thread";
    title?: string;
    senderId?: string;
    senderName?: string;
    senderRole: "owner" | "external";
    text?: string;
    attachments?: SocialPhoneMessageAttachment[];
    externalMessageId?: string;
    origin: AssistantOrigin;
    isMentioned?: boolean;
  }): Promise<string> {
    const assistant = this.deps.getAssistant();
    const bindingId = this.resolveFeishuBindingId(input.channel, input.connectorId, input.bindingId) ?? input.connectorId ?? "default";
    const assistantId = input.assistantId ?? this.resolveAssistantIdForBinding(input.channel, bindingId);
    const chatType = input.chatType ?? (input.origin.chatType === "group" || input.origin.chatType === "thread" ? input.origin.chatType : "dm");
    const targetLabel = input.title?.trim() || input.senderName?.trim() || `${socialPhoneChannelLabel(input.channel)}${chatType === "dm" ? "私聊" : "群聊"}`;
    const opId = `spop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    const hasContent = Boolean(input.text?.trim() || input.attachments?.length);
    let threadId = input.roomId;
    if (hasContent) {
      const recorded = this.store.recordMessage({
        assistantId,
        bindingId,
        connectorId: input.connectorId,
        channel: input.channel,
        roomId: input.roomId,
        externalThreadId: input.externalThreadId,
        chatType,
        title: targetLabel,
        senderKind: "external",
        senderId: input.senderId,
        senderName: input.senderName?.trim() || (input.senderRole === "owner" ? "主人" : "联系人"),
        text: input.text ?? "",
        attachments: input.attachments,
        externalMessageId: input.externalMessageId,
      });
      // A bridge retry must not start a second turn, wake viewers, or send the reply twice.
      if (recorded.deduplicated) return "";
      threadId = recorded.thread.id;
    }

    const turnId = input.externalMessageId ? JSON.stringify([threadId,input.externalMessageId]) : opId;
    const settle = () => this.emitActivity({opId, turnId, assistantId, channel:input.channel, threadId, phase:"reading",targetLabel,settled:true});
    this.emitActivity({
      opId, turnId,
      assistantId,
      channel: input.channel,
      threadId,
      phase: "reading",
      targetLabel,
      detail: input.text?.trim().slice(0, 60) || (input.attachments?.length ? "[图片消息]" : undefined),
    });

    // Persistent per-thread owner takeover pauses assistant auto-reply cleanly.
    if (this.store.isThreadTakenOver({ threadId, assistantId, bindingId, channel: input.channel, roomId: input.roomId, externalThreadId: input.externalThreadId })) {
      settle(); return "";
    }

    this.emitActivity({ opId, turnId, assistantId, channel: input.channel, threadId, phase: "drafting", targetLabel });
    const res = await assistant.ingestChannelMessage({
      text: input.text ?? "",
      origin: input.origin,
      senderRole: input.senderRole,
      isMentioned: input.isMentioned,
    }).catch(error => {
      this.emitActivity({opId,turnId,assistantId,channel:input.channel,threadId,phase:"failed",targetLabel});
      throw error;
    });
    const reply = res.reply?.trim() ?? "";
    if (!reply) { settle(); return ""; }

    this.emitActivity({ opId, turnId, assistantId, channel: input.channel, threadId, phase: "sending", targetLabel, detail: reply.slice(0, 60) });
    this.store.recordMessage({
      threadId,
      assistantId,
      bindingId,
      connectorId: input.connectorId,
      channel: input.channel,
      roomId: input.roomId,
      externalThreadId: input.externalThreadId,
      chatType,
      title: targetLabel,
      senderKind: "assistant",
      senderName: this.resolveAssistantName(assistantId),
      text: reply,
      replyToMessageId: input.externalMessageId,
      deliveryState: "sent",
      statusTag: "自动回复",
    });
    this.emitActivity({ opId, turnId, assistantId, channel: input.channel, threadId, phase: "sent", targetLabel, detail: reply.slice(0, 60) });
    return reply;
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

  getState(filter?: { assistantId?: string; channel?: SocialPhoneChannel; limit?: number }): SocialPhoneStateResponse {
    this.syncFeishuApprovals();
    const assistant = this.deps.getAssistant();
    const connectors = this.deps.getEnrichedConnectors();
    const connectorById = new Map(connectors.map((c) => [c.id, c] as const));
    const bindings = this.deps.getFeishuScenario?.()?.store.listBindings() ?? [];

    const accounts: SocialPhoneAccount[] = [];
    const seenFeishuConnectors = new Set<string>();

    for (const b of bindings) {
      if (b.status === "revoked") continue;
      seenFeishuConnectors.add(b.connectorId);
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
        name: mainSettings.customName || this.deps.getMainAssistantName() || "Herdr Pocket 助理",
        roleLabel: "主助理",
        ...(mainSettings.avatarId ? { avatarId: mainSettings.avatarId } : {}),
        generation: 1,
        connectedChannels: [...new Set(mainAccounts.filter((a) => a.enabled).map((a) => a.channel))],
        accounts: mainAccounts,
      },
    ];

    for (const bot of assistant.projectBots.store.listBots()) {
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

    const threads = this.store.listThreads(filter);
    const approvals = this.store.listApprovals({ assistantId: filter?.assistantId, channel: filter?.channel });
    const onlineChannels = new Set(
      accounts.filter((a) => a.enabled && a.liveState === "connected").map((a) => a.channel),
    );

    return {
      ok: true,
      version: SOCIAL_PHONE_PROTOCOL_VERSION,
      assistants,
      accounts,
      threads,
      approvals,
      recentActivity: this.recentActivity.map(ev=>({...ev,isReplay:true})),
      onlineChannelCount: onlineChannels.size,
      generatedAt: this.now(),
    };
  }

  /** Sends a REAL owner reply through the bound channel adapter, setting takeover=true and reporting honest receipts. */
  async replyToThread(input: {
    threadId: string;
    text: string;
    replyToMessageId?: string;
    actor?: string;
    timeoutMs?: number;
  }): Promise<SocialPhoneDeliveryOutcome> {
    const clean = input.text.trim();
    if (!clean) throw new SocialPhoneStoreError(400, "bad_request", "回复内容不能为空");
    const thread = this.store.getThread(input.threadId);
    if (!thread) throw new SocialPhoneStoreError(404, "not_found", "未找到该外部会话");

    const opId = `spop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const actor = input.actor?.trim() || "你";
    this.emitActivity({
      opId,
      assistantId: thread.assistantId,
      channel: thread.channel,
      threadId: thread.id,
      phase: "sending",
      targetLabel: thread.title,
      detail: clean.slice(0, 60),
    });

    const connectorId = this.resolveConnectorIdForThread(thread);
    const delivery = await this.dispatchRealSend(
      thread.channel,
      {
        text: clean,
        threadId: thread.roomId,
        replyToMessageId: input.replyToMessageId,
        chatType: thread.chatType,
        ...(connectorId ? { connectorId } : {}),
        humanConfirmed: true,
      },
      input.timeoutMs ?? this.defaultDeliveryTimeoutMs,
    );

    if (delivery.deliveryState === "failed") {
      this.emitActivity({
        opId,
        assistantId: thread.assistantId,
        channel: thread.channel,
        threadId: thread.id,
        phase: "failed",
        targetLabel: thread.title,
        detail: delivery.error,
      });
      return {
        ok: false,
        deliveryState: "failed",
        error: delivery.error ?? `${thread.channel}_send_failed`,
        thread,
      };
    }

    const statusTag = delivery.deliveryState === "unverified" ? "发送结果待确认" : "你代发";
    const recorded = this.store.recordMessage({
      threadId: thread.id,
      assistantId: thread.assistantId,
      bindingId: thread.bindingId,
      connectorId,
      channel: thread.channel,
      roomId: thread.roomId,
      externalThreadId: thread.externalThreadId,
      chatType: thread.chatType,
      title: thread.title,
      senderKind: "owner_takeover",
      senderName: actor,
      text: clean,
      externalMessageId: delivery.externalMessageId,
      replyToMessageId: input.replyToMessageId,
      deliveryState: delivery.deliveryState,
      deliveryError: delivery.error,
      statusTag,
      setTakenOver: true,
      takenOverBy: actor,
    });

    this.emitActivity({
      opId,
      assistantId: thread.assistantId,
      channel: thread.channel,
      threadId: thread.id,
      phase: delivery.deliveryState,
      targetLabel: thread.title,
      detail: delivery.deliveryState === "unverified" ? "发送超时，结果待确认" : clean.slice(0, 60),
    });

    return {
      ok: delivery.deliveryState === "sent",
      deliveryState: delivery.deliveryState,
      ...(delivery.error ? { error: delivery.error } : {}),
      ...(delivery.externalMessageId ? { externalMessageId: delivery.externalMessageId } : {}),
      thread: recorded.thread,
      message: recorded.message,
    };
  }

  setTakeover(threadId: string, takenOver?: boolean, actor = "owner"): SocialPhoneThread {
    return this.store.setTakeover(threadId, takenOver, actor);
  }

  markThreadRead(threadId: string): SocialPhoneThread {
    return this.store.markThreadRead(threadId);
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
    const claim = this.store.claimApprovalForResolution({
      approvalId: input.approvalId,
      action: input.action,
      expectedVersion: input.expectedVersion,
      actor,
      finalText: input.text,
    });

    const thread = this.store.getThread(claim.approval.threadId);
    if (!thread) throw new SocialPhoneStoreError(404, "not_found", "未找到审批对应的会话");

    if (!claim.claimed) {
      return {
        ok: true,
        idempotent: true,
        deliveryState: claim.approval.deliveryState,
        approval: claim.approval,
        thread,
      };
    }

    if (input.action === "reject") {
      return { ok: true, approval: claim.approval, thread };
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

    const connectorId = this.resolveConnectorIdForThread(thread, claim.approval.bindingId);
    const delivery = await this.dispatchRealSend(
      claim.approval.channel,
      {
        text: textToSend,
        threadId: claim.approval.roomId,
        replyToMessageId: claim.approval.targetMessageId,
        chatType: thread.chatType,
        ...(connectorId ? { connectorId } : {}),
        humanConfirmed: true,
      },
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
      thread: finalized.thread,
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
    const thread = this.store.getThread(input.threadId);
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
    return { item, promotion, thread };
  }

  private async dispatchRealSend(
    channel: SocialPhoneChannel,
    opts: Parameters<SocialPhoneBridgeAdapter["sendOutbound"]>[0],
    timeoutMs: number,
  ): Promise<{ deliveryState: SocialPhoneDeliveryState; externalMessageId?: string; error?: string }> {
    const adapter = this.deps.getBridges()[channel];
    if (!adapter) {
      return { deliveryState: "failed", error: `${channel}_adapter_unavailable` };
    }
    const safeTimeout = Math.max(50, Math.min(timeoutMs, 60_000));
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const outcome = await Promise.race([
        adapter.sendOutbound(opts).then((res) => ({ kind: "settled" as const, res })),
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), safeTimeout);
          timer.unref?.();
        }),
      ]);
      if (outcome.kind === "timeout") {
        return { deliveryState: "unverified", error: "delivery_timeout_unverified" };
      }
      if (outcome.res.ok) {
        return {
          deliveryState: "sent",
          ...(outcome.res.externalMessageId ? { externalMessageId: outcome.res.externalMessageId } : {}),
        };
      }
      return { deliveryState: "failed", error: outcome.res.error || `${channel}_send_rejected` };
    } catch (err) {
      return {
        deliveryState: "failed",
        error: err instanceof Error ? err.message : String(err || `${channel}_send_error`),
      };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private syncFeishuApprovals(): void {
    const scenario = this.deps.getFeishuScenario?.();
    this.store.syncFeishuPendingApprovals((bindingId) => {
      const b = scenario?.store.getBinding(bindingId);
      if (!b) return null;
      return {
        assistantId: b.targetKind === "project" && b.botId ? b.botId : "main",
        connectorId: b.connectorId,
        botName: b.feishuName,
      };
    });
  }

  private resolveFeishuBindingId(channel: SocialPhoneChannel, connectorId?: string, explicit?: string): string | undefined {
    if (explicit?.trim()) return explicit.trim();
    if (channel !== "feishu" || !connectorId) return undefined;
    return this.deps.getFeishuScenario?.()?.store.getBindingByConnector(connectorId)?.bindingId;
  }

  private resolveAssistantIdForBinding(channel: SocialPhoneChannel, bindingId: string): string {
    if (channel !== "feishu") return "main";
    const b = this.deps.getFeishuScenario?.()?.store.getBinding(bindingId);
    return b && b.targetKind === "project" && b.botId ? b.botId : "main";
  }

  private resolveAssistantName(assistantId: string): string {
    const assistant = this.deps.getAssistant();
    if (assistantId !== "main") {
      const bot = assistant.projectBots.store.getBot(assistantId);
      if (bot?.name) return bot.name;
    }
    return assistant.settings().customName || this.deps.getMainAssistantName() || "助理";
  }

  private resolveConnectorIdForThread(thread: SocialPhoneThread, bindingId?: string): string | undefined {
    if (thread.connectorId) return thread.connectorId;
    if (thread.channel === "feishu") {
      const bid = bindingId ?? thread.bindingId;
      const b = this.deps.getFeishuScenario?.()?.store.getBinding(bid);
      if (b?.connectorId) return b.connectorId;
    }
    return undefined;
  }
}
