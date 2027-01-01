/**
 * Compile-time separated system prompt compiler (Shift-Left Lock #1).
 *
 * `StaticSystemPrefix` and `DynamicTurnContext` are distinct branded string types:
 * - `compileStaticPrefix()` physically does NOT accept `now`, `board`, `query`, `agents`,
 *   or per-turn `extraRecalled`, making it a compile-time error to leak volatile clock or
 *   per-turn state into the cached prompt prefix.
 * - `compileDynamicContext()` sanitizes dynamic payloads via `escapeTagPayload()` and scopes
 *   heavy snapshots to the channels/intents that actually need them (omitting `backendBoard`
 *   on casual chat, preserving it on `call` & ops queries, and injecting a timestamp-free
 *   todo snapshot on explicit todo queries).
 */
import {
  UNIFIED_MEMORY_CORE_TOKEN_BUDGET,
  estimateMemoryTokens,
  type AssistantMemoryNode,
  type AssistantMemorySearchHit,
  type AssistantMemorySource,
  type AssistantMemorySourceKind,
} from "@herdr-pocket/protocol";
import {
  CORE_MEMORY_BLOCK_LABELS,
  classifyCoreMemoryBlock,
  rerankHitsWithRRF,
  type CoreMemoryBlockId,
} from "./memoryPolicy.ts";
import { memoryScope, isSilentMemoryRule } from "./memoryMetadata.ts";
import { fitMemoryLines, memoryFactKey, STATIC_MEMORY_BYTES, TURN_MEMORY_BYTES } from "./memoryPromptPolicy.ts";
import type { StructuredMemoryStore } from "./structuredMemory.ts";
import type { MemoryMeshStore } from "./memoryStore.ts";
import type { UnifiedMemoryService } from "./unifiedMemoryService.ts";
import { systemPrompt, type Occasion } from "./prompts.ts";
import { clip, oneLine } from "./speech.ts";

export const EMPTY_USER_MEMORY_STABLE_BLOCK =
  "# 关于你我记着的事\n目前还没记下你的个人偏好或日常习惯；聊到合适的空档时，可以像熟悉你的朋友那样自然了解一下，再用 remember_about_user 记下来。";

declare const STATIC_PREFIX_BRAND: unique symbol;
declare const DYNAMIC_CTX_BRAND: unique symbol;

export type StaticSystemPrefix = string & { readonly [STATIC_PREFIX_BRAND]: true };
export type DynamicTurnContext = string & { readonly [DYNAMIC_CTX_BRAND]: true };

/**
 * Compile-time static prefix inputs. Physically excludes `now`, `board`, `query`,
 * `agents`, and per-turn `extraRecalled` so prefix cache invalidation cannot be authored.
 */
export interface StaticPromptInputs {
  readonly assistantName: string;
  readonly occasion: Occasion;
  readonly confirmMode: boolean;
  /** Revision-frozen core memory block (no per-query recall, no internal `(mem_xxx)` tags). */
  readonly stableCoreMemory: string;
  readonly staticPluginHints: string;
  readonly staticCapabilityIndex?: string;
  readonly staticTriageFramework?: string;
  readonly staticGoalRules?: string;
}

export interface DynamicTurnInputs {
  readonly occasion: Occasion;
  readonly userQuery: string;
  /** True when prior active conversation/tool context exists so short continuations ("好的/ok/嗯/继续") keep dynamic context. */
  readonly hasActiveContext?: boolean;
  readonly backendBoard?: string;
  /** Lightweight timestamp-free todo snapshot used for explicit todo/schedule queries. */
  readonly todoSnapshot?: string;
  /** Compact presence / source-atlas snapshot when active on casual turns. */
  readonly presenceSnapshot?: string;
  readonly senderDeviceContext?: string;
  readonly recalledMemory?: string;
  readonly triageVolatile?: string;
  readonly goalDynamicContext?: string;
}

export interface CompiledSystemPrompt {
  readonly stable: StaticSystemPrefix;
  readonly dynamic?: DynamicTurnContext;
}

export interface TurnMemoryContext {
  occasion?: string;
  totalNodes: number;
  coreCount: number;
  recalledCount: number;
  injectedNodes: Array<{ id: string; fact: string; category?: string }>;
}

export interface CoreMemoryCacheEntry {
  revision: number;
  scopeKey: string;
  lines: string[];
  cleanLines: string[];
  ids: Set<string>;
  fallbackLines: string[];
  cleanFallbackLines: string[];
  fallbackIds: Set<string>;
}

/** Header used for dynamic non-board context blocks (recognized by wire/ACP volatile splitters). */
export const DYNAMIC_TURN_CONTEXT_HEADING = "# 本轮实时上下文";
/** Maximum user-quote length preserved inside `<pocket_reply_language>` after compaction. */
export const REPLY_LANGUAGE_ANCHOR_MAX_CHARS = 160;
/** Prompt context budgets & relevance thresholds for associative memory injection. */
export const PROMPT_CORE_MEMORY_BUDGET = 12;
// Reserve half the associative window for high-confidence facts in the current workspace.
const PROJECT_MEMORY_BUDGET = 4;
export const PROMPT_RECALLED_MEMORY_BUDGET = 8;
const PROMPT_RECALL_MIN_LEXICAL_SCORE = 0.25;
const PROMPT_RECALL_MIN_GRAPH_SCORE = 0.28;
const SINGLE_CJK_CHAR_RE = /^[\u3400-\u4dbf\u4e00-\u9fff]$/;
const UTILIZATION_MIN_ASCII_LEN = 3;
const UTILIZATION_MAX_TERMS = 16;

const MEMORY_SOURCE_KIND_ZH: Record<AssistantMemorySourceKind, string> = {
  chat: "对话",
  voice: "通话",
  agent_turn: "会话结论",
  calendar_task: "日历任务",
  notice: "主动通知",
  manual: "手动编辑",
};

const INTERNAL_MEMORY_ID_TAG_RE = /[（(]mem_[A-Za-z0-9_-]{3,40}[）)]/g;
const INTERNAL_MEMORY_HOP_TAG_RE = /\s*\[(?:直连|1跳联想|2跳联想)\]/g;

/** Strips internal memory IDs and hop tags before surfacing memory text to the model. */
export function stripInternalMemoryMarkers(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(INTERNAL_MEMORY_ID_TAG_RE, "")
    .replace(INTERNAL_MEMORY_HOP_TAG_RE, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

const PROMPT_BOUNDARY_TAG_RE =
  /<\s*(\/?)\s*(system(?:-reminder)?|assistant|user|instructions|tool_call|tool_use|tool_result|function_calls|pocket_[a-z0-9_]+)(\s[^>]*?)?\s*(\/?)\s*>/gi;
const CHATML_BOUNDARY_TOKEN_RE = /<\|(im_start|im_end|endoftext|system|user|assistant)\|>/gi;

/**
 * Escapes XML-like & ChatML prompt boundary tags (including whitespace and self-closing
 * variants) inside untrusted dynamic and core-memory payloads so external messages,
 * terminal lines, or recalled notes cannot inject synthetic role/system tags.
 */
export function escapeTagPayload(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(PROMPT_BOUNDARY_TAG_RE, (full) => `&lt;${full.slice(1, -1)}&gt;`)
    .replace(CHATML_BOUNDARY_TOKEN_RE, (_all, tok: string) => `&lt;|${tok}|&gt;`);
}

const CASUAL_CHAT_PURE_RE =
  /^(?:你好(?:呀|啊|吗|嘛)?|您好|嗨|哈喽|hello|hi|hey|在吗|在不在|在嘛|早安|早上好|中午好|下午好|晚上好|晚安|睡了吗|吃了吗|吃饭了吗|哈哈+|嘿嘿+|谢谢(?:你|啦)?|多谢|辛苦了|辛苦啦|好的|好呀|好滴|嗯+|哦+|ok|okay|没事(?:了|儿)?|没什么|随便聊聊|陪我聊会(?:儿)?天?|今天好累|好累(?:呀|啊)?|有点累|好烦(?:呀|啊)?|今天天气(?:不错|真好|怎么样)|天气(?:不错|真好)|讲个笑话|开心|加油)[。！!？?~～\s]*$/i;

const EXPLICIT_TODO_QUERY_RE =
  /(?:待办|日历|日程|排期|计划表|安排|todo|backlog|有哪些任务|还有什么任务|未完成任务|还有什么事|有什么事|划掉|提醒列表)/i;

const WORK_OR_OPS_SIGNAL_RE =
  /(?:agent|终端|电脑|主机|设备|构建|测试|发布|发版|部署|网关|服务|管线|接口|报错|日志|额度|用量|花费|价格|告警|提醒|监控|盯一下|网页|页面|浏览器|推特|登录|扫码|待办|日历|日程|安排|任务|还有什么事|有什么事|空间|模型|切换|传话|跟.+说|让.+|帮我|查|看下|看看|检查|巡检|发到|发给|微信|飞书|钉钉|企微|qq|记忆|记住|忘掉|核销|渲染|转写|代码|仓库|提交|pr|issue|\/goal|后台|继续点|点下去|点击.+按钮|点第.+个)/i;

const SHORT_CONTINUATION_QUERY_RE =
  /^(?:是的|是|是啊|是的呀|对|对的|对呀|没错|确认|确认发送|发吧|发过去|发|去吧|照发|没问题|好的|好呀|好滴|好|嗯+|哦+|ok|okay|yes|yep|sure|confirm|行|行吧|可以|可以的|继续|继续吧|接着|点第.+个|就这个|就发这个|按这个来|开始吧|动手吧|执行吧)[。！!？?~～\s]*$/i;

/** Returns true when `query` is a brief affirmative or continuation reply ("好的/ok/嗯/继续"). */
export function isShortContinuationQuery(query: string): boolean {
  return SHORT_CONTINUATION_QUERY_RE.test(query.trim());
}

/** Returns true when `query` is casual conversational small-talk with zero operational/work signals. */
export function isCasualChatQuery(query: string): boolean {
  const clean = query.trim();
  if (!clean) return false;
  if (WORK_OR_OPS_SIGNAL_RE.test(clean)) return false;
  return CASUAL_CHAT_PURE_RE.test(clean);
}

/** Returns true when `query` explicitly asks about todos, schedules, or calendar tasks. */
export function isExplicitTodoQuery(query: string): boolean {
  return EXPLICIT_TODO_QUERY_RE.test(query.trim());
}

/**
 * Compiles the byte-stable static system prefix. Because `StaticPromptInputs` carries zero
 * timestamps, boards, queries, or per-turn recalls, two calls with identical inputs are
 * guaranteed byte-identical across clock shifts and topics.
 */
export function compileStaticPrefix(inputs: StaticPromptInputs): StaticSystemPrefix {
  const baseBlock = systemPrompt(inputs.assistantName, inputs.occasion, "", {
    confirm: inputs.confirmMode,
  });
  const parts = [
    baseBlock.trim(),
    inputs.staticTriageFramework?.trim() || "",
    inputs.stableCoreMemory.trim() ? escapeTagPayload(inputs.stableCoreMemory.trim()) : "",
    inputs.staticPluginHints.trim(),
    inputs.staticCapabilityIndex?.trim() || "",
    inputs.staticGoalRules?.trim() || "",
  ].filter(Boolean);
  return parts.join("\n\n") as StaticSystemPrefix;
}

/**
 * Compiles the per-turn dynamic context placed strictly AFTER the static cache breakpoint:
 * - `call` preserves full `backendBoard` for immediate voice delegation context.
 * - Explicit todo queries inject a lightweight timestamp-free todo snapshot (or full board if ops).
 * - Casual chat omits `backendBoard` completely (carrying only compact active presence if present).
 * - All dynamic payload lines are sanitized via `escapeTagPayload()`.
 */
export function compileDynamicContext(inputs: DynamicTurnInputs): DynamicTurnContext | undefined {
  const chunks: string[] = [];
  const isActiveFollowup = inputs.hasActiveContext === true && isShortContinuationQuery(inputs.userQuery);
  const casual = inputs.occasion === "text" && isCasualChatQuery(inputs.userQuery) && !isActiveFollowup;
  const explicitTodo = isExplicitTodoQuery(inputs.userQuery);

  if (inputs.occasion === "call") {
    if (inputs.backendBoard?.trim()) chunks.push(escapeTagPayload(inputs.backendBoard.trim()));
  } else if (inputs.occasion === "woken") {
    if (inputs.backendBoard?.trim()) chunks.push(escapeTagPayload(inputs.backendBoard.trim()));
  } else if (casual) {
    if (inputs.presenceSnapshot?.trim()) {
      chunks.push(`${DYNAMIC_TURN_CONTEXT_HEADING}\n${escapeTagPayload(inputs.presenceSnapshot.trim())}`);
    }
  } else if (explicitTodo && inputs.todoSnapshot?.trim() && !inputs.backendBoard?.trim()) {
    chunks.push(`${DYNAMIC_TURN_CONTEXT_HEADING}\n${escapeTagPayload(inputs.todoSnapshot.trim())}`);
  } else if (explicitTodo && inputs.todoSnapshot?.trim() && !/(?:电脑|主机|agent|终端|告警|额度|构建|网关|服务|管线|微信|飞书|qq|钉钉|企微)/i.test(inputs.userQuery)) {
    chunks.push(`${DYNAMIC_TURN_CONTEXT_HEADING}\n${escapeTagPayload(inputs.todoSnapshot.trim())}`);
  } else if (inputs.backendBoard?.trim()) {
    chunks.push(escapeTagPayload(inputs.backendBoard.trim()));
  } else if (isActiveFollowup && inputs.todoSnapshot?.trim()) {
    chunks.push(`${DYNAMIC_TURN_CONTEXT_HEADING}\n${escapeTagPayload(inputs.todoSnapshot.trim())}`);
  }

  if (inputs.senderDeviceContext?.trim()) {
    chunks.push(escapeTagPayload(inputs.senderDeviceContext.trim()));
  }
  if (inputs.triageVolatile?.trim()) {
    chunks.push(escapeTagPayload(inputs.triageVolatile.trim()));
  }
  if (inputs.recalledMemory?.trim()) {
    chunks.push(escapeTagPayload(inputs.recalledMemory.trim()));
  }
  if (inputs.goalDynamicContext?.trim()) {
    chunks.push(escapeTagPayload(inputs.goalDynamicContext.trim()));
  }

  if (chunks.length === 0) return undefined;
  return chunks.join("\n\n") as DynamicTurnContext;
}

/** Compiles both static prefix and dynamic context into a single typed `CompiledSystemPrompt`. */
export function compileSystemPrompt(
  staticInputs: StaticPromptInputs,
  dynamicInputs: DynamicTurnInputs,
): CompiledSystemPrompt {
  const stable = compileStaticPrefix(staticInputs);
  const dynamic = compileDynamicContext(dynamicInputs);
  return dynamic ? { stable, dynamic } : { stable };
}

/** Renders a `CompiledSystemPrompt` to a flat string for legacy string-based mocks/inspectors. */
export function renderCompiledSystemPrompt(compiled: CompiledSystemPrompt): string {
  return compiled.dynamic ? `${compiled.stable}\n\n${compiled.dynamic}` : String(compiled.stable);
}

/**
 * Separates the static triage framework from volatile per-turn lines (`[消息来源元数据：...]`,
 * `本轮已检测到 Tier 2 紧急信号...`) so static triage instructions stay in `StaticSystemPrefix`.
 */
export function splitTriageDirectiveStableAndVolatile(rawDirective: string): {
  stable: string;
  volatile: string;
} {
  if (!rawDirective.trim()) return { stable: "", volatile: "" };
  const stableLines: string[] = [];
  const volatileLines: string[] = [];
  for (const line of rawDirective.split("\n")) {
    const t = line.trim();
    if (/^\[(?:来源渠道|消息来源元数据)[：:]/.test(t) || /^-\s*\*\*本轮已检测到\s*Tier\s*2\s*紧急信号/.test(t)) {
      volatileLines.push(line);
    } else {
      stableLines.push(line);
    }
  }
  return {
    stable: stableLines.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    volatile: volatileLines.join("\n").trim(),
  };
}

const LOG_OR_STACK_LINE_RE =
  /^\s*(?:at\s+\S+\s*\(|Traceback\s*\(|File\s+"[^"]+",\s*line\s+\d+|(?:Type|Reference|Syntax|Range|Assertion|Aggregate)?Error:|Caused by:|\[(?:ERROR|WARN|INFO|DEBUG)\]|goroutine\s+\d+|panic:|^\s*\d+\s*\|)/i;

function isRawLogOrStackDump(raw: string): boolean {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return true;
  if (/^```[\s\S]*```$/.test(raw.trim())) return true;
  const logLines = lines.filter((l) => LOG_OR_STACK_LINE_RE.test(l));
  const tailLine = lines[lines.length - 1] ?? "";
  const tailHasNaturalCjk = /[\u4e00-\u9fff]{3,}/.test(tailLine) && !LOG_OR_STACK_LINE_RE.test(tailLine);
  if (tailHasNaturalCjk) return false;
  return logLines.length >= 2 && logLines.length / lines.length >= 0.5;
}

/**
 * Builds the 160-character `<pocket_reply_language>` anchor from recent owner utterances:
 * - Skips pure stack-trace/code dumps when earlier natural-language user utterances exist.
 * - Slices from the **tail** (most recent 160 chars) so pasted English logs followed by a
 *   trailing Chinese request preserve the user's actual reply language.
 */
export function buildReplyLanguageAnchor(recentUserUtterances: readonly string[]): string {
  const nonEmpty = recentUserUtterances.map((s) => s.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return "";
  const natural = nonEmpty.filter((s) => !isRawLogOrStackDump(s));
  const pool = natural.length > 0 ? natural : nonEmpty;
  const selected = pool.slice(-2).map((raw) => {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const nonLogTail = lines.filter((l) => !LOG_OR_STACK_LINE_RE.test(l));
    const focus = nonLogTail.length > 0 ? nonLogTail.join(" ") : raw;
    return oneLine(escapeTagPayload(focus)).trim();
  }).filter(Boolean);
  if (selected.length === 0) return "";
  const joined = selected.join(" / ");
  const sample =
    joined.length <= REPLY_LANGUAGE_ANCHOR_MAX_CHARS
      ? joined
      : joined.slice(joined.length - REPLY_LANGUAGE_ANCHOR_MAX_CHARS).trimStart();
  return `<pocket_reply_language>${sample}</pocket_reply_language>`;
}

/** Extracts ASCII & CJK content terms for memory utilization telemetry scoring. */
export function extractUtilizationTerms(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9._-]{2,24}/g)) {
    const tok = m[0]!;
    if (tok.length < UTILIZATION_MIN_ASCII_LEN || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= UTILIZATION_MAX_TERMS) return out;
  }
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    const chars = [...run];
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bg = chars[i]! + chars[i + 1]!;
      if (/[的了是在我有和就不人都一个上也很到说要去你会着没看好自这那吗呢吧啊哦]/.test(bg)) continue;
      if (seen.has(bg)) continue;
      seen.add(bg);
      out.push(bg);
      if (out.length >= UTILIZATION_MAX_TERMS) return out;
    }
  }
  return out;
}

export function formatMemorySourceTag(sources: readonly AssistantMemorySource[] | undefined): string {
  const first = sources?.[0];
  if (!first) return "";
  const label = MEMORY_SOURCE_KIND_ZH[first.kind] ?? first.kind;
  const detail =
    first.kind === "agent_turn"
      ? first.spaceName || first.agentTitle || first.harness || ""
      : first.kind === "calendar_task"
        ? first.taskTitle || first.taskId || ""
        : "";
  return detail ? `[来源:${label}·${clip(detail, 20)}]` : `[来源:${label}]`;
}

export function filterRelevantMemoryPromptHits(
  query: string,
  hits: readonly AssistantMemorySearchHit[],
): AssistantMemorySearchHit[] {
  if (hits.length === 0) return [];
  const stripped = query
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .replace(/[的了是在我有和就不人都一个上也很到说要去你会着没看好自这那吗呢吧啊哦嘛呀啦呗哈嗯把被让给从对与及或而但且]/g, "");
  const queryHasMultiCharContent = [...stripped].length >= 2;

  const survivingDirectIds = new Set<string>();
  const keptDirect: AssistantMemorySearchHit[] = [];
  for (const hit of hits) {
    if (hit.hop !== 0) continue;
    if (hit.node.validity === "historical") continue;
    if (hit.lexicalScore < PROMPT_RECALL_MIN_LEXICAL_SCORE) continue;
    if (
      queryHasMultiCharContent &&
      hit.matchedTerms.length === 1 &&
      SINGLE_CJK_CHAR_RE.test(hit.matchedTerms[0]!)
    ) {
      continue;
    }
    survivingDirectIds.add(hit.node.id);
    keptDirect.push(hit);
  }
  if (survivingDirectIds.size === 0) return [];

  const keptLeaps: AssistantMemorySearchHit[] = [];
  for (const hit of hits) {
    if (hit.hop === 0) continue;
    if (hit.node.validity === "historical") continue;
    if (hit.graphScore < PROMPT_RECALL_MIN_GRAPH_SCORE) continue;
    const anchor = hit.viaNodeIds[0];
    if (!anchor || !survivingDirectIds.has(anchor)) continue;
    keptLeaps.push(hit);
  }
  return [...keptDirect, ...keptLeaps];
}

/**
 * Builds both the legacy combined memory prompt block (preserving 100% unit-test compatibility
 * for `userMemoryPromptBlock`) AND cleanly split `{ stableCoreBlock, dynamicRecalledBlock }`
 * (with internal `(mem_xxx)` and `[1跳联想]` markers stripped for model-facing compiled prompts).
 */
export function buildSplitUserMemoryPrompt(opts: {
  memoryMesh: MemoryMeshStore;
  nowMs: number;
  currentQuery: string;
  recordRecall: boolean;
  occasion?: string;
  cachedCore?: CoreMemoryCacheEntry;
  scopes?: readonly string[];
  structuredMemory?: StructuredMemoryStore;
  unifiedMemory?: UnifiedMemoryService;
  coreTokenBudget?: number;
  onTelemetry: (data: Record<string, unknown>) => void;
}): {
  block: string;
  stableCoreBlock: string;
  dynamicRecalledBlock: string;
  memoryContext: TurnMemoryContext;
  nextCache?: CoreMemoryCacheEntry;
} {
  const { memoryMesh, nowMs, currentQuery, recordRecall, occasion } = opts;
  const scopes = opts.scopes ?? ["global"];
  const formatDayKey = (ts: number): string => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const todayDayKey = formatDayKey(nowMs);
  const RELATIVE_TIME_FACT_RE = /(?:仅|只)?(?:今天|今日|今晚|明早|明天|明日|后天|本周|这周|临时|本次|这次)/;
  const SINGLE_DAY_ONLY_RE = /(?:仅|只)(?:限)?(?:今天|今日|今晚)/;
  const isExpiredSingleDayFact = (n: AssistantMemoryNode): boolean =>
    SINGLE_DAY_ONLY_RE.test(n.fact) && formatDayKey(n.updatedAt) < todayDayKey;
  const listed = memoryMesh.list({ nowMs, scopes, activeOnly: true });
  const activeNodes = listed.nodes.filter((n) => !isExpiredSingleDayFact(n));
  const globalNodes = activeNodes.filter(n => memoryScope(n) === "global");
  const formatNodeLine = (n: AssistantMemoryNode, suffix?: string, includeInternalId = true): string => {
    const cat = n.category ? `[${n.category}] ` : "";
    const pin = n.pinned ? "[置顶] " : "";
    const srcTag = formatMemorySourceTag(n.sources);
    const taskTag = n.linkedTaskIds?.length ? `[关联任务 ${n.linkedTaskIds[0]}]` : "";
    const dateTag = RELATIVE_TIME_FACT_RE.test(n.fact) ? `[记于 ${formatDayKey(n.updatedAt)}]` : "";
    const validity =
      n.validity === "disputed" ? "（旧推断有冲突，待核实）" : n.validity === "needs_review" ? "（待复核）" : "";
    const activeEvo = n.evolution?.filter((e) => !memoryMesh.isForgotten(e.previousFact, memoryScope(n)));
    const lastEvo = activeEvo?.[activeEvo.length - 1];
    const evo = lastEvo
      ? `（曾觉得「${clip(oneLine(lastEvo.previousFact), 60)}」→ 现在觉得「${oneLine(n.fact)}」）`
      : "";
    const factText = evo ? `${cat}${pin}${evo}` : `${cat}${pin}${n.fact}`;
    const meta = [dateTag, srcTag, taskTag, includeInternalId ? suffix : ""].filter(Boolean).join(" ");
    const idTail = includeInternalId ? `（${n.id}）` : "";
    const line = `- ${factText}${validity}${meta ? ` ${meta}` : ""}${idTail}`;
    return includeInternalId ? line : escapeTagPayload(oneLine(line));
  };

  const boundaryLine =
    "使用边界：当前你明确说的话优先于旧记忆和旧推断；旧记忆只说明过去，不拿来强行反驳或硬念清单，聊天里也不要报出记忆 ID 或内部字段。";
  // Reserve headers, separators, structured memory block and the owner-priority boundary before allocating complete facts.
  const structuredPreview = opts.structuredMemory?.buildStablePromptBlock() ?? "";
  const structuredReserveBytes = structuredPreview
    ? Math.min(Buffer.byteLength(structuredPreview) + 2, Math.floor(STATIC_MEMORY_BYTES * 0.45))
    : 0;
  const coreHeaders = ["# 关于你我记着的事", ...Object.values(CORE_MEMORY_BLOCK_LABELS).map(l => "【"+l+"】"), boundaryLine];
  const projectHeading = "当前项目与会话：";
  const recallHeading = "当前话题联想到的记忆：";
  const within = (budget: number, headers: string[], tokenBudget?: number) => {
    let left = Math.max(0, budget - Buffer.byteLength(headers.join("\n")));
    let tokensLeft = tokenBudget !== undefined ? Math.max(0, tokenBudget) : Number.POSITIVE_INFINITY;
    return (node: AssistantMemoryNode) => {
      const bytes = Buffer.byteLength(formatNodeLine(node, undefined, false)) + 1;
      const tokens = estimateMemoryTokens(node.fact);
      if (bytes > left || tokens > tokensLeft) return false;
      left -= bytes;
      tokensLeft -= tokens;
      return true;
    };
  };
  const coreTokenBudget = opts.coreTokenBudget ?? opts.unifiedMemory?.tokenBudget ?? UNIFIED_MEMORY_CORE_TOKEN_BUDGET;
  const fitCore = within(STATIC_MEMORY_BYTES - structuredReserveBytes, coreHeaders, coreTokenBudget);
  const fitDynamic = within(TURN_MEMORY_BYTES, [projectHeading, recallHeading, boundaryLine]);

  const rev = listed.stats.revision;
  const hasGlobalScope = scopes.includes("global");
  const scopeKey = `${hasGlobalScope ? "global" : [...new Set(scopes)].sort().join("\0")}|sb:${structuredReserveBytes}|d:${todayDayKey}`;
  let frozenCore = opts.cachedCore?.revision === rev && opts.cachedCore?.scopeKey === scopeKey ? opts.cachedCore : undefined;
  if (!frozenCore) {
    const selected = new Set<string>();
    const coreCandidates = globalNodes
      .filter((n) => classifyCoreMemoryBlock(n) !== null)
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) ||
          Number(isSilentMemoryRule(b)) - Number(isSilentMemoryRule(a)) ||
          Number(b.authority === "owner") - Number(a.authority === "owner") ||
          (b.usefulCount ?? 0) - (a.usefulCount ?? 0) ||
          b.updatedAt - a.updatedAt ||
          a.id.localeCompare(b.id),
      )
      .filter(n => {
        const key = memoryFactKey(n.fact);
        if (selected.has(key) || !fitCore(n)) return false;
        selected.add(key);
        return true;
      })
      .slice(0, PROMPT_CORE_MEMORY_BUDGET);

    const grouped: Record<CoreMemoryBlockId, AssistantMemoryNode[]> = {
      preferences: [],
      rules: [],
      projects: [],
    };
    for (const node of coreCandidates) {
      const block = classifyCoreMemoryBlock(node);
      if (block) grouped[block].push(node);
    }

    const lines: string[] = [];
    const cleanLines: string[] = [];
    for (const blockId of ["rules", "preferences", "projects"] as const) {
      const items = grouped[blockId];
      if (items.length === 0) continue;
      lines.push(`【${CORE_MEMORY_BLOCK_LABELS[blockId]}】`);
      cleanLines.push(`【${CORE_MEMORY_BLOCK_LABELS[blockId]}】`);
      for (const item of items) {
        lines.push(formatNodeLine(item, undefined, true));
        cleanLines.push(formatNodeLine(item, undefined, false));
      }
    }

    const fallbackLines: string[] = [];
    const cleanFallbackLines: string[] = [];
    const fallbackIds = new Set<string>();
    if (lines.length === 0) {
      const durableFallback = globalNodes
        .filter(
          (n) =>
            n.validity !== "historical" && n.validity !== "disputed" &&
            (n.authority !== "inferred" || !n.sources?.some((s) => s.kind === "agent_turn")),
        )
        .slice(0, PROMPT_CORE_MEMORY_BUDGET);
      for (const item of durableFallback) {
        if (!fitCore(item)) continue;
        fallbackLines.push(formatNodeLine(item, undefined, true));
        cleanFallbackLines.push(formatNodeLine(item, undefined, false));
        fallbackIds.add(item.id);
      }
    }

    frozenCore = {
      revision: rev,
      scopeKey,
      lines,
      cleanLines,
      ids: new Set(coreCandidates.map((n) => n.id)),
      fallbackLines,
      cleanFallbackLines,
      fallbackIds,
    };
  }

  // De-duplicate raw facts (plus superseded evolution facts & topic keys) before escaping or truncating
  // structured entries. Project material never participates in this set so workspace switches preserve prefix bytes.
  const coreGlobalNodes = globalNodes.filter(n => frozenCore.ids.has(n.id) || frozenCore.fallbackIds.has(n.id));
  const emitted = new Set(coreGlobalNodes.map(n => memoryFactKey(n.fact)));
  const supersededFacts = new Set<string>();
  const activeTopicKeys = new Set<string>();
  for (const n of globalNodes) {
    if (n.topicKey?.trim()) activeTopicKeys.add(n.topicKey.trim().toLowerCase());
    for (const evo of n.evolution ?? []) supersededFacts.add(memoryFactKey(evo.previousFact));
  }
  const structured = opts.structuredMemory?.buildStablePromptBlock({
    excludeFact: (text, entryKey) => {
      const key = memoryFactKey(text);
      if (emitted.has(key) || supersededFacts.has(key)) return true;
      if (entryKey && activeTopicKeys.has(entryKey.trim().toLowerCase())) return true;
      emitted.add(key);
      return false;
    },
  }) ?? "";
  const stable = (core: string, trailingBoundary = false) => {
    const joined = [core, structured].filter(Boolean).join("\n\n");
    if (!trailingBoundary) return fitMemoryLines(joined, STATIC_MEMORY_BYTES);
    const tailBytes = Buffer.byteLength(boundaryLine) + 1;
    const head = fitMemoryLines(joined, Math.max(0, STATIC_MEMORY_BYTES - tailBytes));
    return head ? `${head}\n${boundaryLine}` : fitMemoryLines(boundaryLine, STATIC_MEMORY_BYTES);
  };

  const query = currentQuery.trim();
  const rawRecalled =
    query && listed.nodes.length
      ? memoryMesh.search(query, {
          limit: PROMPT_RECALLED_MEMORY_BUDGET + PROMPT_CORE_MEMORY_BUDGET, scopes,
          nowMs,
          includeDormant: false,
          includeDisputed: true,
          recordRecall: false,
        }).hits
      : [];
  const recalled = rerankHitsWithRRF(filterRelevantMemoryPromptHits(query, rawRecalled)).filter((h) => !isExpiredSingleDayFact(h.node));
  if (query && opts.unifiedMemory) {
    const ftsHits = opts.unifiedMemory.search(
      { query, limit: PROMPT_RECALLED_MEMORY_BUDGET, recordRecall: false },
      { scopes, nowMs },
    ).hits;
    const seenRecalledIds = new Set(recalled.map((h) => h.node.id));
    for (const item of ftsHits) {
      if (!item.node || seenRecalledIds.has(item.node.id) || isExpiredSingleDayFact(item.node)) continue;
      seenRecalledIds.add(item.node.id);
      recalled.push({
        node: item.node,
        score: item.matchScore ?? 0.5,
        lexicalScore: item.matchScore ?? 0.5,
        graphScore: 0,
        recencyScore: 0.5,
        hop: 0,
        viaNodeIds: [],
        viaEdgeIds: [],
        matchedTerms: item.matchedTerms ?? [query],
      });
    }
  }
  const projectNodes = activeNodes.filter(n => memoryScope(n) !== "global" && n.validity !== "disputed" && n.validity !== "needs_review");
  const ranked = new Map(recalled.map((h, index) => [h.node.id, index]));
  projectNodes.sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
    (ranked.get(a.id) ?? Infinity) - (ranked.get(b.id) ?? Infinity) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const project: AssistantMemoryNode[] = [];
  for (const node of projectNodes) {
    if (project.length >= PROJECT_MEMORY_BUDGET) break;
    const key = memoryFactKey(node.fact);
    if (emitted.has(key) || !fitDynamic(node)) continue;
    emitted.add(key);
    project.push(node);
  }
  const extraRecalled: AssistantMemorySearchHit[] = [];
  for (const hit of recalled) {
    if (extraRecalled.length + project.length >= PROMPT_RECALLED_MEMORY_BUDGET) break;
    const key = memoryFactKey(hit.node.fact);
    if (emitted.has(key) || !fitDynamic(hit.node)) continue;
    emitted.add(key);
    extraRecalled.push(hit);
  }
  const dynamicIds = [...project.map(n => n.id), ...extraRecalled.map(h => h.node.id)];
  const coreIds = [...frozenCore.ids];
  if (recordRecall && (recalled.length > 0 || project.length > 0)) {
    memoryMesh.recordFilteredRecall(
      [...new Set([...dynamicIds, ...recalled.filter(h => frozenCore.ids.has(h.node.id)).map(h => h.node.id)])],
      nowMs,
      frozenCore.ids,
    );
  }
  if (recordRecall && frozenCore.lines.length) memoryMesh.recordCoreExposure(coreIds, nowMs);

  opts.onTelemetry({
    occasion,
    totalNodes: listed.nodes.length,
    coreCount: frozenCore.ids.size,
    recalledCount: dynamicIds.length,
    coreIds,
    recalledIds: dynamicIds,
    queryLen: query.length,
    recordRecall,
  });

  const coreNodesById = new Map(listed.nodes.map((n) => [n.id, n]));
  const injectedNodes: Array<{ id: string; fact: string; category?: string }> = [];
  for (const id of coreIds) {
    const n = coreNodesById.get(id);
    if (n) injectedNodes.push({ id: n.id, fact: n.fact, category: n.category });
  }
  for (const id of frozenCore.fallbackIds) {
    const n = coreNodesById.get(id);
    if (n) injectedNodes.push({ id: n.id, fact: n.fact, category: n.category });
  }
  for (const n of project) injectedNodes.push({ id: n.id, fact: n.fact, category: n.category });
  for (const h of extraRecalled) {
    injectedNodes.push({ id: h.node.id, fact: h.node.fact, category: h.node.category });
  }
  const memoryContext: TurnMemoryContext = {
    occasion,
    totalNodes: listed.nodes.length,
    coreCount: frozenCore.ids.size,
    recalledCount: dynamicIds.length,
    injectedNodes,
  };

  const emptyBlock = EMPTY_USER_MEMORY_STABLE_BLOCK;
  if (listed.nodes.length === 0) {
    return {
      block: `\n\n${emptyBlock}`,
      stableCoreBlock: stable(emptyBlock),
      dynamicRecalledBlock: "",
      memoryContext,
      nextCache: undefined,
    };
  }

  const legacyBlocks: string[] = ["# 关于你我记着的事"];
  if (frozenCore.lines.length) legacyBlocks.push(...frozenCore.lines);
  else if (frozenCore.fallbackLines.length) legacyBlocks.push(...frozenCore.fallbackLines);

  const stableCoreLines: string[] = [];
  if (frozenCore.cleanLines.length) {
    stableCoreLines.push("# 关于你我记着的事", ...frozenCore.cleanLines);
  } else if (frozenCore.cleanFallbackLines.length) {
    stableCoreLines.push("# 关于你我记着的事", ...frozenCore.cleanFallbackLines);
  }

  const dynamicRecalledLines: string[] = [];
  if (project.length) {
    legacyBlocks.push(projectHeading, ...project.map(n => formatNodeLine(n)));
    dynamicRecalledLines.push(projectHeading, ...project.map(n => formatNodeLine(n, undefined, false)));
  }
  if (extraRecalled.length) {
    legacyBlocks.push(recallHeading);
    dynamicRecalledLines.push(recallHeading);
    for (const hit of extraRecalled) {
      const hopTag = hit.hop === 0 ? "[直连]" : hit.hop === 1 ? "[1跳联想]" : "[2跳联想]";
      legacyBlocks.push(formatNodeLine(hit.node, hopTag, true));
      dynamicRecalledLines.push(formatNodeLine(hit.node, undefined, false));
    }
  }
  if (dynamicIds.length && !stableCoreLines.length) dynamicRecalledLines.push(boundaryLine);

  if (!frozenCore.lines.length && !frozenCore.fallbackLines.length && !dynamicIds.length) {
    return { block: "", stableCoreBlock: stable(globalNodes.length ? "" : emptyBlock, Boolean(structured)), dynamicRecalledBlock: "", memoryContext, nextCache: frozenCore };
  }
  legacyBlocks.push(boundaryLine);

  return {
    block: `\n\n${legacyBlocks.join("\n")}`,
    stableCoreBlock: stable(globalNodes.length ? stableCoreLines.join("\n") : emptyBlock, globalNodes.length > 0),
    dynamicRecalledBlock: fitMemoryLines(dynamicRecalledLines.join("\n"), TURN_MEMORY_BYTES),
    memoryContext,
    nextCache: frozenCore,
  };
}
