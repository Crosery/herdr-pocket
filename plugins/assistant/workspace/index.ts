import type { PluginManifest } from "@herdr-pocket/protocol";

export const manifest: PluginManifest = {
  id: "workspace",
  scope: "assistant",
  category: "tools",
  name: "代码与 Git",
  summary: "只读查看代码与 Git 差异",
  defaultEnabled: false,
  tools: ["inspect_workspace"],
  icon: "folder-search",
};

export default manifest;
