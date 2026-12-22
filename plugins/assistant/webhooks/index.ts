import type { PluginManifest } from "@herdr-pocket/protocol";

export const manifest: PluginManifest = {
  id: "webhooks",
  scope: "assistant",
  category: "tools",
  name: "Webhook",
  summary: "自定义 HTTP 回调通知",
  defaultEnabled: false,
  tools: ["webhook_*"],
  icon: "webhook",
};

export default manifest;
