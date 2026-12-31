/**
 * Core Software Capability Modules (Part B):
 *  5. `memory`            — Unified dual-tier memory (= memo) search/core/create/update/delete
 *  6. `quotas_accounts`   — Subscription quotas & account pool status/switch/recover/pricing
 *  7. `plugins_skills`    — Extension plugins & lazy skill playbooks list/toggle/load
 *  8. `devices_browser`   — Online devices status, AI browser spaces list/close cleanup
 *  9. `partners_settings` — Tea House partners list & safe app/assistant settings read/update
 */
import {
  ALL_ASSISTANT_PLUGIN_IDS,
  createBuiltinPricingCatalogSnapshot,
  isManagedAccountProvider,
  normalizeManagedAccountProvider,
  resolveModelPricing,
  sanitizeRegisteredAccountView,
  type AccountsListResult,
  type AssistantPluginId,
  type UnifiedMemoryCategory,
} from "@herdr-pocket/protocol";
import {
  ACCOUNT_LIST_RPC_TIMEOUT_MS,
  executeSwitchAccountAndRecoverTool,
} from "../accountRecoveryTools.ts";
import { getActiveTeaToolsRuntime } from "../teaTools.ts";
import type { CapabilityModule } from "./types.ts";

const S = (description: string) => ({ type: "string", description });
const N = (description: string) => ({ type: "number", description });
const B = (description: string) => ({ type: "boolean", description });
const SA = (description: string) => ({ type: "array", items: { type: "string" }, description });
const OBJ = (properties: Record<string, unknown>, required?: string[]): Record<string, unknown> =>
  required?.length ? { type: "object", properties, required } : { type: "object", properties };

const VALID_PLUGIN_SET = new Set<string>(ALL_ASSISTANT_PLUGIN_IDS);

export function createMemoryCapabilityModule(): CapabilityModule {
  return {
    id: "core.memory",
    domain: "memory",
    title: "统一双层记忆（备忘录）",
    summary: "在统一双层记忆（常驻核心 + FTS5 召回备忘）中检索、置顶、新增、更新与删除。",
    actions: [
      {
        name: "search",
        title: "检索统一记忆",
        description: "使用 SQLite FTS5 混合检索统一记忆与备忘录。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({
          query: S("搜索关键词"),
          limit: N("可选：返回上限，默认 10"),
          category: S("可选：分类筛选"),
        }, ["query"]),
        execute: ({ services }, args) => {
          const query = String(args.query ?? "").trim();
          const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(30, Math.floor(args.limit)) : 10;
          const res = services.unifiedMemory.search({
            query,
            limit,
            ...(typeof args.category === "string" && args.category.trim()
              ? { category: args.category.trim() as UnifiedMemoryCategory }
              : {}),
          });
          return {
            summary: res.hits.length ? `命中 ${res.hits.length} 条相关记忆。` : "未命中相关记忆。",
            data: { hits: res.hits, total: res.hits.length, engine: res.engine, queryMs: res.queryMs },
          };
        },
      },
      {
        name: "list_core",
        title: "查看常驻置顶记忆",
        description: "列出 Tier-1 常驻核心与置顶记忆（以及 Token 预算使用情况）。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({ limit: N("可选：条数上限，默认 20") }),
        execute: ({ services }, args) => {
          const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(50, Math.floor(args.limit)) : 20;
          const res = services.unifiedMemory.list({ tier: "core", limit });
          return {
            summary: `当前共有 ${res.items.length} 条常驻核心记忆（预算 ${res.coreBudget.usedTokens}/${res.coreBudget.budgetTokens} tokens）。`,
            data: { items: res.items, coreBudget: res.coreBudget, revision: res.revision },
          };
        },
      },
      {
        name: "create",
        title: "新增或整合记忆",
        description: "向统一双层记忆写入事实、偏好或备忘（支持 pinned 常驻置顶）。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          content: S("记忆或备忘正文"),
          summary: S("可选：简短标题"),
          category: S("可选：分类（core / preference / project / people / memo / event）"),
          pinned: B("是否置顶为 Tier-1 常驻核心"),
          tags: SA("可选：标签列表"),
          topicKey: S("可选：主题演进键"),
        }, ["content"]),
        execute: ({ services }, args) => {
          const res = services.unifiedMemory.write(
            {
              content: String(args.content ?? "").trim(),
              ...(typeof args.summary === "string" && args.summary.trim() ? { summary: args.summary.trim() } : {}),
              ...(typeof args.category === "string" && args.category.trim()
                ? { category: args.category.trim() as UnifiedMemoryCategory }
                : {}),
              ...(typeof args.pinned === "boolean" ? { pinned: args.pinned } : {}),
              ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
              ...(typeof args.topicKey === "string" && args.topicKey.trim() ? { topicKey: args.topicKey.trim() } : {}),
              origin: "assistant",
            },
            { authority: "owner", explicitRemember: true },
          );
          return {
            summary: `已写入记忆（动作：${res.action}，id=${res.item.id}${res.item.pinned ? "，已置顶" : ""}）。`,
            data: { action: res.action, item: res.item, coreBudget: res.coreBudget },
          };
        },
      },
      {
        name: "update",
        title: "更新或置顶记忆",
        description: "按 ID 修改已有记忆内容、分类或切换常驻置顶状态。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          id: S("记忆 ID"),
          content: S("可选：新正文"),
          summary: S("可选：新短标题"),
          pinned: B("可选：置顶或取消置顶"),
          tags: SA("可选：新标签列表"),
        }, ["id"]),
        execute: ({ services }, args) => {
          const res = services.unifiedMemory.update(String(args.id ?? "").trim(), {
            ...(typeof args.content === "string" ? { content: args.content } : {}),
            ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
            ...(typeof args.pinned === "boolean" ? { pinned: args.pinned } : {}),
            ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
          });
          return {
            summary: `已更新记忆 ${res.item.id}${res.item.pinned ? "（常驻置顶）" : ""}。`,
            data: { item: res.item, coreBudget: res.coreBudget },
          };
        },
      },
      {
        name: "delete",
        title: "删除记忆",
        description: "按 ID 删除统一记忆及其关联备忘。",
        risk: "destructive",
        ownerOnly: true,
        inputSchema: OBJ({ id: S("记忆 ID") }, ["id"]),
        execute: ({ services }, args) => {
          const res = services.unifiedMemory.delete(String(args.id ?? "").trim());
          return { summary: `已删除记忆 ${res.removedId}。`, data: res };
        },
      },
    ],
  };
}

export function createQuotasAccountsCapabilityModule(): CapabilityModule {
  return {
    id: "core.quotas_accounts",
    domain: "quotas_accounts",
    title: "订阅额度、账号池与价格",
    summary: "查看多账号订阅额度池、一键原子切号、重拉受阻会话与查询模型价格表。",
    actions: [
      {
        name: "status",
        title: "查看订阅额度与账号池状态",
        description: "查询在线电脑已登记的 Claude / Codex / Antigravity 账号池与剩余额度。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({
          device: S("可选：电脑名或 ID"),
          provider: S("可选：claude / codex / google"),
          forceRefresh: B("可选：是否强制刷新上游额度"),
        }),
        execute: async ({ services }, args) => {
          const onlineHosts = services.getDevices().filter((d) => d.kind === "host" && d.online);
          const provider = typeof args.provider === "string" && args.provider.trim()
            ? normalizeManagedAccountProvider(args.provider)
            : undefined;
          const targetHosts = typeof args.device === "string" && args.device.trim()
            ? [services.resolveHostDeviceId(args.device)]
            : onlineHosts.map((d) => d.id);
          if (targetHosts.length === 0) {
            return { summary: "当前没有在线电脑，无法读取主机账号池。", data: { hosts: [] } };
          }
          const hosts: Array<{ deviceId: string; deviceName: string; accounts: unknown[]; error?: string }> = [];
          for (const id of targetHosts) {
            try {
              const res = await services.callHost<AccountsListResult>(
                id,
                "accounts.list",
                { ...(provider ? { provider } : {}), forceRefresh: args.forceRefresh === true },
                ACCOUNT_LIST_RPC_TIMEOUT_MS,
              );
              const accounts = (res?.accounts ?? []).map(sanitizeRegisteredAccountView);
              hosts.push({ deviceId: id, deviceName: services.deviceName(id), accounts });
            } catch (err) {
              hosts.push({
                deviceId: id,
                deviceName: services.deviceName(id),
                accounts: [],
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          const total = hosts.reduce((sum, h) => sum + h.accounts.length, 0);
          return { summary: `已汇总 ${hosts.length} 台电脑共 ${total} 个受管账号状态。`, data: { hosts, total } };
        },
      },
      {
        name: "switch_account",
        title: "一键切号并恢复受阻会话",
        description: "自动选择最高剩余额度号（或指定 accountId）原子切换并重拉受阻会话。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          provider: S("目标提供商：claude / codex / google（支持 agy/gemini 别名）"),
          device: S("可选：目标电脑名或 ID"),
          accountId: S("可选：指定目标账号槽位 ID"),
          recoverStuck: B("可选：是否重拉受阻会话，默认 true"),
          autoContinue: B("可选：重拉后是否自动续发继续，默认 true"),
        }, ["provider"]),
        execute: async ({ services }, args) => {
          const res = await executeSwitchAccountAndRecoverTool(
            {
              provider: args.provider,
              device: args.device,
              account_id: args.accountId,
              recover_stuck: args.recoverStuck,
              auto_continue: args.autoContinue,
            },
            {
              nowMs: services.now(),
              deviceName: (id) => services.deviceName(id),
              resolveDevice: (dev) => services.resolveHostDeviceId(dev),
              callRpc: (id, method, params, timeout) => services.callHost(id, method, params, timeout),
            },
          );
          return { summary: res.step, data: { text: res.out, actionCard: res.actionCard } };
        },
      },
      {
        name: "recover_stuck",
        title: "重拉额度受阻会话",
        description: "不切号或保持当前号，仅重拉指定提供商的额度受阻会话（健康会话 100% 跳过）。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          provider: S("目标提供商：claude / codex / google"),
          device: S("可选：目标电脑名或 ID"),
          autoContinue: B("可选：重拉后是否续发继续，默认 true"),
        }, ["provider"]),
        execute: async ({ services }, args) => {
          const provider = normalizeManagedAccountProvider(args.provider);
          if (!provider || !isManagedAccountProvider(provider)) {
            return { ok: false, errorCode: "invalid_provider", error: "不支持的提供商，请传 claude / codex / google。", summary: "提供商无效。" };
          }
          const devId = services.resolveHostDeviceId(args.device);
          const res = await services.callHost(devId, "accounts.switchAndRecover", {
            provider,
            recoverStuck: true,
            scope: "quota_stuck_only",
            autoContinue: args.autoContinue !== false,
            trigger: "assistant",
          });
          return { summary: `已触发「${services.deviceName(devId)}」上 ${provider} 受阻会话恢复。`, data: { deviceId: devId, provider, result: res } };
        },
      },
      {
        name: "pricing",
        title: "查看模型价格表",
        description: "查询内置/同步模型价格目录（输入/输出/缓存每百万 Token USD 价格）。",
        risk: "read",
        ownerOnly: false,
        inputSchema: OBJ({
          model: S("可选：查询单个指定模型 ID"),
          query: S("可选：按名称或提供商筛选"),
          limit: N("可选：返回上限，默认 20"),
        }),
        execute: (_ctx, args) => {
          const snap = createBuiltinPricingCatalogSnapshot();
          if (typeof args.model === "string" && args.model.trim()) {
            const matched = resolveModelPricing(args.model.trim(), snap.entries);
            if (!matched) {
              return { ok: false, errorCode: "not_found", error: `未找到模型「${args.model.trim()}」的价格条目。`, summary: `未找到模型「${args.model.trim()}」价格。` };
            }
            return {
              summary: `${matched.name}：输入 $${matched.inputPerM}/1M，输出 $${matched.outputPerM}/1M。`,
              data: { model: matched },
            };
          }
          const q = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
          const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(50, Math.floor(args.limit)) : 20;
          const entries = (q
            ? snap.entries.filter((e) => `${e.id} ${e.name} ${e.vendor}`.toLowerCase().includes(q))
            : snap.entries
          ).slice(0, limit);
          return {
            summary: `已返回 ${entries.length} 条模型价格参考（共 ${snap.entries.length} 条目录）。`,
            data: { entries, total: snap.entries.length },
          };
        },
      },
    ],
  };
}

export function createPluginsSkillsCapabilityModule(): CapabilityModule {
  return {
    id: "core.plugins_skills",
    domain: "plugins_skills",
    title: "扩展插件与技能手册",
    summary: "查看全部扩展插件启停状态、按需启停插件、查看与加载作业技能手册。",
    actions: [
      {
        name: "list",
        title: "查看插件与技能列表",
        description: "列出全部官方/SDK 插件启用状态及按需作业手册目录。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({}),
        execute: ({ services }) => {
          const enabledMap = services.getEnabledPlugins();
          const plugins = ALL_ASSISTANT_PLUGIN_IDS.map((id) => ({
            id,
            enabled: Boolean(enabledMap[id]),
          }));
          const skills = services.skills.list();
          const enabledCount = plugins.filter((p) => p.enabled).length;
          return {
            summary: `共 ${plugins.length} 个扩展插件（已启用 ${enabledCount} 个）及 ${skills.length} 份技能作业手册。`,
            data: { plugins, skills },
          };
        },
      },
      {
        name: "toggle_plugin",
        title: "启停扩展插件",
        description: "开启或关闭指定扩展插件。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          pluginId: { type: "string", enum: [...ALL_ASSISTANT_PLUGIN_IDS], description: "插件 ID" },
          enabled: B("true 启用，false 关闭"),
        }, ["pluginId", "enabled"]),
        execute: ({ services }, args) => {
          const pluginId = String(args.pluginId ?? "").trim();
          if (!VALID_PLUGIN_SET.has(pluginId)) {
            return { ok: false, errorCode: "invalid_plugin", error: `未知插件「${pluginId}」。`, summary: `未知插件「${pluginId}」。` };
          }
          const enabled = args.enabled === true;
          const next = services.updateSettings({ plugins: { [pluginId as AssistantPluginId]: enabled } }, "assistant");
          return {
            summary: `已${enabled ? "启用" : "停用"}插件「${pluginId}」。`,
            data: { pluginId, enabled, plugins: next.plugins },
          };
        },
      },
      {
        name: "load_skill",
        title: "加载技能作业手册",
        description: "按 ID 加载指定按需作业手册全文（Skill Playbook）。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({ id: S("技能手册 ID") }, ["id"]),
        execute: ({ services }, args) => {
          const id = String(args.id ?? "").trim();
          const playbook = services.skills.load(id);
          if (!playbook) {
            return { ok: false, errorCode: "not_found", error: `未找到技能手册「${id}」。`, summary: `未找到技能手册「${id}」。` };
          }
          return { summary: `已加载技能手册「${playbook.title}」。`, data: { playbook } };
        },
      },
    ],
  };
}

export function createDevicesBrowserCapabilityModule(): CapabilityModule {
  return {
    id: "core.devices_browser",
    domain: "devices_browser",
    title: "在线设备与浏览器空间",
    summary: "查看在线电脑与手机设备状态、查询浏览器空间/标签并执行关闭清理。",
    actions: [
      {
        name: "list_devices",
        title: "查看在线设备状态",
        description: "列出全部已配对电脑与手机的在线状态及运行中 Agent 数量。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({}),
        execute: ({ services }) => {
          const agents = services.getAgents();
          const devices = services.getDevices().map((d) => ({
            id: d.id,
            name: d.name,
            kind: d.kind,
            online: d.online,
            agentCount: agents.filter((a) => a.deviceId === d.id && !a.isShell).length,
          }));
          const onlineCount = devices.filter((d) => d.online).length;
          return {
            summary: `共 ${devices.length} 台已配对设备（${onlineCount} 台在线）。`,
            data: { devices, onlineCount, total: devices.length },
          };
        },
      },
      {
        name: "list_browser_spaces",
        title: "查看浏览器空间与标签",
        description: "查询在线电脑上 AI 浏览器的打开空间与标签页状态。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({ device: S("可选：目标电脑名或 ID") }),
        execute: async ({ services }, args) => {
          const devId = services.resolveHostDeviceId(args.device);
          const res = await services.callHost<Record<string, unknown>>(devId, "browser.act", { op: "spaces" });
          return {
            summary: `已查询「${services.deviceName(devId)}」的浏览器空间列表。`,
            data: { deviceId: devId, deviceName: services.deviceName(devId), result: res },
          };
        },
      },
      {
        name: "close_browser_space",
        title: "关闭并清理浏览器空间",
        description: "销毁临时浏览器空间或保存登录态后关闭空间。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          spaceId: S("浏览器空间 ID"),
          device: S("可选：目标电脑名或 ID"),
          disposition: { type: "string", enum: ["destroy", "save_and_close"], description: "可选：默认 destroy" },
          saveState: B("可选：save_and_close 时是否保存登录态"),
        }, ["spaceId"]),
        execute: async ({ services }, args) => {
          const devId = services.resolveHostDeviceId(args.device);
          const spaceId = String(args.spaceId ?? "").trim();
          const disposition = args.disposition === "save_and_close" ? "save_and_close" : "destroy";
          const res = await services.callHost(devId, "browser.act", {
            op: "finish",
            spaceId,
            disposition,
            ...(disposition === "save_and_close" ? { saveState: args.saveState !== false } : {}),
          });
          return {
            summary: `已在「${services.deviceName(devId)}」${disposition === "save_and_close" ? "保存并关闭" : "关闭清理"}浏览器空间 ${spaceId}。`,
            data: { deviceId: devId, spaceId, disposition, result: res },
          };
        },
      },
    ],
  };
}

export function createPartnersSettingsCapabilityModule(): CapabilityModule {
  return {
    id: "core.partners_settings",
    domain: "partners_settings",
    title: "伙伴与软件设置",
    summary: "查看伙伴好友圈列表，以及读取和调整软件/主助理运行偏好与外观设置。",
    actions: [
      {
        name: "list_partners",
        title: "查看伙伴列表",
        description: "列出当前已连接的伙伴与对方小羊擅长方向。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({ specialty: S("可选：按擅长方向筛选") }),
        execute: async ({ services }, args) => {
          const specialty = typeof args.specialty === "string" && args.specialty.trim() ? args.specialty.trim() : undefined;
          const teaRt = getActiveTeaToolsRuntime();
          if (teaRt) {
            const peers = await teaRt.listPeers(specialty ? { specialty } : undefined);
            return {
              summary: peers.length ? `当前已连接 ${peers.length} 位伙伴。` : "伙伴好友圈里暂时没有匹配的好友。",
              data: { peers, total: peers.length, active: true },
            };
          }
          const summary = services.getTeaSourceSummary?.();
          const peers = (summary?.peerNames ?? []).map((name) => ({ displayName: name }));
          return {
            summary: peers.length ? `当前共有 ${peers.length} 位已知伙伴（在线 ${summary?.onlinePeers ?? 0} 位）。` : "当前未启用伙伴好友圈或暂无已连接伙伴。",
            data: { peers, total: summary?.totalPeers ?? peers.length, onlinePeers: summary?.onlinePeers ?? 0, active: Boolean(summary?.active) },
          };
        },
      },
      {
        name: "get_settings",
        title: "读取软件与主助理设置",
        description: "只读查看当前主助理与软件偏好设置（零明文密钥）。",
        risk: "read",
        ownerOnly: true,
        inputSchema: OBJ({}),
        execute: ({ services }) => {
          const settings = services.getSettings();
          return {
            summary: `当前确认模式：${settings.confirm === "always" ? "动手前先问" : "直接执行"}，忙时策略：${settings.busyMessageMode ?? "steer"}。`,
            data: { settings },
          };
        },
      },
      {
        name: "update_settings",
        title: "调整软件与主助理设置",
        description: "修改主助理确认模式、忙时插话策略、自定义昵称、伙伴开关或行动链开关。",
        risk: "write",
        ownerOnly: true,
        inputSchema: OBJ({
          confirm: { type: "string", enum: ["always", "never"], description: "可选：动手前是否先确认" },
          busyMessageMode: { type: "string", enum: ["steer", "queue"], description: "可选：忙时新消息策略" },
          customName: S("可选：自定义主助理名称"),
          teaHouseEnabled: B("可选：启用或关闭伙伴好友圈"),
          actionChainEnabled: B("可选：启用或关闭桌面行动链快决策"),
        }),
        execute: ({ services }, args) => {
          const patch: Record<string, unknown> = {};
          if (args.confirm === "always" || args.confirm === "never") patch.confirm = args.confirm;
          if (args.busyMessageMode === "steer" || args.busyMessageMode === "queue") patch.busyMessageMode = args.busyMessageMode;
          if (typeof args.customName === "string" && args.customName.trim()) patch.customName = args.customName.trim();
          if (typeof args.teaHouseEnabled === "boolean") patch.teaHouseEnabled = args.teaHouseEnabled;
          if (typeof args.actionChainEnabled === "boolean") patch.actionChainEnabled = args.actionChainEnabled;
          if (Object.keys(patch).length === 0) {
            return { ok: false, errorCode: "empty_patch", error: "请至少提供一项可修改的设置项。", summary: "未提供待修改的设置项。" };
          }
          const updated = services.updateSettings(patch, "assistant");
          return {
            summary: `已更新设置项：${Object.keys(patch).join("、")}。`,
            data: { updatedKeys: Object.keys(patch), settings: updated },
          };
        },
      },
    ],
  };
}
