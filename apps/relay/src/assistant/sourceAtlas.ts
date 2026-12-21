/**
 * Unified Information Source Atlas Builder for Herdr Pocket Relay Assistant.
 *
 * Aggregates every live information source known to Relay — Herdr Pocket clients,
 * all 5 managed social IM platforms (WeChat / QQ / Feishu / WeCom / DingTalk),
 * Tea House peer circle, computers & agents, calendar tasks, and subscriptions —
 * alongside the live `OwnerActivitySnapshot`.
 *
 * Output is designed strictly for the volatile `# 现况` section (ZERO `#`/`##` headings)
 * so KV-cache prefix invariance stays 100% intact across turns.
 */
import {
  channelDisplayLabel,
  formatUnifiedSourceAtlasPrompt,
  ownerActivitySurfaceLabel,
  type Agent,
  type AssistantConnectorConfig,
  type AssistantSourceDescriptor,
  type AssistantSourceLiveState,
  type Device,
  type OwnerActivitySnapshot,
} from "@herdr-pocket/protocol";

export interface TeaSourceSummary {
  active: boolean;
  totalPeers: number;
  onlinePeers: number;
  specialties: string[];
  peerNames?: string[];
}

export interface UnifiedSourceAtlasInput {
  devices?: readonly Device[];
  agents?: readonly Agent[];
  socialSnapshots?: readonly AssistantConnectorConfig[];
  ownerActivity?: OwnerActivitySnapshot | null;
  teaSummary?: TeaSourceSummary | null;
  openTaskCount?: number;
  scheduledTaskCount?: number;
  webhookCount?: number;
  /** When true (used in `# 现况` alongside `已接入社交渠道：`), deduplicates unready IM status rows and keeps only ready tool mappings. */
  dedupeSocialSummary?: boolean;
}

export interface UnifiedSourceAtlasResult {
  sources: AssistantSourceDescriptor[];
  ownerActivity: OwnerActivitySnapshot | null;
  promptBlock: string;
}

type ManagedSocialPlatform = "wechat" | "qq" | "feishu" | "wecom" | "dingtalk";

const SOCIAL_PLATFORM_SPEC: ReadonlyArray<{
  platform: ManagedSocialPlatform;
  label: string;
  toolName: string;
  description: string;
}> = [
  {
    platform: "wechat",
    label: "微信",
    toolName: "reply_wechat",
    description: "微信个人私聊与绑定群消息",
  },
  {
    platform: "qq",
    label: "QQ",
    toolName: "reply_qq",
    description: "QQ 机器人私聊与群消息",
  },
  {
    platform: "feishu",
    label: "飞书",
    toolName: "reply_feishu_dm / reply_feishu_group",
    description: "飞书 / Lark 私聊与工作群消息",
  },
  {
    platform: "wecom",
    label: "企业微信",
    toolName: "reply_wecom",
    description: "企业微信私聊与内部群消息",
  },
  {
    platform: "dingtalk",
    label: "钉钉",
    toolName: "reply_dingtalk",
    description: "钉钉私聊与工作群消息",
  },
];

function classifyConnectorPlatform(c: AssistantConnectorConfig): ManagedSocialPlatform | null {
  const ep = (c.endpoint || "").toLowerCase();
  if (c.kind === "wecom" || ep.startsWith("wecom://")) return "wecom";
  if (c.kind === "dingtalk" || ep.startsWith("dingtalk://")) return "dingtalk";
  if (c.kind === "wechat") return "wechat";
  if (c.kind === "feishu") return "feishu";
  if (c.kind === "qq") return "qq";
  return null;
}

function connectorLiveStateRank(state: AssistantSourceLiveState, ownerPaired?: boolean): number {
  if (state === "connected" && ownerPaired !== false) return 6;
  if (state === "connecting") return 5;
  if (state === "needs_pairing" || (state === "connected" && ownerPaired === false)) return 4;
  if (state === "needs_credentials" || state === "expired" || state === "failed") return 3;
  if (state === "paused") return 2;
  return 1;
}

function mapConnectorToSourceLiveState(c: AssistantConnectorConfig): {
  liveState: AssistantSourceLiveState;
  ownerPaired: boolean;
} {
  if (!c.enabled || c.liveState === "paused") {
    return { liveState: "paused", ownerPaired: c.ownerPaired === true };
  }
  if (c.liveState === "connected") {
    if (c.ownerPaired === false) {
      return { liveState: "needs_pairing", ownerPaired: false };
    }
    return { liveState: "connected", ownerPaired: true };
  }
  if (c.liveState === "connecting" || c.liveState === "reconnecting") {
    return { liveState: "connecting", ownerPaired: c.ownerPaired === true };
  }
  if (c.liveState === "needs_pairing") {
    return { liveState: "needs_pairing", ownerPaired: false };
  }
  if (c.liveState === "needs_credentials") {
    return { liveState: "needs_credentials", ownerPaired: false };
  }
  if (c.liveState === "expired") {
    return { liveState: "expired", ownerPaired: false };
  }
  if (c.liveState === "failed") {
    return { liveState: "failed", ownerPaired: c.ownerPaired === true };
  }
  return { liveState: "offline", ownerPaired: false };
}

/** Builds the live Unified Information Source Atlas + formatted volatile prompt lines. */
export function buildUnifiedSourceAtlas(input: UnifiedSourceAtlasInput): UnifiedSourceAtlasResult {
  const devices = input.devices ?? [];
  const agents = input.agents ?? [];
  const snapshots = input.socialSnapshots ?? [];
  const ownerActivity = input.ownerActivity ?? null;
  const tea = input.teaSummary ?? null;

  const onlineViewers = devices.filter((d) => d.kind === "viewer" && d.online);
  const onlineHosts = devices.filter((d) => d.kind === "host" && d.online);
  const nonShellAgents = agents.filter((a) => !a.isShell);

  const sources: AssistantSourceDescriptor[] = [];

  // 1. Herdr Pocket (default primary surface)
  sources.push({
    id: "source:pocket",
    kind: "pocket",
    channel: "app",
    label: "Herdr Pocket 主窗口",
    liveState: onlineViewers.length > 0 || ownerActivity?.isActiveInPocket ? "online" : "offline",
    description: `桌面/手机/鸿蒙默认主阵地（当前在线端 ${onlineViewers.length} 台）`,
    replyPolicy: "常规对话与进展默认优先在此呈现，不打扰外部社交渠道",
    ...(ownerActivity?.isActiveInPocket && ownerActivity.lastPocketSurface
      ? { recentActivitySummary: `主人当前活跃于${ownerActivitySurfaceLabel(ownerActivity.lastPocketSurface)}` }
      : {}),
  });

  // 2. Five Managed Social IM Platforms (truthful liveState + ownerPaired)
  const bestConnectorByPlatform = new Map<
    ManagedSocialPlatform,
    { connector: AssistantConnectorConfig; liveState: AssistantSourceLiveState; ownerPaired: boolean }
  >();
  for (const conn of snapshots) {
    const platform = classifyConnectorPlatform(conn);
    if (!platform) continue;
    const mapped = mapConnectorToSourceLiveState(conn);
    const existing = bestConnectorByPlatform.get(platform);
    if (
      !existing ||
      connectorLiveStateRank(mapped.liveState, mapped.ownerPaired) >
        connectorLiveStateRank(existing.liveState, existing.ownerPaired)
    ) {
      bestConnectorByPlatform.set(platform, { connector: conn, ...mapped });
    }
  }

  for (const spec of SOCIAL_PLATFORM_SPEC) {
    const best = bestConnectorByPlatform.get(spec.platform);
    const isReady = Boolean(best && best.liveState === "connected" && best.ownerPaired);
    // In `# 现况`, `已接入社交渠道：` already reports every configured connector's exact live state;
    // omit unready IM rows there to avoid duplicate volatile tokens while keeping ready tools explicit.
    if (input.dedupeSocialSummary && !isReady) {
      continue;
    }
    const recentIdx = ownerActivity?.recentImChannelsByRecency.indexOf(spec.platform) ?? -1;
    sources.push({
      id: `source:im:${spec.platform}`,
      kind: "social_im",
      channel: spec.platform,
      label: spec.label,
      liveState: best ? best.liveState : "unconfigured",
      ownerPaired: best ? best.ownerPaired : false,
      description: spec.description,
      replyPolicy: isReady
        ? "入站私聊直接自然回复即自动回原渠道；跨渠道主动发送可直接调用对应工具"
        : "当前未就绪，暂不可主动发送",
      toolName: isReady ? spec.toolName : undefined,
      ...(recentIdx === 0 ? { recentActivitySummary: "主人最近活跃的社交渠道" } : {}),
    });
  }

  // 3. Tea House (first-class peer consultation & social circle source)
  if (tea && (tea.active || tea.totalPeers > 0)) {
    const specPreview =
      tea.specialties.length > 0 ? `，擅长方向：${tea.specialties.slice(0, 6).join("、")}` : "";
    sources.push({
      id: "source:tea",
      kind: "tea_house",
      channel: "tea",
      label: "茶话会",
      liveState: tea.onlinePeers > 0 ? "online" : "connected",
      description: `好友与同行小羊互助圈（在线 ${tea.onlinePeers}/${tea.totalPeers} 位好友${specPreview}）`,
      replyPolicy: "遇到跨领域经验问题可请教好友小羊，严禁透露主人密码、密钥、Token 或本地私有路径",
      toolName: "tea_list_peers / tea_ask_peer",
    });
  } else {
    sources.push({
      id: "source:tea",
      kind: "tea_house",
      channel: "tea",
      label: "茶话会",
      liveState: "unconfigured",
      description: "好友与同行小羊互助圈（暂未启用或未添加好友）",
      replyPolicy: "启用并添加好友后即可跨领域互助交流，严守隐私边界",
    });
  }

  // 4. Computers, Terminals & Agents
  sources.push({
    id: "source:agents",
    kind: "device_agent",
    channel: "agent",
    label: "电脑终端与 Agent",
    liveState: onlineHosts.length > 0 ? "online" : "offline",
    description: `在线电脑 ${onlineHosts.length} 台，活跃 Agent ${nonShellAgents.length} 个`,
    replyPolicy: "查状态与只读排查优先自闭环，仅在紧急阻塞或需拍板时提醒主人",
    toolName: "list_agents / read_agent / send_to_agent",
  });

  // 5. Calendar / Scheduled Tasks
  const openTasks = input.openTaskCount ?? 0;
  const scheduledTasks = input.scheduledTaskCount ?? 0;
  sources.push({
    id: "source:calendar",
    kind: "workspace",
    channel: "calendar",
    label: "日历与定时任务",
    liveState: scheduledTasks > 0 || openTasks > 0 ? "online" : "connected",
    description: `未完成事项 ${openTasks} 项，定时触发 ${scheduledTasks} 项`,
    replyPolicy: "到期定时与待办进度按需自主核实并自然同步",
    toolName: "list_tasks / add_task / update_task",
  });

  // 6. External Subscriptions / Webhooks (only when configured)
  if ((input.webhookCount ?? 0) > 0) {
    sources.push({
      id: "source:subscriptions",
      kind: "subscription",
      channel: "system",
      label: "外部订阅与 Webhook",
      liveState: "connected",
      description: `已接入外部自定义订阅/工具 ${input.webhookCount} 项`,
      replyPolicy: "按三层分流筛选后仅在命中关注项或急事时唤醒主助理",
    });
  }

  const promptBlock = formatUnifiedSourceAtlasPrompt({
    sources,
    ownerActivity,
  });

  return {
    sources,
    ownerActivity,
    promptBlock,
  };
}

/** Formats a clear, structured Chinese snapshot for the read-only `list_social_channels` tool. */
export function formatSocialChannelsToolOutput(input: UnifiedSourceAtlasInput): string {
  const atlas = buildUnifiedSourceAtlas(input);
  const lines: string[] = [];
  if (atlas.ownerActivity) {
    const act = atlas.ownerActivity;
    lines.push(
      `主人当前状态：${act.isActiveInPocket ? "在 Herdr Pocket 活跃" : "未在 Herdr Pocket 活跃"}（${act.lastActivitySummary}）`,
    );
    if (act.recentImChannelsByRecency.length > 0) {
      const recentLabels = act.recentImChannelsByRecency.map((c) => channelDisplayLabel(c)).join(" > ");
      lines.push(`近期 IM 活跃排序：${recentLabels}`);
    }
  }
  lines.push("社交渠道实时状态：");
  for (const src of atlas.sources) {
    if (src.kind !== "social_im" && src.kind !== "tea_house") continue;
    const statusText =
      src.liveState === "connected" && src.ownerPaired !== false
        ? "已连接·已认主（可直接主动发送）"
        : src.liveState === "online"
          ? "在线"
          : src.liveState === "connecting"
            ? "连接中"
            : src.liveState === "needs_pairing"
              ? "待认主"
              : src.liveState === "needs_credentials"
                ? "缺少凭证"
                : src.liveState === "expired"
                  ? "登录已过期"
                  : src.liveState === "failed"
                    ? "连接异常"
                    : src.liveState === "paused"
                      ? "已暂停"
                      : "未接入";
    const toolText = src.toolName ? `｜工具：${src.toolName}` : "";
    lines.push(`- ${src.label}：${statusText}${toolText}｜${src.description}`);
  }
  lines.push(
    "发送提示：回复当前来源私聊直接输出自然中文即可自动原路返回；主动发往其他已连接渠道直接调用对应工具；跨渠道发群聊需经主人确认（confirmed=true）。",
  );
  return lines.join("\n");
}
