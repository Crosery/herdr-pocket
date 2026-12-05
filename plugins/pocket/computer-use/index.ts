import type { PluginManifest } from "@herdr-pocket/protocol";

export const manifest: PluginManifest = {
  id: "computer-use",
  scope: "pocket",
  category: "workflow",
  name: "跨端桌面操控 (OpenCU)",
  summary:
    "基于 Daily-AC/opencu (MIT) 的跨平台桌面与 Android 应用操控插件，支持 macOS 后台不抢焦点控制、Windows/macOS/Android 虚拟桌面与右上角浮窗实时观战",
  defaultEnabled: false,
  configKey: "plugins.computerUse",
  cli: ["herdr-pocket plugin computer-use", "herdr-pocket cu"],
  icon: "monitor",
  upstream: {
    name: "Daily-AC/opencu",
    repoUrl: "https://github.com/Daily-AC/opencu",
    license: "MIT",
    copyright: "Copyright (c) 2026 OpenCU contributors",
    version: "0.9.2",
  },
};

export default manifest;
