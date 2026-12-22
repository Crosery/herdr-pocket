import type { PluginManifest } from "@herdr-pocket/protocol";

export const manifest: PluginManifest = {
  id: "webfetch",
  scope: "assistant",
  category: "tools",
  name: "网络搜索与网页阅读",
  summary: "联网搜索与网页正文阅读",
  defaultEnabled: false,
  tools: ["web_search", "fetch_webpage"],
  icon: "book-open",
};

export default manifest;
