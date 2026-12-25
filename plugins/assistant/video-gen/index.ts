import {
  defineAssistantPlugin,
  type AssistantPluginContext,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../../packages/protocol/src/pluginSdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

const DEFAULT_VIDEO_MODEL = "video-gen-1";
const DEFAULT_VIDEO_DURATION_SEC = 5;
const MIN_VIDEO_DURATION_SEC = 2;
const MAX_VIDEO_DURATION_SEC = 30;
const VIDEO_REQUEST_TIMEOUT_MS = 45_000;
const DEFAULT_STORYBOARD_SHOTS = 4;
const MIN_STORYBOARD_SHOTS = 2;
const MAX_STORYBOARD_SHOTS = 8;

const CAMERA_MOVES = [
  "slow push-in",
  "gentle lateral pan",
  "steady medium tracking shot",
  "subtle orbital reveal",
  "calm crane lift",
  "close-up detail focus",
  "wide establishing pull-back",
  "smooth match cut glide",
] as const;

function trimBaseUrl(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
}

function resolveProvider(ctx: Pick<AssistantPluginContext, "getConfig">): "openai_compat" | "async_http" {
  return ctx.getConfig("provider") === "async_http" ? "async_http" : "openai_compat";
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

function bytesToDataUri(bytes: Uint8Array, mimeType: string): string {
  return `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`;
}

function base64ToBytes(raw: string): Uint8Array {
  const clean = raw.replace(/^data:[^;,]+;base64,/i, "").replace(/\s+/g, "");
  return new Uint8Array(Buffer.from(clean, "base64"));
}

async function persistVideoPayload(
  payload: Record<string, unknown>,
  ctx: AssistantPluginContext,
  meta: { jobId: string; label: string; durationSec?: number; tags?: string[] },
) {
  const videoB64 =
    (typeof payload.video_base64 === "string" && payload.video_base64) ||
    (typeof payload.b64_mp4 === "string" && payload.b64_mp4) ||
    (typeof payload.videoBase64 === "string" && payload.videoBase64);
  const videoUrl =
    (typeof payload.video_url === "string" && payload.video_url) ||
    (typeof payload.videoUrl === "string" && payload.videoUrl) ||
    (typeof payload.url === "string" && payload.url);

  let bytes: Uint8Array | null = null;
  let mimeType =
    (typeof payload.mimeType === "string" && payload.mimeType) ||
    (typeof payload.mime_type === "string" && payload.mime_type) ||
    "video/mp4";

  if (videoB64) {
    bytes = base64ToBytes(videoB64);
  } else if (videoUrl) {
    const dl = await ctx.fetchSafe(videoUrl, { method: "GET", timeoutMs: VIDEO_REQUEST_TIMEOUT_MS });
    if (!dl.ok) {
      throw new Error(`下载视频文件失败（HTTP ${dl.status}）`);
    }
    bytes = await dl.bytes();
    const ct = dl.contentType.split(";")[0]?.trim();
    if (ct && ct.startsWith("video/")) mimeType = ct;
  }

  if (!bytes || bytes.length === 0) return null;

  return ctx.saveMediaAsset({
    bytes,
    mimeType,
    kind: "video",
    label: meta.label,
    durationSec: meta.durationSec,
    tags: meta.tags && meta.tags.length > 0 ? meta.tags : ["video", "generated"],
    metadata: { jobId: meta.jobId },
  });
}

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "video_generate",
      description:
        "提交文生视频（text2video）、图生视频（image2video）或首尾帧（keyframes）生成任务；支持直接引用 image-gen 产出的 firstFrameAssetId/lastFrameAssetId，或在 autoGenerateFirstFrame=true 时自动联动调用 image_generate 生成首帧。",
      input_schema: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "镜头运动、主体动作与画面描述" },
          model: { type: "string", description: "可选指定上游生视频模型 ID（省略则使用插件默认模型）" },
          mode: {
            type: "string",
            enum: ["text2video", "image2video", "keyframes"],
            description: "生成模式（传入首尾帧资产时会自动识别）",
          },
          durationSec: { type: "number", description: "目标时长秒数（2–30，默认 5）" },
          aspectRatio: { type: "string", description: "画面比例（如 16:9、9:16、1:1）" },
          firstFrameAssetId: { type: "string", description: "首帧图片资产 ID（med_...）" },
          lastFrameAssetId: { type: "string", description: "尾帧图片资产 ID（med_...）" },
          autoGenerateFirstFrame: {
            type: "boolean",
            description: "为 true 且未提供 firstFrameAssetId 时，先自动联动调用 image_generate 生成首帧图",
          },
          firstFramePrompt: { type: "string", description: "自动生成首帧图时的专属描述（省略则复用 prompt）" },
          label: { type: "string", description: "视频展示名称" },
        },
        required: ["prompt"],
      },
      async execute(input, ctx) {
        const prompt = typeof input.prompt === "string" ? input.prompt.trim().slice(0, 2000) : "";
        if (!prompt) throw new Error("需要提供视频生成描述 prompt");

        const baseUrl = trimBaseUrl(ctx.getConfig("baseUrl"));
        const apiKey = ctx.getSecret("apiKey")?.trim() ?? "";
        const provider = resolveProvider(ctx);
        const model =
          (typeof input.model === "string" && input.model.trim()) ||
          (typeof ctx.getConfig("model") === "string" && String(ctx.getConfig("model")).trim()) ||
          DEFAULT_VIDEO_MODEL;
        if (!baseUrl || !apiKey) {
          throw new Error("NEEDS_CONFIG: 请先在插件中心填写「AI 生视频」的服务地址与 API 密钥");
        }

        const durationSec = clampInt(
          input.durationSec,
          DEFAULT_VIDEO_DURATION_SEC,
          MIN_VIDEO_DURATION_SEC,
          MAX_VIDEO_DURATION_SEC,
        );
        const aspectRatio =
          typeof input.aspectRatio === "string" && input.aspectRatio.trim() ? input.aspectRatio.trim() : "16:9";

        let firstFrameAssetId =
          typeof input.firstFrameAssetId === "string" && input.firstFrameAssetId.trim()
            ? input.firstFrameAssetId.trim()
            : undefined;
        const lastFrameAssetId =
          typeof input.lastFrameAssetId === "string" && input.lastFrameAssetId.trim()
            ? input.lastFrameAssetId.trim()
            : undefined;

        if (!firstFrameAssetId && input.autoGenerateFirstFrame === true) {
          const framePrompt =
            typeof input.firstFramePrompt === "string" && input.firstFramePrompt.trim()
              ? input.firstFramePrompt.trim()
              : prompt;
          const generated = await ctx.invokePluginTool("image_generate", {
            prompt: framePrompt,
            aspectRatio,
            label: "视频首帧关键图",
            tags: ["video-keyframe"],
          });
          const genAssetId =
            (typeof generated.data?.assetId === "string" && generated.data.assetId) ||
            generated.media?.[0]?.assetId;
          if (!genAssetId) {
            throw new Error("自动联动生成首帧图未返回有效 assetId");
          }
          firstFrameAssetId = genAssetId;
        }

        let firstFrameDataUri: string | undefined;
        let lastFrameDataUri: string | undefined;
        if (firstFrameAssetId) {
          const asset = await ctx.getMediaAsset(firstFrameAssetId);
          if (!asset) throw new Error(`未找到首帧图片资产：${firstFrameAssetId}`);
          firstFrameDataUri = bytesToDataUri(asset.bytes, asset.record.mimeType);
        }
        if (lastFrameAssetId) {
          const asset = await ctx.getMediaAsset(lastFrameAssetId);
          if (!asset) throw new Error(`未找到尾帧图片资产：${lastFrameAssetId}`);
          lastFrameDataUri = bytesToDataUri(asset.bytes, asset.record.mimeType);
        }

        const mode =
          input.mode === "text2video" || input.mode === "image2video" || input.mode === "keyframes"
            ? input.mode
            : firstFrameDataUri && lastFrameDataUri
              ? "keyframes"
              : firstFrameDataUri
                ? "image2video"
                : "text2video";

        const endpoint = provider === "async_http" ? `${baseUrl}/jobs` : `${baseUrl}/videos/generations`;
        const res = await ctx.fetchSafe(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            mode,
            prompt,
            duration_sec: durationSec,
            aspect_ratio: aspectRatio,
            ...(firstFrameDataUri ? { first_frame: firstFrameDataUri, first_frame_asset_id: firstFrameAssetId } : {}),
            ...(lastFrameDataUri ? { last_frame: lastFrameDataUri, last_frame_asset_id: lastFrameAssetId } : {}),
          }),
          timeoutMs: VIDEO_REQUEST_TIMEOUT_MS,
        });
        if (!res.ok) {
          const errText = (await res.text()).slice(0, 200);
          throw new Error(`提交生视频任务失败（HTTP ${res.status}）：${errText}`);
        }

        const payload = await res.json<Record<string, unknown>>();
        const jobId =
          (typeof payload.jobId === "string" && payload.jobId) ||
          (typeof payload.job_id === "string" && payload.job_id) ||
          (typeof payload.id === "string" && payload.id) ||
          `vjob_${Date.now()}`;
        const status =
          typeof payload.status === "string" && payload.status.trim() ? payload.status.trim() : "queued";
        const label =
          (typeof input.label === "string" && input.label.trim().slice(0, 80)) || "AI 生成视频";

        const immediateAsset =
          status === "succeeded"
            ? await persistVideoPayload(payload, ctx, { jobId, label, durationSec })
            : null;

        return {
          out: JSON.stringify({
            ok: true,
            jobId,
            status,
            mode,
            durationSec,
            aspectRatio,
            ...(firstFrameAssetId ? { firstFrameAssetId } : {}),
            ...(lastFrameAssetId ? { lastFrameAssetId } : {}),
            ...(immediateAsset ? { assetId: immediateAsset.assetId, url: immediateAsset.url } : {}),
          }),
          step: immediateAsset ? `生成了视频「${label}」` : `已提交视频任务 ${jobId}（${mode}）`,
          data: {
            jobId,
            status,
            mode,
            model,
            ...(firstFrameAssetId ? { firstFrameAssetId } : {}),
            ...(lastFrameAssetId ? { lastFrameAssetId } : {}),
            ...(immediateAsset ? { assetId: immediateAsset.assetId, url: immediateAsset.url } : {}),
          },
          ...(immediateAsset ? { media: [immediateAsset] } : {}),
        };
      },
    },
    {
      name: "video_job_status",
      description:
        "轮询异步视频任务状态（queued / running / succeeded / failed）；任务成功后自动下载并落盘 MP4 资产返回可内联播放链接。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "video_generate 返回的任务 ID" },
          label: { type: "string", description: "视频展示名称" },
          durationSec: { type: "number", description: "可选时长元数据" },
        },
        required: ["jobId"],
      },
      async execute(input, ctx) {
        const jobId = typeof input.jobId === "string" ? input.jobId.trim() : "";
        if (!jobId) throw new Error("需要提供任务 ID jobId");
        const baseUrl = trimBaseUrl(ctx.getConfig("baseUrl"));
        const apiKey = ctx.getSecret("apiKey")?.trim() ?? "";
        const provider = resolveProvider(ctx);
        if (!baseUrl || !apiKey) {
          throw new Error("NEEDS_CONFIG: 请先在插件中心填写「AI 生视频」的服务地址与 API 密钥");
        }

        const endpoint =
          provider === "async_http"
            ? `${baseUrl}/jobs/${encodeURIComponent(jobId)}`
            : `${baseUrl}/videos/generations/${encodeURIComponent(jobId)}`;
        const res = await ctx.fetchSafe(endpoint, {
          method: "GET",
          headers: { authorization: `Bearer ${apiKey}` },
          timeoutMs: VIDEO_REQUEST_TIMEOUT_MS,
        });
        if (!res.ok) {
          const errText = (await res.text()).slice(0, 200);
          throw new Error(`查询视频任务状态失败（HTTP ${res.status}）：${errText}`);
        }
        const payload = await res.json<Record<string, unknown>>();
        const rawStatus = typeof payload.status === "string" ? payload.status.toLowerCase() : "running";
        const status: "queued" | "running" | "succeeded" | "failed" =
          rawStatus === "succeeded" || rawStatus === "completed" || rawStatus === "done"
            ? "succeeded"
            : rawStatus === "failed" || rawStatus === "error"
              ? "failed"
              : rawStatus === "queued" || rawStatus === "pending"
                ? "queued"
                : "running";
        const progress =
          typeof payload.progress === "number" && Number.isFinite(payload.progress)
            ? Math.max(0, Math.min(100, Math.round(payload.progress)))
            : status === "succeeded"
              ? 100
              : status === "queued"
                ? 0
                : 50;

        const label =
          (typeof input.label === "string" && input.label.trim().slice(0, 80)) || `AI 视频 ${jobId.slice(0, 12)}`;
        const durationSec =
          typeof input.durationSec === "number" && Number.isFinite(input.durationSec)
            ? input.durationSec
            : typeof payload.duration_sec === "number"
              ? payload.duration_sec
              : undefined;

        const asset =
          status === "succeeded"
            ? await persistVideoPayload(payload, ctx, { jobId, label, durationSec })
            : null;

        return {
          out: JSON.stringify({
            ok: status !== "failed",
            jobId,
            status,
            progress,
            ...(typeof payload.error === "string" ? { error: payload.error } : {}),
            ...(asset
              ? {
                  assetId: asset.assetId,
                  url: asset.url,
                  mimeType: asset.mimeType,
                  bytes: asset.bytes,
                  label: asset.label,
                }
              : {}),
          }),
          step: asset ? `视频已生成并落盘（${asset.assetId}）` : `查询视频任务 ${jobId}：${status} (${progress}%)`,
          data: {
            jobId,
            status,
            progress,
            ...(asset ? { assetId: asset.assetId, url: asset.url, mimeType: asset.mimeType, bytes: asset.bytes } : {}),
          },
          ...(asset ? { media: [asset] } : {}),
        };
      },
    },
    {
      name: "video_storyboard",
      description: "将创意脚本拆解为多镜头分镜表（镜头运动、时长、视觉提示词与转场），适合先定分镜再渲染。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          concept: { type: "string", description: "视频主题或剧情梗概" },
          shotCount: { type: "number", description: "镜头数量（2–8，默认 4）" },
          totalDurationSec: { type: "number", description: "总时长秒数（4–60，默认 16）" },
          style: { type: "string", description: "整体美术与摄影风格" },
        },
        required: ["concept"],
      },
      async execute(input) {
        const concept = typeof input.concept === "string" ? input.concept.trim().slice(0, 600) : "";
        if (!concept) throw new Error("需要提供视频主题 concept");
        const shotCount = clampInt(input.shotCount, DEFAULT_STORYBOARD_SHOTS, MIN_STORYBOARD_SHOTS, MAX_STORYBOARD_SHOTS);
        const totalDurationSec = clampInt(input.totalDurationSec, shotCount * 4, 4, 60);
        const style = typeof input.style === "string" && input.style.trim() ? input.style.trim() : "cinematic soft lighting";
        const perShot = Math.max(2, Math.round(totalDurationSec / shotCount));
        const stages = ["opening establish", "subject action", "detail highlight", "climax motion", "warm closing"];
        const shots = Array.from({ length: shotCount }, (_, idx) => ({
          shotIndex: idx + 1,
          durationSec: perShot,
          cameraMove: CAMERA_MOVES[idx % CAMERA_MOVES.length],
          stage: stages[Math.min(idx, stages.length - 1)],
          visualPrompt: `Shot ${idx + 1}/${shotCount} (${stages[Math.min(idx, stages.length - 1)]}): ${concept}, ${CAMERA_MOVES[idx % CAMERA_MOVES.length]}, ${style}`,
          transition: idx === shotCount - 1 ? "gentle fade out" : "smooth cut",
        }));

        return {
          out: JSON.stringify({ ok: true, concept, totalDurationSec, shotCount, style, shots }),
          step: `规划了 ${shotCount} 镜分镜表`,
          data: { concept, totalDurationSec, shotCount, style, shots },
        };
      },
    },
  ],
  promptHint(ctx) {
    const ready = Boolean(trimBaseUrl(ctx.getConfig("baseUrl")) && ctx.getSecret("apiKey"));
    return ready
      ? "video_generate / video_job_status / video_storyboard（AI 生视频已就绪：可先用 video_storyboard 规划分镜，或传 firstFrameAssetId / autoGenerateFirstFrame=true 联动 image_generate 生成首帧后出片）"
      : "video_storyboard（AI 生视频尚未填写 API 密钥，可先用 video_storyboard 规划分镜表并提醒主人在插件中心补充参数）";
  },
  healthCheck(ctx) {
    const baseUrl = trimBaseUrl(ctx.getConfig("baseUrl"));
    const apiKey = ctx.getSecret("apiKey")?.trim() ?? "";
    if (!baseUrl || !apiKey) {
      return {
        ok: false,
        state: "needs_config",
        message: "待填写服务地址与 API 密钥",
      };
    }
    return {
      ok: true,
      state: "ready",
      message: `已就绪（${resolveProvider(ctx)} · ${(ctx.getConfig("model") as string) || DEFAULT_VIDEO_MODEL}）`,
    };
  },
});

export default manifest;
