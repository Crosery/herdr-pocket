/**
 * Structured, human-readable Chinese error copy catalog for the assistant.
 *
 * Every user-facing failure path maps through a finite `AssistantErrorCode` to
 * one plain sentence + one clear next action, never leaking stack traces, API
 * keys, tokens, or raw gateway URLs.
 */
import type { AssistantExecutionMode } from "@herdr-pocket/protocol";
import { isContextOverflowError } from "./contextHandoff.ts";
import type { Occasion } from "./prompts.ts";
import { clip, oneLine } from "./speech.ts";

/** Max characters of a sanitized ACP permission tool label surfaced in a user-facing error bubble. */
export const USER_ERROR_TOOL_LABEL_MAX_CHARS = 72;

export type AssistantErrorCode =
  | "permission_required"
  | "auth_required"
  | "api_auth_error"
  | "harness_unavailable"
  | "acp_fallback_network_offline"
  | "acp_fallback_network_timeout"
  | "acp_fallback_network"
  | "acp_fallback_quota_offline"
  | "acp_fallback_quota_timeout"
  | "acp_fallback_quota"
  | "host_offline"
  | "no_model_configured"
  | "quota_or_rate_limit"
  | "network_unreachable"
  | "timeout"
  | "model_unavailable"
  | "output_limit"
  | "context_overflow"
  | "tool_loop"
  | "cancelled"
  | "action_conflict"
  | "action_outcome_unknown"
  | "server_shutdown"
  | "unknown_turn_failure";

export interface AssistantErrorContext {
  executionMode?: AssistantExecutionMode;
  harness?: string;
  /** Optional channel surface (app / voice / external channel) for unconfigured-model copy. */
  surface?: "app" | "channel" | "voice";
}

const NETWORK_FAILURE_RE =
  /\bfetch failed\b|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EPIPE|UND_ERR_[A-Z_]+|socket hang up|getaddrinfo|network\s*(?:error|unreachable)/i;
const TIMEOUT_FAILURE_RE =
  /first_token_timeout|timed?[-_ ]?out|\btimeout\b|ETIMEDOUT|deadline[ _-]?exceeded|超时/i;
const QUOTA_FAILURE_RE =
  /\b429\b|rate[ _-]?limit|quota|insufficient_quota|too many requests|credit balance|额度|限流/i;
const SECRET_OR_URL_RE = /(?:https?:\/\/|Bearer\s|sk-[A-Za-z0-9]|ghp_[A-Za-z0-9])/i;

/** Message written when an active foreground draft is interrupted by relay shutdown. */
export const SERVER_SHUTDOWN_INTERRUPTED_REPLY =
  "服务刚才重启，这轮处理在执行到一半时被中断了，需要继续的话再发我一句即可。";

/** Exhausted-round synthesis prompts per channel occasion. */
const OUT_OF_ROUNDS_BY_OCCASION: Readonly<Record<Occasion, string>> = {
  text: "（查的次数用完了，不能再调工具。现在直接像老朋友聊天那样，把已经查到的重点自然告诉我；真没查到的顺嘴提一句就行，不要堆免责声明，要我指明的再问我。）",
  side_question: "（查的次数用完了，直接用一两句告诉我现有结论。）",
  call: "（查的次数用完了，不能再调工具。现在就按“台词 / --- / 备查”的格式回：台词说清查到了什么、还缺什么，备查写已经查到的事实。）",
  woken: "（不能再查了，按格式回。）",
  scheduled_task: "（查的次数用完了，直接按现有结果给简短结论；无新变化则回 quiet_no_update。）",
  goal_background: "（查的次数用完了，直接总结目前进展与阻塞点。）",
  external_im: "（查的次数用完了，直接用自然简短的话把现有结果发给对方。）",
  teammate_handoff: "（查的次数用完了，直接列出已确认事实与未完成项。）",
  background_review: "（查的次数用完了，有明确发现就简报，否则回 NO_REPLY。）",
};

export function getOutOfRoundsPrompt(occasion: Occasion): string {
  return OUT_OF_ROUNDS_BY_OCCASION[occasion] ?? OUT_OF_ROUNDS_BY_OCCASION.text;
}

/** Classifies a raw runtime error into a canonical `AssistantErrorCode`. */
export function classifyAssistantError(err: unknown): AssistantErrorCode {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const clean = oneLine(raw).trim();
  const isNetwork = NETWORK_FAILURE_RE.test(clean);
  const isTimeout = TIMEOUT_FAILURE_RE.test(clean);
  const isQuota = QUOTA_FAILURE_RE.test(clean);

  if (/permission_required|需要确认权限/i.test(clean)) return "permission_required";
  if (/auth_required|尚未登录|not authenticated|log[ -]?in required/i.test(clean)) return "auth_required";
  if (/\b401\b|invalid_api_key|incorrect api key|unauthorized/i.test(clean)) return "api_auth_error";
  if (/harness_unavailable|未检测到可用的/i.test(clean)) return "harness_unavailable";
  if (/备用模型回退失败/.test(clean) && isNetwork) {
    if (/host_offline/i.test(clean)) return "acp_fallback_network_offline";
    if (isTimeout) return "acp_fallback_network_timeout";
    return "acp_fallback_network";
  }
  if (/备用模型回退失败/.test(clean) && isQuota) {
    if (/host_offline/i.test(clean)) return "acp_fallback_quota_offline";
    if (isTimeout) return "acp_fallback_quota_timeout";
    return "acp_fallback_quota";
  }
  if (/当前没有在线的电脑|host.*offline|device.*offline|not connected/i.test(clean)) return "host_offline";
  if (/未选择可用的电脑智能体|未配置可用的文字模型|no_model_configured/i.test(clean)) return "no_model_configured";
  if (/action_conflict|payloadHash/i.test(clean)) return "action_conflict";
  if (/outcome_unknown/i.test(clean)) return "action_outcome_unknown";
  if (isQuota) return "quota_or_rate_limit";
  if (isNetwork) return "network_unreachable";
  if (isTimeout) return "timeout";
  if (/model_unavailable|(?:unknown|invalid|unsupported) model/i.test(clean)) return "model_unavailable";
  if (/output_limit/i.test(clean)) return "output_limit";
  if (isContextOverflowError(clean)) return "context_overflow";
  if (/tool_loop/i.test(clean)) return "tool_loop";
  if (/^cancelled$/i.test(clean)) return "cancelled";
  return "unknown_turn_failure";
}

/** Renders a human-readable single-sentence Chinese message + next action for a known error code. */
export function formatAssistantErrorByCode(
  code: AssistantErrorCode,
  ctx?: AssistantErrorContext & { safeToolLabel?: string },
): string {
  const isAcp = ctx?.executionMode === "acp";
  const harnessTrimmed = ctx?.harness?.trim() ?? "";
  const harnessName = harnessTrimmed ? ` ${harnessTrimmed} ` : "";

  switch (code) {
    case "permission_required":
      if (ctx?.safeToolLabel) {
        return `电脑智能体${harnessName}执行「${ctx.safeToolLabel}」需要权限确认，本轮已暂停。可在「助理设置 → 回复方式」检查执行权限后重试。`;
      }
      return `电脑智能体${harnessName}触发了受限操作权限拦截，本轮已暂停。可在「助理设置 → 回复方式」检查执行权限后重试。`;
    case "auth_required":
      return `电脑智能体${harnessName}尚未登录或登录已过期，请先在对应电脑的终端完成登录后重试。`;
    case "api_auth_error":
      return "当前模型接口鉴权失败（401），请前往「助理设置 → 模型」核对 API Key 与权限后重试。";
    case "harness_unavailable":
      return `当前电脑未检测到可用的${harnessName || "本地智能体"}程序，请先确认已安装，或切换其他智能体/模型。`;
    case "acp_fallback_network_offline":
      return "本地电脑当前离线，且备用 API 模型网络连接失败，请保持电脑在线或在「助理设置 → 模型」核对备用接口地址后重试。";
    case "acp_fallback_network_timeout":
      return `当前电脑智能体${harnessName}响应超时，切换备用 API 模型时网络连接失败，请稍后重试或在「助理设置 → 模型」核对备用接口地址。`;
    case "acp_fallback_network":
      return `当前电脑智能体${harnessName}暂不可用，且备用 API 模型网络连接失败，请稍后重试或在「助理设置 → 模型」核对备用接口地址。`;
    case "acp_fallback_quota_offline":
      return "本地电脑当前离线，且备用 API 模型触发限流或额度已用完，请保持电脑在线或切换其他备用模型后重试。";
    case "acp_fallback_quota_timeout":
      return `当前电脑智能体${harnessName}响应超时，切换备用 API 模型时触发限流或额度已用完，请稍后重试或切换其他智能体/模型。`;
    case "acp_fallback_quota":
      return `当前电脑智能体${harnessName}暂不可用，且备用 API 模型触发限流或额度已用完，请稍后重试或切换其他智能体/模型。`;
    case "host_offline":
      return "当前没有在线的电脑可运行本地智能体，请保持电脑在线，或开启「电脑离线时改用 API 模型」后重试。";
    case "no_model_configured":
      if (ctx?.surface === "voice") {
        return "我现在只能陪你聊，查不了会话，后台模型和电脑智能体都还没配好。";
      }
      if (ctx?.surface === "channel") {
        return "我还没接上模型或本地智能体，请先在桌面端或手机端的「助理设置」里选好模型后再发我。";
      }
      return "尚未选择电脑智能体或文字模型，可在左下角切换，或前往「助理设置」添加模型。";
    case "quota_or_rate_limit":
      return isAcp
        ? `当前电脑智能体${harnessName}触发限流或额度已用完，请稍后重试或切换其他智能体/模型。`
        : "当前模型触发限流或额度已用完，请稍后重试或切换其他模型。";
    case "network_unreachable":
      return isAcp
        ? `连接电脑智能体${harnessName}或备用模型时网络不可达，请检查网络连通性并在「助理设置 → 模型」核对接口地址后重试。`
        : "当前模型服务网络不可达（连接失败），请检查网络连接或在「助理设置 → 模型」核对接口地址后重试。";
    case "timeout":
      return isAcp
        ? `当前电脑智能体${harnessName}响应超时，请稍后重试或切换响应更快的智能体/模型。`
        : "当前模型响应超时，请稍后重试或切换其他模型。";
    case "model_unavailable":
      return isAcp
        ? `电脑智能体${harnessName}当前所选模型暂不可用，请点击左下角重新选择模型后重试。`
        : "当前所选模型暂不可用，请检查模型名称或切换其他模型后重试。";
    case "output_limit":
      return "本轮输出内容过长已触发保护上限，请缩小范围或分步提问重试。";
    case "context_overflow":
      return "本轮上下文内容过长，自动压缩交接后仍超出模型上限；建议新开对话或精简附件后重试。";
    case "tool_loop":
      return isAcp
        ? `电脑智能体${harnessName}陷入了重复空转工具调用，已自动中断保护。请重试或切换其他智能体/模型。`
        : "模型陷入了重复工具调用循环，已自动中断保护，请重试。";
    case "cancelled":
      return "本轮回复已取消。";
    case "action_conflict":
      return "这条待确认操作的内容已发生变化，请刷新确认卡片后再决定。";
    case "action_outcome_unknown":
      return "操作发出去后连接中断，结果暂不确定；请先查看目标状态再决定是否重做。";
    case "server_shutdown":
      return SERVER_SHUTDOWN_INTERRUPTED_REPLY;
    case "unknown_turn_failure":
    default:
      return isAcp
        ? `电脑智能体${harnessName}本轮未能完成答复，请重试或切换其他智能体/模型。`
        : "你的消息收到了，但这次模型没能给出答复，请再发一次或前往「助理设置」切换模型重试。";
  }
}

/**
 * Formats an assistant turn error into a safe, concise, actionable Chinese user-facing message.
 * Preserves structured ACP/model failure diagnostics without ever leaking raw stack traces,
 * tokens, API keys, or internal URLs.
 */
export function formatUserFacingAssistantError(err: unknown, ctx?: AssistantErrorContext): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const clean = oneLine(raw).trim();
  const code = classifyAssistantError(err);
  let safeToolLabel = "";
  if (code === "permission_required") {
    const labelMatch = clean.match(/需要确认权限（([^）]{1,120})）/);
    const rawLabel = labelMatch?.[1]?.trim();
    if (rawLabel && !SECRET_OR_URL_RE.test(rawLabel)) {
      safeToolLabel = clip(oneLine(rawLabel), USER_ERROR_TOOL_LABEL_MAX_CHARS);
    }
  }
  return formatAssistantErrorByCode(code, { ...ctx, safeToolLabel: safeToolLabel || undefined });
}
