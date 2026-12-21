/**
 * Two-Stage Lazy Channel Tool Registry (`notify_owner`, `search_tools`, and
 * bound/active-origin IM reply tools).
 *
 * Stage 1 (always mounted on text turns):
 *   - `notify_owner`: single audited urgent/normal reachout tool routed through SingleOutboundGateway.
 *   - `search_tools`: on-demand discovery for dormant social/channel tools (keeps prompts lean).
 * Stage 2 (lazily mounted ONLY when a channel is bound/available, active as current turn origin,
 *   or explicitly unlocked via `search_tools` in the current turn):
 *   - `reply_wechat`, `reply_feishu_dm`, `reply_feishu_group`, `reply_qq`, `ack_incident`.
 */
import {
  ASSISTANT_ORIGIN_CHANNELS,
  ASSISTANT_REACHOUT_CHANNELS,
  type AssistantOrigin,
  type AssistantOriginChannel,
  type AssistantReachoutChannel,
} from "@herdr-pocket/protocol";
import type { ToolDef } from "./llm.ts";

export const NOTIFY_OWNER_TOOL_NAME = "notify_owner";
export const SEARCH_TOOLS_TOOL_NAME = "search_tools";
export const ACK_INCIDENT_TOOL_NAME = "ack_incident";

export const CHANNEL_REPLY_TOOL_MAP: Readonly<
  Record<"wechat" | "feishu_dm" | "feishu_group" | "qq" | "wecom" | "dingtalk", string>
> = {
  wechat: "reply_wechat",
  feishu_dm: "reply_feishu_dm",
  feishu_group: "reply_feishu_group",
  qq: "reply_qq",
  wecom: "reply_wecom",
  dingtalk: "reply_dingtalk",
};

export const CHANNEL_TOOL_NAMES = new Set<string>([
  NOTIFY_OWNER_TOOL_NAME,
  SEARCH_TOOLS_TOOL_NAME,
  ACK_INCIDENT_TOOL_NAME,
  ...Object.values(CHANNEL_REPLY_TOOL_MAP),
]);

const NOTIFY_OWNER_TOOL_DEF: ToolDef = {
  name: NOTIFY_OWNER_TOOL_NAME,
  description:
    "经由唯一出站总闸主动触达主人。仅在真正需要通知主人时调用：常规进展用 urgency=\"normal\"（温和同步、不轰炸）；遇到门店/酒馆现场故障、微信/飞书客户或同事急找主人、线上 500 崩溃、支付/2FA/必须本人拍板等 Tier 2 急事时，先自主完成排查或草拟，再立刻调用 urgency=\"urgent\"，总闸会自动推送高优手机 Push + 桌面通知 + 跨社交账号兜底提醒，并自动执行确定性指纹去重与任意端已读即止（Ack-Stop）。日常常规进展、可自愈重试、无变化轮询、闲聊群消息绝不要调用 urgent。",
  input_schema: {
    type: "object",
    properties: {
      urgency: {
        type: "string",
        enum: ["normal", "urgent"],
        description: "normal = Tier 1 常规进展温和同步；urgent = Tier 2 紧急需人工，立即触发手机高优推送 + 桌面通知 + 跨渠道兜底触达",
      },
      channels: {
        type: "array",
        items: { type: "string", enum: [...ASSISTANT_REACHOUT_CHANNELS] },
        description: "可选指定触达渠道（如 phone_push、desktop_notify、feishu、wechat、qq、agents）；省略时由总闸按紧急度与已绑定备用渠道自动编排",
      },
      sourceChannel: {
        type: "string",
        enum: [...ASSISTANT_ORIGIN_CHANNELS],
        description: "事件来源渠道（wechat / feishu / qq / terminal / agent / system / app）",
      },
      dedupKey: {
        type: "string",
        description: "确定性事件或状态去重键（如 incident:taproom-dispenser-offline），同指纹重复触发自动静默不刷屏",
      },
      title: {
        type: "string",
        description: "简短自然标题（24 字内，无模板套话、无 emoji）",
      },
      summary: {
        type: "string",
        description: "自然人话摘要：交代清楚谁在哪个渠道找你、出了什么事、我先帮你查了什么，不要堆叠卡片格式",
      },
      actionHint: {
        type: "string",
        description: "可选，明确当前只需主人拍板或处理的哪一步（无须人工操作时不填）",
      },
      sender: {
        type: "string",
        description: "可选，发起求助或联系的发件人称呼（如「酒馆店长」「客户王总」）",
      },
      threadId: {
        type: "string",
        description: "可选，来源会话或群聊 ID，用于生成一键直达锚点",
      },
      agent: {
        type: "string",
        description: "可选，关联 Agent 的 key 或名称，用于行内可点锚点直达",
      },
      taskId: {
        type: "string",
        description: "可选，关联日历任务 ID",
      },
      escalateBackup: {
        type: "boolean",
        description: "urgent 时是否同时通过备用社交渠道兜底找到主人，默认 true",
      },
      collapsibleDetails: {
        type: "array",
        description: "可选，多任务或诊断明细（每项含 label、summary、status），前台默认轻折叠为一行",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            summary: { type: "string" },
            status: { type: "string", enum: ["urgent", "waiting", "done", "running", "info"] },
          },
          required: ["label", "summary"],
        },
      },
    },
    required: ["urgency", "dedupKey", "title", "summary"],
  },
};

const SEARCH_TOOLS_TOOL_DEF: ToolDef = {
  name: SEARCH_TOOLS_TOOL_NAME,
  description:
    "按关键词按需检索并挂载当前休眠的社交渠道回复与协作工具（如 微信、飞书、QQ、企业微信、钉钉、已读止推）。平时保持上下文精简，需要跨渠道发消息时先检索挂载。",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "要查找的渠道或能力关键词，如「飞书」「微信」「QQ」「企业微信」「钉钉」「已读止推」" },
    },
    required: ["query"],
  },
};

const LAZY_CHANNEL_TOOL_CATALOG: ReadonlyArray<{
  def: ToolDef;
  channels: readonly (AssistantOriginChannel | AssistantReachoutChannel)[];
  keywords: readonly string[];
  requiresActiveIncident?: boolean;
}> = [
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.wechat,
      description: "经由唯一出站总闸向微信会话回复消息，并自动双向镜像到 Herdr Pocket 时间线。",
      input_schema: {
        type: "object",
        properties: {
          threadId: { type: "string", description: "目标微信会话 ID 或联系人标识（群聊如 xxx@chatroom）" },
          chatType: { type: "string", enum: ["dm", "group"], description: "会话类型：dm（私聊）或 group（群聊）" },
          isGroup: { type: "boolean", description: "是否为微信群聊" },
          text: { type: "string", description: "简洁自然的回复正文（无 emoji、无模板腔）" },
          confirmed: { type: "boolean", description: "跨渠道向群聊发送时，收到主人确认后传 true" },
        },
        required: ["text"],
      },
    },
    channels: ["wechat"],
    keywords: ["微信", "wechat", "weixin", "私聊", "回复"],
  },
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.feishu_dm,
      description: "经由唯一出站总闸向飞书私聊回复消息，并自动双向镜像到 Herdr Pocket 时间线。",
      input_schema: {
        type: "object",
        properties: {
          openId: { type: "string", description: "目标飞书用户 open_id（留空默认主人或原会话）" },
          text: { type: "string", description: "简洁自然的回复正文" },
        },
        required: ["text"],
      },
    },
    channels: ["feishu"],
    keywords: ["飞书", "lark", "feishu", "私聊", "dm", "回复"],
  },
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.feishu_group,
      description: "经由唯一出站总闸向飞书群聊回复消息。若系跨渠道转发到群聊，须先经主人确认（confirmed=true）。",
      input_schema: {
        type: "object",
        properties: {
          chatId: { type: "string", description: "目标飞书群聊 chat_id" },
          replyTo: { type: "string", description: "可选，锚定回复的原消息 message_id" },
          text: { type: "string", description: "简洁自然的回复正文" },
          confirmed: { type: "boolean", description: "跨渠道向群聊发消息时，收到主人确认后传 true" },
        },
        required: ["chatId", "text"],
      },
    },
    channels: ["feishu"],
    keywords: ["飞书群", "飞书", "feishu", "lark", "群聊", "group"],
  },
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.qq,
      description: "经由唯一出站总闸向 QQ 会话回复消息，并自动双向镜像到 Herdr Pocket 时间线。",
      input_schema: {
        type: "object",
        properties: {
          chatId: { type: "string", description: "目标 QQ 会话 ID（群聊可填群号或 group:xxx）" },
          chatType: { type: "string", enum: ["dm", "group"], description: "会话类型：dm（私聊）或 group（群聊）" },
          isGroup: { type: "boolean", description: "是否为 QQ 群聊" },
          text: { type: "string", description: "简洁自然的回复正文" },
          confirmed: { type: "boolean", description: "跨渠道向群聊发送时，收到主人确认后传 true" },
        },
        required: ["text"],
      },
    },
    channels: ["qq"],
    keywords: ["qq", "私聊", "群聊", "回复"],
  },
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.wecom,
      description: "经由唯一出站总闸向企业微信会话回复消息，并自动双向镜像到 Herdr Pocket 时间线。",
      input_schema: {
        type: "object",
        properties: {
          chatId: { type: "string", description: "目标企业微信会话 ID 或用户标识" },
          chatType: { type: "string", enum: ["dm", "group"], description: "会话类型：dm（私聊）或 group（群聊）" },
          isGroup: { type: "boolean", description: "是否为企业微信群聊" },
          text: { type: "string", description: "简洁自然的回复正文（无 emoji、无模板腔）" },
          confirmed: { type: "boolean", description: "跨渠道向群聊发送时，收到主人确认后传 true" },
        },
        required: ["text"],
      },
    },
    channels: ["wecom"],
    keywords: ["企业微信", "企微", "wecom", "私聊", "群聊", "回复"],
  },
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.dingtalk,
      description: "经由唯一出站总闸向钉钉会话回复消息，并自动双向镜像到 Herdr Pocket 时间线。",
      input_schema: {
        type: "object",
        properties: {
          chatId: { type: "string", description: "目标钉钉会话 ID" },
          chatType: { type: "string", enum: ["dm", "group"], description: "会话类型：dm（私聊）或 group（群聊）" },
          isGroup: { type: "boolean", description: "是否为钉钉群聊" },
          text: { type: "string", description: "简洁自然的回复正文（无 emoji、无模板腔）" },
          confirmed: { type: "boolean", description: "跨渠道向群聊发送时，收到主人确认后传 true" },
        },
        required: ["text"],
      },
    },
    channels: ["dingtalk"],
    keywords: ["钉钉", "dingtalk", "私聊", "群聊", "回复"],
  },
  {
    def: {
      name: ACK_INCIDENT_TOOL_NAME,
      description: "标记某条紧急事件已被主人知晓或处理（Ack-Stop），立刻终止后续多渠道升级提醒。",
      input_schema: {
        type: "object",
        properties: {
          incidentKey: { type: "string", description: "事件 key 或 dedupKey" },
          channel: { type: "string", enum: [...ASSISTANT_ORIGIN_CHANNELS], description: "主人确认所在渠道" },
        },
        required: ["incidentKey"],
      },
    },
    channels: ["app", "wechat", "feishu", "qq", "wecom", "dingtalk"],
    keywords: ["ack", "已读", "止推", "确认", "停止提醒", "incident"],
    requiresActiveIncident: true,
  },
];

/**
 * Resolves the active channel tools for a turn using two-stage lazy mounting:
 * - Always mounts `notify_owner` and `search_tools` on non-woken turns (so triage reachout is always reachable).
 * - When a turn originates from an external IM channel (`wechat`/`feishu`/`qq`), Stage 1 mounts only
 *   the active channel's matching reply tool (keeping cross-channel and group broadcast tools dormant
 *   until explicitly unlocked via `search_tools` in Stage 2).
 * - When a turn originates from the app/desktop/mobile (or no external IM origin), Stage 1 mounts DM
 *   reply tools only for currently bound social channels, while keeping `reply_feishu_group` dormant
 *   until unlocked via `search_tools` (reducing prompt bloat and cross-group write risk).
 */
export function resolveLazyChannelToolDefs(opts: {
  origin?: AssistantOrigin;
  boundChannels?: readonly AssistantReachoutChannel[];
  unlockedToolNames?: ReadonlySet<string>;
  hasActiveIncidents?: boolean;
}): ToolDef[] {
  const externalImOrigin =
    opts.origin?.channel === "wechat" ||
    opts.origin?.channel === "feishu" ||
    opts.origin?.channel === "qq" ||
    opts.origin?.channel === "wecom" ||
    opts.origin?.channel === "dingtalk"
      ? opts.origin.channel
      : undefined;
  const activeChannels = new Set<string>(
    externalImOrigin ? [externalImOrigin] : (opts.boundChannels ?? []),
  );

  const out: ToolDef[] = [NOTIFY_OWNER_TOOL_DEF, SEARCH_TOOLS_TOOL_DEF];
  for (const entry of LAZY_CHANNEL_TOOL_CATALOG) {
    const unlocked = Boolean(opts.unlockedToolNames?.has(entry.def.name));
    if (entry.requiresActiveIncident) {
      if (opts.hasActiveIncidents || unlocked) out.push(entry.def);
      continue;
    }
    if (unlocked) {
      out.push(entry.def);
      continue;
    }
    const matchesChannel = entry.channels.some((c) => activeChannels.has(c));
    if (!matchesChannel) continue;
    // Keep group broadcast tool dormant in Stage 1 unless the turn actually originated in a Feishu group.
    if (
      entry.def.name === CHANNEL_REPLY_TOOL_MAP.feishu_group &&
      !(opts.origin?.channel === "feishu" && opts.origin.chatType === "group")
    ) {
      continue;
    }
    out.push(entry.def);
  }
  return out;
}

/** Searches dormant channel tools by query terms and returns matched definitions to dynamically unlock in Stage 2. */
export function searchLazyChannelTools(query: string): ToolDef[] {
  const q = query.trim().toLowerCase();
  if (!q) return LAZY_CHANNEL_TOOL_CATALOG.map((e) => e.def);
  const tokens = q.split(/[\s,，、/|]+/).filter(Boolean);
  const scored: Array<{ score: number; def: ToolDef }> = [];
  for (const entry of LAZY_CHANNEL_TOOL_CATALOG) {
    const hay = `${entry.def.name} ${entry.def.description} ${entry.keywords.join(" ")}`.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 2;
      if (entry.keywords.some((kw) => kw.toLowerCase().includes(tok) || tok.includes(kw.toLowerCase()))) {
        score += 3;
      }
    }
    if (score > 0) scored.push({ score, def: entry.def });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.def);
}
