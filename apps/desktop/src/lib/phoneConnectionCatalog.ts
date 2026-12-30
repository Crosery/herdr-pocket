import {
  ASSISTANT_CONNECTOR_KINDS,
  SOCIAL_QR_PLATFORMS,
  getConnectorSetupTemplate,
  resolveConnectorQrPlatform,
  resolveDefaultConnectorQuickAuthMode,
  type AssistantConnectorConfig,
  type AssistantConnectorKind,
  type SocialQrPlatform,
} from "@herdr-pocket/protocol";
import type { AssistantPhoneAccount } from "./assistantPhoneTypes";

// Titles are deliberately shorter than the setup-card headings. The protocol,
// not this presentation table, defines the available channels and auth methods.
export const phoneChannelName: Record<AssistantConnectorKind, string> = {
  wechat: "微信", feishu: "飞书 / Lark", qq: "QQ", wecom: "企业微信", dingtalk: "钉钉",
  telegram: "Telegram", slack: "Slack", discord: "Discord", email: "电子邮件", webhook: "Webhook",
  github: "GitHub", calendar: "日历", rss: "RSS", custom_api: "自定义接口",
};

export const phoneChannels = [
  ...SOCIAL_QR_PLATFORMS,
  ...ASSISTANT_CONNECTOR_KINDS.filter(kind => !resolveConnectorQrPlatform(kind)),
].map(kind => ({
  kind,
  name: phoneChannelName[kind],
  credential: getConnectorSetupTemplate(kind).fields.find(f => f.required && f.kind !== "select")?.label ?? "手动填写",
  method: resolveDefaultConnectorQuickAuthMode(kind),
}));

export function isPhoneQrKind(kind: AssistantConnectorKind): kind is SocialQrPlatform {
  return resolveConnectorQrPlatform(kind) != null;
}

export type PhoneConnectionPage = {
  kind: AssistantConnectorKind;
  /** A direct tap from the roster must return there, not to the add-channel list. */
  fromRoster?: boolean;
} & (
  | { mode: "manage"; connectorId: string }
  | { mode: "quick" | "manual"; connectorId?: string }
);

export function phoneConnectorKind(c: AssistantConnectorConfig): AssistantConnectorKind {
  // Managed work-chat bridges predate their own connector kinds. A subscription
  // that happens to point at the same service is still a generic webhook.
  if (c.kind !== "webhook" || c.role === "subscription") return c.kind;
  const endpoint = (c.endpoint ?? "").toLowerCase();
  if (c.label?.includes("企业微信") || endpoint.startsWith("wecom://") || endpoint.includes("qyapi.weixin.qq.com"))
    return "wecom";
  if (c.label?.includes("钉钉") || endpoint.startsWith("dingtalk://") || endpoint.includes("dingtalk.com"))
    return "dingtalk";
  return c.kind;
}

/** This config is viewer-wide, unlike the real-time phone snapshot. Never lend
 * a project binding to the main phone, even if two bindings claim the same ID. */
export function mainPhoneConnectors(
  connectors: readonly AssistantConnectorConfig[] | undefined,
  accounts: readonly AssistantPhoneAccount[],
): AssistantConnectorConfig[] {
  const foreign = new Set(accounts.filter(a => a.assistantId !== "main").map(a => a.connectorId || a.id));
  return (connectors ?? []).filter(c => !foreign.has(c.id));
}

export function phoneConnectorStatus(c: AssistantConnectorConfig) {
  if (!c.enabled || c.liveState === "paused") return { tone: "neutral", label: "已暂停" };
  const brand = phoneConnectorKind(c);
  const bridge = c.role !== "subscription" && resolveConnectorQrPlatform(brand);
  if (!bridge) {
    if (c.liveState === "needs_credentials") return { tone: "warn", label: "需补全密钥" };
    if (c.liveState === "failed" || c.liveState === "expired" || c.lastTestOk === false)
      return { tone: "blush", label: "校验异常" };
    if (c.liveState === "connected") return { tone: "mint", label: "已连接" };
    if (c.lastTestOk === true) return { tone: "mint", label: "已验证" };
    return { tone: "neutral", label: "已设置" };
  }
  const pairing = { tone: "warn", label: brand === "feishu" ? "待发配对码" : "待认主" };
  switch (c.liveState as string | undefined) {
    case "connected":
      if (c.ownerPaired === false) return pairing;
      return {
        tone: "mint",
        label: (brand === "wechat" ? "长轮询在线" : "长连接在线") + (c.ownerPaired ? " · 已认主" : ""),
      };
    case "needs_pairing":
    case "awaiting_owner":
      return pairing;
    case "expired":
      return { tone: "blush", label: "已过期需重扫" };
    case "needs_credentials":
      return { tone: "warn", label: "需补全密钥" };
    case "connecting":
    case "reconnecting":
      return { tone: "sky", label: "连接中" };
    case "failed":
      return { tone: "blush", label: "连接异常" };
    default:
      return { tone: "warn", label: "待重扫接入" };
  }
}
