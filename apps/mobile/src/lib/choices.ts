import * as protocolAsk from "@herdr-pocket/protocol";
import {
  choicesMatchAgentStepList,
  isAskQuestionResultOutput,
  isQuestionToolName as isProtocolQuestionToolName,
  normalizeChoiceLabel,
  parseAskQuestionInput,
  parseTerminalChoices,
  shouldMarkAskCallSubmitted,
  shouldSuppressAskFallback,
  type Agent,
  type ConvEvent,
  type ParsedQuestionItem,
  type TerminalChoiceOption,
} from "@herdr-pocket/protocol";

export { shouldMarkAskCallSubmitted };

interface OptionalProtocolAsyncAskHelpers {
  isAsyncQuestionToolName?: (name?: string | null) => boolean;
  isAsyncQuestionAcceptedOutput?: (output?: unknown) => boolean;
}
const protocolAsyncHelpers = protocolAsk as OptionalProtocolAsyncAskHelpers;

const ASYNC_QUESTION_TOOL_TAIL_RE = /(?:^|[.:/]|__)request_user_input_async$/;
const ASYNC_ANSWER_KEYS = [
  "answers",
  "answer",
  "selected",
  "selectedOptions",
  "selected_options",
  "response",
  "responses",
  "choice",
  "customText",
  "custom_text",
] as const;
const ASYNC_TERMINAL_STATUSES = new Set([
  "answered",
  "completed",
  "complete",
  "done",
  "cancelled",
  "canceled",
  "dismissed",
  "declined",
  "rejected",
  "failed",
  "error",
  "expired",
  "timeout",
  "timed_out",
  "closed",
  "resolved",
  "submitted",
]);
const ASYNC_PENDING_STATUSES = new Set(["accepted", "queued", "pending"]);
const TRANSCRIPT_TS_LINE_RE = /^(?:Created At|Completed At):\s+\S+/i;
const ASYNC_TEXT_RECEIPT_RE =
  /^accepted\s*[:=]\s*true(?:[\s,;]+(?:status\s*[:=]\s*(?:accepted|queued|pending)|request_?id\s*[:=]\s*[\w.-]+|id\s*[:=]\s*[\w.-]+|ok\s*[:=]\s*true))*$/i;
const ASYNC_TEXT_DISQUALIFY_RE =
  /\b(?:answers?|selected|responses?|cancelled|canceled|dismissed|declined|rejected|completed|answered|failed|error)\b/i;

/**
 * Recognizes Codex's asynchronous `request_user_input_async` tool name across
 * whitespace, case variants, and namespace prefixes (e.g. `functions.request_user_input_async`,
 * `codex:request_user_input_async`, `mcp__codex__request_user_input_async`).
 * Delegates to `@herdr-pocket/protocol` single-source export when available;
 * once protocol merges, the local fallback below can be converged to a direct import.
 */
export function isAsyncQuestionToolName(name?: string | null): boolean {
  if (typeof protocolAsyncHelpers.isAsyncQuestionToolName === "function") {
    return protocolAsyncHelpers.isAsyncQuestionToolName(name);
  }
  if (!name) return false;
  const normalized = name.trim().toLowerCase();
  return normalized.length > 0 && ASYNC_QUESTION_TOOL_TAIL_RE.test(normalized);
}

/** Recognizes both protocol-level question tools and async `request_user_input_async` variants. */
export function isSupportedQuestionToolName(name?: string | null): boolean {
  return isProtocolQuestionToolName(name) || isAsyncQuestionToolName(name);
}

/** Backwards-compatible wrapper that also recognizes `request_user_input_async` variants. */
export function isQuestionToolName(name?: string | null): boolean {
  return isSupportedQuestionToolName(name);
}

function hasNonEmptyAnswerValue(value: unknown, depth = 0): boolean {
  if (value == null || depth > 4) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.some((item) => hasNonEmptyAnswerValue(item, depth + 1));
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((item) => hasNonEmptyAnswerValue(item, depth + 1));
  }
  return false;
}

function isAsyncQuestionAcceptedObject(obj: Record<string, unknown>, depth = 0): boolean {
  if (depth > 3) return false;
  if (
    obj.ok === false ||
    obj.accepted === false ||
    obj.is_error === true ||
    obj.isError === true ||
    obj.cancelled === true ||
    obj.canceled === true ||
    obj.dismissed === true ||
    obj.declined === true ||
    obj.rejected === true ||
    obj.answered === true ||
    obj.completed === true ||
    obj.done === true
  ) {
    return false;
  }
  if (
    obj.error === true ||
    (typeof obj.error === "string" && obj.error.trim().length > 0) ||
    (obj.error !== null && typeof obj.error === "object")
  ) {
    return false;
  }
  for (const key of ASYNC_ANSWER_KEYS) {
    if (key in obj && hasNonEmptyAnswerValue(obj[key])) {
      return false;
    }
  }
  const status = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
  if (status && ASYNC_TERMINAL_STATUSES.has(status)) {
    return false;
  }
  if (obj.accepted === true) return true;
  if (status && ASYNC_PENDING_STATUSES.has(status)) return true;

  if (Array.isArray(obj.content)) {
    const textParts: string[] = [];
    for (const part of obj.content) {
      if (part && typeof part === "object" && !Array.isArray(part)) {
        const rec = part as Record<string, unknown>;
        if (typeof rec.text === "string" && rec.text.trim()) {
          textParts.push(rec.text.trim());
        }
      }
    }
    if (textParts.length > 0) {
      return isAsyncQuestionAcceptedOutputFallback(textParts.join("\n"), depth + 1);
    }
  }
  return false;
}

function isAsyncQuestionAcceptedOutputFallback(output: unknown, depth: number): boolean {
  if (output == null || depth > 3) return false;
  if (typeof output === "object") {
    if (Array.isArray(output)) return false;
    return isAsyncQuestionAcceptedObject(output as Record<string, unknown>, depth);
  }
  if (typeof output !== "string") return false;
  const trimmed = output.trim();
  if (!trimmed) return false;

  if (trimmed.startsWith("{") || trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return isAsyncQuestionAcceptedObject(parsed as Record<string, unknown>, depth + 1);
      }
      if (typeof parsed === "string") {
        return isAsyncQuestionAcceptedOutputFallback(parsed, depth + 1);
      }
    } catch {
      // Fall through to timestamp-stripped JSON / concise text receipt check.
    }
  }

  const bodyLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !TRANSCRIPT_TS_LINE_RE.test(line));
  if (bodyLines.length === 0) return false;
  const body = bodyLines.join("\n");

  if (body.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return isAsyncQuestionAcceptedObject(parsed as Record<string, unknown>, depth + 1);
      }
    } catch {
      // Not valid JSON.
    }
  }

  if (ASYNC_TEXT_DISQUALIFY_RE.test(body) || /^A\d+:/m.test(body)) {
    return false;
  }
  return ASYNC_TEXT_RECEIPT_RE.test(body);
}

/**
 * Returns true when an async question tool's `tool_result` output is only a non-answer
 * acceptance receipt (e.g. `{"accepted":true}` / `{"accepted":true,"status":"pending"}`),
 * and strictly returns false whenever real user answers, cancellation, or error payloads exist.
 * Delegates to `@herdr-pocket/protocol` single-source export when available;
 * once protocol merges, the local fallback above can be converged to a direct import.
 */
export function isAsyncQuestionAcceptedOutput(output?: unknown): boolean {
  if (typeof protocolAsyncHelpers.isAsyncQuestionAcceptedOutput === "function") {
    return protocolAsyncHelpers.isAsyncQuestionAcceptedOutput(output);
  }
  return isAsyncQuestionAcceptedOutputFallback(output, 0);
}

/**
 * Interactive choice options parsed off the bottom of an agent's terminal screen
 * across Claude Code, Antigravity, Codex, Oh My Pi, Gemini CLI, OpenCode, and DSH.
 */
export type Choice = TerminalChoiceOption;

export function parseChoices(lines: readonly string[], lookback = 36): Choice[] {
  return parseTerminalChoices(lines, lookback);
}

export interface MobileQuestionEntry extends Choice {
  title: string;
  description?: string;
  recommended: boolean;
  isWriteIn: boolean;
}

export interface MobileQuestionState {
  callId?: string;
  interactionKind?: "question" | "permission" | "auth";
  question?: string;
  header?: string;
  totalQuestions: number;
  currentQuestionIndex: number;
  multiSelect: boolean;
  isSubmitStep?: boolean;
  fromStructuredTool?: boolean;
  /** True when `entries` come from live terminal/hostd parsed choices (cursor position is synced). */
  terminalMenuSynced?: boolean;
  /**
   * True when an async question (`request_user_input_async`) is rendered via structured fallback
   * while the terminal has not expanded its interactive menu yet — replies must be sent as normal
   * chat messages rather than raw arrow/Enter keys that would leak into the chat input box.
   */
  asyncMessageReply?: boolean;
  entries: MobileQuestionEntry[];
}

/**
 * Resolves the safe chat-message reply text when the user picks an option on a collapsed
 * mobile async question card (`asyncMessageReply && !terminalMenuSynced`).
 */
export function resolveMobileAsyncQuestionOptionReply(
  state: MobileQuestionState | null | undefined,
  targetKey: string,
): string | null {
  if (!state?.asyncMessageReply || state.terminalMenuSynced) return null;
  const entry = state.entries.find((e) => e.key === targetKey);
  if (!entry) return null;
  const text = entry.title.trim();
  return text || null;
}

/**
 * Resolves the safe chat-message reply text when the user submits a custom write-in answer
 * on a collapsed mobile async question card (`asyncMessageReply && !terminalMenuSynced`).
 */
export function resolveMobileAsyncQuestionWriteInReply(
  state: MobileQuestionState | null | undefined,
  customAnswer: string,
): string | null {
  if (!state?.asyncMessageReply || state.terminalMenuSynced) return null;
  const text = customAnswer.trim();
  return text || null;
}

export interface OpenMobileQuestionToolCall {
  callId: string;
  questions: ParsedQuestionItem[];
  isAsync?: boolean;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const OPTION_LINE_RE = /^\s*(?:[❯›>▶➜→●▸]\s*)?(?:(\d{1,2})[.)]|(?:\[[ xX✓✔]\]|[●◉○◯]))\s+(.+?)\s*$/;
const CHROME_HINT_RE = /^(?:enter\s+to\s+select|tab\s|esc\s|use\s+arrow|↑|↓|←|→|press\s+\d|space\s+to\s+)/i;
const SUBMIT_LABEL_RE = /^(?:submit(?:\s+answers?)?|confirm|send\s+answers?|提交|确认提交|完成并提交)\b/i;

function normMatchText(s: string): string {
  return s.toLowerCase().replace(/[\s「」『』"'`()（）【】[\]—–\-:：,，.。?？!！]/g, "");
}

export function extractTerminalPrompt(lines: readonly string[]): string | undefined {
  const cleanLines = lines
    .map((l) => l.replace(ANSI_ESCAPE_RE, "").replace(/[│┃║─━═┌┐└┘├┤┬┴┼╭╮╰╯]/g, " ").replace(/\s+$/, ""))
    .filter((l) => l.trim().length > 0);
  if (!cleanLines.length) return undefined;

  let firstOptionIdx = -1;
  let sawNumbered = false;
  for (let i = cleanLines.length - 1; i >= 0; i -= 1) {
    const m = OPTION_LINE_RE.exec(cleanLines[i]!);
    if (m) {
      if (m[1]) {
        if (firstOptionIdx !== -1) break;
        sawNumbered = true;
        if (m[1] === "1") {
          firstOptionIdx = i;
          break;
        }
      } else if (!sawNumbered) {
        firstOptionIdx = i;
      }
    } else if (firstOptionIdx !== -1) {
      break;
    }
  }
  if (firstOptionIdx <= 0) {
    for (let i = cleanLines.length - 1; i >= 0; i -= 1) {
      if (/^\s*[?？]\s+\S/.test(cleanLines[i]!)) {
        return cleanLines[i]!.replace(/^\s*[?？]+\s*/, "").trim();
      }
    }
    return undefined;
  }

  for (let i = firstOptionIdx - 1; i >= Math.max(0, firstOptionIdx - 5); i -= 1) {
    const candidate = cleanLines[i]!.trim();
    if (!candidate || candidate.length < 2) continue;
    if (CHROME_HINT_RE.test(candidate)) continue;
    if (OPTION_LINE_RE.test(candidate)) continue;
    return candidate.replace(/^[?？\s]+/, "").trim() || candidate;
  }
  return undefined;
}

/**
 * Returns the latest unanswered structured question tool call from conversation events.
 * Exempts non-answer acceptance receipts (`{"accepted":true}`) from `request_user_input_async`
 * and keeps async calls open while the model continues thinking, replying, or running other tools.
 */
export function findOpenMobileQuestionToolCall(events: readonly ConvEvent[]): OpenMobileQuestionToolCall | null {
  if (!events.length) return null;
  const asyncCallIds = new Set<string>();
  for (const ev of events) {
    if (ev.kind === "tool_call" && ev.call_id && isAsyncQuestionToolName(ev.name)) {
      asyncCallIds.add(ev.call_id);
    }
  }

  const answeredCallIds = new Set<string>();
  for (const ev of events) {
    if (ev.kind === "tool_result" && ev.call_id) {
      const isAsyncResult = asyncCallIds.has(ev.call_id) || isAsyncQuestionToolName(ev.name);
      if (isAsyncResult && !ev.is_error && isAsyncQuestionAcceptedOutput(ev.output)) {
        continue;
      }
      answeredCallIds.add(ev.call_id);
    }
  }

  let open: OpenMobileQuestionToolCall | null = null;
  for (const ev of events) {
    if (ev.kind === "tool_call" && isSupportedQuestionToolName(ev.name)) {
      if (ev.call_id && answeredCallIds.has(ev.call_id)) {
        open = null;
        continue;
      }
      const parsed = parseAskQuestionInput(ev.input);
      if (parsed.questions.length > 0) {
        const isAsync = isAsyncQuestionToolName(ev.name);
        open = {
          callId: ev.call_id || ev.id,
          questions: parsed.questions,
          ...(isAsync ? { isAsync: true } : {}),
        };
      }
    } else if (ev.kind === "tool_result") {
      if (open) {
        const matchesCallId = Boolean(ev.call_id && ev.call_id === open.callId);
        const matchesToolName = Boolean(ev.name && isSupportedQuestionToolName(ev.name));
        const matchesAsyncReceipt =
          Boolean(open.isAsync) &&
          !ev.is_error &&
          (matchesCallId || (Boolean(ev.name) && isAsyncQuestionToolName(ev.name))) &&
          isAsyncQuestionAcceptedOutput(ev.output);
        if (matchesAsyncReceipt) {
          continue;
        }
        if (
          matchesCallId ||
          matchesToolName ||
          isAskQuestionResultOutput(ev.output, open.questions)
        ) {
          open = null;
        }
      }
    } else if (ev.kind === "user_message") {
      open = null;
    } else if (
      ev.kind === "assistant_message" ||
      ev.kind === "reasoning" ||
      (ev.kind === "tool_call" && !isSupportedQuestionToolName(ev.name))
    ) {
      if (!open?.isAsync) {
        open = null;
      }
    }
  }
  return open;
}

/**
 * Merges live `terminal.read` choices, hostd `agent.interaction`, and open structured
 * question tool calls into a unified mobile Ask state with parity to Desktop's `AskQuestionDeck`.
 */
export function buildMobileAskState(params: {
  agent: Pick<Agent, "status" | "interaction">;
  events: readonly ConvEvent[];
  tailLines: readonly string[];
  liveChoices: readonly Choice[];
  dismissedCallId?: string | null;
  submittedCallId?: string | null;
  seenLiveMenuCallId?: string | null;
}): MobileQuestionState | null {
  const { agent, events, tailLines, liveChoices, dismissedCallId, submittedCallId, seenLiveMenuCallId } = params;
  const openCall = findOpenMobileQuestionToolCall(events);
  const openQuestions = openCall?.questions ?? [];
  const callId = openCall?.callId;
  const interaction = agent.interaction;
  const hasQuestionInteraction = interaction?.kind === "question";
  const hasPermissionOrAuthChoices =
    (interaction?.kind === "permission" || interaction?.kind === "auth") &&
    Array.isArray(interaction?.choices) &&
    interaction.choices.length > 0;
  const hasInteractiveChoices = hasQuestionInteraction || hasPermissionOrAuthChoices;
  const interactionChoices =
    hasInteractiveChoices && Array.isArray(interaction?.choices) ? interaction.choices : [];
  const rawEffectiveChoices = liveChoices.length > 0 ? liveChoices : interactionChoices;
  // Never mistake the agent's own rendered progress checklist (`update_steps` / `TodoWrite`) for a confirmation prompt.
  const effectiveChoices =
    !openCall && !hasPermissionOrAuthChoices && choicesMatchAgentStepList(events, rawEffectiveChoices)
      ? []
      : rawEffectiveChoices;

  if (dismissedCallId && liveChoices.length === 0) {
    if (callId && dismissedCallId === callId) return null;
    if (!callId && dismissedCallId === "__dismissed__") return null;
  }

  const statusAllows =
    agent.status === "blocked" ||
    hasInteractiveChoices ||
    (agent.status === "working" && (effectiveChoices.length >= 2 || Boolean(openCall)));

  if (!statusAllows) return null;

  const interactionKind: "question" | "permission" | "auth" =
    interaction?.kind === "permission" || interaction?.kind === "auth" ? interaction.kind : "question";
  const interactionPrompt = hasInteractiveChoices ? interaction?.prompt?.trim() || undefined : undefined;

  if (effectiveChoices.length === 0) {
    if (
      shouldSuppressAskFallback({
        callId,
        agentStatus: agent.status,
        hasQuestionInteraction,
        choiceLines: openCall?.isAsync ? [] : tailLines,
        submittedCallId,
        seenLiveMenuCallId,
      })
    ) {
      return null;
    }
    const fallbackQ = openQuestions[0];
    if (!fallbackQ || fallbackQ.options.length === 0) return null;
    const entries: MobileQuestionEntry[] = fallbackQ.options.map((opt, idx) => ({
      key: String(idx + 1),
      label: opt.rawLabel,
      selected: idx === 0,
      title: opt.title,
      ...(opt.description ? { description: opt.description } : {}),
      recommended: opt.recommended,
      isWriteIn: opt.isWriteIn,
    }));
    return {
      ...(callId ? { callId } : {}),
      question: fallbackQ.question || interactionPrompt,
      header: fallbackQ.header,
      totalQuestions: Math.max(1, openQuestions.length),
      currentQuestionIndex: 0,
      multiSelect: Boolean(fallbackQ.multiSelect ?? (hasQuestionInteraction && interaction?.multiSelect)),
      fromStructuredTool: true,
      terminalMenuSynced: false,
      ...(openCall?.isAsync ? { asyncMessageReply: true } : {}),
      entries,
    };
  }

  const firstLabels = effectiveChoices.map((c) => normMatchText(normalizeChoiceLabel(c.label).title));
  const terminalPrompt = extractTerminalPrompt(tailLines);
  const promptHint = terminalPrompt || interactionPrompt;
  const normPrompt = promptHint ? normMatchText(promptHint) : "";
  const isSubmitStep = effectiveChoices.some((c) => SUBMIT_LABEL_RE.test(normalizeChoiceLabel(c.label).title));

  let matchedIdx = 0;
  let matchedQ: ParsedQuestionItem | undefined = isSubmitStep ? undefined : openQuestions[0];
  if (!isSubmitStep && openQuestions.length > 1) {
    let bestScore = -1;
    for (let i = 0; i < openQuestions.length; i += 1) {
      const q = openQuestions[i]!;
      let score = 0;
      const qNorm = normMatchText(q.question || q.header || "");
      if (normPrompt && qNorm) {
        if (qNorm === normPrompt) {
          score += 20;
        } else if (
          Math.min(qNorm.length, normPrompt.length) >= 6 &&
          (qNorm.includes(normPrompt) || normPrompt.includes(qNorm))
        ) {
          score += 12;
        } else if (qNorm.includes(normPrompt.slice(0, 12)) || normPrompt.includes(qNorm.slice(0, 12))) {
          score += 4;
        }
      }
      for (const opt of q.options) {
        const optNorm = normMatchText(opt.title);
        if (!optNorm) continue;
        if (firstLabels.some((tl) => tl === optNorm)) {
          score += 8;
        } else if (
          firstLabels.some(
            (tl) => tl && Math.min(tl.length, optNorm.length) >= 4 && (tl.includes(optNorm) || optNorm.includes(tl)),
          )
        ) {
          score += 5;
        } else {
          const probe = optNorm.slice(0, Math.min(10, optNorm.length));
          if (firstLabels.some((tl) => tl && (tl.includes(probe) || optNorm.includes(tl.slice(0, Math.min(10, tl.length)))))) {
            score += 2;
          }
        }
      }
      if (score > bestScore) {
        bestScore = score;
        matchedIdx = i;
        matchedQ = q;
      }
    }
  }

  const entries: MobileQuestionEntry[] = effectiveChoices.map((c, idx) => {
    const base = normalizeChoiceLabel(c.label);
    const structuredOpt = matchedQ?.options[idx];
    if (structuredOpt && !base.isWriteIn && !isSubmitStep) {
      return {
        ...c,
        title: base.title.length >= structuredOpt.title.length ? base.title : structuredOpt.title,
        description: base.description ?? structuredOpt.description,
        recommended: base.recommended || structuredOpt.recommended,
        isWriteIn: base.isWriteIn || structuredOpt.isWriteIn,
      };
    }
    return {
      ...c,
      title: base.title,
      ...(base.description ? { description: base.description } : {}),
      recommended: base.recommended,
      isWriteIn: base.isWriteIn,
    };
  });

  const question = isSubmitStep
    ? promptHint || "确认并提交以上回答"
    : matchedQ?.question || promptHint;

  return {
    ...(callId ? { callId } : {}),
    interactionKind,
    ...(question ? { question } : {}),
    header: isSubmitStep ? "最后一步" : matchedQ?.header,
    totalQuestions: Math.max(1, openQuestions.length),
    currentQuestionIndex: isSubmitStep ? Math.max(0, openQuestions.length - 1) : matchedIdx,
    multiSelect: Boolean(
      !isSubmitStep &&
        (matchedQ?.multiSelect ||
          (hasQuestionInteraction && interaction?.multiSelect) ||
          effectiveChoices.some((c) => c.checked !== undefined)),
    ),
    ...(isSubmitStep ? { isSubmitStep: true } : {}),
    terminalMenuSynced: true,
    entries,
  };
}
