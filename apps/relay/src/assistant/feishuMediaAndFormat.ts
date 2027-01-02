/**
 * Bounded Feishu / Lark media transport, plain-text Markdown formatter, and explicit
 * interactive card callback (`card.action.trigger`) router.
 *
 * Extracted out of `feishuBridge.ts` and `feishuScenario.ts` to obey the <= 800-line
 * single-file cap while closing the Feishu multimodal, formatting, and callback gaps.
 */
import { randomUUID } from "node:crypto";
import type { SocialPhoneMessageAttachment } from "@herdr-pocket/protocol";
import { FeishuApiError, type FeishuReplyMessageResult } from "./feishuWireCodec.ts";

/** Hard ceiling for downloading an inbound Feishu image into model memory (8 MiB). */
export const FEISHU_MAX_INBOUND_IMAGE_BYTES = 8 * 1024 * 1024;
/** Maximum inbound images hydrated into a single Feishu assistant turn. */
export const FEISHU_MAX_INBOUND_IMAGES_PER_TURN = 4;
/** Hard ceiling for uploading an outbound image to Feishu `/open-apis/im/v1/images` (10 MiB, Feishu API limit). */
export const FEISHU_MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
/** Network timeout for Feishu binary media upload/download calls. */
export const FEISHU_MEDIA_TIMEOUT_MS = 20_000;

export const FEISHU_ALLOWED_IMAGE_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

export interface FeishuMediaClientContext {
  readonly baseUrl: string;
  readonly fetchImpl: typeof fetch;
  getTenantAccessToken(forceRefresh?: boolean): Promise<string>;
  clearCachedToken(): void;
  authedJson<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
    retried?: boolean,
  ): Promise<T>;
}

export interface FeishuDownloadedResource {
  readonly ok: true;
  readonly mimeType: string;
  readonly data: string;
  readonly sizeBytes: number;
}

export interface FeishuDownloadFailure {
  readonly ok: false;
  readonly errorCode: string;
  readonly message: string;
}

export type FeishuDownloadResult = FeishuDownloadedResource | FeishuDownloadFailure;

export interface FeishuInboundImageBlock {
  readonly mimeType: string;
  readonly data: string;
  readonly fileKey: string;
  readonly sizeBytes: number;
}

export interface FeishuCardActionEventSummary {
  readonly eventType: "card.action.trigger";
  readonly operatorOpenId?: string;
  readonly messageId?: string;
  readonly chatId?: string;
  readonly actionTag?: string;
  readonly actionValue?: Record<string, unknown>;
  readonly triggerTime?: string;
}

export interface FeishuCardActionResponse {
  readonly toast: {
    readonly type: "info" | "success" | "warning" | "error";
    readonly content: string;
  };
}

function normalizeImageMime(raw: string | null | undefined, bytes?: Buffer): string | null {
  const clean = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (clean === "image/jpg") return "image/jpeg";
  if (FEISHU_ALLOWED_IMAGE_MIMES.has(clean)) return clean;
  if (bytes && bytes.byteLength >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
    if (bytes.byteLength >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
      return "image/webp";
    }
  }
  return null;
}

async function readBoundedResponseBuffer(res: Response, maxBytes: number): Promise<{ ok: true; buf: Buffer } | { ok: false; errorCode: string; message: string }> {
  const declaredLen = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return { ok: false, errorCode: "resource_too_large", message: `飞书媒体体积超过上限 (${maxBytes}B)` };
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      return { ok: false, errorCode: "resource_too_large", message: `飞书媒体体积超过上限 (${maxBytes}B)` };
    }
    return { ok: true, buf: Buffer.from(ab) };
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, errorCode: "resource_too_large", message: `飞书媒体体积超过上限 (${maxBytes}B)` };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
  return { ok: true, buf: Buffer.concat(chunks, total) };
}

/** Downloads an inbound Feishu message resource (`image` or `file`) with strict size & MIME guards. */
export async function downloadFeishuMessageResource(
  ctx: FeishuMediaClientContext,
  messageId: string,
  fileKey: string,
  type: "image" | "file" = "image",
  opts?: { maxBytes?: number; retried?: boolean },
): Promise<FeishuDownloadResult> {
  const mid = messageId.trim();
  const key = fileKey.trim();
  if (!mid || !key) {
    return { ok: false, errorCode: "bad_request", message: "缺少 messageId 或 fileKey" };
  }
  const maxBytes = Math.max(1024, Math.min(FEISHU_MAX_INBOUND_IMAGE_BYTES, opts?.maxBytes ?? FEISHU_MAX_INBOUND_IMAGE_BYTES));
  const retried = opts?.retried === true;
  try {
    const token = await ctx.getTenantAccessToken(retried);
    const url = `${ctx.baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(mid)}/resources/${encodeURIComponent(key)}?type=${encodeURIComponent(type)}`;
    const res = await ctx.fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(FEISHU_MEDIA_TIMEOUT_MS),
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (!res.ok || contentType.toLowerCase().includes("application/json")) {
      const json = (await res.json().catch(() => null)) as { code?: number; msg?: string } | null;
      if (!retried && json && (json.code === 99991663 || json.code === 99991664)) {
        ctx.clearCachedToken();
        return downloadFeishuMessageResource(ctx, mid, key, type, { maxBytes, retried: true });
      }
      return {
        ok: false,
        errorCode: `feishu_${json?.code ?? res.status}`,
        message: json?.msg ? `飞书资源下载失败：${json.msg}` : `飞书资源下载失败 (HTTP ${res.status})`,
      };
    }
    const read = await readBoundedResponseBuffer(res, maxBytes);
    if (!read.ok) return read;
    if (read.buf.byteLength === 0) {
      return { ok: false, errorCode: "empty_resource", message: "飞书返回的媒体内容为空" };
    }
    if (type === "image") {
      const mimeType = normalizeImageMime(contentType, read.buf);
      if (!mimeType) {
        return { ok: false, errorCode: "unsupported_mime", message: `不支持的飞书图片类型：${contentType || "unknown"}` };
      }
      return { ok: true, mimeType, data: read.buf.toString("base64"), sizeBytes: read.buf.byteLength };
    }
    const cleanMime = contentType.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
    return { ok: true, mimeType: cleanMime, data: read.buf.toString("base64"), sizeBytes: read.buf.byteLength };
  } catch (err) {
    return { ok: false, errorCode: "network_error", message: err instanceof Error ? err.message : String(err) };
  }
}

/** Downloads up to `FEISHU_MAX_INBOUND_IMAGES_PER_TURN` inbound Feishu images for multimodal model vision. */
export async function resolveFeishuInboundImages(
  api: {
    downloadMessageResource?: (
      messageId: string,
      fileKey: string,
      type?: "image" | "file",
    ) => Promise<FeishuDownloadResult>;
  },
  messageId: string,
  attachments: readonly SocialPhoneMessageAttachment[] | undefined,
): Promise<{ images: FeishuInboundImageBlock[]; failedCount: number }> {
  if (!attachments?.length || typeof api.downloadMessageResource !== "function") {
    return { images: [], failedCount: 0 };
  }
  const imageAtts = attachments
    .filter((a) => a.kind === "image" && typeof a.fileKey === "string" && a.fileKey.trim().length > 0)
    .slice(0, FEISHU_MAX_INBOUND_IMAGES_PER_TURN);
  if (imageAtts.length === 0) return { images: [], failedCount: 0 };
  const images: FeishuInboundImageBlock[] = [];
  let failedCount = 0;
  for (const att of imageAtts) {
    const fileKey = att.fileKey!.trim();
    const res = await api.downloadMessageResource(messageId, fileKey, "image");
    if (res.ok) {
      images.push({ mimeType: res.mimeType, data: res.data, fileKey, sizeBytes: res.sizeBytes });
    } else {
      failedCount += 1;
    }
  }
  return { images, failedCount };
}

/** Uploads binary image bytes to Feishu `/open-apis/im/v1/images` and returns the verified `image_key`. */
export async function uploadFeishuImage(
  ctx: FeishuMediaClientContext,
  bytes: Buffer | Uint8Array,
  mimeType: string,
  fileName?: string,
  retried = false,
): Promise<string> {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.byteLength === 0) throw new FeishuApiError("飞书图片上传失败：图片内容为空", 400);
  if (buf.byteLength > FEISHU_MAX_OUTBOUND_IMAGE_BYTES) {
    throw new FeishuApiError(`飞书图片上传失败：超过 ${FEISHU_MAX_OUTBOUND_IMAGE_BYTES} 字节上限`, 413);
  }
  const normMime = normalizeImageMime(mimeType, buf);
  if (!normMime) throw new FeishuApiError(`飞书图片上传失败：不支持的图片格式 ${mimeType}`, 415);
  const ext = normMime === "image/png" ? "png" : normMime === "image/webp" ? "webp" : normMime === "image/gif" ? "gif" : "jpg";
  const safeName = (fileName?.trim() || `image.${ext}`).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);

  const token = await ctx.getTenantAccessToken(retried);
  const form = new FormData();
  form.append("image_type", "message");
  form.append("image", new Blob([new Uint8Array(buf)], { type: normMime }), safeName);

  const res = await ctx.fetchImpl(`${ctx.baseUrl}/open-apis/im/v1/images`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    body: form,
    signal: AbortSignal.timeout(FEISHU_MEDIA_TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => null)) as { code?: number; msg?: string; data?: { image_key?: string } } | null;
  if (!retried && json && (json.code === 99991663 || json.code === 99991664)) {
    ctx.clearCachedToken();
    return uploadFeishuImage(ctx, buf, normMime, safeName, true);
  }
  const imageKey = typeof json?.data?.image_key === "string" ? json.data.image_key.trim() : "";
  if (!res.ok || !json || (json.code !== undefined && json.code !== 0) || !imageKey) {
    const msg = json?.msg ? `${json.msg} (code=${json.code ?? res.status})` : `HTTP ${res.status}`;
    throw new FeishuApiError(`飞书图片上传失败：${msg}`, res.status, typeof json?.code === "number" ? json.code : undefined);
  }
  return imageKey;
}

/** Sends a verified image message (`msg_type: "image"`) to a Feishu `open_id` or `chat_id`. */
export async function sendFeishuImageMessage(
  ctx: FeishuMediaClientContext,
  receiveIdType: "open_id" | "chat_id",
  receiveId: string,
  imageKey: string,
  opts?: { uuid?: string },
): Promise<string> {
  const res = await ctx.authedJson<{ data?: { message_id?: string } }>(
    "POST",
    `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
    {
      receive_id: receiveId,
      msg_type: "image",
      content: JSON.stringify({ image_key: imageKey }),
      uuid: opts?.uuid || randomUUID(),
    },
  );
  return typeof res.data?.message_id === "string" ? res.data.message_id.trim() : "";
}

/** Replies with a verified image message (`msg_type: "image"`) pinned to `messageId` (and optional thread). */
export async function replyFeishuImageMessage(
  ctx: FeishuMediaClientContext,
  messageId: string,
  imageKey: string,
  opts?: { replyInThread?: boolean; uuid?: string },
): Promise<FeishuReplyMessageResult> {
  const res = await ctx.authedJson<{ data?: { message_id?: string; thread_id?: string } }>(
    "POST",
    `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
    {
      msg_type: "image",
      content: JSON.stringify({ image_key: imageKey }),
      ...(opts?.replyInThread === true ? { reply_in_thread: true } : {}),
      uuid: opts?.uuid || randomUUID(),
    },
  );
  const outMessageId = typeof res.data?.message_id === "string" ? res.data.message_id.trim() : "";
  const outThreadId = typeof res.data?.thread_id === "string" && res.data.thread_id.trim() ? res.data.thread_id.trim() : undefined;
  return { messageId: outMessageId, ...(outThreadId ? { threadId: outThreadId } : {}) };
}

export interface FeishuOutboundMediaItem {
  readonly kind: string;
  readonly mimeType?: string;
  readonly bytes?: Buffer | Uint8Array;
  readonly label?: string;
}

/** Uploads and sends verified Feishu image attachment(s) anchored to reply/chat/open_id. */
export async function deliverFeishuOutboundImages(opts: {
  api: {
    uploadImage: (bytes: Buffer | Uint8Array, mimeType: string, fileName?: string) => Promise<string>;
    sendImageMessage: (receiveIdType: "open_id" | "chat_id", receiveId: string, imageKey: string, o?: { uuid?: string }) => Promise<string>;
    replyImageMessage: (messageId: string, imageKey: string, o?: { replyInThread?: boolean; uuid?: string }) => Promise<FeishuReplyMessageResult>;
  };
  media: readonly FeishuOutboundMediaItem[];
  replyToMessageId?: string;
  replyInThread?: boolean;
  threadId?: string;
  chatType?: "dm" | "group" | "thread" | "system";
  ownerOpenId?: string;
  uuid?: string;
}): Promise<{ ok: boolean; externalMessageId?: string; externalThreadId?: string; sentCount: number; error?: string }> {
  const images = opts.media.filter((m) => m.kind === "image" && m.bytes && m.bytes.byteLength > 0);
  if (images.length === 0) return { ok: false, sentCount: 0, error: "feishu_media_bytes_missing" };
  let firstId = "";
  let firstThreadId: string | undefined;
  let sentCount = 0;
  for (let i = 0; i < images.length; i += 1) {
    const item = images[i]!;
    const imageKey = await opts.api.uploadImage(item.bytes!, item.mimeType || "image/png", item.label);
    const uuid = opts.uuid ? `${opts.uuid}_img${i}` : undefined;
    let id = "";
    if (opts.replyToMessageId) {
      const res = await opts.api.replyImageMessage(opts.replyToMessageId, imageKey, {
        ...(opts.replyInThread ? { replyInThread: true } : {}),
        ...(uuid ? { uuid } : {}),
      });
      id = res.messageId.trim();
      if (i === 0 && res.threadId) firstThreadId = res.threadId;
    } else if (opts.threadId && (opts.chatType === "group" || opts.threadId.startsWith("oc_"))) {
      id = await opts.api.sendImageMessage("chat_id", opts.threadId, imageKey, uuid ? { uuid } : undefined);
    } else if (opts.threadId && opts.threadId.startsWith("ou_")) {
      id = await opts.api.sendImageMessage("open_id", opts.threadId, imageKey, uuid ? { uuid } : undefined);
    } else if (opts.ownerOpenId) {
      id = await opts.api.sendImageMessage("open_id", opts.ownerOpenId, imageKey, uuid ? { uuid } : undefined);
    } else {
      return { ok: false, sentCount, ...(firstId ? { externalMessageId: firstId } : {}), error: "feishu_owner_not_paired" };
    }
    if (!id) {
      return { ok: false, sentCount, ...(firstId ? { externalMessageId: firstId } : {}), error: "feishu_missing_receipt_message_id" };
    }
    if (i === 0) firstId = id;
    sentCount += 1;
  }
  return { ok: true, sentCount, externalMessageId: firstId, ...(firstThreadId ? { externalThreadId: firstThreadId } : {}) };
}

// ---------------------------------------------------------------------------
// Clean Plain-Text Markdown Sanitizer for Feishu `msg_type: "text"`
// ---------------------------------------------------------------------------

const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;

function parseTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function formatMarkdownTables(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i]!;
    const next = lines[i + 1];
    if (cur.includes("|") && next !== undefined && TABLE_SEP_RE.test(next)) {
      const headers = parseTableCells(cur);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim().length > 0) {
        rows.push(parseTableCells(lines[i]!));
        i += 1;
      }
      if (rows.length === 0) {
        out.push(headers.filter(Boolean).join(" · "));
      } else {
        for (const row of rows) {
          const pairs = row
            .map((cell, idx) => {
              const h = headers[idx];
              if (!cell) return "";
              return h ? `${h}：${cell}` : cell;
            })
            .filter(Boolean);
          if (pairs.length > 0) out.push(`• ${pairs.join(" | ")}`);
        }
      }
      continue;
    }
    out.push(cur);
    i += 1;
  }
  return out;
}

/**
 * Formats LLM Markdown cleanly for Feishu plain-text chat (`msg_type: "text"`):
 * strips raw `**`/`__`/`~~`/fences/headings/pipes while preserving ordinary plain text verbatim.
 */
export function formatFeishuPlainText(raw: string): string {
  if (!raw) return "";
  const normalized = raw.replace(/\r\n?/g, "\n");
  // Fast path: skip if no common Markdown tokens appear at all.
  if (!/[`*_~#|\[\]]/.test(normalized)) return normalized;

  // Replace fenced code blocks first so inner code lines are preserved cleanly without raw fences.
  const codePlaceholders: string[] = [];
  let text = normalized.replace(/```[^\n`]*\n([\s\S]*?)```/g, (_m, body: string) => {
    const idx = codePlaceholders.length;
    const cleanBody = body.replace(/\n+$/, "");
    codePlaceholders.push(cleanBody);
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  const tableFormatted = formatMarkdownTables(text.split("\n")).join("\n");
  text = tableFormatted
    // Headings: `### Title` -> `【Title】`
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, "【$1】")
    // Blockquote prefix `> ` -> `「`? Keep clean single indent without raw `>`
    .replace(/^[ \t]*>[ \t]?/gm, "")
    // Unordered list bullets `- item` / `* item` -> `• item`
    .replace(/^[ \t]*[-*+][ \t]+/gm, "• ")
    // Markdown links `[label](https://...)` -> `label (https://...)` (or `label` when identical)
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) =>
      label.trim() === url.trim() ? url.trim() : `${label.trim()} (${url.trim()})`,
    )
    // Inline code `` `code` `` -> `code`
    .replace(/`([^`\n]+)`/g, "$1")
    // Bold `**text**` / `__text__`
    .replace(/\*\*([^\n*]+?)\*\*/g, "$1")
    .replace(/__([^\n_]+?)__/g, "$1")
    // Strikethrough `~~text~~`
    .replace(/~~([^\n~]+?)~~/g, "$1")
    // Collapse horizontal rules `---` / `***`
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, "")
    // Collapse excessive blank lines
    .replace(/\n{3,}/g, "\n\n");

  for (let i = 0; i < codePlaceholders.length; i += 1) {
    text = text.replace(`\u0000CODEBLOCK_${i}\u0000`, codePlaceholders[i]!);
  }
  return text.trim();
}

// ---------------------------------------------------------------------------
// Explicit `card.action.trigger` Decoder & Router (Zero Silent Drops)
// ---------------------------------------------------------------------------

/** Decodes a Feishu `card.action.trigger` callback payload into a sanitized structured summary. */
export function decodeFeishuCardActionEvent(payload: Record<string, unknown>): FeishuCardActionEventSummary {
  const operator = payload.operator && typeof payload.operator === "object" ? (payload.operator as Record<string, unknown>) : null;
  const context = payload.context && typeof payload.context === "object" ? (payload.context as Record<string, unknown>) : null;
  const action = payload.action && typeof payload.action === "object" ? (payload.action as Record<string, unknown>) : null;
  const operatorOpenId = typeof operator?.open_id === "string" && operator.open_id.trim() ? operator.open_id.trim() : undefined;
  const messageId = typeof context?.open_message_id === "string" && context.open_message_id.trim() ? context.open_message_id.trim() : undefined;
  const chatId = typeof context?.open_chat_id === "string" && context.open_chat_id.trim() ? context.open_chat_id.trim() : undefined;
  const actionTag = typeof action?.tag === "string" && action.tag.trim() ? action.tag.trim() : undefined;
  const actionValue =
    action?.value && typeof action.value === "object" && !Array.isArray(action.value)
      ? (action.value as Record<string, unknown>)
      : undefined;
  const triggerTime = typeof payload.trigger_time === "string" && payload.trigger_time.trim() ? payload.trigger_time.trim() : undefined;
  return {
    eventType: "card.action.trigger",
    ...(operatorOpenId ? { operatorOpenId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(chatId ? { chatId } : {}),
    ...(actionTag ? { actionTag } : {}),
    ...(actionValue ? { actionValue } : {}),
    ...(triggerTime ? { triggerTime } : {}),
  };
}

/** Handles `card.action.trigger` explicitly with structured logging, optional routing, and a clean Feishu toast ACK. */
export async function handleFeishuCardActionEvent(input: {
  connectorId: string;
  bindingId?: string;
  payload: Record<string, unknown>;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  onRouteAction?: (summary: FeishuCardActionEventSummary) => Promise<FeishuCardActionResponse | void> | FeishuCardActionResponse | void;
}): Promise<FeishuCardActionResponse> {
  const summary = decodeFeishuCardActionEvent(input.payload);
  const actionKind = typeof summary.actionValue?.action === "string"
    ? summary.actionValue.action
    : typeof summary.actionValue?.kind === "string"
      ? summary.actionValue.kind
      : summary.actionTag ?? "unknown";
  input.onEvent?.("info", `feishu card.action.trigger received (${actionKind})`, {
    connectorId: input.connectorId,
    ...(input.bindingId ? { bindingId: input.bindingId } : {}),
    ...(summary.chatId ? { chatId: summary.chatId } : {}),
    ...(summary.messageId ? { messageId: summary.messageId } : {}),
    ...(summary.operatorOpenId ? { operatorOpenId: summary.operatorOpenId } : {}),
    actionKind,
  });
  if (input.onRouteAction) {
    try {
      const routed = await input.onRouteAction(summary);
      if (routed) return routed;
    } catch (err) {
      input.onEvent?.("warn", "feishu card.action.trigger route failed", {
        connectorId: input.connectorId,
        actionKind,
        error: err instanceof Error ? err.message : String(err),
      });
      return { toast: { type: "warning", content: "操作处理遇到异常，请在 Atmamis 客户端核对。" } };
    }
  }
  return { toast: { type: "info", content: "已收到你的卡片操作。" } };
}
