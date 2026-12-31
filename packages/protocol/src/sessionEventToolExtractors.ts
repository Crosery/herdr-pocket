import {
  isAsyncQuestionToolName,
  isQuestionToolName,
} from "./askQuestion.ts";
import { markdownTasks, normalizeTodoStatus } from "./todoProjection.ts";

export type SessionToolSemanticKind =
  | "user_visible_message"
  | "interactive_question"
  | "status_update"
  | "tool_activity";

export type UserVisibleMessageChannel =
  | "assistant"
  | "async_message_tool"
  | "message_tool";

export type UserVisibleMessageDeliveryState =
  | "delivered"
  | "pending"
  | "accepted"
  | "rejected"
  | "failed";

export interface ProjectedStatusStep {
  text: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
}

export interface ParsedUserVisibleMessagePayload {
  text: string;
  title?: string;
}

export interface ParsedUserVisibleToolResult {
  deliveryState: UserVisibleMessageDeliveryState;
  deliveryReason?: string;
  /** True only when the result positively confirms user delivery/acceptance. */
  confirmed: boolean;
  receiptSuppressed: boolean;
  isPureReceipt: boolean;
}

const VALID_NAMESPACE_PREFIX_RE = /^[a-z0-9][a-z0-9_.:/-]*(?:[.:/]|__)$/i;
const MAX_JSON_DEPTH = 4;
const MAX_RESULT_SCAN_CHARS = 16_384;

const ASYNC_USER_MESSAGE_TOOLS = new Set([
  "sendmessagetouserasync",
  "notifyuserasync",
  "messageuserasync",
  "sendusermessageasync",
  "postusermessageasync",
  "replytouserasync",
  "respondtouserasync",
  "informuserasync",
  "sendupdatetouserasync",
]);

const SYNC_USER_MESSAGE_TOOLS = new Set([
  "sendmessagetouser",
  "notifyuser",
  "messageuser",
  "sendusermessage",
  "postusermessage",
  "replytouser",
  "respondtouser",
  "informuser",
  "sendupdatetouser",
  "updateuser",
]);

const QUESTION_TOOL_COMPACT_NAMES = new Set([
  "ask",
  "askquestion",
  "askuserquestion",
  "askuser",
  "askhuman",
  "userinput",
  "clarify",
  "question",
  "requestuserinput",
  "requestuserinputasync",
  "askfollowupquestion",
  "userquestion",
  "askuserconfirmation",
  "requestconfirmation",
  "promptuser",
  "inquire",
  "confirmaction",
  "confirm",
]);

const STATUS_UPDATE_TOOLS = new Set([
  "updateplan",
  "planupdate",
  "updatesteps",
  "stepupdate",
  "todowrite",
  "writetodos",
  "updatetodolist",
  "settodos",
  "taskboundary",
  "updateprogress",
  "reportprogress",
  "updatestatus",
  "setstatus",
]);

const MESSAGE_TEXT_KEYS = ["message", "text", "content", "body", "markdown"] as const;
const MESSAGE_CONTAINER_KEYS = ["payload", "params", "arguments", "data", "input"] as const;
const MESSAGE_TITLE_KEYS = ["title", "subject", "heading", "header"] as const;
const RESULT_WRAPPER_KEYS = new Set(["output", "result", "data", "content", "function_call_output", "tool_output"]);
const REJECTED_STATUS_VALUES = new Set(["rejected", "denied", "cancelled", "canceled", "refused", "dropped", "declined"]);
const FAILED_STATUS_VALUES = new Set(["failed", "error", "errored", "timeout"]);
const ACCEPTED_STATUS_VALUES = new Set(["accepted", "queued", "enqueued"]);
const DELIVERED_STATUS_VALUES = new Set(["delivered", "sent", "ok", "success", "completed", "done"]);
const RECEIPT_ONLY_TEXT_RE = /^(?:ok|sent|delivered|accepted|queued|done|success)\.?$/i;
const FLAT_ACCEPTED_EXACT_RE = /^accepted\s*[:=]\s*(true|false)(?:\s*[,;]\s*(?:status|reason|error|detail|request_id)\s*[:=]\s*[^,;\r\n]+)*$/i;
const FLAT_ACCEPTED_BOOL_RE = /^accepted\s*[:=]\s*(true|false)\b/i;
const FLAT_REASON_RE = /\b(?:reason|error|detail)\s*[:=]\s*([^,;\r\n]+)/i;
const INTERNAL_META_TAG_RE = /<(?:citation_entries|rollout_ids)>[\s\S]*?<\/(?:citation_entries|rollout_ids)>/gi;
const PRIVATE_THOUGHT_TAG_NAMES = [
  "thinking",
  "think",
  "hidden_thought",
  "internal_thought",
  "private_thought",
  "redacted_reasoning",
  "antthinking",
  "thought",
] as const;

export function splitToolNamespace(rawName?: string | null): { bare: string; compact: string } | null {
  if (typeof rawName !== "string") return null;
  const lower = rawName.trim().toLowerCase();
  if (!lower) return null;
  const sepIdx = Math.max(
    lower.lastIndexOf("__"),
    lower.lastIndexOf("."),
    lower.lastIndexOf(":"),
    lower.lastIndexOf("/"),
  );
  if (sepIdx >= 0) {
    const sepLen = lower.startsWith("__", sepIdx) ? 2 : 1;
    const prefix = lower.slice(0, sepIdx + sepLen);
    if (!VALID_NAMESPACE_PREFIX_RE.test(prefix)) {
      return { bare: lower, compact: lower.replace(/[_-]+/g, "") };
    }
    const bare = lower.slice(sepIdx + sepLen);
    return bare ? { bare, compact: bare.replace(/[_-]+/g, "") } : null;
  }
  return { bare: lower, compact: lower.replace(/[_-]+/g, "") };
}

export function isAsyncUserVisibleMessageToolName(name?: string | null): boolean {
  const parts = splitToolNamespace(name);
  return parts !== null && ASYNC_USER_MESSAGE_TOOLS.has(parts.compact);
}

const USER_VISIBLE_MSG_NAME_CACHE = new Map<string, boolean>();
const TOOL_NAME_CACHE_CAP = 256;

export function isUserVisibleMessageToolName(name?: string | null): boolean {
  if (typeof name !== "string" || !name) return false;
  const cached = USER_VISIBLE_MSG_NAME_CACHE.get(name);
  if (cached !== undefined) return cached;
  const parts = splitToolNamespace(name);
  const hit = parts !== null && (ASYNC_USER_MESSAGE_TOOLS.has(parts.compact) || SYNC_USER_MESSAGE_TOOLS.has(parts.compact));
  if (USER_VISIBLE_MSG_NAME_CACHE.size < TOOL_NAME_CACHE_CAP) {
    USER_VISIBLE_MSG_NAME_CACHE.set(name, hit);
  }
  return hit;
}

export function isInteractiveQuestionToolName(name?: string | null): boolean {
  if (isQuestionToolName(name)) return true;
  const parts = splitToolNamespace(name);
  return parts !== null && (isQuestionToolName(parts.bare) || QUESTION_TOOL_COMPACT_NAMES.has(parts.compact));
}

export function isStatusUpdateToolName(name?: string | null): boolean {
  const parts = splitToolNamespace(name);
  return parts !== null && STATUS_UPDATE_TOOLS.has(parts.compact);
}

/** Single-source semantic classifier for every harness tool call across Desktop, Mobile, and Hostd. */
export function classifySessionToolKind(name?: string | null): SessionToolSemanticKind {
  if (isUserVisibleMessageToolName(name)) return "user_visible_message";
  if (isInteractiveQuestionToolName(name)) return "interactive_question";
  if (isStatusUpdateToolName(name)) return "status_update";
  return "tool_activity";
}

export function clipProjectedText(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : clean;
}

function tryJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function readCI(rec: Record<string, unknown>, lowerKey: string): unknown {
  if (Object.prototype.hasOwnProperty.call(rec, lowerKey)) return rec[lowerKey];
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === lowerKey) return v;
  }
  return undefined;
}

function hasCI(rec: Record<string, unknown>, lowerKey: string): boolean {
  if (Object.prototype.hasOwnProperty.call(rec, lowerKey)) return true;
  for (const k of Object.keys(rec)) {
    if (k.toLowerCase() === lowerKey) return true;
  }
  return false;
}

function joinTypedTextBlocks(blocks: readonly unknown[]): string {
  const parts: string[] = [];
  for (const item of blocks) {
    if (typeof item === "string") {
      if (item.trim()) parts.push(item);
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const type = readCI(rec, "type");
      const text = readCI(rec, "text");
      if (
        typeof text === "string" &&
        text.trim() &&
        (type === undefined || type === "text" || type === "output_text" || type === "input_text")
      ) {
        parts.push(text);
      }
    }
  }
  return parts.join("\n");
}

function unwrapMessageValue(value: unknown, depth: number): ParsedUserVisibleMessagePayload | null {
  if (value == null || depth > MAX_JSON_DEPTH) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    // Malformed JSON object/array strings (e.g. truncated payload) MUST return null rather than guessing.
    if (trimmed[0] === "{" || trimmed[0] === "[") {
      const parsed = tryJsonParse(trimmed);
      if (parsed === undefined) return null;
      return unwrapMessageValue(parsed, depth + 1);
    }
    if (trimmed[0] === '"') {
      const parsed = tryJsonParse(trimmed);
      if (parsed !== undefined) return unwrapMessageValue(parsed, depth + 1);
      return null;
    }
    // Only allow a plain top-level string when it wasn't an object envelope.
    return depth === 0 ? { text: value } : null;
  }
  if (Array.isArray(value)) {
    const joined = joinTypedTextBlocks(value);
    return joined.trim() ? { text: joined } : null;
  }
  if (typeof value !== "object") return null;

  const rec = value as Record<string, unknown>;
  let title: string | undefined;
  for (const tk of MESSAGE_TITLE_KEYS) {
    const tv = readCI(rec, tk);
    if (typeof tv === "string" && tv.trim()) {
      title = tv.trim();
      break;
    }
  }

  for (const mk of MESSAGE_TEXT_KEYS) {
    if (!hasCI(rec, mk)) continue;
    const mv = readCI(rec, mk);
    if (typeof mv === "string") {
      return mv.trim() ? { text: mv, ...(title ? { title } : {}) } : null;
    }
    if (Array.isArray(mv)) {
      const joined = joinTypedTextBlocks(mv);
      return joined.trim() ? { text: joined, ...(title ? { title } : {}) } : null;
    }
    // Non-string primary message field (e.g. `{ message: { value: "..." } }`) is invalid payload.
    return null;
  }

  for (const ck of MESSAGE_CONTAINER_KEYS) {
    const cv = readCI(rec, ck);
    if (cv !== undefined) {
      const nested = unwrapMessageValue(cv, depth + 1);
      if (nested) {
        return {
          text: nested.text,
          ...(title ?? nested.title ? { title: title ?? nested.title } : {}),
        };
      }
    }
  }
  return null;
}

/**
 * Extracts validated user-visible prose from both object (`function_call.arguments`) and JSON-string
 * (`custom_tool_call.input`) payloads. Normalizes only `\r\n`/`\r` line endings to `\n` while
 * preserving paragraph blank lines, single newlines, Markdown hard breaks, lists, bold, and code fences.
 */
export function extractUserVisibleMessagePayload(input: unknown): ParsedUserVisibleMessagePayload | null {
  const parsed = unwrapMessageValue(input, 0);
  if (!parsed) return null;
  const normalized = parsed.text.replace(/\r\n?/g, "\n");
  const cleaned = stripPrivateReasoningBlocks(normalized);
  if (!cleaned.trim()) return null;
  return { text: cleaned, ...(parsed.title ? { title: parsed.title } : {}) };
}

/**
 * Produces a clean single-line plain-text preview for an unconfirmed/failed user-visible message tool
 * call so tool headers NEVER expose raw `{"message":...}` JSON envelopes.
 */
export function summarizeUserVisibleMessageToolInput(input: unknown, maxLen = 96): string {
  const parsed = extractUserVisibleMessagePayload(input);
  if (!parsed) return "";
  const plain = parsed.text
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, " [代码块] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/^#{1,6}\s+/gm, "");
  return clipProjectedText(plain, maxLen);
}

function stripTranscriptTimestamps(raw: string): string {
  return raw
    .trim()
    .split(/\r?\n/)
    .filter((l) => !/^(?:Created At|Completed At):\s+\S+$/i.test(l.trim()))
    .join("\n")
    .trim();
}

function extractReasonString(rec: Record<string, unknown>): string | undefined {
  for (const key of ["reason", "error", "detail", "details"]) {
    const v = readCI(rec, key);
    if (typeof v === "string" && v.trim()) return v.trim();
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const nested = readCI(v as Record<string, unknown>, "message");
      if (typeof nested === "string" && nested.trim()) return nested.trim();
    }
  }
  return undefined;
}

function hasNonZeroExitCode(rec: Record<string, unknown>): boolean {
  const direct = readCI(rec, "exit_code") ?? readCI(rec, "exitCode");
  if (typeof direct === "number" && Number.isFinite(direct) && direct !== 0) return true;
  const meta = readCI(rec, "metadata");
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const m = meta as Record<string, unknown>;
    const code = readCI(m, "exit_code") ?? readCI(m, "exitCode");
    if (typeof code === "number" && Number.isFinite(code) && code !== 0) return true;
  }
  return false;
}

interface ParsedResultSignals {
  accepted?: boolean;
  invalidAcceptedType?: boolean;
  ok?: boolean;
  status?: string;
  reason?: string;
  hasErrorField?: boolean;
  nonZeroExit?: boolean;
  pureReceipt: boolean;
}

function inspectResultObject(raw: unknown, depth: number): ParsedResultSignals | null {
  if (raw == null || depth > MAX_JSON_DEPTH) return null;
  if (typeof raw === "string") {
    if (raw.length > MAX_RESULT_SCAN_CHARS) return null;
    const body = stripTranscriptTimestamps(raw);
    if (!body) return null;
    if (body[0] === "{" || body[0] === "[" || body[0] === '"') {
      const parsed = tryJsonParse(body);
      if (parsed !== undefined) return inspectResultObject(parsed, depth + 1);
      return null;
    }
    if (!/[\r\n]/.test(body) && FLAT_ACCEPTED_EXACT_RE.test(body)) {
      const match = FLAT_ACCEPTED_BOOL_RE.exec(body);
      const reason = FLAT_REASON_RE.exec(body)?.[1]?.trim();
      return {
        accepted: match?.[1]?.toLowerCase() === "true",
        ...(reason ? { reason } : {}),
        pureReceipt: true,
      };
    }
    if (RECEIPT_ONLY_TEXT_RE.test(body)) {
      return { status: body.replace(/\.$/, "").toLowerCase(), pureReceipt: true };
    }
    return null;
  }
  if (Array.isArray(raw)) {
    if (raw.length === 1) return inspectResultObject(raw[0], depth + 1);
    const joined = joinTypedTextBlocks(raw);
    return joined.trim() ? inspectResultObject(joined, depth + 1) : null;
  }
  if (typeof raw !== "object") return null;

  const rec = raw as Record<string, unknown>;
  // Single text block envelope (`{ type: "output_text", text: '{"accepted":true}' }`).
  const blockType = readCI(rec, "type");
  const blockText = readCI(rec, "text");
  if (
    typeof blockText === "string" &&
    (blockType === "text" || blockType === "output_text") &&
    !hasCI(rec, "accepted") &&
    !hasCI(rec, "error")
  ) {
    return inspectResultObject(blockText, depth + 1);
  }

  let nested: ParsedResultSignals | null = null;
  for (const [k, v] of Object.entries(rec)) {
    if (RESULT_WRAPPER_KEYS.has(k.toLowerCase())) {
      const cand = inspectResultObject(v, depth + 1);
      if (cand) {
        nested = cand;
        break;
      }
    }
  }

  const hasAcceptedKey = hasCI(rec, "accepted");
  const acceptedVal = hasAcceptedKey ? readCI(rec, "accepted") : undefined;
  const invalidAcceptedType = Boolean((hasAcceptedKey && typeof acceptedVal !== "boolean") || nested?.invalidAcceptedType);
  const okVal = readCI(rec, "ok") ?? readCI(rec, "success");
  const statusVal = readCI(rec, "status") ?? readCI(rec, "state");
  const errVal = readCI(rec, "error");
  const nonZeroExit = hasNonZeroExitCode(rec) || Boolean(nested?.nonZeroExit);
  const reason = extractReasonString(rec) ?? nested?.reason;

  const accepted = typeof acceptedVal === "boolean" ? acceptedVal : nested?.accepted;
  const ok = typeof okVal === "boolean" ? okVal : nested?.ok;
  const status = typeof statusVal === "string" ? statusVal.trim().toLowerCase() : nested?.status;
  const hasErrorField = Boolean(
    (typeof errVal === "string" && errVal.trim()) ||
    (errVal && typeof errVal === "object") ||
    errVal === true ||
    nested?.hasErrorField,
  );

  if (accepted !== undefined || invalidAcceptedType || ok !== undefined || status !== undefined || hasErrorField || nonZeroExit) {
    return {
      accepted,
      invalidAcceptedType,
      ok,
      status,
      ...(reason ? { reason } : {}),
      hasErrorField,
      nonZeroExit,
      pureReceipt: true,
    };
  }
  return nested;
}

/**
 * Strictly interprets a `tool_result` for a user-visible message tool.
 * - `accepted: false` (even with `is_error: false`), non-zero `metadata.exit_code`, `error` fields,
 *   non-boolean `"accepted": "false"`, and empty/unknown `{}` receipts are NEVER confirmed.
 * - Pure positive receipts like `{"accepted": true}` are confirmed and suppressed from raw UI noise.
 */
export function parseUserVisibleToolResult(
  output: unknown,
  isError = false,
  isAsync = false,
): ParsedUserVisibleToolResult {
  const sig = inspectResultObject(output, 0);
  if (sig?.accepted === false || (sig?.status && REJECTED_STATUS_VALUES.has(sig.status))) {
    return {
      deliveryState: "rejected",
      ...(sig.reason ? { deliveryReason: sig.reason } : {}),
      confirmed: false,
      receiptSuppressed: true,
      isPureReceipt: sig.pureReceipt,
    };
  }
  if (
    isError ||
    sig?.nonZeroExit ||
    sig?.ok === false ||
    sig?.hasErrorField ||
    sig?.invalidAcceptedType ||
    (sig?.status && FAILED_STATUS_VALUES.has(sig.status))
  ) {
    const rawReason =
      sig?.reason ??
      (typeof output === "string" && stripTranscriptTimestamps(output)
        ? clipProjectedText(stripTranscriptTimestamps(output), 140)
        : undefined);
    return {
      deliveryState: "failed",
      ...(rawReason ? { deliveryReason: rawReason } : {}),
      confirmed: false,
      receiptSuppressed: true,
      isPureReceipt: Boolean(sig?.pureReceipt),
    };
  }
  if (sig?.accepted === true) {
    return { deliveryState: "accepted", confirmed: true, receiptSuppressed: true, isPureReceipt: true };
  }
  if (!isAsync) {
    if (sig?.ok === true || (sig?.status && (DELIVERED_STATUS_VALUES.has(sig.status) || ACCEPTED_STATUS_VALUES.has(sig.status)))) {
      return { deliveryState: "delivered", confirmed: true, receiptSuppressed: true, isPureReceipt: true };
    }
    // Non-error sync tools (e.g. `notify_user`) with empty/plain text confirmation are delivered.
    const emptyBody = typeof output === "string" ? !stripTranscriptTimestamps(output) : output == null;
    if (emptyBody || (typeof output === "string" && !output.trim().startsWith("{"))) {
      return { deliveryState: "delivered", confirmed: true, receiptSuppressed: true, isPureReceipt: true };
    }
  }
  // Async tools require an explicit positive acceptance receipt (`accepted: true`); empty `{}` or unknown output is NOT confirmed.
  return {
    deliveryState: "rejected",
    confirmed: false,
    receiptSuppressed: false,
    isPureReceipt: false,
  };
}

/** True only when a `tool_result` positively confirms delivery/acceptance of a user-visible message tool. */
export function isConfirmedUserVisibleMessageResult(output: unknown, isError = false, isAsync = true): boolean {
  return parseUserVisibleToolResult(output, isError, isAsync).confirmed;
}

function matchPrivateThoughtTag(lower: string, text: string, i: number): { isClose: boolean; name: string; end: number } | null {
  const isClose = lower.startsWith("</", i);
  const start = isClose ? i + 2 : i + 1;
  for (const name of PRIVATE_THOUGHT_TAG_NAMES) {
    if (!lower.startsWith(name, start)) continue;
    let c = start + name.length;
    while (c < text.length && (text[c] === " " || text[c] === "\t")) c += 1;
    if (c < text.length && text[c] === ">") return { isClose, name, end: c + 1 };
  }
  return null;
}

/**
 * Strips private reasoning tags (`<think>`, `<thinking>`, `<hidden_thought>`, `<internal_thought>`,
 * `<private_thought>`, `<redacted_reasoning>`, orphan leading `</think>`) and internal harness
 * metadata tags outside Markdown code fences and inline code spans, preserving exact internal newlines.
 */
export function stripPrivateReasoningBlocks(text: string): string {
  if (!text) return "";
  if (!text.includes("<")) return text;
  const lower = text.toLowerCase();
  const hasCandidate =
    PRIVATE_THOUGHT_TAG_NAMES.some((t) => lower.includes(`<${t}`) || lower.includes(`</${t}`)) ||
    lower.includes("<citation_entries>") ||
    lower.includes("<rollout_ids>");
  if (!hasCandidate) return text;

  const len = text.length;
  const out: string[] = [];
  let segStart = 0;
  let activeTag = "";
  let depth = 0;
  let sawOpen = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inlineTicks = 0;
  let atLineStart = true;

  for (let i = 0; i < len;) {
    const ch = text[i]!;
    if (fenceLen > 0) {
      if (atLineStart) {
        let j = i;
        while (j < len && j - i < 3 && text[j] === " ") j += 1;
        let run = 0;
        while (j + run < len && text[j + run] === fenceChar) run += 1;
        if (run >= fenceLen) {
          let tail = j + run;
          while (tail < len && (text[tail] === " " || text[tail] === "\t")) tail += 1;
          if (tail >= len || text[tail] === "\n" || text[tail] === "\r") {
            fenceChar = "";
            fenceLen = 0;
            i = tail < len ? (text[tail] === "\r" && text[tail + 1] === "\n" ? tail + 2 : tail + 1) : len;
            atLineStart = true;
            continue;
          }
        }
      }
      const nl = text.indexOf("\n", i);
      if (nl < 0) break;
      i = nl + 1;
      atLineStart = true;
      continue;
    }
    if (inlineTicks > 0) {
      if (ch === "`") {
        let run = 1;
        while (i + run < len && text[i + run] === "`") run += 1;
        if (run === inlineTicks) inlineTicks = 0;
        i += run;
        atLineStart = false;
        continue;
      }
      atLineStart = ch === "\n";
      i += 1;
      continue;
    }
    if (atLineStart && depth === 0) {
      let j = i;
      while (j < len && j - i < 3 && text[j] === " ") j += 1;
      const fc = text[j];
      if (fc === "`" || fc === "~") {
        let run = 0;
        while (j + run < len && text[j + run] === fc) run += 1;
        if (run >= 3) {
          const nl = text.indexOf("\n", j + run);
          fenceChar = fc;
          fenceLen = run;
          i = nl < 0 ? len : nl + 1;
          atLineStart = true;
          continue;
        }
      }
    }
    if (ch === "`" && depth === 0) {
      let run = 1;
      while (i + run < len && text[i + run] === "`") run += 1;
      const closeIdx = text.indexOf("`".repeat(run), i + run);
      if (closeIdx >= 0 && text.slice(i + run, closeIdx).indexOf("\n\n") < 0) inlineTicks = run;
      i += run;
      atLineStart = false;
      continue;
    }
    if (ch === "<") {
      const tag = matchPrivateThoughtTag(lower, text, i);
      if (tag) {
        if (depth > 0) {
          if (!tag.isClose && tag.name === activeTag) depth += 1;
          else if (tag.isClose && tag.name === activeTag && --depth === 0) {
            activeTag = "";
            segStart = tag.end;
          }
          i = tag.end;
          atLineStart = false;
          continue;
        }
        if (!tag.isClose) {
          sawOpen = true;
          if (i > segStart) out.push(text.slice(segStart, i));
          activeTag = tag.name;
          depth = 1;
          segStart = len;
          i = tag.end;
          atLineStart = false;
          continue;
        }
        if (!sawOpen && out.length === 0) {
          segStart = tag.end;
          i = tag.end;
          atLineStart = false;
          continue;
        }
      }
    }
    if (ch === "\n") atLineStart = true;
    else if (ch !== "\r") atLineStart = false;
    i += 1;
  }

  if (depth === 0 && segStart < len) out.push(text.slice(segStart));
  const joined = out.join("");
  if (!joined.includes("<citation_entries>") && !joined.includes("<rollout_ids>")) {
    return joined.replace(/^\s+/, "").trimEnd();
  }
  const fencedParts = joined.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g);
  for (let idx = 0; idx < fencedParts.length; idx += 2) {
    fencedParts[idx] = fencedParts[idx]!.replace(INTERNAL_META_TAG_RE, "");
  }
  return fencedParts.join("").replace(/^\s+/, "").trimEnd();
}

const GENERIC_COMMAND_RESULT_LABELS = new Set(["命令输出", "命令失败"]);

/**
 * Detects when a cross-page shift (`shift=1`) splits `<command-name>/cmd</command-name>` from
 * `<local-command-stdout/stderr>`, yielding one coalesced `/cmd` row adjacent to an uncoalesced
 * generic `命令输出`/`命令失败` duplicate with identical text and error flag.
 */
export function mergeAdjacentSplitCommandLabel(
  prev: { command: string; text: string; isError: boolean; ts: number },
  next: { command: string; text: string; isError: boolean; ts: number },
  windowMs = 15_000,
): string | null {
  if (prev.isError !== next.isError) return null;
  if (Math.abs((next.ts || 0) - (prev.ts || 0)) > windowMs) return null;
  if (prev.text.replace(/\r\n?/g, "\n").trim() !== next.text.replace(/\r\n?/g, "\n").trim()) return null;
  const prevGeneric = GENERIC_COMMAND_RESULT_LABELS.has(prev.command.trim());
  const nextGeneric = GENERIC_COMMAND_RESULT_LABELS.has(next.command.trim());
  if (prevGeneric === nextGeneric) return null;
  const named = prevGeneric ? next.command.trim() : prev.command.trim();
  return named.startsWith("/") ? named : null;
}

export function parseStatusUpdatePayload(
  toolName: string,
  input: unknown,
): { summary: string; detail?: string; steps: ProjectedStatusStep[] } {
  let obj: unknown = input;
  for (let d = 0; d < 3 && typeof obj === "string"; d += 1) {
    const t = obj.trim();
    if (!t || (t[0] !== "{" && t[0] !== "[" && t[0] !== '"')) break;
    const parsed = tryJsonParse(t);
    if (parsed === undefined) break;
    obj = parsed;
  }
  const steps: ProjectedStatusStep[] = [];
  let detail: string | undefined;
  let explicitSummary = "";
  const pushStep = (raw: unknown) => {
    if (typeof raw === "string") {
      if (raw.trim()) steps.push({ text: raw.trim(), status: "pending" });
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const r = raw as Record<string, unknown>;
    const text = String(r.content ?? r.step ?? r.title ?? r.subject ?? r.task ?? r.text ?? r.description ?? "").trim();
    if (!text) return;
    steps.push({ text, status: normalizeTodoStatus(r.status ?? (r.completed === true || r.done === true ? "completed" : undefined)) });
  };
  if (Array.isArray(obj)) {
    for (const row of obj) pushStep(row);
  } else if (obj && typeof obj === "object") {
    const rec = obj as Record<string, unknown>;
    const rawList = rec.plan ?? rec.steps ?? rec.todos ?? rec.items ?? rec.tasks;
    if (Array.isArray(rawList)) for (const row of rawList) pushStep(row);
    else if (typeof rawList === "string") {
      const parsedList = tryJsonParse(rawList);
      if (Array.isArray(parsedList)) for (const row of parsedList) pushStep(row);
      else for (const md of markdownTasks(rawList)) steps.push({ text: md.content, status: md.status });
    }
    const taskName = readCI(rec, "taskname");
    const taskStatus = readCI(rec, "taskstatus");
    const taskSummary = readCI(rec, "tasksummary");
    const explanation = readCI(rec, "explanation") ?? readCI(rec, "summary") ?? readCI(rec, "status") ?? readCI(rec, "progress") ?? readCI(rec, "detail");
    if (typeof taskName === "string" && taskName.trim()) {
      explicitSummary = taskName.trim();
      const extra = [taskStatus, taskSummary].filter((x): x is string => typeof x === "string" && Boolean(x.trim())).join(" · ");
      if (extra) detail = clipProjectedText(extra, 180);
    } else if (typeof explanation === "string" && explanation.trim()) {
      detail = clipProjectedText(explanation.trim(), 180);
    }
  } else if (typeof obj === "string" && obj.trim()) {
    for (const md of markdownTasks(obj)) steps.push({ text: md.content, status: md.status });
    if (steps.length === 0) detail = clipProjectedText(obj.trim(), 180);
  }
  const done = steps.filter((s) => s.status === "completed").length;
  const active = steps.find((s) => s.status === "in_progress") ?? steps.find((s) => s.status === "pending");
  const summary =
    explicitSummary ||
    (steps.length > 0
      ? done === steps.length
        ? `计划更新 · 已完成 ${done}/${steps.length}`
        : `计划更新 (${done}/${steps.length})${active ? ` · ${clipProjectedText(active.text, 64)}` : ""}`
      : detail || `状态更新 · ${toolName}`);
  return { summary, ...(detail ? { detail } : {}), steps };
}
