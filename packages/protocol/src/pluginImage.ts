import { classifyPluginModelCapabilities, sanitizeSafePluginModelId } from "./pluginModelCatalog.ts";

/** The plugin and direct-chat planner share a single instruction limit. */
export const MAX_IMAGE_PROMPT_CHARS = 2000;

/** Same byte budget for a plugin's input, generated raster and the media store. */
export const MAX_IMAGE_MEDIA_BYTES = 10 * 1024 * 1024;

export type ImageRoute = Readonly<{
  kind: "images" | "chat" | "native" | "custom";
  url: string;
  model: string;
}>;

/** Only a bare origin gains a version. Tenant-specific paths are part of
 * credential scope: never replace them with a provider-wide path. */
export function imageApiRoot(base: string, provider: string): string {
  const root = base.trim().replace(/\/+$/, "");
  let url: URL;
  try { url = new URL(root); } catch { throw new Error("图片服务地址无效"); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || /[?#\\]/.test(root)) {
    throw new Error("图片服务地址含不支持的协议、凭证或参数");
  }
  if (provider === "custom_http") return root;
  if (provider === "gemini") {
    if (/\/v1(?:beta)?$/.test(root)) return root;
    return root + "/v1beta";
  }
  if (provider !== "openai_compat") throw new Error("未知图片服务协议");
  return url.pathname === "/" ? root + "/v1" : root;
}

/** Select one operation before sending any picture or key. No fallback POST
 * after an ambiguous result. Also used by the inherited credential guard. */
export function imageRoute(base: string, provider: string, model: string, withImage: boolean): ImageRoute {
  const root = imageApiRoot(base, provider);
  const id = provider === "gemini" ? model.replace(/^models\//, "") : model;
  if (!id || sanitizeSafePluginModelId(id) !== id || /[?#\\]/.test(id) ||
      id.split("/").some(segment => !segment || segment === "." || segment === "..")) {
    throw new Error("图片模型标识无效");
  }
  if (provider === "gemini") {
    return { kind: "native", model: id, url: root + "/models/" + encodeURIComponent(id) + ":generateContent" };
  }
  if (provider === "custom_http") {
    return { kind: "custom", model: id, url: withImage ? root + "/edit" : root };
  }
  if (classifyPluginModelCapabilities(id, "image").capabilities.includes("multimodal")) {
    return { kind: "chat", model: id, url: root + "/chat/completions" };
  }
  return { kind: "images", model: id, url: root + (withImage ? "/images/edits" : "/images/generations") };
}
