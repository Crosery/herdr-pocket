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
import type { ToolDef } from "./llmTypes.ts";
import { isStructuralGroupThreadId } from "./outboundFormatters.ts";

const phoneDestination = {
  connectorId:{type:"string", description:"list_phone_threads 中的账号代号，不得猜测"},
  phoneThreadId:{type:"string", description:"list_phone_threads 中唯一的手机会话代号，群话题必须精确匹配"},
  confirmed:{type:"boolean",description:"仅主人本次明确确认该账号、会话和发送操作后传 true"},
};

export const NOTIFY_OWNER_TOOL_NAME = "notify_owner";
export const SEARCH_TOOLS_TOOL_NAME = "search_tools";
export const ACK_INCIDENT_TOOL_NAME = "ack_incident";
export const LIST_SOCIAL_CHANNELS_TOOL_NAME = "list_social_channels";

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
  LIST_SOCIAL_CHANNELS_TOOL_NAME,
  ...Object.values(CHANNEL_REPLY_TOOL_MAP),
]);

const NOTIFY_OWNER_TOOL_DEF: ToolDef = {
  name: NOTIFY_OWNER_TOOL_NAME,
  description:
    "经出站总闸主动触达主人。常规进展用 urgency=\"normal\"；门店/现场故障、客户或同事急找、线上崩溃、支付/2FA/需本人拍板等 Tier 2 急事，先排查或草拟再立刻调用 urgency=\"urgent\"（总闸自动推送高优手机/桌面/跨渠道兜底并做指纹去重与已读即止）。日常可自愈重试或闲聊严禁调用 urgent。",
  input_schema: {
    type: "object",
    properties: {
      urgency: {
        type: "string",
        enum: ["normal", "urgent"],
        description: "normal = Tier 1 常规同步；urgent = Tier 2 紧急需人工高优跨端触达",
      },
      channels: {
        type: "array",
        items: { type: "string", enum: [...ASSISTANT_REACHOUT_CHANNELS] },
        description: "只选一个首选社交渠道；省略则按活跃度选择。未回复才换渠道，任意端回复即停",
      },
      sourceChannel: {
        type: "string",
        enum: [...ASSISTANT_ORIGIN_CHANNELS],
        description: "来源渠道",
      },
      dedupKey: {
        type: "string",
        description: "确定性去重键（同指纹自动静默）",
      },
      title: {
        type: "string",
        description: "简短自然标题（24 字内，无 emoji）",
      },
      summary: {
        type: "string",
        description: "自然人话摘要：谁在哪个渠道找、出了什么事、已帮查了什么",
      },
      actionHint: {
        type: "string",
        description: "可选，需主人拍板的下一步",
      },
      sender: {
        type: "string",
        description: "可选，发件人称呼",
      },
      threadId: {
        type: "string",
        description: "可选，来源会话或群聊 ID",
      },
      agent: {
        type: "string",
        description: "可选，关联 Agent key 或名称",
      },
      taskId: {
        type: "string",
        description: "可选，关联日历任务 ID",
      },
      escalateBackup: {
        type: "boolean",
        description: "urgent 时是否跨备用社交渠道兜底，默认 true",
      },
      collapsibleDetails: {
        type: "array",
        description: "可选补充明细（最多 3 条，直接内联展示，非必要请省略且勿重复摘要）",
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
  description: "按关键词按需检索并挂载休眠的社交渠道回复工具（微信、飞书、QQ、企业微信、钉钉）。",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "渠道或能力关键词（微信、飞书、QQ、企业微信、钉钉）" },
    },
    required: ["query"],
  },
};

const ACK_INCIDENT_TOOL_DEF: ToolDef = {
  name: ACK_INCIDENT_TOOL_NAME,
  description: "标记紧急事件已被主人知晓或处理（Ack-Stop），立即终止后续多渠道升级提醒。",
  input_schema: {
    type: "object",
    properties: {
      incidentKey: { type: "string", description: "事件 key 或 dedupKey" },
      channel: { type: "string", enum: [...ASSISTANT_ORIGIN_CHANNELS], description: "主人确认所在渠道" },
    },
    required: ["incidentKey"],
  },
};

const LIST_SOCIAL_CHANNELS_TOOL_DEF: ToolDef = {
  name: LIST_SOCIAL_CHANNELS_TOOL_NAME,
  description:
    "只读查看当前全部已接入社交渠道（微信、QQ、飞书、企业微信、钉钉）与伙伴（tea）的实时在线/认主状态、对应主动发送工具名，以及主人当前活跃所在的端（Herdr Pocket 或某社交软件）。",
  input_schema: {
    type: "object",
    properties: {},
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
      description: "经由唯一出站总闸向微信会话回复消息（支持附带插件生成的图片/表情包/视频/音频 mediaAssetId），送达记录仅在手机中。先通过 list_phone_threads 选择已授权的具体账号和会话。",
      input_schema: {
        type: "object",
        properties: {
          ...phoneDestination,
          threadId: { type: "string", description: "目标微信会话 ID 或联系人标识（群聊如 xxx@chatroom）" },
          chatType: { type: "string", enum: ["dm", "group"], description: "会话类型：dm（私聊）或 group（群聊）" },
          isGroup: { type: "boolean", description: "是否为微信群聊" },
          text: { type: "string", description: "简洁自然的回复正文（无 emoji、无模板腔；附带 mediaAssetId 时可省略）" },
          mediaAssetId: { type: "string", description: "可选，媒体插件生成的资产 ID（形如 med_...），随回复一起发出" },
        },
        required: [],
      },
    },
    channels: ["wechat"],
    keywords: ["微信", "wechat", "weixin", "私聊", "回复"],
  },
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.feishu_dm,
      description: "经由唯一出站总闸向飞书私聊回复消息（支持附带插件生成的图片/表情包/视频/音频 mediaAssetId），送达记录仅在手机中。先通过 list_phone_threads 选择已授权的具体账号和会话。",
      input_schema: {
        type: "object",
        properties: {
          ...phoneDestination,
          openId: { type: "string", description: "目标飞书用户 open_id（留空默认主人或原会话）" },
          text: { type: "string", description: "简洁自然的回复正文（附带 mediaAssetId 时可省略）" },
          mediaAssetId: { type: "string", description: "可选，媒体插件生成的资产 ID（形如 med_...），随回复一起发出" },
        },
        required: [],
      },
    },
    channels: ["feishu"],
    keywords: ["飞书", "lark", "feishu", "私聊", "dm", "回复"],
  },
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.feishu_group,
      description: "经由唯一出站总闸向飞书群聊回复消息（支持附带 mediaAssetId）。若系跨渠道转发到群聊，须先经主人确认（confirmed=true）。",
      input_schema: {
        type: "object",
        properties: {
          ...phoneDestination,
          chatId: { type: "string", description: "目标飞书群聊 chat_id" },
          replyTo: { type: "string", description: "可选，锚定回复的原消息 message_id" },
          text: { type: "string", description: "简洁自然的回复正文（附带 mediaAssetId 时可省略）" },
          mediaAssetId: { type: "string", description: "可选，媒体插件生成的资产 ID（形如 med_...），随回复一起发出" },
        },
        required: ["chatId"],
      },
    },
    channels: ["feishu"],
    keywords: ["飞书群", "飞书", "feishu", "lark", "群聊", "group"],
  },
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.qq,
      description: "经由唯一出站总闸向 QQ 会话回复消息（支持附带插件生成的图片/表情包/视频/音频 mediaAssetId），送达记录仅在手机中。先通过 list_phone_threads 选择已授权的具体账号和会话。",
      input_schema: {
        type: "object",
        properties: {
          ...phoneDestination,
          chatId: { type: "string", description: "目标 QQ 会话 ID（群聊可填群号或 group:xxx）" },
          chatType: { type: "string", enum: ["dm", "group"], description: "会话类型：dm（私聊）或 group（群聊）" },
          isGroup: { type: "boolean", description: "是否为 QQ 群聊" },
          text: { type: "string", description: "简洁自然的回复正文（附带 mediaAssetId 时可省略）" },
          mediaAssetId: { type: "string", description: "可选，媒体插件生成的资产 ID（形如 med_...），随回复一起发出" },
        },
        required: [],
      },
    },
    channels: ["qq"],
    keywords: ["qq", "私聊", "群聊", "回复"],
  },
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.wecom,
      description: "经由唯一出站总闸向企业微信会话回复消息（支持附带插件生成的 mediaAssetId），送达记录仅在手机中。先通过 list_phone_threads 选择已授权的具体账号和会话。",
      input_schema: {
        type: "object",
        properties: {
          ...phoneDestination,
          chatId: { type: "string", description: "目标企业微信会话 ID 或用户标识" },
          chatType: { type: "string", enum: ["dm", "group"], description: "会话类型：dm（私聊）或 group（群聊）" },
          isGroup: { type: "boolean", description: "是否为企业微信群聊" },
          text: { type: "string", description: "简洁自然的回复正文（附带 mediaAssetId 时可省略）" },
          mediaAssetId: { type: "string", description: "可选，媒体插件生成的资产 ID（形如 med_...），随回复一起发出" },
        },
        required: [],
      },
    },
    channels: ["wecom"],
    keywords: ["企业微信", "企微", "wecom", "私聊", "群聊", "回复"],
  },
  {
    def: {
      name: CHANNEL_REPLY_TOOL_MAP.dingtalk,
      description: "经由唯一出站总闸向钉钉会话回复消息（支持附带插件生成的 mediaAssetId），送达记录仅在手机中。先通过 list_phone_threads 选择已授权的具体账号和会话。",
      input_schema: {
        type: "object",
        properties: {
          ...phoneDestination,
          chatId: { type: "string", description: "目标钉钉会话 ID" },
          chatType: { type: "string", enum: ["dm", "group"], description: "会话类型：dm（私聊）或 group（群聊）" },
          isGroup: { type: "boolean", description: "是否为钉钉群聊" },
          text: { type: "string", description: "简洁自然的回复正文（附带 mediaAssetId 时可省略）" },
          mediaAssetId: { type: "string", description: "可选，媒体插件生成的资产 ID（形如 med_...），随回复一起发出" },
        },
        required: [],
      },
    },
    channels: ["dingtalk"],
    keywords: ["钉钉", "dingtalk", "私聊", "群聊", "回复"],
  },
  {
    def: ACK_INCIDENT_TOOL_DEF,
    channels: ["app", "wechat", "feishu", "qq", "wecom", "dingtalk"],
    keywords: ["ack", "已读", "止推", "确认", "停止提醒", "incident"],
    requiresActiveIncident: true,
  },
];

/**
 * Resolves the active channel tools for a turn:
 * - Always mounts `notify_owner`, `search_tools`, `ack_incident`, and read-only `list_social_channels`
 *   in Stage 1 so core channel inspection/reachout tools stay KV-cache stable across turns.
 * - Permanently mounts ALL currently bound & live-connected social DM reply tools (`reply_wechat`,
 *   `reply_qq`, `reply_feishu_dm`, `reply_wecom`, `reply_dingtalk`) PLUS the current turn's origin
 *   channel tool regardless of whether the turn came from Herdr Pocket or an external IM channel,
 *   so cross-channel sending works immediately without blind `search_tools` roundtrips.
 * - Keeps `reply_feishu_group` dormant in Stage 1 unless the turn actually originated in a Feishu
 *   group or it was explicitly unlocked via `search_tools` (preserving cross-group write safety).
 */
export function resolveLazyChannelToolDefs(opts: {
  origin?: AssistantOrigin;
  boundChannels?: readonly AssistantReachoutChannel[];
  unlockedToolNames?: ReadonlySet<string>;
  /** Retained for caller compatibility; `ack_incident` stays permanently mounted in Stage 1 to keep tool prefix KV-cache stable. */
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
  const activeChannels = new Set<string>(opts.boundChannels ?? []);
  if (externalImOrigin) activeChannels.add(externalImOrigin);

  const out: ToolDef[] = [
    NOTIFY_OWNER_TOOL_DEF,
    SEARCH_TOOLS_TOOL_DEF,
    ACK_INCIDENT_TOOL_DEF,
    LIST_SOCIAL_CHANNELS_TOOL_DEF,
  ];
  for (const entry of LAZY_CHANNEL_TOOL_CATALOG) {
    if (entry.requiresActiveIncident) {
      continue;
    }
    const unlocked = Boolean(opts.unlockedToolNames?.has(entry.def.name));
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

/**
 * Detects an unconfirmed cross-channel structural group write attempt so it routes into
 * `SingleOutboundGateway`'s fail-closed `needs_confirm` audit gate (zero external send possible).
 */
export function isAuditableUnconfirmedCrossChannelGroupCall(
  toolName: string,
  input: Record<string, unknown>,
  originChannel: AssistantOriginChannel | undefined,
): boolean {
  if (!originChannel || input.confirmed === true) return false;
  const targetChannel =
    toolName === CHANNEL_REPLY_TOOL_MAP.feishu_dm || toolName === CHANNEL_REPLY_TOOL_MAP.feishu_group
      ? "feishu"
      : toolName === CHANNEL_REPLY_TOOL_MAP.wechat
        ? "wechat"
        : toolName === CHANNEL_REPLY_TOOL_MAP.qq
          ? "qq"
          : toolName === CHANNEL_REPLY_TOOL_MAP.wecom
            ? "wecom"
            : toolName === CHANNEL_REPLY_TOOL_MAP.dingtalk
              ? "dingtalk"
              : null;
  if (!targetChannel || targetChannel === originChannel) return false;
  const rawTarget =
    (typeof input.chatId === "string" && input.chatId.trim()) ||
    (typeof input.openId === "string" && input.openId.trim()) ||
    (typeof input.threadId === "string" && input.threadId.trim()) ||
    "";
  return (
    toolName === CHANNEL_REPLY_TOOL_MAP.feishu_group ||
    input.chatType === "group" ||
    input.isGroup === true ||
    isStructuralGroupThreadId(rawTarget)
  );
}
