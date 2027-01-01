import {
  defineAssistantPlugin,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../../packages/protocol/src/public/plugin-sdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };
import {
  buildReusedCompletedPollResult,
  buildReusedSubmitResult,
  buildVideoJobCacheKey,
  buildVideoSubmitFingerprint,
  clearSubmitSlot,
  findReusableCompletedJob,
  getSubmitSlot,
  getTurnKeyframesRejection,
  getVideoExecMeta,
  getVideoLedger,
  hasExplicitUploadedPhotoVideoIntent,
  isAmbiguousTransportFailure,
  markTurnKeyframesRejected,
  notifyObservedVideoJob,
  notifyVideoTurnRefusal,
  rememberCompletedJob,
  setSubmitSlot,
} from "./videoIdempotency.ts";
import { assertValidVideoKeyframeAsset } from "./videoMediaValidation.ts";
import {
  extractVideoDurationSec,
  extractVideoError,
  extractVideoJobId,
  extractVideoProgress,
  normalizeVideoJobStatus,
  persistVideoPayload,
  pollVideoJob,
  resolveVideoApiRoot,
  resolveVideoProvider,
  submitVideoJob,
  trimBaseUrl,
  type VideoApiFlavor,
} from "./videoWire.ts";

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

const DEFAULT_VIDEO_MODEL = "video-gen-1";
const DEFAULT_VIDEO_DURATION_SEC = 5;
const MIN_VIDEO_DURATION_SEC = 2;
const MAX_VIDEO_DURATION_SEC = 30;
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

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

function parseApiFlavor(raw: unknown): VideoApiFlavor | undefined {
  if (raw === "openai_generations" || raw === "openai_videos" || raw === "async_jobs" || raw === "async_tasks") {
    return raw;
  }
  return undefined;
}

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "video_generate",
      description:
        "提交文生视频（text2video）、图生视频（image2video）或首尾帧（keyframes）生成任务；兼容 /videos/generations、标准 OpenAI /videos 与异步 /jobs /tasks 接口，支持引用 firstFrameAssetId/lastFrameAssetId 或 autoGenerateFirstFrame=true 自动联动 image_generate 生成首帧。",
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
          firstFrameAssetId: { type: "string", description: "首帧图片资产 ID（支持插件生成的 med_... 与用户上传图片附件 att_...）" },
          lastFrameAssetId: { type: "string", description: "尾帧图片资产 ID（支持插件生成的 med_... 与用户上传图片附件 att_...）" },
          autoGenerateFirstFrame: {
            type: "boolean",
            description: "为 true 且未提供 firstFrameAssetId 时，先自动联动调用 image_generate 生成首帧图",
          },
          firstFramePrompt: { type: "string", description: "自动生成首帧图时的专属描述（省略则复用 prompt）" },
          regenerate: {
            type: "boolean",
            description: "仅在用户明确要求重新生成一版时设为 true（默认 false，同轮重复调用自动防重）",
          },
          label: { type: "string", description: "视频展示名称" },
        },
        required: ["prompt"],
      },
      async execute(input, ctx) {
        const execMeta = getVideoExecMeta(ctx);
        if (execMeta?.signal?.aborted) throw new Error("cancelled");

        const prompt = typeof input.prompt === "string" ? input.prompt.trim().slice(0, 2000) : "";
        if (!prompt) throw new Error("需要提供视频生成描述 prompt");

        const baseUrl = trimBaseUrl(ctx.getConfig("baseUrl"));
        const apiKey = ctx.getSecret("apiKey")?.trim() ?? "";
        const provider = resolveVideoProvider(ctx);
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
        const autoFirst = !firstFrameAssetId && input.autoGenerateFirstFrame === true;
        const explicitMode =
          input.mode === "text2video" || input.mode === "image2video" || input.mode === "keyframes"
            ? input.mode
            : undefined;

        // If the user explicitly uploaded a single photo in THIS turn and asked to animate it as first frame,
        // prevent silent text2video downgrade when the model omitted firstFrameAssetId (and did not set explicit mode).
        if (
          !firstFrameAssetId &&
          !lastFrameAssetId &&
          !autoFirst &&
          explicitMode === undefined &&
          execMeta?.currentTurnImageAttachmentIds?.length === 1 &&
          hasExplicitUploadedPhotoVideoIntent(execMeta.userQuery)
        ) {
          firstFrameAssetId = execMeta.currentTurnImageAttachmentIds[0];
        }

        // Pre-validate mode & frame requirements before any network call or keyframe generation.
        if (explicitMode === "keyframes" && (!lastFrameAssetId || (!firstFrameAssetId && !autoFirst))) {
          throw new Error("首尾帧（keyframes）模式必须同时提供首帧图片 firstFrameAssetId 与尾帧图片 lastFrameAssetId");
        }
        if (explicitMode === "image2video" && !firstFrameAssetId && !autoFirst) {
          throw new Error("图生视频（image2video）模式必须提供首帧图片 firstFrameAssetId 或开启 autoGenerateFirstFrame");
        }
        if (lastFrameAssetId && !firstFrameAssetId && !autoFirst) {
          throw new Error("提供尾帧图片 lastFrameAssetId 时必须同时提供首帧图片 firstFrameAssetId");
        }

        const resolvedMode =
          explicitMode ??
          ((firstFrameAssetId || autoFirst) && lastFrameAssetId
            ? "keyframes"
            : firstFrameAssetId || autoFirst
              ? "image2video"
              : "text2video");

        const apiRoot = resolveVideoApiRoot(baseUrl, provider);
        const ledger = getVideoLedger(ctx);
        const explicitRegenerate = input.regenerate === true;

        // Prevent same-turn silent tail-frame downgrade after a dual-frame protocol refusal (0 extra POSTs).
        const priorKeyframesRejection = getTurnKeyframesRejection(ledger, execMeta?.turnId);
        if (priorKeyframesRejection && !lastFrameAssetId && !explicitRegenerate) {
          const blockMsg =
            "本轮此前因服务不支持尾帧已停止首尾帧（keyframes）提交；未获用户新一轮明确同意前，禁止同轮私自去掉尾帧降级提交。请先向用户说明限制，由用户确认后再改为单帧提交。";
          notifyVideoTurnRefusal(ctx, { code: "dual_frame_fallback_unsupported", message: priorKeyframesRejection.reason });
          throw new Error(blockMsg);
        }
        const { turnScopedKey, idempotencyKey: baseIdempotencyKey } = buildVideoSubmitFingerprint({
          turnId: execMeta?.turnId,
          provider,
          apiRoot,
          model,
          mode: resolvedMode,
          prompt,
          durationSec,
          aspectRatio,
          firstFrameAssetId: firstFrameAssetId ?? (autoFirst ? `auto:${String(input.firstFramePrompt ?? prompt)}` : undefined),
          lastFrameAssetId,
        });
        const idempotencyKey = explicitRegenerate ? `${baseIdempotencyKey}-r${Date.now().toString(36)}` : baseIdempotencyKey;
        const dedupKey = explicitRegenerate ? null : turnScopedKey;

        const existingSlot = getSubmitSlot(ledger, dedupKey);
        if (existingSlot?.state === "submitted") {
          return buildReusedSubmitResult(existingSlot.record, execMeta?.turnId);
        }
        if (existingSlot?.state === "in_flight") {
          await existingSlot.promise;
          const settled = getSubmitSlot(ledger, dedupKey);
          if (settled?.state === "submitted") {
            return buildReusedSubmitResult(settled.record, execMeta?.turnId);
          }
          if (settled?.state === "ambiguous_timeout") {
            throw new Error(settled.errorMessage);
          }
        }
        if (existingSlot?.state === "ambiguous_timeout") {
          throw new Error(existingSlot.errorMessage);
        }

        const runSubmission = async () => {
          if (autoFirst) {
            if (!ctx.isPluginEnabled("image-gen")) {
              if (execMeta?.imageAutoBlockedByPolicy) {
                throw new Error(
                  "当前对话不支持在生视频步骤中自动触发额外生图扣费；请先单独让用户确认生成首帧图片，再将已生成的图片编号传给 firstFrameAssetId 制作视频",
                );
              }
              throw new Error("NEEDS_CONFIG: 自动生成首帧需要先在插件中心启用并配置「AI 生图（image-gen）」");
            }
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

          let firstFrame: { assetId: string; bytes: Uint8Array; mimeType: string } | undefined;
          let lastFrame: { assetId: string; bytes: Uint8Array; mimeType: string } | undefined;
          if (firstFrameAssetId) {
            const asset = await ctx.getMediaAsset(firstFrameAssetId);
            if (!asset) throw new Error(`未找到首帧图片资产：${firstFrameAssetId}`);
            assertValidVideoKeyframeAsset(asset, "首帧素材");
            firstFrame = { assetId: firstFrameAssetId, bytes: asset.bytes, mimeType: asset.record.mimeType };
          }
          if (lastFrameAssetId) {
            const asset = await ctx.getMediaAsset(lastFrameAssetId);
            if (!asset) throw new Error(`未找到尾帧图片资产：${lastFrameAssetId}`);
            assertValidVideoKeyframeAsset(asset, "尾帧素材");
            lastFrame = { assetId: lastFrameAssetId, bytes: asset.bytes, mimeType: asset.record.mimeType };
          }

          const { payload, apiFlavor, rootUrl } = await submitVideoJob(
            {
              provider,
              baseUrl,
              apiKey,
              model,
              mode: resolvedMode,
              prompt,
              durationSec,
              aspectRatio,
              idempotencyKey,
              firstFrame,
              lastFrame,
            },
            ctx,
          );

          const status = normalizeVideoJobStatus(payload, "queued");
          if (status === "failed") {
            const detail = extractVideoError(payload);
            throw new Error(detail ? `上游拒绝视频任务：${detail}` : "上游返回视频任务失败");
          }

          const rawJobId = extractVideoJobId(payload);
          const label =
            (typeof input.label === "string" && input.label.trim().slice(0, 80)) || "AI 生成视频";
          const effectiveDuration = extractVideoDurationSec(payload) ?? durationSec;

          const immediateAsset =
            status === "succeeded"
              ? await persistVideoPayload(payload, ctx, {
                  jobId: rawJobId ?? `sync_${Date.now()}`,
                  label,
                  durationSec: effectiveDuration,
                  apiKey,
                  apiFlavor,
                  rootUrl,
                  requirePlayableTrack: execMeta?.strictMediaDelivery === true,
                })
              : null;

          if (status === "succeeded" && !immediateAsset) {
            throw new Error("上游标记视频已完成，但未返回可下载的视频文件或有效视频链接");
          }
          if (!rawJobId && !immediateAsset) {
            throw new Error("上游未返回有效任务 ID（jobId / task_id / id），请检查接口协议兼容性");
          }

          const jobId = rawJobId ?? immediateAsset!.assetId;
          notifyObservedVideoJob(ctx, { toolName: "video_generate", jobId, status });

          if (immediateAsset) {
            rememberCompletedJob(ledger, buildVideoJobCacheKey(provider, rootUrl, jobId), immediateAsset, {
              apiFlavor,
              durationSec: effectiveDuration,
              turnId: execMeta?.turnId,
            });
          }

          setSubmitSlot(ledger, dedupKey, {
            state: "submitted",
            idempotencyKey,
            record: {
              jobId,
              status,
              mode: resolvedMode,
              model,
              apiFlavor,
              durationSec: effectiveDuration,
              aspectRatio,
              firstFrameAssetId,
              lastFrameAssetId,
              immediateAsset: immediateAsset ?? undefined,
              deliveredTurns: new Set(immediateAsset && execMeta?.turnId ? [execMeta.turnId] : []),
            },
          });

          return {
            out: JSON.stringify({
              ok: true,
              jobId,
              status,
              mode: resolvedMode,
              apiFlavor,
              idempotencyKey,
              durationSec: effectiveDuration,
              aspectRatio,
              ...(firstFrameAssetId ? { firstFrameAssetId } : {}),
              ...(lastFrameAssetId ? { lastFrameAssetId } : {}),
              ...(immediateAsset ? { assetId: immediateAsset.assetId, url: immediateAsset.url } : {}),
            }),
            step: immediateAsset ? `生成了视频「${label}」` : `已提交视频任务 ${jobId}（${resolvedMode}）`,
            data: {
              jobId,
              status,
              mode: resolvedMode,
              model,
              apiFlavor,
              idempotencyKey,
              ...(firstFrameAssetId ? { firstFrameAssetId } : {}),
              ...(lastFrameAssetId ? { lastFrameAssetId } : {}),
              ...(immediateAsset ? { assetId: immediateAsset.assetId, url: immediateAsset.url } : {}),
            },
            ...(immediateAsset ? { media: [immediateAsset] } : {}),
          };
        };

        const pending = runSubmission();
        setSubmitSlot(ledger, dedupKey, { state: "in_flight", idempotencyKey, promise: pending });

        try {
          return await pending;
        } catch (err) {
          if (execMeta?.signal?.aborted) {
            clearSubmitSlot(ledger, dedupKey);
            throw new Error("cancelled");
          }
          if ((err as { code?: unknown })?.code === "DUAL_FRAME_FALLBACK_UNSUPPORTED" && lastFrameAssetId) {
            const reason = err instanceof Error ? err.message : String(err);
            markTurnKeyframesRejected(ledger, execMeta?.turnId, { firstFrameAssetId, lastFrameAssetId, reason });
            notifyVideoTurnRefusal(ctx, { code: "dual_frame_fallback_unsupported", message: reason });
            clearSubmitSlot(ledger, dedupKey);
            throw err;
          }
          if (isAmbiguousTransportFailure(err)) {
            const msg = `视频任务提交请求超时或结果未知（Idempotency-Key: ${idempotencyKey}），上游可能已受理，已阻止本轮重复提交以防重复扣费；请先核查任务状态或向用户确认后再重发`;
            setSubmitSlot(ledger, dedupKey, { state: "ambiguous_timeout", idempotencyKey, errorMessage: msg });
            throw new Error(msg);
          }
          clearSubmitSlot(ledger, dedupKey);
          throw err;
        }
      },
    },
    {
      name: "video_job_status",
      description:
        "轮询异步视频任务状态（queued / running / succeeded / failed）；任务成功后自动校验并落盘 MP4/WebM 资产返回可内联播放链接。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "video_generate 返回的任务 ID" },
          apiFlavor: {
            type: "string",
            enum: ["openai_generations", "openai_videos", "async_jobs", "async_tasks"],
            description: "可选接口路径提示（直接复用 video_generate 返回的 apiFlavor 可避免多余探测）",
          },
          label: { type: "string", description: "视频展示名称" },
          durationSec: { type: "number", description: "可选时长元数据" },
        },
        required: ["jobId"],
      },
      async execute(input, ctx) {
        const execMeta = getVideoExecMeta(ctx);
        if (execMeta?.signal?.aborted) throw new Error("cancelled");

        const jobId = typeof input.jobId === "string" ? input.jobId.trim() : "";
        if (!jobId) throw new Error("需要提供任务 ID jobId");
        const baseUrl = trimBaseUrl(ctx.getConfig("baseUrl"));
        const apiKey = ctx.getSecret("apiKey")?.trim() ?? "";
        const provider = resolveVideoProvider(ctx);
        if (!baseUrl || !apiKey) {
          throw new Error("NEEDS_CONFIG: 请先在插件中心填写「AI 生视频」的服务地址与 API 密钥");
        }

        const apiRoot = resolveVideoApiRoot(baseUrl, provider);
        const ledger = getVideoLedger(ctx);
        const jobKey = buildVideoJobCacheKey(provider, apiRoot, jobId);

        const reusable = await findReusableCompletedJob(ledger, jobKey, jobId, ctx);
        if (reusable) {
          return buildReusedCompletedPollResult(jobId, reusable, execMeta?.turnId);
        }

        const inFlight = ledger.inFlightPolls.get(jobKey);
        if (inFlight) {
          await inFlight;
          const completedNow = await findReusableCompletedJob(ledger, jobKey, jobId, ctx);
          if (completedNow) return buildReusedCompletedPollResult(jobId, completedNow, execMeta?.turnId);
        }

        const doPoll = async () => {
          const { payload, apiFlavor, rootUrl } = await pollVideoJob(
            { provider, baseUrl, apiKey, jobId, apiFlavor: parseApiFlavor(input.apiFlavor) },
            ctx,
          );

          let status = normalizeVideoJobStatus(payload, "running");
          let progress = extractVideoProgress(payload, status);
          let errorDetail = status === "failed" ? extractVideoError(payload) : undefined;

          const label =
            (typeof input.label === "string" && input.label.trim().slice(0, 80)) || `AI 视频 ${jobId.slice(0, 12)}`;
          const durationSec =
            typeof input.durationSec === "number" && Number.isFinite(input.durationSec)
              ? input.durationSec
              : extractVideoDurationSec(payload);

          const asset =
            status === "succeeded"
              ? await persistVideoPayload(payload, ctx, {
                  jobId,
                  label,
                  durationSec,
                  apiKey,
                  apiFlavor,
                  rootUrl,
                  requirePlayableTrack: execMeta?.strictMediaDelivery === true,
                })
              : null;

          // Never report succeeded/100% when upstream claimed completion without returning any downloadable video.
          if (status === "succeeded" && !asset) {
            status = "failed";
            progress = 0;
            errorDetail = errorDetail || "上游标记任务已完成，但未返回可下载的视频文件或视频链接";
          }

          notifyObservedVideoJob(ctx, { toolName: "video_job_status", jobId, status });

          if (asset) {
            rememberCompletedJob(ledger, jobKey, asset, {
              apiFlavor,
              durationSec: asset.durationSec ?? durationSec,
              turnId: execMeta?.turnId,
            });
          }

          return {
            out: JSON.stringify({
              ok: status !== "failed",
              jobId,
              status,
              progress,
              apiFlavor,
              ...(errorDetail ? { error: errorDetail } : {}),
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
            step: asset
              ? `视频已生成并落盘（${asset.assetId}）`
              : status === "failed"
                ? `视频任务 ${jobId} 失败${errorDetail ? `：${errorDetail}` : ""}`
                : `查询视频任务 ${jobId}：${status} (${progress}%)`,
            data: {
              jobId,
              status,
              progress,
              apiFlavor,
              ...(errorDetail ? { error: errorDetail } : {}),
              ...(asset ? { assetId: asset.assetId, url: asset.url, mimeType: asset.mimeType, bytes: asset.bytes } : {}),
            },
            ...(asset ? { media: [asset] } : {}),
          };
        };

        const pollPromise = doPoll();
        ledger.inFlightPolls.set(jobKey, pollPromise);
        try {
          return await pollPromise;
        } finally {
          if (ledger.inFlightPolls.get(jobKey) === pollPromise) {
            ledger.inFlightPolls.delete(jobKey);
          }
        }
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
      ? "video_generate / video_job_status / video_storyboard（AI 生视频参数已填，未联网验证；可先规划分镜，或传首/尾帧图片 ID（支持插件 med_... 与用户上传附件 att_...）后轮询出片）"
      : "video_storyboard（AI 生视频尚未填写服务地址与 API 密钥，可先用 video_storyboard 规划分镜表并引导在插件中心密封填写参数）";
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
      message: `参数已填写，未联网验证（${resolveVideoProvider(ctx)} · ${(ctx.getConfig("model") as string) || DEFAULT_VIDEO_MODEL}）`,
    };
  },
});

export default manifest;
