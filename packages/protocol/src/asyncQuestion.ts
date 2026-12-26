/** Only this tool can acknowledge scheduling before the user actually answers. */
export const ASYNC_QUESTION_TOOL = "request_user_input_async";

// Harnesses may qualify a tool with a function namespace or a double-underscore MCP agent.
export function isAsyncQuestionToolName(name?: string | null): boolean {
  if (typeof name !== "string") return false;
  const value = name.trim().toLowerCase();
  if (!value.endsWith(ASYNC_QUESTION_TOOL)) return false;
  const prefix = value.slice(0, -ASYNC_QUESTION_TOOL.length);
  return !prefix || /^[a-z0-9][a-z0-9_.:/-]*(?:[.:/]|__)$/.test(prefix);
}

const PENDING_STATES = new Set(["accepted", "pending", "queued"]);
const WRAPPERS = new Set(["content", "output", "function_call_output", "tool_output", "text", "result", "data"]);
const ANSWERS = new Set(["answer", "answers", "selected", "selection", "response", "responses", "error"]);
const FAILURES = new Set(["cancelled", "canceled", "dismissed", "rejected", "failed", "is_error", "isError"]);
const METADATA = new Set(["request_id", "requestId", "call_id", "callId", "tool_call_id", "tool_use_id", "id", "name"]);
const ENVELOPE_TYPES = new Set(["function_call_output", "tool_result", "tool_output", "text", "output_text"]);
// Short scheduling receipts may pass through JSON strings, result envelopes and one text block.
// Refuse ambiguous/mixed transcripts instead of looking for an "accepted" substring anywhere in them.
const MAX_RECEIPT_DEPTH = 8;
const MAX_RECEIPT_CHARS = 8192;

// Some transcript adapters serialize a scheduling receipt as a flat field list.
// Require its entire grammar. Never match "accepted" inside free text or an answer.
const FLAT_RECEIPT = /^accepted\s*[:=]\s*true(?:\s*[,;]\s*status\s*[:=]\s*(?:pending|queued|accepted))?(?:\s*[,;]\s*request_id\s*[:=]\s*[\w.-]+)?$/i;

function emptyField(value: unknown): boolean {
  if (value == null || (typeof value === "string" && !value.trim())) return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === "object" && !Object.keys(value).length;
}

function accepted(raw: unknown, depth: number): boolean {
  if (depth > MAX_RECEIPT_DEPTH) return false;
  if (typeof raw === "string") {
    if (!raw || raw.length > MAX_RECEIPT_CHARS) return false;
    const body = raw.trim().split(/\r?\n/).filter(l => !/^(?:Created At|Completed At):\s+\S+$/i.test(l.trim()))
      .join("\n").trim().replace(/^(?:tool )?output:\s*/i, "");
    if (!body || !/^[{"\[]/.test(body)) return !/[\r\n]/.test(body) && FLAT_RECEIPT.test(body);
    try { return accepted(JSON.parse(body), depth + 1); } catch { return false; }
  }
  if (Array.isArray(raw)) return raw.length === 1 && accepted(raw[0], depth + 1);
  if (!raw || typeof raw !== "object") return false;
  let positive = false;
  let scheduled = false;
  let nested = false;
  for (const [key, value] of Object.entries(raw)) {
    if (key === "accepted") {
      if (value !== true) return false;
      positive = true;
    } else if (key === "status" || key === "state") {
      if (typeof value !== "string" || !PENDING_STATES.has(value.trim().toLowerCase())) return false;
      // An explicit structured pending/queued status is also nonterminal without an accepted flag.
      if (key === "status") scheduled = true;
    } else if (key === "message") {
      if (typeof value !== "string" || !/^waiting for user response[.!]?$/i.test(value.trim())) return false;
    } else if (key === "ok" || key === "success") {
      if (value !== true) return false;
    } else if (FAILURES.has(key)) {
      if (value != null && value !== false) return false;
    } else if (ANSWERS.has(key)) {
      if (!emptyField(value)) return false;
    } else if (METADATA.has(key)) {
      if (typeof value !== "string" && typeof value !== "number") return false;
    } else if (key === "type") {
      if (typeof value !== "string" || !ENVELOPE_TYPES.has(value)) return false;
    } else if (WRAPPERS.has(key)) {
      if (nested || !accepted(value, depth + 1)) return false;
      nested = true;
    } else return false;
  }
  return positive || nested || scheduled;
}

/** A receipt is not an answer. Callers also check the live call ID, its tool type and is_error. */
export function isAsyncQuestionAcceptedOutput(output?: unknown): boolean {
  return accepted(output, 0);
}
