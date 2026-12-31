/**
 * Shared 3-gate purifier for companion phone activity feeds, calendar briefing notices,
 * and multi-session thread previews.
 *
 * Shift-Left Layer 1: eliminates raw `{"tool_calls":[...]}` JSON envelopes, unclosed tool
 * call drafts, internal XML wrappers (`<hc>`, `<tool_call>`, `<system>`), stack traces,
 * and raw engine/process strings before they can reach relay notices or client UI.
 */

const TOOL_CAPABILITY_ZH: ReadonlyArray<readonly [RegExp, string]> = [
  [/^browser|playwright|cdp|web_nav|click|scroll|screenshot/i, "浏览器"],
  [/^web_?search|^fetch|^webfetch|^search/i, "联网搜索"],
  [/^cu_|^desktop|^computer|^screen/i, "桌面操控"],
  [/^terminal|^shell|^exec|^bash|^run_command/i, "终端命令"],
  [/^memo|^memory/i, "记忆整理"],
  [/^task|^calendar|^reminder/i, "日程任务"],
  [/^social|^feishu|^wechat|^qq|^dingtalk|^wecom/i, "外部消息"],
  [/^herdr|^agent|^subagent|^delegate/i, "协作会话"],
];

/** Minimum visible characters required for a sanitized briefing reply to be considered substantive. */
export const MIN_SUBSTANTIVE_NOTICE_CHARS = 4;

const INTERNAL_TAG_BLOCK_RE =
  /<(hc|system|tool_call|tool_calls|function_calls|invoke|antml:function_calls)\b[^>]*>[\s\S]*?<\/\1>/gi;
const DANGLING_INTERNAL_TAG_RE =
  /<\/?(?:hc|system|tool_call|tool_calls|function_calls|invoke|antml:function_calls)\b[^>]*>/gi;
const RAW_STACK_LINE_RE = /^\s*at\s+(?:async\s+)?[\w$.<>[\]]+\s*\([^)\n]*:\d+:\d+\)\s*$/gm;
const RAW_HARNESS_PROCESS_RE =
  /^(?:antigravity|claude(?:-code)?|codex|opencode|gemini|aider|cursor|windsurf|pi|omp|amp|kimi|hermes)\s*(?:·\s*(?:进程\s+[^\n]+|(?:正在调用|已调用|最近调用|调用失败)\s+[\w.:-]+))?$/i;

export interface ToolCallStripResult {
  readonly text: string;
  readonly strippedToolCall: boolean;
  readonly toolNames: readonly string[];
}

export interface SanitizedNoticePayload {
  readonly text: string;
  readonly degraded: boolean;
  readonly strippedToolCall: boolean;
  readonly toolNames: readonly string[];
  readonly reason?: "raw_tool_call_only" | "empty_after_sanitize";
}

function extractToolNamesFromFragment(fragment: string, out: Set<string>): void {
  const re = /"name"\s*:\s*"([a-zA-Z0-9_.:-]{1,64})"?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(fragment)) !== null) {
    if (m[1]) out.add(m[1]);
  }
}

/**
 * Finds the matching closing brace index for an opening `{` at `startIdx`, respecting
 * JSON string escapes. Returns `-1` if the JSON object is truncated / unclosed.
 */
function findBalancedJsonObjectEnd(src: string, startIdx: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < src.length; i += 1) {
    const ch = src[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const TOOL_CALL_KEY_RE = /["']tool_calls?["']\s*:/;

/**
 * Locates the outermost unclosed JSON object `{` enclosing `markerIdx` using a
 * quote/escape-aware brace stack (no arbitrary character-distance cap).
 * Quotes are only tracked once inside an open `{`, so unmatched quotes in preceding
 * natural-language prose cannot corrupt JSON envelope detection.
 */
function findEnclosingJsonObjectStart(src: string, markerIdx: number): number {
  const stack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < markerIdx; i += 1) {
    const ch = src[i]!;
    if (stack.length === 0) {
      if (ch === "{") stack.push(i);
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      stack.push(i);
    } else if (ch === "}") {
      stack.pop();
    }
  }
  if (stack.length === 0) return -1;
  const jsonEnvelope = stack.find((pos) => /^\{\s*["']/.test(src.slice(pos)));
  return jsonEnvelope ?? stack[stack.length - 1]!;
}

/**
 * Strips all complete or truncated `{"tool_calls":[...]}` / `{"tool_call":...}` envelopes,
 * fenced JSON tool blocks, internal XML control tags, and raw stack trace frames from `input`.
 */
export function stripRawToolCallJson(input: string): ToolCallStripResult {
  if (!input) return { text: "", strippedToolCall: false, toolNames: [] };
  let work = input.replace(/\r\n?/g, "\n");
  let strippedToolCall = false;
  const toolNames = new Set<string>();

  // 1. Strip complete fenced code blocks whose payload contains `"tool_calls"` / `"tool_call"`.
  work = work.replace(/```(?:json|js|javascript)?\s*([\s\S]*?)```/gi, (full, inner: string) => {
    if (TOOL_CALL_KEY_RE.test(inner)) {
      strippedToolCall = true;
      extractToolNamesFromFragment(inner, toolNames);
      return "";
    }
    return full;
  });

  // 2. Strip unclosed trailing fenced block starting a tool_calls / tool_call payload.
  const openFenceIdx = work.search(/```(?:json|js|javascript)?\s*\{[\s\S]*?["']tool_calls?["']\s*:/i);
  if (openFenceIdx >= 0) {
    strippedToolCall = true;
    extractToolNamesFromFragment(work.slice(openFenceIdx), toolNames);
    work = work.slice(0, openFenceIdx);
  }

  // 3. Strip inline or top-level JSON objects containing `"tool_calls":` / `"tool_call":` (complete or truncated).
  let guard = 0;
  while (guard++ < 32) {
    const marker = work.search(TOOL_CALL_KEY_RE);
    if (marker < 0) break;
    strippedToolCall = true;
    const openIdx = findEnclosingJsonObjectStart(work, marker);
    if (openIdx < 0) {
      // Malformed/partial prefix without opening brace — drop from marker onward on that tail.
      extractToolNamesFromFragment(work.slice(marker), toolNames);
      work = work.slice(0, marker);
      break;
    }
    // Check if an unclosed ```json fence immediately precedes `openIdx`
    let sliceStart = openIdx;
    const before = work.slice(0, openIdx);
    const trailingFence = before.match(/```(?:json|js|javascript)?\s*$/i);
    if (trailingFence && trailingFence.index !== undefined) {
      sliceStart = trailingFence.index;
    }

    const endIdx = findBalancedJsonObjectEnd(work, openIdx);
    if (endIdx >= 0) {
      const fragment = work.slice(openIdx, endIdx + 1);
      extractToolNamesFromFragment(fragment, toolNames);
      // Consume optional closing ``` fence right after the JSON object
      let sliceEnd = endIdx + 1;
      const after = work.slice(sliceEnd);
      const closingFence = after.match(/^\s*```/);
      if (closingFence) sliceEnd += closingFence[0].length;
      work = work.slice(0, sliceStart) + work.slice(sliceEnd);
    } else {
      // Truncated JSON object (e.g. `{"tool_calls":[{"name":"browser_ac...`) — drop entire tail.
      extractToolNamesFromFragment(work.slice(openIdx), toolNames);
      work = work.slice(0, sliceStart);
      break;
    }
  }

  // 4. Strip internal XML wrappers and dangling stack frames.
  if (INTERNAL_TAG_BLOCK_RE.test(work) || DANGLING_INTERNAL_TAG_RE.test(work)) {
    work = work.replace(INTERNAL_TAG_BLOCK_RE, "").replace(DANGLING_INTERNAL_TAG_RE, "");
  }
  work = work.replace(RAW_STACK_LINE_RE, "");

  // 5. Collapse excess blank lines and trim outer whitespace.
  const cleaned = work
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    text: cleaned,
    strippedToolCall,
    toolNames: Array.from(toolNames),
  };
}

/** Maps a raw tool identifier (e.g. `browser_act`) to a friendly Chinese capability label. */
export function describeToolCapabilityZh(toolNames: readonly string[]): string | null {
  for (const raw of toolNames) {
    const clean = raw.trim();
    if (!clean) continue;
    for (const [re, zh] of TOOL_CAPABILITY_ZH) {
      if (re.test(clean)) return zh;
    }
  }
  return null;
}

/**
 * Gate 1 / Gate 2 purifier for scheduled briefings & activity notices.
 * Guarantees that a tool-call-only or empty payload is NEVER reported as `ok` or shown raw.
 */
export function sanitizeAssistantNoticePayload(
  rawReply: string,
  opts?: { taskTitle?: string },
): SanitizedNoticePayload {
  const stripped = stripRawToolCallJson(rawReply);
  const visibleLen = Array.from(stripped.text.replace(/[\s\p{P}\p{S}]+/gu, "")).length;
  const label = opts?.taskTitle?.trim() ? `「${cleanFeedTitle(opts.taskTitle)}」` : "该任务";

  if (visibleLen >= MIN_SUBSTANTIVE_NOTICE_CHARS) {
    return {
      text: stripped.text,
      degraded: false,
      strippedToolCall: stripped.strippedToolCall,
      toolNames: stripped.toolNames,
    };
  }

  if (stripped.strippedToolCall) {
    const cap = describeToolCapabilityZh(stripped.toolNames);
    const fallback = cap
      ? `${label}在调用${cap}收集信息时中断，未完成正文整理，可点击重新执行。`
      : `${label}在调用工具时中断，未生成完整正文，可点击重新执行。`;
    return {
      text: fallback,
      degraded: true,
      strippedToolCall: true,
      toolNames: stripped.toolNames,
      reason: "raw_tool_call_only",
    };
  }

  return {
    text: `${label}执行结束但未生成有效摘要，可点击重新执行。`,
    degraded: true,
    strippedToolCall: false,
    toolNames: [],
    reason: "empty_after_sanitize",
  };
}

/** Strips noisy machine/status prefixes from titles before rendering on phone feed cards. */
export function cleanFeedTitle(rawTitle: string): string {
  const cleaned = stripRawToolCallJson(rawTitle).text
    .replace(/^action\s+required\s*[|｜:：]\s*/i, "")
    .replace(/^日历任务\s*[·・:：]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "动态更新";
}

/** Returns true when a snippet looks like raw internal harness / process output. */
export function isRawEngineLogSnippet(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (RAW_HARNESS_PROCESS_RE.test(trimmed)) return true;
  if (/(?:^|\s)进程\s+[\w.-]+(?:[、,]\s*[\w.-]+)*/.test(trimmed)) return true;
  return false;
}

/**
 * Translates raw runtime agent state (harness, subagent count, tool/process telemetry)
 * into concise, natural Chinese prose with zero raw engine identifiers or process dumps.
 */
export function humanizeAgentRuntimeDetail(input: {
  errored?: boolean;
  status?: string;
  subagentsWorking?: number;
  toolText?: string;
  hasProcesses?: boolean;
}): string {
  if (input.errored) {
    return "执行遇到中断错误，需要你查看并决定下一步。";
  }
  if (input.status === "blocked") {
    return "正在等待你的确认或补充信息。";
  }
  if ((input.subagentsWorking ?? 0) > 0) {
    return `当前有 ${input.subagentsWorking} 个子任务正在并行处理中。`;
  }
  if (input.status === "working") {
    const toolText = input.toolText?.trim() ?? "";
    if (toolText) {
      const m = toolText.match(/^(正在调用|已调用|最近调用|调用失败)\s+(.+)$/);
      const verb = m?.[1];
      const toolName = m?.[2] ?? "";
      const cap = describeToolCapabilityZh([toolName]);
      if (verb === "调用失败") {
        return cap ? `调用${cap}时遇到异常，正在尝试恢复。` : `${verb} ${toolName}，正在尝试恢复。`;
      }
      if (cap) {
        return `正在通过${cap}推进当前任务。`;
      }
      if (verb && toolName) {
        return `${verb} ${toolName}，正在推进当前任务。`;
      }
    }
    return input.hasProcesses ? "正在后台执行构建或检查步骤。" : "正在专注推进当前任务。";
  }
  if (input.status === "done" || input.status === "idle") {
    return "本轮已结束，可随时查看进展。";
  }
  return "会话状态已更新。";
}
