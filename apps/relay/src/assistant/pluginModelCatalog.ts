/**
 * Relay Dynamic Upstream Plugin Model Catalog Fetcher & Periodic SWR Auto-Sync.
 *
 * Security & reliability invariants:
 * - Unsaved draft requests (changed provider/baseUrl/apiKey or draft overrides) run in strictly
 *   ephemeral preview mode: they NEVER overwrite persisted `snapshots`, `failCounts`, `nextRefreshAt`,
 *   `lastError`, SQLite, or live assistant memory.
 * - Strict origin isolation: changing `baseUrl` origin in a draft NEVER inherits saved secrets.
 * - Outbound requests enforce `assertPublicHttpUrl` + DNS-pinned sockets (or `redirect: "error"`
 *   for injected test fetchers), strict HTTP redirect rejection, timeout, and 2 MiB byte cap.
 * - Model IDs and labels are strictly sanitized against newline/prompt injection on ingress.
 * - Endpoint switches that fail (404/403/etc.) clear stale models from the old endpoint.
 */
import { createHash } from "node:crypto";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import {
  PLUGIN_MODEL_CATALOG_MAX_MODELS,
  PLUGIN_MODEL_CATALOG_RETRY_MAX_MS,
  PLUGIN_MODEL_CATALOG_RETRY_MIN_MS,
  PLUGIN_MODEL_CATALOG_STALE_MS,
  PLUGIN_MODEL_CATALOG_SYNC_INTERVAL_MS,
  PLUGIN_MODEL_FETCH_MAX_BYTES,
  PLUGIN_MODEL_FETCH_TIMEOUT_MS,
  classifyPluginModelCapabilities,
  getOfficialAssistantPluginMeta,
  imageApiRoot,
  sanitizeSafePluginModelId,
  sanitizeSafePromptText,
  type PluginModelCatalogSnapshot,
  type PluginModelFetchDraftRequest,
  type PluginModelModality,
  type PluginModelOption,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import { resolveContextConfig, trimBaseUrl } from "./pluginCredentialScope.ts";
import { CLOUD_MEDIA_PLUGINS, MIN_REDACT_SECRET_LEN } from "./pluginInheritance.ts";
import { getSdkAssistantPlugin } from "../../../../plugins/sdkRegistry.ts";
import { redactPluginSecrets, type AssistantPluginRuntime, type PluginRuntimeConfigSlice } from "./pluginRuntime.ts";
import { assertPublicHttpUrl, type LookupFn } from "./publicWeb.ts";

const PLUGIN_MODEL_CATALOGS_SETTING_KEY = "assistant.pluginModelCatalogs.v1";
const ENDPOINT_FINGERPRINT_HEX_LEN = 16;
const MAX_MODEL_LABEL_CHARS = 120;
const MAX_ERROR_SNIPPET_CHARS = 180;
const MAX_HEADERS_BYTES = 32 * 1024;
const MAX_BACKOFF_EXPONENT = 6;
const GEMINI_IMAGE_HINT_MIN_RANK_SCORE = 95;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 300;
const HTTP_REDIRECT_MIN = 300;
const HTTP_REDIRECT_MAX = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_REQUEST = 400;
const HTTP_BAD_GATEWAY = 502;
const GEMINI_IMAGE_HINTS_RE = /(?:image|imagen|flash-image|banana)/i;

export class PluginModelFetchError extends Error {
  readonly status: number;
  readonly code: "bad_request" | "not_found" | "upstream_error";
  constructor(status: number, code: "bad_request" | "not_found" | "upstream_error", message: string) {
    super(message);
    this.name = "PluginModelFetchError";
    this.status = status;
    this.code = code;
  }
}

export interface PluginModelCatalogUpdateMeta { isInitial: boolean; addedIds: string[]; removedIds: string[]; usedDraft: boolean; }
export interface PluginModelFetchOutcome { snapshot: PluginModelCatalogSnapshot; ephemeral: boolean; profiledByHook: boolean; }

export interface PluginModelCatalogServiceOptions {
  store?: Store;
  getPluginConfig: (pluginId: string) => PluginRuntimeConfigSlice;
  getEnabledPlugins?: () => Partial<Record<string, boolean>>;
  hasLearnedProfiles?: (pluginId: string) => boolean;
  pluginRuntime?: AssistantPluginRuntime; fetchImpl?: typeof fetch; lookup?: LookupFn;
  allowTestLoopbackOrigins?: ReadonlySet<string>; now?: () => number; syncIntervalMs?: number; staleMs?: number;
  onCatalogUpdated?: (snapshot: PluginModelCatalogSnapshot, meta: PluginModelCatalogUpdateMeta) => void;
  log?: (msg: string) => void;
}

// Process-local only. Never persist or expose the fingerprint of a secret.
const scopeOf = (config: PluginRuntimeConfigSlice) => createHash("sha256")
  .update(JSON.stringify([config.assistantSource, config.values, config.secrets.apiKey])).digest("hex");

const computeEndpointFingerprint = (provider: string, baseUrl: string): string =>
  createHash("sha256").update(`${provider.toLowerCase()}|${trimBaseUrl(baseUrl)}`).digest("hex").slice(0, ENDPOINT_FINGERPRINT_HEX_LEN);

function buildModelsCandidateUrls(baseUrl: string, provider: string): string[] {
  const clean = trimBaseUrl(baseUrl);
  if (!clean) return [];
  if (/\/models$/i.test(clean)) return [clean];
  try {
    const parsed = new URL(clean);
    if (parsed.pathname === "" || parsed.pathname === "/") {
      // Gemini bare origins serve `/v1beta/models` natively; try it first to avoid a 404 RTT.
      return provider === "gemini" ? [`${clean}/v1beta/models`, `${clean}/models`] : [`${clean}/models`, `${clean}/v1/models`];
    }
  } catch { /* syntax checked downstream */ }
  return [`${clean}/models`];
}

function imageCatalogUrls(base: string, provider: string, inherited: boolean): string[] {
  // Never try alternative paths with the assistant's credentials. Keep the
  // older, explicit catalog-only /models input and 404 fallback for bare hosts.
  try {
    const canonical = imageApiRoot(base, provider) + "/models";
    if (inherited) return [canonical];
    if (/\/models$/i.test(base)) return [base];
    return new URL(base).pathname === "/" ? [canonical, base + "/models"] : [canonical];
  } catch {
    throw new PluginModelFetchError(HTTP_BAD_REQUEST, "bad_request", "图片服务地址格式无效");
  }
}

function extractRawUpstreamEntries(payload: unknown): Array<{ id: string; label?: string; geminiMethods?: string[] }> {
  const rawList: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? Array.isArray((payload as { data?: unknown }).data) ? (payload as { data: unknown[] }).data
        : Array.isArray((payload as { models?: unknown }).models) ? (payload as { models: unknown[] }).models : []
      : [];
  const out: Array<{ id: string; label?: string; geminiMethods?: string[] }> = [];
  for (const item of rawList) {
    if (typeof item === "string") {
      const id = sanitizeSafePluginModelId(item);
      if (id) out.push({ id });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = sanitizeSafePluginModelId(
      (typeof rec.id === "string" && rec.id) || (typeof rec.name === "string" && rec.name) || (typeof rec.model === "string" && rec.model) || "",
    );
    if (!id) continue;
    const rawLabel = (typeof rec.displayName === "string" && rec.displayName) ||
      (typeof rec.display_name === "string" && rec.display_name) ||
      (typeof rec.label === "string" && rec.label) || "";
    const label = sanitizeSafePromptText(rawLabel, MAX_MODEL_LABEL_CHARS) || undefined;
    const geminiMethods = Array.isArray(rec.supportedGenerationMethods)
      ? rec.supportedGenerationMethods.filter((m): m is string => typeof m === "string") : undefined;
    out.push({ id, ...(label ? { label } : {}), ...(geminiMethods?.length ? { geminiMethods } : {}) });
  }
  return out;
}

function buildSortedModelOptions(
  payload: unknown,
  modality: PluginModelModality,
  prevById: ReadonlyMap<string, PluginModelOption>,
  now: number,
): PluginModelOption[] {
  const seen = new Set<string>();
  const options: PluginModelOption[] = [];
  for (const entry of extractRawUpstreamEntries(payload)) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const classified = classifyPluginModelCapabilities(entry.id, modality);
    const geminiBoost = modality === "image" && entry.geminiMethods?.includes("generateContent") && GEMINI_IMAGE_HINTS_RE.test(entry.id);
    options.push({
      id: entry.id,
      label: entry.label || entry.id,
      modality,
      modalityMatch: classified.modalityMatch || Boolean(geminiBoost),
      rankScore: geminiBoost ? Math.max(classified.rankScore, GEMINI_IMAGE_HINT_MIN_RANK_SCORE) : classified.rankScore,
      capabilities: classified.capabilities,
      strengthsZh: classified.strengthsZh,
      bestFor: classified.bestFor,
      source: "upstream",
      addedAt: prevById.get(entry.id)?.addedAt ?? now,
    });
  }
  options.sort((a, b) =>
    (Number(b.modalityMatch === true) - Number(a.modalityMatch === true)) ||
    ((b.rankScore ?? 0) - (a.rankScore ?? 0)) ||
    a.id.localeCompare(b.id),
  );
  return options.slice(0, PLUGIN_MODEL_CATALOG_MAX_MODELS);
}

async function readFetchResponseBounded(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    throw new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", `上游模型列表超过大小限制（>${maxBytes} 字节）`);
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", `上游模型列表超过大小限制（>${maxBytes} 字节）`);
    return Buffer.from(buf).toString("utf8");
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel("response_too_large"); } catch { /* ignore */ }
        throw new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", `上游模型列表超过大小限制（>${maxBytes} 字节）`);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function pinnedNodeHttpGet(
  url: URL,
  pinnedAddress: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxBytes: number,
): Promise<{ status: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    const secure = url.protocol === "https:";
    const req = (secure ? https : http).request(
      {
        hostname: pinnedAddress,
        ...(url.port ? { port: Number(url.port) } : {}),
        ...(secure && !isIP(host) ? { servername: host } : {}),
        method: "GET",
        path: url.pathname + url.search,
        headers: { Host: url.host, Accept: "application/json", ...headers },
        agent: false,
        maxHeaderSize: MAX_HEADERS_BYTES,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= HTTP_REDIRECT_MIN && status < HTTP_REDIRECT_MAX) {
          res.destroy();
          reject(new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", "出于安全限制，拉取模型列表禁止 HTTP 重定向"));
          return;
        }
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          reject(new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", `上游模型列表超过大小限制（>${maxBytes} 字节）`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > maxBytes) {
            settled = true;
            res.destroy();
            reject(new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", `上游模型列表超过大小限制（>${maxBytes} 字节）`));
            return;
          }
          chunks.push(buf);
        });
        res.once("end", () => { if (!settled) { settled = true; resolve({ status, bodyText: Buffer.concat(chunks).toString("utf8") }); } });
        res.once("error", (err) => { if (!settled) { settled = true; reject(err); } });
      },
    );
    req.once("error", reject);
    req.end();
  });
}

export class PluginModelCatalogService {
  private readonly store?: Store; private readonly getPluginConfig: (pluginId: string) => PluginRuntimeConfigSlice;
  private readonly getEnabledPlugins?: () => Partial<Record<string, boolean>>;
  private readonly hasLearnedProfiles?: (pluginId: string) => boolean;
  private readonly pluginRuntime?: AssistantPluginRuntime; private readonly fetchImpl?: typeof fetch;
  private readonly lookup: LookupFn; private readonly allowTestLoopbackOrigins: ReadonlySet<string>;
  private readonly nowFn: () => number; private readonly syncIntervalMs: number; private readonly staleMs: number;
  private readonly onCatalogUpdated?: (snapshot: PluginModelCatalogSnapshot, meta: PluginModelCatalogUpdateMeta) => void;
  private readonly log?: (msg: string) => void;
  private readonly inherited = new Map<string, { scope: string; snapshot: PluginModelCatalogSnapshot }>();
  private readonly snapshots = new Map<string, PluginModelCatalogSnapshot>();
  private readonly inflight = new Map<string, Promise<PluginModelFetchOutcome>>();
  private readonly failCounts = new Map<string, number>();
  private readonly activeControllers = new Set<AbortController>();
  private syncTimer: ReturnType<typeof setInterval> | null = null; private stopped = false;

  constructor(opts: PluginModelCatalogServiceOptions) {
    this.store = opts.store; this.getPluginConfig = opts.getPluginConfig; this.getEnabledPlugins = opts.getEnabledPlugins;
    this.hasLearnedProfiles = opts.hasLearnedProfiles; this.pluginRuntime = opts.pluginRuntime; this.fetchImpl = opts.fetchImpl;
    this.lookup = opts.lookup ?? ((host) => dns.lookup(host, { all: true }));
    this.allowTestLoopbackOrigins = opts.allowTestLoopbackOrigins ?? new Set();
    this.nowFn = opts.now ?? (() => Date.now()); this.syncIntervalMs = opts.syncIntervalMs ?? PLUGIN_MODEL_CATALOG_SYNC_INTERVAL_MS;
    this.staleMs = opts.staleMs ?? PLUGIN_MODEL_CATALOG_STALE_MS; this.onCatalogUpdated = opts.onCatalogUpdated; this.log = opts.log;
    const raw = this.store?.getSetting<Record<string, PluginModelCatalogSnapshot>>(PLUGIN_MODEL_CATALOGS_SETTING_KEY);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [id, snap] of Object.entries(raw)) {
        if (snap && typeof snap === "object" && Array.isArray(snap.models)) this.snapshots.set(id, snap);
      }
    }
  }

  private persist(): void {
    if (!this.store) return;
    this.store.putSetting(PLUGIN_MODEL_CATALOGS_SETTING_KEY, Object.fromEntries(this.snapshots.entries()));
  }

  resolveDynamicModelField(pluginId: string): { fieldKey: string; modality: PluginModelModality } | null {
    const fields = this.pluginRuntime?.getPlugin(pluginId)?.manifest.configFields ?? getOfficialAssistantPluginMeta(pluginId)?.configFields;
    const hit = fields?.find((f) => Boolean(f.dynamicModels));
    return hit?.dynamicModels ? { fieldKey: hit.key, modality: hit.dynamicModels.modality } : null;
  }

  listDynamicModelPluginIds(): string[] {
    const ids = new Set<string>();
    for (const def of this.pluginRuntime?.listPlugins() ?? []) {
      if (def.manifest.configFields?.some((f) => Boolean(f.dynamicModels))) ids.add(def.manifest.id);
    }
    for (const id of ["image-gen", "video-gen", "audio-tts"]) {
      if (this.resolveDynamicModelField(id)) ids.add(id);
    }
    return [...ids];
  }

  isInherited(pluginId: string): boolean { return !!this.getPluginConfig(pluginId).inheritedFromAssistant; }

  getCatalog(pluginId: string): PluginModelCatalogSnapshot | null {
    const current = this.getPluginConfig(pluginId);
    const preview = this.inherited.get(pluginId);
    if (current.inheritedFromAssistant && preview?.scope === scopeOf(current)) return preview.snapshot;
    this.inherited.delete(pluginId);
    if (current.inheritedFromAssistant) return null;
    const cached = this.snapshots.get(pluginId);
    if (!cached || !current.values.baseUrl || !current.secrets.apiKey) return null;
    const fingerprint = computeEndpointFingerprint(String(current.values.provider || "openai_compat"), String(current.values.baseUrl));
    return cached.endpointFingerprint === fingerprint ? cached : null;
  }
  isStale(pluginId: string, nowMs = this.nowFn()): boolean { const s = this.getCatalog(pluginId); return !s || nowMs >= s.nextRefreshAt; }
  isRefreshing(pluginId: string): boolean { return !this.isInherited(pluginId) && this.inflight.has(pluginId); }

  private resolveEffectiveCreds(pluginId: string, draft?: PluginModelFetchDraftRequest) {
    const saved = this.getPluginConfig(pluginId);
    const def = this.pluginRuntime ? this.pluginRuntime.getPlugin(pluginId) : getSdkAssistantPlugin(pluginId);
    const config = resolveContextConfig(def, saved, { values: draft?.values ?? {}, secrets: draft?.secrets ?? {} });
    const baseUrl = trimBaseUrl(config.values.baseUrl);
    const provider = String(config.values.provider || "openai_compat");
    const apiKey = config.secrets.apiKey?.trim() ?? "";
    const isEphemeralDraft = !!saved.inheritedFromAssistant || baseUrl !== trimBaseUrl(saved.values.baseUrl) ||
      provider !== (saved.values.provider || "openai_compat") || apiKey !== (saved.secrets.apiKey?.trim() ?? "");
    const scope = scopeOf(saved);
    const current = () => scopeOf(this.getPluginConfig(pluginId)) === scope;
    const check = () => {
      if (!current()) throw new PluginModelFetchError(HTTP_BAD_REQUEST, "bad_request", "模型配置已变化，请重新拉取");
    };
    return { provider, baseUrl, apiKey, isEphemeralDraft, inherited: config.inheritedFromAssistant, scope, current, check };
  }

  private async requestModelsJson(urlStr: string, headers: Record<string, string>, secretValues: readonly string[], check: () => void) {
    let parsed: URL;
    try { parsed = new URL(urlStr); } catch {
      throw new PluginModelFetchError(HTTP_BAD_REQUEST, "bad_request", "服务地址格式无效，请以 http:// 或 https:// 开头");
    }
    let pinnedAddress: string | undefined;
    if (!this.allowTestLoopbackOrigins.has(parsed.origin)) {
      try {
        parsed = await assertPublicHttpUrl(urlStr, async (host) => {
          const records = await this.lookup(host);
          pinnedAddress = records[0]?.address;
          return records;
        });
      } catch (err) {
        throw new PluginModelFetchError(HTTP_BAD_REQUEST, "bad_request", redactPluginSecrets(err instanceof Error ? err.message : String(err), secretValues));
      }
    } else {
      if (parsed.username || parsed.password) throw new PluginModelFetchError(HTTP_BAD_REQUEST, "bad_request", "服务地址不能携带内嵌账号或密码");
      pinnedAddress = parsed.hostname.replace(/^\[|\]$/g, "");
    }

    check();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PLUGIN_MODEL_FETCH_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    this.activeControllers.add(ctrl);
    try {
      if (this.fetchImpl) {
        let res: Response;
        try {
          res = await this.fetchImpl(parsed.toString(), { method: "GET", headers: { Accept: "application/json", ...headers }, redirect: "error", signal: ctrl.signal });
        } catch (err) {
          if (/redirect/i.test(err instanceof Error ? err.message : String(err))) {
            throw new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", "出于安全限制，拉取模型列表禁止 HTTP 重定向");
          }
          throw err;
        }
        if (res.status >= HTTP_REDIRECT_MIN && res.status < HTTP_REDIRECT_MAX) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          throw new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", "出于安全限制，拉取模型列表禁止 HTTP 重定向");
        }
        return { status: res.status, bodyText: await readFetchResponseBounded(res, PLUGIN_MODEL_FETCH_MAX_BYTES) };
      }
      const targetAddr = pinnedAddress ?? parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
      if (!isIP(targetAddr)) throw new PluginModelFetchError(HTTP_BAD_REQUEST, "bad_request", "无法解析上游服务地址");
      return await pinnedNodeHttpGet(parsed, targetAddr, headers, ctrl.signal, PLUGIN_MODEL_FETCH_MAX_BYTES);
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(ctrl);
    }
  }

  private probeTarget(pluginId: string) {
    const def = getSdkAssistantPlugin(pluginId);
    if (!def || !CLOUD_MEDIA_PLUGINS.some(id => id === pluginId) ||
        (this.pluginRuntime && this.pluginRuntime.getPlugin(pluginId) !== def)) return;
    const creds = this.resolveEffectiveCreds(pluginId);
    const { baseUrl, provider, apiKey } = creds;
    if (!["openai_compat", "gemini"].includes(provider) || apiKey.length < MIN_REDACT_SECRET_LEN) return;
    const selected = this.getPluginConfig(pluginId).values.model ??
      def.manifest.configFields?.find(field => field.key === "model")?.defaultValue;
    if (typeof selected !== "string" || !selected || sanitizeSafePluginModelId(selected) !== selected) return;
    let url: URL;
    try { url = new URL(baseUrl); } catch { return; }
    if (url.protocol !== "https:" || url.username || url.password || /[?#]/.test(baseUrl) ||
        trimBaseUrl(url.href) !== baseUrl || baseUrl.includes(apiKey) || baseUrl.includes(encodeURIComponent(apiKey))) return;
    if (pluginId === "image-gen") {
      try { return { creds, selected, endpoint: imageApiRoot(baseUrl, provider) + "/models" }; } catch { return; }
    }
    const suffix = provider === "gemini" && !baseUrl.endsWith("/v1beta") ? "/v1beta/models" : "/models";
    return { creds, selected, endpoint: baseUrl + suffix };
  }

  canProbeConfiguredModel(pluginId: string): boolean {
    return !!this.probeTarget(pluginId);
  }

  /**
   * A user-approved, single, uncached GET. No learning, cache mutation, logging, draft,
   * redirect, fallback endpoint, or generation. A listing does not prove model execution.
   */
  async probeConfiguredModel(pluginId: string, reauthorize: () => void): Promise<boolean> {
    const target = this.probeTarget(pluginId);
    if (!target || this.stopped) return false;
    const { creds, selected, endpoint } = target;
    const check = () => { reauthorize(); creds.check(); };
    check();
    const headers: Record<string, string> = creds.provider === "gemini"
      ? { "x-goog-api-key": creds.apiKey }
      : { Authorization: `Bearer ${creds.apiKey}` };
    const { status, bodyText } = await this.requestModelsJson(endpoint, headers, [creds.apiKey], check);
    check();
    if (status < HTTP_OK_MIN || status >= HTTP_OK_MAX ||
        bodyText.includes(creds.apiKey) || bodyText.includes(encodeURIComponent(creds.apiKey))) return false;
    const payload = JSON.parse(bodyText) as { data?: unknown; models?: unknown; error?: unknown } | null;
    const models = payload?.data ?? payload?.models;
    if (!Array.isArray(models) || payload?.error) return false;
    return models.some(row => {
      const name = typeof row === "string" ? row : row?.id ?? row?.name;
      return name === selected || (creds.provider === "gemini" && name === "models/" + selected);
    });
  }

  async fetchModelsWithMeta(
    pluginId: string,
    opts: { draft?: PluginModelFetchDraftRequest; force?: boolean } = {},
  ): Promise<PluginModelFetchOutcome> {
    const fieldSpec = this.resolveDynamicModelField(pluginId);
    if (!fieldSpec) throw new PluginModelFetchError(HTTP_NOT_FOUND, "not_found", `插件「${pluginId}」暂不支持动态模型列表`);
    const creds = this.resolveEffectiveCreds(pluginId, opts.draft);
    if ((!creds.isEphemeralDraft || creds.inherited) && !opts.force) {
      const cached = this.getCatalog(pluginId);
      if (cached && this.nowFn() < cached.nextRefreshAt) {
        return { snapshot: cached, ephemeral: creds.isEphemeralDraft, profiledByHook: false };
      }
      const existing = this.inflight.get(pluginId);
      if (!creds.inherited && existing) return existing;
    }
    const work = this.executeFetch(pluginId, fieldSpec.modality, creds);
    if (!creds.isEphemeralDraft) {
      this.inflight.set(pluginId, work);
      work.finally(() => { if (this.inflight.get(pluginId) === work) this.inflight.delete(pluginId); }).catch(() => undefined);
    }
    return work;
  }

  async fetchModels(pluginId: string, opts: { draft?: PluginModelFetchDraftRequest; force?: boolean } = {}): Promise<PluginModelCatalogSnapshot> {
    const res = await this.fetchModelsWithMeta(pluginId, opts);
    return res.snapshot;
  }

  private async executeFetch(
    pluginId: string,
    modality: PluginModelModality,
    creds: ReturnType<PluginModelCatalogService["resolveEffectiveCreds"]>,
  ): Promise<PluginModelFetchOutcome> {
    const now = this.nowFn();
    const secretsToRedact = creds.apiKey ? [creds.apiKey] : [];
    if (!creds.baseUrl) throw new PluginModelFetchError(HTTP_BAD_REQUEST, "bad_request", "请先填写服务地址后再拉取模型");
    if (!creds.apiKey) throw new PluginModelFetchError(HTTP_BAD_REQUEST, "bad_request", "请先填写 API 密钥后再拉取模型");

    const headers: Record<string, string> = creds.provider === "gemini"
      ? { "x-goog-api-key": creds.apiKey }
      : { Authorization: `Bearer ${creds.apiKey}` };
    const candidates = pluginId === "image-gen" && creds.provider !== "custom_http"
      ? imageCatalogUrls(creds.baseUrl, creds.provider, !!creds.inherited)
      : creds.inherited
      ? [creds.baseUrl + (creds.provider === "gemini" ? "/v1beta/models" : "/models")]
      : buildModelsCandidateUrls(creds.baseUrl, creds.provider);
    if (candidates.length === 0) throw new PluginModelFetchError(HTTP_BAD_REQUEST, "bad_request", "服务地址格式无效");
    const nextFingerprint = computeEndpointFingerprint(creds.provider, creds.baseUrl);

    try {
      let lastRes: { status: number; bodyText: string } | null = null;
      for (let i = 0; i < candidates.length; i += 1) {
        lastRes = await this.requestModelsJson(candidates[i]!, headers, secretsToRedact, creds.check);
        creds.check();
        if ((lastRes.status >= HTTP_OK_MIN && lastRes.status < HTTP_OK_MAX) || lastRes.status !== HTTP_NOT_FOUND) break;
      }
      if (!lastRes || lastRes.status < HTTP_OK_MIN || lastRes.status >= HTTP_OK_MAX) {
        const snippet = creds.inherited ? "" : redactPluginSecrets(lastRes?.bodyText ?? "", secretsToRedact)
          .replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_SNIPPET_CHARS);
        const code = lastRes?.status ?? 0;
        const msg = code === HTTP_UNAUTHORIZED || code === HTTP_FORBIDDEN
          ? `上游鉴权失败（HTTP ${code}），请检查 API 密钥`
          : `拉取模型列表失败（HTTP ${code}）${snippet ? `：${snippet}` : ""}`;
        throw new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", msg);
      }
      let parsedPayload: unknown;
      try { parsedPayload = JSON.parse(lastRes.bodyText); } catch {
        throw new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", "上游返回的模型列表不是有效 JSON");
      }

      const prev = creds.isEphemeralDraft ? undefined : this.snapshots.get(pluginId);
      const prevById = new Map((prev?.models ?? []).map((m) => [m.id, m] as const));
      const models = buildSortedModelOptions(parsedPayload, modality, prevById, now);
      const rendered = JSON.stringify(models);
      if (rendered.includes(creds.apiKey) || rendered.includes(encodeURIComponent(creds.apiKey))) {
        throw new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", "已拦截上游返回的敏感信息");
      }
      const nextIds = new Set(models.map((m) => m.id));
      const isInitial = !prev || prev.models.length === 0;
      const addedIds = isInitial ? models.map((m) => m.id) : models.filter((m) => !prevById.has(m.id)).map((m) => m.id);
      const removedIds = isInitial ? [] : [...prevById.keys()].filter((id) => !nextIds.has(id));

      const snapshot: PluginModelCatalogSnapshot = {
        pluginId, provider: creds.provider, endpointFingerprint: nextFingerprint,
        models, fetchedAt: now, nextRefreshAt: now + this.staleMs, addedIds, removedIds,
      };
      if (creds.isEphemeralDraft) {
        if (creds.inherited) this.inherited.set(pluginId, { scope: creds.scope, snapshot });
        return { snapshot, ephemeral: true, profiledByHook: false };
      }

      this.failCounts.delete(pluginId);
      this.snapshots.set(pluginId, snapshot);
      this.persist();
      let profiledByHook = false;
      const missingProfiles = this.hasLearnedProfiles ? !this.hasLearnedProfiles(pluginId) : false;
      if (isInitial || addedIds.length > 0 || removedIds.length > 0 || missingProfiles) {
        profiledByHook = true;
        try { this.onCatalogUpdated?.(snapshot, { isInitial, addedIds, removedIds, usedDraft: false }); } catch (cbErr) {
          this.log?.(`plugin-models: profile hook failed for ${pluginId}: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`);
        }
      }
      return { snapshot, ephemeral: false, profiledByHook };
    } catch (err) {
      const safeMsg = redactPluginSecrets(err instanceof Error ? err.message : String(err), secretsToRedact);
      if (!creds.isEphemeralDraft && creds.current()) {
        const fails = (this.failCounts.get(pluginId) ?? 0) + 1;
        this.failCounts.set(pluginId, fails);
        const backoffMs = Math.min(PLUGIN_MODEL_CATALOG_RETRY_MAX_MS, PLUGIN_MODEL_CATALOG_RETRY_MIN_MS * (2 ** Math.min(MAX_BACKOFF_EXPONENT, fails - 1)));
        const prev = this.snapshots.get(pluginId);
        if (prev) {
          const endpointChanged = prev.endpointFingerprint !== nextFingerprint;
          const nextSnap: PluginModelCatalogSnapshot = endpointChanged
            ? {
                pluginId, provider: creds.provider, endpointFingerprint: nextFingerprint,
                models: [], fetchedAt: now, nextRefreshAt: now + backoffMs,
                addedIds: [], removedIds: prev.models.map((m) => m.id), lastError: safeMsg,
              }
            : { ...prev, nextRefreshAt: now + backoffMs, lastError: safeMsg };
          this.snapshots.set(pluginId, nextSnap);
          this.persist();
          if (endpointChanged && prev.models.length > 0) {
            try { this.onCatalogUpdated?.(nextSnap, { isInitial: false, addedIds: [], removedIds: nextSnap.removedIds, usedDraft: false }); } catch { /* ignore */ }
          }
        }
      }
      if (err instanceof PluginModelFetchError) throw new PluginModelFetchError(err.status, err.code, safeMsg);
      throw new PluginModelFetchError(HTTP_BAD_GATEWAY, "upstream_error", safeMsg || "拉取上游模型列表失败");
    }
  }

  refreshIfStale(pluginId: string): void {
    if (this.stopped || !this.resolveDynamicModelField(pluginId) || !this.isStale(pluginId)) return;
    const creds = this.resolveEffectiveCreds(pluginId);
    if (creds.inherited || !creds.baseUrl || !creds.apiKey) return;
    void this.fetchModels(pluginId).catch(() => undefined);
  }

  triggerBackgroundRefresh(pluginId: string, force = false): void {
    if (this.stopped || !this.resolveDynamicModelField(pluginId)) return;
    if (this.isInherited(pluginId)) return;
    const cached = this.getCatalog(pluginId);
    if (!force && cached && !this.isStale(pluginId) && this.hasLearnedProfiles && !this.hasLearnedProfiles(pluginId)) {
      try {
        this.onCatalogUpdated?.(cached, { isInitial: true, addedIds: cached.models.map((m) => m.id), removedIds: [], usedDraft: false });
      } catch { /* ignore */ }
      return;
    }
    const creds = this.resolveEffectiveCreds(pluginId);
    if (creds.inherited || !creds.baseUrl || !creds.apiKey) return;
    void this.fetchModels(pluginId, { force }).catch(() => undefined);
  }

  async runBackgroundSyncCycle(): Promise<void> {
    if (this.stopped) return;
    const enabled = this.getEnabledPlugins?.() ?? {};
    for (const pluginId of this.listDynamicModelPluginIds()) {
      if (this.stopped || enabled[pluginId] !== true || !this.isStale(pluginId)) continue;
      const creds = this.resolveEffectiveCreds(pluginId);
      if (creds.inherited || !creds.baseUrl || !creds.apiKey) continue;
      try { await this.fetchModels(pluginId); } catch { /* backoff persisted */ }
    }
  }

  startBackgroundSync(): void {
    if (this.stopped || this.syncTimer) return;
    this.syncTimer = setInterval(() => { void this.runBackgroundSyncCycle(); }, this.syncIntervalMs);
    if (typeof this.syncTimer.unref === "function") this.syncTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    for (const ctrl of this.activeControllers) { try { ctrl.abort(); } catch { /* ignore */ } }
    this.activeControllers.clear();
  }
}
