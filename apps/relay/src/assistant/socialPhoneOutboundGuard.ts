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
import type { FeishuScenarioCoordinator } from "./feishuScenario.ts";
import { SocialPhoneStore, SocialPhoneStoreError } from "./socialPhoneStore.ts";

export interface SocialPhoneBridgeAdapter {
  sendOutbound: (opts: {
    text: string;
    threadId?: string;
    replyToMessageId?: string;
    replyInThread?: boolean;
    chatType?: "dm" | "group" | "thread" | "system";
    connectorId?: string;
    humanConfirmed?: boolean;
  }) => Promise<{ ok: boolean; externalMessageId?: string; error?: string }>;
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
): { replyToMessageId?: string; replyInThread: boolean } {
  const reqId = requestedReplyTo?.trim() || "";
  if (!isFeishuTopicThread(thread)) {
    return { ...(reqId ? { replyToMessageId: reqId } : {}), replyInThread: false };
  }
  if (reqId) {
    if (!store.hasExternalMessageInThread(thread.id, reqId)) {
      throw new SocialPhoneStoreError(
        400,
        "bad_request",
        "指定的回复锚点不属于当前飞书话题，已拒绝发送以防串发到父群",
      );
    }
    return { replyToMessageId: reqId, replyInThread: true };
  }
  const anchor = store.resolveLatestExternalMessageAnchor(thread.id);
  if (!anchor) {
    throw new SocialPhoneStoreError(
      409,
      "conflict",
      "当前飞书话题缺少可验证的消息锚点，已拒绝发送以防误发到父群",
    );
  }
  return { replyToMessageId: anchor, replyInThread: true };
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
    if ((bid && bid !== "default" && !binding) || (binding && binding.status !== "active")) {
      throw new SocialPhoneStoreError(409, "conflict", "该飞书绑定已撤销或停用，已拒绝发送");
    }
  }
  if (connectorId && connectors.length > 0) {
    const conn = connectors.find((c) => c.id === connectorId);
    if (!conn || conn.enabled === false) {
      throw new SocialPhoneStoreError(409, "conflict", "该渠道绑定已停用或移除，已拒绝发送");
    }
  }
  return connectorId;
}
