/**
 * Direct-reply & group-invite helpers extracted from `feishuScenario.ts` to keep
 * `feishuScenario.ts` cohesive and well below the 800-line file-size cap.
 */
import { createHash, randomUUID } from "node:crypto";
import type { FeishuChannelRegion, SocialPhoneMessageAttachment } from "@herdr-pocket/protocol";
import type { FeishuConnectorSecret } from "./configContract.ts";
import {
  FeishuBindingStoreError,
  type FeishuBindingRecord,
  type FeishuBindingStore,
  type FeishuRoomPolicyRecord,
} from "./feishuBindingStore.ts";
import {
  FEISHU_THINKING_EMOJI,
  type FeishuBridgeInboundRequest,
  type FeishuBridgeInterceptContext,
  type FeishuBridgeManager,
} from "./feishuBridge.ts";
import { resolveFeishuInboundImages } from "./feishuMediaAndFormat.ts";
import { FeishuProgressCardController } from "./feishuProgressCard.ts";
import type { ArbiterCandidatePublicCard, ArbiterModelCapabilityDescriptor, FeishuSocialDelivery } from "./feishuScenarioTypes.ts";
import type { DecodedFeishuSender } from "./feishuGroupContext.ts";
import type { Llm } from "./llmTypes.ts";
import type { SocialProvisioner } from "./socialProvision.ts";
import type { ParsedFeishuInboundContent } from "./feishuRecallAndContent.ts";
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

export interface FeishuScenarioCoordinatorDeps extends FeishuSocialDelivery {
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
  phoneTeam?: import("./botCollaborationRuntime.ts").BotCollaborationRuntime;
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
  progressDelayMs?: number;
  now?: () => number;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

/** Computes a deterministic idempotency UUID for direct Feishu replies (`<= 32` hex chars). */
export function buildFeishuDirectReplyUuid(bindingId: string, messageId: string, chunkIdx: number): string {
  return createHash("sha256").update(`feishu-direct:${bindingId}:${messageId}:${chunkIdx}`).digest("hex").slice(0, 32);
}

/** Downloads inbound Feishu images with strict bounds and updates `effectiveModelText` honestly. */
export async function hydrateFeishuScenarioInboundImages(input: {
  api: FeishuBridgeInterceptContext["api"];
  messageId: string;
  parsed: ParsedFeishuInboundContent;
  bindingId: string;
  chatId: string;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}): Promise<{ effectiveModelText: string; inboundImages: Array<{ mimeType: string; data: string }> }> {
  const baseText = input.parsed.modelText || input.parsed.displayText;
  const hasImageAttachment = input.parsed.attachments.some((a) => a.kind === "image" && a.fileKey);
  if (!hasImageAttachment) return { effectiveModelText: baseText, inboundImages: [] };
  const hydrated = await resolveFeishuInboundImages(input.api, input.messageId, input.parsed.attachments);
  if (hydrated.failedCount > 0) {
    input.onEvent?.("warn", "feishu inbound image download incomplete", {
      bindingId: input.bindingId,
      chatId: input.chatId,
      messageId: input.messageId,
      downloaded: hydrated.images.length,
      failedCount: hydrated.failedCount,
    });
  }
  if (hydrated.images.length === 0) {
    return { effectiveModelText: baseText, inboundImages: [] };
  }
  const inboundImages = hydrated.images.map(({ mimeType, data }) => ({ mimeType, data }));
  const cleanedText = input.parsed.text?.trim();
  const note = `[已附带 ${inboundImages.length} 张飞书图片内容，请直接结合图片内容准确回答]`;
  const effectiveModelText = cleanedText ? `${cleanedText}\n${note}` : note;
  return { effectiveModelText, inboundImages };
}

/** Sends a direct Feishu DM or `@mention` reply with `"OnIt"` reaction, slow-task single-card progress, live pre-send guard, and verified receipts. */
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
  inboundImages?: ReadonlyArray<{ mimeType: string; data: string }>;
  traceId?: string;
  assistantName?: string;
  progressDelayMs?: number;
  slowTextNoticeDelayMs?: number;
  preSendCheck?: (excludeBudgetToken?: string) => boolean;
  reserveSendBudget?: () => { reserved: boolean; token?: string };
  releaseSendBudget?: (token?: string) => void;
  onBeforeSend?: () => void;
  onAfterSent?: () => void;
  onDeliveryUnverified?: () => void;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}): Promise<void> {
  const {
    ask, binding, ctx, senderOpenId, isOwner, chatId, threadId, messageId, isGroup,
    mentionedBot, text, displayText, attachments, inboundImages, assistantName, progressDelayMs, slowTextNoticeDelayMs, preSendCheck,
    reserveSendBudget, releaseSendBudget, onBeforeSend, onAfterSent, onDeliveryUnverified, onEvent,
  } = input;
  if (preSendCheck && !preSendCheck()) return;
  const traceId = input.traceId?.trim() || `tr_fs_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const channelLabel = binding.region === "lark" ? "Lark" : "飞书";
  let reactionId = "";
  let deliveredViaCallback = false;
  let activeBudgetToken: string | undefined;
  const progress = new FeishuProgressCardController({
    api: ctx.api,
    bindingId: binding.bindingId,
    messageId,
    ...(threadId ? { expectedThreadId: threadId } : {}),
    pinThread: Boolean(threadId),
    assistantName: assistantName || binding.feishuName || "助理",
    isAllowed: () => !preSendCheck || preSendCheck(activeBudgetToken),
    ...(progressDelayMs !== undefined ? { progressDelayMs } : {}),
    ...(slowTextNoticeDelayMs !== undefined ? { slowTextNoticeDelayMs } : {}),
  });

  const deliverChunks = async (
    replyText: string,
    active?: () => boolean,
  ): Promise<{ ok: boolean; externalMessageId?: string; error?: string; unverified?: boolean; suppressed?: boolean }> => {
    deliveredViaCallback = true;
    const trimmed = replyText.trim();
    if (trimmed && preSendCheck && !preSendCheck()) return { ok: false, suppressed: true };
    if (trimmed && active?.() === false) return { ok: false, suppressed: true };
    if (trimmed && reserveSendBudget) {
      const b = reserveSendBudget();
      if (!b.reserved) return { ok: false, suppressed: true };
      activeBudgetToken = b.token;
    }
    const release = () => {
      if (activeBudgetToken) { releaseSendBudget?.(activeBudgetToken); activeBudgetToken = undefined; }
    };
    if (trimmed) onBeforeSend?.();
    const res = await progress.finalizeAnswer({
      text: replyText,
      active,
      uuidForChunk: (i) => buildFeishuDirectReplyUuid(binding.bindingId, messageId, i),
    });
    if (res.unverified) onDeliveryUnverified?.();
    if (res.ok && res.externalMessageId) {
      ctx.markOutbound();
      onAfterSent?.();
      release();
      onEvent?.("info", isGroup ? "feishu group mention replied" : "feishu dm replied", {
        traceId, bindingId: binding.bindingId, connectorId: binding.connectorId, chatId, chunks: res.totalChunks,
        ...(res.usedProgressCard ? { usedProgressCard: true } : {}),
      });
      return { ok: true, externalMessageId: res.externalMessageId };
    }
    if (!res.unverified) release();
    if (!res.suppressed) {
      onEvent?.("error", isGroup ? "feishu group mention delivery failed" : "feishu dm delivery failed", {
        traceId, bindingId: binding.bindingId, connectorId: binding.connectorId, chatId,
        error: res.error || "feishu_delivery_failed", ...(res.unverified ? { unverified: true } : {}),
      });
    }
    return {
      ok: false,
      ...(res.externalMessageId ? { externalMessageId: res.externalMessageId } : {}),
      ...(res.suppressed ? { suppressed: true } : {}),
      ...(res.unverified ? { unverified: true } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  };

  try {
    reactionId = typeof ctx.api.addReaction === "function" ? await ctx.api.addReaction(messageId, FEISHU_THINKING_EMOJI).catch(() => "") : "";
    progress.armSlowProgress();
    const reply = await ask({
      connectorId: binding.connectorId, region: binding.region, channelLabel, senderOpenId, isOwner, mentionedBot, chatId,
      ...(threadId ? { threadId } : {}), messageId, isGroup, text,
      ...(displayText !== undefined ? { displayText } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(inboundImages?.length ? { inboundImages } : {}),
      traceId,
      deliverReply: deliverChunks,
    });
    if (!deliveredViaCallback && reply?.trim()) {
      await deliverChunks(reply);
    } else if (!deliveredViaCallback) {
      onEvent?.("warn", isGroup ? "feishu group mention empty reply" : "feishu dm empty reply", {
        traceId, bindingId: binding.bindingId, connectorId: binding.connectorId, chatId, messageId, reason: "empty_reply",
      });
      await progress.finalizeSilent("empty");
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await progress.finalizeFailure({ rawError: errMsg, sendTextFallback: true });
    onEvent?.("error", isGroup ? "feishu group mention failed" : "feishu dm failed", {
      traceId, bindingId: binding.bindingId, connectorId: binding.connectorId, chatId, error: errMsg,
    });
  } finally {
    progress.cancel();
    if (reactionId && typeof ctx.api.deleteReaction === "function") void ctx.api.deleteReaction(messageId, reactionId).catch(() => {});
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

/** Live Layer-5 pre-send recheck for direct Feishu DM / `@mention` replies (kill-switch, binding version, mute, takeover, owner-handled, hourly cap, recall). */
export function isDirectFeishuSendAllowed(deps: {
  store: FeishuBindingStore;
  binding: FeishuBindingRecord;
  roomId: string;
  threadId?: string;
  messageId?: string;
  isGroup?: boolean;
  now?: number;
  extraRoomHourlyUsed?: number;
  isMessageRecalled?: () => boolean;
  isSocialThreadTakenOver?: (scope: { assistantId: string; bindingId: string; roomId: string; externalThreadId?: string }) => boolean;
}): boolean {
  const { store, binding, roomId, threadId, messageId, isGroup, now, extraRoomHourlyUsed = 0, isMessageRecalled, isSocialThreadTakenOver } = deps;
  if (isMessageRecalled?.()) return false;
  if (store.isKillSwitched(binding.bindingId, roomId).disabled) return false;
  const live = store.getBinding(binding.bindingId);
  if (!live || live.status !== "active" || live.bindingVersion !== binding.bindingVersion) return false;
  const livePol = store.getRoomPolicy(binding.bindingId, roomId);
  if (livePol && (!livePol.enabled || livePol.muted)) return false;
  if (isGroup && livePol && store.countRoomRateEventsSince(roomId, (now ?? Date.now()) - 60 * 60_000) + extraRoomHourlyUsed >= livePol.hourlyMax) {
    return false;
  }
  if ((messageId || threadId) && store.hasOwnerHandledTarget({ bindingId: binding.bindingId, roomId, ...(messageId ? { messageId } : {}), ...(threadId ? { threadId } : {}) })) {
    return false;
  }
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
  isSendAllowed?: () => boolean;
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
  if (deps.isMessageRecalled?.() || deps.isSendAllowed?.() === false) return "";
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

/** Returns true when `mentionedOpenIds` explicitly addresses another active binding in `authDomain`. */
export function hasExplicitlyMentionedActiveSibling(
  store: FeishuBindingStore,
  authDomain: string,
  mentionedOpenIds: ReadonlySet<string>,
  excludeBindingIds?: ReadonlySet<string>,
): boolean {
  if (mentionedOpenIds.size === 0) return false;
  return store.listBindings({ authDomain }).some(
    (b) =>
      b.status === "active" &&
      Boolean(b.botOpenId) &&
      mentionedOpenIds.has(b.botOpenId!) &&
      !excludeBindingIds?.has(b.bindingId),
  );
}

/**
 * Returns true when this binding was NOT explicitly `@mention`ed, yet another active sibling
 * binding in the same `authDomain` WAS explicitly `@mention`ed. Non-target siblings MUST
 * stand down so they never steal the turn, poison the shared `arbKey`, or bypass takeover.
 */
export function shouldDeferToMentionedDirectSibling(deps: {
  store: FeishuBindingStore;
  authDomain: string;
  roomId: string;
  mentionedOpenIds: ReadonlySet<string>;
  selfMentioned: boolean;
}): boolean {
  if (deps.selfMentioned || deps.mentionedOpenIds.size === 0) return false;
  return hasExplicitlyMentionedActiveSibling(deps.store, deps.authDomain, deps.mentionedOpenIds);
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
  isSendAllowed?: () => boolean;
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
    isSendAllowed: input.isSendAllowed,
    notifyOwnerEscalation: input.deps.notifyOwnerEscalation,
    executeStage2: () => input.executeStage2(synthPolicy),
  });
  await input.sendDirect((req) => input.deps.onAskProjectDirect
    ? input.deps.onAskProjectDirect({ ...req, binding: input.binding, botId: input.botId, runIsolated })
    : runIsolated());
}
