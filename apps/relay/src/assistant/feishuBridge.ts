/**
 * Pure-Node bidirectional Feishu / Lark long-connection bridge for Herdr Pocket Relay.
 *
 * Architecture:
 * - Zero external SDK dependencies: uses `ws` + native `fetch` + bounded pure-Buffer protobuf
 *   wire codec for Feishu's `pbbp2.Frame` WebSocket protocol (`POST /callback/ws/endpoint`).
 * - Credentials (`appId`, `appSecret`, `ownerOpenId`) live strictly inside ConfigStore's
 *   AES-256-GCM sealed storage; `appSecret` is never serialized into any client response or log.
 * - High-concurrency non-blocking pipeline:
 *   - Per-chat serialized queues prevent out-of-order replies within one chat.
 *   - Bounded global concurrency semaphore caps simultaneous inbound assistant turns.
 *   - Bounded LRU message-ID deduplication prevents Feishu reconnect redelivery loops.
 *   - Generation-fenced WebSocket reconnect loop with jittered backoff & liveness watchdog.
 */
import { randomBytes, randomUUID } from "node:crypto";
import WebSocket from "ws";
import type {
  AssistantConnectorConfig,
  AssistantConnectorLiveState,
  AssistantConnectorTestResult,
  AssistantOrigin,
} from "@herdr-pocket/protocol";
import type { ConnectorSecretRecord, FeishuConnectorSecret } from "./configstore.ts";
import {
  executeFeishuUserReadOnlyQuery,
  executeFeishuUserSendWithGuard,
  type FeishuUserReadOnlyQueryInput,
  type FeishuUserReadOnlyQueryResult,
  type FeishuUserSendResult,
} from "./feishuUserIdentity.ts";
import type { FeishuUserAccessTokenResolved } from "./feishuUserOAuth.ts";

// ---------------------------------------------------------------------------
// Documented Named Constants
// ---------------------------------------------------------------------------

export const FEISHU_APP_ID_RE = /^cli_[0-9a-fA-F]{16}$/;
export const FEISHU_REGIONS = ["feishu", "lark"] as const;
export type FeishuRegion = (typeof FEISHU_REGIONS)[number];

const REGION_OPEN_API_BASE: Record<FeishuRegion, string> = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
};

export const FEISHU_REQUIRED_TENANT_SCOPES = [
  "im:message:send_as_bot",
  "im:message:update",
  "im:message.p2p_msg:readonly",
  "im:message.group_at_msg:readonly",
  "im:message:readonly",
  "im:message.reactions:write_only",
  "im:resource",
  "im:chat:read",
  "im:chat.members:read",
  "im:chat.members:bot_access",
] as const;

export const FEISHU_REQUIRED_EVENTS = ["im.message.receive_v1"] as const;

const FEISHU_WS_USER_AGENT = "herdr-pocket-feishu-ws/1.0";
const FEISHU_WS_METHOD_CONTROL = 0;
const FEISHU_WS_METHOD_DATA = 1;
const FEISHU_WS_CODE_RETRYABLE = 1000040343;
const FEISHU_WS_CODE_AUTH_REJECTED = 1000040345;
const FEISHU_WS_AUTH_ERROR_CODES = new Set([1000040345, 10003, 10014, 99991663, 99991664, 99991668]);
const FEISHU_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const FEISHU_API_TIMEOUT_MS = 15_000;
const FEISHU_WS_HANDSHAKE_TIMEOUT_MS = 15_000;
const FEISHU_DEFAULT_PING_MS = 120_000;
const FEISHU_DEFAULT_RECONNECT_MS = 30_000;
const FEISHU_DEFAULT_NONCE_MS = 5_000;
const FEISHU_MAX_RECONNECT_DELAY_MS = 120_000;
const FEISHU_LIVENESS_GRACE_MULTIPLIER = 2.5;
const FEISHU_FRAGMENT_TTL_MS = 30_000;
const FEISHU_MAX_FRAGMENTS_PER_FRAME = 64;
const FEISHU_MAX_PENDING_FRAGMENT_GROUPS = 128;
const FEISHU_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const FEISHU_MAX_SEEN_MESSAGES = 4096;
const FEISHU_MAX_CONCURRENT_INBOUND = 8;
const FEISHU_MAX_QUEUED_INBOUND = 64;
const FEISHU_MAX_REPLY_CHARS = 3_500;
const FEISHU_NOTICE_COOLDOWN_MS = 60 * 60_000;
const FEISHU_PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const FEISHU_PAIRING_CODE_LEN = 6;
const FEISHU_THINKING_EMOJI = "OnIt";
const MAX_VARINT_SHIFT = 63n;

// ---------------------------------------------------------------------------
// Pure-Node Protobuf Frame Codec (pbbp2.Frame)
// ---------------------------------------------------------------------------

export interface FeishuFrameHeader {
  key: string;
  value: string;
}

export interface FeishuWsFrame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: FeishuFrameHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Buffer;
  logIdNew?: string;
}

function encodeVarint(val: bigint): Buffer {
  const bytes: number[] = [];
  let n = val < 0n ? BigInt.asUintN(64, val) : val;
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeVarintField(fieldNumber: number, val: bigint): Buffer {
  return Buffer.concat([encodeVarint(BigInt(fieldNumber << 3)), encodeVarint(val)]);
}

function encodeBytesField(fieldNumber: number, buf: Buffer): Buffer {
  return Buffer.concat([
    encodeVarint(BigInt((fieldNumber << 3) | 2)),
    encodeVarint(BigInt(buf.byteLength)),
    buf,
  ]);
}

function encodeStringField(fieldNumber: number, str: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(str, "utf8"));
}

export function encodeFeishuFrame(frame: FeishuWsFrame): Buffer {
  const parts: Buffer[] = [
    encodeVarintField(1, frame.seqId),
    encodeVarintField(2, frame.logId),
    encodeVarintField(3, BigInt(frame.service)),
    encodeVarintField(4, BigInt(frame.method)),
  ];
  for (const h of frame.headers) {
    parts.push(encodeBytesField(5, Buffer.concat([encodeStringField(1, h.key), encodeStringField(2, h.value)])));
  }
  if (frame.payloadEncoding !== undefined) parts.push(encodeStringField(6, frame.payloadEncoding));
  if (frame.payloadType !== undefined) parts.push(encodeStringField(7, frame.payloadType));
  if (frame.payload !== undefined) parts.push(encodeBytesField(8, frame.payload));
  if (frame.logIdNew !== undefined) parts.push(encodeStringField(9, frame.logIdNew));
  return Buffer.concat(parts);
}

function readVarint(buf: Buffer, offset: number, end: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < end) {
    const byte = buf[pos++]!;
    if (shift === MAX_VARINT_SHIFT && byte > 1) {
      throw new Error("pbbp2 varint exceeds 64 bits");
    }
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: pos };
    shift += 7n;
    if (shift > MAX_VARINT_SHIFT) throw new Error("pbbp2 varint exceeds 10 bytes");
  }
  throw new Error("pbbp2 truncated varint");
}

function readLengthDelimited(buf: Buffer, offset: number, end: number): { slice: Buffer; next: number } {
  const len = readVarint(buf, offset, end);
  if (len.value > BigInt(end - len.next)) {
    throw new Error("pbbp2 length-delimited field exceeds bounds");
  }
  const size = Number(len.value);
  return {
    slice: Buffer.from(buf.buffer, buf.byteOffset + len.next, size),
    next: len.next + size,
  };
}

function skipWireField(buf: Buffer, offset: number, end: number, wireType: number): number {
  if (wireType === 0) return readVarint(buf, offset, end).next;
  if (wireType === 2) return readLengthDelimited(buf, offset, end).next;
  if (wireType === 1 || wireType === 5) {
    const next = offset + (wireType === 1 ? 8 : 4);
    if (next > end) throw new Error("pbbp2 truncated fixed field");
    return next;
  }
  throw new Error(`pbbp2 unsupported wire type: ${wireType}`);
}

function decodeHeader(buf: Buffer): FeishuFrameHeader {
  let key = "";
  let value = "";
  let mask = 0;
  let pos = 0;
  const end = buf.byteLength;
  while (pos < end) {
    const tag = readVarint(buf, pos, end);
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (wire === 2 && (field === 1 || field === 2)) {
      const ld = readLengthDelimited(buf, tag.next, end);
      pos = ld.next;
      mask |= field;
      const text = ld.slice.toString("utf8");
      if (field === 1) key = text;
      else value = text;
    } else {
      pos = skipWireField(buf, tag.next, end, wire);
    }
  }
  if (mask !== 3) throw new Error("pbbp2 header missing key or value");
  return { key, value };
}

export function decodeFeishuFrame(raw: Buffer): FeishuWsFrame {
  if (raw.byteLength > FEISHU_MAX_FRAME_BYTES) {
    throw new Error("pbbp2 frame exceeds max allowed size");
  }
  const frame: FeishuWsFrame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };
  let requiredMask = 0;
  let pos = 0;
  const end = raw.byteLength;
  while (pos < end) {
    const tag = readVarint(raw, pos, end);
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (field === 0) throw new Error("pbbp2 invalid field number 0");
    if (wire === 0 && field >= 1 && field <= 4) {
      const v = readVarint(raw, tag.next, end);
      pos = v.next;
      requiredMask |= 1 << (field - 1);
      if (field === 1) frame.seqId = v.value;
      else if (field === 2) frame.logId = v.value;
      else if (field === 3) frame.service = Number(BigInt.asIntN(32, v.value));
      else frame.method = Number(BigInt.asIntN(32, v.value));
    } else if (wire === 2 && field >= 5 && field <= 9) {
      const ld = readLengthDelimited(raw, tag.next, end);
      pos = ld.next;
      if (field === 5) frame.headers.push(decodeHeader(ld.slice));
      else if (field === 8) frame.payload = Buffer.from(ld.slice);
      else if (field === 6) frame.payloadEncoding = ld.slice.toString("utf8");
      else if (field === 7) frame.payloadType = ld.slice.toString("utf8");
      else frame.logIdNew = ld.slice.toString("utf8");
    } else {
      pos = skipWireField(raw, tag.next, end, wire);
    }
  }
  if (requiredMask !== 0b1111) {
    throw new Error("pbbp2 frame missing required header fields");
  }
  return frame;
}

export function buildPingFrame(serviceId: number): Buffer {
  return encodeFeishuFrame({
    seqId: 0n,
    logId: 0n,
    service: serviceId,
    method: FEISHU_WS_METHOD_CONTROL,
    headers: [{ key: "type", value: "ping" }],
  });
}

export function buildEventAckFrame(
  inbound: FeishuWsFrame,
  code: number,
  bizRtMs: number,
  responseData?: unknown,
): Buffer {
  const body: { code: number; data?: string } = { code };
  if (responseData !== undefined && responseData !== null && responseData !== false && responseData !== "") {
    body.data = Buffer.from(JSON.stringify(responseData), "utf8").toString("base64");
  }
  return encodeFeishuFrame({
    ...inbound,
    headers: [...inbound.headers, { key: "biz_rt", value: String(Math.max(0, Math.round(bizRtMs))) }],
    payload: Buffer.from(JSON.stringify(body), "utf8"),
  });
}

function getHeader(headers: readonly FeishuFrameHeader[], key: string): string | undefined {
  for (let i = headers.length - 1; i >= 0; i -= 1) {
    if (headers[i]!.key === key) return headers[i]!.value;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Message Content Parsing & Reply Chunking
// ---------------------------------------------------------------------------

export function parseFeishuMessageText(
  msgType: string,
  rawContent: string,
  botOpenId?: string,
  mentions?: Array<{ key?: string; id?: { open_id?: string } }>,
): { text: string | null; mentionedBot: boolean } {
  const mentionedBot = Boolean(
    botOpenId &&
      Array.isArray(mentions) &&
      mentions.some((m) => m?.id?.open_id === botOpenId),
  );
  let parsed: Record<string, unknown> | null = null;
  try {
    const val = JSON.parse(rawContent);
    if (val && typeof val === "object" && !Array.isArray(val)) {
      parsed = val as Record<string, unknown>;
    }
  } catch {
    return { text: null, mentionedBot };
  }
  if (!parsed) return { text: null, mentionedBot };

  let extracted: string | null = null;
  if (msgType === "text" && typeof parsed.text === "string") {
    extracted = parsed.text;
  } else if (msgType === "post") {
    const root =
      typeof parsed.content === "object" && Array.isArray(parsed.content)
        ? parsed
        : (parsed.zh_cn as Record<string, unknown> | undefined) ??
          (parsed.en_us as Record<string, unknown> | undefined) ??
          null;
    if (root) {
      const lines: string[] = [];
      if (typeof root.title === "string" && root.title.trim()) lines.push(root.title.trim());
      if (Array.isArray(root.content)) {
        for (const para of root.content) {
          if (!Array.isArray(para)) continue;
          const parts: string[] = [];
          for (const seg of para) {
            if (!seg || typeof seg !== "object") continue;
            const s = seg as Record<string, unknown>;
            if (typeof s.text === "string") parts.push(s.text);
            else if (typeof s.href === "string") parts.push(s.href);
          }
          const line = parts.join("").trim();
          if (line) lines.push(line);
        }
      }
      extracted = lines.join("\n").trim() || null;
    }
  }

  if (extracted === null) return { text: null, mentionedBot };

  // Strip Feishu mention placeholders (`@_user_1`, `@_all`, etc.) cleanly.
  let cleaned = extracted;
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (typeof m?.key === "string" && m.key) {
        cleaned = cleaned.split(m.key).join(" ");
      }
    }
  }
  cleaned = cleaned
    .replace(/@_user_\d+/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  return { text: cleaned, mentionedBot };
}

export function splitFeishuReplyChunks(text: string, maxChars = FEISHU_MAX_REPLY_CHARS): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < clean.length) {
    let end = Math.min(clean.length, cursor + maxChars);
    if (end < clean.length) {
      const nl = clean.lastIndexOf("\n", end);
      if (nl > cursor + Math.floor(maxChars * 0.5)) end = nl;
    }
    const piece = clean.slice(cursor, end).trim();
    if (piece) chunks.push(piece);
    cursor = end;
  }
  return chunks;
}

export function generatePairingCode(): string {
  const bytes = randomBytes(FEISHU_PAIRING_CODE_LEN);
  let code = "";
  for (let i = 0; i < FEISHU_PAIRING_CODE_LEN; i += 1) {
    code += FEISHU_PAIRING_ALPHABET[bytes[i]! % FEISHU_PAIRING_ALPHABET.length]!;
  }
  return `HP-${code}`;
}

export function normalizePairingCandidate(text: string): string {
  return text.trim().toUpperCase().replace(/\s+/g, "");
}

// ---------------------------------------------------------------------------
// Feishu OpenAPI REST Client (Single-Flight Cached Tenant Access Token)
// ---------------------------------------------------------------------------

export interface FeishuBotInfo {
  openId: string;
  appName: string;
  activateStatus: number;
}

export interface FeishuWsEndpointResult {
  ok: boolean;
  url?: string;
  serviceId?: number;
  pingMs?: number;
  reconnectCount?: number;
  reconnectIntervalMs?: number;
  reconnectNonceMs?: number;
  retryable?: boolean;
  authRejected?: boolean;
  error?: string;
}

export interface FeishuApiClientOptions {
  appId: string;
  appSecret: string;
  region: FeishuRegion;
  baseUrlOverride?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class FeishuApiClient {
  readonly appId: string;
  readonly region: FeishuRegion;
  readonly baseUrl: string;
  private readonly appSecret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private cachedToken: { token: string; expiresAt: number } | null = null;
  private inflightToken: Promise<string> | null = null;

  constructor(opts: FeishuApiClientOptions) {
    this.appId = opts.appId;
    this.appSecret = opts.appSecret;
    this.region = opts.region;
    this.baseUrl = (opts.baseUrlOverride ?? REGION_OPEN_API_BASE[opts.region]).replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedToken && this.now() < this.cachedToken.expiresAt) {
      return this.cachedToken.token;
    }
    if (!forceRefresh && this.inflightToken) return this.inflightToken;
    const req = (async () => {
      const res = await this.fetchImpl(`${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
        signal: AbortSignal.timeout(FEISHU_API_TIMEOUT_MS),
      });
      const json = (await res.json().catch(() => null)) as {
        code?: number;
        msg?: string;
        tenant_access_token?: string;
        expire?: number;
      } | null;
      if (!res.ok || !json || json.code !== 0 || !json.tenant_access_token) {
        const detail = json?.msg ? `${json.msg} (code=${json.code ?? res.status})` : `HTTP ${res.status}`;
        throw new Error(`飞书鉴权失败：${detail}`);
      }
      const ttlMs = Math.max(60_000, Number(json.expire ?? 7200) * 1000 - FEISHU_TOKEN_REFRESH_MARGIN_MS);
      this.cachedToken = { token: json.tenant_access_token, expiresAt: this.now() + ttlMs };
      return json.tenant_access_token;
    })();
    this.inflightToken = req;
    try {
      return await req;
    } finally {
      if (this.inflightToken === req) this.inflightToken = null;
    }
  }

  private async authedJson<T = Record<string, unknown>>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
    retried = false,
  ): Promise<T> {
    const token = await this.getTenantAccessToken(retried);
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(FEISHU_API_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => null)) as ({ code?: number; msg?: string } & T) | null;
    if (!retried && json && (json.code === 99991663 || json.code === 99991664)) {
      this.cachedToken = null;
      return this.authedJson<T>(method, path, body, true);
    }
    if (!res.ok || !json || (json.code !== undefined && json.code !== 0)) {
      const msg = json?.msg ? `${json.msg} (code=${json.code ?? res.status})` : `HTTP ${res.status}`;
      throw new Error(`飞书接口请求失败：${msg}`);
    }
    return json;
  }

  async getBotInfo(): Promise<FeishuBotInfo> {
    const res = await this.authedJson<{
      bot?: { open_id?: string; app_name?: string; activate_status?: number };
      data?: { bot?: { open_id?: string; app_name?: string; activate_status?: number } };
    }>("GET", "/open-apis/bot/v3/info");
    const bot = res.bot ?? res.data?.bot ?? {};
    return {
      openId: typeof bot.open_id === "string" ? bot.open_id : "",
      appName: typeof bot.app_name === "string" ? bot.app_name : "",
      activateStatus: typeof bot.activate_status === "number" ? bot.activate_status : 0,
    };
  }

  async sendTextMessage(receiveIdType: "open_id" | "chat_id", receiveId: string, text: string): Promise<string> {
    const res = await this.authedJson<{ data?: { message_id?: string } }>(
      "POST",
      `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
      {
        receive_id: receiveId,
        msg_type: "text",
        content: JSON.stringify({ text }),
        uuid: randomUUID(),
      },
    );
    return typeof res.data?.message_id === "string" ? res.data.message_id : "";
  }

  async replyTextMessage(messageId: string, text: string): Promise<string> {
    const res = await this.authedJson<{ data?: { message_id?: string } }>(
      "POST",
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      {
        msg_type: "text",
        content: JSON.stringify({ text }),
        uuid: randomUUID(),
      },
    );
    return typeof res.data?.message_id === "string" ? res.data.message_id : "";
  }

  async addReaction(messageId: string, emojiType = FEISHU_THINKING_EMOJI): Promise<string> {
    try {
      const res = await this.authedJson<{ data?: { reaction_id?: string } }>(
        "POST",
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        { reaction_type: { emoji_type: emojiType } },
      );
      return typeof res.data?.reaction_id === "string" ? res.data.reaction_id : "";
    } catch {
      return "";
    }
  }

  async deleteReaction(messageId: string, reactionId: string): Promise<void> {
    if (!reactionId) return;
    try {
      await this.authedJson(
        "DELETE",
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
      );
    } catch {
      // Best-effort cleanup only.
    }
  }

  async pullWsEndpoint(): Promise<FeishuWsEndpointResult> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/callback/ws/endpoint`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          locale: "zh",
          "user-agent": FEISHU_WS_USER_AGENT,
        },
        body: JSON.stringify({ AppID: this.appId, AppSecret: this.appSecret }),
        signal: AbortSignal.timeout(FEISHU_API_TIMEOUT_MS),
      });
      if (!res.ok) {
        return { ok: false, retryable: true, error: `获取飞书长连接地址失败 (HTTP ${res.status})` };
      }
      const json = (await res.json().catch(() => null)) as {
        code?: number;
        msg?: string;
        data?: {
          URL?: string;
          ClientConfig?: {
            PingInterval?: number;
            ReconnectCount?: number;
            ReconnectInterval?: number;
            ReconnectNonce?: number;
          };
        };
      } | null;
      const code = typeof json?.code === "number" ? json.code : undefined;
      if (code === undefined || code === FEISHU_WS_CODE_RETRYABLE) {
        return { ok: false, retryable: true, error: "飞书长连接服务繁忙，稍后重连" };
      }
      if (code !== 0) {
        const authRejected = code === FEISHU_WS_CODE_AUTH_REJECTED || FEISHU_WS_AUTH_ERROR_CODES.has(code);
        return {
          ok: false,
          retryable: !authRejected,
          authRejected,
          error: authRejected
            ? `飞书应用凭证无效或权限不足 (code=${code})`
            : `飞书长连接握手拒绝 (code=${code}${json?.msg ? `, ${json.msg}` : ""})`,
        };
      }
      const url = typeof json?.data?.URL === "string" ? json.data.URL : "";
      if (!url) return { ok: false, retryable: true, error: "飞书未返回长连接地址" };
      const parsed = new URL(url);
      const sid = Number(parsed.searchParams.get("service_id") ?? "0");
      const cfg = json?.data?.ClientConfig;
      return {
        ok: true,
        url,
        serviceId: Number.isInteger(sid) ? sid : 0,
        pingMs: Number.isFinite(cfg?.PingInterval) && (cfg?.PingInterval ?? 0) > 0
          ? Number(cfg!.PingInterval) * 1000
          : FEISHU_DEFAULT_PING_MS,
        reconnectCount: typeof cfg?.ReconnectCount === "number" ? cfg.ReconnectCount : -1,
        reconnectIntervalMs: Number.isFinite(cfg?.ReconnectInterval) && (cfg?.ReconnectInterval ?? 0) > 0
          ? Number(cfg!.ReconnectInterval) * 1000
          : FEISHU_DEFAULT_RECONNECT_MS,
        reconnectNonceMs: Number.isFinite(cfg?.ReconnectNonce) && (cfg?.ReconnectNonce ?? 0) >= 0
          ? Number(cfg!.ReconnectNonce) * 1000
          : FEISHU_DEFAULT_NONCE_MS,
      };
    } catch {
      return { ok: false, retryable: true, error: "连接飞书长连接服务网络异常" };
    }
  }
}

// ---------------------------------------------------------------------------
// Generation-Fenced Non-Blocking Feishu WebSocket Long-Connection Client
// ---------------------------------------------------------------------------

export interface FeishuWsClientOptions {
  api: FeishuApiClient;
  webSocketFactory?: (url: string) => WebSocket;
  handshakeTimeoutMs?: number;
  reconnectBaseMs?: number;
  onStateChange?: (state: "connecting" | "connected" | "reconnecting" | "failed", error?: string) => void;
  onEvent: (eventType: string, payload: Record<string, unknown>) => Promise<unknown> | unknown;
  onLog?: (msg: string) => void;
}

interface FragmentBucket {
  chunks: Array<Buffer | undefined>;
  createdAt: number;
}

export class FeishuWsClient {
  private readonly opts: FeishuWsClientOptions;
  private socket: WebSocket | null = null;
  private generation = 0;
  private closed = false;
  private hasEverConnected = false;
  private serviceId = 0;
  private pingMs = FEISHU_DEFAULT_PING_MS;
  private reconnectIntervalMs = FEISHU_DEFAULT_RECONNECT_MS;
  private reconnectNonceMs = FEISHU_DEFAULT_NONCE_MS;
  private readonly fragments = new Map<string, FragmentBucket>();
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: FeishuWsClientOptions) {
    this.opts = opts;
  }

  start(): void {
    this.closed = false;
    this.generation += 1;
    const gen = this.generation;
    void this.connectLoop(gen, true);
  }

  close(): void {
    this.closed = true;
    this.generation += 1;
    this.clearTimers();
    this.fragments.clear();
    this.dropSocket();
  }

  private clearTimers(): void {
    if (this.pingTimer) { clearTimeout(this.pingTimer); this.pingTimer = null; }
    if (this.livenessTimer) { clearTimeout(this.livenessTimer); this.livenessTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  private dropSocket(): void {
    const ws = this.socket;
    this.socket = null;
    if (!ws) return;
    try { ws.removeAllListeners(); } catch {}
    ws.on("error", () => {});
    try { ws.terminate(); } catch {}
  }

  private scheduleTimer(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.closed) { resolve(false); return; }
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        resolve(!this.closed);
      }, Math.max(20, ms));
      this.reconnectTimer.unref?.();
    });
  }

  private async connectLoop(gen: number, initial: boolean): Promise<void> {
    this.clearTimers();
    this.dropSocket();
    if (this.closed || gen !== this.generation) return;
    this.opts.onStateChange?.(initial && !this.hasEverConnected ? "connecting" : "reconnecting");

    let attempt = 0;
    while (!this.closed && gen === this.generation) {
      if (attempt > 0) {
        const base = this.opts.reconnectBaseMs ?? Math.min(this.reconnectIntervalMs, FEISHU_DEFAULT_RECONNECT_MS);
        const exp = Math.min(FEISHU_MAX_RECONNECT_DELAY_MS, base * Math.pow(2, Math.min(attempt - 1, 4)));
        const jitter = Math.floor(Math.random() * Math.min(this.reconnectNonceMs, 3_000));
        const ok = await this.scheduleTimer(exp + jitter);
        if (!ok || gen !== this.generation) return;
      }
      attempt += 1;

      const ep = await this.opts.api.pullWsEndpoint();
      if (this.closed || gen !== this.generation) return;
      if (!ep.ok || !ep.url) {
        if (ep.authRejected || ep.retryable === false) {
          this.opts.onStateChange?.("failed", ep.error || "飞书长连接鉴权失败");
          return;
        }
        this.opts.onStateChange?.("reconnecting", ep.error);
        continue;
      }
      this.serviceId = ep.serviceId ?? 0;
      if (ep.pingMs) this.pingMs = ep.pingMs;
      if (ep.reconnectIntervalMs) this.reconnectIntervalMs = ep.reconnectIntervalMs;
      if (ep.reconnectNonceMs !== undefined) this.reconnectNonceMs = ep.reconnectNonceMs;

      const opened = await this.openSocket(ep.url, gen);
      if (opened) return;
      if (this.closed || gen !== this.generation) return;
      this.opts.onStateChange?.("reconnecting", "飞书长连接断开，正在重连");
    }
  }

  private openSocket(url: string, gen: number): Promise<boolean> {
    return new Promise((resolve) => {
      let ws: WebSocket;
      try {
        ws = this.opts.webSocketFactory ? this.opts.webSocketFactory(url) : new WebSocket(url);
      } catch {
        resolve(false);
        return;
      }
      let settled = false;
      const timeoutMs = this.opts.handshakeTimeoutMs ?? FEISHU_WS_HANDSHAKE_TIMEOUT_MS;
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.off("open", onOpen);
        ws.off("error", onFail);
        ws.off("close", onFail);
        if (!ok) {
          ws.on("error", () => {});
          try { ws.terminate(); } catch {}
        }
        resolve(ok);
      };

      const onOpen = () => {
        if (this.closed || gen !== this.generation) {
          finish(false);
          return;
        }
        this.socket = ws;
        this.hasEverConnected = true;
        this.attachLiveHandlers(ws, gen);
        this.armPingAndLiveness(ws, gen);
        this.opts.onStateChange?.("connected");
        finish(true);
      };
      const onFail = () => finish(false);

      ws.once("open", onOpen);
      ws.once("error", onFail);
      ws.once("close", onFail);
    });
  }

  private armPingAndLiveness(ws: WebSocket, gen: number): void {
    const resetLiveness = () => {
      if (this.livenessTimer) clearTimeout(this.livenessTimer);
      const livenessMs = Math.max(15_000, Math.round(this.pingMs * FEISHU_LIVENESS_GRACE_MULTIPLIER));
      this.livenessTimer = setTimeout(() => {
        if (this.closed || gen !== this.generation || this.socket !== ws) return;
        this.opts.onLog?.("feishu-ws: liveness timeout, reconnecting");
        void this.connectLoop(gen, false);
      }, livenessMs);
      this.livenessTimer.unref?.();
    };

    const schedulePing = () => {
      if (this.pingTimer) clearTimeout(this.pingTimer);
      this.pingTimer = setTimeout(() => {
        if (this.closed || gen !== this.generation || this.socket !== ws) return;
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(buildPingFrame(this.serviceId));
          } catch {
            void this.connectLoop(gen, false);
            return;
          }
        }
        schedulePing();
      }, this.pingMs);
      this.pingTimer.unref?.();
    };

    resetLiveness();
    schedulePing();
  }

  private attachLiveHandlers(ws: WebSocket, gen: number): void {
    const triggerReconnect = () => {
      if (this.closed || gen !== this.generation || this.socket !== ws) return;
      void this.connectLoop(gen, false);
    };
    ws.on("close", triggerReconnect);
    ws.on("error", triggerReconnect);
    ws.on("message", (data: WebSocket.RawData) => {
      if (this.closed || gen !== this.generation || this.socket !== ws) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      void this.handleBinaryFrame(ws, gen, buf);
    });
  }

  private async handleBinaryFrame(ws: WebSocket, gen: number, raw: Buffer): Promise<void> {
    let frame: FeishuWsFrame;
    try {
      frame = decodeFeishuFrame(raw);
    } catch (err) {
      this.opts.onLog?.(`feishu-ws: failed to decode frame: ${(err as Error).message}`);
      return;
    }
    this.armPingAndLiveness(ws, gen);

    if (frame.method === FEISHU_WS_METHOD_CONTROL) {
      const msgType = getHeader(frame.headers, "type");
      if (msgType === "pong" && frame.payload && frame.payload.byteLength > 0) {
        try {
          const cfg = JSON.parse(frame.payload.toString("utf8")) as {
            PingInterval?: number;
            ReconnectInterval?: number;
            ReconnectNonce?: number;
          };
          if (Number.isFinite(cfg.PingInterval) && (cfg.PingInterval ?? 0) > 0) {
            this.pingMs = Number(cfg.PingInterval) * 1000;
          }
          if (Number.isFinite(cfg.ReconnectInterval) && (cfg.ReconnectInterval ?? 0) > 0) {
            this.reconnectIntervalMs = Number(cfg.ReconnectInterval) * 1000;
          }
          if (Number.isFinite(cfg.ReconnectNonce) && (cfg.ReconnectNonce ?? 0) >= 0) {
            this.reconnectNonceMs = Number(cfg.ReconnectNonce) * 1000;
          }
        } catch {
          // Ignore malformed pong config.
        }
      }
      return;
    }

    if (frame.method !== FEISHU_WS_METHOD_DATA) return;
    const msgType = getHeader(frame.headers, "type");
    if (msgType !== "event" && msgType !== "card") return;

    let payloadBuf = frame.payload ?? Buffer.alloc(0);
    const sum = Number(getHeader(frame.headers, "sum") ?? "1");
    const seq = Number(getHeader(frame.headers, "seq") ?? "0");
    const fragId = getHeader(frame.headers, "message_id") ?? String(frame.seqId);
    if (Number.isInteger(sum) && sum > 1 && sum <= FEISHU_MAX_FRAGMENTS_PER_FRAME && Number.isInteger(seq) && seq >= 0 && seq < sum) {
      const now = Date.now();
      for (const [k, b] of this.fragments) {
        if (now - b.createdAt > FEISHU_FRAGMENT_TTL_MS) this.fragments.delete(k);
      }
      if (!this.fragments.has(fragId) && this.fragments.size >= FEISHU_MAX_PENDING_FRAGMENT_GROUPS) {
        const oldest = this.fragments.keys().next().value;
        if (oldest) this.fragments.delete(oldest);
      }
      let bucket = this.fragments.get(fragId);
      if (!bucket) {
        bucket = { chunks: Array.from({ length: sum }), createdAt: now };
        this.fragments.set(fragId, bucket);
      }
      bucket.chunks[seq] = payloadBuf;
      if (!bucket.chunks.every(Boolean)) return;
      this.fragments.delete(fragId);
      payloadBuf = Buffer.concat(bucket.chunks as Buffer[]);
    }

    const startedAt = Date.now();
    let code = 200;
    let responseData: unknown;
    try {
      const parsed = JSON.parse(payloadBuf.toString("utf8")) as Record<string, unknown>;
      const isV2 = "schema" in parsed;
      const headerObj = isV2 && parsed.header && typeof parsed.header === "object"
        ? (parsed.header as Record<string, unknown>)
        : null;
      const eventObj = parsed.event && typeof parsed.event === "object"
        ? (parsed.event as Record<string, unknown>)
        : {};
      const eventType =
        typeof headerObj?.event_type === "string"
          ? headerObj.event_type
          : typeof eventObj.type === "string"
            ? eventObj.type
            : "";
      if (eventType) {
        const merged = isV2 ? { ...parsed, ...headerObj, ...eventObj } : { ...eventObj, ...parsed };
        responseData = await this.opts.onEvent(eventType, merged);
      }
    } catch (err) {
      code = 500;
      this.opts.onLog?.(`feishu-ws: event handler error: ${(err as Error).message}`);
    }

    if (!this.closed && gen === this.generation && this.socket === ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(buildEventAckFrame(frame, code, Date.now() - startedAt, responseData));
      } catch {
        // Socket closing; reconnect loop will handle it.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// High-Concurrency Bridge Manager (Multi-App Lifecycle, Pairing, Routing)
// ---------------------------------------------------------------------------

export interface FeishuBridgeInboundRequest {
  connectorId: string;
  region: FeishuRegion;
  channelLabel: string;
  senderOpenId: string;
  /** Strictly true ONLY when senderOpenId matches the connector's paired ownerOpenId. */
  isOwner?: boolean;
  chatId: string;
  messageId?: string;
  isGroup: boolean;
  text: string;
  origin?: AssistantOrigin;
}

export interface FeishuBridgeDeps {
  getSecret: (connectorId: string) => ConnectorSecretRecord | null;
  saveSecret: (connectorId: string, secret: FeishuConnectorSecret, actor: string) => void;
  getUserAccessToken?: (connectorId: string) => Promise<FeishuUserAccessTokenResolved | null>;
  resolveFallbackUserOAuthConnectorId?: () => string | null;
  onMetadataUpdated?: (connectorId: string, patch: { botName?: string; ownerPaired?: boolean; region?: FeishuRegion }) => void;
  askAssistant: (req: FeishuBridgeInboundRequest) => Promise<string>;
  onStateChanged?: () => void;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  baseUrlOverride?: string;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocket;
  reconnectBaseMs?: number;
  now?: () => number;
}

interface ManagedFeishuRuntime {
  connectorId: string;
  secretFingerprint: string;
  secret: FeishuConnectorSecret;
  api: FeishuApiClient;
  ws: FeishuWsClient;
  wsState: "connecting" | "connected" | "reconnecting" | "failed";
  wsError?: string;
  botOpenId: string;
  botName: string;
  pairingCode?: string;
  lastInboundAt?: number;
  lastOutboundAt?: number;
  welcomedOwner: boolean;
}

export class FeishuBridgeManager {
  private readonly deps: FeishuBridgeDeps;
  private readonly now: () => number;
  private readonly runtimes = new Map<string, ManagedFeishuRuntime>();
  private readonly seenMessageIds = new Map<string, number>();
  private readonly chatQueues = new Map<string, Promise<void>>();
  private readonly noticeCooldowns = new Map<string, number>();
  private activeInbound = 0;
  private queuedInbound = 0;
  private readonly waiters: Array<() => void> = [];
  private closed = false;

  constructor(deps: FeishuBridgeDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private getFeishuSecret(connectorId: string): FeishuConnectorSecret | null {
    const rec = this.deps.getSecret(connectorId);
    return rec?.kind === "feishu" ? rec : null;
  }

  /** Reconcile active Feishu WS runtimes against the current enabled connector list. */
  sync(
    connectors: readonly AssistantConnectorConfig[],
    opts: { welcomeConnectorIds?: ReadonlySet<string> } = {},
  ): void {
    if (this.closed) return;
    const activeIds = new Set<string>();
    for (const conn of connectors) {
      if (conn.kind !== "feishu" || !conn.enabled) continue;
      const secret = this.getFeishuSecret(conn.id);
      if (!secret || !secret.appId || !secret.appSecret) continue;
      activeIds.add(conn.id);

      const fp = `${secret.region}:${secret.appId}:${secret.appSecret}:${secret.ownerOpenId ?? ""}`;
      const existing = this.runtimes.get(conn.id);
      if (existing && existing.secretFingerprint === fp) {
        continue;
      }
      if (existing) {
        existing.ws.close();
        this.runtimes.delete(conn.id);
      }
      this.startRuntime(conn.id, secret, opts.welcomeConnectorIds?.has(conn.id) === true);
    }

    for (const [id, rt] of this.runtimes) {
      if (!activeIds.has(id)) {
        rt.ws.close();
        this.runtimes.delete(id);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const rt of this.runtimes.values()) rt.ws.close();
    this.runtimes.clear();
    this.chatQueues.clear();
  }

  /** Enrich a connector view with live WS/pairing/timestamp state (never leaking secrets). */
  enrichConnector(conn: AssistantConnectorConfig): AssistantConnectorConfig {
    if (conn.kind !== "feishu") return conn;
    const secret = this.getFeishuSecret(conn.id);
    const isLongConnConnector = Boolean(secret) || Boolean(conn.endpoint?.startsWith("feishu://"));
    if (!isLongConnConnector) return conn;
    const rt = this.runtimes.get(conn.id);
    const region = secret?.region ?? conn.region ?? (conn.endpoint?.startsWith("feishu://lark/") ? "lark" : "feishu");

    if (!conn.enabled) {
      return { ...conn, region, ownerPaired: Boolean(secret?.ownerOpenId), ...(secret?.botName ? { botName: secret.botName } : {}), liveState: "paused" };
    }
    if (!secret || !secret.appId || !secret.appSecret) {
      return {
        ...conn, region, ownerPaired: false, liveState: "needs_credentials",
        liveError: "尚未保存飞书应用密钥（App Secret），请重新扫码或手动填入凭证后即可双向收发。",
      };
    }
    const ownerPaired = Boolean(secret.ownerOpenId);
    const botName = rt?.botName || secret.botName || conn.botName;
    let liveState: AssistantConnectorLiveState = rt?.wsState ?? "connecting";
    if (liveState === "connected" && !ownerPaired) liveState = "needs_pairing";
    return {
      ...conn, region, ...(botName ? { botName } : {}), ownerPaired,
      ...(!ownerPaired && rt?.pairingCode ? { pairingCode: rt.pairingCode } : {}), liveState,
      ...(rt?.wsError ? { liveError: rt.wsError } : {}),
      ...(rt?.lastInboundAt !== undefined ? { lastInboundAt: rt.lastInboundAt } : {}),
      ...(rt?.lastOutboundAt !== undefined ? { lastOutboundAt: rt.lastOutboundAt } : {}),
    };
  }

  /** Perform a real credential & connection check for a Feishu connector (used by /connectors/test). */
  async testConnector(connectorId: string): Promise<AssistantConnectorTestResult> {
    const testedAt = this.now();
    const secret = this.getFeishuSecret(connectorId);
    if (!secret || !secret.appId || !secret.appSecret) {
      return {
        ok: false,
        testedAt,
        message: "缺少飞书 App Secret，旧版扫码未保存密钥；请重新扫码或在手动模式下填入 App ID 和 App Secret。",
      };
    }
    const api = new FeishuApiClient({
      appId: secret.appId,
      appSecret: secret.appSecret,
      region: secret.region,
      baseUrlOverride: this.deps.baseUrlOverride,
      fetchImpl: this.deps.fetchImpl,
      now: this.now,
    });
    try {
      const info = await api.getBotInfo();
      const rt = this.runtimes.get(connectorId);
      const name = info.appName || secret.botName || secret.appId;
      if (rt) {
        if (info.openId) rt.botOpenId = info.openId;
        if (info.appName) rt.botName = info.appName;
      }
      if (!secret.ownerOpenId) {
        const code = rt?.pairingCode ?? generatePairingCode();
        if (rt && !rt.pairingCode) rt.pairingCode = code;
        return {
          ok: true,
          testedAt,
          message: `飞书机器人「${name}」鉴权通过；请在飞书私聊发送配对码 ${code} 完成绑定。`,
        };
      }
      const wsLabel =
        rt?.wsState === "connected"
          ? "长连接在线，可直接私聊或群内 @ 机器人"
          : rt?.wsState === "failed"
            ? `长连接异常（${rt.wsError || "请检查飞书后台事件订阅是否开启长连接"}）`
            : "凭证正常，长连接正在建立中";
      return {
        ok: rt?.wsState !== "failed",
        testedAt,
        message: `飞书机器人「${name}」· ${wsLabel}`,
      };
    } catch (err) {
      return {
        ok: false,
        testedAt,
        message: (err as Error).message || "飞书机器人凭证验证失败",
      };
    }
  }

  /** Verify manual App ID + App Secret before persisting a new/updated Feishu connector. */
  async verifyManualCredentials(
    appIdRaw: string,
    appSecretRaw: string,
    region: FeishuRegion,
  ): Promise<FeishuBotInfo> {
    const appId = appIdRaw.trim();
    const appSecret = appSecretRaw.trim();
    if (!FEISHU_APP_ID_RE.test(appId)) {
      throw new Error("App ID 格式无效，应以 cli_ 开头并包含 16 位十六进制字符");
    }
    if (!appSecret || appSecret.length < 8 || appSecret.length > 256 || /\s/.test(appSecret)) {
      throw new Error("App Secret 格式无效");
    }
    const api = new FeishuApiClient({
      appId,
      appSecret,
      region,
      baseUrlOverride: this.deps.baseUrlOverride,
      fetchImpl: this.deps.fetchImpl,
      now: this.now,
    });
    return api.getBotInfo();
  }

  /** Push a proactive text summary to all connected paired Feishu connectors. */
  async sendProactiveToOwners(text: string): Promise<number> {
    const clean = text.trim();
    if (!clean) return 0;
    let sent = 0;
    for (const rt of this.runtimes.values()) {
      if (!rt.secret.ownerOpenId || rt.wsState === "failed") continue;
      try {
        for (const chunk of splitFeishuReplyChunks(clean)) {
          await rt.api.sendTextMessage("open_id", rt.secret.ownerOpenId, chunk);
        }
        rt.lastOutboundAt = this.now();
        sent += 1;
      } catch (err) {
        this.deps.onEvent?.("warn", "feishu proactive push failed", {
          connectorId: rt.connectorId,
          error: (err as Error).message,
        });
      }
    }
    return sent;
  }

  /** Executes a strictly read-only personal user-identity query (chats/messages/contacts) via sealed OAuth token. */
  async queryUserReadOnly(opts: FeishuUserReadOnlyQueryInput & { connectorId?: string }): Promise<FeishuUserReadOnlyQueryResult> {
    const cid = opts.connectorId?.trim() || [...this.runtimes.keys()][0] || this.deps.resolveFallbackUserOAuthConnectorId?.() || "";
    const tokenInfo = cid && this.deps.getUserAccessToken ? await this.deps.getUserAccessToken(cid) : null;
    return executeFeishuUserReadOnlyQuery({ tokenInfo, input: opts, fetchImpl: this.deps.fetchImpl });
  }

  /** Sends a personal user-identity DM/group message ONLY after explicit fail-closed human confirmation & read_write scope. */
  async sendUserMessageWithGuard(opts: {
    connectorId?: string;
    receiveIdType: "open_id" | "chat_id";
    receiveId: string;
    text: string;
    humanConfirmed: boolean;
  }): Promise<FeishuUserSendResult> {
    if (opts.humanConfirmed !== true) {
      return executeFeishuUserSendWithGuard({ ...opts, tokenInfo: null, humanConfirmed: false });
    }
    const cid = opts.connectorId?.trim() || [...this.runtimes.keys()][0] || this.deps.resolveFallbackUserOAuthConnectorId?.() || "";
    const tokenInfo = cid && this.deps.getUserAccessToken ? await this.deps.getUserAccessToken(cid) : null;
    return executeFeishuUserSendWithGuard({ ...opts, tokenInfo, fetchImpl: this.deps.fetchImpl });
  }

  /** Sends an outbound message via an active Feishu runtime (used by SingleOutboundGateway). */
  async sendOutbound(opts: {
    text: string;
    threadId?: string;
    replyToMessageId?: string;
    chatType?: "dm" | "group" | "thread" | "system";
    connectorId?: string;
    identity?: "bot" | "user";
    humanConfirmed?: boolean;
  }): Promise<{ ok: boolean; externalMessageId?: string; sentChunks: number; totalChunks: number; requiresConfirmation?: boolean; error?: string }> {
    const clean = opts.text.trim();
    if (!clean) return { ok: false, sentChunks: 0, totalChunks: 0, error: "empty_text" };
    if (opts.identity === "user") {
      if (opts.humanConfirmed !== true) return { ok: false, sentChunks: 0, totalChunks: 0, requiresConfirmation: true, error: "human_confirmation_required" };
      const target = opts.threadId?.trim() ?? "";
      const idType: "open_id" | "chat_id" = opts.chatType === "group" || target.startsWith("oc_") ? "chat_id" : "open_id";
      const res = await this.sendUserMessageWithGuard({ connectorId: opts.connectorId, receiveIdType: idType, receiveId: target, text: clean, humanConfirmed: true });
      return { ok: res.ok, sentChunks: res.ok ? 1 : 0, totalChunks: 1, ...(res.externalMessageId ? { externalMessageId: res.externalMessageId } : {}), ...(res.requiresConfirmation ? { requiresConfirmation: true } : {}), ...(res.errorCode ? { error: res.errorCode } : {}) };
    }
    const candidates = opts.connectorId
      ? [this.runtimes.get(opts.connectorId)].filter((rt): rt is ManagedFeishuRuntime => Boolean(rt))
      : [...this.runtimes.values()].filter((rt) => rt.wsState !== "failed");
    const rt = candidates[0];
    if (!rt) return { ok: false, sentChunks: 0, totalChunks: 0, error: "feishu_not_connected" };
    const isColleagueOrGroup = Boolean(opts.threadId && (opts.chatType === "group" || opts.threadId.startsWith("oc_") || (opts.threadId.startsWith("ou_") && opts.threadId !== rt.secret.ownerOpenId)));
    if (isColleagueOrGroup && opts.humanConfirmed === false) {
      return { ok: false, sentChunks: 0, totalChunks: 0, requiresConfirmation: true, error: "human_confirmation_required" };
    }
    const chunks = splitFeishuReplyChunks(clean);
    let firstId = "";
    let sentChunks = 0;
    try {
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!;
        let id = "";
        if (i === 0 && opts.replyToMessageId) id = await rt.api.replyTextMessage(opts.replyToMessageId, chunk);
        else if (opts.threadId && (opts.chatType === "group" || opts.threadId.startsWith("oc_"))) id = await rt.api.sendTextMessage("chat_id", opts.threadId, chunk);
        else if (opts.threadId && opts.threadId.startsWith("ou_")) id = await rt.api.sendTextMessage("open_id", opts.threadId, chunk);
        else if (rt.secret.ownerOpenId) id = await rt.api.sendTextMessage("open_id", rt.secret.ownerOpenId, chunk);
        else return { ok: false, sentChunks, totalChunks: chunks.length, ...(firstId ? { externalMessageId: firstId } : {}), error: "feishu_owner_not_paired" };
        if (i === 0) firstId = id;
        sentChunks += 1;
      }
      rt.lastOutboundAt = this.now();
      this.deps.onStateChanged?.();
      return { ok: true, sentChunks, totalChunks: chunks.length, ...(firstId ? { externalMessageId: firstId } : {}) };
    } catch (err) {
      if (sentChunks > 0) { rt.lastOutboundAt = this.now(); this.deps.onStateChanged?.(); }
      return { ok: false, sentChunks, totalChunks: chunks.length, ...(firstId ? { externalMessageId: firstId } : {}), error: (err as Error).message || "feishu_send_failed" };
    }
  }

  private startRuntime(connectorId: string, secret: FeishuConnectorSecret, sendWelcome: boolean): void {
    const api = new FeishuApiClient({
      appId: secret.appId,
      appSecret: secret.appSecret,
      region: secret.region,
      baseUrlOverride: this.deps.baseUrlOverride,
      fetchImpl: this.deps.fetchImpl,
      now: this.now,
    });

    const rt: ManagedFeishuRuntime = {
      connectorId,
      secretFingerprint: `${secret.region}:${secret.appId}:${secret.appSecret}:${secret.ownerOpenId ?? ""}`,
      secret: { ...secret },
      api,
      ws: null as unknown as FeishuWsClient,
      wsState: "connecting",
      botOpenId: secret.botOpenId ?? "",
      botName: secret.botName ?? "",
      pairingCode: secret.ownerOpenId ? undefined : generatePairingCode(),
      welcomedOwner: !sendWelcome,
    };

    rt.ws = new FeishuWsClient({
      api,
      webSocketFactory: this.deps.webSocketFactory,
      reconnectBaseMs: this.deps.reconnectBaseMs,
      onLog: (msg) => this.deps.onEvent?.("info", msg, { connectorId }),
      onStateChange: (state, err) => {
        if (this.runtimes.get(connectorId) !== rt) return;
        rt.wsState = state;
        rt.wsError = err;
        this.deps.onStateChanged?.();
        this.deps.onEvent?.(state === "failed" ? "warn" : "info", `feishu ws ${state}`, {
          connectorId,
          appId: secret.appId,
          ...(err ? { error: err } : {}),
        });
        if (state === "connected") {
          void this.onRuntimeConnected(rt);
        }
      },
      onEvent: (eventType, payload) => this.handleFeishuEvent(rt, eventType, payload),
    });

    this.runtimes.set(connectorId, rt);
    rt.ws.start();
  }

  private async onRuntimeConnected(rt: ManagedFeishuRuntime): Promise<void> {
    try {
      const info = await rt.api.getBotInfo();
      if (this.runtimes.get(rt.connectorId) !== rt) return;
      let changed = false;
      if (info.openId && info.openId !== rt.botOpenId) {
        rt.botOpenId = info.openId;
        rt.secret.botOpenId = info.openId;
        changed = true;
      }
      if (info.appName && info.appName !== rt.botName) {
        rt.botName = info.appName;
        rt.secret.botName = info.appName;
        changed = true;
      }
      if (changed) {
        this.deps.saveSecret(rt.connectorId, rt.secret, "feishu-bridge");
        this.deps.onMetadataUpdated?.(rt.connectorId, {
          botName: rt.botName || undefined,
          ownerPaired: Boolean(rt.secret.ownerOpenId),
          region: rt.secret.region,
        });
        this.deps.onStateChanged?.();
      }
    } catch {
      // Non-fatal: bot info can be retried on next check.
    }

    // After QR provisioning completes with ownerOpenId, proactively greet the owner once in Feishu
    // so the conversation appears immediately and proves bidirectional delivery works.
    if (!rt.welcomedOwner && rt.secret.ownerOpenId) {
      rt.welcomedOwner = true;
      try {
        await rt.api.sendTextMessage("open_id", rt.secret.ownerOpenId, "已连上！我是你的 Herdr Pocket 私人助理，以后直接在飞书给我发消息就能聊。");
        rt.lastOutboundAt = this.now();
        this.deps.onStateChanged?.();
      } catch (err) {
        this.deps.onEvent?.("warn", "feishu welcome message failed", { connectorId: rt.connectorId, error: (err as Error).message });
      }
    }
  }

  /** Visible for deterministic tests: handles one decoded Feishu event without requiring a live socket. */
  async handleFeishuEvent(
    rtOrId: ManagedFeishuRuntime | string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const rt = typeof rtOrId === "string" ? this.runtimes.get(rtOrId) : rtOrId;
    if (!rt) return;
    if (eventType !== "im.message.receive_v1") return;

    const sender = (payload.sender && typeof payload.sender === "object"
      ? payload.sender
      : {}) as { sender_type?: string; sender_id?: { open_id?: string } };
    if (sender.sender_type && sender.sender_type !== "user") return;

    const senderOpenId = typeof sender.sender_id?.open_id === "string" ? sender.sender_id.open_id.trim() : "";
    const msg = (payload.message && typeof payload.message === "object"
      ? payload.message
      : {}) as {
      message_id?: string;
      chat_id?: string;
      chat_type?: string;
      message_type?: string;
      content?: string;
      mentions?: Array<{ key?: string; id?: { open_id?: string } }>;
    };
    const messageId = typeof msg.message_id === "string" ? msg.message_id.trim() : "";
    const chatId = typeof msg.chat_id === "string" ? msg.chat_id.trim() : "";
    const chatType = typeof msg.chat_type === "string" ? msg.chat_type : "p2p";
    const msgType = typeof msg.message_type === "string" ? msg.message_type : "text";
    const rawContent = typeof msg.content === "string" ? msg.content : "";
    if (!senderOpenId || !messageId || !chatId) return;

    // Deduplicate message_id (Feishu retries if ACK arrives late or socket drops).
    const dedupKey = `${rt.connectorId}:${messageId}`;
    if (this.seenMessageIds.has(dedupKey)) return;
    this.seenMessageIds.set(dedupKey, this.now());
    while (this.seenMessageIds.size > FEISHU_MAX_SEEN_MESSAGES) {
      const oldest = this.seenMessageIds.keys().next().value;
      if (oldest) this.seenMessageIds.delete(oldest);
      else break;
    }

    const isGroup = chatType !== "p2p";
    const { text, mentionedBot } = parseFeishuMessageText(msgType, rawContent, rt.botOpenId, msg.mentions);
    if (isGroup && !mentionedBot) return;

    // Manual setup pairing flow: bind ownerOpenId on first matching pairing code DM.
    if (!rt.secret.ownerOpenId) {
      if (!isGroup && text && rt.pairingCode && normalizePairingCandidate(text) === rt.pairingCode) {
        rt.secret.ownerOpenId = senderOpenId;
        rt.secretFingerprint = `${rt.secret.region}:${rt.secret.appId}:${rt.secret.appSecret}:${senderOpenId}`;
        rt.pairingCode = undefined;
        rt.lastInboundAt = this.now();
        this.deps.saveSecret(rt.connectorId, rt.secret, "feishu-pairing");
        this.deps.onMetadataUpdated?.(rt.connectorId, { ownerPaired: true, region: rt.secret.region });
        this.deps.onStateChanged?.();
        await rt.api.replyTextMessage(
          messageId,
          "配对成功！我是你的 Herdr Pocket 私人助理，以后直接在飞书给我发消息就能聊。",
        );
        rt.lastOutboundAt = this.now();
        this.deps.onEvent?.("info", "feishu owner paired", { connectorId: rt.connectorId });
        return;
      }
      if (!isGroup) {
        await this.sendRateLimitedNotice(rt, messageId, `pair:${rt.connectorId}:${senderOpenId}`, "还没有完成主人配对，请在 Herdr Pocket「连接 → 飞书」里复制配对码发给我即可绑定。");
      }
      return;
    }

    // Authorization check: only owner (and explicit allowedOpenIds) may talk to the personal assistant.
    const allowed = senderOpenId === rt.secret.ownerOpenId || Boolean(rt.secret.allowedOpenIds?.includes(senderOpenId));
    if (!allowed) {
      if (!isGroup) await this.sendRateLimitedNotice(rt, messageId, `unauth:${rt.connectorId}:${senderOpenId}`, "当前仅对已绑定的主人开放对话权限。");
      return;
    }

    rt.lastInboundAt = this.now();
    if (text === null) {
      await rt.api.replyTextMessage(messageId, "暂时还读不了这种附件格式，直接发文字给我吧。");
      rt.lastOutboundAt = this.now();
      return;
    }
    if (!text) return;

    // Dispatch asynchronously so the WS frame immediately ACKs `{ code: 200 }` within milliseconds
    // (Feishu retries if an event handler takes > 3s!).
    this.enqueueChatTurn(rt, { messageId, chatId, senderOpenId, isGroup, text });
  }

  private async sendRateLimitedNotice(
    rt: ManagedFeishuRuntime,
    messageId: string,
    key: string,
    text: string,
  ): Promise<void> {
    const now = this.now();
    const prev = this.noticeCooldowns.get(key) ?? 0;
    if (now - prev < FEISHU_NOTICE_COOLDOWN_MS) return;
    this.noticeCooldowns.set(key, now);
    try {
      await rt.api.replyTextMessage(messageId, text);
      rt.lastOutboundAt = this.now();
    } catch {
      // Ignore transient reply errors for notices.
    }
  }

  private async acquireSlot(): Promise<boolean> {
    if (this.activeInbound < FEISHU_MAX_CONCURRENT_INBOUND) {
      this.activeInbound += 1;
      return true;
    }
    if (this.queuedInbound >= FEISHU_MAX_QUEUED_INBOUND) {
      return false;
    }
    this.queuedInbound += 1;
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.queuedInbound -= 1;
    this.activeInbound += 1;
    return true;
  }

  private releaseSlot(): void {
    this.activeInbound = Math.max(0, this.activeInbound - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  private enqueueChatTurn(
    rt: ManagedFeishuRuntime,
    turn: { messageId: string; chatId: string; senderOpenId: string; isGroup: boolean; text: string },
  ): void {
    const queueKey = `${rt.connectorId}:${turn.chatId}`;
    const prev = this.chatQueues.get(queueKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.closed) return;
        const acquired = await this.acquireSlot();
        if (!acquired) {
          await rt.api.replyTextMessage(turn.messageId, "现在同时处理的消息太多了，稍等几秒再发给我试试。").catch(() => {});
          return;
        }
        let reactionId = "";
        try {
          reactionId = await rt.api.addReaction(turn.messageId, FEISHU_THINKING_EMOJI);
          const channelLabel = rt.secret.region === "lark" ? "Lark" : "飞书";
          const replyText = await this.deps.askAssistant({
            connectorId: rt.connectorId,
            region: rt.secret.region,
            channelLabel,
            senderOpenId: turn.senderOpenId,
            isOwner: Boolean(rt.secret.ownerOpenId && turn.senderOpenId === rt.secret.ownerOpenId),
            chatId: turn.chatId,
            messageId: turn.messageId,
            isGroup: turn.isGroup,
            text: turn.text,
            origin: {
              channel: "feishu",
              chatType: turn.isGroup ? "group" : "dm",
              senderId: turn.senderOpenId,
              threadId: turn.chatId,
              externalMessageId: turn.messageId,
              connectorId: rt.connectorId,
              channelLabel,
              direction: "inbound",
            },
          });
          const chunks = splitFeishuReplyChunks(replyText || "收到，但这次没生成可显示的回复。");
          for (let i = 0; i < chunks.length; i += 1) {
            if (i === 0) await rt.api.replyTextMessage(turn.messageId, chunks[i]!);
            else await rt.api.sendTextMessage("chat_id", turn.chatId, chunks[i]!);
          }
          rt.lastOutboundAt = this.now();
          this.deps.onStateChanged?.();
          this.deps.onEvent?.("info", "feishu turn replied", {
            connectorId: rt.connectorId,
            chatId: turn.chatId,
            chunks: chunks.length,
          });
        } catch (err) {
          this.deps.onEvent?.("error", "feishu turn failed", {
            connectorId: rt.connectorId,
            error: (err as Error).message,
          });
          await rt.api
            .replyTextMessage(turn.messageId, "消息收到了，但助理暂时没能回复，请稍后再试。")
            .catch(() => {});
        } finally {
          if (reactionId) void rt.api.deleteReaction(turn.messageId, reactionId);
          this.releaseSlot();
        }
      })
      .finally(() => {
        if (this.chatQueues.get(queueKey) === next) {
          this.chatQueues.delete(queueKey);
        }
      });
    this.chatQueues.set(queueKey, next);
  }
}
