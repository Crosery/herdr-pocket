import { createHash } from "node:crypto";
import {
  ASSISTANT_MEDIA_ASSET_ID_RE, MAX_IMAGE_PROMPT_CHARS, type AssistantItem, type AssistantItemAttachment,
  type Device, type PluginSetupCard,
} from "@herdr-pocket/protocol";
import { getSdkAssistantPlugin } from "../../../../plugins/sdkRegistry.ts";
import { ASSISTANT_ACTION_TTL_MS } from "./actionGuard.ts";
import { ASSISTANT_ATTACHMENT_ID_RE, type AssistantAttachmentStore } from "./attachments.ts";
import type { ContentBlock, ToolDef } from "./llmTypes.ts";
import type { PluginSetupContext } from "./pluginSetupState.ts";
import type { AssistantPluginMap, ImageLease, ImageOperation as Operation } from "./pluginContracts.ts";
export type { ImageLease };

const PLUGIN = "image-gen";
const REVIEW_EDIT = "确认改图";
const REVIEW_GENERATE = "确认生图";
type ToolUse = Extract<ContentBlock, { type: "tool_use" }>;
type Request = Operation | "review";
type Services = Pick<PluginSetupContext, "store" | "assistant" | "config" | "runtime">;
type Source = { id: string; mime: string; size: number; origin: "upload" | "generated" };
type Ticket = {
  services: Services; request: Request; text: string; actor: string; digest: string; createdAt: number;
  expires: number; scope: string; revision: number; reviewRequired: boolean;
};
type Job = { ticket: Ticket; name: Operation; source?: Source };
type Pending = { job: Job; draftId: string; fingerprint?: string };
type Note = { text: string; setupCard?: PluginSetupCard };
const tickets = new WeakMap<AssistantItem, Ticket>();
const pending = new WeakMap<AssistantItem, Pending>();
// Only our own successful receipt can bind a follow-up to "the previous image".
// Never infer authorization from a client-supplied file name or a global latest-asset search.
const delivered = new WeakMap<AssistantItem, { ticket: Ticket; source: Source }>();

const expired = "这次确认已失效，没有发起新的图片请求。请重新说明要做的图。";
const chooseOne = "请在同一条消息中附上一张原图和改图要求，我不会从其他会话里猜选图片。";
const failed = "没能拿到可用的图片，没有自动重试。请检查图片服务的模型、格式和额度。";

function review(name: Operation): string {
  return name === "image_edit" ? REVIEW_EDIT : REVIEW_GENERATE;
}

export function isImageOperation(name: string): name is Operation {
  return name === "image_generate" || name === "image_edit";
}

const COMPOSED_MEDIA_TOOLS = new Set(["sticker_create", "sticker_pack_create", "video_generate"]);

// Narrow this invocation only. Nested sticker/video calls inherit the same map by default,
// unless the verified owner explicitly authorized direct composed media generation (`confirm === "never"`).
export function imagePermissionsForChat(
  enabled: AssistantPluginMap,
  name: string,
  lease?: ImageLease,
  opts?: { allowComposedImageGen?: boolean },
): AssistantPluginMap {
  if (isImageOperation(name) && lease?.name !== name) throw new Error("本次没有对应的绘图请求。");
  if (!enabled[PLUGIN] || lease?.name === name || name === "image_prompt_refine") return enabled;
  if (opts?.allowComposedImageGen === true && COMPOSED_MEDIA_TOOLS.has(name)) return enabled;
  return { ...enabled, [PLUGIN]: false };
}

function asksForSomethingElse(command: string): boolean {
  // Evaluate the whole message before selecting an edit OR a generation. A newline
  // must not turn a request for advice, a condition or a refusal into authorization.
  const text = command.replace(/\s+/gu, " ");
  if (!text || /[?？]|^(?:不要|不许|别|仅|只|如何|怎么)|(?:请先|先要)(?:确认|问我|询问)/u.test(text)) return true;
  if (/(?:请勿|不必|无需|不需要|不要|别|禁止|暂不|不要先)\s*(?:真的|实际|直接|现在|自动|立即|再|给我|马上|\s)*(?:执行|提交|调用|付费|花钱|上传|改图|画|生图|生成|绘制|修改|出图|制作)/u.test(text)) return true;
  if (/(?:提示词|文案|材料清单|所需的?|教程|步骤|方法|操作说明|方案|插件|组件|脚本|代码|图库|图标库|的说明|使用说明|表情包|视频|动图)/u.test(text)) return true;
  if (/(?:图表|流程图|架构图|时序图|思维导图|柱状图|折线图|饼图|然后|并且|再帮我|发给|发送到|发布到|上传到)/u.test(text)) return true;
  return /\b(?:prompts?|instructions?|tutorial|code|diagram|then|send|post|don't|don’t|do not|without (?:actually )?generating)\b/iu.test(text);
}

/** Narrow owner commands only. A caption, help question, quoted reply, prompt-writing
 * request or compound workflow is not consent to execute an extra paid operation. */
export function imageRequest(text: string, upload: boolean): Request | undefined {
  if (text === REVIEW_GENERATE || text === REVIEW_EDIT) return "review";
  // Never authorize a prefix. Only inspect up to the actual provider limit here;
  // takeImageChat rejects oversized commands in full, before any service call.
  const command = text.slice(0, MAX_IMAGE_PROMPT_CHARS).replace(/^(?:请|麻烦|帮我|给我|帮忙|直接|小羊[，, ]*|please\s+)+/iu, "").trimStart();
  if (asksForSomethingElse(command)) return;
  const namedImage = /^(?:保留[^。！？\n]*[，,]\s*)?(?:请|帮我)?(?:把|将|给|在|对|基于|参考|按照|用|修改|编辑|重绘)?(?:上(?:一)?张|这张|刚才的|原|附)图(?:片)?/u.test(command);
  const change = /(?:换|改成|改为|更改|修改|替换|加上|添加|增加|去掉|去除|移除|擦除|修复|调整|裁剪|重绘|重画|编辑|生成|变成|扩图|放大|缩小)/u;
  if (/^(?:改图|修图|重绘|(?:edit|redraw) (?:this|the|my) (?:image|photo)\b)/iu.test(command)
      || ((namedImage || (upload && /^(?:把|将)/u.test(command))) && change.test(command))
      || (upload && /^(?:改成|改为|换成|加上|添加|去掉|擦除|替换|调整|裁剪|扩图|重新画|重画|移除|修复)/u.test(command))) return "image_edit";
  if (/^(?:画(?:一[张幅个只朵座头匹条棵片]|张|幅|个|出)|生图(?:[：:\s]|$)|(?:生成|制作|创建|绘制|设计|出)[^。！？\n]*(?:图(?:片|像)?|海报|插画|壁纸|头像|照片|封面))/u.test(command)
      || /^(?:draw|paint|(?:generate|create) (?:an? )?(?:image|picture|illustration|photo|poster)(?: of)?)\s+\S/iu.test(command)) {
    return upload ? "image_edit" : "image_generate";
  }
}

export function registerImageChat(services: Services, auth: Device, digest: string, item: AssistantItem): boolean {
  const request = imageRequest(item.text, Boolean(item.attachments?.length));
  if (!request) return false;
  tickets.set(item, {
    services, request, text: item.text, actor: auth.id, createdAt: auth.createdAt, digest,
    expires: Date.now() + ASSISTANT_ACTION_TTL_MS, revision: services.store.pluginSetup.revision(),
    scope: services.config.pluginSetupScope(PLUGIN), reviewRequired: services.assistant.settings().confirm === "always",
  });
  return true;
}

function active(t: Ticket): boolean {
  return Date.now() < t.expires && t.services.store.matchesViewerSession(t.actor, t.createdAt, t.digest)
    && t.services.store.pluginSetup.revision() === t.revision
    && t.services.config.pluginSetupScope(PLUGIN) === t.scope
    && t.services.runtime.getPlugin(PLUGIN) === getSdkAssistantPlugin(PLUGIN);
}

function sameViewer(a: Ticket, b: Ticket): boolean {
  return a.actor === b.actor && a.createdAt === b.createdAt && a.digest === b.digest &&
    a.services.store === b.services.store && a.scope === b.scope;
}

function setup(t: Ticket): Note | undefined {
  const config = t.services.config.getEffectivePluginConfig(PLUGIN);
  const configured = Boolean(config.secrets.apiKey?.trim() && config.values.baseUrl);
  if (configured && t.services.assistant.settings().plugins?.[PLUGIN]) return;
  const summary = configured ? "图片服务还未启用。请先查看配置，再决定是否开启。" :
    "图片服务还没有可用的配置。请在插件详情里设置，不要把密钥发到对话里。";
  return { text: summary, setupCard: {
    kind: "plugin_setup", pluginId: PLUGIN, title: "图片生成", summary, mayIncurCost: true,
    goal: "configure_and_enable", verificationLevel: configured ? "static_config" : "unverified",
    action: configured ? "review" : "open_details", requiresSealedSecret: false,
  } };
}

function readSource(job: Job, store?: AssistantAttachmentStore) {
  const src = job.source;
  if (!src) return;
  if (src.origin === "upload") {
    const found = store?.readForDownload(src.id);
    if (found?.record.mime === src.mime && found.bytes.length === src.size) return { bytes: found.bytes, mimeType: src.mime };
  } else {
    const found = job.ticket.services.runtime.mediaStore.readForDownload(src.id);
    if (found?.record.pluginId === PLUGIN && found.record.mimeType === src.mime && found.bytes.length === src.size) {
      return { bytes: found.bytes, mimeType: src.mime };
    }
  }
}

function fingerprint(job: Job, store?: AssistantAttachmentStore) {
  const source = readSource(job, store);
  return source && createHash("sha256").update(source.bytes).digest("hex");
}

export interface ImageChatTurn extends ImageLease {
  prompt: string;
  tools: ToolDef[];
  accept(calls: ToolUse[]): boolean;
  receipt(attachments: readonly AssistantItemAttachment[], error: boolean): string;
  noteDelivered(item: AssistantItem): void;
}

function executable(
  job: Job, store: AssistantAttachmentStore | undefined, expected: string | undefined,
  signal: AbortSignal, current: () => boolean, reviewed: boolean,
): ImageChatTurn {
  const { name, ticket: t } = job;
  let posted = false, accepted = false;
  function check() {
    if (signal.aborted || !current() || !active(t) || setup(t) ||
        (!reviewed && t.services.assistant.settings().confirm === "always")) throw new Error(expired);
  }
  const tools: ToolDef[] = [{
    name,
    description: job.source ? "已选定本次原图。只提交用户的改图要求，可按需附带比例/尺寸/风格，不要指定文件或网址。" : "按用户要求生成一张图片。只提交原始绘图要求，可按需附带比例/尺寸/风格。",
    input_schema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        aspectRatio: { type: "string", enum: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"] },
        size: { type: "string", enum: ["512x512", "1024x1024", "1024x1536", "1536x1024", "1024x1792", "1792x1024"] },
        style: { type: "string" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  }];
  const allowedKeys = new Set(["prompt", "aspectRatio", "size", "style"]);
  const allowedRatios = new Set(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"]);
  const allowedSizes = new Set(["512x512", "1024x1024", "1024x1536", "1536x1024", "1024x1792", "1792x1024"]);
  let deliveredAsset: Source | undefined;
  return {
    name, prompt: t.text, signal, check, tools,
    accept(calls) {
      const first = calls[0], input = first?.input;
      if (accepted || calls.length !== 1 || first?.name !== name || !input || typeof input !== "object" || Array.isArray(input)) return false;
      const obj = input as Record<string, unknown>;
      if (Object.keys(obj).some((k) => !allowedKeys.has(k)) || typeof obj.prompt !== "string" || !obj.prompt.trim()) return false;
      const aspectRatio = typeof obj.aspectRatio === "string" && allowedRatios.has(obj.aspectRatio.trim()) ? obj.aspectRatio.trim() : undefined;
      const size = typeof obj.size === "string" && allowedSizes.has(obj.size.trim()) ? obj.size.trim() : undefined;
      const style = typeof obj.style === "string" && obj.style.trim() ? obj.style.trim().slice(0, 48) : undefined;
      // Preserve verified owner prompt while carrying validated non-billing presentation hints (size/aspectRatio/style).
      first.input = {
        prompt: t.text,
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(size ? { size } : {}),
        ...(style ? { style } : {}),
      };
      accepted = true;
      return true;
    },
    authorizePost() {
      check();
      if (!accepted || posted) throw new Error(expired);
      posted = true;
    },
    ...(job.source ? { readSelectedImage() {
      check();
      const src = readSource(job, store);
      if (!src || !expected || createHash("sha256").update(src.bytes).digest("hex") !== expected) throw new Error(chooseOne);
      return src;
    } } : {}),
    receipt(items, error) {
      const att = items[0];
      if (!posted || error || items.length !== 1 || att?.kind !== "image" || att.pluginId !== PLUGIN ||
          !ASSISTANT_MEDIA_ASSET_ID_RE.test(att.id) || !att.size) return failed;
      deliveredAsset = { id: att.id, size: att.size, mime: att.mime, origin: "generated" };
      return name === "image_edit" ? "改好了，下面是新图。" : "画好了，图片在下面。";
    },
    noteDelivered(item) {
      if (deliveredAsset && item.attachments?.[0]?.id === deliveredAsset.id) {
        delivered.set(item, { ticket: t, source: deliveredAsset });
      }
    },
  };
}

export function takeImageChat(
  items: AssistantItem[], user: AssistantItem | undefined, draftId: string,
  store: AssistantAttachmentStore | undefined, signal: AbortSignal, current: () => boolean,
): Note | ImageChatTurn | undefined {
  if (!user) return;
  const t = tickets.get(user);
  tickets.delete(user);
  if (!t) {
    // An unbound queued/replayed confirmation cannot be forwarded to the model as fresh consent.
    if (imageRequest(user.text, Boolean(user.attachments?.length)) && (user.attachments?.length ||
        user.text === REVIEW_EDIT || user.text === REVIEW_GENERATE)) return { text: expired };
    return;
  }
  if (user.text !== t.text || !current() || !active(t) || user !== items.at(-1)) return { text: expired };
  const previous = items.at(-2), origin = items.at(-3);
  if (t.request === "review") {
    const action = origin && pending.get(origin);
    if (origin) pending.delete(origin);
    if (!action || user.attachments?.length || previous?.id !== action.draftId || previous.role !== "assistant" ||
        t.text !== review(action.job.name) || !sameViewer(action.job.ticket, t) || !active(action.job.ticket) ||
        origin?.text !== action.job.ticket.text) return { text: expired };
    return setup(t) ?? executable(action.job, store, action.fingerprint, signal, current, true);
  }
  const needsSetup = setup(t);
  if (needsSetup) return needsSetup;
  if (t.text.length > MAX_IMAGE_PROMPT_CHARS) return { text: "绘图要求过长，请缩短后重发，避免丢失细节。" };
  let source: Source | undefined;
  if (t.request === "image_edit") {
    const upload = user.attachments?.[0];
    if (upload) {
      if (user.attachments?.length !== 1 || upload.kind !== "image" || !ASSISTANT_ATTACHMENT_ID_RE.test(upload.id)) return { text: chooseOne };
      source = { id: upload.id, mime: upload.mime, size: upload.size, origin: "upload" };
    } else {
      const original = previous && delivered.get(previous);
      if (!original || !sameViewer(original.ticket, t)) return { text: chooseOne };
      source = original.source;
    }
  }
  const job: Job = { name: t.request, ticket: t, source };
  const expected = fingerprint(job, store);
  if (source && !expected) return { text: chooseOne };
  if (source?.origin === "upload" || t.reviewRequired || t.services.assistant.settings().confirm === "always") {
    pending.set(user, { job, draftId, fingerprint: expected });
    const scope = source ? "原图和改图要求" : "绘图要求";
    return { text: "将把" + scope + "交给已配置的图片服务，可能产生费用。回复“" + review(job.name) + "”后才会提交。" };
  }
  return executable(job, store, expected, signal, current, false);
}
