/**
 * Pictures and generic files sent with a message to an agent.
 *
 * - Pictures picked via `pickImages` are natively scaled to JPEG (`IMAGE_MAX_SIDE`), aligned
 *   with real raster magic bytes (`normalizeMobilePutPicture`), and uploaded via `terminal.put`.
 * - Generic files picked via `pickFiles` keep their original bytes, filename, and MIME type:
 *   small batches (`<= PUT_LIMITS`) go through single-call `terminal.put`, while larger files
 *   (up to `LARGE_PUT_LIMITS.maxFileBytes`, 1 GiB) stream through `mobileFileUpload.ts`
 *   (`terminal.putBegin` -> direct HTTP `POST /v1/direct-put/<token>` or concurrent `terminal.putChunk`
 *   -> `terminal.putFinish`) with live progress, cancellation, and `terminal.putAbort` cleanup.
 */
import {
  FILE_UPLOAD_STALL_WARN_MS,
  LARGE_PUT_LIMITS,
  PUT_LIMITS,
  buildFileUploadDoneData,
  buildFileUploadErrorData,
  buildFileUploadStallData,
  buildFileUploadStartData,
  createFileTraceId,
  sameMessage,
  splitFiles,
  textWithFiles,
  type Agent,
  type AgentDeliveryTargetFence,
  type RpcResult,
} from "@herdr-pocket/protocol";
import { buildMobileRpcFenceParams } from "./mobileDeliveryGuard";
import { PocketNative, type PickedFile, type PickedImage } from "../../modules/pocket-native";
import { applog } from "./applog";
import { bytesToBase64, decodeBase64ToBytes } from "./filePreview";
import {
  MOBILE_DEFAULT_FILE_MIME,
  MOBILE_UPLOAD_COMPLETE_PCT,
  MOBILE_UPLOAD_INFLIGHT_MAX_PCT,
  MOBILE_UPLOAD_SMALL_PUT_TIMEOUT_MS,
  MobileUploadCancelledError,
  isUploadAbortError,
  planMobileAttachmentUpload,
  sanitizeUploadMime,
  uploadMobileLargeFile,
  type MobileLargeFileSource,
  type MobileUploadMode,
} from "./mobileFileUpload";
import * as relayLink from "./relay";
import { call, ensureDirectLinkNow, getDirectEndpoint, RelayError } from "./relay";

/** Longest side of a picture sent to an agent; vision models scale larger ones down anyway. */
export const IMAGE_MAX_SIDE = 1600;
const IMAGE_QUALITY = 82;
const BYTES_PER_MIB = 1024 * 1024;
const SMALL_PUT_LIMIT_MIB = Math.floor(PUT_LIMITS.totalBytes / BYTES_PER_MIB);
const LARGE_PUT_LIMIT_MIB = Math.floor(LARGE_PUT_LIMITS.maxFileBytes / BYTES_PER_MIB);

export type AttachmentKind = "image" | "file";

export interface ImageAttachment extends Omit<PickedImage, "mime"> {
  id: string;
  /** Defaults to `"image"` when omitted for backward compatibility with legacy image attachments. */
  kind?: "image";
  mime: string;
  uri?: string;
}

export interface FileAttachment {
  id: string;
  kind: "file";
  name: string;
  mime: string;
  /** Standard Base64 without line breaks for inline small files; empty string for large URI-backed files. */
  data: string;
  /** Local staged URI (`file://...`) used for chunked reading or direct HTTP streaming. */
  uri?: string;
  bytes: number;
  width?: number;
  height?: number;
}

export type Attachment = ImageAttachment | FileAttachment;

export function isFileAttachment(att: Attachment): att is FileAttachment {
  return att.kind === "file";
}

export function isImageAttachment(att: Attachment): att is ImageAttachment {
  return att.kind !== "file";
}

/** False on app builds from before picture sending (new JS on an old APK). */
export function canPickImages(): boolean {
  return typeof PocketNative?.pickImages === "function";
}

/** False on app builds from before generic document/file picking (new JS on an old APK). */
export function canPickFiles(): boolean {
  return typeof PocketNative?.pickFiles === "function";
}

/** True when the installed native module can stream chunks from staged file URIs. */
export function canReadStagedFiles(): boolean {
  return typeof PocketNative?.readFileChunk === "function";
}

let seq = 0;
function nextAttachmentId(prefix: "img" | "file"): string {
  return `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`;
}

/** Up to `room` pictures picked by the person, shrunk to JPEG; [] when they cancel. */
export async function pickImages(room: number): Promise<ImageAttachment[]> {
  if (!PocketNative?.pickImages) throw new Error("这个版本的 App 还不能选图片，更新 App 后再试");
  const picked = await PocketNative.pickImages(Math.max(1, room), IMAGE_MAX_SIDE, IMAGE_QUALITY);
  return picked.map((x) => ({ ...x, kind: "image" as const, id: nextAttachmentId("img") }));
}

/** Up to `room` generic files picked from the system file picker; [] when cancelled. */
export async function pickFiles(room: number): Promise<FileAttachment[]> {
  if (!PocketNative?.pickFiles) throw new Error("当前版本的 App 还不支持选文件，更新 App 后再试");
  const picked: PickedFile[] = await PocketNative.pickFiles(Math.max(1, room), PUT_LIMITS.fileBytes);
  return picked.map((x) => ({
    id: nextAttachmentId("file"),
    kind: "file" as const,
    name: x.name || "file",
    mime: sanitizeUploadMime(x.mime),
    data: typeof x.data === "string" ? x.data : "",
    uri: x.uri,
    bytes: Math.max(0, Math.floor(Number(x.bytes) || 0)),
  }));
}

/** Releases native staged cache files for attachments no longer held by drafts, queues, or pending retries. */
export function releaseStagedAttachments(attachments: readonly Attachment[]): void {
  if (typeof PocketNative?.releasePickedFile !== "function") return;
  for (const att of attachments) {
    if (att.uri) {
      try {
        PocketNative.releasePickedFile(att.uri);
      } catch {
        // Best-effort cache cleanup.
      }
    }
  }
}

/**
 * The other way round from `textWithFiles`, for showing a message: what the
 * person wrote, the trailing picture/file lines, and how many attachments they stand for.
 */
export const splitPictures = splitFiles;

export { sameMessage };

export interface AddAttachmentsOptions {
  /** Allow large URI-backed files (`> PUT_LIMITS.fileBytes`, up to `LARGE_PUT_LIMITS.maxFileBytes`). Default `true`. */
  allowLargeFiles?: boolean;
}

/**
 * Adds newly picked pictures or generic files within protocol limits; `note` describes anything skipped.
 * Rejects 0-byte empty files (rejected by hostd) and files exceeding `LARGE_PUT_LIMITS.maxFileBytes`.
 */
export function addAttachments(
  current: Attachment[],
  picked: Attachment[],
  opts?: AddAttachmentsOptions,
): { list: Attachment[]; note?: string } {
  const allowLarge = opts?.allowLargeFiles !== false;
  const list = [...current];
  let note: string | undefined;
  let inlineTotal = list.reduce((n, x) => n + (x.bytes <= PUT_LIMITS.fileBytes ? x.bytes : 0), 0);

  for (const x of picked) {
    if (list.length >= PUT_LIMITS.files) {
      note = `一次最多发 ${PUT_LIMITS.files} 个附件`;
      break;
    }
    if (!Number.isFinite(x.bytes) || x.bytes <= 0) {
      note = "已跳过空文件（0 B），暂不支持发送空文件";
      continue;
    }
    if (x.bytes > LARGE_PUT_LIMITS.maxFileBytes) {
      note = `单个文件不能超过 ${LARGE_PUT_LIMIT_MIB} MB，已跳过`;
      continue;
    }
    if (x.bytes > PUT_LIMITS.fileBytes) {
      if (!allowLarge || (!x.uri && !x.data)) {
        note = `单个文件不能超过 ${SMALL_PUT_LIMIT_MIB} MB，有的没加上`;
        continue;
      }
      list.push(x);
      continue;
    }
    if (!allowLarge && inlineTotal + x.bytes > PUT_LIMITS.totalBytes) {
      note = `附件加起来超过 ${SMALL_PUT_LIMIT_MIB} MB，有的没加上`;
      continue;
    }
    if (!x.data && !x.uri) {
      note = "文件内容不可读，已跳过";
      continue;
    }
    list.push(x);
    inlineTotal += x.bytes;
  }
  return { list, note };
}

/** Adds newly picked pictures within `PUT_LIMITS`; preserved for backward compatibility with image-only callers. */
export function addPictures(current: Attachment[], picked: Attachment[]): { list: Attachment[]; note?: string } {
  const hasFile = current.some(isFileAttachment) || picked.some(isFileAttachment);
  if (hasFile) return addAttachments(current, picked, { allowLargeFiles: true });

  const list = [...current];
  let note: string | undefined;
  let total = list.reduce((n, x) => n + x.bytes, 0);
  for (const x of picked) {
    if (list.length >= PUT_LIMITS.files) {
      note = `一次最多发 ${PUT_LIMITS.files} 张图片`;
      break;
    }
    if (x.bytes <= 0) {
      note = "已跳过空图片";
      continue;
    }
    if (x.bytes > PUT_LIMITS.fileBytes || total + x.bytes > PUT_LIMITS.totalBytes) {
      note = "图片加起来太大了，有的没加上";
      continue;
    }
    list.push(x);
    total += x.bytes;
  }
  return { list, note };
}

const MOBILE_RASTER_EXT: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

const RASTER_MIME_SET = new Set<string>(PUT_LIMITS.mimes);
const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function decodeBase64Prefix(b64: string): Uint8Array {
  const clean = b64.slice(0, 24).replace(/[^A-Za-z0-9+/=]/g, "");
  const pad = clean.length % 4 === 0 ? 0 : 4 - (clean.length % 4);
  const full = clean + "=".repeat(pad);
  if (typeof atob === "function") {
    const bin = atob(full);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const bytes: number[] = [];
  for (let i = 0; i < full.length; i += 4) {
    const c1 = B64_ALPHABET.indexOf(full[i]!);
    const c2 = B64_ALPHABET.indexOf(full[i + 1]!);
    const c3 = full[i + 2] === "=" ? -1 : B64_ALPHABET.indexOf(full[i + 2]!);
    const c4 = full[i + 3] === "=" ? -1 : B64_ALPHABET.indexOf(full[i + 3]!);
    if (c1 < 0 || c2 < 0) break;
    bytes.push((c1 << 2) | (c2 >> 4));
    if (c3 >= 0) bytes.push(((c2 & 15) << 4) | (c3 >> 2));
    if (c4 >= 0) bytes.push(((c3 & 3) << 6) | c4);
  }
  return new Uint8Array(bytes);
}

function sniffRasterMime(b64: string): string | null {
  if (!b64) return null;
  try {
    const b = decodeBase64Prefix(b64);
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (
      b.length > 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a
    ) {
      return "image/png";
    }
    if (
      b.length > 6 &&
      b[0] === 0x47 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x38 &&
      (b[4] === 0x37 || b[4] === 0x39) &&
      b[5] === 0x61
    ) {
      return "image/gif";
    }
    if (
      b.length > 12 &&
      b[0] === 0x52 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x46 &&
      b[8] === 0x57 &&
      b[9] === 0x45 &&
      b[10] === 0x42 &&
      b[11] === 0x50
    ) {
      return "image/webp";
    }
    return null;
  } catch {
    return null;
  }
}

/** Sniffs real raster MIME from base64 prefix so misnamed system/WeChat screenshots never fail hostd put validation. */
export function normalizeMobilePutPicture(pic: { name: string; mime: string; data: string }): { name: string; mime: string; data: string } {
  const cleanMime = (pic.mime || "").split(";")[0]!.trim().toLowerCase();
  if (!pic.data) return pic;
  const actual = sniffRasterMime(pic.data);
  if (!actual || actual === cleanMime) return pic;
  const ext = MOBILE_RASTER_EXT[actual] ?? "jpg";
  const name = /\.[^./\\]+$/.test(pic.name) ? pic.name.replace(/\.[^./\\]+$/, `.${ext}`) : `${pic.name || "image"}.${ext}`;
  return { ...pic, mime: actual, name };
}

/**
 * Normalizes an inline image or generic file payload for `terminal.put`:
 * - Images keep magic-byte raster alignment (`normalizeMobilePutPicture`).
 * - Generic files keep original bytes/extension and clean MIME (`application/octet-stream` fallback);
 *   if a non-image file has a misdeclared raster MIME (e.g. text file named `.png`), falls back to
 *   `application/octet-stream` so hostd raster magic-byte validation never rejects it falsely.
 */
export function normalizeMobilePutAttachment(att: Pick<Attachment, "name" | "mime" | "data" | "kind">): {
  name: string;
  mime: string;
  data: string;
} {
  if (att.kind !== "file") {
    return normalizeMobilePutPicture({ name: att.name, mime: att.mime, data: att.data });
  }
  const cleanName = (att.name || "").replace(/[\\/]+/g, "_").replace(/[\x00-\x1f\x7f]/g, "").trim() || "file";
  const cleanMime = sanitizeUploadMime(att.mime);
  if (RASTER_MIME_SET.has(cleanMime) && att.data) {
    const actual = sniffRasterMime(att.data);
    if (!actual) {
      return { name: cleanName, mime: MOBILE_DEFAULT_FILE_MIME, data: att.data };
    }
    if (actual !== cleanMime) {
      return { name: cleanName, mime: actual, data: att.data };
    }
  }
  return { name: cleanName, mime: cleanMime, data: att.data };
}

export class SendCancelledError extends Error {
  constructor() {
    super("已取消发送");
    this.name = "SendCancelledError";
  }
}

export interface SendUploadProgress {
  pct: number;
  fileName: string;
  fileIndex: number;
  fileCount: number;
  mode: MobileUploadMode;
}

async function readNativeOrInlineChunkBase64(
  file: MobileLargeFileSource,
  offset: number,
  length: number,
): Promise<string> {
  if (file.uri && typeof PocketNative?.readFileChunk === "function") {
    return PocketNative.readFileChunk(file.uri, offset, length);
  }
  if (file.data) {
    const all = decodeBase64ToBytes(file.data);
    const slice = all.subarray(offset, Math.min(all.length, offset + length));
    return bytesToBase64(slice);
  }
  throw new Error("当前版本的 App 不支持大文件分片读取，请更新 App 后再试");
}

async function runNativeDirectFileUpload(
  url: string,
  file: MobileLargeFileSource,
  uploadId: string,
  onProgress: (sent: number, total: number) => void,
  signal?: AbortSignal,
) {
  if (!file.uri || typeof PocketNative?.uploadFileDirect !== "function") {
    return { ok: false, status: 0, receivedBytes: 0, error: "native_direct_upload_unavailable" };
  }
  const sub =
    typeof PocketNative.addListener === "function"
      ? PocketNative.addListener("onUploadProgress", (ev) => {
          if (ev.uploadId === uploadId) onProgress(ev.sent, ev.total);
        })
      : null;
  const onAbort = () => {
    try {
      PocketNative?.cancelFileUpload?.(uploadId);
    } catch {
      // ignore native cancel error
    }
  };
  if (signal?.aborted) {
    sub?.remove();
    throw new MobileUploadCancelledError();
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await PocketNative.uploadFileDirect(url, file.uri, uploadId);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    sub?.remove();
  }
}

/**
 * Sends a message with pictures and/or generic files.
 * Nothing is typed into the agent unless every attachment has landed on its computer.
 */
export async function sendWithPictures(
  agent: Agent,
  text: string,
  pictures: Attachment[],
  delivery: "auto" | "steer" = "auto",
  opts?: {
    isCancelled?: () => boolean;
    signal?: AbortSignal;
    onProgress?: (progress: SendUploadProgress) => void;
    target?: AgentDeliveryTargetFence;
  },
): Promise<{ accepted: RpcResult<"terminal.send">; sent: string; paths: string[] }> {
  const checkCancelled = () => {
    if (opts?.signal?.aborted || opts?.isCancelled?.()) throw new SendCancelledError();
  };
  checkCancelled();

  const resolvedPaths: (string | undefined)[] = new Array(pictures.length);
  if (pictures.length) {
    const plan = planMobileAttachmentUpload(
      pictures.map((att, index) => ({
        index,
        bytes: att.bytes || 0,
        hasInlineData: Boolean(att.data),
      })),
    );
    const totalBytes = Math.max(
      1,
      pictures.reduce((acc, p) => acc + Math.max(0, p.bytes || 0), 0),
    );
    let completedBytes = 0;

    // 1. Small inline batch via single `terminal.put` (fast path + backward compatible with older hostd).
    if (plan.inlineBatchIndices.length > 0) {
      const batch = plan.inlineBatchIndices.map((idx) => pictures[idx]!);
      const batchBytes = batch.reduce((acc, p) => acc + Math.max(0, p.bytes || 0), 0);
      const traceId = createFileTraceId("up");
      const startedAt = Date.now();
      const firstExt = batch[0]?.name || batch[0]?.mime || "file";
      const hasFile = batch.some(isFileAttachment);

      opts?.onProgress?.({
        pct: Math.min(MOBILE_UPLOAD_INFLIGHT_MAX_PCT, Math.round((completedBytes / totalBytes) * MOBILE_UPLOAD_COMPLETE_PCT)),
        fileName: batch[0]?.name || (hasFile ? "文件" : "图片"),
        fileIndex: 1,
        fileCount: pictures.length,
        mode: "relay",
      });

      applog(
        "info",
        "files.upload.start",
        "mobile attachment upload start",
        buildFileUploadStartData({
          traceId,
          ext: firstExt,
          bytes: batchBytes,
          isLocal: false,
          hasDirect: false,
        }),
      );
      const stallTimer = setTimeout(() => {
        applog(
          "warn",
          "files.upload.stall",
          "mobile attachment upload stalled",
          buildFileUploadStallData({
            traceId,
            ext: firstExt,
            route: "relay-rpc",
            ms: Date.now() - startedAt,
            totalBytes: batchBytes,
          }),
        );
      }, FILE_UPLOAD_STALL_WARN_MS);
      (stallTimer as { unref?: () => void }).unref?.();
      try {
        const filesPayload = batch.map((att) => normalizeMobilePutAttachment(att));
        const r = await call(
          agent.deviceId,
          "terminal.put",
          { agent: agent.key, files: filesPayload },
          MOBILE_UPLOAD_SMALL_PUT_TIMEOUT_MS,
        );
        if (r.paths.length !== batch.length) {
          throw new RelayError("internal", hasFile ? "电脑那边没收全附件，没有发送" : "电脑那边没收全图片，没有发送");
        }
        plan.inlineBatchIndices.forEach((origIdx, j) => {
          resolvedPaths[origIdx] = r.paths[j]!;
        });
        completedBytes += batchBytes;
        applog(
          "info",
          "files.upload.done",
          "mobile attachment upload done",
          buildFileUploadDoneData({
            traceId,
            ext: firstExt,
            route: "relay-rpc",
            bytes: batchBytes,
            totalMs: Date.now() - startedAt,
            retries: 0,
          }),
        );
      } catch (e) {
        applog(
          "error",
          "files.upload.error",
          "mobile attachment upload failed",
          buildFileUploadErrorData({
            traceId,
            ext: firstExt,
            route: "relay-rpc",
            ms: Date.now() - startedAt,
            error: e,
            bytes: batchBytes,
            retries: 0,
          }),
        );
        const err = e as RelayError;
        if (err.code === "unsupported" && /unknown method/i.test(err.message)) {
          throw new RelayError(
            "unsupported",
            hasFile ? "这台电脑上的 atma 后台版本太旧，还收不了图片或文件，更新后再试" : "这台电脑上的 atma 后台版本太旧，还收不了图片，更新后再试",
          );
        }
        if (err.uncertain) throw new RelayError(err.code, err.message);
        throw err;
      } finally {
        clearTimeout(stallTimer);
      }
      checkCancelled();
    }

    // 2. Large / overflow files via P1 chunked + direct HTTP streaming (`putBegin` -> direct/chunks -> `putFinish`).
    for (let k = 0; k < plan.chunkedIndices.length; k += 1) {
      checkCancelled();
      const origIdx = plan.chunkedIndices[k]!;
      const att = pictures[origIdx]!;
      const fileBytes = Math.max(0, att.bytes || 0);
      const fileDisplayIndex = plan.inlineBatchIndices.length + k + 1;

      const localCtrl = new AbortController();
      const onParentAbort = () => localCtrl.abort(new MobileUploadCancelledError());
      opts?.signal?.addEventListener("abort", onParentAbort, { once: true });

      try {
        const res = await uploadMobileLargeFile(
          agent.deviceId,
          agent.key,
          {
            name: att.name || "file",
            mime: sanitizeUploadMime(att.mime),
            bytes: fileBytes,
            uri: att.uri,
            data: att.data || undefined,
          },
          {
            rpcCall: async (deviceId, method, params, timeoutMs) => {
              if (method !== "terminal.putAbort") checkCancelled();
              return call(deviceId, method as never, params as never, timeoutMs);
            },
            readChunkBase64: readNativeOrInlineChunkBase64,
            directUpload: runNativeDirectFileUpload,
            hasDirectRtc: (id) => Boolean(relayLink.hasDirectRtcFileTransfer?.(id)),
            rtcPutFile: (targetDeviceId, directToken, largeFile, onProg, sig) =>
              relayLink.directRtcPutFile
                ? relayLink.directRtcPutFile(
                    targetDeviceId,
                    directToken,
                    {
                      bytes: largeFile.bytes,
                      readChunkBase64: (offset, length) => readNativeOrInlineChunkBase64(largeFile, offset, length),
                    },
                    { onProgress: onProg, signal: sig },
                  )
                : Promise.resolve(false),
            getDirectEndpoint,
            ensureDirectLink: ensureDirectLinkNow,
            log: (level, kind, msg, data) => applog(level, kind, msg, data),
          },
          (prog) => {
            if (opts?.isCancelled?.()) {
              localCtrl.abort(new MobileUploadCancelledError());
              return;
            }
            const aggBytes = completedBytes + prog.uploadedBytes;
            const aggPct = Math.min(
              MOBILE_UPLOAD_INFLIGHT_MAX_PCT,
              Math.round((aggBytes / totalBytes) * MOBILE_UPLOAD_COMPLETE_PCT),
            );
            opts?.onProgress?.({
              pct: aggPct,
              fileName: att.name || "文件",
              fileIndex: fileDisplayIndex,
              fileCount: pictures.length,
              mode: prog.mode,
            });
          },
          localCtrl.signal,
        );
        resolvedPaths[origIdx] = res.path;
        completedBytes += fileBytes;
      } catch (e) {
        if (isUploadAbortError(e) || opts?.signal?.aborted || opts?.isCancelled?.()) {
          throw new SendCancelledError();
        }
        const err = e as RelayError;
        if (err.code === "unsupported") {
          throw new RelayError(
            "unsupported",
            `这台电脑上的 atma 后台版本太旧，不支持超过 ${SMALL_PUT_LIMIT_MIB} MB 的大文件上传，更新电脑端后再试`,
          );
        }
        if (err.uncertain) throw new RelayError(err.code, err.message);
        throw err;
      } finally {
        opts?.signal?.removeEventListener("abort", onParentAbort);
      }
      checkCancelled();
    }

    opts?.onProgress?.({
      pct: MOBILE_UPLOAD_COMPLETE_PCT,
      fileName: pictures[pictures.length - 1]?.name || "附件",
      fileIndex: pictures.length,
      fileCount: pictures.length,
      mode: "relay",
    });
  }

  checkCancelled();
  const paths = resolvedPaths.filter((p): p is string => typeof p === "string" && p.length > 0);
  if (paths.length !== pictures.length) {
    throw new RelayError("internal", "电脑那边没收全附件，没有发送");
  }
  const sent = textWithFiles(text, paths);
  const fence = buildMobileRpcFenceParams(opts?.target, agent);
  const accepted = await call(agent.deviceId, "terminal.send", {
    agent: agent.key,
    text: sent,
    enter: true,
    ...(delivery === "steer" ? { delivery: "steer" } : {}),
    ...fence,
  });
  return { accepted, sent, paths };
}
