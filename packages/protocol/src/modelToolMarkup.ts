/**
 * Shared parser, sanitizer, and streaming prefix guard for textual model tool-call markup
 * emitted by LLM/ACP backends (DSML single/double fullwidth or ASCII pipe variants,
 * `<function_calls>`, `<tool_call>`, and `<minimax:tool_call>`).
 */

export interface ParsedTextualToolCall {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ParsedTextualToolCallsResult {
  calls: ParsedTextualToolCall[];
  cleanText: string;
  hadMarkup: boolean;
  hadDisallowedCall: boolean;
}

const DSML_PREFIX = "[｜|]{1,2}\\s*DSML\\s*[｜|]{1,2}";
const DSML_CONTAINERS = "(?:function_calls|calls|tool_calls)";
const DSML_CONTAINER_RE = new RegExp(
  `<\\s*${DSML_PREFIX}\\s*${DSML_CONTAINERS}\\b[^>]*>([\\s\\S]*?)<\\/\\s*${DSML_PREFIX}\\s*${DSML_CONTAINERS}\\s*>`,
  "gi",
);
const DSML_INVOKE_RE = new RegExp(
  `<\\s*${DSML_PREFIX}\\s*invoke(?:\\s+([^>]*?))?(?:\\/>|>([\\s\\S]*?)<\\/\\s*${DSML_PREFIX}\\s*invoke\\s*>)`,
  "gi",
);
const DSML_PARAM_RE = new RegExp(
  `<\\s*${DSML_PREFIX}\\s*parameter\\s+([^>]*?)>([\\s\\S]*?)<\\/\\s*${DSML_PREFIX}\\s*parameter\\s*>`,
  "gi",
);
const DSML_STANDALONE_PARAM_RE = new RegExp(
  `<\\s*${DSML_PREFIX}\\s*parameter\\b[^>]*>[\\s\\S]*?<\\/\\s*${DSML_PREFIX}\\s*parameter\\s*>`,
  "gi",
);

const XML_FUNCTION_CALLS_RE = /<function_calls\b[^>]*>([\s\S]*?)<\/function_calls\s*>/gi;
const XML_MINIMAX_TOOL_CALL_RE = /<minimax:tool_call\b[^>]*>([\s\S]*?)<\/minimax:tool_call\s*>/gi;
const XML_TOOL_CALL_RE = /<tool_call\b[^>]*>([\s\S]*?)<\/tool_call\s*>/gi;
const XML_INVOKE_RE = /<invoke(?:\s+([^>]*?))?(?:\/>|>([\s\S]*?)<\/invoke\s*>)/gi;
const XML_PARAM_RE = /<parameter\s+([^>]*?)>([\s\S]*?)<\/parameter\s*>/gi;

const ATTR_NAME_RE = /\bname\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'>/]+))/i;
const ATTR_STRING_FLAG_RE = /\bstring\s*=\s*(?:"(true|false)"|'(true|false)'|(true|false))/i;
const ANY_MARKUP_HINT_RE = /(?:<\/?\s*(?:[｜|]{1,2}\s*)?DSML\b|<\/?(?:function_calls|tool_call|minimax:tool_call)\b)/i;

const MANGLED_DSML = "(?:[｜|]{1,2}\\s*DSML\\s*[｜|]{1,2}|DSML)";
const MANGLED_DSML_CONTAINER_RE = new RegExp(
  `<\\s*${MANGLED_DSML}\\s*${DSML_CONTAINERS}\\b[\\s\\S]*?<\\/\\s*${MANGLED_DSML}\\s*${DSML_CONTAINERS}\\b>?`,
  "gi",
);
const MANGLED_DSML_INVOKE_RE = new RegExp(
  `<\\s*${MANGLED_DSML}\\s*invoke\\b[\\s\\S]*?<\\/\\s*${MANGLED_DSML}\\s*invoke\\b>?`,
  "gi",
);
const MANGLED_DSML_PARAM_RE = new RegExp(
  `<\\s*${MANGLED_DSML}\\s*parameter\\b[\\s\\S]*?<\\/\\s*${MANGLED_DSML}\\s*parameter\\b>?`,
  "gi",
);
const MANGLED_DSML_SPLIT_HEAD_RE = new RegExp(
  `(^|\\n)[^\\n<]{0,240}<\\/\\s*${MANGLED_DSML}\\s*(?:parameter|invoke|${DSML_CONTAINERS})\\b>?`,
  "gi",
);
const UNCLOSED_DSML_TAIL_RE = new RegExp(
  `<\\s*(?:${DSML_PREFIX}|DSML\\s+(?:${DSML_CONTAINERS}|invoke|parameter)\\b)[\\s\\S]*$`,
  "gi",
);
const ORPHAN_DSML_CLOSE_RE = new RegExp(
  `<\\/\\s*${MANGLED_DSML}\\s*(?:(?:${DSML_CONTAINERS}|invoke|parameter)\\b)?>?`,
  "gi",
);
const UNCLOSED_XML_TOOL_TAIL_RE = /<(?:function_calls|tool_call|minimax:tool_call)\b[\s\S]*$/gi;
const ORPHAN_XML_TOOL_CLOSE_RE = /<\/(?:function_calls|tool_call|minimax:tool_call)\s*>/gi;

const CONFIRMED_STREAM_START_RE = /<(?:[｜|]{1,2}\s*DSML\s*[｜|]{1,2}|(?:function_calls|tool_call|minimax:tool_call)[\s>])/i;
const PARTIAL_DSML_TAIL_RE = /^<\s*[｜|]{1,2}\s*(?:d(?:s(?:m(?:l(?:\s*[｜|]{0,2})?)?)?)?)?$/i;
const XML_STREAM_OPENERS = ["<function_calls>", "<function_calls ", "<tool_call>", "<tool_call ", "<minimax:tool_call>", "<minimax:tool_call "] as const;
const MAX_PARTIAL_OPEN_TAG_CHARS = 24;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function readAttr(attrs: string, re: RegExp): string | undefined {
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3])?.trim() : undefined;
}

function parseTypedParameterValue(rawValue: string, stringFlag?: string): unknown {
  if (stringFlag?.toLowerCase() !== "false") return rawValue;
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  try { return JSON.parse(trimmed); } catch { return rawValue; }
}

function extractParameters(body: string, paramRe: RegExp): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  paramRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = paramRe.exec(body)) !== null) {
    const attrs = m[1] ?? "";
    const name = readAttr(attrs, ATTR_NAME_RE);
    if (!name) continue;
    input[name] = parseTypedParameterValue(m[2] ?? "", readAttr(attrs, ATTR_STRING_FLAG_RE));
  }
  return input;
}

function extractJsonToolObjects(rawJson: string): Array<{ name: string; input: Record<string, unknown>; id?: string }> {
  const trimmed = rawJson.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { return []; }
  const items = Array.isArray(parsed)
    ? parsed
    : isPlainRecord(parsed) && Array.isArray(parsed.tool_calls) ? parsed.tool_calls
    : isPlainRecord(parsed) ? [parsed] : [];
  const out: Array<{ name: string; input: Record<string, unknown>; id?: string }> = [];
  for (const item of items) {
    if (!isPlainRecord(item) || typeof item.name !== "string") continue;
    const name = item.name.trim();
    if (!name) continue;
    const rawInput = item.input ?? item.arguments ?? item.args ?? {};
    let input: Record<string, unknown> = {};
    if (isPlainRecord(rawInput)) {
      input = rawInput;
    } else if (typeof rawInput === "string" && rawInput.trim()) {
      try {
        const parsedInput = JSON.parse(rawInput);
        if (isPlainRecord(parsedInput)) input = parsedInput;
      } catch { /* ignore malformed stringified args */ }
    }
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;
    out.push({ name, input, ...(id ? { id } : {}) });
  }
  return out;
}

function stashUnrelatedCodeFences(input: string): { masked: string; restore: (s: string) => string } {
  const stashed: string[] = [];
  const masked = input.replace(/```[^\n]*\n[\s\S]*?```/g, (block) => {
    if (ANY_MARKUP_HINT_RE.test(block)) return block;
    const idx = stashed.push(block) - 1;
    return `\uE000HP_FENCE_${idx}\uE001`;
  });
  return {
    masked,
    restore: (s: string) =>
      stashed.length === 0 ? s : s.replace(/\uE000HP_FENCE_(\d+)\uE001/g, (_m, i) => stashed[Number(i)] ?? ""),
  };
}

/** Strips complete, unclosed/truncated, and legacy stripMd-mangled DSML/XML tool-call markup while preserving unrelated Markdown/code fences. */
export function stripModelToolCallMarkup(text: string): string {
  if (!text || !text.includes("<") || !ANY_MARKUP_HINT_RE.test(text)) return text;
  const { masked, restore } = stashUnrelatedCodeFences(text);
  let out = masked
    .replace(DSML_CONTAINER_RE, "")
    .replace(DSML_INVOKE_RE, "")
    .replace(DSML_STANDALONE_PARAM_RE, "")
    .replace(XML_MINIMAX_TOOL_CALL_RE, "")
    .replace(XML_FUNCTION_CALLS_RE, "")
    .replace(XML_TOOL_CALL_RE, "")
    .replace(MANGLED_DSML_CONTAINER_RE, "")
    .replace(MANGLED_DSML_INVOKE_RE, "")
    .replace(MANGLED_DSML_PARAM_RE, "")
    .replace(MANGLED_DSML_SPLIT_HEAD_RE, "$1")
    .replace(UNCLOSED_DSML_TAIL_RE, "")
    .replace(ORPHAN_DSML_CLOSE_RE, "")
    .replace(UNCLOSED_XML_TOOL_TAIL_RE, "")
    .replace(ORPHAN_XML_TOOL_CLOSE_RE, "");
  if (out === masked) return text;
  out = out.replace(/```[a-z0-9_-]*[ \t]*\n?[ \t]*```/gi, "");
  return restore(out).replace(/\n{3,}/g, "\n\n").trim();
}

/** Parses textual tool-call envelopes (DSML, `<function_calls>`, `<tool_call>`, `<minimax:tool_call>`) strictly validating against `allowedToolNames`. */
export function parseTextualToolCalls(
  rawText: string,
  allowedToolNames: ReadonlySet<string>,
  seqPrefix = "txt_call",
): ParsedTextualToolCallsResult {
  if (!rawText || !rawText.includes("<") || !ANY_MARKUP_HINT_RE.test(rawText)) {
    return { calls: [], cleanText: rawText, hadMarkup: false, hadDisallowedCall: false };
  }
  const { masked } = stashUnrelatedCodeFences(rawText);
  const calls: ParsedTextualToolCall[] = [];
  let hadMarkup = false;
  let hadDisallowedCall = false;
  let seq = 0;

  const recordCall = (name: string, input: Record<string, unknown>, id?: string) => {
    hadMarkup = true;
    if (!name || !allowedToolNames.has(name)) { hadDisallowedCall = true; return; }
    seq += 1;
    calls.push({ type: "tool_use", id: id || `${seqPrefix}_${seq}`, name, input });
  };
  const scanInvokes = (body: string, invokeRe: RegExp, paramRe: RegExp) => {
    invokeRe.lastIndex = 0;
    let inv: RegExpExecArray | null;
    while ((inv = invokeRe.exec(body)) !== null) {
      recordCall(readAttr(inv[1] ?? "", ATTR_NAME_RE) ?? "", inv[2] ? extractParameters(inv[2], paramRe) : {});
    }
  };

  let remaining = masked;
  remaining = remaining.replace(DSML_CONTAINER_RE, (_m, inner: string) => { hadMarkup = true; scanInvokes(inner, DSML_INVOKE_RE, DSML_PARAM_RE); return ""; });
  remaining = remaining.replace(DSML_INVOKE_RE, (full) => { hadMarkup = true; scanInvokes(full, DSML_INVOKE_RE, DSML_PARAM_RE); return ""; });
  remaining = remaining.replace(XML_MINIMAX_TOOL_CALL_RE, (_m, inner: string) => {
    hadMarkup = true;
    const before = calls.length, beforeDenied = hadDisallowedCall;
    scanInvokes(inner, XML_INVOKE_RE, XML_PARAM_RE);
    if (calls.length === before && hadDisallowedCall === beforeDenied) {
      for (const item of extractJsonToolObjects(inner)) recordCall(item.name, item.input, item.id);
    }
    return "";
  });
  remaining = remaining.replace(XML_FUNCTION_CALLS_RE, (_m, inner: string) => { hadMarkup = true; scanInvokes(inner, XML_INVOKE_RE, XML_PARAM_RE); return ""; });
  remaining = remaining.replace(XML_TOOL_CALL_RE, (_m, inner: string) => {
    hadMarkup = true;
    for (const item of extractJsonToolObjects(inner)) recordCall(item.name, item.input, item.id);
    return "";
  });

  const cleanText = stripModelToolCallMarkup(rawText);
  if (cleanText !== rawText) hadMarkup = true;
  return { calls, cleanText, hadMarkup, hadDisallowedCall };
}

/** Returns the streaming prefix guaranteed not to contain a confirmed or partial DSML/XML tool-call opening tag. */
export function computeSafeToolMarkupStreamPrefix(rawStreamed: string): string {
  if (!rawStreamed || !rawStreamed.includes("<")) return rawStreamed;
  let cutAt = rawStreamed.length;
  const confirmed = CONFIRMED_STREAM_START_RE.exec(rawStreamed);
  if (confirmed) {
    cutAt = confirmed.index;
    const before = rawStreamed.slice(Math.max(0, cutAt - 20), cutAt);
    const fenceMatch = /```[a-z0-9_-]*\s*$/i.exec(before);
    if (fenceMatch) cutAt -= fenceMatch[0].length;
  }
  const candidate = rawStreamed.slice(0, cutAt);
  const lastLt = candidate.lastIndexOf("<");
  if (lastLt >= 0 && candidate.length - lastLt <= MAX_PARTIAL_OPEN_TAG_CHARS) {
    const tail = candidate.slice(lastLt);
    const lowerTail = tail.toLowerCase();
    if (tail === "<" || /^<\s*$/.test(tail) || PARTIAL_DSML_TAIL_RE.test(tail) || XML_STREAM_OPENERS.some((o) => o.startsWith(lowerTail))) {
      return candidate.slice(0, lastLt);
    }
  }
  return candidate;
}

/** Centrally normalizes HTTP wire response blocks: parses allowlisted textual tool calls and strips residual/disallowed markup. */
export function normalizeLlmResponseToolMarkup<
  TBlock extends { type: string; text?: string; id?: string; name?: string; input?: unknown },
>(
  content: readonly TBlock[],
  opts: { allowToolUse: boolean; allowedToolNames: ReadonlySet<string>; seqPrefix?: string },
): { content: TBlock[]; extractedToolCalls: boolean; strippedMarkup: boolean } {
  const canParseCalls = opts.allowToolUse && !content.some((b) => b.type === "tool_use") && opts.allowedToolNames.size > 0;
  const next: TBlock[] = [];
  let extractedToolCalls = false, strippedMarkup = false, seq = 0;
  for (const block of content) {
    if (block.type !== "text" || typeof block.text !== "string") { next.push(block); continue; }
    if (canParseCalls) {
      seq += 1;
      const parsed = parseTextualToolCalls(block.text, opts.allowedToolNames, `${opts.seqPrefix ?? "txt_call"}_${seq}`);
      if (parsed.hadMarkup) strippedMarkup = true;
      if (parsed.cleanText.trim()) next.push({ ...block, text: parsed.cleanText });
      if (parsed.calls.length > 0) {
        extractedToolCalls = true;
        for (const call of parsed.calls) next.push(call as unknown as TBlock);
      }
    } else {
      const cleaned = stripModelToolCallMarkup(block.text);
      if (cleaned !== block.text) strippedMarkup = true;
      if (cleaned.trim()) next.push(cleaned === block.text ? block : { ...block, text: cleaned });
    }
  }
  return { content: next, extractedToolCalls, strippedMarkup };
}
