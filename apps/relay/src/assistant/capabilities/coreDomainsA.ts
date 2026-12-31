/**
 * Core Software Capability Modules (Part A):
 *  1. `assistants`    — Collab bots list/detail/create/update/bind_space/toggle/delete
 *  2. `feishu`        — Feishu bot status/config check/plain-text send/contacts & chats query
 *  3. `spaces_agents` — Host spaces list/create/rename, agents list/status/dispatch/resume
 *  4. `tasks`         — Cloud calendar tasks list/create/update/complete/delete
 */
import { randomUUID } from "node:crypto";
import {
  BOT_EXECUTION_MODES,
  BOT_THINKING_EFFORTS,
  UNBOUND_BOT_REPO,
  type BotThinkingEffort,
  type ProjectBotRecord,
  type WorkspaceTask,
} from "@herdr-pocket/protocol";
type BotExecutionMode = (typeof BOT_EXECUTION_MODES)[number];
import type { CapabilityModule, PublicCollabBotSummary } from "./types.ts";
import { redactOutboundSecrets } from "../outboundGateway.ts";

const S = (description: string) => ({ type: "string", description });
const N = (description: string) => ({ type: "number", description });
const B = (description: string) => ({ type: "boolean", description });
const OBJ = (properties: Record<string, unknown>, required?: string[]): Record<string, unknown> =>
  required?.length ? { type: "object", properties, required } : { type: "object", properties };

/** Projects ONLY public config metadata for a collab bot (strictly never leaks private memory/notes). */
export function toPublicCollabBotSummary(bot: ProjectBotRecord): PublicCollabBotSummary {
  return {
    projectId: bot.projectId,
    name: bot.name,
    ...(bot.specialty ? { specialty: bot.specialty } : {}),
    ...(bot.roleKind ? { roleKind: bot.roleKind } : {}),
    enabled: bot.enabled !== false,
    executionMode: bot.executionMode ?? "follow_main",
    ...(bot.thinkingEffort ? { thinkingEffort: bot.thinkingEffort } : {}),
    ...(bot.providerId ? { providerId: bot.providerId } : {}),
    ...(bot.model ? { model: bot.model } : {}),
    ...(bot.acpDeviceId ? { acpDeviceId: bot.acpDeviceId } : {}),
    ...(bot.acpHarness ? { acpHarness: bot.acpHarness } : {}),
    ...(bot.acpModel ? { acpModel: bot.acpModel } : {}),
    ...(bot.deviceId ? { deviceId: bot.deviceId } : {}),
    ...(bot.spaceId ? { spaceId: bot.spaceId } : {}),
    ...(bot.spaceName ? { spaceName: bot.spaceName } : {}),
    ...(bot.boundAgentKey ? { boundAgentKey: bot.boundAgentKey } : {}),
    ...(bot.repoPath && bot.repoPath !== UNBOUND_BOT_REPO ? { repoPath: bot.repoPath } : {}),
  };
}

function findCollabBot(
  bots: readonly ProjectBotRecord[],
  ref: string,
): { bot?: ProjectBotRecord; error?: string } {
  const key = ref.trim();
  if (!key) return { error: "请提供协作助理的名称或 projectId。" };
  const exact = bots.filter((b) => b.projectId === key || b.name === key);
  if (exact.length === 1) return { bot: exact[0] };
  if (exact.length > 1) return { error: `存在多位名为「${key}」的协作助理，请指定 projectId。` };
  const lower = key.toLowerCase();
  const fuzzy = bots.filter((b) => b.name.toLowerCase() === lower || b.projectId.toLowerCase() === lower);
  if (fuzzy.length === 1) return { bot: fuzzy[0] };
  return { error: `未找到协作助理「${key}」。` };
}

function todayDateKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function createAssistantsCapabilityModule(): CapabilityModule {
  return {
    id: "core.assistants",
    domain: "assistants",
    title: "协作助理管理",
    summary: "查看、创建、修改、绑定空间、启停与删除协作助理（仅暴露公开配置，绝不读取私有记忆）。",
    actions: [
      {
        name: "list",
        title: "查看协作助理列表",
        description: "列出全部协作助理及绑定空间、启停状态与模型模式。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({}),
        execute: ({ services }) => {
          const { bots, activeProjectId } = services.projectBots.listBots();
          const list = bots.map(toPublicCollabBotSummary);
          const summary = list.length
            ? `当前共有 ${list.length} 位协作助理：${list.map((b) => `${b.name}(${b.enabled ? "启用" : "停用"}${b.spaceName ? `·${b.spaceName}` : ""})`).join("、")}`
            : "当前还没有创建任何协作助理。";
          return { summary, data: { bots: list, activeProjectId, total: list.length } };
        },
      },
      {
        name: "detail",
        title: "查看协作助理详情",
        description: "按名称或 projectId 查看一位协作助理的公开配置与专长。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({ target: S("协作助理名称或 projectId") }, ["target"]),
        execute: ({ services }, args) => {
          const { bots } = services.projectBots.listBots();
          const found = findCollabBot(bots, String(args.target ?? ""));
          if (!found.bot) return { ok: false, errorCode: "not_found", error: found.error, summary: found.error! };
          const detail = toPublicCollabBotSummary(found.bot);
          return { summary: `协作助理「${detail.name}」（${detail.enabled ? "启用" : "停用"}）`, data: { bot: detail } };
        },
      },
      {
        name: "create",
        title: "创建协作助理",
        description: "创建一位新的协作助理（可设专长、模型与可选空间绑定）。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          name: S("协作助理名称"),
          specialty: S("可选：专长或职责"),
          executionMode: { type: "string", enum: [...BOT_EXECUTION_MODES], description: "可选：执行模式" },
          thinkingEffort: { type: "string", enum: [...BOT_THINKING_EFFORTS], description: "可选：推理强度" },
          providerId: S("可选：云端服务商 ID"),
          model: S("可选：云端模型 ID"),
          deviceId: S("可选：绑定电脑 ID"),
          spaceId: S("可选：绑定空间 ID"),
          spaceName: S("可选：绑定空间名称"),
          repoPath: S("可选：项目仓库路径"),
        }, ["name"]),
        execute: ({ services }, args) => {
          const name = String(args.name ?? "").trim();
          const existing = services.projectBots.listBots().bots;
          if (existing.some((b) => b.name === name)) {
            return { ok: false, errorCode: "conflict", error: `已存在同名协作助理「${name}」。`, summary: `已存在同名协作助理「${name}」。` };
          }
          const created = services.projectBots.createBot({
            name,
            repoPath: typeof args.repoPath === "string" && args.repoPath.trim() ? args.repoPath.trim() : UNBOUND_BOT_REPO,
            roleKind: typeof args.spaceId === "string" && args.spaceId.trim() ? "project" : "specialist",
            advisorEnabled: false,
            allowedTools: [],
            ...(typeof args.specialty === "string" && args.specialty.trim() ? { specialty: args.specialty.trim() } : {}),
            ...(typeof args.executionMode === "string" ? { executionMode: args.executionMode as BotExecutionMode } : {}),
            ...(typeof args.thinkingEffort === "string" ? { thinkingEffort: args.thinkingEffort as BotThinkingEffort } : {}),
            ...(typeof args.providerId === "string" && args.providerId.trim() ? { providerId: args.providerId.trim() } : {}),
            ...(typeof args.model === "string" && args.model.trim() ? { model: args.model.trim() } : {}),
            ...(typeof args.deviceId === "string" && args.deviceId.trim() ? { deviceId: args.deviceId.trim() } : {}),
            ...(typeof args.spaceId === "string" && args.spaceId.trim() ? { spaceId: args.spaceId.trim() } : {}),
            ...(typeof args.spaceName === "string" && args.spaceName.trim() ? { spaceName: args.spaceName.trim() } : {}),
          });
          const pub = toPublicCollabBotSummary(created);
          return { summary: `已创建协作助理「${pub.name}」（id=${pub.projectId}）。`, data: { bot: pub } };
        },
      },
      {
        name: "update",
        title: "更新协作助理",
        description: "更新协作助理名称、专长、工作原则、推理强度或模型配置。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          target: S("协作助理名称或 projectId"),
          name: S("可选：新名称"),
          specialty: S("可选：新专长"),
          soul: S("可选：新工作原则/人设"),
          executionMode: { type: "string", enum: [...BOT_EXECUTION_MODES], description: "可选：执行模式" },
          thinkingEffort: { type: "string", enum: [...BOT_THINKING_EFFORTS], description: "可选：推理强度" },
          providerId: S("可选：云端服务商 ID"),
          model: S("可选：云端模型 ID"),
          enabled: B("可选：启用或停用"),
        }, ["target"]),
        execute: ({ services }, args) => {
          const found = findCollabBot(services.projectBots.listBots().bots, String(args.target ?? ""));
          if (!found.bot) return { ok: false, errorCode: "not_found", error: found.error, summary: found.error! };
          const patch: Record<string, unknown> = {};
          for (const key of ["name", "specialty", "executionMode", "thinkingEffort", "providerId", "model"] as const) {
            if (typeof args[key] === "string" && args[key].trim()) patch[key] = args[key].trim();
          }
          if (typeof args.enabled === "boolean") patch.enabled = args.enabled;
          const profile = services.projectBots.store.collaboration.archives.read(found.bot.projectId);
          const privatePatch = typeof args.soul === "string" ? { revision: profile.revision, soul: args.soul } : undefined;
          const updated = services.projectBots.updateCollabBot(found.bot.projectId, patch, privatePatch);
          const pub = toPublicCollabBotSummary(updated.bot);
          return { summary: `已更新协作助理「${pub.name}」。`, data: { bot: pub } };
        },
      },
      {
        name: "bind_space",
        title: "绑定协作助理空间",
        description: "将协作助理关联到指定电脑的工作空间或会话。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          target: S("协作助理名称或 projectId"),
          deviceId: S("目标电脑 ID 或名称"),
          spaceId: S("空间 ID"),
          spaceName: S("可选：空间名称"),
          repoPath: S("可选：仓库目录路径"),
          boundAgentKey: S("可选：绑定会话 key"),
        }, ["target", "deviceId"]),
        execute: ({ services }, args) => {
          const found = findCollabBot(services.projectBots.listBots().bots, String(args.target ?? ""));
          if (!found.bot) return { ok: false, errorCode: "not_found", error: found.error, summary: found.error! };
          const resolvedDevice = services.getDevices().find(
            (d) => d.id === args.deviceId || d.name === args.deviceId,
          )?.id ?? String(args.deviceId).trim();
          const updated = services.projectBots.updateBot(found.bot.projectId, {
            deviceId: resolvedDevice,
            spaceId: typeof args.spaceId === "string" ? args.spaceId.trim() : "",
            spaceName: typeof args.spaceName === "string" ? args.spaceName.trim() : "",
            ...(typeof args.repoPath === "string" && args.repoPath.trim() ? { repoPath: args.repoPath.trim() } : {}),
            ...(typeof args.boundAgentKey === "string" ? { boundAgentKey: args.boundAgentKey.trim() } : {}),
          });
          const pub = toPublicCollabBotSummary(updated.bot);
          return { summary: `已将协作助理「${pub.name}」绑定到空间「${pub.spaceName || pub.spaceId || resolvedDevice}」。`, data: { bot: pub } };
        },
      },
      {
        name: "toggle",
        title: "启停协作助理",
        description: "启用或停用指定协作助理。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({ target: S("协作助理名称或 projectId"), enabled: B("true 启用，false 停用") }, ["target", "enabled"]),
        execute: ({ services }, args) => {
          const found = findCollabBot(services.projectBots.listBots().bots, String(args.target ?? ""));
          if (!found.bot) return { ok: false, errorCode: "not_found", error: found.error, summary: found.error! };
          const enabled = args.enabled === true;
          const updated = services.projectBots.updateBot(found.bot.projectId, { enabled });
          const pub = toPublicCollabBotSummary(updated.bot);
          return { summary: `已${enabled ? "启用" : "停用"}协作助理「${pub.name}」。`, data: { bot: pub } };
        },
      },
      {
        name: "delete",
        title: "删除协作助理",
        description: "删除指定协作助理及其绑定的话题与记忆。",
        risk: "destructive",
        ownerOnly: true,
        inputSchema: OBJ({ target: S("协作助理名称或 projectId") }, ["target"]),
        execute: ({ services }, args) => {
          const found = findCollabBot(services.projectBots.listBots().bots, String(args.target ?? ""));
          if (!found.bot) return { ok: false, errorCode: "not_found", error: found.error, summary: found.error! };
          const removed = services.projectBots.deleteBot(found.bot.projectId);
          return {
            ok: removed,
            summary: removed ? `已删除协作助理「${found.bot.name}」。` : `删除协作助理「${found.bot.name}」失败。`,
            data: { deleted: removed, projectId: found.bot.projectId, name: found.bot.name },
          };
        },
      },
    ],
  };
}

export function createFeishuCapabilityModule(): CapabilityModule {
  return {
    id: "core.feishu",
    domain: "feishu",
    title: "飞书自操作",
    summary: "查看飞书机器人状态、配置健康度检查、纯文本发送飞书消息、查询飞书联系人与群会话。",
    actions: [
      {
        name: "status",
        title: "查看飞书机器人状态",
        description: "查看当前已配置的飞书/Lark 连接器、在线状态、机器人名与机主配对状态。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({}),
        execute: ({ services }) => {
          const connectors = services.getConnectors().filter((c) => c.kind === "feishu");
          const items = connectors.map((c) => ({
            id: c.id,
            label: c.label,
            enabled: c.enabled !== false,
            region: c.region ?? "feishu",
            botName: c.botName,
            ownerPaired: Boolean(c.ownerPaired),
            connected: c.liveState === "connected" || c.lastTestOk === true,
            liveState: c.liveState ?? "unknown",
            lastTestMessage: c.lastTestMessage,
          }));
          const summary = items.length
            ? `已配置 ${items.length} 个飞书连接：${items.map((x) => `${x.botName || x.label}(${x.enabled ? (x.ownerPaired ? "已配对" : "未配对") : "已停用"})`).join("、")}`
            : "当前尚未配置任何飞书连接器。";
          return { summary, data: { connectors: items, total: items.length } };
        },
      },
      {
        name: "check_config",
        title: "检查飞书配置",
        description: "诊断飞书连接器配置缺项与连通性（绝不返回任何明文密钥）。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({ connectorId: S("可选：指定飞书连接器 ID") }),
        execute: async ({ services }, args) => {
          const connectors = services.getConnectors().filter((c) => c.kind === "feishu");
          const targetId = typeof args.connectorId === "string" && args.connectorId.trim() ? args.connectorId.trim() : undefined;
          const scoped = targetId ? connectors.filter((c) => c.id === targetId) : connectors;
          if (scoped.length === 0) {
            return {
              summary: "未配置飞书连接器，可在设置或连接卡片中接入飞书 App ID / App Secret。",
              data: { configured: false, issues: ["missing_feishu_connector"], checks: [] },
            };
          }
          const bridge = services.getFeishuBridge?.();
          const checks = [];
          for (const c of scoped) {
            const issues: string[] = [];
            if (c.enabled === false) issues.push("connector_disabled");
            if (!c.ownerPaired) issues.push("owner_not_paired");
            const live = bridge?.testConnector ? await bridge.testConnector(c.id).catch(() => null) : null;
            if (live && !live.ok) issues.push(live.message || "live_test_failed");
            checks.push({
              id: c.id,
              label: c.label,
              region: c.region ?? "feishu",
              enabled: c.enabled !== false,
              ownerPaired: Boolean(c.ownerPaired),
              ready: issues.length === 0,
              issues,
              ...(live ? { liveTest: { ok: live.ok, message: live.message, botName: live.botName } } : {}),
            });
          }
          const allReady = checks.every((x) => x.ready);
          return {
            summary: allReady ? `飞书配置检查通过（${checks.length} 个连接就绪）。` : `飞书配置存在待补项：${checks.flatMap((x) => x.issues).join("、")}。`,
            data: { configured: true, ready: allReady, checks },
          };
        },
      },
      {
        name: "send_text",
        title: "发送飞书纯文本消息",
        description: "通过已配对飞书机器人向机主私聊或指定群/会话发送纯文本消息。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          text: S("要发送的纯文本内容"),
          threadId: S("可选：目标 chat_id（oc_...）或 open_id（ou_...）；省略发给已配对机主私聊"),
          chatType: { type: "string", enum: ["dm", "group", "thread"], description: "可选：会话类型，默认 dm" },
          connectorId: S("可选：指定飞书连接器 ID"),
        }, ["text"]),
        execute: async ({ caller, services }, args) => {
          const rawText = String(args.text ?? "").trim();
          const scrubbedText = redactOutboundSecrets(services.vault ? services.vault.redactString(rawText) : rawText).trim();
          if (!scrubbedText) {
            return { ok: false, errorCode: "empty_text", error: "消息正文不能为空。", summary: "消息正文为空，未发送。" };
          }
          const threadId = typeof args.threadId === "string" && args.threadId.trim() ? args.threadId.trim() : undefined;
          const chatType = args.chatType === "group" || args.chatType === "thread" ? args.chatType : "dm";
          const connectorId = typeof args.connectorId === "string" && args.connectorId.trim() ? args.connectorId.trim() : undefined;
          const isExternalTarget = chatType === "group" || chatType === "thread" || Boolean(threadId);
          if (isExternalTarget && caller.humanApproved !== true) {
            return {
              ok: false,
              errorCode: "human_confirmation_required",
              error: "向飞书群聊、话题或指定联系人发送消息需经机主系统层审批确认，本次未发送。",
              summary: "已拦截未审批的飞书对外发送。",
            };
          }
          const humanConfirmed = isExternalTarget ? caller.humanApproved === true : true;
          const bridge = services.getFeishuBridge?.();
          if (bridge) {
            const res = await bridge.sendOutbound({
              text: scrubbedText,
              ...(threadId ? { threadId } : {}),
              chatType,
              ...(connectorId ? { connectorId } : {}),
              humanConfirmed,
            });
            return {
              ok: res.ok,
              summary: res.ok ? `已通过飞书发送纯文本消息（${res.sentChunks} 段）。` : `飞书发送失败：${res.error ?? "unknown"}`,
              data: res,
              ...(res.ok ? {} : { error: res.error ?? "feishu_send_failed", errorCode: res.error ?? "feishu_send_failed" }),
            };
          }
          if (services.sendOutboundFeishu) {
            const res = await services.sendOutboundFeishu({
              text: scrubbedText,
              threadId,
              chatType,
              connectorId,
              humanConfirmed,
            });
            return {
              ok: res.ok,
              summary: res.ok ? "已通过飞书通道发送纯文本消息。" : `飞书发送失败：${res.error ?? "unknown"}`,
              data: res,
              ...(res.ok ? {} : { error: res.error ?? "feishu_send_failed", errorCode: res.error ?? "feishu_send_failed" }),
            };
          }
          return { ok: false, errorCode: "feishu_not_connected", error: "当前中继未挂载飞书通道适配器。", summary: "未挂载飞书通道适配器。" };
        },
      },
      {
        name: "list_contacts_chats",
        title: "查询飞书联系人与群会话",
        description: "只读查询飞书群聊/联系人列表（优先走飞书授权查询，未授权个人 OAuth 时返回已知活跃飞书会话）。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({
          action: { type: "string", enum: ["list_chats", "search_contacts", "list_messages"], description: "可选：查询类型，默认 list_chats" },
          query: S("可选：联系人或会话关键词"),
          chatId: S("可选：查消息时的目标 chat_id"),
          connectorId: S("可选：指定飞书连接器 ID"),
          limit: N("可选：返回上限，默认 20"),
        }),
        execute: async ({ services }, args) => {
          const action =
            args.action === "search_contacts" || args.action === "list_messages" ? args.action : "list_chats";
          const resource: "chats" | "messages" | "contacts" =
            action === "search_contacts" ? "contacts" : action === "list_messages" ? "messages" : "chats";
          const query = typeof args.query === "string" && args.query.trim() ? args.query.trim() : undefined;
          const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(50, Math.floor(args.limit)) : 20;
          const bridge = services.getFeishuBridge?.();
          if (bridge?.queryUserReadOnly) {
            const res = await bridge.queryUserReadOnly({
              resource,
              ...(typeof args.connectorId === "string" && args.connectorId.trim() ? { connectorId: args.connectorId.trim() } : {}),
              ...(typeof args.chatId === "string" && args.chatId.trim() ? { chatId: args.chatId.trim() } : {}),
              ...(query ? { query } : {}),
              pageSize: limit,
            });
            if (res.ok) {
              const items = res.items ?? [];
              return { summary: `查询到 ${items.length} 条飞书${action === "search_contacts" ? "联系人" : "会话/消息"}记录。`, data: { source: "feishu_user_oauth", items } };
            }
          }
          const threads = (services.getSocialPhone?.()?.getState().threads ?? [])
            .filter((t) => t.channel === "feishu")
            .filter((t) => !query || `${t.title ?? ""} ${t.roomId}`.toLowerCase().includes(query.toLowerCase()))
            .slice(0, limit)
            .map((t) => ({ threadId: t.id, roomId: t.roomId, chatType: t.chatType, title: t.title, unreadCount: t.unreadCount }));
          return {
            summary: threads.length
              ? `从已同步飞书会话查到 ${threads.length} 个会话。`
              : "当前暂无已同步飞书会话（如需查通讯录全量联系人，请先完成飞书个人只读授权）。",
            data: { source: "social_phone_threads", items: threads },
          };
        },
      },
    ],
  };
}

export function createSpacesAgentsCapabilityModule(): CapabilityModule {
  return {
    id: "core.spaces_agents",
    domain: "spaces_agents",
    title: "空间与 Agent 管理",
    summary: "查看/新建/改名工作空间，查看 Agent 列表与状态、派活及恢复历史会话。",
    actions: [
      {
        name: "list_spaces",
        title: "查看工作空间",
        description: "查看指定在线电脑或全部在线电脑的工作空间与标签。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({ device: S("可选：电脑名或 ID") }),
        execute: async ({ services }, args) => {
          const onlineHosts = services.getDevices().filter((d) => d.kind === "host" && d.online);
          if (onlineHosts.length === 0) {
            return { summary: "当前没有在线电脑。", data: { spaces: [] } };
          }
          const devId = typeof args.device === "string" && args.device.trim()
            ? services.resolveHostDeviceId(args.device)
            : onlineHosts[0]!.id;
          const layout = await services.callHost<{ spaces?: unknown[] }>(devId, "herdr.layout", {});
          const spaces = Array.isArray(layout?.spaces) ? layout.spaces : [];
          return {
            summary: `「${services.deviceName(devId)}」共有 ${spaces.length} 个空间。`,
            data: { deviceId: devId, deviceName: services.deviceName(devId), spaces },
          };
        },
      },
      {
        name: "create_space",
        title: "新建工作空间",
        description: "在指定在线电脑上创建新工作空间。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          device: S("可选：电脑名或 ID（默认首台在线电脑）"),
          name: S("新空间名称"),
          folder: S("可选：工作目录"),
          launcher: S("可选：启动程序 ID，默认 shell"),
        }, ["name"]),
        execute: async ({ services }, args) => {
          const devId = services.resolveHostDeviceId(args.device);
          const res = await services.callHost(devId, "agent.create", {
            spaceName: String(args.name).trim(),
            launcher: typeof args.launcher === "string" && args.launcher.trim() ? args.launcher.trim() : "shell",
            ...(typeof args.folder === "string" && args.folder.trim() ? { cwd: args.folder.trim() } : {}),
          });
          return { summary: `已在「${services.deviceName(devId)}」新建空间「${String(args.name).trim()}」。`, data: { deviceId: devId, result: res } };
        },
      },
      {
        name: "rename_space",
        title: "重命名工作空间",
        description: "修改指定电脑上工作空间的名称。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({ device: S("可选：电脑名或 ID"), space: S("原空间 ID 或名称"), name: S("新空间名称") }, ["space", "name"]),
        execute: async ({ services }, args) => {
          const devId = services.resolveHostDeviceId(args.device);
          const res = await services.callHost(devId, "herdr.command", {
            command: "space.rename",
            args: { space: String(args.space).trim(), name: String(args.name).trim() },
          });
          return { summary: `已将空间「${String(args.space).trim()}」改名为「${String(args.name).trim()}」。`, data: { deviceId: devId, result: res } };
        },
      },
      {
        name: "list_agents",
        title: "查看 Agent 列表",
        description: "列出在线电脑上的运行中及空闲 Agent。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({
          status: { type: "string", enum: ["all", "blocked", "working", "done", "idle"], description: "可选：状态筛选" },
          device: S("可选：电脑名或 ID"),
          query: S("可选：关键词筛选"),
        }),
        execute: ({ services }, args) => {
          let agents = services.getAgents().filter((a) => !a.isShell);
          if (typeof args.status === "string" && args.status !== "all") {
            agents = agents.filter((a) => a.status === args.status);
          }
          if (typeof args.device === "string" && args.device.trim()) {
            const devId = services.resolveHostDeviceId(args.device);
            agents = agents.filter((a) => a.deviceId === devId);
          }
          if (typeof args.query === "string" && args.query.trim()) {
            const q = args.query.trim().toLowerCase();
            agents = agents.filter((a) => `${a.title ?? ""} ${a.harness} ${a.cwd ?? ""} ${a.where ?? ""}`.toLowerCase().includes(q));
          }
          const list = agents.slice(0, 40).map((a) => ({
            key: a.key,
            deviceId: a.deviceId,
            deviceName: services.deviceName(a.deviceId),
            title: a.title,
            harness: a.harness,
            status: a.status,
            cwd: a.cwd,
            where: a.where,
          }));
          return { summary: `当前共有 ${list.length} 个符合条件的 Agent。`, data: { agents: list, total: agents.length } };
        },
      },
      {
        name: "agent_status",
        title: "查看单个 Agent 状态",
        description: "按 key、标题或简称查询指定 Agent 的实时状态。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({ agent: S("Agent key、标题或简称") }, ["agent"]),
        execute: ({ services }, args) => {
          const ref = String(args.agent ?? "").trim();
          const target = services.resolveAgent
            ? services.resolveAgent(ref)
            : services.getAgents().find((a) => a.key === ref || a.localId === ref || a.title === ref);
          if (!target) return { ok: false, errorCode: "not_found", error: `未找到 Agent「${ref}」。`, summary: `未找到 Agent「${ref}」。` };
          return {
            summary: `Agent「${target.title || target.localId}」（${target.harness}）当前状态：${target.status}。`,
            data: { agent: target },
          };
        },
      },
      {
        name: "dispatch_agent",
        title: "向 Agent 派活",
        description: "向目标 Agent 发送指令并回车执行。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({ agent: S("目标 Agent key、标题或简称"), text: S("要发送的任务指令") }, ["agent", "text"]),
        execute: async ({ services }, args) => {
          const ref = String(args.agent ?? "").trim();
          const target = services.resolveAgent
            ? services.resolveAgent(ref)
            : services.getAgents().find((a) => a.key === ref || a.localId === ref || a.title === ref);
          if (!target) return { ok: false, errorCode: "not_found", error: `未找到 Agent「${ref}」。`, summary: `未找到 Agent「${ref}」。` };
          const text = String(args.text ?? "").trim();
          const res = await services.callHost(target.deviceId, "agent.send", {
            agentKey: target.key,
            localId: target.localId,
            text,
            enter: true,
          });
          return { summary: `已向 Agent「${target.title || target.localId}」派发任务。`, data: { agentKey: target.key, result: res } };
        },
      },
      {
        name: "resume_session",
        title: "恢复历史会话",
        description: "将已关闭的历史会话重新打开为活跃 Agent。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({ session: S("历史会话 key"), device: S("可选：目标电脑名或 ID"), space: S("可选：目标空间 ID") }, ["session"]),
        execute: async ({ services }, args) => {
          const devId = services.resolveHostDeviceId(args.device);
          const session = String(args.session ?? "").trim();
          const res = await services.callHost(devId, "session.resume", {
            session,
            ...(typeof args.space === "string" && args.space.trim() ? { space: args.space.trim() } : {}),
          });
          return { summary: `已在「${services.deviceName(devId)}」恢复会话「${session}」。`, data: { deviceId: devId, session, result: res } };
        },
      },
    ],
  };
}

export function createTasksCapabilityModule(): CapabilityModule {
  return {
    id: "core.tasks",
    domain: "tasks",
    title: "任务与日程管理",
    summary: "查看、创建、更新、完成与删除云端日历待办任务。",
    actions: [
      {
        name: "list",
        title: "查看任务列表",
        description: "列出云端任务，支持按状态、日期与关键词筛选。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({
          status: { type: "string", enum: ["todo", "doing", "review", "done"], description: "可选：状态筛选" },
          dateKey: S("可选：YYYY-MM-DD 或 backlog"),
          query: S("可选：标题或备注关键词"),
        }),
        execute: ({ services }, args) => {
          if (!services.workspace) return { ok: false, errorCode: "workspace_unavailable", error: "任务存储未初始化。", summary: "任务存储未初始化。" };
          let tasks = services.workspace.listTasks().map((e) => e.task);
          if (typeof args.status === "string" && args.status) tasks = tasks.filter((t) => t.status === args.status);
          if (typeof args.dateKey === "string" && args.dateKey.trim()) tasks = tasks.filter((t) => t.dateKey === args.dateKey);
          if (typeof args.query === "string" && args.query.trim()) {
            const q = args.query.trim().toLowerCase();
            tasks = tasks.filter((t) => `${t.title} ${t.notes ?? ""} ${t.goal ?? ""}`.toLowerCase().includes(q));
          }
          return {
            summary: tasks.length ? `共查到 ${tasks.length} 条任务。` : "暂无符合条件的任务。",
            data: { tasks, total: tasks.length },
          };
        },
      },
      {
        name: "create",
        title: "创建任务",
        description: "新增一条云端任务并同步到桌面与手机。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          title: S("任务标题"),
          dateKey: S("可选：YYYY-MM-DD 或 backlog，默认今日"),
          scheduledTime: S("可选：HH:MM 或 HH:MM-HH:MM"),
          priority: { type: "string", enum: ["p0", "p1", "p2"], description: "可选：优先级，默认 p1" },
          status: { type: "string", enum: ["todo", "doing", "review", "done"], description: "可选：状态，默认 todo" },
          goal: S("可选：目标说明"),
          notes: S("可选：备注"),
        }, ["title"]),
        execute: ({ services }, args) => {
          if (!services.workspace) return { ok: false, errorCode: "workspace_unavailable", error: "任务存储未初始化。", summary: "任务存储未初始化。" };
          const now = services.now();
          const task: WorkspaceTask = {
            id: `task_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
            title: String(args.title ?? "").trim(),
            dateKey: typeof args.dateKey === "string" && args.dateKey.trim() ? args.dateKey.trim() : todayDateKey(now),
            ...(typeof args.scheduledTime === "string" && args.scheduledTime.trim() ? { scheduledTime: args.scheduledTime.trim() } : {}),
            status: (args.status === "doing" || args.status === "review" || args.status === "done" ? args.status : "todo"),
            priority: (args.priority === "p0" || args.priority === "p2" ? args.priority : "p1"),
            source: "assistant",
            ...(typeof args.goal === "string" && args.goal.trim() ? { goal: args.goal.trim() } : {}),
            ...(typeof args.notes === "string" && args.notes.trim() ? { notes: args.notes.trim() } : {}),
            createdAt: now,
            updatedAt: now,
          };
          const row = services.workspace.upsertTask(task);
          services.broadcastWorkspaceRow?.(row);
          return { summary: `已创建任务「${task.title}」（${task.dateKey}）。`, data: { task } };
        },
      },
      {
        name: "update",
        title: "更新任务",
        description: "修改已有任务的标题、状态、优先级、日期或备注。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          id: S("任务 ID"),
          title: S("可选：新标题"),
          dateKey: S("可选：新日期"),
          scheduledTime: S("可选：新时段"),
          status: { type: "string", enum: ["todo", "doing", "review", "done"], description: "可选：新状态" },
          priority: { type: "string", enum: ["p0", "p1", "p2"], description: "可选：新优先级" },
          notes: S("可选：新备注"),
          goal: S("可选：新目标"),
        }, ["id"]),
        execute: ({ services }, args) => {
          if (!services.workspace) return { ok: false, errorCode: "workspace_unavailable", error: "任务存储未初始化。", summary: "任务存储未初始化。" };
          const cur = services.workspace.getTask(String(args.id ?? "").trim());
          if (!cur) return { ok: false, errorCode: "not_found", error: "未找到对应任务。", summary: "未找到对应任务。" };
          const next: WorkspaceTask = {
            ...cur.task,
            ...(typeof args.title === "string" && args.title.trim() ? { title: args.title.trim() } : {}),
            ...(typeof args.dateKey === "string" && args.dateKey.trim() ? { dateKey: args.dateKey.trim() } : {}),
            ...(typeof args.scheduledTime === "string" ? { scheduledTime: args.scheduledTime.trim() } : {}),
            ...(args.status === "todo" || args.status === "doing" || args.status === "review" || args.status === "done" ? { status: args.status } : {}),
            ...(args.priority === "p0" || args.priority === "p1" || args.priority === "p2" ? { priority: args.priority } : {}),
            ...(typeof args.notes === "string" ? { notes: args.notes } : {}),
            ...(typeof args.goal === "string" ? { goal: args.goal } : {}),
            updatedAt: services.now(),
          };
          const row = services.workspace.upsertTask(next);
          services.broadcastWorkspaceRow?.(row);
          return { summary: `已更新任务「${next.title}」（状态：${next.status}）。`, data: { task: next } };
        },
      },
      {
        name: "complete",
        title: "完成任务",
        description: "将指定任务标记为已完成（done），可选附带执行结论。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({ id: S("任务 ID"), executionResult: S("可选：完成结论") }, ["id"]),
        execute: ({ services }, args) => {
          if (!services.workspace) return { ok: false, errorCode: "workspace_unavailable", error: "任务存储未初始化。", summary: "任务存储未初始化。" };
          const cur = services.workspace.getTask(String(args.id ?? "").trim());
          if (!cur) return { ok: false, errorCode: "not_found", error: "未找到对应任务。", summary: "未找到对应任务。" };
          const now = services.now();
          const execText = typeof args.executionResult === "string" && args.executionResult.trim() ? args.executionResult.trim() : undefined;
          const next: WorkspaceTask = {
            ...cur.task,
            status: "done",
            ...(execText ? { trace: { messages: cur.task.trace?.messages ?? [], ...cur.task.trace, executionResult: execText } } : {}),
            updatedAt: now,
          };
          const row = services.workspace.upsertTask(next);
          services.broadcastWorkspaceRow?.(row);
          return { summary: `已完成任务「${next.title}」。`, data: { task: next } };
        },
      },
      {
        name: "delete",
        title: "删除任务",
        description: "删除一条云端任务。",
        risk: "destructive",
        ownerOnly: true,
        inputSchema: OBJ({ id: S("任务 ID") }, ["id"]),
        execute: ({ services }, args) => {
          if (!services.workspace) return { ok: false, errorCode: "workspace_unavailable", error: "任务存储未初始化。", summary: "任务存储未初始化。" };
          const id = String(args.id ?? "").trim();
          const row = services.workspace.deleteTask(id);
          if (!row) return { ok: false, errorCode: "not_found", error: "未找到对应任务。", summary: "未找到对应任务。" };
          services.broadcastWorkspaceRow?.(row);
          return { summary: `已删除任务 ${id}。`, data: { deleted: true, id } };
        },
      },
    ],
  };
}
