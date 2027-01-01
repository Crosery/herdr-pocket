/** Plugin state and invocation capabilities shared by setup, credential policy and execution. */
import type { CoreAssistantPluginId, SdkAssistantPluginId } from "@herdr-pocket/protocol";

export type AssistantPluginMap = Record<CoreAssistantPluginId, boolean> &
  Partial<Record<SdkAssistantPluginId, boolean>>;

export interface PluginRuntimeConfigSlice {
  values: Record<string, string | number | boolean>; secrets: Record<string, string>;
  inheritedFromAssistant?: true; effectiveProviderLabel?: string; assistantSource?: string;
}

export type ImageOperation = "image_edit" | "image_generate";

export type ImageLease = {
  name: ImageOperation;
  signal: AbortSignal;
  check(): void;
  authorizePost(): void;
  readSelectedImage?: () => { bytes: Uint8Array; mimeType: string };
};
