import type { AssistantPluginId, PluginManifest, PocketPluginId } from "../packages/protocol/src/index.ts";
import { SDK_PLUGIN_CATEGORIES } from "../packages/protocol/src/public/plugin-sdk.ts";
import herdrPlugin from "./assistant/herdr/index.ts";
import unifloPlugin from "./assistant/uniflo/index.ts";
import browserPlugin from "./assistant/browser/index.ts";
import workspacePlugin from "./assistant/workspace/index.ts";
import webfetchPlugin from "./assistant/webfetch/index.ts";
import webhooksPlugin from "./assistant/webhooks/index.ts";
import imageGenManifest from "./assistant/image-gen/index.ts";
import videoGenManifest from "./assistant/video-gen/index.ts";
import stickerStudioManifest from "./assistant/sticker-studio/index.ts";
import audioTtsManifest from "./assistant/audio-tts/index.ts";
import diagramCraftManifest from "./assistant/diagram-craft/index.ts";
import docDigestManifest from "./assistant/doc-digest/index.ts";
import translateProManifest from "./assistant/translate-pro/index.ts";
import rssRadarManifest from "./assistant/rss-radar/index.ts";
import scheduleBriefManifest from "./assistant/schedule-brief/index.ts";
import aiBrowserPlugin from "./pocket/ai-browser/index.ts";
import computerUsePlugin from "./pocket/computer-use/index.ts";
export { ASSISTANT_SDK_PLUGINS, getSdkAssistantPlugin } from "./sdkRegistry.ts";

export const ASSISTANT_PLUGINS: readonly PluginManifest[] = [
  herdrPlugin,
  unifloPlugin,
  browserPlugin,
  workspacePlugin,
  webfetchPlugin,
  webhooksPlugin,
  imageGenManifest,
  videoGenManifest,
  stickerStudioManifest,
  audioTtsManifest,
  diagramCraftManifest,
  docDigestManifest,
  translateProManifest,
  rssRadarManifest,
  scheduleBriefManifest,
];

export const POCKET_PLUGINS: readonly PluginManifest[] = [
  aiBrowserPlugin,
  computerUsePlugin,
];

export const ALL_PLUGINS: readonly PluginManifest[] = [
  ...ASSISTANT_PLUGINS,
  ...POCKET_PLUGINS,
];

export const ASSISTANT_PLUGIN_IDS: readonly AssistantPluginId[] = [
  "herdr",
  "uniflo",
  "browser",
  "workspace",
  "webfetch",
  "webhooks",
  "image-gen",
  "video-gen",
  "sticker-studio",
  "audio-tts",
  "diagram-craft",
  "doc-digest",
  "translate-pro",
  "rss-radar",
  "schedule-brief",
];

export const POCKET_PLUGIN_IDS: readonly PocketPluginId[] = [
  "ai-browser",
  "computer-use",
];

export const HERDR_PLUGIN_TOOLS = new Set<string>(herdrPlugin.tools ?? []);
export const UNIFLO_PLUGIN_TOOLS = new Set<string>(unifloPlugin.tools ?? []);

const VALID_MANIFEST_CATEGORIES = new Set<string>([
  "tools",
  "cli",
  "workflow",
  ...SDK_PLUGIN_CATEGORIES,
]);

export function getPluginManifest(id: string): PluginManifest | undefined {
  return ALL_PLUGINS.find((p) => p.id === id);
}

export function validatePluginManifest(raw: unknown): raw is PluginManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== "string" || !/^[a-z][a-z0-9-]*$/.test(m.id)) return false;
  if (m.scope !== "assistant" && m.scope !== "pocket") return false;
  if (typeof m.category !== "string" || !VALID_MANIFEST_CATEGORIES.has(m.category)) return false;
  if (typeof m.name !== "string" || !m.name.trim()) return false;
  if (typeof m.summary !== "string" || !m.summary.trim()) return false;
  if (typeof m.defaultEnabled !== "boolean") return false;
  if (typeof m.icon !== "string" || !m.icon.trim()) return false;
  if (m.scope === "assistant" && (!Array.isArray(m.tools) || m.tools.length === 0)) return false;
  if (m.scope === "pocket" && (typeof m.configKey !== "string" || !m.configKey.trim())) return false;
  return true;
}
