/**
 * Pictures sent with a message to an agent. The phone shrinks each picture
 * (natively, `pickImages`), puts them beside the agent on its computer
 * (`terminal.put`), then sends the text naming their paths through the usual
 * send queue: Claude Code, Codex and the like read a picture from its path.
 */
import {
  FILE_UPLOAD_STALL_WARN_MS,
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
  type RpcResult,
} from "@herdr-pocket/protocol";
import { PocketNative, type PickedImage } from "../../modules/pocket-native";
import { applog } from "./applog";
import { call, RelayError } from "./relay";

/** Longest side of a picture sent to an agent; vision models scale larger ones down anyway. */
export const IMAGE_MAX_SIDE = 1600;
const IMAGE_QUALITY = 82;

export interface Attachment extends PickedImage {
  id: string;
}

/** False on app builds from before picture sending (new JS on an old APK). */
export function canPickImages(): boolean {
  return typeof PocketNative?.pickImages === "function";
}

let seq = 0;

/** Up to `room` pictures picked by the person, shrunk to JPEG; [] when they cancel. */
export async function pickImages(room: number): Promise<Attachment[]> {
  if (!PocketNative?.pickImages) throw new Error("这个版本的 App 还不能选图片，更新 App 后再试");
  const picked = await PocketNative.pickImages(Math.max(1, room), IMAGE_MAX_SIDE, IMAGE_QUALITY);
  return picked.map((x) => ({ ...x, id: `img${Date.now().toString(36)}${(seq++).toString(36)}` }));
}

/**
 * The other way round from `textWithFiles`, for showing a message: what the
 * person wrote, the trailing picture lines, and how many pictures they stand for.
 * Shared with the computer, which shows the same preview of waiting messages.
 */
export const splitPictures = splitFiles;

export { sameMessage };

/** Adds newly picked pictures within `PUT_LIMITS`; `note` says what was left out and why. */
export function addPictures(current: Attachment[], picked: Attachment[]): { list: Attachment[]; note?: string } {
  const list = [...current];
  let note: string | undefined;
  let total = list.reduce((n, x) => n + x.bytes, 0);
  for (const x of picked) {
    if (list.length >= PUT_LIMITS.files) {
      note = `一次最多发 ${PUT_LIMITS.files} 张图片`;
      break;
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

/** Sniffs real raster MIME from base64 prefix so misnamed system/WeChat screenshots never fail hostd put validation. */
export function normalizeMobilePutPicture(pic: { name: string; mime: string; data: string }): { name: string; mime: string; data: string } {
  const cleanMime = (pic.mime || "").split(";")[0]!.trim().toLowerCase();
  if (!pic.data) return pic;
  try {
    const b = decodeBase64Prefix(pic.data);
    let actual: string | null = null;
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) actual = "image/jpeg";
    else if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) actual = "image/png";
    else if (b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) actual = "image/gif";
    else if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) actual = "image/webp";
    if (!actual || actual === cleanMime) return pic;
    const ext = MOBILE_RASTER_EXT[actual] ?? "jpg";
    const name = /\.[^./\\]+$/.test(pic.name) ? pic.name.replace(/\.[^./\\]+$/, `.${ext}`) : `${pic.name || "image"}.${ext}`;
    return { ...pic, mime: actual, name };
  } catch {
    return pic;
  }
}

export class SendCancelledError extends Error {
  constructor() {
    super("已取消发送");
    this.name = "SendCancelledError";
  }
}

/**
 * Sends a message with pictures. Nothing is typed into the agent unless every
 * picture has reached its computer. A computer whose herdr-pocket predates
 * pictures answers `unsupported`, which comes back as a plain reason.
 */
export async function sendWithPictures(
  agent: Agent,
  text: string,
  pictures: Attachment[],
  delivery: "auto" | "steer" = "auto",
  opts?: { isCancelled?: () => boolean },
): Promise<{ accepted: RpcResult<"terminal.send">; sent: string; paths: string[] }> {
  if (opts?.isCancelled?.()) throw new SendCancelledError();
  let paths: string[] = [];
  if (pictures.length) {
    const traceId = createFileTraceId("up");
    const startedAt = Date.now();
    const totalBytes = pictures.reduce((acc, p) => acc + (p.bytes || 0), 0);
    const firstExt = pictures[0]?.name || pictures[0]?.mime || "jpg";
    applog(
      "info",
      "files.upload.start",
      "mobile attachment upload start",
      buildFileUploadStartData({
        traceId,
        ext: firstExt,
        bytes: totalBytes,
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
          totalBytes,
        }),
      );
    }, FILE_UPLOAD_STALL_WARN_MS);
    (stallTimer as { unref?: () => void }).unref?.();
    try {
      // Pictures are larger than a text: give a slow uplink time to carry them.
      const r = await call(agent.deviceId, "terminal.put", { agent: agent.key, files: pictures.map(({ name, mime, data }) => normalizeMobilePutPicture({ name, mime, data })) }, 60_000);
      paths = r.paths;
      applog(
        "info",
        "files.upload.done",
        "mobile attachment upload done",
        buildFileUploadDoneData({
          traceId,
          ext: firstExt,
          route: "relay-rpc",
          bytes: totalBytes,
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
          bytes: totalBytes,
          retries: 0,
        }),
      );
      const err = e as RelayError;
      if (err.code === "unsupported" && /unknown method/i.test(err.message)) {
        throw new RelayError("unsupported", "这台电脑上的 hrp 版本太旧，还收不了图片，更新后再试");
      }
      // The message was never submitted when the upload fails, even if a file made it through.
      if (err.uncertain) throw new RelayError(err.code, err.message);
      throw err;
    } finally {
      clearTimeout(stallTimer);
    }
    if (opts?.isCancelled?.()) throw new SendCancelledError();
    if (paths.length !== pictures.length) {
      applog(
        "error",
        "files.upload.error",
        "mobile attachment upload truncated",
        buildFileUploadErrorData({
          traceId,
          ext: firstExt,
          route: "relay-rpc",
          ms: Date.now() - startedAt,
          error: new Error("truncated"),
          bytes: totalBytes,
          retries: 0,
        }),
      );
      throw new RelayError("internal", "电脑那边没收全图片，没有发送");
    }
  }
  if (opts?.isCancelled?.()) throw new SendCancelledError();
  const sent = textWithFiles(text, paths);
  const accepted = await call(agent.deviceId, "terminal.send", {
    agent: agent.key,
    text: sent,
    enter: true,
    ...(delivery === "steer" ? { delivery: "steer" } : {}),
  });
  return { accepted, sent, paths };
}
