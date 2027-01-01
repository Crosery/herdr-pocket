import {
  getOfficialAssistantPluginMeta, imageRoute, type AssistantPluginConfigPatch, type AssistantPluginDefinition, type AssistantPluginConfigView,
  type AssistantPluginHealth, type PluginConfigField,
} from "@herdr-pocket/protocol";
import { ASSISTANT_SDK_PLUGINS } from "../../../../plugins/sdkRegistry.ts";
import type { PluginRuntimeConfigSlice } from "./pluginContracts.ts";
import { CLOUD_MEDIA_PLUGINS, MIN_REDACT_SECRET_LEN } from "./pluginInheritance.ts";

// A scoped endpoint, not merely origin: many gateways partition tenants by path.
export const trimBaseUrl = (raw: unknown): string => typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";

/** Config values are public. Refuse a misplaced key before saving, masking or starting catalog sync. */
export function exposesPluginSecret(
  fields: readonly PluginConfigField[], saved: PluginRuntimeConfigSlice, patch: AssistantPluginConfigPatch,
): boolean {
  if (fields.some(field => field.type === "secret" && patch.values?.[field.key])) return true;
  const values = { ...saved.values, ...patch.values };
  if (typeof values.baseUrl === "string" && /[?#]/.test(values.baseUrl)) return true;
  const candidates = [...Object.values(saved.secrets), ...Object.values(patch.secrets ?? {})];
  return candidates.some(value => {
    if (typeof value !== "string" || !value.trim()) return false;
    const secret = value.trim();
    if (secret.length < MIN_REDACT_SECRET_LEN) return Object.values(values).includes(secret);
    const encoded = encodeURIComponent(secret);
    return Object.values(values).some(field => typeof field === "string" &&
      (field.includes(secret) || field.includes(encoded)));
  });
}

export function resolveContextConfig(
  def: AssistantPluginDefinition | undefined, saved: PluginRuntimeConfigSlice, draft?: PluginRuntimeConfigSlice,
): PluginRuntimeConfigSlice {
  // A package borrowing an official ID cannot read that capability's saved or draft secrets.
  if ((saved.inheritedFromAssistant || (def && getOfficialAssistantPluginMeta(def.manifest.id))) &&
      (!def || !ASSISTANT_SDK_PLUGINS.includes(def))) {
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

/** Audited offline implementations, not a default for future SDK packs. A linked cloud
 * enhancement still requires separate review before enabling a pack through chat. */
export const LOCAL_SDK_FEATURES: ReadonlySet<string> = new Set([
  "sticker-studio", "diagram-craft", "doc-digest", "translate-pro",
]);

export function publicPluginView(
  pluginId: string,
  raw: Pick<PluginRuntimeConfigSlice, "values" | "secrets">,
  effective: PluginRuntimeConfigSlice,
  updatedAt?: number,
): AssistantPluginConfigView {
  const values: AssistantPluginConfigView["values"] = {};
  const secrets: AssistantPluginConfigView["secrets"] = {};
  for (const field of getOfficialAssistantPluginMeta(pluginId)?.configFields ?? []) {
    if (field.type === "secret") {
      const opened = raw.secrets[field.key];
      secrets[field.key] = opened
        ? { set: true, hint: opened.length > 4 ? opened.slice(-4) : null }
        : { set: false, hint: null };
    } else if (Object.hasOwn(raw.values, field.key)) {
      values[field.key] = raw.values[field.key]!;
    } else if (field.defaultValue !== undefined) {
      values[field.key] = field.defaultValue;
    }
  }
  return {
    values, secrets,
    ...(effective.inheritedFromAssistant ? {
      inheritedFromAssistant: true, effectiveProviderLabel: effective.effectiveProviderLabel,
    } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function healthDetails(
  config: PluginRuntimeConfigSlice, def: AssistantPluginDefinition, enabled: Partial<Record<string, boolean>>,
  result: AssistantPluginHealth,
): Partial<AssistantPluginHealth> {
  const meta = ASSISTANT_SDK_PLUGINS.includes(def) ? getOfficialAssistantPluginMeta(def.manifest.id) : undefined;
  const local = meta && result.ok && result.state === "ready" &&
    LOCAL_SDK_FEATURES.has(meta.id);
  const details: Partial<AssistantPluginHealth> = {
    verificationLevel: local ? "local_ready" : "static_config",
  };
  const dependencyId = def.manifest.requires?.find(id => !enabled[id]);
  if (dependencyId) {
    // Older clients still use this navigation hint. It is never an enable instruction.
    details.repairAction = "enable_dependency";
    details.dependencyId = dependencyId;
  } else if (result.state === "needs_config") {
    details.repairAction = "configure_plugin";
  }
  const optional = meta?.supportsLocalFallback && meta.requires?.[0];
  const enhancement = optional && getOfficialAssistantPluginMeta(optional);
  if (enhancement) {
    details.optionalEnhancement = {
      dependencyId: enhancement.id, label: enhancement.nameZh,
      mayIncurCost: CLOUD_MEDIA_PLUGINS.some(id => id === enhancement.id),
    };
  }
  if (config.inheritedFromAssistant) {
    details.inheritedFromAssistant = true;
    details.effectiveProviderLabel = config.effectiveProviderLabel;
  }
  return details;
}

/** Offline summary, not a credential or a live probe. Only an official pack
 * may inspect the declared dependency's configuration bit. */
export function dependencyConfigured(
  def: AssistantPluginDefinition | undefined, id: string, enabled: Partial<Record<string, boolean>>,
  getConfig: (id: string) => PluginRuntimeConfigSlice,
): boolean {
  if (!def || !ASSISTANT_SDK_PLUGINS.includes(def) || enabled[id] !== true || !def.manifest.requires?.includes(id)) return false;
  const meta = getOfficialAssistantPluginMeta(id);
  if (!meta) return false;
  const { values, secrets } = getConfig(id);
  for (const field of meta.configFields ?? []) {
    if (!field.required) continue;
    const val = field.type === "secret" ? secrets[field.key] : values[field.key] ?? field.defaultValue;
    if (!String(val ?? "").trim()) return false;
  }
  if (id === "image-gen") {
    const val = (key: string) => String(values[key] ?? meta.configFields?.find(field => field.key === key)?.defaultValue ?? "");
    try { imageRoute(val("baseUrl"), val("provider"), val("model"), false); } catch { return false; }
  }
  return true;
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
        (pluginId === "image-gen" && [false, true].some(withImage =>
          url.href === imageRoute(String(baseUrl), String(provider), String(model), withImage).url)) ||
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
