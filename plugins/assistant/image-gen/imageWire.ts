import { crc32 } from "node:zlib";
import {
  MAX_IMAGE_MEDIA_BYTES, MIN_REDACT_SECRET_LEN, imageRoute, sniffRasterImageDimensions, sniffVerifiedRasterMime,
  type AssistantPluginContext, type AssistantPluginFetchInit, type AssistantPluginFetchResponse,
} from "../../../packages/protocol/src/public/plugin-sdk.ts";

export const IMAGE_REQUEST_TIMEOUT_MS = 45_000;
type Row = Record<string, unknown>;
type SourceImage = { bytes: Uint8Array; mimeType: string };
interface ImageJob {
  mode: "generate" | "edit";
  prompt: string;
  model?: string;
  size: string;
  aspectRatio?: string;
  style?: string;
  source?: SourceImage;
}

const obj = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const string = (v: unknown): string => typeof v === "string" ? v.trim() : "";
const mime = (v: unknown) => string(v).split(";")[0]!.trim().toLowerCase();
const badImage = () => new Error("未收到完整、有效的图片，请检查上游图片格式和模型能力");
function preventEcho(input: string | Buffer, secret: string) {
  if (secret.length >= MIN_REDACT_SECRET_LEN && (input.includes(secret) || input.includes(encodeURIComponent(secret)))) {
    throw new Error("已拦截上游返回的敏感信息");
  }
}
const dataUri = (src: SourceImage) => "data:" + src.mimeType + ";base64," + Buffer.from(src.bytes).toString("base64");

// Verify the file envelope as well as its magic. A truncated stream may contain
// plausible dimensions and a successful HTTP status. No unbounded inflate here.
function completePng(buf: Buffer) {
  let pixels = false;
  for (let offset = 8; offset <= buf.length - 12;) {
    const len = buf.readUInt32BE(offset);
    const tag = buf.toString("latin1", offset + 4, offset + 8);
    const end = offset + 8 + len;
    if (end > buf.length - 4 || (offset === 8 && (tag !== "IHDR" || len !== 13))) return false;
    if (crc32(buf.subarray(offset + 4, end)) !== buf.readUInt32BE(end)) return false;
    if (tag === "IDAT" && len > 0) pixels = true;
    if (tag === "IEND") return pixels && !len && end + 4 === buf.length;
    offset = end + 4;
  }
  return false;
}

function checkedImage(bytes: Uint8Array, declared: unknown, secret: string) {
  if (!bytes.byteLength || bytes.byteLength > MAX_IMAGE_MEDIA_BYTES) throw badImage();
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  preventEcho(buf, secret);
  const type = sniffVerifiedRasterMime(buf);
  const expected = mime(declared);
  if (!type || (expected && expected !== "application/octet-stream" && expected !== type)) throw badImage();
  const dims = sniffRasterImageDimensions(buf, type);
  if (!dims ||
      (type === "image/png" && !completePng(buf)) ||
      (type === "image/jpeg" && (buf.at(-2) !== 0xff || buf.at(-1) !== 0xd9 || buf.indexOf(Buffer.from([0xff, 0xda])) < 0)) ||
      (type === "image/webp" && buf.readUInt32LE(4) + 8 !== buf.byteLength) ||
      (type === "image/gif" && buf.at(-1) !== 0x3b)) throw badImage();
  return { bytes, mimeType: type, ...dims };
}

function decode(value: string, declared: unknown, secret: string) {
  const header = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(value);
  if (header && mime(declared) && mime(declared) !== mime(header[1])) throw badImage();
  const compact = value.slice(header?.[0].length ?? 0).replace(/\s+/g, "");
  if (!compact || compact.length > Math.ceil(MAX_IMAGE_MEDIA_BYTES / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) throw badImage();
  const buf = Buffer.from(compact, "base64");
  const canonical = buf.toString("base64");
  if (compact !== canonical && compact !== canonical.replace(/=+$/, "")) throw badImage();
  return checkedImage(buf, header?.[1] ?? declared, secret);
}

function rejectUnfinished(row: Row) {
  if (row.error || row.ok === false || row.success === false || obj(row.promptFeedback).blockReason ||
      /^(failed|error|cancelled|canceled|blocked|rejected|in_progress|queued|running|pending|incomplete)$/i.test(string(row.status))) {
    throw badImage();
  }
}

function imageBody(payload: Row) {
  rejectUnfinished(payload);
  const entry = obj(arr(payload.data)[0] ?? payload);
  rejectUnfinished(entry);
  const declared = entry.mime_type ?? entry.mimeType ?? payload.mimeType;
  const encoded = string(entry.b64_json) || string(entry.imageBase64) || string(entry.base64);
  if (encoded) return { encoded, declared };
  const source = string(entry.url);
  if (source) return { source, declared };
  for (const item of arr(payload.candidates)) {
    const cand = obj(item);
    const reason = cand.finishReason ?? cand.finish_reason;
    if (reason && reason !== "STOP") continue;
    for (const raw of arr(obj(cand.content).parts)) {
      const part = obj(raw);
      if (part.thought === true) continue;
      const img = obj(part.inlineData ?? part.inline_data);
      if (string(img.data)) return { encoded: string(img.data), declared: img.mimeType ?? img.mime_type };
    }
  }
  for (const raw of arr(payload.choices)) {
    const choice = obj(raw);
    if (choice.finish_reason && choice.finish_reason !== "stop") continue;
    const message = obj(choice.message);
    if (message.refusal) continue;
    // Only structured image fields are fetchable. Never follow a URL in model prose or Markdown.
    for (const parts of [arr(message.images), arr(message.content)]) {
      for (const rawPart of parts) {
        const part = obj(rawPart);
        if (part.type && !["image_url", "image", "output_image"].includes(String(part.type))) continue;
        const url = part.image_url ?? part.imageUrl;
        const source = string(url) || string(obj(url).url);
        if (source) return { source, declared: part.mime_type ?? part.mimeType };
        if (string(part.b64_json)) return { encoded: string(part.b64_json), declared: part.mime_type };
      }
    }
    const content = string(message.content);
    if (/^data:image\//i.test(content)) return { encoded: content };
  }
  throw badImage();
}

// Keep a bounded capability signal, never an echo. General validation errors
// (bad aspect ratio, file, prompt) are not evidence that a model lacks edits.
function unsupportedEdit(payload: unknown): boolean {
  const error = obj(payload).error;
  const code = string(obj(error).code);
  const detail = string(error) || string(obj(error).message);
  return /^(?:unsupported_edit|image_edits?_not_supported)$/.test(code) ||
    /(?:\b(?:image )?edits?\s+(?:(?:is|are) )?(?:not supported|unsupported)\b|\b(?:does not support|unsupported)\s+(?:image )?edits?\b|不支持(?:图像编辑|改图))/i.test(detail);
}

async function delivered(res: AssistantPluginFetchResponse, ctx: AssistantPluginContext, secret: string, editing: boolean) {
  if (!res.ok) {
    const inspect = editing && [400, 404, 422].includes(res.status);
    const reason = inspect ? await res.json().then(unsupportedEdit, () => false) : false;
    if (!inspect) await res.bytes().catch(() => undefined);
    throw new Error((reason ? "该模型不支持改图" : "图片请求未成功") + "（HTTP " + res.status + "），未自动重试");
  }
  if (mime(res.contentType).startsWith("image/")) return checkedImage(await res.bytes(), res.contentType, secret);
  const text = await res.text();
  preventEcho(text, secret);
  let payload: Row;
  try { payload = obj(JSON.parse(text)); } catch { throw badImage(); }
  const image = imageBody(payload);
  if (image.encoded) return decode(image.encoded, image.declared, secret);
  const url = image.source;
  if (!url) throw badImage();
  if (/^data:/i.test(url)) return decode(url, image.declared, secret);
  if (!/^https?:\/\//i.test(url)) throw badImage();
  preventEcho(url, secret);
  const download = await ctx.fetchSafe(url, { method: "GET", timeoutMs: IMAGE_REQUEST_TIMEOUT_MS });
  if (!download.ok) throw new Error("拉取生成图片失败（HTTP " + download.status + "）");
  const img = checkedImage(await download.bytes(), download.contentType, secret);
  if (mime(image.declared) && mime(image.declared) !== img.mimeType) throw badImage();
  return img;
}

async function multipart(fields: Record<string, string>, source: SourceImage) {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  const ext = source.mimeType.split("/")[1];
  data.set("image", new Blob([new Uint8Array(source.bytes)], { type: source.mimeType }), "input." + ext);
  // Use the platform's boundary encoder, then go through the same guarded, bounded transport as JSON.
  const encoded = new Response(data);
  return { contentType: encoded.headers.get("content-type")!, bytes: new Uint8Array(await encoded.arrayBuffer()) };
}

export async function callImageEndpoint(ctx: AssistantPluginContext, job: ImageJob) {
  const provider = string(ctx.getConfig("provider")) || "openai_compat";
  const base = string(ctx.getConfig("baseUrl"));
  const key = ctx.getSecret("apiKey")?.trim() ?? "";
  if (!base || !key) throw new Error("NEEDS_CONFIG: 图片服务尚未配置，请在插件中心使用密封表单");
  const model = job.model || string(ctx.getConfig("model"));
  const source = job.source && checkedImage(job.source.bytes, job.source.mimeType, key);
  const route = imageRoute(base, provider, model, job.mode === "edit" || (provider !== "custom_http" && Boolean(source)));
  const { prompt, size, style, aspectRatio } = job;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (route.kind === "native") headers["x-goog-api-key"] = key;
  else headers.authorization = "Bearer " + key;
  let body: AssistantPluginFetchInit["body"];
  switch (route.kind) {
    case "images": {
      const fields = { model: route.model, prompt, size };
      if (!source) { body = JSON.stringify(fields); break; }
      if (source.mimeType === "image/gif") throw new Error("该改图接口只支持 PNG、JPEG 或 WebP 图片");
      const form = await multipart(fields, source);
      headers["content-type"] = form.contentType;
      body = form.bytes;
      break;
    }
    case "chat": {
      const content: Row[] = [{ type: "text", text: prompt }];
      if (source) content.push({ type: "image_url", image_url: { url: dataUri(source) } });
      body = JSON.stringify({
        model: route.model, messages: [{ role: "user", content }], modalities: ["image", "text"], stream: false,
        ...(aspectRatio ? { image_config: { aspect_ratio: aspectRatio } } : {}),
      });
      break;
    }
    case "native": {
      const parts: Row[] = [{ text: prompt }];
      if (source) parts.push({ inlineData: { mimeType: source.mimeType, data: Buffer.from(source.bytes).toString("base64") } });
      body = JSON.stringify({ contents: [{ role: "user", parts }],
        generationConfig: { responseModalities: ["IMAGE", "TEXT"], ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}) } });
      break;
    }
    case "custom": {
      body = JSON.stringify({ model, mode: job.mode, prompt, size, style,
        ...(aspectRatio ? { aspectRatio } : {}), ...(source ? { image: dataUri(source) } : {}) });
      break;
    }
  }
  const res = await ctx.fetchSafe(route.url, { method: "POST", headers, body, redirect: "error", timeoutMs: IMAGE_REQUEST_TIMEOUT_MS });
  return { ...await delivered(res, ctx, key, Boolean(source)), model: route.model, provider };
}
