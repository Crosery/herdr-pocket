import type { PluginManifest } from "@herdr-pocket/protocol";

export const manifest: PluginManifest = {
  id: "ai-browser",
  scope: "pocket",
  category: "workflow",
  name: "AI 浏览器",
  summary: "内置浏览器、操作流与抓包",
  defaultEnabled: false,
  configKey: "plugins.aiBrowser",
  cli: ["herdr-pocket browser"],
  icon: "globe",
};

export default manifest;
