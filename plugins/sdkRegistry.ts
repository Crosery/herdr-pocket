import type { AssistantPluginDefinition } from "../packages/protocol/src/public/plugin-sdk.ts";
import { plugin as imageGenSdk } from "./assistant/image-gen/index.ts";
import { plugin as videoGenSdk } from "./assistant/video-gen/index.ts";
import { plugin as stickerStudioSdk } from "./assistant/sticker-studio/index.ts";
import { plugin as audioTtsSdk } from "./assistant/audio-tts/index.ts";
import { plugin as diagramCraftSdk } from "./assistant/diagram-craft/index.ts";
import { plugin as docDigestSdk } from "./assistant/doc-digest/index.ts";
import { plugin as translateProSdk } from "./assistant/translate-pro/index.ts";
import { plugin as rssRadarSdk } from "./assistant/rss-radar/index.ts";
import { plugin as scheduleBriefSdk } from "./assistant/schedule-brief/index.ts";

export const ASSISTANT_SDK_PLUGINS: readonly AssistantPluginDefinition[] = [
  imageGenSdk,
  videoGenSdk,
  stickerStudioSdk,
  audioTtsSdk,
  diagramCraftSdk,
  docDigestSdk,
  translateProSdk,
  rssRadarSdk,
  scheduleBriefSdk,
];

export function getSdkAssistantPlugin(id: string): AssistantPluginDefinition | undefined {
  return ASSISTANT_SDK_PLUGINS.find((p) => p.manifest.id === id);
}
