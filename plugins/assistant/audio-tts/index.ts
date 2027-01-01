import {
  defineAssistantPlugin,
  type AssistantPluginContext,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../../packages/protocol/src/public/plugin-sdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

const DEFAULT_TTS_MODEL = "tts-1";
const DEFAULT_TTS_VOICE = "alloy";
const TTS_TIMEOUT_MS = 30_000;
const MAX_TTS_INPUT_CHARS = 4000;
const APPROX_CHARS_PER_SECOND = 4.5;

const PRESET_VOICES = [
  { id: "alloy", label: "Alloy（中性自然）", language: "multi" },
  { id: "nova", label: "Nova（明快清亮）", language: "multi" },
  { id: "shimmer", label: "Shimmer（柔和温暖）", language: "multi" },
  { id: "echo", label: "Echo（沉稳清晰）", language: "multi" },
  { id: "fable", label: "Fable（叙事表现力）", language: "multi" },
  { id: "onyx", label: "Onyx（低沉磁性）", language: "multi" },
] as const;

const MIME_BY_FORMAT: Readonly<Record<string, string>> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  opus: "audio/opus",
  ogg: "audio/ogg",
};

function trimBaseUrl(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
}

function resolveProvider(ctx: Pick<AssistantPluginContext, "getConfig">): "openai_compat" | "custom_http" {
  return ctx.getConfig("provider") === "custom_http" ? "custom_http" : "openai_compat";
}

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "tts_speak",
      description: "将文本合成为自然语音音频（MP3/WAV/Opus）并落盘到媒体库，返回可直接内联播放的音频附件。",
      input_schema: {
        type: "object",
        properties: {
          text: { type: "string", description: "要朗读的文本内容（最多 4000 字）" },
          model: { type: "string", description: "可选指定上游语音模型 ID（省略则使用插件默认模型）" },
          voice: { type: "string", description: "音色名称（默认使用插件默认音色）" },
          speed: { type: "number", description: "语速（0.5–2.0，默认 1.0）" },
          format: { type: "string", enum: ["mp3", "wav", "opus"], description: "输出音频格式（默认 mp3）" },
          label: { type: "string", description: "音频展示名称" },
        },
        required: ["text"],
      },
      async execute(input, ctx) {
        const text = typeof input.text === "string" ? input.text.trim().slice(0, MAX_TTS_INPUT_CHARS) : "";
        if (!text) throw new Error("需要提供要合成的文本 text");

        const baseUrl = trimBaseUrl(ctx.getConfig("baseUrl"));
        const apiKey = ctx.getSecret("apiKey")?.trim() ?? "";
        if (!baseUrl || !apiKey) {
          throw new Error("NEEDS_CONFIG: 请先在插件中心填写「语音合成配音」的服务地址与 API 密钥");
        }

        const provider = resolveProvider(ctx);
        const model =
          (typeof input.model === "string" && input.model.trim()) ||
          (typeof ctx.getConfig("model") === "string" && String(ctx.getConfig("model")).trim()) ||
          DEFAULT_TTS_MODEL;
        const voice =
          (typeof input.voice === "string" && input.voice.trim()) ||
          (typeof ctx.getConfig("defaultVoice") === "string" && String(ctx.getConfig("defaultVoice")).trim()) ||
          DEFAULT_TTS_VOICE;
        const speed =
          typeof input.speed === "number" && Number.isFinite(input.speed)
            ? Math.max(0.5, Math.min(2.0, input.speed))
            : 1.0;
        const format =
          input.format === "wav" || input.format === "opus" ? input.format : "mp3";

        const endpoint = provider === "custom_http" ? baseUrl : `${baseUrl}/audio/speech`;
        const res = await ctx.fetchSafe(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            input: text,
            voice,
            speed,
            response_format: format,
          }),
          timeoutMs: TTS_TIMEOUT_MS,
        });
        if (!res.ok) {
          const errText = (await res.text()).slice(0, 200);
          throw new Error(`语音合成失败（HTTP ${res.status}）：${errText}`);
        }

        let audioBytes: Uint8Array;
        let mimeType = MIME_BY_FORMAT[format] ?? "audio/mpeg";
        if (res.contentType.includes("application/json")) {
          const json = await res.json<Record<string, unknown>>();
          const b64 =
            (typeof json.audio_base64 === "string" && json.audio_base64) ||
            (typeof json.audioBase64 === "string" && json.audioBase64) ||
            (typeof json.data === "string" && json.data);
          if (!b64) throw new Error("语音合成服务返回 JSON 中缺少音频数据");
          audioBytes = new Uint8Array(Buffer.from(b64.replace(/^data:[^;,]+;base64,/i, ""), "base64"));
          if (typeof json.mimeType === "string" && json.mimeType.startsWith("audio/")) {
            mimeType = json.mimeType;
          }
        } else {
          audioBytes = await res.bytes();
          const ct = res.contentType.split(";")[0]?.trim();
          if (ct && ct.startsWith("audio/")) mimeType = ct;
        }

        const durationSec = Math.max(1, Math.round(text.length / (APPROX_CHARS_PER_SECOND * speed)));
        const label =
          (typeof input.label === "string" && input.label.trim().slice(0, 80)) ||
          `语音播报 · ${voice}`;

        const asset = await ctx.saveMediaAsset({
          bytes: audioBytes,
          mimeType,
          kind: "audio",
          label,
          caption: text.slice(0, 80),
          durationSec,
          tags: ["tts", voice, format],
          metadata: { model, voice, speed, provider },
        });

        return {
          out: JSON.stringify({
            ok: true,
            assetId: asset.assetId,
            url: asset.url,
            mimeType: asset.mimeType,
            bytes: asset.bytes,
            durationSec,
            voice,
          }),
          step: `合成了语音「${label}」`,
          data: { assetId: asset.assetId, url: asset.url, voice, durationSec, model },
          media: [asset],
        };
      },
    },
    {
      name: "tts_list_voices",
      description: "查看当前语音合成插件可用的内置音色列表与默认音色。",
      readOnly: true,
      input_schema: {
        type: "object",
        properties: {},
      },
      async execute(_input, ctx) {
        const defaultVoice =
          (typeof ctx.getConfig("defaultVoice") === "string" && String(ctx.getConfig("defaultVoice")).trim()) ||
          DEFAULT_TTS_VOICE;
        return {
          out: JSON.stringify({
            ok: true,
            defaultVoice,
            voices: PRESET_VOICES,
          }),
          step: `列出了 ${PRESET_VOICES.length} 种可用音色`,
          data: { defaultVoice, voices: [...PRESET_VOICES] },
        };
      },
    },
  ],
  promptHint(ctx) {
    const ready = Boolean(trimBaseUrl(ctx.getConfig("baseUrl")) && ctx.getSecret("apiKey"));
    return ready
      ? "tts_speak / tts_list_voices（语音合成已就绪：可把摘要或脚本合成可内联播放的音频）"
      : "tts_list_voices（语音合成尚未填写 API 密钥，提醒主人在插件中心填写服务地址与密钥后即可合成配音）";
  },
  healthCheck(ctx) {
    const baseUrl = trimBaseUrl(ctx.getConfig("baseUrl"));
    const apiKey = ctx.getSecret("apiKey")?.trim() ?? "";
    if (!baseUrl || !apiKey) {
      return { ok: false, state: "needs_config", message: "待填写服务地址与 API 密钥" };
    }
    return {
      ok: true,
      state: "ready",
      message: `已就绪（${(ctx.getConfig("model") as string) || DEFAULT_TTS_MODEL}）`,
    };
  },
});

export default manifest;
