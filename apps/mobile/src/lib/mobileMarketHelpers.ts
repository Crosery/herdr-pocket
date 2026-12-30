/** Pure marketplace tab, capability filter, webhook slug, and manual social payload helpers for mobile plugins screen. */
import type { AssistantWebhookTool, SocialQrPlatform } from "@herdr-pocket/protocol";

export type MarketTab = "all" | "social" | "themes" | "plugins" | "installed" | "sources";

export type ManualSocialConnectPayload =
  | { platform: "feishu"; appId: string; appSecret: string; region: "feishu" | "lark"; label?: string }
  | { platform: "qq"; appId: string; appSecret: string; ownerOpenId?: string; label?: string }
  | { platform: "wechat"; botToken: string; baseUrl?: string; ownerIlinkId?: string; label?: string }
  | { platform: "wecom"; botId: string; secret: string; label?: string }
  | { platform: "dingtalk"; clientId: string; clientSecret: string; label?: string };

export function buildManualSocialConnectPayload(input: {
  platform: SocialQrPlatform;
  primary: string;
  secretVal: string;
  extra: string;
  region: "feishu" | "lark";
  label?: string;
}): ManualSocialConnectPayload {
  const { platform, primary, secretVal, extra, region } = input;
  const label = input.label?.trim() || undefined;
  switch (platform) {
    case "feishu":
      return { platform: "feishu", appId: primary, appSecret: secretVal, region, label };
    case "qq":
      return { platform: "qq", appId: primary, appSecret: secretVal, ...(extra ? { ownerOpenId: extra } : {}), label };
    case "wechat":
      return {
        platform: "wechat",
        botToken: secretVal,
        ...(primary ? { baseUrl: primary } : {}),
        ...(extra ? { ownerIlinkId: extra } : {}),
        label,
      };
    case "wecom":
      return { platform: "wecom", botId: primary, secret: secretVal, label };
    case "dingtalk":
      return { platform: "dingtalk", clientId: primary, clientSecret: secretVal, label };
  }
}

/** Per-tab minimum pill width (px) so 6-tab bar scrolls cleanly on 360px phones instead of clipping labels. */
export const MARKET_TAB_MIN_ITEM_WIDTH_PX = 74;

export const MARKET_TABS: Array<{ value: MarketTab; label: string }> = [
  { value: "all", label: "全部" },
  { value: "social", label: "连接" },
  { value: "themes", label: "主题" },
  { value: "plugins", label: "插件" },
  { value: "installed", label: "已安装" },
  { value: "sources", label: "扩展源" },
];

export const SOCIAL_QR_POLL_FAST_MS = 800;
export const SOCIAL_QR_POLL_NORMAL_MS = 1_800;
export const SOCIAL_QR_POLL_SLOW_MS = 4_000;

export const BUILT_IN_ASSISTANT_CAPABILITY_IDS = new Set([
  "xiaoyang-herdr",
  "xiaoyang-uniflo",
  "xiaoyang-workspace",
  "xiaoyang-webfetch",
  "xiaoyang-webhooks",
]);

export function slugifyHookId(raw: string, existing: AssistantWebhookTool[]): string {
  const base =
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 24) || "hook";
  const taken = new Set(existing.map((h) => h.id));
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base.slice(0, 20)}_${i}`)) i += 1;
  return `${base.slice(0, 20)}_${i}`;
}

export function parseTabParam(raw: string | string[] | undefined): MarketTab {
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (v === "social" || v === "themes" || v === "plugins" || v === "installed" || v === "sources" || v === "all") return v;
  return "all";
}
