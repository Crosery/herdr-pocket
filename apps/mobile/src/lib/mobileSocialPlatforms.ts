/**
 * Static 5-platform mobile IM connector catalog & live-state badge formatting helpers.
 */
import type { AssistantConnectorConfig, SocialQrPlatform } from "@herdr-pocket/protocol";

export interface MobileSocialPlatformSpec {
  id: SocialQrPlatform;
  kind: AssistantConnectorConfig["kind"];
  name: string;
  tagline: string;
  instruction: string;
  icon: "wechat" | "send-circle-outline" | "qqchat" | "office-building-outline" | "bell-ring-outline";
  idLabel: string;
  idPlaceholder: string;
  secretLabel: string;
  secretPlaceholder: string;
  extraLabel?: string;
  extraPlaceholder?: string;
}

export const MOBILE_SOCIAL_PLATFORMS: readonly MobileSocialPlatformSpec[] = [
  {
    id: "wechat",
    kind: "wechat",
    name: "微信",
    tagline: "扫码一键接入，iLink 长轮询私聊收发",
    instruction: "用手机微信扫一扫，确认授权后自动接入私人助理。",
    icon: "wechat",
    idLabel: "iLink 服务地址（可选）",
    idPlaceholder: "https://ilinkai.weixin.qq.com",
    secretLabel: "Bot Token（加密封存）",
    secretPlaceholder: "输入微信机器人 Bot Token",
    extraLabel: "主人微信标识（可选）",
    extraPlaceholder: "留空时用认主口令绑定",
  },
  {
    id: "feishu",
    kind: "feishu",
    name: "飞书 / Lark",
    tagline: "扫码一键初始化机器人，长连接双向收发",
    instruction: "用手机飞书 / Lark 扫一扫，确认创建机器人后自动接入。",
    icon: "send-circle-outline",
    idLabel: "App ID",
    idPlaceholder: "cli_xxxxxxxxxxxxxxxx",
    secretLabel: "App Secret（加密封存）",
    secretPlaceholder: "输入飞书应用 App Secret",
  },
  {
    id: "qq",
    kind: "qq",
    name: "QQ",
    tagline: "扫码一键绑定 QQ 机器人，长连接私聊与群聊",
    instruction: "用手机 QQ 扫一扫，按提示确认创建并绑定机器人后自动接入。",
    icon: "qqchat",
    idLabel: "App ID",
    idPlaceholder: "输入 QQ 开放平台机器人 AppID",
    secretLabel: "App Secret（加密封存）",
    secretPlaceholder: "输入 QQ 机器人 AppSecret",
    extraLabel: "主人 QQ OpenID（可选）",
    extraPlaceholder: "留空时用 6 位配对码绑定",
  },
  {
    id: "wecom",
    kind: "wecom",
    name: "企业微信",
    tagline: "扫码创建智能机器人，长连接同步工作群与私聊",
    instruction: "用企业微信扫一扫，确认创建智能机器人后自动接入。",
    icon: "office-building-outline",
    idLabel: "Bot ID",
    idPlaceholder: "输入企业微信智能机器人 Bot ID",
    secretLabel: "Secret（加密封存）",
    secretPlaceholder: "输入智能机器人 Secret",
  },
  {
    id: "dingtalk",
    kind: "dingtalk",
    name: "钉钉",
    tagline: "扫码初始化机器人，Stream 长连接群内 @ 与私聊",
    instruction: "用手机钉钉扫一扫，确认授权机器人应用后自动接入。",
    icon: "bell-ring-outline",
    idLabel: "Client ID",
    idPlaceholder: "输入钉钉应用 Client ID",
    secretLabel: "Client Secret（加密封存）",
    secretPlaceholder: "输入钉钉应用 Client Secret",
  },
];

export function filterMobileSocialPlatforms(query: string): MobileSocialPlatformSpec[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...MOBILE_SOCIAL_PLATFORMS];
  return MOBILE_SOCIAL_PLATFORMS.filter((item) => {
    const hay = `${item.id} ${item.name} ${item.tagline}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export function shouldShowMobileSocialSection(
  tab: "all" | "social" | "themes" | "plugins" | "installed" | "sources",
  filteredCount: number,
): boolean {
  if (tab === "social") return true;
  return tab === "all" && filteredCount > 0;
}

export function brandForMobileConnector(c: AssistantConnectorConfig): SocialQrPlatform | null {
  const ep = (c.endpoint ?? "").toLowerCase();
  const lbl = (c.label ?? "").toLowerCase();
  if (c.kind === "wecom" || ep.startsWith("wecom://") || lbl.includes("企业微信")) return "wecom";
  if (c.kind === "dingtalk" || ep.startsWith("dingtalk://") || lbl.includes("钉钉")) return "dingtalk";
  if (c.kind === "wechat") return "wechat";
  if (c.kind === "feishu") return "feishu";
  if (c.kind === "qq") return "qq";
  return null;
}

export function formatMobileSocialLiveState(c: AssistantConnectorConfig): {
  label: string;
  tone: "good" | "soft" | "plain";
} {
  if (!c.enabled || c.liveState === "paused") return { label: "已暂停", tone: "plain" };
  const brand = brandForMobileConnector(c);
  switch (c.liveState) {
    case "connected":
      if (c.ownerPaired === false) {
        return { label: "待认主", tone: "soft" };
      }
      return { label: brand === "wechat" ? "长轮询在线" : "长连接在线", tone: "good" };
    case "needs_pairing":
      return { label: "待认主", tone: "soft" };
    case "expired":
      return { label: "已过期需重扫", tone: "plain" };
    case "needs_credentials":
      return { label: "需补全密钥", tone: "plain" };
    case "connecting":
    case "reconnecting":
      return { label: "连接中", tone: "soft" };
    case "failed":
      return { label: "连接异常", tone: "plain" };
    default:
      // Never falsely render green "已启用" for a managed 5-IM connector without an active liveState.
      return brand ? { label: "需重新扫码", tone: "plain" } : { label: "已启用", tone: "good" };
  }
}
