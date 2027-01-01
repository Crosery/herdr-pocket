/**
 * Text-model and voice settings, from the environment and an optional JSON
 * file (POCKET_CONFIG). A setting given in both places takes the environment's
 * value; an empty variable counts as unset. docs/config.md describes every key.
 */
import { readFileSync } from "node:fs";
import type { AuthStyle, LlmTarget, Protocol } from "./assistant/llmTypes.ts";
import type { LiveConfig } from "./assistant/live.ts";
import { MOSS_DEFAULTS, REALTIME_DEFAULTS, TEXT_PRESETS, VOICE_PROVIDERS, type VoiceProvider } from "./assistant/providers.ts";
import { DEFAULT_TIME_ZONE, validTimeZone } from "./assistant/timezone.ts";
import { loadWebSearchConfigFromEnv, type WebSearchConfig } from "./assistant/websearch.ts";
import { loadMediaOffloadConfig, type MediaOffloadConfig } from "./mediaOffload.ts";
import { loadOAuthConfig, type OAuthConfig } from "./oauthAccounts.ts";

export interface OfficialServerEnvConfig {
  readonly oss: MediaOffloadConfig;
  readonly oauth: OAuthConfig;
  readonly tenantMaxBytesPerSec?: number;
  readonly requireDeviceBindProof?: boolean;
  readonly requireTelemetryAuth?: boolean;
  readonly telemetryRateLimitPerMin?: number;
  readonly maxConnectionsPerIp?: number;
}

function parseOptionalBoolEnv(raw: string | undefined): boolean | undefined {
  const s = raw?.trim().toLowerCase();
  if (s === "1" || s === "true") return true;
  if (s === "0" || s === "false") return false;
  return undefined;
}

/** Loads official server hardening settings (OSS CDN offload, OAuth 2.0, bind proof, telemetry guard, connection & bitrate caps). */
export function loadOfficialServerEnvConfig(env: Env): OfficialServerEnvConfig {
  const rawBpsStr = env.RELAY_TENANT_RELAY_BITRATE_BPS?.trim();
  const rawBps = rawBpsStr ? Number(rawBpsStr) : Number.NaN;
  const tenantMaxBytesPerSec = Number.isFinite(rawBps) && rawBps >= 0 ? Math.floor(rawBps) : undefined;
  const oauth = loadOAuthConfig(env);
  const oauthEnabled = Boolean(oauth.github || oauth.google);
  const explicitBindProof = parseOptionalBoolEnv(env.RELAY_REQUIRE_DEVICE_BIND_PROOF);
  const requireDeviceBindProof = explicitBindProof ?? (oauthEnabled ? true : undefined);
  const explicitTelAuth = parseOptionalBoolEnv(env.RELAY_TELEMETRY_REQUIRE_AUTH);
  const requireTelemetryAuth = explicitTelAuth ?? (oauthEnabled ? true : undefined);
  const rawTelRate = Number(env.RELAY_TELEMETRY_RATE_LIMIT_PER_MIN ?? "");
  const telemetryRateLimitPerMin =
    Number.isFinite(rawTelRate) && rawTelRate >= 1 ? Math.floor(rawTelRate) : undefined;
  const rawMaxConn = Number(env.RELAY_MAX_CONNECTIONS_PER_IP ?? "");
  const maxConnectionsPerIp =
    Number.isFinite(rawMaxConn) && rawMaxConn >= 0 ? Math.floor(rawMaxConn) : undefined;
  return {
    oss: loadMediaOffloadConfig(env),
    oauth,
    ...(tenantMaxBytesPerSec !== undefined ? { tenantMaxBytesPerSec } : {}),
    ...(requireDeviceBindProof !== undefined ? { requireDeviceBindProof } : {}),
    ...(requireTelemetryAuth !== undefined ? { requireTelemetryAuth } : {}),
    ...(telemetryRateLimitPerMin !== undefined ? { telemetryRateLimitPerMin } : {}),
    ...(maxConnectionsPerIp !== undefined ? { maxConnectionsPerIp } : {}),
  };
}

export interface AssistantSetup {
  targets: LlmTarget[];
  name?: string;
  firstByteMs?: number;
}

export interface ModelSetup {
  assistant?: AssistantSetup;
  live?: LiveConfig;
  webSearch?: WebSearchConfig;
  /** IANA zone the assistant tells and takes times in. */
  timeZone: string;
  /** Not fatal: something is off or incomplete. */
  warnings: string[];
  /** Fatal: the relay should not start like this. */
  errors: string[];
  /** Provider ids for logs and health; never keys or URLs. */
  summary: { assistant: string[]; voice: VoiceProvider | null };
}

interface FileProvider {
  protocol?: string;
  baseUrl?: string;
  apiKey?: string;
  auth?: string;
  headers?: Record<string, string>;
  maxTokensField?: string;
  extraBody?: Record<string, unknown>;
}

interface FileConfig {
  timeZone?: string;
  assistant?: {
    name?: string;
    provider?: string;
    models?: string[] | string;
    effort?: string;
    reasoningEffort?: string;
    apiKey?: string;
    url?: string;
    protocol?: string;
    userAgent?: string;
    firstTokenMs?: number;
    providers?: Record<string, FileProvider>;
  };
  voice?: {
    provider?: string;
    apiKey?: string;
    url?: string;
    model?: string;
    voice?: string;
    speed?: number;
    auth?: string;
    dialect?: string;
    transcribeModel?: string;
    language?: string;
    vad?: string;
    inputRate?: number;
    outputRate?: number;
  };
  webSearch?: {
    order?: string[] | string;
    fetchMode?: string;
    braveApiKey?: string;
    exaApiKey?: string;
    tavilyApiKey?: string;
    perplexityApiKey?: string;
    firecrawlApiKey?: string;
    jinaApiKey?: string;
    searxngUrl?: string;
  };
}

type Env = Record<string, string | undefined>;

/** Words already used by other POCKET_* settings; a provider cannot take them as its id. */
export const RESERVED = new Set(["assistant", "voice", "moss", "admin", "public", "trust", "port", "host", "db", "config", "stun"]);
const PROTOCOLS: Protocol[] = ["openai", "openai-responses", "anthropic", "gemini", "ollama"];
const AUTHS: AuthStyle[] = ["bearer", "x-api-key", "api-key", "x-goog-api-key", "none"];

export function loadModelSetup(env: Env, read: (path: string) => string = (p) => readFileSync(p, "utf8")): ModelSetup {
  const out: ModelSetup = { timeZone: DEFAULT_TIME_ZONE, warnings: [], errors: [], summary: { assistant: [], voice: null } };
  const e = (name: string): string | undefined => {
    const v = env[name]?.trim();
    return v ? v : undefined;
  };
  let file: FileConfig = {};
  const path = e("POCKET_CONFIG");
  if (path) {
    try {
      file = JSON.parse(read(path)) as FileConfig;
      if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error("not a JSON object");
    } catch (err) {
      out.errors.push(`POCKET_CONFIG ${path}: ${(err as Error).message}`);
      return out;
    }
  }
  const zone = e("POCKET_TIMEZONE") ?? file.timeZone;
  if (zone) {
    const z = validTimeZone(zone);
    if (z) out.timeZone = z;
    else out.warnings.push(`POCKET_TIMEZONE "${zone}" is not a time zone this system knows (use an IANA name such as Europe/Berlin); using ${DEFAULT_TIME_ZONE}.`);
  }
  assistantSetup(e, file, out);
  voiceSetup(e, file, out);
  out.webSearch = loadWebSearchConfigFromEnv(env, file.webSearch);
  return out;
}

const envId = (id: string) => `POCKET_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_`;

/** A URL the relay can open later: checked now, so a typo turns a feature off instead of failing mid-call. */
export function urlOk(u: string, schemes: string[]): boolean {
  try {
    return schemes.includes(new URL(u).protocol);
  } catch {
    return false;
  }
}

function assistantSetup(e: (n: string) => string | undefined, file: FileConfig, out: ModelSetup): void {
  const fa = file.assistant ?? {};
  const fileProviders = fa.providers ?? {};
  const fallback = (e("POCKET_ASSISTANT_PROVIDER") ?? fa.provider ?? "custom").toLowerCase();
  const rawModels = e("POCKET_ASSISTANT_MODELS") ?? fa.models;
  const entries = (Array.isArray(rawModels) ? rawModels : (rawModels ?? "").split(",")).map((x) => String(x).trim()).filter(Boolean);
  const known = (id: string) => id in TEXT_PRESETS || id === "custom" || id in fileProviders || !!e(`${envId(id)}BASE_URL`);

  const resolved = new Map<string, Omit<LlmTarget, "model"> | null>();
  const resolve = (id: string): Omit<LlmTarget, "model"> | null => {
    if (resolved.has(id)) return resolved.get(id)!;
    const r = provider(id);
    resolved.set(id, r);
    return r;
  };
  const provider = (id: string): Omit<LlmTarget, "model"> | null => {
    if (!/^[a-z][a-z0-9-]*$/.test(id) || RESERVED.has(id)) {
      out.warnings.push(`assistant: "${id}" cannot be a provider id; its models are skipped.`);
      return null;
    }
    const preset = TEXT_PRESETS[id];
    const fp = fileProviders[id] ?? {};
    const P = envId(id);
    const isDefault = id === fallback;
    const apiKey = e(`${P}API_KEY`) ?? (isDefault ? e("POCKET_ASSISTANT_KEY") : undefined) ?? fp.apiKey ?? (isDefault ? fa.apiKey : undefined);
    const baseUrl = e(`${P}BASE_URL`) ?? (isDefault ? e("POCKET_ASSISTANT_URL") : undefined) ?? fp.baseUrl ?? (isDefault ? fa.url : undefined) ?? preset?.baseUrl;
    // `custom` stays on the Anthropic protocol unless told otherwise: that is what POCKET_ASSISTANT_URL always meant.
    const protocol = (e(`${P}PROTOCOL`) ?? (isDefault ? e("POCKET_ASSISTANT_PROTOCOL") : undefined) ?? fp.protocol ?? (isDefault ? fa.protocol : undefined) ?? preset?.protocol ?? (id === "custom" ? "anthropic" : "openai")).toLowerCase();
    const auth = (e(`${P}AUTH`) ?? fp.auth)?.toLowerCase();
    let extraBody = fp.extraBody ?? preset?.extraBody;
    const extraEnv = e(`${P}EXTRA_BODY`);
    if (extraEnv) {
      try {
        // Some env-file readers keep the quotes the example puts around JSON.
        extraBody = JSON.parse(/^'.*'$/s.test(extraEnv) ? extraEnv.slice(1, -1) : extraEnv);
      } catch {
        out.warnings.push(`${P}EXTRA_BODY is not valid JSON; ignored.`);
      }
    }
    if (!PROTOCOLS.includes(protocol as Protocol)) {
      out.warnings.push(`assistant: provider "${id}" has an unknown protocol "${protocol}" (${PROTOCOLS.join(", ")}); its models are skipped.`);
      return null;
    }
    if (auth && !AUTHS.includes(auth as AuthStyle)) {
      out.warnings.push(`assistant: provider "${id}" has an unknown auth "${auth}" (${AUTHS.join(", ")}); its models are skipped.`);
      return null;
    }
    if (!baseUrl) {
      const hint = id === "custom" ? ", or name a provider: POCKET_ASSISTANT_PROVIDER=deepseek or a prefix such as deepseek:deepseek-chat" : "";
      out.warnings.push(`assistant: provider "${id}" has no base URL (set ${isDefault ? "POCKET_ASSISTANT_URL or " : ""}${P}BASE_URL${hint}); its models are skipped.`);
      return null;
    }
    if (!urlOk(baseUrl, ["http:", "https:"])) {
      out.warnings.push(`assistant: provider "${id}" has an invalid base URL "${baseUrl}"; its models are skipped.`);
      return null;
    }
    if (!apiKey && !preset?.keyless && auth !== "none" && protocol !== "ollama") {
      out.warnings.push(`assistant: provider "${id}" has no key (set ${isDefault ? "POCKET_ASSISTANT_KEY or " : ""}${P}API_KEY); its models are skipped.`);
      return null;
    }
    const ua = e("POCKET_ASSISTANT_USER_AGENT") ?? fa.userAgent;
    const headers = { ...(ua ? { "user-agent": ua } : {}), ...fp.headers };
    const field = fp.maxTokensField ?? preset?.maxTokensField;
    return {
      provider: id,
      protocol: protocol as Protocol,
      baseUrl,
      apiKey,
      ...(auth ? { auth: auth as AuthStyle } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(field === "max_tokens" || field === "max_completion_tokens" ? { maxTokensField: field } : {}),
      ...(extraBody && typeof extraBody === "object" ? { extraBody } : {}),
    };
  };

  const defaultEffort = (e("POCKET_ASSISTANT_EFFORT") ?? fa.effort ?? fa.reasoningEffort)?.trim().toLowerCase() || undefined;
  const targets: LlmTarget[] = [];
  for (const entry of entries) {
    // "provider:model" when the part before the first colon names a provider; otherwise a model of the default provider
    // (so "ollama:qwen3:8b" and a bare "qwen3:8b" both work).
    const colon = entry.indexOf(":");
    const head = colon > 0 ? entry.slice(0, colon).toLowerCase() : "";
    const [id, model] = head && known(head) ? [head, entry.slice(colon + 1).trim()] : [fallback, entry];
    if (!model) continue;
    const p = resolve(id);
    if (p) targets.push({ ...p, model, ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}) });
  }

  if (!entries.length) {
    const hinted = e("POCKET_ASSISTANT_KEY") || e("POCKET_ASSISTANT_URL") || Object.keys(TEXT_PRESETS).some((id) => e(`${envId(id)}API_KEY`)) || file.assistant;
    if (hinted) out.warnings.push("POCKET_ASSISTANT_MODELS is empty: list the models to use, e.g. deepseek:deepseek-chat.");
  }
  if (!targets.length) {
    out.warnings.push("No text model is configured: the assistant can only explain that it is not set up.");
    return;
  }
  const firstMs = Number(e("POCKET_ASSISTANT_FIRST_TOKEN_MS") ?? fa.firstTokenMs);
  out.assistant = {
    targets,
    name: e("POCKET_ASSISTANT_NAME") ?? fa.name,
    ...(firstMs > 0 ? { firstByteMs: firstMs } : {}),
  };
  out.summary.assistant = [...new Set(targets.map((t) => t.provider))];
}

function voiceSetup(e: (n: string) => string | undefined, file: FileConfig, out: ModelSetup): void {
  const fv = file.voice ?? {};
  const provider = (e("POCKET_VOICE_PROVIDER") ?? fv.provider ?? "moss-live").toLowerCase();
  if (!VOICE_PROVIDERS.includes(provider as VoiceProvider)) {
    out.warnings.push(`POCKET_VOICE_PROVIDER "${provider}" is unknown (${VOICE_PROVIDERS.join(" or ")}): voice calls are off.`);
    return;
  }
  const num = (v: string | number | undefined) => (v === undefined || v === "" ? undefined : Number(v));
  if (provider === "moss-live") {
    // POCKET_MOSS_* are the older names of the same settings.
    const v = (name: string) => e(`POCKET_VOICE_${name}`) ?? e(`POCKET_MOSS_${name}`);
    const apiKey = v("KEY") ?? fv.apiKey;
    if (!apiKey) {
      out.warnings.push("POCKET_VOICE_KEY (or POCKET_MOSS_KEY) is not set: voice calls are off.");
      return;
    }
    const url = v("URL") ?? fv.url ?? MOSS_DEFAULTS.url;
    if (!urlOk(url, ["ws:", "wss:"])) {
      out.warnings.push(`POCKET_VOICE_URL "${url}" is not a ws:// or wss:// URL: voice calls are off.`);
      return;
    }
    out.live = {
      provider: "moss-live",
      url,
      apiKey,
      model: v("MODEL") ?? fv.model ?? MOSS_DEFAULTS.model,
      voice: v("VOICE") ?? fv.voice,
      // A touch faster than normal reads as less drawn out; 1 turns it off.
      speed: num(v("SPEED") ?? fv.speed) || MOSS_DEFAULTS.speed,
    };
    out.summary.voice = "moss-live";
    return;
  }
  const v = (name: string) => e(`POCKET_VOICE_${name}`);
  const apiKey = v("KEY") ?? fv.apiKey;
  if (!apiKey) {
    out.warnings.push("POCKET_VOICE_KEY is not set: voice calls are off.");
    return;
  }
  const dialect = (v("DIALECT") ?? fv.dialect ?? "ga").toLowerCase();
  const auth = (v("AUTH") ?? fv.auth ?? "bearer").toLowerCase();
  const vad = (v("VAD") ?? fv.vad ?? "server_vad").toLowerCase();
  if (dialect !== "ga" && dialect !== "beta") out.warnings.push(`POCKET_VOICE_DIALECT "${dialect}" is unknown; using ga.`);
  if (auth !== "bearer" && auth !== "api-key") out.warnings.push(`POCKET_VOICE_AUTH "${auth}" is unknown; using bearer.`);
  if (vad !== "server_vad" && vad !== "semantic_vad") out.warnings.push(`POCKET_VOICE_VAD "${vad}" is unknown; using server_vad.`);
  const beta = dialect === "beta";
  const transcribe = v("TRANSCRIBE_MODEL") ?? fv.transcribeModel ?? (beta ? undefined : REALTIME_DEFAULTS.transcribeModel);
  const language = v("LANGUAGE") ?? fv.language ?? "zh";
  const speed = num(v("SPEED") ?? fv.speed);
  const url = v("URL") ?? fv.url ?? REALTIME_DEFAULTS.url;
  if (!urlOk(url, ["ws:", "wss:"])) {
    out.warnings.push(`POCKET_VOICE_URL "${url}" is not a ws:// or wss:// URL: voice calls are off.`);
    return;
  }
  out.live = {
    provider: "openai-realtime",
    url,
    apiKey,
    model: v("MODEL") ?? fv.model ?? REALTIME_DEFAULTS.model,
    voice: v("VOICE") ?? fv.voice,
    ...(speed && speed > 0 ? { speed } : {}),
    auth: auth === "api-key" ? "api-key" : "bearer",
    dialect: beta ? "beta" : "ga",
    ...(transcribe && transcribe !== "none" ? { transcribeModel: transcribe } : {}),
    ...(language !== "auto" ? { language } : {}),
    vad: vad === "semantic_vad" ? "semantic_vad" : "server_vad",
    inputRate: num(v("INPUT_RATE") ?? fv.inputRate) || REALTIME_DEFAULTS.rate,
    outputRate: num(v("OUTPUT_RATE") ?? fv.outputRate) || REALTIME_DEFAULTS.rate,
  };
  out.summary.voice = "openai-realtime";
}
