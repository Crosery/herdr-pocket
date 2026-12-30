import {
  choicesMatchAgentStepList,
  isAskQuestionResultOutput,
  isAsyncQuestionAcceptedOutput,
  isAsyncQuestionToolName,
  isQuestionToolName,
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

export {
  isAsyncQuestionAcceptedOutput,
  isAsyncQuestionToolName,
  isQuestionToolName,
  shouldMarkAskCallSubmitted,
};

/** Alias preserved for call sites checking protocol question tools (sync + async). */
export const isSupportedQuestionToolName = isQuestionToolName;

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
 * Uses a single chronological pass so:
 * - partial streaming `tool_result` frames never prematurely close an open question;
 * - a `tool_result` with an explicit `call_id` only settles that exact `call_id` (interleaved safe);
 * - reused `call_id`s across turns are never poisoned by an earlier turn's settled answer;
 * - `turn_end` closes synchronous question calls while exempting async acceptance receipts.
 */
export function findOpenMobileQuestionToolCall(events: readonly ConvEvent[]): OpenMobileQuestionToolCall | null {
  if (!events.length) return null;
  const openCalls = new Map<string, OpenMobileQuestionToolCall>();
  const clearSyncCalls = () => {
    for (const [cid, q] of openCalls) {
      if (!q.isAsync) openCalls.delete(cid);
    }
  };

  for (const ev of events) {
    if (ev.kind === "tool_call" && isSupportedQuestionToolName(ev.name)) {
      const parsed = parseAskQuestionInput(ev.input);
      if (parsed.questions.length > 0) {
        const callId = ev.call_id || ev.id;
        const isAsync = isAsyncQuestionToolName(ev.name);
        // Re-insert so Map iteration order tracks most-recently-opened question.
        openCalls.delete(callId);
        openCalls.set(callId, {
          callId,
          questions: parsed.questions,
          ...(isAsync ? { isAsync: true } : {}),
        });
      }
    } else if (ev.kind === "tool_result") {
      if (ev.partial || openCalls.size === 0) continue;
      let target: OpenMobileQuestionToolCall | undefined;
      if (ev.call_id) {
        target = openCalls.get(ev.call_id);
      }
      if (target) {
        const isReceipt =
          Boolean(target.isAsync) &&
          !ev.is_error &&
          isAsyncQuestionAcceptedOutput(ev.output);
        if (!isReceipt) openCalls.delete(target.callId);
        continue;
      }
      // Fallback for drifted or call_id-less results: match newest compatible open call.
      const entries = [...openCalls.values()];
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const cand = entries[i]!;
        if (cand.isAsync) {
          if (!ev.call_id && ev.name && isAsyncQuestionToolName(ev.name)) {
            if (!ev.is_error && isAsyncQuestionAcceptedOutput(ev.output)) break;
            openCalls.delete(cand.callId);
            break;
          }
          continue;
        }
        if (
          (ev.name && isSupportedQuestionToolName(ev.name)) ||
          isAskQuestionResultOutput(ev.output, cand.questions)
        ) {
          openCalls.delete(cand.callId);
          break;
        }
      }
    } else if (ev.kind === "user_message") {
      if (!ev.synthetic) openCalls.clear();
    } else if (
      ev.kind === "turn_end" ||
      ev.kind === "assistant_message" ||
      ev.kind === "reasoning" ||
      (ev.kind === "tool_call" && !isSupportedQuestionToolName(ev.name))
    ) {
      clearSyncCalls();
    }
  }

  let latest: OpenMobileQuestionToolCall | null = null;
  for (const q of openCalls.values()) latest = q;
  return latest;
}

/**
 * Merges live `terminal.read` choices, hostd `agent.interaction`, and open structured
 * question tool calls into a unified mobile Ask state with parity to Desktop's `AskQuestionDeck`.
 * Live terminal `permission` and `auth` gates strictly preempt historical async question calls so
 * stale theme/choice prompts can NEVER mask a real permission/auth confirmation.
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
  const interaction = agent.interaction;
  const isPermissionOrAuthGate = interaction?.kind === "permission" || interaction?.kind === "auth";
  const openCall = isPermissionOrAuthGate ? null : findOpenMobileQuestionToolCall(events);
  const openQuestions = openCall?.questions ?? [];
  const callId = openCall?.callId;
  const hasQuestionInteraction = interaction?.kind === "question";
  const hasPermissionOrAuthChoices =
    isPermissionOrAuthGate &&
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
