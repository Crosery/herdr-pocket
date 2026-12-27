/** A small, bounded vocabulary: never persist prompts, asset IDs or source URLs as learning tags. */
export function deriveSafeScenarioTag(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "image_edit") return "image_edit";
  if (toolName === "image_generate") {
    if (input.kind === "sticker") return "sticker";
    if (typeof input.referenceAssetId === "string" && input.referenceAssetId.trim()) return "image_ref";
    if (input.style === "poster") return "poster";
    if (input.style === "photo") return "portrait_photo";
    return "text2image";
  }
  if (toolName === "video_generate") {
    if (input.mode === "keyframes" || (input.firstFrameAssetId && input.lastFrameAssetId)) return "keyframes";
    if (input.mode === "image2video" || input.firstFrameAssetId) return "image2video";
    return "text2video";
  }
  if (toolName === "tts_speak") return "tts_speech";
  return toolName;
}
