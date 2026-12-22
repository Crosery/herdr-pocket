import type { PluginManifest } from "@herdr-pocket/protocol";

export const manifest: PluginManifest = {
  id: "computer-use",
  scope: "pocket",
  category: "workflow",
  name: "跨端桌面操控 (OpenCU)",
  summary: "桌面与 Android 自动化操控",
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
