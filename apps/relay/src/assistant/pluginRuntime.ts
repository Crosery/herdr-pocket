/**
 * Relay Assistant Plugin SDK v1 Runtime & Bounded Media Asset Store.
 *
 * Security & reliability invariants:
 * - Strict SDK v1 schema validation + globally unique tool names across plugins.
 * - Recursion/cycle depth guard (`MAX_PLUGIN_CALL_DEPTH = 4`) on `ctx.invokePluginTool`.
 * - Secrets read via `ctx.getSecret` are deeply scrubbed from `out`, `step`, `data`,
 *   `media`, and thrown errors.
 * - `ctx.fetchSafe` enforces SSRF protection (blocking loopback, RFC1918, link-local
 *   `169.254.169.254`, IPv6 loopback/ULA, non-HTTP schemes, embedded URL credentials,
 *   and private redirect hops), strips/rejects cross-origin auth redirects, and streams
 *   responses under a strict byte ceiling to prevent OOM bombs.
 * - Bounded media store with opaque `med_<24hex>` IDs, strict MIME allowlist, dual
 *   count + total-byte LRU eviction, and entity-decoded SVG XSS rejection.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  ASSISTANT_MEDIA_ASSET_ID_RE,
  ASSISTANT_MEDIA_PREFIX,
  MAX_PLUGIN_CALL_DEPTH, MAX_IMAGE_MEDIA_BYTES,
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
import { MIN_REDACT_SECRET_LEN } from "./pluginInheritance.ts";
import type { ImageLease } from "./imageChat.ts";
import { deriveSafeScenarioTag } from "./pluginMediaScenario.ts";
import { dependencyConfigured, healthDetails, inheritedGuard, resolveContextConfig } from "./pluginCredentialScope.ts";
import { ASSISTANT_SDK_PLUGINS } from "../../../../plugins/sdkRegistry.ts";
import type { Store } from "../store.ts";
import type { ToolDef } from "./llm.ts";
import { assertPublicHttpUrl, isBlockedIp, type LookupFn } from "./plugins.ts";
import {
  attachPluginExecMeta, composeFetchSignal, extractLateJobIdFromResponse, ObservedPluginJobTracker, raceFetchWithAbort,
  readUploadedAttachmentAsMediaAsset, type ObservedPluginJob, type PluginToolExecOptions, type UploadedAttachmentReader,
} from "./pluginExecControl.ts";
export type { ObservedPluginJob, PluginToolExecOptions, UploadedAttachmentReader };

const MEDIA_STORE_SETTING_KEY = "assistant.pluginMediaIndex.v1";
const MEDIA_ID_RANDOM_BYTES = 12;
const MEDIA_DIR_MODE = 0o700;
const MEDIA_FILE_MODE = 0o600;
export const MAX_MEDIA_ASSETS = 500;
export const MAX_MEDIA_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_VIDEO_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_AUDIO_MEDIA_BYTES = 15 * 1024 * 1024;
const MAX_SVG_MEDIA_BYTES = 2 * 1024 * 1024;
const DEFAULT_PLUGIN_FETCH_TIMEOUT_MS = 15_000;
const MAX_PLUGIN_FETCH_TIMEOUT_MS = 60_000;
const MAX_PLUGIN_FETCH_REDIRECTS = 3;
export const DEFAULT_PLUGIN_FETCH_MAX_RESPONSE_BYTES = 25 * 1024 * 1024;

const REDACT_TOKEN = "[REDACTED]";
const SVG_ENTITY_DECODE_MAX_PASSES = 3;

const SENSITIVE_AUTH_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "x-goog-api-key",
  "x-api-key",
  "cookie",
]);

export { PRIVATE_MEDIA_POLICY as ASSISTANT_MEDIA_SECURITY_HEADERS } from "./privateMediaHeaders.ts";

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

const NAMED_XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  colon: ":",
  tab: "\t",
  newline: "\n",
};

const DANGEROUS_SVG_ELEMENT_RE =
  /<(?:[^\s/<>:=]+:)?(?:script|foreignobject|iframe|object|embed|animate|animatemotion|animatetransform|set|handler|style|use|applet|meta|link|base|form|input|textarea|button|audio|video)\b/i;

const DANGEROUS_SVG_DIRECTIVES_AND_SCHEMES = [
  /<\?xml-stylesheet\b/i,
  /<!doctype\b/i,
  /<!entity\b/i,
  /(?:^|[\s/"'<>])on[a-z0-9_-]+\s*=/i,
  /javascript\s*:/i,
  /vbscript\s*:/i,
  /data\s*:\s*(?:text\/html|image\/svg|application\/)/i,
  /\burl\s*\(\s*['"]?\s*(?!#)/i,
] as const;

const SVG_HREF_ATTR_RE = /(?:^|[\s"'<>])(?:[^\s"'<>:=]+:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

function decodeXmlEntitiesRepeated(raw: string): string {
  let cur = raw;
  for (let pass = 0; pass < SVG_ENTITY_DECODE_MAX_PASSES; pass += 1) {
    const next = cur
      .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      })
      .replace(/&#(\d+);?/g, (_m, dec: string) => {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      })
      .replace(/&([a-z]+);/gi, (all, name: string) => NAMED_XML_ENTITIES[name.toLowerCase()] ?? all);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/**
 * Hardened SVG XSS gate: decodes hex/decimal/named XML entities and strips control
 * characters before checking dangerous elements (incl. namespace prefixes and SMIL),
 * DTD/entity/xml-stylesheet directives, inline `on*` handlers, scriptable schemes,
 * and external `href` references.
 */
export function assertSafeSvgPayload(svgRaw: string): void {
  if (!/<svg\b/i.test(svgRaw)) {
    throw new Error("无效的 SVG 内容：缺少 <svg> 根节点");
  }
  const decoded = decodeXmlEntitiesRepeated(svgRaw);
  const strippedDecoded = decoded
    .replace(/[\x00-\x1f\x7f\u200b-\u200f\u2060\ufeff]+/g, "")
    .normalize("NFKC");
  const candidates = [svgRaw, decoded, strippedDecoded];

  for (const text of candidates) {
    if (DANGEROUS_SVG_ELEMENT_RE.test(text)) {
      throw new Error("SVG 内容包含不安全脚本、动画或嵌套标签，已拦截");
    }
    for (const bad of DANGEROUS_SVG_DIRECTIVES_AND_SCHEMES) {
      if (bad.test(text)) {
        throw new Error("SVG 内容包含不安全脚本、实体指令或事件属性，已拦截");
      }
    }
    SVG_HREF_ATTR_RE.lastIndex = 0;
    let hrefMatch: RegExpExecArray | null;
    while ((hrefMatch = SVG_HREF_ATTR_RE.exec(text)) !== null) {
      const target = (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "").trim();
      if (target && !target.startsWith("#")) {
        throw new Error("SVG 内容包含外部或危险 href 引用，已拦截");
      }
    }
  }
}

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
  /** Maximum retained media entries (defaults to `MAX_MEDIA_ASSETS = 500`). */
  maxAssets?: number;
  /** Maximum total on-disk byte quota across retained assets (defaults to `MAX_MEDIA_TOTAL_BYTES = 256 MiB`). */
  maxTotalBytes?: number;
}

/**
 * Bounded on-disk + metadata-indexed media store for plugin-generated assets
 * (`image`, `sticker`, `video`, `audio`, `svg`), served via `/v1/assistant/media/:assetId`.
 */
export class AssistantMediaStore {
  private readonly store?: Store;
  private readonly dir: string;
  private readonly ephemeral: boolean;
  private readonly maxAssets: number;
  private readonly maxTotalBytes: number;
  private readonly entries = new Map<string, StoredMediaEntry>();
  private totalBytes = 0;

  constructor(opts: AssistantMediaStoreOptions = {}) {
    this.store = opts.store;
    this.maxAssets =
      typeof opts.maxAssets === "number" && Number.isFinite(opts.maxAssets) && opts.maxAssets >= 1
        ? Math.floor(opts.maxAssets)
        : MAX_MEDIA_ASSETS;
    this.maxTotalBytes =
      typeof opts.maxTotalBytes === "number" && Number.isFinite(opts.maxTotalBytes) && opts.maxTotalBytes >= 1
        ? Math.floor(opts.maxTotalBytes)
        : MAX_MEDIA_TOTAL_BYTES;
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
      const rec = e.record as AssistantMediaAssetRecord;
      this.entries.set(rec.assetId, { record: rec, storageKey: e.storageKey });
      this.totalBytes += Math.max(0, Number(rec.bytes) || 0);
    }
    this.evictToBounds();
  }

  private persistIndex(): void {
    if (!this.store) return;
    const arr = [...this.entries.values()].slice(-this.maxAssets);
    this.store.putSetting(MEDIA_STORE_SETTING_KEY, arr);
  }

  private safePath(storageKey: string): string | null {
    if (!/^[a-z0-9_]+\.[a-z0-9]+$/.test(storageKey)) return null;
    const full = resolve(this.dir, storageKey);
    const rootWithSep = this.dir.endsWith(sep) ? this.dir : `${this.dir}${sep}`;
    if (!full.startsWith(rootWithSep)) return null;
    return full;
  }

  private evictToBounds(): void {
    while (this.entries.size > this.maxAssets || (this.entries.size > 1 && this.totalBytes > this.maxTotalBytes)) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const old = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (old) {
        this.totalBytes = Math.max(0, this.totalBytes - Math.max(0, Number(old.record.bytes) || 0));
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
  }

  getTotalBytes(): number {
    return this.totalBytes;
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
      assertSafeSvgPayload(buf.toString("utf8"));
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
    this.totalBytes += buf.length;
    this.evictToBounds();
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
    // Touch entry for true LRU recency on access
    this.entries.delete(assetId);
    this.entries.set(assetId, entry);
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
    this.totalBytes = 0;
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
  values: Record<string, string | number | boolean>; secrets: Record<string, string>;
  inheritedFromAssistant?: true; effectiveProviderLabel?: string; assistantSource?: string;
}

export interface PluginToolOutcomeEvent {
  pluginId: string; toolName: string; modelId?: string; ok: boolean; latencyMs: number; errorMessage?: string; scenarioTag?: string;
}

export interface AssistantPluginRuntimeOptions {
  mediaStore?: AssistantMediaStore; store?: Store; dbPath?: string; mediaDir?: string;
  /** Official or custom SDK v1 plugin definitions (defaults to `ASSISTANT_SDK_PLUGINS`). */
  plugins?: readonly AssistantPluginDefinition[];
  /** Resolves plaintext config & sealed secrets for a plugin inside the relay process. */
  getPluginConfig?: (pluginId: string) => PluginRuntimeConfigSlice;
  /** Optional custom fetch implementation & DNS lookup for hermetic testing. */
  fetchImpl?: typeof fetch; lookup?: LookupFn;
  /** Maximum response bytes read per `ctx.fetchSafe` request (defaults to 25 MiB). */
  maxFetchResponseBytes?: number;
  /** Explicit allowlist of exact loopback origins permitted ONLY in integration tests. */
  allowTestLoopbackOrigins?: ReadonlySet<string>;
  /** Optional sanitized outcome observer for usage-driven model capability learning. */
  onToolOutcome?: (event: PluginToolOutcomeEvent) => void;
  /** Optional read-only resolver for user-uploaded chat attachments (`att_*`). */
  readUploadedAttachment?: UploadedAttachmentReader;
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

/** Deeply scrubs every string inside objects/arrays (including `res.data` and `res.media`). */
export function redactPluginSecretsDeep<T>(
  value: T,
  secrets: readonly string[],
  seen = new WeakMap<object, unknown>(),
): T {
  if (secrets.length === 0 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return redactPluginSecrets(value, secrets) as unknown as T;
  }
  if (typeof value !== "object") return value;
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) return value;
  if (seen.has(value)) return seen.get(value) as T;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    seen.set(value, items);
    for (const item of value) items.push(redactPluginSecretsDeep(item, secrets, seen));
    return items as T;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(src)) {
    out[redactPluginSecrets(k, secrets)] = redactPluginSecretsDeep(v, secrets, seen);
  }
  return out as T;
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

function hasSensitiveAuthHeader(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((k) => SENSITIVE_AUTH_HEADER_NAMES.has(k.toLowerCase()));
}

function stripSensitiveAuthHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_AUTH_HEADER_NAMES.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function stripBodyHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const low = k.toLowerCase();
    if (low === "content-type" || low === "content-length") continue;
    out[k] = v;
  }
  return out;
}

async function readResponseBytesBounded(res: Response, maxBytes: number): Promise<Uint8Array> {
  const clRaw = res.headers.get("content-length");
  if (clRaw !== null) {
    const declared = Number(clRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel failure
      }
      throw new Error(`响应体超过最大体积限制（${declared} > ${maxBytes} bytes，已中止读取）`);
    }
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`响应体超过最大体积限制（${buf.byteLength} > ${maxBytes} bytes，已中止读取）`);
    }
    return buf;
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
        try {
          await reader.cancel("response_too_large");
        } catch {
          // ignore cancel failure
        }
        throw new Error(`响应体超过最大体积限制（>${maxBytes} bytes，已中止读取）`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export class AssistantPluginRuntime {
  readonly mediaStore: AssistantMediaStore;
  private readonly ownedMediaStore: boolean;
  private readonly definitions = new Map<string, AssistantPluginDefinition>();
  private readonly toolIndex = new Map<string, { plugin: AssistantPluginDefinition; toolName: string }>();
  private readonly getPluginConfigFn: (pluginId: string) => PluginRuntimeConfigSlice;
  private readonly fetchImpl?: typeof fetch;
  private readonly lookup?: LookupFn;
  private readonly maxFetchResponseBytes: number;
  private readonly allowTestLoopbackOrigins: ReadonlySet<string>;
  private readonly onToolOutcome?: (event: PluginToolOutcomeEvent) => void;
  private readonly readUploadedAttachment?: UploadedAttachmentReader;
  private readonly runtimeToken = {};
  readonly observedJobs = new ObservedPluginJobTracker();

  constructor(opts: AssistantPluginRuntimeOptions = {}) {
    if (opts.mediaStore) { this.mediaStore = opts.mediaStore; this.ownedMediaStore = false; }
    else { this.mediaStore = new AssistantMediaStore({ store: opts.store, dbPath: opts.dbPath, mediaDir: opts.mediaDir }); this.ownedMediaStore = true; }
    this.getPluginConfigFn = opts.getPluginConfig ?? (() => ({ values: {}, secrets: {} }));
    this.fetchImpl = opts.fetchImpl;
    this.lookup = opts.lookup;
    this.maxFetchResponseBytes =
      typeof opts.maxFetchResponseBytes === "number" && Number.isFinite(opts.maxFetchResponseBytes) && opts.maxFetchResponseBytes > 0
        ? Math.floor(opts.maxFetchResponseBytes) : DEFAULT_PLUGIN_FETCH_MAX_RESPONSE_BYTES;
    this.allowTestLoopbackOrigins = opts.allowTestLoopbackOrigins ?? new Set();
    this.onToolOutcome = opts.onToolOutcome;
    this.readUploadedAttachment = opts.readUploadedAttachment;
    for (const def of opts.plugins ?? ASSISTANT_SDK_PLUGINS) this.registerPlugin(def);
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

  validateConfigUrlStatic(rawUrl: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw new Error("URL 格式无效");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("出于安全限制，仅允许 http:// 或 https:// 协议");
    }
    if (parsed.username || parsed.password) {
      throw new Error("出于安全限制，地址中禁止内嵌用户名或密码凭据");
    }
    if (this.allowTestLoopbackOrigins.has(parsed.origin)) {
      return parsed;
    }
    const host = parsed.hostname.trim().toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
    if (
      host === "localhost" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.endsWith(".localhost") ||
      host.endsWith(".arpa") ||
      (isIP(host) !== 0 && isBlockedIp(host))
    ) {
      throw new Error(`出于安全限制，不允许访问内网、回环或保留地址（${host}）`);
    }
    return parsed;
  }

  async validateTargetUrl(rawUrl: string): Promise<URL> {
    const parsed = this.validateConfigUrlStatic(rawUrl);
    if (this.allowTestLoopbackOrigins.has(parsed.origin)) {
      return parsed;
    }
    return assertPublicHttpUrl(parsed.toString(), this.lookup);
  }

  private async fetchSafeInternal(
    rawUrl: string,
    init: AssistantPluginFetchInit = {}, guard?: ReturnType<typeof inheritedGuard>,
    lease?: ImageLease, execOpts?: PluginToolExecOptions, pluginId?: string,
  ): Promise<AssistantPluginFetchResponse> {
    const fetchFn = this.fetchImpl ?? fetch;
    const execSignal = execOpts?.signal;
    if (execSignal?.aborted) throw new Error("cancelled");
    const timeoutMs = typeof init.timeoutMs === "number" && Number.isFinite(init.timeoutMs)
      ? Math.max(1_000, Math.min(MAX_PLUGIN_FETCH_TIMEOUT_MS, Math.round(init.timeoutMs))) : DEFAULT_PLUGIN_FETCH_TIMEOUT_MS;
    let current = await this.validateTargetUrl(rawUrl);
    let currentMethod: NonNullable<AssistantPluginFetchInit["method"]> = init.method ?? "GET";
    let currentHeaders: Record<string, string> | undefined = init.headers ? { ...init.headers } : undefined;
    let currentBody: string | Uint8Array | undefined = init.body;

    for (let hop = 0; hop <= MAX_PLUGIN_FETCH_REDIRECTS; hop += 1) {
      if (execSignal?.aborted) throw new Error("cancelled");
      guard?.request(current, hasSensitiveAuthHeader(currentHeaders));
      if (lease && currentMethod !== "POST") throw new Error("本次只允许提交一张图片");
      lease?.authorizePost();
      const onLateResponse = execSignal && currentMethod === "POST" && pluginId
        ? async (lateRes: Response) => {
            const found = await extractLateJobIdFromResponse(lateRes);
            if (found) this.observedJobs.record({ pluginId, toolName: `${pluginId}:submit`, jobId: found.jobId, status: found.status, turnId: execOpts?.turnId, signal: execSignal, aborted: true });
          }
        : undefined;
      const res = await raceFetchWithAbort(fetchFn(current.toString(), {
        method: currentMethod, headers: currentHeaders,
        body: currentBody !== undefined ? (typeof currentBody === "string" ? currentBody : Buffer.from(currentBody)) : undefined,
        redirect: "manual", signal: composeFetchSignal(timeoutMs, lease?.signal, execSignal),
      }), execSignal, onLateResponse);
      if (res.status >= 300 && res.status < 400) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        if (guard && hasSensitiveAuthHeader(currentHeaders)) throw new Error("使用助理密钥的请求禁止重定向");
        const loc = res.headers.get("location");
        if (!loc || hop === MAX_PLUGIN_FETCH_REDIRECTS) throw new Error(`请求重定向次数过多或缺少目标地址（HTTP ${res.status}）`);
        const nextParsed = await this.validateTargetUrl(new URL(loc, current).toString());
        if (nextParsed.origin !== current.origin && hasSensitiveAuthHeader(currentHeaders)) {
          if ((currentMethod !== "GET" && currentMethod !== "HEAD") || res.status === 307 || res.status === 308) {
            throw new Error("出于安全限制，禁止将带鉴权凭据的请求跨源重定向至其他域名");
          }
          currentHeaders = stripSensitiveAuthHeaders(currentHeaders);
        }
        if (init.redirect === "error") throw new Error("本次请求不允许重定向，未重新发送");
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
          currentMethod = "GET"; currentBody = undefined; currentHeaders = stripBodyHeaders(currentHeaders);
        }
        current = nextParsed;
        continue;
      }
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      let cachedBuf: Uint8Array | null = null;
      const readBytes = async (): Promise<Uint8Array> => {
        if (execSignal?.aborted) throw new Error("cancelled");
        if (!cachedBuf) {
          cachedBuf = await readResponseBytesBounded(res, this.maxFetchResponseBytes);
          if (execSignal?.aborted) throw new Error("cancelled");
          guard?.response(cachedBuf);
        }
        return cachedBuf;
      };
      return {
        ok: res.ok, status: res.status, finalUrl: current.toString(), contentType: headers["content-type"] ?? "", headers,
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
    lease?: ImageLease,
    execOpts?: PluginToolExecOptions,
  ): AssistantPluginContext {
    const def = this.definitions.get(pluginId);
    const config = resolveContextConfig(def, this.getPluginConfigFn(pluginId), draftOverride);
    const { values, secrets } = config;
    const guard = inheritedGuard(pluginId, config, () => this.getPluginConfigFn(pluginId));

    const imgCfg = pluginId === "video-gen" && enabledPlugins["image-gen"] !== true && execOpts?.strictMediaDelivery ? this.getPluginConfigFn("image-gen") : null;
    const imageAutoBlockedByPolicy = Boolean(imgCfg && imgCfg.secrets.apiKey?.trim() && String(imgCfg.values.baseUrl ?? "").trim());
    return attachPluginExecMeta({
      pluginId, callDepth,
      getConfig: key => values[key] ?? def?.manifest.configFields?.find(f => f.key === key)?.defaultValue,
      getSecret: (key) => { const val = secrets[key]; return typeof val === "string" && val.trim() ? val.trim() : undefined; },
      isPluginEnabled: (targetId) => enabledPlugins[targetId] === true,
      isDependencyConfigured: id => dependencyConfigured(def, id, enabledPlugins, this.getPluginConfigFn),
      invokePluginTool: async (targetToolName, targetInput) => {
        if (lease) throw new Error("本次图片操作不能嵌套调用");
        const nextDepth = callDepth + 1;
        if (nextDepth >= MAX_PLUGIN_CALL_DEPTH) {
          throw new Error(`插件工具嵌套调用超过最大深度限制（MAX_PLUGIN_CALL_DEPTH=${MAX_PLUGIN_CALL_DEPTH}），已熔断防止循环递归`);
        }
        return this.executeToolAtDepth(targetToolName, targetInput, enabledPlugins, nextDepth, undefined, execOpts);
      },
      ...(lease?.readSelectedImage ? { readSelectedImage: lease.readSelectedImage } : {}),
      saveMediaAsset: async (input) => {
        if (execOpts?.signal?.aborted) throw new Error("cancelled");
        lease?.check();
        if (guard) {
          const { bytes, ...meta } = input;
          guard.response(typeof bytes === "string" ? Buffer.from(bytes, input.encoding) : bytes);
          guard.response(Buffer.from(JSON.stringify(meta)));
        }
        return this.mediaStore.save(input, pluginId);
      },
      listMediaAssets: async (query) => this.mediaStore.list(query),
      getMediaAsset: async (assetId) =>
        this.mediaStore.readForDownload(assetId) ??
        readUploadedAttachmentAsMediaAsset(assetId, execOpts?.readUploadedAttachment ?? this.readUploadedAttachment),
      fetchSafe: (url, init) => this.fetchSafeInternal(url, init, guard, lease, execOpts, pluginId),
    }, {
      runtimeToken: this.runtimeToken, turnId: execOpts?.turnId, signal: execOpts?.signal,
      strictMediaDelivery: execOpts?.strictMediaDelivery, imageAutoBlockedByPolicy,
      userQuery: execOpts?.userQuery, currentTurnImageAttachmentIds: execOpts?.currentTurnImageAttachmentIds,
      onJobObserved: (job) => { this.observedJobs.record({ ...job, signal: execOpts?.signal }); },
      onTurnRefusal: (refusal) => { this.observedJobs.recordRefusal({ ...refusal, signal: execOpts?.signal }); },
    });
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
    if (!def) return { ok: false, state: "error", verificationLevel: "unverified", message: "未找到插件" };
    const secrets = this.collectAllSecrets(draftOverride);
    const { getConfig, getSecret, isPluginEnabled, isDependencyConfigured } = this.buildContext(pluginId, enabledPlugins, 0, draftOverride);
    const config = resolveContextConfig(def, this.getPluginConfigFn(pluginId), draftOverride);
    // A static check is not an execution context; never grant tool, file or network access here.
    const ctx = {
      pluginId, getConfig, getSecret, isPluginEnabled, isDependencyConfigured,
      fetchSafe: async (): Promise<never> => { throw new Error("参数检查不访问网络"); },
    };
    for (const field of def.manifest.configFields ?? []) {
      if (field.type !== "url") continue;
      const rawVal = getConfig(field.key);
      if (!String(rawVal ?? "").trim()) continue;
      try {
        this.validateConfigUrlStatic(String(rawVal));
      } catch {
        return {
          ok: false, state: "error", verificationLevel: "static_config",
          repairAction: "configure_plugin", message: field.label + "无效或不允许访问",
        };
      }
    }
    try {
      const res: AssistantPluginHealth = await def.healthCheck?.(ctx) ?? { ok: true, state: "ready", message: "已就绪" };
      inheritedGuard(pluginId, config, () => this.getPluginConfigFn(pluginId))?.check();
      const evidence = healthDetails(config, def, enabledPlugins, res);
      const message = res.ok && evidence.verificationLevel === "static_config"
        ? "参数已检查，尚未联网验证" : redactPluginSecrets(res.message, secrets);
      return { ok: res.ok, state: res.state, ...evidence, message };
    } catch {
      return { ok: false, state: "error", verificationLevel: "unverified", message: "检查未完成，请重新检查当前配置" };
    }
  }

  async executeTool(
    toolName: string,
    input: Record<string, unknown>,
    enabledPlugins: Partial<Record<string, boolean>>,
    lease?: ImageLease,
    execOpts?: PluginToolExecOptions,
  ): Promise<AssistantPluginToolExecutionResult | null> {
    if (!this.toolIndex.has(toolName)) return null;
    return this.executeToolAtDepth(toolName, input, enabledPlugins, 0, lease, execOpts);
  }

  private async executeToolAtDepth(
    toolName: string,
    input: Record<string, unknown>,
    enabledPlugins: Partial<Record<string, boolean>>,
    callDepth: number,
    lease?: ImageLease,
    execOpts?: PluginToolExecOptions,
  ): Promise<AssistantPluginToolExecutionResult> {
    if (execOpts?.signal?.aborted) throw new Error("cancelled");
    const hit = this.toolIndex.get(toolName);
    if (!hit) throw new Error(`未找到插件工具：${toolName}`);
    const pluginId = hit.plugin.manifest.id;
    if (enabledPlugins[pluginId] !== true) throw new Error(`插件「${hit.plugin.manifest.nameZh}（${pluginId}）」未启用，请先在插件中心开启`);
    const toolSpec = hit.plugin.tools.find((t) => t.name === toolName);
    if (!toolSpec) throw new Error(`插件「${pluginId}」未实现工具：${toolName}`);
    const secrets = this.collectAllSecrets();
    if (lease && (callDepth || pluginId !== "image-gen" || toolName !== lease.name)) throw new Error("本次图片操作不匹配");
    lease?.check();
    const ctx = this.buildContext(pluginId, enabledPlugins, callDepth, undefined, lease, execOpts);
    const effective = this.getPluginConfigFn(pluginId);
    if (effective.inheritedFromAssistant && typeof input.model === "string" && input.model.trim() &&
        input.model.trim() !== effective.values.model) throw new Error("复用助理凭据时不能更换模型");
    const hasDynamicModels = !effective.inheritedFromAssistant && hit.plugin.manifest.configFields?.some(f => f.dynamicModels);
    const configuredModel = redactPluginSecrets((typeof input.model === "string" && input.model.trim()) || (typeof ctx.getConfig("model") === "string" ? String(ctx.getConfig("model")).trim() : ""), secrets);
    const scenarioTag = deriveSafeScenarioTag(toolName, input);
    const t0 = performance.now();
    try {
      const res = await toolSpec.execute(input, ctx);
      if (execOpts?.signal?.aborted) throw new Error("cancelled");
      const safeRes = redactPluginSecretsDeep(res, secrets);
      if (this.onToolOutcome && hasDynamicModels && toolSpec.readOnly !== true) {
        const usedModel = (typeof safeRes.data?.model === "string" && safeRes.data.model.trim()) || configuredModel;
        try { this.onToolOutcome({ pluginId, toolName, modelId: usedModel || undefined, ok: true, latencyMs: Math.round(performance.now() - t0), scenarioTag }); } catch { /* ignore observer errors */ }
      }
      return safeRes;
    } catch (err) {
      if (execOpts?.signal?.aborted) throw new Error("cancelled");
      const safeErr = redactPluginSecrets(err instanceof Error ? err.message : String(err), secrets);
      if (this.onToolOutcome && hasDynamicModels && toolSpec.readOnly !== true) {
        try { this.onToolOutcome({ pluginId, toolName, modelId: configuredModel || undefined, ok: false, latencyMs: Math.round(performance.now() - t0), errorMessage: safeErr, scenarioTag }); } catch { /* ignore observer errors */ }
      }
      throw new Error(safeErr);
    }
  }

  appendTurnReplyNotices(replyText: string, key?: AbortSignal | string): string { return this.observedJobs.appendReplyNotices(replyText, key); }
  close(): void { if (this.ownedMediaStore) this.mediaStore.close(); }
}

let sharedDefaultRuntime: AssistantPluginRuntime | null = null;
export function getDefaultAssistantPluginRuntime(): AssistantPluginRuntime {
  if (!sharedDefaultRuntime) sharedDefaultRuntime = new AssistantPluginRuntime();
  return sharedDefaultRuntime;
}
