import type { PluginManifest } from "@herdr-pocket/protocol";

export const manifest: PluginManifest = {
  id: "webfetch",
  scope: "assistant",
  category: "tools",
  name: "网络搜索与网页阅读",
  summary: "支持多引擎网络搜索与公开网页正文抓取，供小羊实时调研参考",
  defaultEnabled: false,
  tools: ["web_search", "fetch_webpage"],
  icon: "book-open",
};

export default manifest;
