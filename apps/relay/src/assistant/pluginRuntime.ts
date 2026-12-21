/**
 * Relay Assistant Plugin SDK v1 Runtime & Bounded Media Asset Store.
 *
 * Security & reliability invariants:
 * - Strict SDK v1 schema validation + globally unique tool names across plugins.
 * - Recursion/cycle depth guard (`MAX_PLUGIN_CALL_DEPTH = 4`) on `ctx.invokePluginTool`.
 * - Secrets read via `ctx.getSecret` are scrubbed from all outputs, errors, and steps.
 * - `ctx.fetchSafe` enforces SSRF protection (blocking loopback, RFC1918, link-local
 *   `169.254.169.254`, IPv6 loopback/ULA, non-HTTP schemes, and private redirect hops).
 * - Bounded media store with opaque `med_<24hex>` IDs, strict MIME allowlist, SVG XSS
 *   sanitization/rejection, and authenticated download serving headers.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  ASSISTANT_MEDIA_ASSET_ID_RE,
  ASSISTANT_MEDIA_PREFIX,
  MAX_PLUGIN_CALL_DEPTH,
  validateAssistantPluginDefinition,
  type AssistantItemAttachment,
  type AssistantMediaAssetRecord,
  type AssistantMediaKind,
  type AssistantPluginContext,
  type AssistantPluginDefinition,
  type AssistantPluginFetchInit,
  type AssistantPluginFetchResponse,
  type AssistantPluginHealth,
  type AssistantPluginToolExecutionResult,
  type ListMediaAssetsQuery,
  type SaveMediaAssetInput,
} from "@herdr-pocket/protocol";
import { ASSISTANT_SDK_PLUGINS } from "../../../../plugins/sdkRegistry.ts";
import type { Store } from "../store.ts";
import type { ToolDef } from "./llm.ts";
import { assertPublicHttpUrl, type LookupFn } from "./plugins.ts";

const MEDIA_STORE_SETTING_KEY = "assistant.pluginMediaIndex.v1";
const MEDIA_ID_RANDOM_BYTES = 12;
const MEDIA_DIR_MODE = 0o700;
const MEDIA_FILE_MODE = 0o600;
const MAX_MEDIA_ASSETS = 500;
const MAX_IMAGE_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_AUDIO_MEDIA_BYTES = 15 * 1024 * 1024;
const MAX_SVG_MEDIA_BYTES = 2 * 1024 * 1024;
const DEFAULT_PLUGIN_FETCH_TIMEOUT_MS = 15_000;
const MAX_PLUGIN_FETCH_TIMEOUT_MS = 60_000;
const MAX_PLUGIN_FETCH_REDIRECTS = 3;
const MIN_REDACT_SECRET_LEN = 4;
const REDACT_TOKEN = "[REDACTED]";

export const ASSISTANT_MEDIA_SECURITY_HEADERS = {
  csp: "default-src 'none'; sandbox",
  noSniff: "nosniff",
  cacheControl: "private, max-age=86400, immutable",
} as const;

const ALLOWED_MEDIA_MIMES_BY_KIND: Readonly<Record<AssistantMediaKind, ReadonlySet<string>>> = {
  image: new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  sticker: new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"]),
  svg: new Set(["image/svg+xml"]),
  video: new Set(["video/mp4", "video/webm"]),
  audio: new Set(["audio/mpeg", "audio/mp3", "audio/wav", "audio/ogg", "audio/opus", "audio/webm"]),
};

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/webm": "webm",
};

const DANGEROUS_SVG_PATTERNS = [
  /<script\b/i,
  /<foreignObject\b/i,
  /<iframe\b/i,
  /<object\b/i,
  /<embed\b/i,
  /\bon[a-z]+\s*=/i,
  /javascript\s*:/i,
] as const;

function maxBytesForKind(kind: AssistantMediaKind): number {
  switch (kind) {
    case "video":
      return MAX_VIDEO_MEDIA_BYTES;
    case "audio":
      return MAX_AUDIO_MEDIA_BYTES;
    case "svg":
      return MAX_SVG_MEDIA_BYTES;
    default:
      return MAX_IMAGE_MEDIA_BYTES;
  }
}

interface StoredMediaEntry {
  record: AssistantMediaAssetRecord;
  storageKey: string;
}

export interface AssistantMediaStoreOptions {
  store?: Store;
  dbPath?: string;
  mediaDir?: string;
}

/**
 * Bounded on-disk + metadata-indexed media store for plugin-generated assets
 * (`image`, `sticker`, `video`, `audio`, `svg`), served via `/v1/assistant/media/:assetId`.
 */
export class AssistantMediaStore {
  private readonly store?: Store;
  private readonly dir: string;
  private readonly ephemeral: boolean;
  private readonly entries = new Map<string, StoredMediaEntry>();

  constructor(opts: AssistantMediaStoreOptions = {}) {
    this.store = opts.store;
    const isMem = !opts.dbPath || opts.dbPath === ":memory:" || opts.dbPath.startsWith("file::memory:");
    if (opts.mediaDir) {
      this.dir = resolve(opts.mediaDir);
      this.ephemeral = false;
      mkdirSync(this.dir, { recursive: true, mode: MEDIA_DIR_MODE });
    } else if (!isMem && opts.dbPath) {
      this.dir = resolve(join(dirname(opts.dbPath), "assistant-media"));
      this.ephemeral = false;
      mkdirSync(this.dir, { recursive: true, mode: MEDIA_DIR_MODE });
    } else {
      this.dir = mkdtempSync(join(tmpdir(), "hp-plugin-media-"));
      this.ephemeral = true;
    }
    this.loadIndex();
  }

  private loadIndex(): void {
    const raw = this.store?.getSetting<unknown>(MEDIA_STORE_SETTING_KEY);
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const e = item as Partial<StoredMediaEntry>;
      if (!e.record?.assetId || !ASSISTANT_MEDIA_ASSET_ID_RE.test(e.record.assetId)) continue;
      if (typeof e.storageKey !== "string" || !/^[a-z0-9_]+\.[a-z0-9]+$/.test(e.storageKey)) continue;
      const full = this.safePath(e.storageKey);
      if (!full || !existsSync(full)) continue;
      this.entries.set(e.record.assetId, {
        record: e.record as AssistantMediaAssetRecord,
        storageKey: e.storageKey,
      });
    }
  }

  private persistIndex(): void {
    if (!this.store) return;
    const arr = [...this.entries.values()].slice(-MAX_MEDIA_ASSETS);
    this.store.putSetting(MEDIA_STORE_SETTING_KEY, arr);
  }

  private safePath(storageKey: string): string | null {
    if (!/^[a-z0-9_]+\.[a-z0-9]+$/.test(storageKey)) return null;
    const full = resolve(this.dir, storageKey);
    const rootWithSep = this.dir.endsWith(sep) ? this.dir : `${this.dir}${sep}`;
    if (!full.startsWith(rootWithSep)) return null;
    return full;
  }

  save(input: SaveMediaAssetInput, pluginId?: string): AssistantMediaAssetRecord {
    const mimeType = String(input.mimeType ?? "").split(";")[0]!.trim().toLowerCase();
    const allowed = ALLOWED_MEDIA_MIMES_BY_KIND[input.kind];
    if (!allowed || !allowed.has(mimeType)) {
      throw new Error(`不支持的媒体 MIME 类型（${input.kind}: ${mimeType || "unknown"}）`);
    }

    let buf: Buffer;
    if (typeof input.bytes === "string") {
      buf =
        input.encoding === "base64"
          ? Buffer.from(input.bytes.replace(/^data:[^;,]+;base64,/i, "").replace(/\s+/g, ""), "base64")
          : Buffer.from(input.bytes, "utf8");
    } else {
      buf = Buffer.from(input.bytes);
    }
    if (buf.length === 0) {
      throw new Error("媒体资产内容不能为空");
    }
    const maxBytes = maxBytesForKind(input.kind);
    if (buf.length > maxBytes) {
      throw new Error(`媒体资产超过体积上限（${buf.length} > ${maxBytes} bytes）`);
    }
    if (mimeType === "image/svg+xml") {
      const svgText = buf.toString("utf8");
      if (!/<svg\b/i.test(svgText)) {
        throw new Error("无效的 SVG 内容：缺少 <svg> 根节点");
      }
      for (const bad of DANGEROUS_SVG_PATTERNS) {
        if (bad.test(svgText)) {
          throw new Error("SVG 内容包含不安全脚本或事件属性，已拦截");
        }
      }
    }

    const assetId = `med_${randomBytes(MEDIA_ID_RANDOM_BYTES).toString("hex")}`;
    const ext = EXT_BY_MIME[mimeType] ?? "bin";
    const storageKey = `${assetId}.${ext}`;
    const fullPath = this.safePath(storageKey);
    if (!fullPath) {
      throw new Error("无法生成安全的媒体存储路径");
    }
    mkdirSync(this.dir, { recursive: true, mode: MEDIA_DIR_MODE });
    writeFileSync(fullPath, buf, { mode: MEDIA_FILE_MODE });

    const tags = Array.isArray(input.tags)
      ? Array.from(
          new Set(
            input.tags
              .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
              .map((t) => t.trim().slice(0, 32)),
          ),
        ).slice(0, 12)
      : [];

    const record: AssistantMediaAssetRecord = {
      assetId,
      url: `${ASSISTANT_MEDIA_PREFIX}/${assetId}`,
      kind: input.kind,
      mimeType,
      bytes: buf.length,
      label: String(input.label ?? assetId).trim().slice(0, 120) || assetId,
      ...(typeof input.caption === "string" && input.caption.trim()
        ? { caption: input.caption.trim().slice(0, 160) }
        : {}),
      tags,
      ...(typeof input.width === "number" && Number.isFinite(input.width) && input.width > 0
        ? { width: Math.round(input.width) }
        : {}),
      ...(typeof input.height === "number" && Number.isFinite(input.height) && input.height > 0
        ? { height: Math.round(input.height) }
        : {}),
      ...(typeof input.durationSec === "number" && Number.isFinite(input.durationSec) && input.durationSec > 0
        ? { durationSec: Math.round(input.durationSec) }
        : {}),
      createdAt: Date.now(),
      ...(pluginId ? { pluginId } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };

    this.entries.set(assetId, { record, storageKey });
    while (this.entries.size > MAX_MEDIA_ASSETS) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const old = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (old) {
        const oldPath = this.safePath(old.storageKey);
        if (oldPath && existsSync(oldPath)) {
          try {
            unlinkSync(oldPath);
          } catch {
            // ignore cleanup errors
          }
        }
      }
    }
    this.persistIndex();
    return record;
  }

  list(query: ListMediaAssetsQuery = {}): AssistantMediaAssetRecord[] {
    const limit =
      typeof query.limit === "number" && Number.isFinite(query.limit)
        ? Math.max(1, Math.min(100, Math.round(query.limit)))
        : 24;
    const tagFilter = typeof query.tag === "string" && query.tag.trim() ? query.tag.trim().toLowerCase() : "";
    const textFilter = typeof query.query === "string" && query.query.trim() ? query.query.trim().toLowerCase() : "";

    const matched: AssistantMediaAssetRecord[] = [];
    const allNewestFirst = [...this.entries.values()].reverse();
    for (const { record } of allNewestFirst) {
      if (query.kind && record.kind !== query.kind) continue;
      if (tagFilter && !record.tags.some((t) => t.toLowerCase() === tagFilter)) continue;
      if (textFilter) {
        const hay = `${record.label} ${record.caption ?? ""} ${record.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(textFilter)) continue;
      }
      matched.push(record);
      if (matched.length >= limit) break;
    }
    return matched;
  }

  readForDownload(assetId: string): { record: AssistantMediaAssetRecord; bytes: Uint8Array } | null {
    if (!ASSISTANT_MEDIA_ASSET_ID_RE.test(assetId)) return null;
    const entry = this.entries.get(assetId);
    if (!entry) return null;
    const full = this.safePath(entry.storageKey);
    if (!full || !existsSync(full)) return null;
    const bytes = new Uint8Array(readFileSync(full));
    return { record: entry.record, bytes };
  }

  clearAll(): void {
    for (const entry of this.entries.values()) {
      const full = this.safePath(entry.storageKey);
      if (full && existsSync(full)) {
        try {
          unlinkSync(full);
        } catch {
          // ignore
        }
      }
    }
    this.entries.clear();
    this.persistIndex();
  }

  close(): void {
    if (this.ephemeral && existsSync(this.dir)) {
      try {
        rmSync(this.dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

export interface PluginRuntimeConfigSlice {
  values: Record<string, string | number | boolean>;
  secrets: Record<string, string>;
}

export interface AssistantPluginRuntimeOptions {
  mediaStore?: AssistantMediaStore;
  store?: Store;
  dbPath?: string;
  mediaDir?: string;
  /** Official or custom SDK v1 plugin definitions (defaults to `ASSISTANT_SDK_PLUGINS`). */
  plugins?: readonly AssistantPluginDefinition[];
  /** Resolves plaintext config & sealed secrets for a plugin inside the relay process. */
  getPluginConfig?: (pluginId: string) => PluginRuntimeConfigSlice;
  /** Optional custom fetch implementation (for hermetic testing). */
  fetchImpl?: typeof fetch;
  /** Optional DNS lookup function for SSRF tests. */
  lookup?: LookupFn;
  /**
   * Explicit allowlist of exact loopback origins (e.g. `http://127.0.0.1:54321`) permitted
   * ONLY in integration/benchmark tests running real local HTTP stubs. Empty by default so
   * SSRF protection blocks every loopback/private/link-local host unconditionally.
   */
  allowTestLoopbackOrigins?: ReadonlySet<string>;
}

/** Redacts every secret value (raw and URL-encoded) from any string output or error message. */
export function redactPluginSecrets(raw: string, secrets: readonly string[]): string {
  if (!raw || secrets.length === 0) return raw;
  let out = raw;
  const sorted = [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= MIN_REDACT_SECRET_LEN))]
    .sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    out = out.split(secret).join(REDACT_TOKEN);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= MIN_REDACT_SECRET_LEN) {
      out = out.split(encoded).join(REDACT_TOKEN);
    }
  }
  return out;
}

export function mediaAssetsToAttachments(
  assets: readonly AssistantMediaAssetRecord[] | undefined,
): AssistantItemAttachment[] {
  if (!assets || assets.length === 0) return [];
  return assets.map((asset) => ({
    id: asset.assetId,
    kind: asset.kind,
    name: asset.label,
    mime: asset.mimeType,
    size: asset.bytes,
    url: asset.url,
    ...(asset.width ? { width: asset.width } : {}),
    ...(asset.height ? { height: asset.height } : {}),
    ...(asset.durationSec ? { durationSec: asset.durationSec } : {}),
    ...(asset.caption ? { caption: asset.caption } : {}),
    ...(asset.tags.length > 0 ? { tags: [...asset.tags] } : {}),
    ...(asset.pluginId ? { pluginId: asset.pluginId } : {}),
  }));
}

export class AssistantPluginRuntime {
  readonly mediaStore: AssistantMediaStore;
  private readonly ownedMediaStore: boolean;
  private readonly definitions = new Map<string, AssistantPluginDefinition>();
  private readonly toolIndex = new Map<string, { plugin: AssistantPluginDefinition; toolName: string }>();
  private readonly getPluginConfigFn: (pluginId: string) => PluginRuntimeConfigSlice;
  private readonly fetchImpl?: typeof fetch;
  private readonly lookup?: LookupFn;
  private readonly allowTestLoopbackOrigins: ReadonlySet<string>;

  constructor(opts: AssistantPluginRuntimeOptions = {}) {
    if (opts.mediaStore) {
      this.mediaStore = opts.mediaStore;
      this.ownedMediaStore = false;
    } else {
      this.mediaStore = new AssistantMediaStore({
        store: opts.store,
        dbPath: opts.dbPath,
        mediaDir: opts.mediaDir,
      });
      this.ownedMediaStore = true;
    }
    this.getPluginConfigFn = opts.getPluginConfig ?? (() => ({ values: {}, secrets: {} }));
    this.fetchImpl = opts.fetchImpl;
    this.lookup = opts.lookup;
    this.allowTestLoopbackOrigins = opts.allowTestLoopbackOrigins ?? new Set();

    const defs = opts.plugins ?? ASSISTANT_SDK_PLUGINS;
    for (const def of defs) {
      this.registerPlugin(def);
    }
  }

  registerPlugin(rawDef: AssistantPluginDefinition): void {
    const validated = validateAssistantPluginDefinition(rawDef);
    if (!validated.ok) {
      throw new Error(`Invalid SDK plugin: ${validated.errors.join("; ")}`);
    }
    const def = validated.value;
    if (this.definitions.has(def.manifest.id)) {
      throw new Error(`Duplicate SDK plugin ID: ${def.manifest.id}`);
    }
    for (const tool of def.tools) {
      if (this.toolIndex.has(tool.name)) {
        const owner = this.toolIndex.get(tool.name)!.plugin.manifest.id;
        throw new Error(`Duplicate plugin tool name "${tool.name}" (already registered by "${owner}")`);
      }
    }
    this.definitions.set(def.manifest.id, def);
    for (const tool of def.tools) {
      this.toolIndex.set(tool.name, { plugin: def, toolName: tool.name });
    }
  }

  listPlugins(): AssistantPluginDefinition[] {
    return [...this.definitions.values()];
  }

  getPlugin(pluginId: string): AssistantPluginDefinition | undefined {
    return this.definitions.get(pluginId);
  }

  hasTool(toolName: string): boolean {
    return this.toolIndex.has(toolName);
  }

  isReadOnlyTool(toolName: string): boolean {
    const hit = this.toolIndex.get(toolName);
    if (!hit) return false;
    const spec = hit.plugin.tools.find((t) => t.name === toolName);
    return spec?.readOnly === true;
  }

  private collectAllSecrets(extra?: PluginRuntimeConfigSlice): string[] {
    const secrets: string[] = [];
    for (const pluginId of this.definitions.keys()) {
      const cfg = this.getPluginConfigFn(pluginId);
      for (const val of Object.values(cfg.secrets ?? {})) {
        if (typeof val === "string" && val.trim().length >= MIN_REDACT_SECRET_LEN) {
          secrets.push(val.trim());
        }
      }
    }
    if (extra) {
      for (const val of Object.values(extra.secrets ?? {})) {
        if (typeof val === "string" && val.trim().length >= MIN_REDACT_SECRET_LEN) {
          secrets.push(val.trim());
        }
      }
    }
    return secrets;
  }

  private async validateTargetUrl(rawUrl: string): Promise<URL> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw new Error("URL 格式无效");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("出于安全限制，仅允许 http:// 或 https:// 协议");
    }
    if (this.allowTestLoopbackOrigins.has(parsed.origin)) {
      return parsed;
    }
    return assertPublicHttpUrl(parsed.toString(), this.lookup);
  }

  private async fetchSafeInternal(
    rawUrl: string,
    init: AssistantPluginFetchInit = {},
  ): Promise<AssistantPluginFetchResponse> {
    const fetchFn = this.fetchImpl ?? fetch;
    const timeoutMs =
      typeof init.timeoutMs === "number" && Number.isFinite(init.timeoutMs)
        ? Math.max(1_000, Math.min(MAX_PLUGIN_FETCH_TIMEOUT_MS, Math.round(init.timeoutMs)))
        : DEFAULT_PLUGIN_FETCH_TIMEOUT_MS;

    let current = await this.validateTargetUrl(rawUrl);
    for (let hop = 0; hop <= MAX_PLUGIN_FETCH_REDIRECTS; hop += 1) {
      const res = await fetchFn(current.toString(), {
        method: init.method ?? "GET",
        headers: init.headers,
        body: init.body !== undefined ? (typeof init.body === "string" ? init.body : Buffer.from(init.body)) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc || hop === MAX_PLUGIN_FETCH_REDIRECTS) {
          throw new Error(`请求重定向次数过多或缺少目标地址（HTTP ${res.status}）`);
        }
        const nextUrl = new URL(loc, current).toString();
        current = await this.validateTargetUrl(nextUrl);
        continue;
      }
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const contentType = headers["content-type"] ?? "";
      let cachedBuf: Uint8Array | null = null;
      const readBytes = async (): Promise<Uint8Array> => {
        if (!cachedBuf) {
          cachedBuf = new Uint8Array(await res.arrayBuffer());
        }
        return cachedBuf;
      };
      return {
        ok: res.ok,
        status: res.status,
        finalUrl: current.toString(),
        contentType,
        headers,
        bytes: readBytes,
        text: async () => Buffer.from(await readBytes()).toString("utf8"),
        json: async <T = unknown>() => JSON.parse(Buffer.from(await readBytes()).toString("utf8")) as T,
      };
    }
    throw new Error("请求未完成");
  }

  private buildContext(
    pluginId: string,
    enabledPlugins: Partial<Record<string, boolean>>,
    callDepth: number,
    draftOverride?: PluginRuntimeConfigSlice,
  ): AssistantPluginContext {
    const def = this.definitions.get(pluginId);
    const saved = this.getPluginConfigFn(pluginId);
    const values: Record<string, string | number | boolean> = {
      ...(saved.values ?? {}),
      ...(draftOverride?.values ?? {}),
    };
    const secrets: Record<string, string> = {
      ...(saved.secrets ?? {}),
      ...(draftOverride?.secrets ?? {}),
    };

    const getDefaultValue = (key: string): string | number | boolean | undefined => {
      const field = def?.manifest.configFields?.find((f) => f.key === key);
      return field?.defaultValue;
    };

    return {
      pluginId,
      callDepth,
      getConfig: (key) => {
        const val = values[key];
        return val !== undefined ? val : getDefaultValue(key);
      },
      getSecret: (key) => {
        const val = secrets[key];
        return typeof val === "string" && val.trim() ? val.trim() : undefined;
      },
      isPluginEnabled: (targetId) => enabledPlugins[targetId] === true,
      invokePluginTool: async (targetToolName, targetInput) => {
        const nextDepth = callDepth + 1;
        if (nextDepth >= MAX_PLUGIN_CALL_DEPTH) {
          throw new Error(
            `插件工具嵌套调用超过最大深度限制（MAX_PLUGIN_CALL_DEPTH=${MAX_PLUGIN_CALL_DEPTH}），已熔断防止循环递归`,
          );
        }
        return this.executeToolAtDepth(targetToolName, targetInput, enabledPlugins, nextDepth);
      },
      saveMediaAsset: async (input) => this.mediaStore.save(input, pluginId),
      listMediaAssets: async (query) => this.mediaStore.list(query),
      getMediaAsset: async (assetId) => this.mediaStore.readForDownload(assetId),
      fetchSafe: (url, init) => this.fetchSafeInternal(url, init),
    };
  }

  toolDefs(enabledPlugins: Partial<Record<string, boolean>>): ToolDef[] {
    const defs: ToolDef[] = [];
    for (const def of this.definitions.values()) {
      if (enabledPlugins[def.manifest.id] !== true) continue;
      for (const tool of def.tools) {
        defs.push({
          name: tool.name,
          description: tool.description,
          input_schema: tool.input_schema,
        });
      }
    }
    return defs;
  }

  promptHints(enabledPlugins: Partial<Record<string, boolean>>): string[] {
    const hints: string[] = [];
    for (const def of this.definitions.values()) {
      if (enabledPlugins[def.manifest.id] !== true) continue;
      if (!def.promptHint) continue;
      const ctx = this.buildContext(def.manifest.id, enabledPlugins, 0);
      const hint = def.promptHint(ctx).trim();
      if (hint) hints.push(hint);
    }
    return hints;
  }

  async healthCheck(
    pluginId: string,
    enabledPlugins: Partial<Record<string, boolean>>,
    draftOverride?: PluginRuntimeConfigSlice,
  ): Promise<AssistantPluginHealth> {
    const def = this.definitions.get(pluginId);
    if (!def) {
      return { ok: false, state: "error", message: `未找到插件：${pluginId}` };
    }
    const secrets = this.collectAllSecrets(draftOverride);
    if (!def.healthCheck) {
      return { ok: true, state: "ready", message: "已就绪" };
    }
    try {
      const ctx = this.buildContext(pluginId, enabledPlugins, 0, draftOverride);
      const res = await def.healthCheck(ctx);
      return {
        ...res,
        message: redactPluginSecrets(res.message, secrets),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        state: "error",
        message: redactPluginSecrets(msg, secrets),
      };
    }
  }

  async executeTool(
    toolName: string,
    input: Record<string, unknown>,
    enabledPlugins: Partial<Record<string, boolean>>,
  ): Promise<AssistantPluginToolExecutionResult | null> {
    if (!this.toolIndex.has(toolName)) return null;
    return this.executeToolAtDepth(toolName, input, enabledPlugins, 0);
  }

  private async executeToolAtDepth(
    toolName: string,
    input: Record<string, unknown>,
    enabledPlugins: Partial<Record<string, boolean>>,
    callDepth: number,
  ): Promise<AssistantPluginToolExecutionResult> {
    const hit = this.toolIndex.get(toolName);
    if (!hit) {
      throw new Error(`未找到插件工具：${toolName}`);
    }
    const pluginId = hit.plugin.manifest.id;
    if (enabledPlugins[pluginId] !== true) {
      throw new Error(`插件「${hit.plugin.manifest.nameZh}（${pluginId}）」未启用，请先在插件中心开启`);
    }
    const toolSpec = hit.plugin.tools.find((t) => t.name === toolName);
    if (!toolSpec) {
      throw new Error(`插件「${pluginId}」未实现工具：${toolName}`);
    }
    const secrets = this.collectAllSecrets();
    const ctx = this.buildContext(pluginId, enabledPlugins, callDepth);
    try {
      const res = await toolSpec.execute(input, ctx);
      return {
        ...res,
        out: redactPluginSecrets(res.out, secrets),
        ...(res.step ? { step: redactPluginSecrets(res.step, secrets) } : {}),
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new Error(redactPluginSecrets(rawMsg, secrets));
    }
  }

  close(): void {
    if (this.ownedMediaStore) {
      this.mediaStore.close();
    }
  }
}

let sharedDefaultRuntime: AssistantPluginRuntime | null = null;

export function getDefaultAssistantPluginRuntime(): AssistantPluginRuntime {
  if (!sharedDefaultRuntime) {
    sharedDefaultRuntime = new AssistantPluginRuntime();
  }
  return sharedDefaultRuntime;
}
