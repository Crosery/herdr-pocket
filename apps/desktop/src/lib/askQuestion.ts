import {
  buildChoiceSelectKeys,
  choicesMatchAgentStepList,
  extractAskQuestionAnswers,
  isAskQuestionResultOutput,
  isAsyncQuestionAcceptedOutput,
  isAsyncQuestionToolName,
  isQuestionToolName,
  normalizeChoiceLabel,
  parseAskQuestionInput,
  shouldMarkAskCallSubmitted,
  shouldSuppressAskFallback,
  summarizeAskQuestionAnswer,
  summarizeAskQuestionInput,
  terminalScreenShowsInteractivePrompt,
  type AgentInteraction,
  type AgentStatus,
  type AskDeckActionKind,
  type ConvEvent,
  type ParsedAskAnswerItem,
  type ParsedQuestionItem,
} from "@herdr-pocket/protocol";
import type { ChoiceOption } from "./markdown";

export {
  buildChoiceSelectKeys,
  extractAskQuestionAnswers,
  isAskQuestionResultOutput,
  isAsyncQuestionAcceptedOutput,
  isAsyncQuestionToolName,
  isQuestionToolName,
  normalizeChoiceLabel,
  parseAskQuestionInput,
  shouldMarkAskCallSubmitted,
  shouldSuppressAskFallback,
  summarizeAskQuestionAnswer,
  summarizeAskQuestionInput,
  terminalScreenShowsInteractivePrompt,
  type AskDeckActionKind,
  type ParsedAskAnswerItem,
  type ParsedQuestionItem,
};

/** Alias preserved for call sites checking protocol question tools (sync + async). */
export const isSupportedQuestionToolName = isQuestionToolName;

export interface DeckChoiceEntry extends ChoiceOption {
  title: string;
  description?: string;
  recommended: boolean;
  isWriteIn: boolean;
}

export interface AskQuestionDeckState {
  callId?: string;
  interactionKind?: "question" | "permission" | "auth";
  question: string;
  header?: string;
  totalQuestions: number;
  currentQuestionIndex: number;
  multiSelect: boolean;
  isSubmitStep?: boolean;
  entries: DeckChoiceEntry[];
  fromStructuredTool: boolean;
  /** True when `entries` come from live terminal/hostd parsed choices (cursor position is synced). */
  terminalMenuSynced: boolean;
  /**
   * True when an async question (`request_user_input_async`) is rendered via structured fallback
   * while the terminal has not expanded its interactive menu yet — replies must be sent as normal
   * chat messages rather than raw arrow/Enter keys that would leak into the chat input box.
   */
  asyncMessageReply?: boolean;
}

/**
 * Resolves the safe chat-message reply text when the user picks an option on a collapsed
 * async question card (`asyncMessageReply && !terminalMenuSynced`).
 * Returns `null` when the live terminal menu is synced (or for sync questions) so callers
 * proceed with normal terminal keyboard navigation.
 */
export function resolveAsyncQuestionOptionReply(deck: AskQuestionDeckState, targetKey: string): string | null {
  if (!deck.asyncMessageReply || deck.terminalMenuSynced) return null;
  const entry = deck.entries.find((e) => e.key === targetKey);
  if (!entry) return null;
  const text = entry.title.trim();
  return text || null;
}

/**
 * Resolves the safe chat-message reply text when the user submits a custom write-in answer
 * on a collapsed async question card (`asyncMessageReply && !terminalMenuSynced`).
 * Returns `null` when the live terminal menu is synced (or for sync questions) so callers
 * proceed with normal terminal keyboard submission.
 */
export function resolveAsyncQuestionWriteInReply(deck: AskQuestionDeckState, customAnswer: string): string | null {
  if (!deck.asyncMessageReply || deck.terminalMenuSynced) return null;
  const text = customAnswer.trim();
  return text || null;
}

export interface OpenQuestionToolCall {
  callId: string;
  questions: ParsedQuestionItem[];
  isAsync?: boolean;
}

const OPTION_LINE_RE = /^\s*(?:[❯›>▶➜→●▸]\s*)?(?:(\d{1,2})[.)]|(?:\[[ xX✓✔]\]|[●◉○◯]))\s+(.+?)\s*$/;
const ESC_ANSI_RE = /\x1b\[[0-9;]*m/g;
const CHROME_HINT_RE = /^(?:enter\s+to\s+select|tab\s|esc\s|use\s+arrow|↑|↓|←|→|press\s+\d|space\s+to\s+)/i;
const SUBMIT_LABEL_RE = /^(?:submit(?:\s+answers?)?|confirm|send\s+answers?|提交|确认提交|完成并提交)\b/i;

/**
 * Extracts the human question/prompt line immediately preceding the active choice run
 * in captured terminal lines.
 */
export function extractTerminalChoicePrompt(choiceLines: string[]): string | undefined {
  const cleanLines = choiceLines
    .map((l) => l.replace(ESC_ANSI_RE, "").replace(/[│┃║─━═┌┐└┘├┤┬┴┼╭╮╰╯]/g, " ").replace(/\s+$/, ""))
    .filter((l) => l.trim().length > 0);
  if (cleanLines.length === 0) return undefined;

  let firstOptionIdx = -1;
  for (let i = cleanLines.length - 1; i >= 0; i -= 1) {
    const m = OPTION_LINE_RE.exec(cleanLines[i]!);
    if (m && (!m[1] || m[1] === "1")) {
      firstOptionIdx = i;
      if (m[1] === "1") break;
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
 * Returns the latest truly-open (unanswered) structured question tool call from conversation events.
 *
 * Critically:
 * 1. Scans ALL `tool_result` events first so chronological `tool_call -> tool_result` pairs are
 *    properly recognized as answered (never stuck open after completion!), while exempting
 *    non-answer acceptance receipts (`{"accepted":true}`) emitted by `request_user_input_async`.
 * 2. For synchronous question tools, any subsequent `user_message`, `assistant_message`, `reasoning`,
 *    or non-question `tool_call` closes the ask. For `request_user_input_async`, the model legitimately
 *    keeps thinking/replying/running tools while the prompt awaits user input, so only `user_message`
 *    or a real non-receipt `tool_result` closes it.
 */
export function findOpenQuestionToolCallWithId(events: ConvEvent[]): OpenQuestionToolCall | null {
  if (!events.length) return null;

  // Track open question calls chronologically (oldest -> newest) so reusing a `call_id`
  // in a later turn is NEVER falsely closed by an earlier turn's `tool_result`, and
  // settling an earlier interleaved async question leaves newer open async calls intact.
  const openStack: OpenQuestionToolCall[] = [];
  const dropSyncCalls = () => {
    for (let i = openStack.length - 1; i >= 0; i -= 1) {
      if (!openStack[i]!.isAsync) openStack.splice(i, 1);
    }
  };

  for (const ev of events) {
    if (ev.kind === "tool_call" && isSupportedQuestionToolName(ev.name)) {
      dropSyncCalls();
      const parsed = parseAskQuestionInput(ev.input);
      if (parsed.questions.length > 0) {
        const isAsync = isAsyncQuestionToolName(ev.name);
        openStack.push({
          callId: ev.call_id || ev.id,
          questions: parsed.questions,
          ...(isAsync ? { isAsync: true } : {}),
        });
      }
    } else if (ev.kind === "tool_result") {
      if (openStack.length === 0 || ev.partial) continue;
      let matchIdx = -1;
      if (ev.call_id) {
        matchIdx = openStack.findIndex((c) => c.callId === ev.call_id);
      }
      if (matchIdx >= 0) {
        const target = openStack[matchIdx]!;
        if (target.isAsync && !ev.is_error && isAsyncQuestionAcceptedOutput(ev.output)) {
          continue;
        }
        openStack.splice(matchIdx, 1);
        continue;
      }
      // Fallback for drifted or call_id-less results: match newest compatible open call.
      for (let i = openStack.length - 1; i >= 0; i -= 1) {
        const cand = openStack[i]!;
        const matchesToolName = Boolean(ev.name && isSupportedQuestionToolName(ev.name));
        if (cand.isAsync) {
          if (!ev.call_id && ev.name && isAsyncQuestionToolName(ev.name)) {
            if (!ev.is_error && isAsyncQuestionAcceptedOutput(ev.output)) break;
            openStack.splice(i, 1);
            break;
          }
          continue;
        }
        if (matchesToolName || isAskQuestionResultOutput(ev.output, cand.questions)) {
          openStack.splice(i, 1);
          break;
        }
      }
    } else if (ev.kind === "user_message") {
      if (!ev.synthetic) openStack.length = 0;
    } else if (ev.kind === "turn_start") {
      openStack.length = 0;
    } else if (ev.kind === "turn_end") {
      dropSyncCalls();
    } else if (
      ev.kind === "assistant_message" ||
      ev.kind === "reasoning" ||
      (ev.kind === "tool_call" && !isSupportedQuestionToolName(ev.name))
    ) {
      // The model already resumed thinking, replying, or calling another tool after a sync ask.
      dropSyncCalls();
    }
  }

  return openStack.at(-1) ?? null;
}

export function findOpenQuestionToolCall(events: ConvEvent[]): ParsedQuestionItem[] {
  return findOpenQuestionToolCallWithId(events)?.questions ?? [];
}

function normMatchText(s: string): string {
  return s.toLowerCase().replace(/[\s「」『』"'`()（）【】[\]—–\-:：,，.。?？!！]/g, "");
}

/** Merges live terminal choice menus with hostd `interaction` and open `ask_question` metadata for `AskQuestionDeck`. */
export function buildAskQuestionDeck(params: {
  events: ConvEvent[];
  choiceLines: string[];
  choices: ChoiceOption[];
  agentStatus?: AgentStatus;
  interaction?: AgentInteraction | null;
  dismissedCallId?: string | null;
  submittedCallId?: string | null;
  seenLiveMenuCallId?: string | null;
}): AskQuestionDeckState | null {
  const { events, choiceLines, choices, agentStatus, interaction, dismissedCallId, submittedCallId, seenLiveMenuCallId } = params;
  const openCall = findOpenQuestionToolCallWithId(events);
  const openQuestions = openCall?.questions ?? [];
  const callId = openCall?.callId;
  const hasQuestionInteraction = interaction?.kind === "question";
  const hasPermissionOrAuthChoices =
    (interaction?.kind === "permission" || interaction?.kind === "auth") &&
    Array.isArray(interaction?.choices) &&
    interaction.choices.length > 0;
  const hasInteractiveChoices = hasQuestionInteraction || hasPermissionOrAuthChoices;
  const interactionChoices =
    hasInteractiveChoices && Array.isArray(interaction?.choices) ? interaction.choices : [];
  const rawEffectiveChoices = choices.length > 0 ? choices : interactionChoices;
  // Never mistake the agent's own rendered progress checklist (`update_steps` / `TodoWrite`) for a confirmation prompt.
  const effectiveChoices =
    !openCall && !hasPermissionOrAuthChoices && choicesMatchAgentStepList(events, rawEffectiveChoices)
      ? []
      : rawEffectiveChoices;

  // Respect explicit user dismissal for this exact tool call (or non-call interaction) when no live terminal menu overrides it
  if (dismissedCallId && choices.length === 0) {
    if (callId && dismissedCallId === callId) return null;
    if (!callId && dismissedCallId === "__dismissed__") return null;
  }

  // Allow showing the deck when:
  // 1) agentStatus is omitted (unit tests) or "blocked", OR
  // 2) hostd explicitly reports an active question interaction (or permission/auth menu with choices), OR
  // 3) agentStatus === "working" with an open question tool call or live choice menu (>= 2 choices).
  // Never show a zombie deck on "done" / "idle" / "unknown" without an active interaction.
  const statusAllows =
    agentStatus === undefined ||
    agentStatus === "blocked" ||
    hasInteractiveChoices ||
    (agentStatus === "working" && (effectiveChoices.length >= 2 || Boolean(openCall)));

  if (!statusAllows) {
    return null;
  }

  const interactionKind: "question" | "permission" | "auth" =
    interaction?.kind === "permission" || interaction?.kind === "auth" ? interaction.kind : "question";
  const interactionPrompt = hasInteractiveChoices ? interaction?.prompt?.trim() || undefined : undefined;

  // If neither live terminal nor hostd interaction provides choices, fall back to the open structured tool call
  // ONLY when lifecycle & live-screen guards confirm the menu hasn't already been submitted or closed.
  // For async questions (`request_user_input_async`), the model keeps running commands in the terminal while
  // waiting for user input, so active working terminal scrollback (`choiceLines`) must NOT falsely suppress the card.
  if (effectiveChoices.length === 0) {
    if (
      shouldSuppressAskFallback({
        callId,
        agentStatus,
        hasQuestionInteraction,
        choiceLines: openCall?.isAsync ? [] : choiceLines,
        submittedCallId,
        seenLiveMenuCallId,
      })
    ) {
      return null;
    }
    const fallbackQ = openQuestions[0];
    if (!fallbackQ || fallbackQ.options.length === 0) return null;
    const entries: DeckChoiceEntry[] = fallbackQ.options.map((opt, idx) => ({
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
      question: fallbackQ.question || interactionPrompt || "请选择下一步操作",
      header: fallbackQ.header,
      totalQuestions: Math.max(1, openQuestions.length),
      currentQuestionIndex: 0,
      multiSelect: Boolean(fallbackQ.multiSelect ?? (hasQuestionInteraction && interaction?.multiSelect)),
      entries,
      fromStructuredTool: true,
      terminalMenuSynced: false,
      ...(openCall?.isAsync ? { asyncMessageReply: true } : {}),
    };
  }

  const firstLabels = effectiveChoices.map((c) => normMatchText(normalizeChoiceLabel(c.label).title));
  const terminalPrompt = extractTerminalChoicePrompt(choiceLines);
  const promptHint = terminalPrompt || interactionPrompt;
  const normPrompt = promptHint ? normMatchText(promptHint) : "";
  const isSubmitStep = effectiveChoices.some((c) => SUBMIT_LABEL_RE.test(normalizeChoiceLabel(c.label).title));

  // Match the live terminal screen against the active structured question item when multi-question exists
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

  const entries: DeckChoiceEntry[] = effectiveChoices.map((c, idx) => {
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
    : matchedQ?.question || promptHint || "请选择下一步操作";

  return {
    ...(callId ? { callId } : {}),
    interactionKind,
    question,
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
    entries,
    fromStructuredTool: Boolean(matchedQ),
    terminalMenuSynced: true,
  };
}

/** Issue at most one read per visible prompt. Text equality avoids rebuilding an unchanged menu. */
export function createChoiceReader(read: () => Promise<string>, publish: (lines: string[]) => void) {
  let closed = false;
  let pending = false;
  let lastText: string | undefined;
  return {
    async refresh() {
      if (closed || pending) return;
      pending = true;
      try {
        const text = await read();
        if (closed || text === lastText) return;
        lastText = text;
        publish(text.split("\n"));
      } catch {
        // The next visible poll or interaction retries the read.
      } finally {
        pending = false;
      }
    },
    close() { closed = true; },
  };
}
