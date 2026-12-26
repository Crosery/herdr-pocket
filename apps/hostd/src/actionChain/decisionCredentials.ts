import { sanitizeDecisionBackendConfig, type DecisionBackendConfig } from "@herdr-pocket/protocol";

export const DEFAULT_GEMINI_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";

export function resolveEndpointUrl(config: DecisionBackendConfig, env: NodeJS.ProcessEnv = process.env): string {
  if (config.provider === "gemini_decisions") {
    const raw = config.baseUrl?.trim() || env.GOOGLE_GEMINI_BASE_URL?.trim();
    if (!raw) return DEFAULT_GEMINI_DECISIONS_URL;
    const clean = raw.replace(/\/+$/, "");
    if (/\/decisions$/i.test(clean)) return clean;
    if (/\/v1beta$/i.test(clean)) return `${clean}/decisions`;
    return `${clean}/v1beta/decisions`;
  }
  const raw = config.baseUrl?.trim();
  if (!raw) {
    throw new Error(`Decision backend "${config.provider}" requires baseUrl`);
  }
  const clean = raw.replace(/\/+$/, "");
  if (config.provider === "openai_json") {
    if (/\/chat\/completions$/i.test(clean)) return clean;
    if (/\/v1$/i.test(clean)) return `${clean}/chat/completions`;
    return `${clean}/v1/chat/completions`;
  }
  // systemone
  if (/\/(?:systemone|decisions)$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/systemone`;
  return `${clean}/v1/systemone`;
}

/** Compare the actual API route, not just the hostname: one origin can host multiple tenants. */
export function matchesDecisionEndpoint(
  config: DecisionBackendConfig, trusted: DecisionBackendConfig, env: NodeJS.ProcessEnv,
): boolean {
  if (config.provider !== trusted.provider) return false;
  try {
    const actual = new URL(resolveEndpointUrl(config, env));
    const expected = new URL(resolveEndpointUrl(trusted, env));
    return !actual.username && !actual.password && !actual.search && !actual.hash &&
      (actual.protocol === "https:" || actual.protocol === "http:") && actual.href === expected.href;
  } catch {
    return false;
  }
}

export interface LocalDecisionAuth { apiKey: string; authMode: string }

/** Provider credentials are always paired with their original route, even in a scoped bag. */
const PROVIDER_KEY_ROUTES = {
  GEMINI_API_KEY: ["gemini_decisions", "GOOGLE_GEMINI_BASE_URL"],
  GOOGLE_API_KEY: ["gemini_decisions", "GOOGLE_GEMINI_BASE_URL"],
  ACTION_CHAIN_LLM_API_KEY: ["openai_json", "ACTION_CHAIN_LLM_BASE_URL"],
  OPENAI_API_KEY: ["openai_json", "OPENAI_BASE_URL"],
} as const;

/** Only the original, in-process caller can supply a scoped bag. A merged shell
 * snapshot is ambient even though it has a different identity from process.env. */
export function resolveDecisionEnvAuth(
  config: DecisionBackendConfig, env: NodeJS.ProcessEnv, suppliedEnv?: NodeJS.ProcessEnv,
): LocalDecisionAuth {
  const none = { apiKey: "", authMode: "none" };
  const source = config.localAuthSource?.trim();
  if (source && !source.startsWith("env:")) return none;
  const requested = config.apiKeyEnv || source?.slice("env:".length);
  if (source && source !== "env:" + requested) return none;
  if (suppliedEnv === env && env !== process.env && !source && requested && config.baseUrl?.trim() &&
      config.provider !== "mock" && !Object.hasOwn(PROVIDER_KEY_ROUTES, requested) && Object.hasOwn(env, requested) &&
      sanitizeDecisionBackendConfig(config)?.apiKeyEnv === requested) {
    const key = env[requested]?.trim();
    if (key) return { apiKey: key, authMode: "env:" + requested };
  }
  for (const [name, [provider, route]] of Object.entries(PROVIDER_KEY_ROUTES)) {
    if (provider !== config.provider || (!requested && provider !== "gemini_decisions")) continue;
    if (requested && name !== requested) continue;
    const apiKey = env[name]?.trim();
    if (apiKey && matchesDecisionEndpoint(config, { provider, baseUrl: env[route] }, env)) {
      return { apiKey, authMode: "env:" + name };
    }
  }
  return none;
}

/** A tactical planner may share the lower tier key only when it is the same chat endpoint. */
export function resolvePlannerKey(
  target: { baseUrl: string; apiKeyEnv?: string },
  lower: DecisionBackendConfig,
  syncedKey: string | undefined,
  local: { baseUrl: string; apiKey: string } | null,
  providedEnv?: NodeJS.ProcessEnv,
): string {
  if (!target.baseUrl) return "";
  const request = { provider: "openai_json", baseUrl: target.baseUrl } as const;
  const env = providedEnv ?? process.env;
  if (target.apiKeyEnv) {
    return resolveDecisionEnvAuth({ ...request, apiKeyEnv: target.apiKeyEnv }, env, providedEnv).apiKey;
  }
  if (syncedKey && matchesDecisionEndpoint(request, lower, env)) return syncedKey;
  if (local && matchesDecisionEndpoint(request, { provider: "openai_json", baseUrl: local.baseUrl }, env)) return local.apiKey;
  return "";
}
