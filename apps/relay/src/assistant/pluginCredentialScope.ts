import type { AssistantPluginDefinition, AssistantPluginHealth } from "@herdr-pocket/protocol";
import { ASSISTANT_SDK_PLUGINS } from "../../../../plugins/sdkRegistry.ts";
import type { PluginRuntimeConfigSlice } from "./pluginRuntime.ts";

// A scoped endpoint, not merely origin: many gateways partition tenants by path.
export const trimBaseUrl = (raw: unknown): string => typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";

export function resolveContextConfig(
  def: AssistantPluginDefinition | undefined, saved: PluginRuntimeConfigSlice, draft?: PluginRuntimeConfigSlice,
): PluginRuntimeConfigSlice {
  if (saved.inheritedFromAssistant && (!def || !ASSISTANT_SDK_PLUGINS.includes(def))) {
    return { values: {}, secrets: {} };
  }
  const values = { ...saved.values, ...draft?.values };
  const inherit = !def?.manifest.configFields?.some(field => {
    const input = draft?.values?.[field.key];
    if (input === undefined) return false;
    const original = saved.values[field.key] ?? field.defaultValue;
    if (field.type === "url") return trimBaseUrl(input) !== trimBaseUrl(original);
    return (field.key === "provider" || (saved.inheritedFromAssistant && field.key === "model")) && input !== original;
  });
  // A new private key must not silently go to an inherited destination.
  if (saved.inheritedFromAssistant && (draft?.secrets?.apiKey || !inherit)) {
    return { values: { ...draft?.values }, secrets: { ...draft?.secrets } };
  }
  return { ...saved, values, secrets: { ...(inherit ? saved.secrets : {}), ...draft?.secrets } };
}

export function healthDetails(
  config: PluginRuntimeConfigSlice, def: AssistantPluginDefinition, enabled: Partial<Record<string, boolean>>,
  result: AssistantPluginHealth,
): Partial<AssistantPluginHealth> {
  const dependencyId = def.manifest.requires?.find(id => !enabled[id]);
  if (dependencyId) return { repairAction: "enable_dependency", dependencyId };
  if (result.state === "needs_config") return { repairAction: "configure_plugin" };
  if (config.inheritedFromAssistant) return { inheritedFromAssistant: true, effectiveProviderLabel: config.effectiveProviderLabel };
  return {};
}

/** A single SDK invocation can include several requests (upload/poll/download). Re-check before each. */
export function inheritedGuard(
  pluginId: string, config: PluginRuntimeConfigSlice, current: () => PluginRuntimeConfigSlice,
) {
  if (!config.inheritedFromAssistant) return;
  const { baseUrl, model, provider } = config.values;
  const secret = config.secrets.apiKey!;
  function check() {
    const live = current();
    if (!live.inheritedFromAssistant || live.assistantSource !== config.assistantSource ||
        live.secrets.apiKey !== secret || live.values.baseUrl !== baseUrl ||
        live.values.model !== model || live.values.provider !== provider) throw new Error("助理模型配置已变化，请重试");
  }
  return {
    check,
    request(url: URL, auth: boolean) {
      check();
      if (url.href.includes(secret) || url.href.includes(encodeURIComponent(secret))) throw new Error("地址禁止包含密钥");
      if (!auth) return;
      const path = url.href.slice(String(baseUrl).length);
      if (url.href.startsWith(String(baseUrl)) && (
        (pluginId === "image-gen" && (provider === "gemini"
          ? path === "/v1beta/models/" + encodeURIComponent(String(model)) + ":generateContent"
          : ["/images/generations", "/images/edits"].includes(path))) ||
        (pluginId === "audio-tts" && path === "/audio/speech") ||
        (pluginId === "video-gen" && /^\/videos\/generations(?:\/[\w.-]+)?$/.test(path))
      )) return;
      throw new Error("该接口不允许复用助理密钥");
    },
    response(bytes: Uint8Array) {
      check();
      const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (data.includes(secret) || data.includes(encodeURIComponent(secret))) throw new Error("已拦截上游返回的敏感信息");
    },
  };
}
