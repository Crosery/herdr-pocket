/**
 * Percentage-based structured context handoff compression for both HTTP LLM
 * and stateful local ACP sessions.
 *
 * When a conversation approaches the context budget (default 75%) or hits an
 * upstream context-overflow / stale-session timeout error, older turns and
 * heavy binary attachments (historical screenshots, huge raw tool dumps) are
 * folded into a compact, secret-redacted Chinese Handoff Packet so execution
 * continues seamlessly in a clean session with zero drift or stalls.
 */
import { redact } from "../eventlog.ts";
import type { ContentBlock, Msg } from "./llmTypes.ts";
import { clip, oneLine } from "./speech.ts";

/** Proactive handoff threshold: compact and rotate once usage reaches 75% of the context window. */
export const CONTEXT_HANDOFF_THRESHOLD_RATIO = 0.75;
/**
 * Default proactive handoff ratio (70% of model context window) for the private assistant's
 * append-only KV-cache thread loop, rotating cleanly before upstream degradation or overflow.
 */
export const ASSISTANT_PROACTIVE_HANDOFF_THRESHOLD_RATIO = 0.7;
/**
 * Practical single-turn input token ceiling for append-only KV-cache threads so huge
 * 200k–1M context models still perform clean Handoff jumps before per-turn prompt cost spikes.
 */
export const ASSISTANT_PRACTICAL_INPUT_TOKEN_BUDGET = 96_000;
/**
 * Safety hard ceiling on append-only items loaded after the current handoff anchor.
 * Replaces the cache-busting 30-item sliding window: normal 50–100+ turn epochs never hit
 * this ceiling because proactive handoff triggers earlier, while extreme synthetic threads
 * remain bounded in memory and serialization size.
 */
export const APPEND_ONLY_CONTEXT_HARD_CAP_ITEMS = 240;
/** Safety hard ceiling on total raw characters loaded from the current handoff anchor. */
export const APPEND_ONLY_CONTEXT_HARD_CAP_CHARS = 600_000;
/** Conservative default model context window (tokens) when model metadata omits a window size. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
/** Minimum allowed context window override so misconfigured small values never cause degenerate loops. */
export const MIN_CONTEXT_WINDOW_TOKENS = 4_096;
/** Maximum number of latest plain-text turns kept verbatim alongside the Handoff Packet. */
export const HANDOFF_RETAIN_RECENT_TURNS = 4;
/** Minimum number of latest messages retained when available. */
export const HANDOFF_MIN_RETAINED_MESSAGES = 2;
/** Hard payload byte budget (1.5 MiB) so multi-MB screenshot bloat triggers proactive handoff well before stalls. */
export const HANDOFF_MAX_PAYLOAD_BYTES = 1_536 * 1024;
/** Maximum inline screenshot budget across a conversation payload before proactive handoff compresses older images. */
export const HANDOFF_MAX_INLINE_IMAGES = 16;
/** Estimated vision token weight per inline screenshot block. */
export const HANDOFF_IMAGE_TOKEN_WEIGHT = 1_600;
/** Extra token-equivalent weight divisor for raw base64 image bytes (guards multi-MB screenshot bloat). */
export const HANDOFF_IMAGE_BYTES_WEIGHT_DIVISOR = 2_048;
/** Approximate ASCII characters per token for deterministic offline estimation. */
export const HANDOFF_CHARS_PER_TOKEN_ASCII = 4;
/** Approximate CJK characters per token for deterministic offline estimation. */
export const HANDOFF_CHARS_PER_TOKEN_CJK = 1.6;
/** Hard upper bound on serialized Handoff Packet length so cold-start prompts stay crisp. */
export const HANDOFF_MAX_PACKET_CHARS = 3_600;
/** Maximum characters retained per non-final tool_result excerpt when folding or cleaning retained turns. */
export const HANDOFF_MAX_RETAINED_TOOL_RESULT_CHARS = 1_600;
/** Maximum characters per bullet extracted into a Handoff Packet section. */
export const HANDOFF_MAX_BULLET_CHARS = 180;
/** Maximum bullets per section inside a Handoff Packet. */
export const HANDOFF_MAX_BULLETS_PER_SECTION = 6;
/** SQLite settings key storing the persisted Relay context handoff checkpoint. */
export const HANDOFF_CHECKPOINT_SETTING_KEY = "assistant_context_handoff_v1";

/** Prefix tag identifying a synthetic Relay Handoff Packet message. */
export const HANDOFF_MESSAGE_PREFIX = "[会话上下文交接摘要";
/** Deterministic assistant acknowledgement paired after every Handoff Packet so Turn N and Turn N+1 share byte-identical prefixes. */
export const HANDOFF_ACK_ASSISTANT_TEXT =
  "好的，我已承接以上上下文交接摘要中的目标、约束与已核实结论，直接继续处理当前请求。";

/** Formats the exact single-source header line used for both immediate Handoff Turn N and persisted checkpoint Turn N+1+. */
export function formatHandoffHeaderLine(usagePct: number, emergency?: boolean): string {
  return emergency
    ? `${HANDOFF_MESSAGE_PREFIX} · 已触发超限自动交接，以下为新会话延续所需关键上下文]`
    : `${HANDOFF_MESSAGE_PREFIX} · 原上下文已达 ${usagePct}%，以下为新会话延续所需关键上下文]`;
}

export interface ContextUsageEstimate {
  estimatedTokens: number;
  contextWindowTokens: number;
  usageRatio: number;
  usagePct: number;
  imageCount: number;
  approxBytes: number;
  shouldHandoff: boolean;
}

export interface ProactiveHandoffDecision extends ContextUsageEstimate {
  /** Number of older historical messages that handoff would archive. */
  compactableTurns: number;
  /** Number of historical or tool-loop images that handoff would strip (excludes fresh active-turn uploads). */
  compactableImages: number;
  /** True only when historical context reaches the threshold AND real compaction/stripping can occur. */
  shouldTrigger: boolean;
}

export interface PersistedHandoffCheckpoint {
  anchorItemId?: string;
  anchorTs: number;
  summary: string;
  usagePct: number;
  updatedAt: number;
  /** Monotonic handoff epoch counter used to rotate OpenAI `prompt_cache_key` cleanly after each handoff jump. */
  epoch?: number;
  /** Preserves whether the handoff was emergency-triggered so Turn N+1 reproduces Turn N's exact header line. */
  emergency?: boolean;
}

export interface ContextHandoffResult {
  handoffMessage: Msg;
  nextMessages: Msg[];
  summary: string;
  strippedImages: number;
  compactedTurns: number;
  usagePct: number;
  approxBytesBefore: number;
  approxBytesAfter: number;
  traceLabel: string;
}

const CJK_CHAR_RE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context[_ -]?length[_ -]?exceeded/i,
  /maximum context length/i,
  /prompt is too long/i,
  /too many tokens/i,
  /input exceeds[\s\S]{0,40}context/i,
  /exceeds the maximum (?:number of )?tokens/i,
  /token limit exceeded/i,
  /context window(?:\s+limit)?\s+exceeded/i,
  /request too large/i,
  /payload too large/i,
  /max_tokens_exceeded/i,
  /上下文过长|超出上下文|超过最大上下文/,
];

const CONSTRAINT_LINE_RE =
  /(?:不要|别|严禁|禁止|必须|务必|只用|统一|保留|改成|切换|按方案|遵循|不要改|先不要|不能|never|must not|do not|strictly|keep .* unchanged)/i;

const PATH_OR_FACT_RE =
  /(?:\/[\w.-]+\/[\w./-]+|https?:\/\/\S+|\b[0-9a-f]{7,40}\b|\b(?:PASS|FAIL|VERDICT|v\d+\.\d+\.\d+(?:-[\w.]+)?|PR #\d+|#\d+)\b|(?:设备|主机|分支|提交|仓库|端口|文件|接口|测试|已确认|已核实|已修复|已完成))/i;

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const URL_EMBEDDED_CREDENTIALS_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/@:]+:[^\s/@]+)@/g;
const DATA_URL_IMAGE_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{32,}/g;

/** Scrubs credentials, embedded URL passwords, complete/truncated PEM private keys, and raw base64 data URIs before writing any Handoff Packet. */
export function scrubHandoffText(raw: string): string {
  if (!raw) return "";
  return redact(raw)
    .replace(PRIVATE_KEY_BLOCK_RE, "[PRIVATE_KEY_REDACTED]")
    .replace(URL_EMBEDDED_CREDENTIALS_RE, "$1***:***@")
    .replace(DATA_URL_IMAGE_RE, "[历史图片已省略]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "AIza***")
    .replace(/\bgh[pousr]_[0-9A-Za-z]{16,}\b/g, "gh_***")
    .replace(/\bgithub_pat_[0-9A-Za-z_]{16,}\b/g, "github_pat_***")
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "xox-***")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "AKIA***")
    .replace(/\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}\b/g, "[JWT_REDACTED]");
}

/** Estimates token count of a string with dual CJK/ASCII weighting. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = Math.max(0, text.length - cjkCount);
  return Math.ceil(cjkCount / HANDOFF_CHARS_PER_TOKEN_CJK + nonCjkCount / HANDOFF_CHARS_PER_TOKEN_ASCII);
}

/** Resolves a safe positive context window budget (tokens) for a given model identifier. */
export function resolveModelContextWindowTokens(
  modelId?: string,
  overrideTokens?: number,
): number {
  if (typeof overrideTokens === "number" && Number.isFinite(overrideTokens) && overrideTokens > 0) {
    return Math.max(MIN_CONTEXT_WINDOW_TOKENS, Math.round(overrideTokens));
  }
  const lower = (modelId ?? "").trim().toLowerCase();
  if (!lower) return DEFAULT_CONTEXT_WINDOW_TOKENS;
  if (/(?:gemini|claude-sonnet-4|claude-opus-4|claude-3-7|claude-3-5)/.test(lower)) {
    return 200_000;
  }
  if (/(?:gpt-5|gpt-4\.1|o3|o4)/.test(lower)) {
    return 200_000;
  }
  if (/(?:deepseek|qwen|kimi|glm|minimax|gpt-4o|gpt-4|codex)/.test(lower)) {
    return DEFAULT_CONTEXT_WINDOW_TOKENS;
  }
  return DEFAULT_CONTEXT_WINDOW_TOKENS;
}

/** Estimates token count of message items alone (used for incremental deltas after an upstream usage report). */
export function estimateMessagesTokenDelta(messages: readonly Msg[]): number {
  let estimatedTokens = 0;
  for (const m of messages) {
    estimatedTokens += 8;
    if (typeof m.content === "string") {
      estimatedTokens += estimateTextTokens(m.content);
      continue;
    }
    for (const block of m.content) {
      if (block.type === "text") {
        estimatedTokens += estimateTextTokens(block.text);
      } else if (block.type === "image") {
        const imgBytes = Buffer.byteLength(block.data ?? "", "utf8");
        estimatedTokens +=
          HANDOFF_IMAGE_TOKEN_WEIGHT + Math.ceil(imgBytes / HANDOFF_IMAGE_BYTES_WEIGHT_DIVISOR);
      } else if (block.type === "tool_use") {
        estimatedTokens += estimateTextTokens(`${block.name}:${JSON.stringify(block.input ?? {})}`);
      } else if (block.type === "tool_result") {
        estimatedTokens += estimateTextTokens(block.content);
      }
    }
  }
  return estimatedTokens;
}

/** Estimates total context usage (tokens, bytes, image count, percentage) for a turn payload. */
export function estimateMessagesContextUsage(
  messages: readonly Msg[],
  opts?: {
    system?: string;
    modelId?: string;
    reportedUsageTokens?: number;
    /** When true and `reportedUsageTokens` is positive, trust the real upstream count (+ delta) instead of maxing with local char estimate. */
    preferReportedUsageTokens?: boolean;
    contextWindowTokens?: number;
    thresholdRatio?: number;
    /** Optional practical single-turn input token ceiling (caps per-turn cost on 200k–1M models). */
    practicalInputTokenBudget?: number;
  },
): ContextUsageEstimate {
  const contextWindowTokens = resolveModelContextWindowTokens(opts?.modelId, opts?.contextWindowTokens);
  const thresholdRatio =
    typeof opts?.thresholdRatio === "number" &&
    Number.isFinite(opts.thresholdRatio) &&
    opts.thresholdRatio > 0 &&
    opts.thresholdRatio <= 1
      ? opts.thresholdRatio
      : CONTEXT_HANDOFF_THRESHOLD_RATIO;
  const practicalBudget =
    typeof opts?.practicalInputTokenBudget === "number" &&
    Number.isFinite(opts.practicalInputTokenBudget) &&
    opts.practicalInputTokenBudget > 0
      ? Math.round(opts.practicalInputTokenBudget)
      : undefined;

  let estimatedTokens = opts?.system ? estimateTextTokens(opts.system) : 0;
  let approxBytes = opts?.system ? Buffer.byteLength(opts.system, "utf8") : 0;
  let imageCount = 0;

  for (const m of messages) {
    // Per-message framing overhead
    estimatedTokens += 8;
    if (typeof m.content === "string") {
      estimatedTokens += estimateTextTokens(m.content);
      approxBytes += Buffer.byteLength(m.content, "utf8");
      continue;
    }
    for (const block of m.content) {
      if (block.type === "text") {
        estimatedTokens += estimateTextTokens(block.text);
        approxBytes += Buffer.byteLength(block.text, "utf8");
      } else if (block.type === "image") {
        imageCount += 1;
        const imgBytes = Buffer.byteLength(block.data ?? "", "utf8");
        approxBytes += imgBytes;
        estimatedTokens +=
          HANDOFF_IMAGE_TOKEN_WEIGHT + Math.ceil(imgBytes / HANDOFF_IMAGE_BYTES_WEIGHT_DIVISOR);
      } else if (block.type === "tool_use") {
        const serialized = `${block.name}:${JSON.stringify(block.input ?? {})}`;
        estimatedTokens += estimateTextTokens(serialized);
        approxBytes += Buffer.byteLength(serialized, "utf8");
      } else if (block.type === "tool_result") {
        estimatedTokens += estimateTextTokens(block.content);
        approxBytes += Buffer.byteLength(block.content, "utf8");
      }
    }
  }

  if (
    typeof opts?.reportedUsageTokens === "number" &&
    Number.isFinite(opts.reportedUsageTokens) &&
    opts.reportedUsageTokens > 0
  ) {
    const reported = Math.round(opts.reportedUsageTokens);
    if (opts.preferReportedUsageTokens || reported > estimatedTokens) {
      estimatedTokens = reported;
    }
  }

  const tokenRatio = estimatedTokens / contextWindowTokens;
  const byteRatio = approxBytes / HANDOFF_MAX_PAYLOAD_BYTES;
  const imageRatio = imageCount / HANDOFF_MAX_INLINE_IMAGES;
  const usageRatio = Math.max(tokenRatio, byteRatio, imageRatio);
  const usagePct = Math.min(999, Math.max(0, Math.round(usageRatio * 100)));
  const exceededPracticalBudget = practicalBudget !== undefined && estimatedTokens >= practicalBudget;
  return {
    estimatedTokens,
    contextWindowTokens,
    usageRatio,
    usagePct,
    imageCount,
    approxBytes,
    shouldHandoff: usageRatio >= thresholdRatio || exceededPracticalBudget,
  };
}

/** Detects whether an upstream LLM or ACP error indicates context-window overflow. */
export function isContextOverflowError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  if (!raw.trim()) return false;
  return CONTEXT_OVERFLOW_PATTERNS.some((re) => re.test(raw));
}

function hasToolResultBlock(msg: Msg): boolean {
  return Array.isArray(msg.content) && msg.content.some((b) => b.type === "tool_result");
}

function hasToolUseBlock(msg: Msg): boolean {
  return Array.isArray(msg.content) && msg.content.some((b) => b.type === "tool_use");
}

function extractPlainLines(msg: Msg): string[] {
  const rawParts: string[] = [];
  if (typeof msg.content === "string") {
    rawParts.push(msg.content);
  } else {
    for (const b of msg.content) {
      if (b.type === "text" && b.text.trim()) {
        rawParts.push(b.text);
      } else if (b.type === "tool_use") {
        rawParts.push(`调用 ${b.name}(${clip(oneLine(JSON.stringify(b.input ?? {})), 100)})`);
      } else if (b.type === "tool_result") {
        rawParts.push(`工具结果(${b.is_error ? "失败" : "成功"}): ${clip(oneLine(b.content), 160)}`);
      }
    }
  }
  const lines: string[] = [];
  for (const part of rawParts) {
    const scrubbed = scrubHandoffText(part);
    for (const line of scrubbed.replace(/\r\n?/g, "\n").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith(HANDOFF_MESSAGE_PREFIX)) continue;
      lines.push(trimmed);
    }
  }
  return lines;
}

function pushUniqueBullet(target: string[], raw: string, maxItems = HANDOFF_MAX_BULLETS_PER_SECTION): void {
  if (target.length >= maxItems) return;
  const cleaned = clip(oneLine(scrubHandoffText(raw).replace(/^[-*•\d.)\s]+/, "").trim()), HANDOFF_MAX_BULLET_CHARS);
  if (!cleaned || cleaned.length < 2) return;
  const sig = cleaned.toLowerCase();
  if (target.some((x) => x.toLowerCase() === sig || x.toLowerCase().includes(sig))) return;
  target.push(cleaned);
}

function parseExistingSummaryBuckets(summary: string | undefined): {
  goals: string[];
  constraints: string[];
  facts: string[];
  nextSteps: string[];
} {
  const buckets = { goals: [] as string[], constraints: [] as string[], facts: [] as string[], nextSteps: [] as string[] };
  if (!summary?.trim()) return buckets;
  let active: keyof typeof buckets | null = null;
  for (const rawLine of summary.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^##\s*当前目标与待办/.test(line)) {
      active = "goals";
      continue;
    }
    if (/^##\s*用户约束与已定决策/.test(line)) {
      active = "constraints";
      continue;
    }
    if (/^##\s*已核实的关键路径/.test(line)) {
      active = "facts";
      continue;
    }
    if (/^##\s*下一步动作/.test(line)) {
      active = "nextSteps";
      continue;
    }
    if (active && line.startsWith("- ")) {
      pushUniqueBullet(buckets[active], line.slice(2));
    }
  }
  return buckets;
}

function sanitizeRetainedMessage(
  msg: Msg,
  opts: { preserveImages: boolean },
): { msg: Msg; strippedImages: number } {
  if (typeof msg.content === "string") {
    return {
      msg: {
        role: msg.role,
        content: clip(scrubHandoffText(msg.content), HANDOFF_MAX_RETAINED_TOOL_RESULT_CHARS * 2),
      },
      strippedImages: 0,
    };
  }
  let strippedImages = 0;
  const nextBlocks: ContentBlock[] = [];
  for (const block of msg.content) {
    if (block.type === "image") {
      if (opts.preserveImages) {
        nextBlocks.push(block);
      } else {
        strippedImages += 1;
        nextBlocks.push({ type: "text", text: "[历史截图已压缩省略]" });
      }
    } else if (block.type === "text") {
      nextBlocks.push({
        type: "text",
        text: clip(scrubHandoffText(block.text), HANDOFF_MAX_RETAINED_TOOL_RESULT_CHARS * 2),
      });
    } else if (block.type === "tool_result") {
      nextBlocks.push({
        ...block,
        content: clip(scrubHandoffText(block.content), HANDOFF_MAX_RETAINED_TOOL_RESULT_CHARS),
      });
    } else {
      nextBlocks.push(block);
    }
  }
  if (nextBlocks.length === 0) {
    nextBlocks.push({ type: "text", text: "[历史内容已省略]" });
  }
  return { msg: { role: msg.role, content: nextBlocks }, strippedImages };
}

/**
 * Computes a clean split index so we retain up to `retainCount` recent messages without
 * ever severing an `assistant(tool_use)` -> `user(tool_result)` pair or leaving an orphaned `tool_result`.
 */
function findCleanRetainStartIndex(messages: readonly Msg[], retainCount: number): number {
  if (messages.length <= HANDOFF_MIN_RETAINED_MESSAGES) {
    return messages.length === 0 ? 0 : messages.length - 1;
  }
  let start = Math.max(0, messages.length - Math.max(HANDOFF_MIN_RETAINED_MESSAGES, retainCount));
  // Never start on a user(tool_result) without its preceding assistant(tool_use)
  while (start > 0 && hasToolResultBlock(messages[start]!)) {
    start -= 1;
  }
  // If we landed on an assistant(tool_use) at start, check if its paired tool_result exists; keep both.
  // If start === 0 and messages.length > 2, prefer keeping just the final clean user turn so compaction actually sheds load.
  if (start === 0 && messages.length > HANDOFF_MIN_RETAINED_MESSAGES) {
    for (let i = messages.length - 1; i >= 1; i -= 1) {
      if (messages[i]!.role === "user" && !hasToolResultBlock(messages[i]!)) {
        return i;
      }
    }
  }
  return start;
}

function countImagesInMessages(messages: readonly Msg[]): number {
  let count = 0;
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type === "image") count += 1;
    }
  }
  return count;
}

/**
 * Evaluates whether a proactive context handoff should trigger before the next model/ACP call.
 *
 * Excludes newly uploaded image blocks on the active user turn (which `buildStructuredHandoffPacket`
 * preserves verbatim anyway) so uploading a real >864 KiB screenshot on Turn 1 or Turn 2 never
 * falsely triggers a no-op self-handoff or destroys a warm stateful ACP session. Fires only when
 * historical context reaches the handoff threshold AND there is real historical text or image load
 * to archive/strip.
 */
export function evaluateProactiveHandoffUsage(
  messages: readonly Msg[],
  opts?: {
    system?: string;
    modelId?: string;
    reportedUsageTokens?: number;
    preferReportedUsageTokens?: boolean;
    contextWindowTokens?: number;
    thresholdRatio?: number;
    practicalInputTokenBudget?: number;
    retainRecentTurns?: number;
    retainOnlyCurrentUserTurn?: boolean;
  },
): ProactiveHandoffDecision {
  const retainCount = opts?.retainRecentTurns ?? HANDOFF_RETAIN_RECENT_TURNS;
  const retainStart = findCleanRetainStartIndex(messages, retainCount);
  const lastIdx = messages.length - 1;
  let activeUserTurnIdx = -1;
  for (let i = lastIdx; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === "user" && !hasToolResultBlock(m)) {
      activeUserTurnIdx = i;
      break;
    }
  }

  let compactableImages = 0;
  const budgetMessages: Msg[] = messages.map((msg, idx) => {
    if (!Array.isArray(msg.content)) return msg;
    if (idx === activeUserTurnIdx) {
      const nonImageBlocks = msg.content.filter((b) => b.type !== "image");
      return {
        role: msg.role,
        content: nonImageBlocks.length > 0 ? nonImageBlocks : [{ type: "text", text: "" }],
      };
    }
    for (const b of msg.content) {
      if (b.type === "image") compactableImages += 1;
    }
    return msg;
  });

  const usage = estimateMessagesContextUsage(budgetMessages, opts);
  const compactableTurns = opts?.retainOnlyCurrentUserTurn
    ? Math.max(0, activeUserTurnIdx)
    : retainStart;
  const shouldTrigger = usage.shouldHandoff && (compactableTurns > 0 || compactableImages > 0);
  return {
    ...usage,
    compactableTurns,
    compactableImages,
    shouldTrigger,
  };
}

/**
 * Builds a structured Chinese Context Handoff Packet from conversation messages,
 * strips all historical binary images and oversized tool dumps, retains only the
 * latest 2–4 clean turns (keeping newly attached image on the final user message),
 * and produces a valid cold-start message sequence ready for a fresh session.
 */
export function buildStructuredHandoffPacket(
  messages: readonly Msg[],
  opts?: {
    usagePct?: number;
    existingSummary?: string;
    retainRecentTurns?: number;
    /**
     * When true (main-thread Round-0 handoff), retains strictly the final clean user turn
     * so Turn N (`[HandoffUser, HandoffAck, U_N]`) and Turn N+1 (`[HandoffUser, HandoffAck, U_N, A_N, U_{N+1}]`)
     * share a 100% byte-identical KV-cache prefix with zero double cold-start penalty.
     */
    retainOnlyCurrentUserTurn?: boolean;
    emergency?: boolean;
    emergencyReason?: "context_overflow" | "stale_acp_timeout";
  },
): ContextHandoffResult {
  const beforeUsage = estimateMessagesContextUsage(messages);
  const usagePct =
    typeof opts?.usagePct === "number" && Number.isFinite(opts.usagePct)
      ? Math.max(0, Math.round(opts.usagePct))
      : beforeUsage.usagePct;
  const retainCount = opts?.retainRecentTurns ?? HANDOFF_RETAIN_RECENT_TURNS;

  let retainStart: number;
  if (
    opts?.retainOnlyCurrentUserTurn &&
    messages.length > 0 &&
    messages[messages.length - 1]!.role === "user" &&
    !hasToolResultBlock(messages[messages.length - 1]!)
  ) {
    retainStart = messages.length - 1;
  } else {
    retainStart = findCleanRetainStartIndex(messages, retainCount);
  }
  const olderMessages = messages.slice(0, retainStart);
  const rawRecent = messages.slice(retainStart);

  // Merge any prior handoff summary first so multi-handoff runs keep early constraints intact.
  const priorBuckets = parseExistingSummaryBuckets(opts?.existingSummary);
  const goals = [...priorBuckets.goals];
  const constraints = [...priorBuckets.constraints];
  const facts = [...priorBuckets.facts];
  const nextSteps = [...priorBuckets.nextSteps];

  const sourceForExtraction = olderMessages.length > 0 ? olderMessages : messages.slice(0, Math.max(0, messages.length - 1));
  for (const msg of sourceForExtraction) {
    const lines = extractPlainLines(msg);
    for (const line of lines) {
      if (msg.role === "user") {
        if (CONSTRAINT_LINE_RE.test(line)) {
          pushUniqueBullet(constraints, line);
        } else {
          pushUniqueBullet(goals, line);
        }
        if (PATH_OR_FACT_RE.test(line)) {
          pushUniqueBullet(facts, line);
        }
      } else {
        if (CONSTRAINT_LINE_RE.test(line)) {
          pushUniqueBullet(constraints, line);
        }
        if (PATH_OR_FACT_RE.test(line)) {
          pushUniqueBullet(facts, line);
        }
      }
    }
  }

  // Derive the next action from the latest user message (or fallback to recent assistant status).
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === "user" && !hasToolResultBlock(m)) {
      const lines = extractPlainLines(m);
      if (lines.length > 0) {
        pushUniqueBullet(nextSteps, `回应用户最新请求：${lines[0]}`, 3);
      }
      break;
    }
  }
  if (goals.length === 0) {
    pushUniqueBullet(goals, "延续当前会话未完成任务并准确回复用户。");
  }
  if (constraints.length === 0) {
    pushUniqueBullet(constraints, "严守前文既定范围与安全边界，不重复执行已完成操作。");
  }
  if (facts.length === 0) {
    pushUniqueBullet(facts, `前序共归档 ${olderMessages.length || messages.length} 条历史消息（所有历史截图与超长原始输出已压缩省略）。`);
  }
  if (nextSteps.length === 0) {
    pushUniqueBullet(nextSteps, "基于最近对话与上述结论直接推进当前步骤。");
  }

  const sections = [
    "## 当前目标与待办",
    ...goals.map((g) => `- ${g}`),
    "",
    "## 用户约束与已定决策",
    ...constraints.map((c) => `- ${c}`),
    "",
    "## 已核实的关键路径、设备与结论",
    ...facts.map((f) => `- ${f}`),
    "",
    "## 下一步动作",
    ...nextSteps.map((n) => `- ${n}`),
  ];
  const summary = clip(sections.join("\n"), HANDOFF_MAX_PACKET_CHARS);

  const headerLine = formatHandoffHeaderLine(usagePct, opts?.emergency);
  const handoffMessage: Msg = {
    role: "user",
    content: `${headerLine}\n${summary}`,
  };

  let strippedImages = countImagesInMessages(olderMessages);
  const cleanedRecent: Msg[] = [];
  for (let i = 0; i < rawRecent.length; i += 1) {
    const m = rawRecent[i]!;
    const isFinalUserTurn = i === rawRecent.length - 1 && m.role === "user" && !hasToolResultBlock(m);
    const cleaned = sanitizeRetainedMessage(m, { preserveImages: isFinalUserTurn });
    strippedImages += cleaned.strippedImages;
    cleanedRecent.push(cleaned.msg);
  }

  // Strip any leading orphaned assistant(tool_use) whose tool_result wasn't retained (defensive guard).
  while (cleanedRecent.length > 1 && cleanedRecent[0]!.role === "assistant" && hasToolUseBlock(cleanedRecent[0]!)) {
    const second = cleanedRecent[1];
    if (second && second.role === "user" && hasToolResultBlock(second)) break;
    cleanedRecent.shift();
  }

  const nextMessages: Msg[] = [handoffMessage];
  if (cleanedRecent.length > 0) {
    if (cleanedRecent[0]!.role === "user") {
      nextMessages.push({
        role: "assistant",
        content: HANDOFF_ACK_ASSISTANT_TEXT,
      });
    }
    nextMessages.push(...cleanedRecent);
  }

  const afterUsage = estimateMessagesContextUsage(nextMessages);
  const traceLabel =
    opts?.emergencyReason === "stale_acp_timeout"
      ? "旧会话加载超时，已自动交接上下文至新会话重试"
      : opts?.emergency
        ? "上下文超限，已自动压缩交接至新会话重试"
        : `上下文已达 ${usagePct}%，已自动交接至新会话继续`;

  return {
    handoffMessage,
    nextMessages,
    summary,
    strippedImages,
    compactedTurns: olderMessages.length,
    usagePct,
    approxBytesBefore: beforeUsage.approxBytes,
    approxBytesAfter: afterUsage.approxBytes,
    traceLabel,
  };
}

/** Validates a persisted handoff checkpoint loaded from SQLite settings. */
export function sanitizePersistedHandoffCheckpoint(raw: unknown): PersistedHandoffCheckpoint | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
  const anchorTs = typeof rec.anchorTs === "number" && Number.isFinite(rec.anchorTs) ? rec.anchorTs : NaN;
  const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now();
  const usagePct = typeof rec.usagePct === "number" && Number.isFinite(rec.usagePct) ? Math.max(0, Math.round(rec.usagePct)) : 75;
  const anchorItemId = typeof rec.anchorItemId === "string" && rec.anchorItemId.trim() ? rec.anchorItemId.trim() : undefined;
  const epoch =
    typeof rec.epoch === "number" && Number.isFinite(rec.epoch) && rec.epoch >= 1
      ? Math.floor(rec.epoch)
      : undefined;
  const emergency = rec.emergency === true ? true : undefined;
  if (!summary || !Number.isFinite(anchorTs)) return null;
  return {
    ...(anchorItemId ? { anchorItemId } : {}),
    anchorTs,
    summary: clip(scrubHandoffText(summary), HANDOFF_MAX_PACKET_CHARS),
    usagePct,
    updatedAt,
    ...(epoch !== undefined ? { epoch } : {}),
    ...(emergency ? { emergency: true } : {}),
  };
}
