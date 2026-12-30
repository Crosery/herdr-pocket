/**
 * Direct-reply & group-invite helpers extracted from `feishuScenario.ts` to keep
 * `feishuScenario.ts` cohesive and well below the 800-line file-size cap.
 */
import { createHash } from "node:crypto";
import type { FeishuChannelRegion, SocialPhoneMessageAttachment } from "@herdr-pocket/protocol";
import type { FeishuConnectorSecret } from "./configstore.ts";
import {
  FeishuBindingStoreError,
  type FeishuBindingRecord,
  type FeishuBindingStore,
  type FeishuRoomPolicyRecord,
} from "./feishuBindingStore.ts";
import {
  FEISHU_THINKING_EMOJI,
  splitFeishuReplyChunks,
  type FeishuBridgeInboundRequest,
  type FeishuBridgeInterceptContext,
  type FeishuBridgeManager,
} from "./feishuBridge.ts";
import type { ArbiterCandidatePublicCard, ArbiterModelCapabilityDescriptor } from "./feishuReplyArbiter.ts";
import type { DecodedFeishuSender } from "./feishuGroupContext.ts";
import type { Llm } from "./llm.ts";
import type { SocialProvisioner } from "./socialProvision.ts";
export { parseFeishuInboundContent, type ParsedFeishuInboundContent } from "./feishuRecallAndContent.ts";
export { decodeFeishuRecalledEvent } from "./feishuRecallLedger.ts";

export interface FeishuProjectBotSummary {
  projectId: string;
  name: string;
  avatarId?: string;
  roleKind?: string;
  specialty?: string;
  skills?: string[];
  enabled?: boolean;
  dailyTurnLimit?: number;
}

export interface FeishuScenarioCoordinatorDeps {
  store: FeishuBindingStore;
  feishuBridge: FeishuBridgeManager;
  socialProvisioner: SocialProvisioner;
  getConnectorSecret: (connectorId: string) => FeishuConnectorSecret | null;
  saveConnectorSecret: (connectorId: string, secret: FeishuConnectorSecret, actor: string) => void;
  listConfiguredFeishuConnectors?: () => Array<{
    id: string;
    label?: string;
    botName?: string;
    region?: FeishuChannelRegion;
    enabled: boolean;
  }>;
  getMainAssistantInfo: () => { name: string; avatarId?: string };
  updateMainAssistantName: (name: string, actor: string) => void;
  getProjectBot: (botId: string) => FeishuProjectBotSummary | null;
  getProjectBotGenerationUid: (botId: string) => string | null;
  updateProjectBotName: (botId: string, name: string) => void;
  resolveArbiterLlm: () => Llm | null;
  resolveExecutorLlm?: (binding: FeishuBindingRecord) => Llm | null;
  probeModelCapability?: () => ArbiterModelCapabilityDescriptor;
  onAskMainOwnerDm?: (req: FeishuBridgeInboundRequest) => Promise<string>;
  onAskMainGroupMention?: (req: FeishuBridgeInboundRequest) => Promise<string>;
  onAskProjectDirect?: (req: FeishuBridgeInboundRequest & { binding: FeishuBindingRecord; botId: string; runIsolated: () => Promise<string> }) => Promise<string>;
  isSocialThreadTakenOver?: (scope: { assistantId: string; bindingId: string; roomId: string; externalThreadId?: string }) => boolean;
  isSocialMessageRecalled?: (scope: { bindingId: string; connectorId?: string; roomId: string; messageId: string }) => boolean;
  onSocialMessageRecalled?: (input: { bindingId: string; connectorId: string; roomId: string; externalMessageId: string; recallType?: string; recalledAt?: number }) => void;
  recordSocialInbound?: (input: {
    assistantId: string; bindingId: string; connectorId: string; roomId: string; externalThreadId?: string;
    chatType: "group" | "thread" | "dm"; senderId?: string; senderName: string; text: string;
    attachments?: SocialPhoneMessageAttachment[]; externalMessageId?: string;
  }) => void;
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
  fetchImpl?: typeof fetch;
  arbiterDeadlineMs?: number;
  arbiterCoalesceMs?: number;
  now?: () => number;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

/** Computes a deterministic idempotency UUID for direct Feishu replies (`<= 32` hex chars). */
export function buildFeishuDirectReplyUuid(bindingId: string, messageId: string, chunkIdx: number): string {
  return createHash("sha256").update(`feishu-direct:${bindingId}:${messageId}:${chunkIdx}`).digest("hex").slice(0, 32);
}

/** Sends a direct Feishu DM or `@mention` reply with valid `"OnIt"` reaction, live pre-send guard, and deterministic UUIDs. */
export async function sendFeishuDirectReply(input: {
  ask: (req: FeishuBridgeInboundRequest) => Promise<string>;
  binding: FeishuBindingRecord;
  ctx: FeishuBridgeInterceptContext;
  senderOpenId: string;
  isOwner: boolean;
  chatId: string;
  threadId?: string;
  messageId: string;
  isGroup: boolean;
  mentionedBot: boolean;
  text: string;
  displayText?: string;
  attachments?: SocialPhoneMessageAttachment[];
  preSendCheck?: () => boolean;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}): Promise<void> {
  const { ask, binding, ctx, senderOpenId, isOwner, chatId, threadId, messageId, isGroup, mentionedBot, text, displayText, attachments, preSendCheck, onEvent } = input;
  const channelLabel = binding.region === "lark" ? "Lark" : "飞书";
  let reactionId = "";
  let deliveredViaCallback = false;

  const deliverChunks = async (replyText: string): Promise<{ ok: boolean; externalMessageId?: string; error?: string; unverified?: boolean; suppressed?: boolean }> => {
    deliveredViaCallback = true;
    if (preSendCheck && !preSendCheck()) {
      return { ok: false, suppressed: true };
    }
    const chunks = splitFeishuReplyChunks(replyText.trim());
    if (chunks.length === 0) return { ok: false, suppressed: true };
    const pinThread = Boolean(threadId);
    let firstMessageId = "";
    try {
      for (let i = 0; i < chunks.length; i += 1) {
        if (preSendCheck && !preSendCheck()) {
          return { ok: false, suppressed: true };
        }
        const uuid = buildFeishuDirectReplyUuid(binding.bindingId, messageId, i);
        const res = await ctx.api.replyTextMessage(messageId, chunks[i]!, { ...(pinThread ? { replyInThread: true } : {}), uuid });
        const chunkMsgId = typeof res?.messageId === "string" ? res.messageId.trim() : "";
        if (!chunkMsgId) {
          return {
            ok: false,
            unverified: true,
            error: i === 0 ? "feishu_missing_receipt_message_id" : `feishu_chunk_${i + 1}_missing_receipt_message_id`,
          };
        }
        if (i === 0) firstMessageId = chunkMsgId;
      }
      ctx.markOutbound();
      onEvent?.("info", isGroup ? "feishu group mention replied" : "feishu dm replied", {
        bindingId: binding.bindingId, connectorId: binding.connectorId, chatId, chunks: chunks.length,
      });
      return { ok: true, externalMessageId: firstMessageId };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      onEvent?.("error", isGroup ? "feishu group mention delivery failed" : "feishu dm delivery failed", {
        bindingId: binding.bindingId, connectorId: binding.connectorId, chatId, error: errMsg,
      });
      return { ok: false, error: errMsg };
    }
  };

  try {
    reactionId = await ctx.api.addReaction(messageId, FEISHU_THINKING_EMOJI).catch(() => "");
    const reply = await ask({
      connectorId: binding.connectorId, region: binding.region, channelLabel, senderOpenId, isOwner, mentionedBot, chatId,
      ...(threadId ? { threadId } : {}), messageId, isGroup, text,
      ...(displayText !== undefined ? { displayText } : {}),
      ...(attachments?.length ? { attachments } : {}),
      deliverReply: deliverChunks,
    });
    if (!deliveredViaCallback && reply?.trim()) {
      await deliverChunks(reply);
    }
  } catch (err) {
    onEvent?.("error", isGroup ? "feishu group mention failed" : "feishu dm failed", {
      bindingId: binding.bindingId, connectorId: binding.connectorId, chatId,
      error: err instanceof Error ? err.message : String(err),
    });
    if (!deliveredViaCallback && (!preSendCheck || preSendCheck())) {
      await ctx.api.replyTextMessage(messageId, "消息收到了，但助理暂时没能回复，请稍后再试。").catch(() => {});
    }
  } finally {
    if (reactionId) void ctx.api.deleteReaction(messageId, reactionId).catch(() => {});
  }
}

/**
 * Invites active Feishu bot bindings into `chatId`, preferring an inviter whose `listChats()`
 * actually includes `chatId` instead of blindly picking the first active binding.
 */
export async function inviteFeishuBotsToGroup(deps: {
  store: FeishuBindingStore;
  feishuBridge: FeishuBridgeManager;
  chatId: string;
  bindingIds: readonly string[];
}): Promise<{ invited: string[]; failed: Array<{ bindingId: string; error: string }> }> {
  const cleanChatId = deps.chatId.trim();
  if (!cleanChatId) throw new FeishuBindingStoreError(400, "bad_request", "chatId 不能为空");
  const activeBindings = deps.store.listBindings().filter((b) => b.status === "active");
  let inviterApi: ReturnType<FeishuBridgeManager["getApiClient"]> = null;
  for (const b of activeBindings) {
    const api = deps.feishuBridge.getApiClient(b.connectorId);
    if (!api) continue;
    inviterApi ??= api;
    try {
      const chats = await api.listChats();
      if (chats.some((c) => c.chatId === cleanChatId)) {
        inviterApi = api;
        break;
      }
    } catch {
      // Fall through to probe the next active binding.
    }
  }

  const invited: string[] = [];
  const failed: Array<{ bindingId: string; error: string }> = [];
  for (const rawId of [...new Set(deps.bindingIds)]) {
    const bid = rawId.trim();
    const target = deps.store.getBinding(bid);
    if (!target || target.status !== "active") {
      failed.push({ bindingId: bid, error: "绑定不存在或已停用" });
      continue;
    }
    const api = inviterApi ?? deps.feishuBridge.getApiClient(target.connectorId);
    if (!api) {
      failed.push({ bindingId: bid, error: "无可用的飞书群邀请凭证" });
      continue;
    }
    try {
      const res = await api.addChatMembers(cleanChatId, [target.appId]);
      if (res.invalidIds.includes(target.appId)) {
        failed.push({ bindingId: bid, error: "飞书拒绝拉入该机器人（请检查应用可见范围与群成员权限）" });
      } else {
        invited.push(bid);
      }
    } catch (err) {
      failed.push({ bindingId: bid, error: err instanceof Error ? err.message : "邀请失败" });
    }
  }
  return { invited, failed };
}

/** Synthesizes a direct-reply room policy record for isolated project bot DM / explicit `@mention` execution. */
export function buildProjectDirectPolicy(
  binding: FeishuBindingRecord,
  roomId: string,
  isGroup: boolean,
  nowMs: number,
): FeishuRoomPolicyRecord {
  return {
    bindingId: binding.bindingId,
    roomId,
    scenario: isGroup ? "work_group_oncall" : "owner_dm",
    pureLlmEnabled: true,
    allowBotToBotInThread: false,
    allowInternalConsult: false,
    maxBotChainDepth: 0,
    cooldownMs: 0,
    hourlyMax: 60,
    enabled: true,
    muted: false,
    updatedAt: nowMs,
  };
}

/** Live Layer-5 pre-send recheck for direct Feishu DM / `@mention` replies (kill-switch, binding version, mute, takeover, recall). */
export function isDirectFeishuSendAllowed(deps: {
  store: FeishuBindingStore;
  binding: FeishuBindingRecord;
  roomId: string;
  threadId?: string;
  isMessageRecalled?: () => boolean;
  isSocialThreadTakenOver?: (scope: { assistantId: string; bindingId: string; roomId: string; externalThreadId?: string }) => boolean;
}): boolean {
  const { store, binding, roomId, threadId, isMessageRecalled, isSocialThreadTakenOver } = deps;
  if (isMessageRecalled?.()) return false;
  if (store.isKillSwitched(binding.bindingId, roomId).disabled) return false;
  const live = store.getBinding(binding.bindingId);
  if (!live || live.status !== "active" || live.bindingVersion !== binding.bindingVersion) return false;
  const livePol = store.getRoomPolicy(binding.bindingId, roomId);
  if (livePol && (!livePol.enabled || livePol.muted)) return false;
  const assistantId = binding.targetKind === "project" && binding.botId ? binding.botId : "main";
  if (isSocialThreadTakenOver?.({ assistantId, bindingId: binding.bindingId, roomId, externalThreadId: threadId })) return false;
  return true;
}

/** Runs Stage-2 isolated project reply and maps `needs_approval` vs `draft` cleanly for direct DM / `@mention` flows. */
export async function runIsolatedProjectDirectStage2(deps: {
  store: FeishuBindingStore;
  executeStage2: () => Promise<{ outcome: string; text?: string; approvalReason?: string }>;
  bindingId: string;
  roomId: string;
  messageId: string;
  isMessageRecalled?: () => boolean;
  notifyOwnerEscalation?: (info: {
    bindingId: string;
    roomId: string;
    messageId: string;
    reason: string;
    draftText?: string;
    approvalId?: string;
  }) => Promise<void> | void;
}): Promise<string> {
  const stage2 = await deps.executeStage2();
  if (deps.isMessageRecalled?.()) return "";
  if (stage2.outcome === "needs_approval") {
    await recordDirectNeedsApproval({
      store: deps.store,
      bindingId: deps.bindingId,
      roomId: deps.roomId,
      messageId: deps.messageId,
      draftText: stage2.text ?? "",
      reason: stage2.approvalReason ?? "needs_owner_confirmation",
      isMessageRecalled: deps.isMessageRecalled,
      notifyOwnerEscalation: deps.notifyOwnerEscalation,
    });
    return "";
  }
  return stage2.outcome === "draft" ? (stage2.text?.trim() ?? "") : "";
}

/** Handles a Stage-2 `needs_approval` outcome cleanly for both direct and arbitrated Feishu project replies. */
export async function recordDirectNeedsApproval(deps: {
  store: FeishuBindingStore;
  bindingId: string;
  roomId: string;
  messageId: string;
  draftText: string;
  reason: string;
  isMessageRecalled?: () => boolean;
  notifyOwnerEscalation?: (info: {
    bindingId: string;
    roomId: string;
    messageId: string;
    reason: string;
    draftText?: string;
    approvalId?: string;
  }) => Promise<void> | void;
}): Promise<void> {
  if (deps.isMessageRecalled?.()) return;
  const approval = deps.store.createPendingApproval({
    bindingId: deps.bindingId,
    roomId: deps.roomId,
    targetMessageId: deps.messageId,
    actionKind: "group_reply_commitment",
    draftText: deps.draftText,
    reason: deps.reason,
  });
  await deps.notifyOwnerEscalation?.({
    bindingId: deps.bindingId,
    roomId: deps.roomId,
    messageId: deps.messageId,
    reason: approval.reason,
    draftText: deps.draftText,
    approvalId: approval.approvalId,
  });
}

/** Returns true when another active bot in the same domain was explicitly `@mention`ed without an eligible room policy. */
export function shouldDeferToMentionedDirectSibling(deps: {
  store: FeishuBindingStore;
  authDomain: string;
  roomId: string;
  mentionedOpenIds: ReadonlySet<string>;
  selfMentioned: boolean;
}): boolean {
  if (deps.selfMentioned || deps.mentionedOpenIds.size === 0) return false;
  const mentionedActive = deps.store
    .listBindings({ authDomain: deps.authDomain })
    .filter((b) => b.status === "active" && b.botOpenId && deps.mentionedOpenIds.has(b.botOpenId));
  if (mentionedActive.length === 0) return false;
  const activePolicies = new Set(deps.store.listActiveRoomBindings(deps.authDomain, deps.roomId).map((p) => p.binding.bindingId));
  return !mentionedActive.some((b) => activePolicies.has(b.bindingId));
}

export function resolveFeishuSenderBinding(
  store: FeishuBindingStore,
  authDomain: string,
  sender: DecodedFeishuSender,
): FeishuBindingRecord | null {
  if (sender.kind !== "bot") return null;
  for (const b of store.listBindings({ authDomain })) {
    if (b.status !== "active") continue;
    if (sender.openId && b.botOpenId && b.botOpenId === sender.openId) return b;
    if (sender.appId && b.appId === sender.appId) return b;
  }
  return null;
}

export function buildFeishuCandidateCard(
  deps: Pick<FeishuScenarioCoordinatorDeps, "getProjectBot" | "getMainAssistantInfo">,
  binding: FeishuBindingRecord,
  policy: FeishuRoomPolicyRecord,
  mentionedDirectly: boolean,
): ArbiterCandidatePublicCard {
  if (binding.targetKind === "project" && binding.botId) {
    const bot = deps.getProjectBot(binding.botId);
    return {
      binding, policy, displayName: bot?.name || binding.feishuName || binding.botId,
      role: bot?.roleKind || "project_specialist", specialty: bot?.specialty || `项目助理 ${bot?.name ?? binding.botId}`,
      skills: bot?.skills ?? [], mentionedDirectly,
    };
  }
  const main = deps.getMainAssistantInfo();
  return {
    binding, policy, displayName: main.name || binding.feishuName || "主助理",
    role: "main_assistant", specialty: "通用协调、跨任务汇总与日常答疑", skills: [], mentionedDirectly,
  };
}

export async function dispatchProjectDirectFeishuReply(input: {
  deps: FeishuScenarioCoordinatorDeps;
  store: FeishuBindingStore;
  executeStage2: (policy: FeishuRoomPolicyRecord) => Promise<{ outcome: string; text?: string; approvalReason?: string }>;
  isMessageRecalled: () => boolean;
  sendDirect: (ask: (req: FeishuBridgeInboundRequest) => Promise<string>) => Promise<void>;
  binding: FeishuBindingRecord;
  botId: string;
  policy: FeishuRoomPolicyRecord | null;
  chatId: string;
  messageId: string;
  isGroup: boolean;
  nowMs: number;
}): Promise<void> {
  const bot = input.deps.getProjectBot(input.botId);
  if (!bot || bot.enabled === false) return;
  const synthPolicy = input.policy ?? buildProjectDirectPolicy(input.binding, input.chatId, input.isGroup, input.nowMs);
  const runIsolated = () => runIsolatedProjectDirectStage2({
    store: input.store, bindingId: input.binding.bindingId, roomId: input.chatId, messageId: input.messageId,
    isMessageRecalled: input.isMessageRecalled,
    notifyOwnerEscalation: input.deps.notifyOwnerEscalation,
    executeStage2: () => input.executeStage2(synthPolicy),
  });
  await input.sendDirect((req) => input.deps.onAskProjectDirect
    ? input.deps.onAskProjectDirect({ ...req, binding: input.binding, botId: input.botId, runIsolated })
    : runIsolated());
}
