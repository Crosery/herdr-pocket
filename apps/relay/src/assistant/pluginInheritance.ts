/** Ephemeral credential bindings. Neither a model name nor a provider label is an authorization. */
import { isIP } from "node:net";
import {
  ACTION_CHAIN_QUICK_PRESETS, classifyPluginModelCapabilities, getOfficialAssistantPluginMeta,
  sanitizeSafePluginModelId, type DecisionBackendConfig, type ModelAuth, type ModelProtocol,
} from "@herdr-pocket/protocol";
import type { LlmTarget } from "./llm.ts";
import type { PluginRuntimeConfigSlice } from "./pluginRuntime.ts";

// Shorter strings are not covered by the SDK's exact redaction guard.
export const MIN_REDACT_SECRET_LEN = 4;
export const CLOUD_MEDIA_PLUGINS = ["image-gen", "video-gen", "audio-tts"] as const;
type Binding = { protocol?: ModelProtocol; auth?: ModelAuth; baseUrl?: string };
const trimRoot = (url: string) => url.trim().replace(/\/+$/, "");

/** Path and auth scheme are part of the tenant boundary, even when URL.origin did not change. */
export function pluginBinding(target: Binding) {
  return JSON.stringify([target.protocol ?? "openai", target.auth, trimRoot(target.baseUrl ?? "")]);
}

export function trustedAssistantTarget(target: LlmTarget, binding: string | undefined) {
  if (!target.apiKey || binding !== pluginBinding(target) || !target.model.trim()) return;
  if (target.apiKey.length < MIN_REDACT_SECRET_LEN || /[^\x21-\x7e]/.test(target.apiKey)) return;
  if (Object.keys(target.headers ?? {}).length || Object.keys(target.extraBody ?? {}).length) return;
  const gemini = target.protocol === "gemini";
  if (!gemini && target.protocol !== "openai") return;
  if (target.auth && target.auth !== (gemini ? "x-goog-api-key" : "bearer")) return;
  const root = trimRoot(target.baseUrl);
  let url: URL;
  try { url = new URL(root); } catch { return; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      trimRoot(url.href) !== root || /[?#]/.test(root) || target.provider.includes(target.apiKey) || root.includes(target.apiKey) || target.model.includes(target.apiKey)) return;
  const host = url.hostname;
  if (!host.includes(".") || isIP(host) || /(?:\.local|\.internal|\.localhost|\.arpa|\.)$/i.test(host)) return;
  // Do not reinterpret arbitrary service paths or a caller-supplied full operation URL as a vendor root.
  if (url.pathname !== "/" && !/^\/(?:[a-zA-Z0-9_-]+\/)*v1(?:beta)?$/.test(url.pathname)) return;
  if (gemini ? root.endsWith("/v1") : root.endsWith("/v1beta")) return;
  return {
    ...target, apiKey: target.apiKey, baseUrl: root, gemini,
    effectiveProviderLabel: gemini ? "助理 · Gemini" : "助理 · OpenAI 兼容接口",
  };
}
export type TrustedAssistantTarget = NonNullable<ReturnType<typeof trustedAssistantTarget>>;

export function resolveMediaConfig(
  pluginId: string, raw: PluginRuntimeConfigSlice, target: TrustedAssistantTarget | undefined,
): PluginRuntimeConfigSlice {
  if (!target || !CLOUD_MEDIA_PLUGINS.some(id => id === pluginId) || raw.secrets.apiKey ||
      raw.values.baseUrl || raw.values.model) return raw;
  const fields = getOfficialAssistantPluginMeta(pluginId)?.configFields;
  const modelField = fields?.find(field => field.key === "model");
  const modality = modelField?.dynamicModels?.modality;
  const provider = target.gemini ? "gemini" : "openai_compat";
  if (!modality || (raw.values.provider && raw.values.provider !== provider)) return raw;
  const matches = classifyPluginModelCapabilities(target.model, modality).modalityMatch;
  // Native image generation uses a model-specific endpoint; a chat model is not an image model.
  if (target.gemini && (modality !== "image" || !matches)) return raw;
  const model = matches ? target.model : modelField.defaultValue;
  if (typeof model !== "string" || !model || sanitizeSafePluginModelId(model) !== model) return raw;
  const baseUrl = target.gemini ? target.baseUrl.replace(/\/v1beta$/, "") : target.baseUrl;
  return {
    values: { ...raw.values, baseUrl, model, provider },
    secrets: { apiKey: target.apiKey },
    inheritedFromAssistant: true, effectiveProviderLabel: target.effectiveProviderLabel,
    assistantSource: JSON.stringify([target.provider, target.model, target.baseUrl]),
  };
}

export interface AssistantDecisionAccess {
  backend: DecisionBackendConfig;
  apiKey: string;
  effectiveProviderLabel: string;
}

/** Derive the exact endpoint hostd will POST to. Reject a mismatched explicit backend rather than rebasing it. */
export function assistantDecision(
  target: TrustedAssistantTarget | undefined, requested?: DecisionBackendConfig | null,
): AssistantDecisionAccess | undefined {
  if (!target || requested?.apiKeyEnv) return;
  const provider = target.gemini ? "gemini_decisions" : "openai_json";
  const localAuthSource = "assistant:" + target.provider;
  const root = target.baseUrl;
  const endpoint = target.gemini
    ? (root.endsWith("/v1beta") ? root : root + "/v1beta") + "/decisions"
    : (root.endsWith("/v1") ? root : root + "/v1") + "/chat/completions";
  const model = target.gemini ? ACTION_CHAIN_QUICK_PRESETS.find(p => p.provider === provider)?.model : target.model;
  if (!model || sanitizeSafePluginModelId(model) !== model) return;
  if (requested) {
    if (requested.provider !== provider || (requested.model && requested.model !== model) ||
        (requested.localAuthSource && requested.localAuthSource !== localAuthSource)) return;
    if (!requested.baseUrl || ![root, endpoint].includes(trimRoot(requested.baseUrl))) return;
    // Never add an implicit model to an explicit probe: hostd receives the original request.
    if (!requested.model && !target.gemini) return;
  }
  const backend: DecisionBackendConfig = requested ?? {
    provider, model, baseUrl: endpoint, localAuthSource, bypassProxy: true, supportsImages: target.gemini,
  };
  return { apiKey: target.apiKey, backend, effectiveProviderLabel: target.effectiveProviderLabel };
}

type DecisionSecrets = {
  getKey(): { hasKey: boolean; secret?: string; boundTo?: string };
  resolveAssistantBackend?(backend?: DecisionBackendConfig | null): AssistantDecisionAccess | undefined;
};

export function decisionBinding(backend?: DecisionBackendConfig | null) {
  return JSON.stringify([backend?.provider, trimRoot(backend?.baseUrl ?? "")]);
}

export function resolveActionChainAccess(
  secrets?: DecisionSecrets, backend?: DecisionBackendConfig | null, explicitKey?: string,
): { backend?: DecisionBackendConfig; apiKey?: string } {
  const explicit = { backend: backend ?? undefined };
  if (explicitKey?.trim()) return backend?.baseUrl ? { ...explicit, apiKey: explicitKey.trim() } : explicit;
  const sealed = secrets?.getKey();
  if (sealed?.hasKey) {
    if (!backend?.baseUrl || sealed.boundTo !== decisionBinding(backend)) return explicit;
    return { ...explicit, apiKey: sealed.secret };
  }
  const resolved = secrets?.resolveAssistantBackend?.(backend);
  return resolved ? { backend: resolved.backend, apiKey: resolved.apiKey } : explicit;
}
