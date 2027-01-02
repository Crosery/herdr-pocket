/**
 * Authenticated HTTP Route Dispatcher for T-072 Feishu Scenario, Per-Bot Provisioning,
 * Identity Drift Sync, Room Policy, Group Discovery, and Multi-Bot Invite APIs.
 *
 * Implements ALL 8 endpoints in the locked T-072 API Contract plus backward-compatible
 * `/v1/assistant/channels/provision`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  buildSocialPhoneThreadKey,
  isFeishuScenarioMode,
  isFeishuTargetKind,
  type FeishuChannelRegion,
  type FeishuScenarioMode,
  type FeishuTargetKind,
  type RpcErrorCode,
} from "@herdr-pocket/protocol";
import type { Assistant } from "./assistant.ts";
import type { ConfigStore } from "./configstore.ts";
import { FeishuBindingStore, FeishuBindingStoreError } from "./feishuBindingStore.ts";
import type { FeishuBridgeManager } from "./feishuBridge.ts";
import type { ArbiterModelCapabilityDescriptor } from "./feishuReplyArbiter.ts";
import { FeishuScenarioCoordinator } from "./feishuScenario.ts";
import type { Llm } from "./llmTypes.ts";
import type { SocialPhoneService } from "./socialPhoneService.ts";
import { isSocialQrPlatform, type SocialProvisioner } from "./socialProvision.ts";
import type { Store } from "../store.ts";

const FEISHU_BINDING_ITEM_RE = /^\/v1\/assistant\/feishu\/bindings\/(fb_[A-Za-z0-9_-]{4,48})$/;
const FEISHU_BINDING_SYNC_RE = /^\/v1\/assistant\/feishu\/bindings\/(fb_[A-Za-z0-9_-]{4,48})\/sync$/;
const FEISHU_ROOM_POLICY_RE = /^\/v1\/assistant\/feishu\/rooms\/([^/]{1,128})\/policy$/;
const FEISHU_GROUP_INVITE_RE = /^\/v1\/assistant\/feishu\/groups\/([^/]{1,128})\/invite-bots$/;
const MAX_FEISHU_SCENARIO_BODY_BYTES = 32 * 1024;

export interface FeishuScenarioRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  actorName: string;
  coordinator: FeishuScenarioCoordinator;
  socialProvisioner: SocialProvisioner;
  readJson: (req: IncomingMessage, maxBytes: number) => Promise<Record<string, unknown> | null | undefined>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}

function optString(value: unknown, maxLen = 128): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function optNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export async function handleFeishuScenarioRoutes(deps: FeishuScenarioRouteDeps): Promise<boolean> {
  const { req, res, path, actorName, coordinator, socialProvisioner, readJson, sendJson, sendError } = deps;

  const isFeishuRoute =
    path === "/v1/assistant/feishu/bindings" ||
    path === "/v1/assistant/feishu/provision/begin" ||
    path === "/v1/assistant/feishu/groups" ||
    path === "/v1/assistant/channels/provision" ||
    FEISHU_BINDING_ITEM_RE.test(path) ||
    FEISHU_BINDING_SYNC_RE.test(path) ||
    FEISHU_ROOM_POLICY_RE.test(path) ||
    FEISHU_GROUP_INVITE_RE.test(path);

  if (!isFeishuRoute) return false;

  try {
    // 1. GET /v1/assistant/feishu/bindings
    if (path === "/v1/assistant/feishu/bindings") {
      if (req.method !== "GET") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const data = coordinator.listBindingsAndPolicies();
      sendJson(res, 200, { ok: true, ...data });
      return true;
    }

    // 2. POST /v1/assistant/feishu/provision/begin
    if (path === "/v1/assistant/feishu/provision/begin") {
      if (req.method !== "POST") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const body = (await readJson(req, MAX_FEISHU_SCENARIO_BODY_BYTES)) ?? {};
      const targetKind: FeishuTargetKind = isFeishuTargetKind(body.targetKind) ? body.targetKind : "main";
      const botId = optString(body.botId, 64);
      const region: FeishuChannelRegion = body.region === "lark" ? "lark" : "feishu";
      const name = optString(body.name, 64);
      const desc = optString(body.desc, 160);
      const scenario: FeishuScenarioMode | undefined = isFeishuScenarioMode(body.scenario)
        ? body.scenario
        : undefined;
      const allowPeerDm = typeof body.allowPeerDm === "boolean" ? body.allowPeerDm : undefined;
      const attempt = await coordinator.beginProvision({
        targetKind,
        ...(botId ? { botId } : {}),
        region,
        ...(name ? { name } : {}),
        ...(desc ? { desc } : {}),
        ...(scenario ? { scenario } : {}),
        ...(allowPeerDm !== undefined ? { allowPeerDm } : {}),
        actor: actorName,
      });
      sendJson(res, 200, { ok: true, attempt });
      return true;
    }

    // Backward-compatible POST /v1/assistant/channels/provision
    if (path === "/v1/assistant/channels/provision") {
      if (req.method !== "POST") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const body = (await readJson(req, MAX_FEISHU_SCENARIO_BODY_BYTES)) ?? {};
      const platform = isSocialQrPlatform(body.platform) ? body.platform : "feishu";
      if (platform === "feishu") {
        const targetKind: FeishuTargetKind = isFeishuTargetKind(body.targetKind) ? body.targetKind : "main";
        const attempt = await coordinator.beginProvision({
          targetKind,
          ...(optString(body.botId, 64) ? { botId: optString(body.botId, 64) } : {}),
          region: body.region === "lark" ? "lark" : "feishu",
          ...(optString(body.name, 64) ? { name: optString(body.name, 64) } : {}),
          ...(optString(body.desc, 160) ? { desc: optString(body.desc, 160) } : {}),
          ...(isFeishuScenarioMode(body.scenario) ? { scenario: body.scenario } : {}),
          ...(typeof body.allowPeerDm === "boolean" ? { allowPeerDm: body.allowPeerDm } : {}),
          actor: actorName,
        });
        sendJson(res, 200, { ok: true, attempt });
        return true;
      }
      const attempt = await socialProvisioner.beginReady(platform, actorName);
      sendJson(res, 200, { ok: true, attempt });
      return true;
    }

    // 3. POST /v1/assistant/feishu/bindings/:bindingId/sync
    const syncMatch = FEISHU_BINDING_SYNC_RE.exec(path);
    if (syncMatch) {
      if (req.method !== "POST") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const body = (await readJson(req, MAX_FEISHU_SCENARIO_BODY_BYTES)) ?? {};
      const direction = body.direction === "pull_to_assistant" ? "pull_to_assistant" : "probe";
      const result = await coordinator.syncBinding(syncMatch[1]!, direction, actorName);
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    // 4 & 5. PATCH / DELETE /v1/assistant/feishu/bindings/:bindingId
    const bindingMatch = FEISHU_BINDING_ITEM_RE.exec(path);
    if (bindingMatch) {
      const bindingId = bindingMatch[1]!;
      if (req.method === "PATCH") {
        const body = (await readJson(req, MAX_FEISHU_SCENARIO_BODY_BYTES)) ?? {};
        if (body.defaultScenario !== undefined && !isFeishuScenarioMode(body.defaultScenario)) {
          sendError(res, 400, "bad_request", "无效的 defaultScenario 场景模式");
          return true;
        }
        const binding = coordinator.patchBinding(bindingId, {
          ...(body.defaultScenario !== undefined ? { defaultScenario: body.defaultScenario as FeishuScenarioMode } : {}),
          ...(typeof body.allowPeerDm === "boolean" ? { allowPeerDm: body.allowPeerDm } : {}),
          ...(typeof body.pureLlmReplyEnabled === "boolean" ? { pureLlmReplyEnabled: body.pureLlmReplyEnabled } : {}),
          ...(typeof body.botToBotThreadEnabled === "boolean" ? { botToBotThreadEnabled: body.botToBotThreadEnabled } : {}),
          ...(optNumber(body.maxBotChainDepth) !== undefined ? { maxBotChainDepth: optNumber(body.maxBotChainDepth) } : {}),
        });
        sendJson(res, 200, { ok: true, binding });
        return true;
      }
      if (req.method === "DELETE") {
        const result = coordinator.revokeBinding(bindingId);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }
      sendError(res, 405, "bad_request", "method not allowed");
      return true;
    }

    // 6. PUT / DELETE /v1/assistant/feishu/rooms/:roomId/policy
    const policyMatch = FEISHU_ROOM_POLICY_RE.exec(path);
    if (policyMatch) {
      const roomId = decodeURIComponent(policyMatch[1]!);
      if (req.method === "DELETE") {
        const query = new URL(req.url ?? path, "http://relay").searchParams;
        const body = (await readJson(req, MAX_FEISHU_SCENARIO_BODY_BYTES).catch(() => null)) ?? {};
        const bindingId = optString(query.get("bindingId") ?? body.bindingId, 64);
        if (!bindingId) {
          sendError(res, 400, "bad_request", "必须提供 bindingId");
          return true;
        }
        const result = coordinator.deleteRoomPolicy(roomId, bindingId);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }
      if (req.method !== "PUT") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const body = (await readJson(req, MAX_FEISHU_SCENARIO_BODY_BYTES)) ?? {};
      const bindingId = optString(body.bindingId, 64);
      if (!bindingId) {
        sendError(res, 400, "bad_request", "必须提供 bindingId");
        return true;
      }
      if (!isFeishuScenarioMode(body.scenario)) {
        sendError(res, 400, "bad_request", "必须提供有效的 scenario 场景模式");
        return true;
      }
      const policy = coordinator.upsertRoomPolicy(roomId, {
        bindingId,
        ...(optString(body.roomName, 128) ? { roomName: optString(body.roomName, 128) } : {}),
        scenario: body.scenario,
        pureLlmEnabled: body.pureLlmEnabled === true,
        allowBotToBotInThread: body.allowBotToBotInThread === true,
        ...(typeof body.allowInternalConsult === "boolean" ? { allowInternalConsult: body.allowInternalConsult } : {}),
        ...(optNumber(body.maxBotChainDepth) !== undefined ? { maxBotChainDepth: optNumber(body.maxBotChainDepth) } : {}),
        ...(optNumber(body.cooldownMs) !== undefined ? { cooldownMs: optNumber(body.cooldownMs) } : {}),
        ...(optNumber(body.hourlyMax) !== undefined ? { hourlyMax: optNumber(body.hourlyMax) } : {}),
        ...(optNumber(body.quietStartHour) !== undefined ? { quietStartHour: optNumber(body.quietStartHour) } : {}),
        ...(optNumber(body.quietEndHour) !== undefined ? { quietEndHour: optNumber(body.quietEndHour) } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      });
      sendJson(res, 200, { ok: true, policy });
      return true;
    }

    // 7. GET /v1/assistant/feishu/groups?bindingId=...
    if (path === "/v1/assistant/feishu/groups") {
      if (req.method !== "GET") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const query = new URL(req.url ?? path, "http://relay").searchParams;
      const bindingId = optString(query.get("bindingId"), 64);
      const groups = await coordinator.listGroups(bindingId);
      sendJson(res, 200, { ok: true, groups });
      return true;
    }

    // 8. POST /v1/assistant/feishu/groups/:chatId/invite-bots
    const inviteMatch = FEISHU_GROUP_INVITE_RE.exec(path);
    if (inviteMatch) {
      if (req.method !== "POST") {
        sendError(res, 405, "bad_request", "method not allowed");
        return true;
      }
      const chatId = decodeURIComponent(inviteMatch[1]!);
      const body = (await readJson(req, MAX_FEISHU_SCENARIO_BODY_BYTES)) ?? {};
      const bindingIds = Array.isArray(body.bindingIds)
        ? body.bindingIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [];
      if (bindingIds.length === 0) {
        sendError(res, 400, "bad_request", "bindingIds 不能为空");
        return true;
      }
      const result = await coordinator.inviteBotsToGroup(chatId, bindingIds);
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }
  } catch (err) {
    if (err instanceof FeishuBindingStoreError) {
      sendError(res, err.status, err.code, err.message);
      return true;
    }
    sendError(res, 500, "internal", err instanceof Error ? err.message : "飞书多助理操作失败");
    return true;
  }

  return false;
}

export interface RelayFeishuScenarioFactoryOpts {
  store: Store;
  config: ConfigStore;
  assistant: Assistant;
  feishuBridge: FeishuBridgeManager;
  socialProvisioner: SocialProvisioner;
  resolveArbiterLlm: () => Llm | null;
  resolveExecutorLlm?: () => Llm | null;
  getSocialPhone?: () => SocialPhoneService | null;
  probeModelCapability?: () => ArbiterModelCapabilityDescriptor;
  fetchImpl?: typeof fetch;
  arbiterDeadlineMs?: number;
  arbiterCoalesceMs?: number;
  progressDelayMs?: number;
  now?: () => number;
  onSocialEscalation?: (info: { bindingId: string; roomId: string; messageId: string; reason: string; draftText?: string; approvalId?: string }) => void;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

/** Builds a Relay-wired `FeishuScenarioCoordinator` without inflating `server.ts`. */
export function createRelayFeishuScenario(opts: RelayFeishuScenarioFactoryOpts): FeishuScenarioCoordinator {
  const bindingStore = new FeishuBindingStore(opts.store, { ...(opts.now ? { now: opts.now } : {}) });
  const coordinator = new FeishuScenarioCoordinator({
    store: bindingStore,
    feishuBridge: opts.feishuBridge,
    socialProvisioner: opts.socialProvisioner,
    getConnectorSecret: (id) => {
      const rec = opts.config.getConnectorSecret(id);
      return rec?.kind === "feishu" ? rec : null;
    },
    saveConnectorSecret: (id, secret, actor) => opts.config.setConnectorSecret(id, secret, actor),
    listConfiguredFeishuConnectors: () =>
      (opts.config.effective().view.connectors ?? [])
        .filter((c) => c.kind === "feishu")
        .map((c) => ({
          id: c.id,
          ...(c.label ? { label: c.label } : {}),
          ...(c.botName ? { botName: c.botName } : {}),
          ...(c.region === "lark" || c.region === "feishu" ? { region: c.region } : {}),
          enabled: c.enabled !== false,
        })),
    getMainAssistantInfo: () => {
      const s = opts.assistant.settings();
      const cfgName = opts.config.effective().name;
      return { name: s.customName || cfgName || "Atmamis 助理", ...(s.avatarId ? { avatarId: s.avatarId } : {}) };
    },
    updateMainAssistantName: (name, actor) => { opts.assistant.updateSettings({ customName: name }, actor); },
    getProjectBot: (botId) => {
      if (botId.toLowerCase() === "main") return null;
      const bot = opts.assistant.projectBots.store.getBot(botId);
      if (!bot) return null;
      return {
        projectId: bot.projectId, name: bot.name, ...(bot.avatarId ? { avatarId: bot.avatarId } : {}),
        roleKind: bot.roleKind, specialty: bot.specialty,
        skills: bot.skills, enabled: bot.enabled, dailyTurnLimit: bot.dailyTurnLimit,
      };
    },
    getProjectBotGenerationUid: (botId) => botId.toLowerCase() === "main" ? null : opts.assistant.projectBots.store.collaboration.generation(botId) ?? null,
    updateProjectBotName: (botId, name) => { opts.assistant.projectBots.store.updateBot(botId, { name }); },
    phoneTeam: opts.assistant.projectBots?.collaboration,
    resolveArbiterLlm: opts.resolveArbiterLlm,
    resolveExecutorLlm: (binding) =>
      opts.resolveExecutorLlm?.() ??
      (binding.targetKind === "project" && binding.botId ? opts.assistant.projectBots.resolveBotLlm(binding.botId) : null) ??
      opts.resolveArbiterLlm(),
    ...(opts.probeModelCapability ? { probeModelCapability: opts.probeModelCapability } : {}),
    onAskMainOwnerDm: async (req) => {
      const origin = {
        channel: "feishu" as const, chatType: "dm" as const, senderId: req.senderOpenId, threadId: req.chatId,
        ...(req.messageId ? { externalMessageId: req.messageId } : {}),
        connectorId: req.connectorId, channelLabel: req.channelLabel, direction: "inbound" as const,
      };
      const sp = opts.getSocialPhone?.();
      if (sp) {
        return sp.handleBridgeInbound({
          channel: "feishu", connectorId: req.connectorId, roomId: req.chatId, externalThreadId: req.threadId,
          chatType: "dm", senderId: req.senderOpenId, senderName: req.origin?.sender,
          senderRole: req.isOwner === true ? "owner" : "external", text: req.text,
          ...(req.displayText !== undefined ? { displayText: req.displayText } : {}),
          ...(req.attachments?.length ? { attachments: req.attachments } : {}),
          ...(req.inboundImages?.length ? { inboundImages: req.inboundImages } : {}),
          ...(req.traceId ? { traceId: req.traceId } : {}),
          externalMessageId: req.messageId, isMentioned: false, origin, deliverReply: req.deliverReply,
        });
      }
      const res = await opts.assistant.ingestChannelMessage({
        text: req.text, origin, senderRole: req.isOwner === true ? "owner" : "external", isMentioned: false,
        ...(req.inboundImages?.length ? { inboundImages: req.inboundImages } : {}),
        ...(req.traceId ? { traceId: req.traceId } : {}),
      });
      return res.reply;
    },
    onAskMainGroupMention: async (req) => {
      const chatType = req.threadId ? ("thread" as const) : ("group" as const);
      const origin = {
        channel: "feishu" as const, chatType, senderId: req.senderOpenId, threadId: req.threadId ?? req.chatId,
        ...(req.messageId ? { externalMessageId: req.messageId } : {}),
        connectorId: req.connectorId, channelLabel: req.channelLabel, direction: "inbound" as const,
      };
      const sp = opts.getSocialPhone?.();
      if (sp) {
        return sp.handleBridgeInbound({
          channel: "feishu", connectorId: req.connectorId, roomId: req.chatId, externalThreadId: req.threadId,
          chatType, senderId: req.senderOpenId, senderName: req.origin?.sender,
          senderRole: req.isOwner === true ? "owner" : "external", text: req.text,
          ...(req.displayText !== undefined ? { displayText: req.displayText } : {}),
          ...(req.attachments?.length ? { attachments: req.attachments } : {}),
          ...(req.inboundImages?.length ? { inboundImages: req.inboundImages } : {}),
          ...(req.traceId ? { traceId: req.traceId } : {}),
          externalMessageId: req.messageId, isMentioned: true, bypassSideJudge: true, origin, deliverReply: req.deliverReply,
        });
      }
      const res = await opts.assistant.ingestChannelMessage({
        text: req.text, origin, senderRole: req.isOwner === true ? "owner" : "external", isMentioned: true, bypassSideJudge: true,
        ...(req.inboundImages?.length ? { inboundImages: req.inboundImages } : {}),
        ...(req.traceId ? { traceId: req.traceId } : {}),
      });
      return res.reply;
    },
    onAskProjectDirect: async (req) => {
      const chatType = req.isGroup ? (req.threadId ? ("thread" as const) : ("group" as const)) : ("dm" as const);
      const origin = {
        channel: "feishu" as const, chatType, senderId: req.senderOpenId, threadId: req.threadId ?? req.chatId,
        ...(req.messageId ? { externalMessageId: req.messageId } : {}),
        connectorId: req.connectorId, channelLabel: req.channelLabel, direction: "inbound" as const,
      };
      const sp = opts.getSocialPhone?.();
      if (sp) {
        return sp.handleBridgeInbound({
          channel: "feishu", connectorId: req.connectorId, bindingId: req.binding.bindingId, assistantId: req.botId,
          roomId: req.chatId, externalThreadId: req.threadId, chatType, senderId: req.senderOpenId,
          senderName: req.origin?.sender, senderRole: req.isOwner === true ? "owner" : "external",
          text: req.text, ...(req.displayText !== undefined ? { displayText: req.displayText } : {}),
          ...(req.attachments?.length ? { attachments: req.attachments } : {}),
          externalMessageId: req.messageId, isMentioned: req.mentionedBot ?? !req.isGroup,
          origin, askOverride: req.runIsolated, deliverReply: req.deliverReply,
        });
      }
      return req.runIsolated();
    },
    isSocialThreadTakenOver: (scope) =>
      opts.getSocialPhone?.()?.store.isThreadTakenOver({ ...scope, channel: "feishu" }) ?? false,
    isSocialMessageRecalled: (scope) =>
      opts.getSocialPhone?.()?.store.isMessageRecalled({
        channel: "feishu", bindingId: scope.bindingId, connectorId: scope.connectorId,
        roomId: scope.roomId, externalMessageId: scope.messageId,
      }) ?? false,
    onSocialMessageRecalled: (rec) => {
      opts.getSocialPhone?.()?.handleChannelMessageRecalled({
        channel: "feishu", bindingId: rec.bindingId, connectorId: rec.connectorId,
        roomId: rec.roomId, externalMessageId: rec.externalMessageId,
        ...(rec.recallType ? { recallType: rec.recallType } : {}),
        ...(rec.recalledAt !== undefined ? { recalledAt: rec.recalledAt } : {}),
      });
    },
    recordSocialInbound: (rec) => {
      const phone = opts.getSocialPhone?.();
      const stored = phone?.store.recordMessage({
        assistantId: rec.assistantId, bindingId: rec.bindingId, connectorId: rec.connectorId, channel: "feishu",
        roomId: rec.roomId, externalThreadId: rec.externalThreadId, chatType: rec.chatType,
        title: bindingStore.getRoomPolicy(rec.bindingId, rec.roomId)?.roomName,
        senderKind: "external", senderId: rec.senderId, senderName: rec.senderName, text: rec.text,
        ...(rec.attachments?.length ? { attachments: rec.attachments } : {}),
        externalMessageId: rec.externalMessageId,
      });
      if (stored && !stored.deduplicated) {
        phone?.triggerAvatarBackfill?.([stored.thread]);
        phone?.emitActivity({
          assistantId:rec.assistantId, channel:"feishu", threadId:stored.thread.id, phase:"reading", settled:true,
          turnId:JSON.stringify([stored.thread.id, rec.externalMessageId]), targetLabel:stored.thread.title,
        });
      }
    },
    recordSocialActivity: (rec) => {
      const phone = opts.getSocialPhone?.();
      const threadId = buildSocialPhoneThreadKey({ ...rec, channel: "feishu" });
      const title = bindingStore.getRoomPolicy(rec.bindingId, rec.roomId)?.roomName || "飞书群聊";
      phone?.emitActivity({
        assistantId: rec.assistantId, channel: "feishu", threadId, phase: rec.phase,
        turnId: JSON.stringify([threadId, rec.replyToMessageId]), targetLabel: title,
        ...(rec.settled ? { settled: true } : {}),
        ...(rec.detail ? { detail: rec.detail } : {}),
      });
    },
    recordSocialFailure: (rec) => {
      const phone = opts.getSocialPhone?.();
      const threadId = buildSocialPhoneThreadKey({ ...rec, channel: "feishu" });
      const title = bindingStore.getRoomPolicy(rec.bindingId, rec.roomId)?.roomName || "飞书群聊";
      phone?.store.recordInboundFailureByExternalId({
        threadId,
        externalMessageId: rec.replyToMessageId,
        state: rec.phase,
        error: rec.error || rec.phase,
      });
      phone?.emitActivity({
        assistantId: rec.assistantId, channel: "feishu", threadId, phase: rec.phase,
        turnId: JSON.stringify([threadId, rec.replyToMessageId]), targetLabel: title,
        ...(rec.error ? { detail: rec.error.slice(0, 60) } : {}),
      });
    },
    recordSocialOutbound: (rec) => {
      const phone = opts.getSocialPhone?.();
      const stored = phone?.store.recordMessage({
        assistantId: rec.assistantId, bindingId: rec.bindingId, connectorId: rec.connectorId, channel: "feishu",
        roomId: rec.roomId, externalThreadId: rec.externalThreadId, chatType: rec.chatType,
        senderKind: "assistant", senderName: rec.senderName, text: rec.text,
        externalMessageId: rec.externalMessageId, replyToMessageId: rec.replyToMessageId,
        deliveryState: "sent", statusTag: "自动回复",
      });
      if (stored && !stored.deduplicated) phone?.emitActivity({
        assistantId:rec.assistantId, channel:"feishu", threadId:stored.thread.id, phase:"sent",
        turnId:JSON.stringify([stored.thread.id, rec.replyToMessageId]), targetLabel:stored.thread.title,
      });
    },
    notifyOwnerEscalation: async (info) => {
      opts.onSocialEscalation?.(info);
      opts.onEvent?.("warn", "feishu group escalated to owner", {
        bindingId: info.bindingId, roomId: info.roomId, messageId: info.messageId,
        reason: info.reason, ...(info.approvalId ? { approvalId: info.approvalId } : {}),
      });
    },
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.arbiterDeadlineMs !== undefined ? { arbiterDeadlineMs: opts.arbiterDeadlineMs } : {}),
    ...(opts.arbiterCoalesceMs !== undefined ? { arbiterCoalesceMs: opts.arbiterCoalesceMs } : {}),
    ...(opts.progressDelayMs !== undefined ? { progressDelayMs: opts.progressDelayMs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
  });
  coordinator.reconcileStaleProjectBindings();
  coordinator.syncLegacyFeishuConnectors();
  return coordinator;
}
