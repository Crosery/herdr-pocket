import {
  MIN_REDACT_SECRET_LEN,
  type AssistantMediaAssetRecord,
  type AssistantPluginContext,
  type AssistantPluginFetchInit,
  type AssistantPluginFetchResponse,
} from "../../../packages/protocol/src/public/plugin-sdk.ts";
import { getVideoExecMeta } from "./videoIdempotency.ts";
import { sniffVerifiedVideoMime, validateVideoContainer } from "./videoMediaValidation.ts";

export { sniffVerifiedVideoMime };

export const VIDEO_REQUEST_TIMEOUT_MS = 45_000;
const MAX_VIDEO_MEDIA_BYTES = 25 * 1024 * 1024;

export type VideoProvider = "openai_compat" | "async_http";
export type VideoApiFlavor = "openai_generations" | "openai_videos" | "async_jobs" | "async_tasks";
export type NormalizedVideoStatus = "queued" | "running" | "succeeded" | "failed";

type Row = Record<string, unknown>;

const asObj = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

const NON_VIDEO_ROLE_RE = /^(?:thumbnail|thumb|poster|cover|preview_image|image|first_frame|last_frame|keyframe|frame|audio|sound|voice|subtitle|subtitles|caption|captions|transcript|vtt|srt)$/i;
const NON_VIDEO_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif|heic|mp3|wav|m4a|aac|ogg|opus|flac|vtt|srt|json|txt|html?)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v|mkv)$/i;

export function trimBaseUrl(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
}

export function resolveVideoProvider(ctx: Pick<AssistantPluginContext, "getConfig">): VideoProvider {
  return ctx.getConfig("provider") === "async_http" ? "async_http" : "openai_compat";
}

/**
 * Resolves the API root URL. Bare origins in `openai_compat` mode gain `/v1`,
 * while explicit tenant/version paths (e.g. `/tenant/v1`) are preserved intact.
 */
export function resolveVideoApiRoot(rawBase: string, provider: VideoProvider): string {
  const root = trimBaseUrl(rawBase);
  let parsed: URL;
  try {
    parsed = new URL(root);
  } catch {
    throw new Error("视频服务地址格式无效");
  }
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || /[?#\\]/.test(root)) {
    throw new Error("视频服务地址含不支持的协议、凭据或参数");
  }
  if (provider === "async_http") return root;
  return parsed.pathname === "/" ? `${root}/v1` : root;
}

function preventSecretEcho(input: string | Buffer, secret: string): void {
  if (secret.length >= MIN_REDACT_SECRET_LEN && (input.includes(secret) || input.includes(encodeURIComponent(secret)))) {
    throw new Error("已拦截上游返回的敏感信息");
  }
}

function checkedVideoBytes(
  bytes: Uint8Array,
  secret: string,
  requirePlayableTrack: boolean,
): { bytes: Uint8Array; mimeType: "video/mp4" | "video/webm" } {
  if (!bytes.byteLength || bytes.byteLength > MAX_VIDEO_MEDIA_BYTES) {
    throw new Error("未收到有效体积的视频文件，请检查上游输出格式");
  }
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  preventSecretEcho(buf, secret);
  const verdict = validateVideoContainer(bytes, { requirePlayableTrack });
  if (!verdict.ok) {
    throw new Error(verdict.reason);
  }
  return { bytes, mimeType: verdict.mimeType };
}

function decodeVideoBase64(
  raw: string,
  secret: string,
  requirePlayableTrack: boolean,
): { bytes: Uint8Array; mimeType: "video/mp4" | "video/webm" } {
  const clean = raw.replace(/^data:[^;,]+;base64,/i, "").replace(/\s+/g, "");
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 === 1) {
    throw new Error("上游返回的 Base64 视频数据格式无效");
  }
  return checkedVideoBytes(new Uint8Array(Buffer.from(clean, "base64")), secret, requirePlayableTrack);
}

function candidateContainers(payload: Row): Row[] {
  const dataObj = asObj(payload.data);
  const firstData = asObj(asArr(payload.data)[0]);
  const outputObj = asObj(payload.output);
  const resultObj = asObj(payload.result);
  const taskObj = asObj(payload.task);
  const taskResult = asObj(payload.task_result);
  const dataTaskResult = asObj(dataObj.task_result);
  const dataOutput = asObj(dataObj.output);
  const dataResult = asObj(dataObj.result);
  const videoObj = asObj(payload.video);
  const dataVideo = asObj(dataObj.video);
  const outputVideo = asObj(outputObj.video);
  const resultVideo = asObj(resultObj.video);
  const contentObj = asObj(payload.content);
  return [
    payload,
    dataObj,
    firstData,
    outputObj,
    resultObj,
    taskObj,
    taskResult,
    dataTaskResult,
    dataOutput,
    dataResult,
    videoObj,
    dataVideo,
    outputVideo,
    resultVideo,
    contentObj,
  ];
}

export function extractVideoJobId(payload: Row): string | null {
  for (const box of [payload, asObj(payload.data), asObj(payload.task), asObj(payload.result), asObj(asArr(payload.data)[0])]) {
    const id = asStr(box.jobId) || asStr(box.job_id) || asStr(box.task_id) || asStr(box.taskId) || asStr(box.id);
    if (id) return id;
  }
  return null;
}

function classifyListEntry(entry: Row, url: string): "prefer_video" | "generic" | "skip" {
  const mime = (asStr(entry.mime_type) || asStr(entry.mimeType) || asStr(entry.content_type) || asStr(entry.contentType)).toLowerCase();
  const role = (asStr(entry.type) || asStr(entry.kind) || asStr(entry.role)).toLowerCase();
  if (mime.startsWith("video/")) return "prefer_video";
  if (mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("text/")) return "skip";
  if (role && NON_VIDEO_ROLE_RE.test(role)) return "skip";
  if (role === "video") return "prefer_video";

  let pathname = "";
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }
  if (VIDEO_EXT_RE.test(pathname)) return "prefer_video";
  if (NON_VIDEO_EXT_RE.test(pathname)) return "skip";
  return "generic";
}

export function extractVideoArtifactSource(payload: Row): { videoB64?: string; videoUrl?: string } {
  const boxes = candidateContainers(payload);
  let fallbackUrl: string | undefined;

  // Pass 1: explicit video/artifact fields and prioritized media arrays (skipping thumbnails/covers/audio).
  for (const box of boxes) {
    const b64 = asStr(box.video_base64) || asStr(box.b64_mp4) || asStr(box.videoBase64) || asStr(box.b64_json);
    if (b64) return { videoB64: b64 };
    const explicitUrl = asStr(box.video_url) || asStr(box.videoUrl) || asStr(box.download_url) || asStr(box.downloadUrl);
    if (explicitUrl && /^https?:\/\//i.test(explicitUrl)) return { videoUrl: explicitUrl };

    for (const listKey of ["videos", "files", "artifacts", "outputs"] as const) {
      for (const item of asArr(box[listKey])) {
        const entry = asObj(item);
        const itemB64 = asStr(entry.video_base64) || asStr(entry.b64_mp4) || asStr(entry.b64_json);
        if (itemB64) return { videoB64: itemB64 };
        const itemUrl = asStr(entry.video_url) || asStr(entry.videoUrl) || asStr(entry.download_url) || asStr(entry.url);
        if (!itemUrl || !/^https?:\/\//i.test(itemUrl)) continue;
        const kind = listKey === "videos" ? (classifyListEntry(entry, itemUrl) === "skip" ? "skip" : "prefer_video") : classifyListEntry(entry, itemUrl);
        if (kind === "prefer_video") return { videoUrl: itemUrl };
        if (kind === "generic" && !fallbackUrl) fallbackUrl = itemUrl;
      }
    }
  }
  if (fallbackUrl) return { videoUrl: fallbackUrl };

  // Pass 2: generic `url` inside result/media sub-objects only (excluding top-level REST self-links & images).
  const dataObj = asObj(payload.data);
  const outputObj = asObj(payload.output);
  const resultObj = asObj(payload.result);
  for (const box of [
    asObj(asArr(payload.data)[0]),
    outputObj,
    resultObj,
    asObj(payload.task_result),
    asObj(dataObj.task_result),
    asObj(dataObj.output),
    asObj(dataObj.result),
    asObj(payload.video),
    asObj(dataObj.video),
    asObj(outputObj.video),
    asObj(resultObj.video),
    asObj(payload.content),
  ]) {
    const url = asStr(box.url);
    if (!url || !/^https?:\/\//i.test(url)) continue;
    const kind = classifyListEntry(box, url);
    if (kind !== "skip") return { videoUrl: url };
  }
  return {};
}

function mapRawStatus(raw: string): NormalizedVideoStatus | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (/^(?:succeeded|succeed|success|completed|complete|done|finished|ok)$/.test(s)) return "succeeded";
  if (/^(?:failed|fail|failure|error|errored|canceled|cancelled|expired|rejected|aborted|timeout|timed_out)$/.test(s)) {
    return "failed";
  }
  if (/^(?:queued|queue|pending|submitted|created|waiting|wait|not_start|not_started|init)$/.test(s)) {
    return "queued";
  }
  if (/^(?:running|processing|in_progress|generating|rendering|active|working)$/.test(s)) {
    return "running";
  }
  return null;
}

/**
 * Normalizes upstream status with strict task-layer precedence:
 * inner task/job statuses (`data.task_status`, `task.status`, etc.) always override
 * outer RPC envelope wrappers (e.g. `{ status: "success", data: { task_status: "FAILURE" } }`).
 */
export function normalizeVideoJobStatus(payload: Row, fallback: NormalizedVideoStatus): NormalizedVideoStatus {
  const innerBoxes = [asObj(payload.data), asObj(payload.task), asObj(payload.result), asObj(payload.output)];

  // 1. Explicit task-level keys first (inner containers before outer payload).
  for (const box of [...innerBoxes, payload]) {
    const s = asStr(box.task_status) || asStr(box.taskStatus) || asStr(box.job_status) || asStr(box.jobStatus);
    const mapped = mapRawStatus(s);
    if (mapped) return mapped;
  }

  // 2. Inner container `status`/`state` before outer RPC envelope `payload.status`.
  const innerStatuses: NormalizedVideoStatus[] = [];
  for (const box of innerBoxes) {
    const mapped = mapRawStatus(asStr(box.status) || asStr(box.state));
    if (mapped) innerStatuses.push(mapped);
  }
  if (innerStatuses.includes("failed")) return "failed";
  if (innerStatuses.length > 0) return innerStatuses[0]!;

  // 3. Outer payload `status`/`state`.
  const outer = mapRawStatus(asStr(payload.status) || asStr(payload.state));
  if (outer) return outer;

  const artifact = extractVideoArtifactSource(payload);
  if (artifact.videoB64 || artifact.videoUrl) return "succeeded";
  return fallback;
}

export function extractVideoProgress(payload: Row, status: NormalizedVideoStatus): number {
  for (const box of [asObj(payload.data), asObj(payload.task), asObj(payload.result), payload]) {
    const raw = box.progress;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return Math.max(0, Math.min(100, Math.round(raw)));
    }
    if (typeof raw === "string") {
      const m = /^(\d+(?:\.\d+)?)\s*%?$/.exec(raw.trim());
      if (m) return Math.max(0, Math.min(100, Math.round(Number(m[1]))));
    }
  }
  return status === "succeeded" ? 100 : status === "queued" ? 0 : status === "failed" ? 0 : 50;
}

export function extractVideoError(payload: Row): string | undefined {
  for (const box of [asObj(payload.data), asObj(payload.task), asObj(payload.result), payload]) {
    const err = box.error;
    if (typeof err === "string" && err.trim()) return err.trim().slice(0, 300);
    const errMsg = asStr(asObj(err).message);
    if (errMsg) return errMsg.slice(0, 300);
    const reason = asStr(box.fail_reason) || asStr(box.failure_reason) || asStr(box.failReason);
    if (reason) return reason.slice(0, 300);
  }
  return undefined;
}

export function extractVideoDurationSec(payload: Row): number | undefined {
  for (const box of [asObj(payload.data), asObj(payload.output), asObj(payload.result), payload]) {
    for (const key of ["duration_sec", "duration", "seconds"] as const) {
      const v = box[key];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.round(v);
      if (typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim())) {
        const n = Number(v.trim());
        if (Number.isFinite(n) && n > 0) return Math.round(n);
      }
    }
  }
  return undefined;
}

function sizeForAspectRatio(aspectRatio: string): string {
  if (aspectRatio === "9:16") return "720x1280";
  if (aspectRatio === "1:1") return "1024x1024";
  if (aspectRatio === "4:3") return "1024x768";
  if (aspectRatio === "3:4") return "768x1024";
  return "1280x720";
}

async function readJsonPayload(res: AssistantPluginFetchResponse, secret: string): Promise<Row> {
  const text = await res.text();
  preventSecretEcho(text, secret);
  try {
    return asObj(JSON.parse(text));
  } catch {
    throw new Error("上游返回内容不是有效的 JSON 响应");
  }
}

async function buildOpenAiVideosMultipart(
  fields: Record<string, string>,
  firstFrame: { bytes: Uint8Array; mimeType: string },
): Promise<{ contentType: string; bytes: Uint8Array }> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  const ext = firstFrame.mimeType.split("/")[1] || "png";
  form.set("input_reference", new Blob([new Uint8Array(firstFrame.bytes)], { type: firstFrame.mimeType }), `first_frame.${ext}`);
  const encoded = new Response(form);
  return { contentType: encoded.headers.get("content-type")!, bytes: new Uint8Array(await encoded.arrayBuffer()) };
}

export interface SubmitVideoJobParams {
  provider: VideoProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  mode: "text2video" | "image2video" | "keyframes";
  prompt: string;
  durationSec: number;
  aspectRatio: string;
  idempotencyKey: string;
  firstFrame?: { assetId: string; bytes: Uint8Array; mimeType: string };
  lastFrame?: { assetId: string; bytes: Uint8Array; mimeType: string };
}

export async function submitVideoJob(
  params: SubmitVideoJobParams,
  ctx: AssistantPluginContext,
): Promise<{ payload: Row; apiFlavor: VideoApiFlavor; rootUrl: string }> {
  if (getVideoExecMeta(ctx)?.signal?.aborted) throw new Error("cancelled");
  const rootUrl = resolveVideoApiRoot(params.baseUrl, params.provider);
  const firstFrameDataUri = params.firstFrame
    ? `data:${params.firstFrame.mimeType};base64,${Buffer.from(params.firstFrame.bytes).toString("base64")}`
    : undefined;
  const lastFrameDataUri = params.lastFrame
    ? `data:${params.lastFrame.mimeType};base64,${Buffer.from(params.lastFrame.bytes).toString("base64")}`
    : undefined;

  const jsonBody = JSON.stringify({
    model: params.model,
    mode: params.mode,
    prompt: params.prompt,
    duration_sec: params.durationSec,
    aspect_ratio: params.aspectRatio,
    ...(firstFrameDataUri ? { first_frame: firstFrameDataUri, first_frame_asset_id: params.firstFrame!.assetId } : {}),
    ...(lastFrameDataUri ? { last_frame: lastFrameDataUri, last_frame_asset_id: params.lastFrame!.assetId } : {}),
  });

  const primaryFlavor: VideoApiFlavor = params.provider === "async_http" ? "async_jobs" : "openai_generations";
  const primaryUrl = params.provider === "async_http" ? `${rootUrl}/jobs` : `${rootUrl}/videos/generations`;

  const primaryRes = await ctx.fetchSafe(primaryUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${params.apiKey}`,
      "idempotency-key": params.idempotencyKey,
    },
    body: jsonBody,
    redirect: "error",
    timeoutMs: VIDEO_REQUEST_TIMEOUT_MS,
  });

  if (primaryRes.ok) {
    return { payload: await readJsonPayload(primaryRes, params.apiKey), apiFlavor: primaryFlavor, rootUrl };
  }

  const primaryErrText = (await primaryRes.text()).slice(0, 200);
  preventSecretEcho(primaryErrText, params.apiKey);

  // Only fall back to alternate standard route on HTTP 404/405 (route missing); never retry 401/429/5xx.
  if (primaryRes.status !== 404 && primaryRes.status !== 405) {
    throw new Error(`提交生视频任务失败（HTTP ${primaryRes.status}）：${primaryErrText}`);
  }

  const fallbackFlavor: VideoApiFlavor = params.provider === "async_http" ? "async_tasks" : "openai_videos";
  const fallbackUrl = params.provider === "async_http" ? `${rootUrl}/tasks` : `${rootUrl}/videos`;

  // Never silently drop lastFrame when falling back to standard OpenAI /videos (single input_reference only).
  if (fallbackFlavor === "openai_videos" && params.lastFrame) {
    const err = new Error(
      `主接口 /videos/generations 不可用（HTTP ${primaryRes.status}），标准 OpenAI /videos 回退协议不支持尾帧（keyframes），已停止提交以避免静默丢弃尾帧；请改用支持首尾帧的服务地址，或去掉尾帧后按图生视频（image2video）提交`,
    ) as Error & { code?: string };
    err.code = "DUAL_FRAME_FALLBACK_UNSUPPORTED";
    throw err;
  }

  let fallbackHeaders: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${params.apiKey}`,
    "idempotency-key": params.idempotencyKey,
  };
  let fallbackBody: AssistantPluginFetchInit["body"] = jsonBody;

  if (fallbackFlavor === "openai_videos") {
    const fields = {
      model: params.model,
      prompt: params.prompt,
      seconds: String(params.durationSec),
      size: sizeForAspectRatio(params.aspectRatio),
    };
    if (params.firstFrame) {
      const form = await buildOpenAiVideosMultipart(fields, params.firstFrame);
      fallbackHeaders = {
        "content-type": form.contentType,
        authorization: `Bearer ${params.apiKey}`,
        "idempotency-key": params.idempotencyKey,
      };
      fallbackBody = form.bytes;
    } else {
      fallbackBody = JSON.stringify(fields);
    }
  }

  let fallbackRes: AssistantPluginFetchResponse;
  try {
    fallbackRes = await ctx.fetchSafe(fallbackUrl, {
      method: "POST",
      headers: fallbackHeaders,
      body: fallbackBody,
      redirect: "error",
      timeoutMs: VIDEO_REQUEST_TIMEOUT_MS,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/不允许复用助理密钥/.test(msg)) {
      throw new Error(`提交生视频任务失败（HTTP ${primaryRes.status}）：${primaryErrText}`);
    }
    throw err;
  }

  if (!fallbackRes.ok) {
    const fbErr = (await fallbackRes.text()).slice(0, 200);
    preventSecretEcho(fbErr, params.apiKey);
    throw new Error(`提交生视频任务失败（HTTP ${fallbackRes.status}）：${fbErr}`);
  }

  return { payload: await readJsonPayload(fallbackRes, params.apiKey), apiFlavor: fallbackFlavor, rootUrl };
}

export async function pollVideoJob(
  params: {
    provider: VideoProvider;
    baseUrl: string;
    apiKey: string;
    jobId: string;
    apiFlavor?: VideoApiFlavor;
  },
  ctx: AssistantPluginContext,
): Promise<{ payload: Row; apiFlavor: VideoApiFlavor; rootUrl: string }> {
  if (getVideoExecMeta(ctx)?.signal?.aborted) throw new Error("cancelled");
  const rootUrl = resolveVideoApiRoot(params.baseUrl, params.provider);
  const encodedId = encodeURIComponent(params.jobId);
  const urlForFlavor = (flavor: VideoApiFlavor): string => {
    switch (flavor) {
      case "openai_videos":
        return `${rootUrl}/videos/${encodedId}`;
      case "async_jobs":
        return `${rootUrl}/jobs/${encodedId}`;
      case "async_tasks":
        return `${rootUrl}/tasks/${encodedId}`;
      default:
        return `${rootUrl}/videos/generations/${encodedId}`;
    }
  };

  const primaryFlavor: VideoApiFlavor =
    params.apiFlavor ?? (params.provider === "async_http" ? "async_jobs" : "openai_generations");
  const fallbackFlavor: VideoApiFlavor =
    primaryFlavor === "openai_generations"
      ? "openai_videos"
      : primaryFlavor === "openai_videos"
        ? "openai_generations"
        : primaryFlavor === "async_jobs"
          ? "async_tasks"
          : "async_jobs";

  const primaryRes = await ctx.fetchSafe(urlForFlavor(primaryFlavor), {
    method: "GET",
    headers: { authorization: `Bearer ${params.apiKey}` },
    redirect: "error",
    timeoutMs: VIDEO_REQUEST_TIMEOUT_MS,
  });

  if (primaryRes.ok) {
    return { payload: await readJsonPayload(primaryRes, params.apiKey), apiFlavor: primaryFlavor, rootUrl };
  }

  const primaryErr = (await primaryRes.text()).slice(0, 200);
  preventSecretEcho(primaryErr, params.apiKey);

  if (primaryRes.status !== 404 && primaryRes.status !== 405) {
    throw new Error(`查询视频任务状态失败（HTTP ${primaryRes.status}）：${primaryErr}`);
  }

  let fallbackRes: AssistantPluginFetchResponse;
  try {
    fallbackRes = await ctx.fetchSafe(urlForFlavor(fallbackFlavor), {
      method: "GET",
      headers: { authorization: `Bearer ${params.apiKey}` },
      redirect: "error",
      timeoutMs: VIDEO_REQUEST_TIMEOUT_MS,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/不允许复用助理密钥/.test(msg)) {
      throw new Error(`查询视频任务状态失败（HTTP ${primaryRes.status}）：${primaryErr}`);
    }
    throw err;
  }

  if (!fallbackRes.ok) {
    const fbErr = (await fallbackRes.text()).slice(0, 200);
    preventSecretEcho(fbErr, params.apiKey);
    throw new Error(`查询视频任务状态失败（HTTP ${fallbackRes.status}）：${fbErr}`);
  }

  return { payload: await readJsonPayload(fallbackRes, params.apiKey), apiFlavor: fallbackFlavor, rootUrl };
}

export async function persistVideoPayload(
  payload: Row,
  ctx: AssistantPluginContext,
  meta: {
    jobId: string;
    label: string;
    durationSec?: number;
    tags?: string[];
    apiKey: string;
    apiFlavor?: VideoApiFlavor;
    rootUrl?: string;
    requirePlayableTrack?: boolean;
  },
): Promise<AssistantMediaAssetRecord | null> {
  const execMeta = getVideoExecMeta(ctx);
  if (execMeta?.signal?.aborted) throw new Error("cancelled");
  const requirePlayableTrack = meta.requirePlayableTrack ?? execMeta?.strictMediaDelivery === true;

  const source = extractVideoArtifactSource(payload);
  let verified: { bytes: Uint8Array; mimeType: "video/mp4" | "video/webm" } | null = null;

  if (source.videoB64) {
    verified = decodeVideoBase64(source.videoB64, meta.apiKey, requirePlayableTrack);
  } else if (source.videoUrl) {
    preventSecretEcho(source.videoUrl, meta.apiKey);
    const dl = await ctx.fetchSafe(source.videoUrl, { method: "GET", timeoutMs: VIDEO_REQUEST_TIMEOUT_MS });
    if (!dl.ok) {
      throw new Error(`下载视频文件失败（HTTP ${dl.status}）`);
    }
    verified = checkedVideoBytes(await dl.bytes(), meta.apiKey, requirePlayableTrack);
  } else if (
    meta.rootUrl &&
    (meta.apiFlavor === "openai_videos" || asStr(payload.object).toLowerCase() === "video")
  ) {
    const contentUrl = `${meta.rootUrl}/videos/${encodeURIComponent(meta.jobId)}/content`;
    const dl = await ctx.fetchSafe(contentUrl, {
      method: "GET",
      headers: { authorization: `Bearer ${meta.apiKey}` },
      redirect: "error",
      timeoutMs: VIDEO_REQUEST_TIMEOUT_MS,
    });
    if (!dl.ok) {
      throw new Error(`下载视频内容失败（HTTP ${dl.status}）`);
    }
    verified = checkedVideoBytes(await dl.bytes(), meta.apiKey, requirePlayableTrack);
  }

  if (!verified) return null;
  if (execMeta?.signal?.aborted) throw new Error("cancelled");

  return ctx.saveMediaAsset({
    bytes: verified.bytes,
    mimeType: verified.mimeType,
    kind: "video",
    label: meta.label,
    durationSec: meta.durationSec,
    tags: meta.tags && meta.tags.length > 0 ? meta.tags : ["video", "generated"],
    metadata: { jobId: meta.jobId, ...(meta.apiFlavor ? { apiFlavor: meta.apiFlavor } : {}) },
  });
}
