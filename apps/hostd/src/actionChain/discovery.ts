/**
 * Host-side discovery, local credential resolution, and live connectivity probing
 * for the Action-Chain Fast Decision plugin.
 *
 * Zero secrets leave the host during discovery: `discoverHostActionChainModels()` returns
 * only safe metadata and opaque `localAuthSource` tokens (`omp:<provider>`, `pi:<provider>`,
 * `env:<VAR>`). Actual secret resolution occurs strictly inside `hostd` at runtime or probe time.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  sanitizeDecisionBackendConfig,
  type ActionChainDiscoveredModel,
  type ActionChainDiscoverResult,
  type ActionChainProbeResult,
  type DecisionBackendConfig,
} from "@herdr-pocket/protocol";
import {
  DecisionBackendHttpError,
  DecisionBackendTimeoutError,
  KeepAliveHttpDecisionBackend,
  resolveEndpointUrl,
} from "./decisionBackend.ts";

const DEFAULT_GEMINI_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
const DEFAULT_GEMINI_DECISIONS_MODEL = "gemini-decision-2";
const LOCAL_SYSTEMONE_PROBE_URL = "http://127.0.0.1:8090";
const LOCAL_SYSTEMONE_PROBE_TIMEOUT_MS = 250;
const DEFAULT_LIVE_PROBE_TIMEOUT_MS = 6_000;
const LOGIN_SHELL_ENV_CACHE_TTL_MS = 60_000;

const DECISION_MODEL_NAME_RE = /(?:decision|systemone|startlux|mai-ui|ui-tars|fara|holo|grounding|gui-act|action-chain)/i;
const SHELL_ENV_KEYS_TO_CAPTURE = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "DECISION_API_KEY",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

let cachedLoginShellEnv: { at: number; values: Record<string, string> } | null = null;

function loadLoginShellEnv(force?: boolean): Record<string, string> {
  if (process.platform === "win32") return {};
  const now = Date.now();
  if (!force && cachedLoginShellEnv && now - cachedLoginShellEnv.at < LOGIN_SHELL_ENV_CACHE_TTL_MS) {
    return cachedLoginShellEnv.values;
  }
  const values: Record<string, string> = {};
  try {
    const shell = process.env.SHELL && existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/zsh";
    const script = SHELL_ENV_KEYS_TO_CAPTURE.map(
      (k) => `if [ -n "\${${k}:-}" ]; then printf '%s=%s\\n' '${k}' "\${${k}}"; fi`,
    ).join("; ");
    const out = execFileSync(shell, ["-lc", script], {
      timeout: 1_500,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k && v) values[k] = v;
    }
  } catch {
    // Login shell env capture is best-effort only.
  }
  cachedLoginShellEnv = { at: now, values };
  return values;
}

function buildEffectiveEnv(opts?: {
  env?: NodeJS.ProcessEnv;
  loadLoginShellEnv?: boolean;
}): NodeJS.ProcessEnv {
  if (opts?.env) return opts.env;
  if (opts?.loadLoginShellEnv === false) return process.env;
  const shellEnv = loadLoginShellEnv();
  return { ...shellEnv, ...process.env };
}

interface ParsedHarnessModel {
  id: string;
  name?: string;
  supportsImages?: boolean;
}

interface ParsedHarnessProvider {
  source: "omp" | "pi";
  providerName: string;
  api?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  models: ParsedHarnessModel[];
}

function readTextIfExists(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function parseDotEnvFile(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && val) out[key] = val;
  }
  return out;
}

function resolveInlineApiKey(
  rawKey: unknown,
  env: NodeJS.ProcessEnv,
): { resolvedKey?: string; apiKeyEnv?: string } {
  if (typeof rawKey !== "string") return {};
  const trimmed = rawKey.trim();
  if (!trimmed) return {};
  // Handle `${ENV_NAME}` or `$ENV_NAME` or bare uppercase `ENV_NAME`
  const braceMatch = /^\$\{([A-Z][A-Z0-9_]{1,63})\}$/.exec(trimmed) || /^\$([A-Z][A-Z0-9_]{1,63})$/.exec(trimmed);
  if (braceMatch) {
    const varName = braceMatch[1]!;
    return { apiKeyEnv: varName, resolvedKey: env[varName]?.trim() || undefined };
  }
  if (/^[A-Z][A-Z0-9_]{2,63}$/.test(trimmed) && env[trimmed]?.trim()) {
    return { apiKeyEnv: trimmed, resolvedKey: env[trimmed]!.trim() };
  }
  // Reject shell command forms like `!op read ...`
  if (trimmed.startsWith("!")) return {};
  return { resolvedKey: trimmed };
}

function parseJsonProviders(
  source: "omp" | "pi",
  rawText: string,
  env: NodeJS.ProcessEnv,
  authMap: Record<string, string>,
): ParsedHarnessProvider[] {
  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch {
    return [];
  }
  if (!data || typeof data !== "object") return [];
  const obj = data as Record<string, unknown>;
  const providersObj =
    obj.providers && typeof obj.providers === "object" && !Array.isArray(obj.providers)
      ? (obj.providers as Record<string, unknown>)
      : obj;

  const out: ParsedHarnessProvider[] = [];
  for (const [providerName, entry] of Object.entries(providersObj)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const p = entry as Record<string, unknown>;
    const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl.trim() : typeof p.base_url === "string" ? p.base_url.trim() : undefined;
    const api = typeof p.api === "string" ? p.api.trim() : typeof p.protocol === "string" ? p.protocol.trim() : undefined;
    const keyInfo = resolveInlineApiKey(p.apiKey ?? p.api_key ?? authMap[providerName], env);
    const modelsRaw = Array.isArray(p.models) ? p.models : [];
    const models: ParsedHarnessModel[] = [];
    for (const m of modelsRaw) {
      if (typeof m === "string" && m.trim()) {
        models.push({ id: m.trim() });
      } else if (m && typeof m === "object") {
        const mo = m as Record<string, unknown>;
        const id = typeof mo.id === "string" ? mo.id.trim() : typeof mo.model === "string" ? mo.model.trim() : "";
        if (!id) continue;
        const name = typeof mo.name === "string" ? mo.name.trim() : undefined;
        const input = Array.isArray(mo.input) ? mo.input : [];
        const supportsImages = input.includes("image") ? true : input.length > 0 ? false : undefined;
        models.push({ id, name, supportsImages });
      }
    }
    if (models.length === 0 && !baseUrl) continue;
    out.push({
      source,
      providerName,
      api,
      baseUrl,
      apiKey: keyInfo.resolvedKey,
      apiKeyEnv: keyInfo.apiKeyEnv,
      models,
    });
  }
  return out;
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s.replace(/\s+#.*$/, "").trim();
}

/**
 * Lightweight zero-dependency YAML reader tailored to `~/.omp/agent/models.yml`
 * (`providers:` -> `<provider>:` -> `baseUrl`, `api`, `apiKey`, `models: [ - id: ... ]`).
 */
function parseOmpModelsYaml(
  rawText: string,
  env: NodeJS.ProcessEnv,
  authMap: Record<string, string>,
): ParsedHarnessProvider[] {
  const lines = rawText.split(/\r?\n/);
  const providers = new Map<string, ParsedHarnessProvider>();
  let inProviders = false;
  let providersIndent = -1;
  let curProvider: ParsedHarnessProvider | null = null;
  let providerIndent = -1;
  let inModels = false;
  let curModel: ParsedHarnessModel | null = null;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (/^providers\s*:\s*$/.test(trimmed)) {
      inProviders = true;
      providersIndent = indent;
      curProvider = null;
      inModels = false;
      curModel = null;
      continue;
    }
    if (!inProviders) continue;
    if (indent <= providersIndent && !trimmed.startsWith("-")) {
      inProviders = false;
      curProvider = null;
      inModels = false;
      curModel = null;
      continue;
    }

    // New provider key directly under `providers:`
    const keyMatch = /^([a-zA-Z0-9._-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (keyMatch && !trimmed.startsWith("-")) {
      const key = keyMatch[1]!;
      const rest = keyMatch[2]!.trim();
      if (providerIndent === -1 || indent === providerIndent) {
        if (rest === "") {
          providerIndent = indent;
          inModels = false;
          curModel = null;
          const existing = providers.get(key);
          curProvider = existing ?? {
            source: "omp",
            providerName: key,
            models: [],
          };
          providers.set(key, curProvider);
          continue;
        }
      }
      if (curProvider && indent > providerIndent) {
        if (key === "models") {
          inModels = true;
          curModel = null;
          continue;
        }
        if (!inModels) {
          const val = unquoteYamlScalar(rest);
          if (key === "baseUrl" || key === "base_url") curProvider.baseUrl = val;
          else if (key === "api" || key === "protocol") curProvider.api = val;
          else if (key === "apiKey" || key === "api_key") {
            const info = resolveInlineApiKey(val, env);
            curProvider.apiKey = info.resolvedKey;
            curProvider.apiKeyEnv = info.apiKeyEnv;
          }
          continue;
        }
        if (inModels && curModel) {
          const val = unquoteYamlScalar(rest);
          if (key === "id" || key === "model") curModel.id = val;
          else if (key === "name") curModel.name = val;
          continue;
        }
      }
    }

    if (curProvider && inModels && trimmed.startsWith("-")) {
      const itemBody = trimmed.slice(1).trim();
      const idMatch = /^(?:id|model)\s*:\s*(.+)$/.exec(itemBody);
      if (idMatch) {
        curModel = { id: unquoteYamlScalar(idMatch[1]!) };
        curProvider.models.push(curModel);
      } else if (itemBody && !itemBody.includes(":")) {
        curModel = { id: unquoteYamlScalar(itemBody) };
        curProvider.models.push(curModel);
      } else {
        curModel = { id: "" };
        curProvider.models.push(curModel);
      }
    }
  }

  return [...providers.values()]
    .map((p) => {
      const fallback = !p.apiKey && authMap[p.providerName] ? resolveInlineApiKey(authMap[p.providerName], env) : {};
      return {
        ...p,
        apiKey: p.apiKey ?? fallback.resolvedKey,
        apiKeyEnv: p.apiKeyEnv ?? fallback.apiKeyEnv,
        models: p.models.filter((m) => m.id.trim().length > 0),
      };
    })
    .filter((p) => p.models.length > 0 || Boolean(p.baseUrl));
}

function readAuthJsonMap(filePath: string): Record<string, string> {
  const raw = readTextIfExists(filePath);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.trim()) {
        out[k] = v.trim();
      } else if (v && typeof v === "object") {
        const vo = v as Record<string, unknown>;
        const candidate = vo.key ?? vo.apiKey ?? vo.api_key ?? vo.access ?? vo.token;
        if (typeof candidate === "string" && candidate.trim()) {
          out[k] = candidate.trim();
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

function scanHarnessProviders(homeDir: string, env: NodeJS.ProcessEnv): ParsedHarnessProvider[] {
  const results: ParsedHarnessProvider[] = [];
  const ompDir = path.join(homeDir, ".omp", "agent");
  const ompDotEnv = readTextIfExists(path.join(ompDir, ".env"));
  const ompEnv: NodeJS.ProcessEnv = ompDotEnv ? { ...parseDotEnvFile(ompDotEnv), ...env } : env;
  const ompAuth = readAuthJsonMap(path.join(ompDir, "auth.json"));

  const ompJson = readTextIfExists(path.join(ompDir, "models.json"));
  if (ompJson) results.push(...parseJsonProviders("omp", ompJson, ompEnv, ompAuth));
  for (const ymlName of ["models.yml", "models.yaml"]) {
    const ompYml = readTextIfExists(path.join(ompDir, ymlName));
    if (ompYml) results.push(...parseOmpModelsYaml(ompYml, ompEnv, ompAuth));
  }

  const piDir = path.join(homeDir, ".pi", "agent");
  const piAuth = readAuthJsonMap(path.join(piDir, "auth.json"));
  for (const jsonName of ["models.json", "models-store.json"]) {
    const piJson = readTextIfExists(path.join(piDir, jsonName));
    if (piJson) results.push(...parseJsonProviders("pi", piJson, env, piAuth));
  }
  return results;
}

function inferDecisionProtocol(
  provider: ParsedHarnessProvider,
  modelId: string,
): Exclude<DecisionBackendConfig["provider"], "mock"> | null {
  const api = (provider.api ?? "").toLowerCase();
  const base = (provider.baseUrl ?? "").toLowerCase();
  const lowerModel = modelId.toLowerCase();
  if (api.includes("systemone") || base.includes("/systemone")) {
    return "systemone";
  }
  if (api.includes("google") || api.includes("gemini") || lowerModel.includes("gemini-decision")) {
    return DECISION_MODEL_NAME_RE.test(modelId) ? "gemini_decisions" : null;
  }
  if (!DECISION_MODEL_NAME_RE.test(modelId)) {
    return null;
  }
  return "openai_json";
}

function shouldBypassProxyForBaseUrl(baseUrl: string | undefined, provider: DecisionBackendConfig["provider"]): boolean {
  if (provider === "gemini_decisions") return false;
  if (!baseUrl) return true;
  try {
    const u = new URL(baseUrl);
    if (u.hostname.endsWith("googleapis.com") || u.hostname.endsWith("google.com")) return false;
    return true;
  } catch {
    return true;
  }
}

function probeLocalSystemOne(timeoutMs = LOCAL_SYSTEMONE_PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = http.get(`${LOCAL_SYSTEMONE_PROBE_URL}/health`, (res) => {
      res.resume();
      finish((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 500);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(false);
    });
    req.on("error", () => finish(false));
  });
}

function sanitizeBaseUrl(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export async function discoverHostActionChainModels(opts?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  probeLocal?: boolean;
  loadLoginShellEnv?: boolean;
}): Promise<ActionChainDiscoverResult> {
  const env = buildEffectiveEnv(opts);
  const homeDir = opts?.homeDir ?? os.homedir();
  const hasProxy = Boolean(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy);
  const models: ActionChainDiscoveredModel[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: ActionChainDiscoveredModel) => {
    const key = `${item.provider}|${item.model.toLowerCase()}|${(item.baseUrl ?? "").toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    models.push(item);
  };

  // 1. Scan OMP / Pi local harnesses for decision models first (highest priority when ready)
  const harnessProviders = scanHarnessProviders(homeDir, env);
  for (const hp of harnessProviders) {
    const cleanUrl = sanitizeBaseUrl(hp.baseUrl);
    for (const m of hp.models) {
      const protocol = inferDecisionProtocol(hp, m.id);
      if (!protocol) continue;
      if (protocol !== "gemini_decisions" && !cleanUrl) continue;
      const sourceLabel = hp.source === "omp" ? `OMP · ${hp.providerName}` : `Pi · ${hp.providerName}`;
      const localAuthSource = `${hp.source}:${hp.providerName}`;
      const ready = Boolean(hp.apiKey);
      pushUnique({
        id: `${hp.source}:${hp.providerName}:${m.id}`,
        label: m.name || m.id,
        source: hp.source,
        sourceLabel,
        provider: protocol,
        model: m.id,
        ...(cleanUrl ? { baseUrl: cleanUrl } : {}),
        ...(hp.apiKeyEnv ? { apiKeyEnv: hp.apiKeyEnv } : {}),
        localAuthSource,
        bypassProxy: shouldBypassProxyForBaseUrl(cleanUrl, protocol),
        supportsImages: m.supportsImages ?? (protocol === "gemini_decisions"),
        ready,
        authHint: ready
          ? hp.apiKeyEnv
            ? `自动复用本机 ${hp.apiKeyEnv}`
            : `自动复用本机 ${hp.source.toUpperCase()} 凭据`
          : `发现模型定义，待补充 API Key`,
      });
    }
  }

  // 2. Google Gemini Decision 2 (env GEMINI_API_KEY / GOOGLE_API_KEY + optional GOOGLE_GEMINI_BASE_URL)
  const detectedGoogleVar = env.GEMINI_API_KEY?.trim()
    ? "GEMINI_API_KEY"
    : env.GOOGLE_API_KEY?.trim()
      ? "GOOGLE_API_KEY"
      : undefined;
  const googleBaseUrl = sanitizeBaseUrl(env.GOOGLE_GEMINI_BASE_URL) ?? DEFAULT_GEMINI_DECISIONS_URL;
  pushUnique({
    id: "google:gemini-decision-2",
    label: "Google Gemini Decision 2",
    source: "google",
    sourceLabel: "Google 官方",
    provider: "gemini_decisions",
    model: DEFAULT_GEMINI_DECISIONS_MODEL,
    baseUrl: googleBaseUrl,
    apiKeyEnv: detectedGoogleVar ?? "GEMINI_API_KEY",
    ...(detectedGoogleVar ? { localAuthSource: `env:${detectedGoogleVar}` } : {}),
    bypassProxy: false,
    supportsImages: true,
    ready: Boolean(detectedGoogleVar),
    authHint: detectedGoogleVar
      ? `检测到本机 ${detectedGoogleVar}${hasProxy ? "（自动走代理）" : ""}`
      : "填写 API Key 或复用小羊 Gemini 密钥即可接入",
  });

  // 3. Optional local SystemOne server probe (127.0.0.1:8090)
  if (opts?.probeLocal !== false) {
    const localUp = await probeLocalSystemOne();
    if (localUp) {
      pushUnique({
        id: "local:systemone:8090",
        label: "本机 SystemOne 引擎 (8090)",
        source: "local",
        sourceLabel: "本机直连",
        provider: "systemone",
        model: "systemone-local",
        baseUrl: `${LOCAL_SYSTEMONE_PROBE_URL}/v1/systemone`,
        bypassProxy: true,
        supportsImages: false,
        ready: true,
        authHint: "检测到本机 8090 端口在线，免密钥直连",
      });
    }
  }

  // Sort ready models first, keeping OMP/Pi discovered models ahead of generic fallbacks
  models.sort((a, b) => Number(b.ready) - Number(a.ready));

  return { models, hasProxy };
}

export function resolveLocalActionChainApiKey(
  backend: DecisionBackendConfig | null | undefined,
  opts?: {
    apiKey?: string;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    loadLoginShellEnv?: boolean;
  },
): { apiKey: string; authMode: string } {
  if (opts?.apiKey?.trim()) {
    return { apiKey: opts.apiKey.trim(), authMode: "synced_key" };
  }
  const env = buildEffectiveEnv(opts);
  if (backend?.apiKeyEnv && env[backend.apiKeyEnv]?.trim()) {
    return { apiKey: env[backend.apiKeyEnv]!.trim(), authMode: `env:${backend.apiKeyEnv}` };
  }

  const homeDir = opts?.homeDir ?? os.homedir();
  const src = backend?.localAuthSource?.trim();
  if (src) {
    if (src.startsWith("env:")) {
      const varName = src.slice(4).trim();
      if (varName && env[varName]?.trim()) {
        return { apiKey: env[varName]!.trim(), authMode: `env:${varName}` };
      }
    } else if (src.startsWith("omp:") || src.startsWith("pi:")) {
      const [prefix, providerName] = [src.slice(0, src.indexOf(":")), src.slice(src.indexOf(":") + 1)];
      const providers = scanHarnessProviders(homeDir, env);
      const matched = providers.find((p) => p.source === prefix && p.providerName === providerName && p.apiKey);
      if (matched?.apiKey) {
        return { apiKey: matched.apiKey, authMode: src };
      }
    }
  }

  if (backend?.provider === "gemini_decisions") {
    if (env.GEMINI_API_KEY?.trim()) return { apiKey: env.GEMINI_API_KEY.trim(), authMode: "env:GEMINI_API_KEY" };
    if (env.GOOGLE_API_KEY?.trim()) return { apiKey: env.GOOGLE_API_KEY.trim(), authMode: "env:GOOGLE_API_KEY" };
  }

  // Last-resort origin match against OMP/Pi configured providers
  if (backend?.baseUrl) {
    try {
      const targetOrigin = new URL(backend.baseUrl).origin;
      const providers = scanHarnessProviders(homeDir, env);
      const matched = providers.find((p) => {
        if (!p.apiKey || !p.baseUrl) return false;
        try {
          return new URL(p.baseUrl).origin === targetOrigin;
        } catch {
          return false;
        }
      });
      if (matched?.apiKey) {
        return { apiKey: matched.apiKey, authMode: `${matched.source}:${matched.providerName}` };
      }
    } catch {
      // ignore invalid URL
    }
  }

  return { apiKey: "", authMode: "none" };
}

export async function probeHostActionChainBackend(
  rawBackend: DecisionBackendConfig,
  opts?: {
    apiKey?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    loadLoginShellEnv?: boolean;
  },
): Promise<ActionChainProbeResult> {
  const started = performance.now();
  const clean = sanitizeDecisionBackendConfig(rawBackend, { strict: true });
  if (!clean) {
    return {
      ok: false,
      latencyMs: 0,
      provider: rawBackend?.provider ?? "systemone",
      error: "决策模型参数格式无效",
    };
  }
  if (clean.provider === "mock") {
    return {
      ok: true,
      latencyMs: 0,
      provider: "mock",
      model: clean.model ?? "mock-decision",
      authMode: "mock",
      detail: "离线模拟引擎已就绪",
    };
  }

  const env = buildEffectiveEnv(opts);
  const { apiKey, authMode } = resolveLocalActionChainApiKey(clean, {
    apiKey: opts?.apiKey,
    env,
    homeDir: opts?.homeDir,
    loadLoginShellEnv: opts?.loadLoginShellEnv,
  });

  let endpointUrl = "";
  let endpointHost = "";
  try {
    endpointUrl = resolveEndpointUrl(clean, env);
    endpointHost = new URL(endpointUrl).host;
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      provider: clean.provider,
      model: clean.model,
      authMode,
      error: (err as Error).message || "决策服务地址无效",
    };
  }

  const backend = new KeepAliveHttpDecisionBackend(clean, { apiKey, env });
  const timeoutMs = Math.max(1_000, Math.min(20_000, opts?.timeoutMs ?? DEFAULT_LIVE_PROBE_TIMEOUT_MS));
  try {
    const res = await backend.decide({
      objective: "Connectivity check: return done=true immediately.",
      doneCriteria: "Connectivity check succeeded.",
      antiCriteria: "Connectivity check failed.",
      groundingMode: "ax",
      recentHistory: [],
      actions: [
        { id: "noop", kind: "desktop_wait_stable", label: "Confirm online" },
      ],
      candidates: [],
      textSlots: {},
      timeoutMs,
    });
    const latencyMs = Math.round(res.apiMs);
    return {
      ok: true,
      latencyMs,
      provider: clean.provider,
      model: res.model ?? clean.model,
      endpointHost,
      viaProxy: backend.viaProxy,
      authMode,
      detail: `决策响应正常（done=${res.doneNoul.toFixed(2)}，${latencyMs}ms${backend.viaProxy ? "，经代理" : ""}）`,
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    let message = (err as Error).message || "连通测试失败";
    if (err instanceof DecisionBackendTimeoutError) {
      message = `请求超时（>${timeoutMs}ms），请检查服务地址或代理设置`;
    } else if (err instanceof DecisionBackendHttpError) {
      if (err.status === 401 || err.status === 403) {
        message = `鉴权失败（HTTP ${err.status}），请检查 API Key 或环境变量`;
      } else if (err.status === 404) {
        message = `接口不存在（HTTP 404），请核对服务地址与协议类型`;
      }
    }
    return {
      ok: false,
      latencyMs,
      provider: clean.provider,
      model: clean.model,
      endpointHost,
      viaProxy: backend.viaProxy,
      authMode,
      error: message,
    };
  } finally {
    backend.close();
  }
}
