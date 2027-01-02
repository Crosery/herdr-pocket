/**
 * Fail-closed server-side outbound delivery guards for `SocialPhoneService`:
 * 1. Prevents Feishu group topic replies from falling back to the parent group when
 *    `replyToMessageId` is omitted, unverified, or missing a persisted topic anchor.
 * 2. Rejects outbound replies/approvals targeting revoked Feishu bindings or disabled/removed connectors.
 */
import {
  isSocialPhoneChannel,
  type AssistantConnectorConfig,
  type SocialPhoneApproval,
  type SocialPhoneChannel,
  type SocialPhoneDeliveryState,
  type SocialPhoneMessage,
  type SocialPhoneThread,
} from "@herdr-pocket/protocol";
import { buildFeishuReplyUuid, settleFeishuApprovalProgressCard } from "./feishuProgressCard.ts";
import type { FeishuScenarioCoordinator } from "./feishuScenario.ts";
import { SocialPhoneStore, SocialPhoneStoreError } from "./socialPhoneStore.ts";

export interface SocialPhoneBridgeAdapter {
  sendOutbound: (opts: {
    text: string;
    threadId?: string;
    expectedExternalThreadId?: string;
    replyToMessageId?: string;
    replyInThread?: boolean;
    uuid?: string;
    chatType?: "dm" | "group" | "thread" | "system";
    connectorId?: string;
    humanConfirmed?: boolean;
    media?: ReadonlyArray<{ kind: string; mimeType?: string; bytes?: Buffer | Uint8Array; label?: string }>;
  }) => Promise<{ ok: boolean; externalMessageId?: string; unverified?: boolean; sentChunks?: number; totalChunks?: number; error?: string }>;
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

export function inferConnectorChannel(conn: AssistantConnectorConfig): SocialPhoneChannel | null {
  const ep = (conn.endpoint ?? "").toLowerCase();
  if (conn.kind === "wecom" || ep.startsWith("wecom://")) return "wecom";
  if (conn.kind === "dingtalk" || ep.startsWith("dingtalk://")) return "dingtalk";
  if (conn.kind === "feishu") return "feishu";
  if (conn.kind === "wechat") return "wechat";
  if (conn.kind === "qq" || ep.startsWith("qq://")) return "qq";
  return isSocialPhoneChannel(conn.kind) ? conn.kind : null;
}

/** Returns true when `thread` represents a Feishu group sub-topic rather than DM or main group timeline. */
export function isFeishuTopicThread(thread: Pick<SocialPhoneThread, "channel" | "chatType" | "roomId" | "externalThreadId">): boolean {
  if (thread.channel !== "feishu") return false;
  const extTid = thread.externalThreadId?.trim() ?? "";
  return thread.chatType === "thread" || Boolean(extTid && extTid !== thread.roomId.trim());
}

/**
 * Resolves and validates the Feishu reply anchor for `thread`:
 * - Explicit `requestedReplyTo` on a topic thread MUST belong to `thread.id` (`400` otherwise).
 * - Omitted `requestedReplyTo` on a topic thread resolves the latest verified inbound topic anchor (`409` if none).
 */
export function resolveFeishuTopicReplyTarget(
  store: SocialPhoneStore,
  thread: SocialPhoneThread,
  requestedReplyTo?: string,
): { replyToMessageId?: string; replyInThread: boolean; expectedExternalThreadId?: string } {
  const reqId = requestedReplyTo?.trim() || "";
  if (!isFeishuTopicThread(thread)) {
    if (thread.channel === "feishu" && reqId && !store.hasExternalMessageInThread(thread.id,reqId)) {
      throw new SocialPhoneStoreError(400,"bad_request","原消息不属于当前会话，拒绝跨会话回复");
    }
    return { ...(reqId ? { replyToMessageId: reqId } : {}), replyInThread: false };
  }
  const expectedExternalThreadId = thread.externalThreadId?.trim() || undefined;
  if (reqId) {
    if (!store.hasExternalMessageInThread(thread.id, reqId)) {
      throw new SocialPhoneStoreError(
        400,
        "bad_request",
        "指定的回复锚点不属于当前飞书话题，已拒绝发送以防串发到父群",
      );
    }
    return { replyToMessageId: reqId, replyInThread: true, ...(expectedExternalThreadId ? { expectedExternalThreadId } : {}) };
  }
  const anchor = store.resolveLatestExternalMessageAnchor(thread.id);
  if (!anchor) {
    throw new SocialPhoneStoreError(
      409,
      "conflict",
      "当前飞书话题缺少可验证的消息锚点，已拒绝发送以防误发到父群",
    );
  }
  return { replyToMessageId: anchor, replyInThread: true, ...(expectedExternalThreadId ? { expectedExternalThreadId } : {}) };
}

/**
 * Fail-closed server-side check ensuring the target binding & connector are still active
 * (not revoked, disabled, or deleted) before any manual reply or approval dispatch.
 */
export function assertActiveSocialOutboundBinding(input: {
  thread: SocialPhoneThread;
  bindingIdOverride?: string;
  connectorId?: string;
  scenario?: FeishuScenarioCoordinator;
  connectors: readonly AssistantConnectorConfig[];
}): string | undefined {
  const { thread, bindingIdOverride, connectorId, scenario, connectors } = input;
  const bid = bindingIdOverride ?? thread.bindingId;
  if (thread.channel === "feishu" && scenario) {
    const binding =
      (bid && bid !== "default" ? scenario.store.getBinding(bid) : null) ??
      (connectorId ? scenario.store.getBindingByConnector(connectorId) : null);
    if ((bid && bid !== "default" && !binding) || (binding && (binding.status !== "active"
      || (binding.targetKind === "project" ? !binding.botId || binding.botId === "main" || thread.assistantId !== binding.botId : thread.assistantId !== "main")
      || (connectorId && binding.connectorId !== connectorId)))) {
      throw new SocialPhoneStoreError(409, "conflict", "该飞书绑定已撤销或停用，已拒绝发送");
    }
  }
  if (connectorId && connectors.length > 0) {
    const conn = connectors.find((c) => c.id === connectorId);
    if (!conn || conn.enabled === false || inferConnectorChannel(conn) !== thread.channel) {
      throw new SocialPhoneStoreError(409, "conflict", "该渠道绑定已停用或移除，已拒绝发送");
    }
  }
  return connectorId;
}

/** Run inside the approval CAS before moving to "sending". A rejected stale anchor must not lock the ticket. */
export function checkedApprovalTarget(input: {
  approval: SocialPhoneApproval;
  store: SocialPhoneStore;
  thread: SocialPhoneThread;
  connectorId?: string;
  scenario?: FeishuScenarioCoordinator;
  connectors: readonly AssistantConnectorConfig[];
}) {
  const {approval,store,thread,scenario} = input;
  if (approval.bindingId !== thread.bindingId || approval.roomId !== thread.roomId || approval.channel !== thread.channel
    || approval.assistantId !== thread.assistantId) throw new SocialPhoneStoreError(409,"conflict","审批与原始会话不匹配");
  const connectorId = assertActiveSocialOutboundBinding({...input,bindingIdOverride:approval.bindingId});
  const topic = isFeishuTopicThread(thread);
  const requested = approval.targetMessageId?.trim() || undefined;
  const topicTarget = topic ? resolveFeishuTopicReplyTarget(store, thread, requested) : null;
  const anchor = topicTarget ? topicTarget.replyToMessageId : requested;
  if (anchor) {
    if (store.isMessageRecalled({channel:thread.channel,bindingId:thread.bindingId,connectorId,roomId:thread.roomId,externalMessageId:anchor})
      || (thread.channel === "feishu" && scenario?.isMessageRecalled(thread.bindingId,thread.roomId,anchor))) {
      throw new SocialPhoneStoreError(410,"conflict","原消息已撤回，该待确认回复已失效，已拒绝发送");
    }
    if (thread.channel === "feishu" && !topic && approval.source !== "feishu_pending" && !store.hasExternalMessageInThread(thread.id,anchor)) {
      throw new SocialPhoneStoreError(409,"conflict","原消息不属于该会话");
    }
  }
  return {
    threadId: thread.roomId, chatType: thread.chatType, humanConfirmed: true,
    ...(topic ? { replyInThread: true } : {}),
    ...(topicTarget?.expectedExternalThreadId ? { expectedExternalThreadId: topicTarget.expectedExternalThreadId } : {}),
    ...(connectorId ? { connectorId } : {}), ...(anchor ? { replyToMessageId: anchor } : {}),
    ...(thread.channel === "feishu" ? { uuid: buildFeishuReplyUuid("approval", approval.bindingId, approval.approvalId, String(approval.version)) } : {}),
  };
}

/** Updates a Feishu "等待主人确认" progress card in-place once an approval reaches a terminal outcome. */
export async function settleFeishuApprovalCard(input: {
  approval: SocialPhoneApproval;
  outcome: "sent" | "rejected" | "unverified";
  scenario?: FeishuScenarioCoordinator;
  connectorId?: string;
  assistantName?: string;
}): Promise<void> {
  const { approval, outcome, scenario } = input;
  if (approval.channel !== "feishu" || !scenario) return;
  const pending = scenario.store.getPendingApproval(approval.approvalId);
  const cardMessageId = pending?.progressCardMessageId?.trim();
  if (!cardMessageId) return;
  const binding = scenario.store.getBinding(approval.bindingId);
  if (!binding || binding.status !== "active") return;
  if (approval.targetMessageId && scenario.isMessageRecalled(approval.bindingId, approval.roomId, approval.targetMessageId)) return;
  const api = scenario.getApiClientForConnector?.(input.connectorId || binding.connectorId) ?? null;
  if (!api) return;
  await settleFeishuApprovalProgressCard({ api, cardMessageId, assistantName: input.assistantName || binding.feishuName, outcome });
}
