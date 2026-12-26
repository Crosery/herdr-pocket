import { terminalScreenShowsInteractivePrompt } from "./terminalQuestionMenu.ts";
export { parseTerminalChoices, terminalScreenShowsInteractivePrompt, type TerminalChoiceOption } from "./terminalQuestionMenu.ts";
import { isKnownAgentHarness } from "./harnessRegistry.ts";
import { ASYNC_QUESTION_TOOL, isAsyncQuestionToolName } from "./asyncQuestion.ts";
export { isAsyncQuestionToolName, isAsyncQuestionAcceptedOutput } from "./asyncQuestion.ts";

export interface ParsedQuestionOption {
  title: string;
  description?: string;
  recommended: boolean;
  isWriteIn: boolean;
  rawLabel: string;
}

export interface ParsedQuestionItem {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: ParsedQuestionOption[];
}

export interface ParsedAskQuestionPayload {
  questions: ParsedQuestionItem[];
  partialText?: string;
}

const QUESTION_TOOL_NAMES = new Set([
  "ask",
  "ask_question",
  "askuserquestion",
  "ask_user_question",
  "ask_user",
  "ask_human",
  "user_input",
  "clarify",
  "question",
  "request_user_input",
  ASYNC_QUESTION_TOOL,
  "ask_followup_question",
  "user_question",
  "ask_user_confirmation",
  "request_confirmation",
  "prompt_user",
  "inquire",
  "confirm_action",
  "confirm",
]);

export function isQuestionToolName(name?: string | null): boolean {
  return typeof name === "string" && (QUESTION_TOOL_NAMES.has(name.trim().toLowerCase()) || isAsyncQuestionToolName(name));
}

const WRITE_IN_RE = /^(?:(?:write[- ]?in|other|type something|custom|enter\s+custom|none of the above)\b|自定义|其他|自由输入|手动输入)/i;
const RECOMMENDED_PREFIX_RE = /^(?:\(\s*recommended\s*\)|（\s*推荐\s*）|\[\s*recommended\s*\])\s*/i;
const RECOMMENDED_SUFFIX_RE = /\s*(?:\(\s*recommended\s*\)|（\s*推荐\s*）|\[\s*recommended\s*\])$/i;

function clipQuestionText(text: string, max = 96): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const arr = [...clean];
  return arr.length > max ? `${arr.slice(0, max - 1).join("")}…` : clean;
}

/** Strips `(Recommended)`, extracts `—` description, and flags Write-in/Other items. */
export function normalizeChoiceLabel(
  rawLabel: string,
  explicitDescription?: string,
): ParsedQuestionOption {
  let clean = rawLabel.replace(/\s+/g, " ").trim();
  let recommended = false;
  if (RECOMMENDED_PREFIX_RE.test(clean)) {
    recommended = true;
    clean = clean.replace(RECOMMENDED_PREFIX_RE, "").trim();
  }
  if (RECOMMENDED_SUFFIX_RE.test(clean)) {
    recommended = true;
    clean = clean.replace(RECOMMENDED_SUFFIX_RE, "").trim();
  }

  let title = clean;
  let description = explicitDescription?.replace(/\s+/g, " ").trim() || undefined;
  if (!description) {
    const emIdx = clean.indexOf(" — ");
    const enIdx = clean.indexOf(" – ");
    const sepIdx = emIdx >= 0 ? emIdx : enIdx;
    if (sepIdx > 0 && sepIdx + 3 < clean.length) {
      title = clean.slice(0, sepIdx).trim();
      description = clean.slice(sepIdx + 3).trim() || undefined;
    }
  }

  const isWriteIn = WRITE_IN_RE.test(title) || WRITE_IN_RE.test(clean);
  if (isWriteIn && /^(?:write[- ]?in(?:\.\.\.|…)?|type something(?:\.\.\.|…)?)$/i.test(title)) {
    title = "自定义输入…";
    if (!description) description = "输入你想补充的文字内容";
  }

  return {
    title: title || clean || rawLabel,
    ...(description ? { description } : {}),
    recommended,
    isWriteIn,
    rawLabel,
  };
}

function tryJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function coerceQuestionRecord(item: unknown): ParsedQuestionItem | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const o = item as Record<string, unknown>;
  const rawQ =
    (typeof o.question === "string" && o.question) ||
    (typeof o.prompt === "string" && o.prompt) ||
    (typeof o.title === "string" && o.title) ||
    (typeof o.text === "string" && o.text) ||
    "";
  const header = typeof o.header === "string" && o.header.trim() ? o.header.trim() : undefined;
  const question = rawQ.replace(/\s+/g, " ").trim() || header || "";

  let rawOptions: unknown = o.options ?? o.choices ?? o.follow_up ?? o.suggestions;
  if (typeof rawOptions === "string") {
    const parsedOpts = tryJsonParse(rawOptions);
    if (Array.isArray(parsedOpts)) rawOptions = parsedOpts;
  }

  const options: ParsedQuestionOption[] = [];
  if (Array.isArray(rawOptions)) {
    for (const opt of rawOptions) {
      if (typeof opt === "string" && opt.trim()) {
        options.push(normalizeChoiceLabel(opt));
      } else if (opt && typeof opt === "object" && !Array.isArray(opt)) {
        const oo = opt as Record<string, unknown>;
        const lbl =
          (typeof oo.label === "string" && oo.label) ||
          (typeof oo.title === "string" && oo.title) ||
          (typeof oo.value === "string" && oo.value) ||
          "";
        const desc = typeof oo.description === "string" ? oo.description : undefined;
        if (lbl.trim()) {
          options.push(normalizeChoiceLabel(lbl, desc));
        }
      }
    }
  }

  if (!question && options.length === 0) return null;
  return {
    ...(header ? { header } : {}),
    question,
    multiSelect: Boolean(o.multiSelect ?? o.is_multi_select ?? o.isMultiSelect ?? o.multi),
    options,
  };
}

function stripHtmlToPlain(raw: string): string {
  return raw
    .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?(?:p|div|li|h[1-6]|legend|label|option|button|tr|td|th)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/** Extracts a clean structured question from HTML form ask payloads (e.g. `omp:ask` `{ i, html }`). */
function parseHtmlFormAskRecord(o: Record<string, unknown>): ParsedQuestionItem | null {
  const html = typeof o.html === "string" ? o.html.trim() : "";
  if (!html) return null;
  const header = typeof o.i === "string" && o.i.trim() ? o.i.trim() : undefined;
  const multiSelect = /type\s*=\s*["']?checkbox["']?/i.test(html);

  const options: ParsedQuestionOption[] = [];
  const seenOpt = new Set<string>();
  const pushOpt = (raw: string) => {
    const clean = stripHtmlToPlain(raw).replace(/\s+/g, " ").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seenOpt.has(key)) return;
    seenOpt.add(key);
    options.push(normalizeChoiceLabel(clean));
  };

  for (const m of html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)) {
    pushOpt(m[1] ?? "");
  }
  if (options.length === 0) {
    for (const m of html.matchAll(/<option\b[^>]*>([\s\S]*?)<\/option>/gi)) {
      pushOpt(m[1] ?? "");
    }
  }
  if (options.length === 0) {
    for (const m of html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)) {
      pushOpt(m[1] ?? "");
    }
  }

  let question = "";
  const legendMatch = /<(?:legend|h[1-4]|p)\b[^>]*>([\s\S]*?)<\/(?:legend|h[1-4]|p)>/i.exec(html);
  if (legendMatch?.[1]) {
    question = stripHtmlToPlain(legendMatch[1]).replace(/\s+/g, " ").trim();
  }
  if (!question) {
    question = header || stripHtmlToPlain(html).split("\n").find((l) => l.trim().length > 0)?.trim() || "";
  }
  if (!question && options.length === 0) return null;
  return {
    ...(header ? { header } : {}),
    question: clipQuestionText(question || header || "请确认表单选项", 180),
    multiSelect,
    options,
  };
}

/**
 * Parses `ask_question` / `AskUserQuestion` payloads including doubly-encoded
 * JSON-string `questions` arrays, HTML form ask cards (`omp:ask`), and streaming partial JSON inputs.
 */
export function parseAskQuestionInput(input: unknown): ParsedAskQuestionPayload {
  if (input == null) return { questions: [] };
  let value: unknown = input;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { questions: [] };
    const parsed = tryJsonParse(trimmed);
    if (parsed !== undefined) {
      value = parsed;
    } else {
      // Partial streaming JSON fallback: pull readable question or first option snippet.
      const qMatch = /"(?:question|prompt|title|header|i)"\s*:\s*(?:\\?")((?:\\.|[^"\\])*)/.exec(trimmed);
      if (qMatch?.[1]) {
        return {
          questions: [],
          partialText: clipQuestionText(qMatch[1].replace(/\\"/g, '"').replace(/\\n/g, " ")),
        };
      }
      const optMatch = /"options"\s*:\s*\[\\?"([^"\\]{2,80})/.exec(trimmed);
      if (optMatch?.[1]) {
        return {
          questions: [],
          partialText: clipQuestionText(normalizeChoiceLabel(optMatch[1]).title),
        };
      }
      return { questions: [] };
    }
  }

  const out: ParsedQuestionItem[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const q = coerceQuestionRecord(item);
      if (q) out.push(q);
    }
    return { questions: out };
  }

  if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    let rawQuestions = o.questions;
    if (typeof rawQuestions === "string") {
      const parsedQ = tryJsonParse(rawQuestions);
      if (parsedQ !== undefined) rawQuestions = parsedQ;
      else {
        const partial = parseAskQuestionInput(rawQuestions);
        if (partial.questions.length > 0 || partial.partialText) return partial;
      }
    }
    if (Array.isArray(rawQuestions)) {
      for (const item of rawQuestions) {
        const q = coerceQuestionRecord(item);
        if (q) out.push(q);
      }
    } else {
      const single = coerceQuestionRecord(o) ?? parseHtmlFormAskRecord(o);
      if (single) out.push(single);
    }
  }
  return { questions: out };
}

/** Formats a single readable line for a question tool call (never returns raw JSON). */
export function summarizeAskQuestionInput(input: unknown, maxLen = 84): string {
  const parsed = parseAskQuestionInput(input);
  if (parsed.questions.length > 0) {
    const first = parsed.questions[0]!;
    const lead = first.question || first.header || first.options.map((o) => o.title).slice(0, 2).join(" / ");
    const base = parsed.questions.length > 1 ? `${lead}（共 ${parsed.questions.length} 题）` : lead;
    return clipQuestionText(base, maxLen);
  }
  if (parsed.partialText) {
    return clipQuestionText(parsed.partialText, maxLen);
  }
  return "等待确认选项";
}

export interface SelectableChoiceLike {
  key: string;
  selected?: boolean;
}

const PLAN_STEP_TOOL_NAMES = new Set([
  "update_steps",
  "todowrite",
  "todo_write",
  "update_plan",
  "write_todos",
  "set_todos",
]);

function extractStepTitlesFromToolInput(input: unknown): string[] {
  let obj: unknown = input;
  if (typeof obj === "string") {
    const trimmed = obj.trim();
    if (!trimmed) return [];
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!obj || typeof obj !== "object") return [];
  const rec = obj as Record<string, unknown>;
  const list = Array.isArray(rec.steps)
    ? rec.steps
    : Array.isArray(rec.todos)
      ? rec.todos
      : Array.isArray(rec.plan)
        ? rec.plan
        : Array.isArray(rec.items)
          ? rec.items
          : null;
  if (!list) return [];
  const out: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const raw =
      typeof r.title === "string"
        ? r.title
        : typeof r.content === "string"
          ? r.content
          : typeof r.step === "string"
            ? r.step
            : typeof r.text === "string"
              ? r.text
              : typeof r.label === "string"
                ? r.label
                : "";
    const norm = normAskMatch(raw);
    if (norm.length >= 2) out.push(norm);
  }
  return out;
}

/**
 * Deterministic structural guard: returns true when terminal-parsed choices match
 * the agent's own latest progress checklist (`update_steps` / `TodoWrite` / `update_plan`),
 * preventing rendered todo/step lists from ever popping up as fake "需要你确认" choice prompts.
 */
export function choicesMatchAgentStepList(
  events: readonly { kind: string; name?: string; input?: unknown }[],
  choices: readonly { label: string }[],
): boolean {
  if (!Array.isArray(events) || events.length === 0 || !Array.isArray(choices) || choices.length < 2) {
    return false;
  }
  let latestStepTitles: string[] = [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind !== "tool_call" || !ev.name) continue;
    if (!PLAN_STEP_TOOL_NAMES.has(ev.name.trim().toLowerCase())) continue;
    const titles = extractStepTitlesFromToolInput(ev.input);
    if (titles.length >= 2) {
      latestStepTitles = titles;
      break;
    }
  }
  if (latestStepTitles.length < 2) return false;
  let matched = 0;
  for (const c of choices) {
    const normLabel = normAskMatch(normalizeChoiceLabel(c.label).title || c.label);
    if (!normLabel) continue;
    const hit = latestStepTitles.some(
      (stepNorm) =>
        stepNorm === normLabel ||
        (Math.min(stepNorm.length, normLabel.length) >= 6 &&
          (stepNorm.includes(normLabel) || normLabel.includes(stepNorm))),
    );
    if (hit) matched += 1;
  }
  return matched >= 2 && matched * 5 >= choices.length * 4;
}

const ARROW_NAV_HARNESSES = new Set([
  "antigravity",
  "agy",
  "claude",
  "claude-code",
  "codex",
  "omp",
  "oh-my-pi",
  "pi",
  "gemini",
  "gemini-cli",
  "opencode",
  "dsh",
  "qoder",
  "qwen",
  "cursor",
  "aider",
  "amp",
  "goose",
]);

/**
 * Computes the universal terminal key sequence to select an option across all coding-agent TUIs:
 * - Arrow-navigated TUIs (Antigravity, Claude Code, Codex, Oh My Pi, Gemini CLI, OpenCode, DSH,
 *   or any menu with a visible cursor pointer) use relative `up`/`down` moves + `enter` (or `space`
 *   for multi-select), preventing double-submit and preventing digits like `"1"` from leaking into
 *   text inputs / queued prompts.
 * - Plain non-cursor shell `select` / readline prompts fall back to `[targetKey, "enter"]`.
 */
export function buildChoiceSelectKeys(params: {
  entries: readonly SelectableChoiceLike[];
  targetKey: string;
  harness?: string | null;
  multiSelect?: boolean;
  isShell?: boolean;
  confirm?: boolean;
}): string[] {
  const { entries, targetKey, harness, multiSelect = false, isShell = false, confirm = true } = params;
  const targetIdx = entries.findIndex((e) => e.key === targetKey);
  const selectedIdx = entries.findIndex((e) => Boolean(e.selected));
  const hasCursor = selectedIdx >= 0;
  const normHarness = (harness ?? "").trim().toLowerCase();
  const isArrowTui = hasCursor || (!isShell && (ARROW_NAV_HARNESSES.has(normHarness) || isKnownAgentHarness(normHarness)));

  if (isArrowTui && targetIdx >= 0) {
    const fromIdx = hasCursor ? selectedIdx : 0;
    const delta = targetIdx - fromIdx;
    const keys: string[] = [];
    const dir = delta >= 0 ? "down" : "up";
    const steps = Math.min(20, Math.abs(delta));
    for (let i = 0; i < steps; i += 1) keys.push(dir);
    if (confirm) keys.push(multiSelect ? "space" : "enter");
    return keys;
  }

  return confirm ? [targetKey, "enter"] : [targetKey];
}

// ---------------------------------------------------------------------------
// Ask-question lifecycle guards (drifted tool_result detection + anti-zombie fallback)
// ---------------------------------------------------------------------------

export type AskDeckActionKind = "select" | "writein" | "enter" | "esc" | "left" | "right";

export interface AskSubmissionDeckLike {
  currentQuestionIndex: number;
  totalQuestions: number;
  multiSelect: boolean;
  isSubmitStep?: boolean;
}

export interface AskFallbackGuardParams {
  callId?: string;
  agentStatus?: string;
  hasQuestionInteraction: boolean;
  choiceLines: readonly string[];
  submittedCallId?: string | null;
  seenLiveMenuCallId?: string | null;
}

const NON_ASK_TOOL_OUTPUT_RE =
  /(?:^|\n)\s*(?:Command exited with code\s+-?\d+|Command output:|Showing lines\s+\d+|Showing binary file\b|Made \d+ replacement|Created file\.|No matches found)/i;
const TRANSCRIPT_TS_LINE_RE = /^(?:Created At|Completed At):\s+\S+/i;
const ASK_ANSWER_LINE_RE = /^A(\d+):\s*(.+)$/;
const ASK_EXPLICIT_RESULT_RE =
  /^(?:User has answered your questions:|User answered\b|User selected:|User confirmed\b|User approved\b|User rejected\b|User denied\b|User cancelled\b|User declined\b|Cancelled by user\b|Question cancelled\b|Ask cancelled\b)/i;

function normAskMatch(s: string): string {
  return s.toLowerCase().replace(/[\s「」『』"'`()（）【】[\]—–\-:：,，.。?？!！]/g, "");
}

function answerMatchesOptions(answerText: string, options: readonly ParsedQuestionOption[]): boolean {
  const normAns = normAskMatch(normalizeChoiceLabel(answerText).title || answerText);
  if (!normAns) return false;
  for (const opt of options) {
    const normTitle = normAskMatch(opt.title);
    const normRaw = normAskMatch(opt.rawLabel);
    for (const candidate of [normTitle, normRaw]) {
      if (!candidate) continue;
      if (normAns === candidate) return true;
      const probeLen = Math.min(8, normAns.length, candidate.length);
      if (probeLen >= 4 && (normAns.includes(candidate.slice(0, probeLen)) || candidate.includes(normAns.slice(0, probeLen)))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true when a `tool_result` output unambiguously carries answers (or explicit
 * cancellation) for an open `ask_question` tool call — even if an upstream transcript
 * adapter drifted `call_id` / `name` by one slot.
 */
export function isAskQuestionResultOutput(output: unknown, questions: readonly ParsedQuestionItem[]): boolean {
  if (output == null) return false;

  if (typeof output === "object" && !Array.isArray(output)) {
    const o = output as Record<string, unknown>;
    const ans = o.answers;
    if (ans && typeof ans === "object") {
      if (Array.isArray(ans) ? ans.length > 0 : Object.keys(ans as Record<string, unknown>).length > 0) {
        return true;
      }
    }
    return false;
  }

  if (typeof output !== "string") return false;
  const trimmed = output.trim();
  if (!trimmed) return false;
  if (NON_ASK_TOOL_OUTPUT_RE.test(trimmed)) return false;

  if (trimmed.startsWith("{")) {
    const parsed = tryJsonParse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return isAskQuestionResultOutput(parsed, questions);
    }
  }

  const bodyLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !TRANSCRIPT_TS_LINE_RE.test(l));
  if (bodyLines.length === 0) return false;

  const joinedBody = bodyLines.join("\n");
  if (ASK_EXPLICIT_RESULT_RE.test(joinedBody)) return true;

  const answerLines: Array<{ num: number; text: string }> = [];
  let allStructuredLines = true;
  for (const line of bodyLines) {
    const m = ASK_ANSWER_LINE_RE.exec(line);
    if (m) {
      answerLines.push({ num: Number(m[1]), text: m[2]!.trim() });
    } else if (!/^Q\d+:\s*\S/.test(line)) {
      allStructuredLines = false;
    }
  }

  if (answerLines.length === 0 || answerLines[0]!.num !== 1) return false;

  if (questions.length > 0) {
    for (const a of answerLines) {
      const targetQ = questions[a.num - 1];
      if (targetQ && answerMatchesOptions(a.text, targetQ.options)) return true;
      if (questions.some((q) => answerMatchesOptions(a.text, q.options))) return true;
    }
  }

  // Custom write-in answers may not match predefined option labels, but a clean A1:/A2: block
  // matching the expected question count is unmistakably an ask_question result.
  return allStructuredLines && answerLines.length >= Math.min(2, Math.max(1, questions.length));
}

export interface ParsedAskAnswerItem {
  question?: string;
  header?: string;
  /** The exact option label(s) or custom free-text chosen by the user. */
  answers: string[];
  /** Zero-based indices into the corresponding `ParsedQuestionItem.options` when matched. */
  matchedOptionIndices: number[];
  /** True when at least one answer does not match a predefined option (custom write-in). */
  isCustom: boolean;
  /** True when the user cancelled / declined / dismissed the prompt. */
  cancelled?: boolean;
}

const ASK_CANCELLED_RE =
  /^(?:User rejected\b|User denied\b|User cancelled\b|User declined\b|Cancelled by user\b|Question cancelled\b|Ask cancelled\b|已取消|用户已取消|用户取消)/i;
const ASK_CLAUDE_PAIR_RE = /"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"/g;
const ASK_INLINE_PREFIX_RE = /^(?:User selected|User answered|User confirmed|User approved|Selected|Answer)\s*[:：]\s*(.+)$/i;

function findMatchedOptionIndex(answerText: string, options: readonly ParsedQuestionOption[]): number {
  const normAns = normAskMatch(normalizeChoiceLabel(answerText).title || answerText);
  if (!normAns) return -1;
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i]!;
    const normTitle = normAskMatch(opt.title);
    const normRaw = normAskMatch(opt.rawLabel);
    if (normAns === normTitle || (normRaw && normAns === normRaw)) return i;
  }
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i]!;
    const normTitle = normAskMatch(opt.title);
    if (!normTitle || Math.min(normAns.length, normTitle.length) < 4) continue;
    if (normAns.includes(normTitle) || normTitle.includes(normAns)) return i;
  }
  return -1;
}

function normalizeAnswerValues(raw: unknown, options: readonly ParsedQuestionOption[]): {
  answers: string[];
  matchedOptionIndices: number[];
  isCustom: boolean;
} {
  const rawList: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) rawList.push(item.trim());
    }
  } else if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    // Only split comma/semicolon-separated multi-select strings when every split part matches a known option;
    // otherwise preserve free-text custom answers (which frequently include commas) intact.
    if (options.length > 1 && /[,;，；、]\s*/.test(trimmed)) {
      const parts = trimmed.split(/\s*[,;，；]\s*/).filter(Boolean);
      if (parts.length > 1 && parts.every((p) => findMatchedOptionIndex(p, options) >= 0)) {
        rawList.push(...parts);
      } else {
        rawList.push(trimmed);
      }
    } else {
      rawList.push(trimmed);
    }
  }

  const answers: string[] = [];
  const matchedOptionIndices: number[] = [];
  let isCustom = false;
  for (const val of rawList) {
    const idx = findMatchedOptionIndex(val, options);
    if (idx >= 0) {
      if (!matchedOptionIndices.includes(idx)) matchedOptionIndices.push(idx);
      const cleanLabel = options[idx]!.title || val;
      if (!answers.includes(cleanLabel)) answers.push(cleanLabel);
    } else {
      isCustom = true;
      const clean = normalizeChoiceLabel(val).title || val;
      if (!answers.includes(clean)) answers.push(clean);
    }
  }
  return { answers, matchedOptionIndices, isCustom };
}

function unescapeQuotedText(raw: string): string {
  return raw.replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
}

function matchQuestionForKey(key: string, questions: readonly ParsedQuestionItem[], fallbackIdx: number): ParsedQuestionItem | undefined {
  const normKey = normAskMatch(key);
  if (normKey) {
    for (const q of questions) {
      if (normAskMatch(q.question) === normKey || (q.header && normAskMatch(q.header) === normKey)) {
        return q;
      }
    }
    for (const q of questions) {
      const qNorm = normAskMatch(q.question);
      if (qNorm && Math.min(qNorm.length, normKey.length) >= 4 && (qNorm.includes(normKey) || normKey.includes(qNorm))) {
        return q;
      }
    }
  }
  return questions[fallbackIdx];
}

/**
 * Extracts concise, user-choice-focused answer records from a completed `ask_question` /
 * `AskUserQuestion` `tool_result` payload across Antigravity, Claude Code, Codex, and custom write-ins.
 */
export function extractAskQuestionAnswers(
  output: unknown,
  questions: readonly ParsedQuestionItem[] = [],
): ParsedAskAnswerItem[] {
  if (output == null) return [];

  if (typeof output === "string") {
    const trimmed = output.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const parsed = tryJsonParse(trimmed);
      if (parsed && typeof parsed === "object") {
        const fromObj = extractAskQuestionAnswers(parsed, questions);
        if (fromObj.length > 0) return fromObj;
      }
    }
    const bodyLines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !TRANSCRIPT_TS_LINE_RE.test(l));
    if (bodyLines.length === 0) return [];
    const joined = bodyLines.join("\n");

    if (ASK_CANCELLED_RE.test(joined)) {
      const q0 = questions[0];
      return [
        {
          ...(q0?.question ? { question: q0.question } : {}),
          ...(q0?.header ? { header: q0.header } : {}),
          answers: [],
          matchedOptionIndices: [],
          isCustom: false,
          cancelled: true,
        },
      ];
    }

    // Format 1: Claude Code `User has answered your questions: "Q?"="A", "Q2?"="A2". ...`
    if (/^User has answered your questions\s*:/i.test(joined)) {
      const out: ParsedAskAnswerItem[] = [];
      let idx = 0;
      ASK_CLAUDE_PAIR_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = ASK_CLAUDE_PAIR_RE.exec(joined)) !== null) {
        const qText = unescapeQuotedText(m[1] ?? "");
        const aText = unescapeQuotedText(m[2] ?? "");
        const q = matchQuestionForKey(qText, questions, idx);
        const norm = normalizeAnswerValues(aText, q?.options ?? []);
        if (norm.answers.length > 0) {
          out.push({
            question: q?.question || qText || undefined,
            header: q?.header,
            ...norm,
          });
        }
        idx += 1;
      }
      if (out.length > 0) return out;
    }

    // Format 2: Structured `Q1: ... / A1: ...` (Antigravity & CLI adapters)
    const qMap = new Map<number, string>();
    const aMap = new Map<number, string>();
    let currentAnswerNum: number | null = null;
    for (const line of bodyLines) {
      const qm = /^Q(\d+):\s*(.+)$/.exec(line);
      if (qm) {
        qMap.set(Number(qm[1]), qm[2]!.trim());
        currentAnswerNum = null;
        continue;
      }
      const am = ASK_ANSWER_LINE_RE.exec(line);
      if (am) {
        const num = Number(am[1]);
        aMap.set(num, am[2]!.trim());
        currentAnswerNum = num;
        continue;
      }
      if (currentAnswerNum !== null && !/^(?:You can now continue|Proceeding)/i.test(line)) {
        aMap.set(currentAnswerNum, `${aMap.get(currentAnswerNum)}\n${line}`);
      }
    }
    if (aMap.size > 0) {
      const out: ParsedAskAnswerItem[] = [];
      const nums = [...aMap.keys()].sort((a, b) => a - b);
      for (const num of nums) {
        const aText = aMap.get(num)?.trim() ?? "";
        if (!aText) continue;
        const q = questions[num - 1];
        const qText = q?.question || qMap.get(num);
        if (ASK_CANCELLED_RE.test(aText)) {
          out.push({
            ...(qText ? { question: qText } : {}),
            ...(q?.header ? { header: q.header } : {}),
            answers: [],
            matchedOptionIndices: [],
            isCustom: false,
            cancelled: true,
          });
          continue;
        }
        const norm = normalizeAnswerValues(aText, q?.options ?? []);
        if (norm.answers.length > 0) {
          out.push({
            ...(qText ? { question: qText } : {}),
            ...(q?.header ? { header: q.header } : {}),
            ...norm,
          });
        }
      }
      if (out.length > 0) return out;
    }

    // Format 3: Explicit `User selected: ...` / `User answered: ...`
    const inlineMatch = ASK_INLINE_PREFIX_RE.exec(bodyLines[0]!);
    if (inlineMatch?.[1]) {
      const q0 = questions[0];
      const norm = normalizeAnswerValues(inlineMatch[1], q0?.options ?? []);
      if (norm.answers.length > 0) {
        return [
          {
            ...(q0?.question ? { question: q0.question } : {}),
            ...(q0?.header ? { header: q0.header } : {}),
            ...norm,
          },
        ];
      }
    }

    // Format 4: Direct plain-text answer fallback (non-command, non-empty)
    if (!NON_ASK_TOOL_OUTPUT_RE.test(joined)) {
      const q0 = questions[0];
      const norm = normalizeAnswerValues(joined, q0?.options ?? []);
      if (norm.answers.length > 0) {
        return [
          {
            ...(q0?.question ? { question: q0.question } : {}),
            ...(q0?.header ? { header: q0.header } : {}),
            ...norm,
          },
        ];
      }
    }
    return [];
  }

  if (typeof output === "object") {
    if (Array.isArray(output)) {
      const out: ParsedAskAnswerItem[] = [];
      output.forEach((entry, idx) => {
        const q = questions[idx];
        if (typeof entry === "string") {
          const norm = normalizeAnswerValues(entry, q?.options ?? []);
          if (norm.answers.length > 0) {
            out.push({ ...(q?.question ? { question: q.question } : {}), ...(q?.header ? { header: q.header } : {}), ...norm });
          }
        } else if (entry && typeof entry === "object") {
          const e = entry as Record<string, unknown>;
          const rawVal = e.selectedOptions ?? e.selected ?? e.answers ?? e.answer ?? e.customText ?? e.text ?? e.value;
          const qMatched = typeof e.question === "string" ? matchQuestionForKey(e.question, questions, idx) : q;
          const norm = normalizeAnswerValues(rawVal, qMatched?.options ?? []);
          if (norm.answers.length > 0) {
            out.push({
              question: qMatched?.question || (typeof e.question === "string" ? e.question : undefined),
              header: qMatched?.header,
              ...norm,
            });
          }
        }
      });
      return out;
    }

    const o = output as Record<string, unknown>;
    if (o.cancelled === true || o.canceled === true || o.declined === true) {
      const q0 = questions[0];
      return [
        {
          ...(q0?.question ? { question: q0.question } : {}),
          ...(q0?.header ? { header: q0.header } : {}),
          answers: [],
          matchedOptionIndices: [],
          isCustom: false,
          cancelled: true,
        },
      ];
    }
    if (o.answers !== undefined) {
      if (Array.isArray(o.answers)) {
        return extractAskQuestionAnswers(o.answers, questions);
      }
      if (o.answers && typeof o.answers === "object") {
        const out: ParsedAskAnswerItem[] = [];
        const entries = Object.entries(o.answers as Record<string, unknown>);
        entries.forEach(([key, val], idx) => {
          const q = matchQuestionForKey(key, questions, idx);
          const norm = normalizeAnswerValues(val, q?.options ?? []);
          if (norm.answers.length > 0) {
            out.push({
              question: q?.question || key,
              header: q?.header,
              ...norm,
            });
          }
        });
        if (out.length > 0) return out;
      }
    }
    const singleRaw = o.selectedOptions ?? o.selected ?? o.answer ?? o.choice ?? o.response ?? o.customText;
    if (singleRaw !== undefined) {
      const q0 = questions[0];
      const norm = normalizeAnswerValues(singleRaw, q0?.options ?? []);
      if (norm.answers.length > 0) {
        return [
          {
            ...(q0?.question ? { question: q0.question } : {}),
            ...(q0?.header ? { header: q0.header } : {}),
            ...norm,
          },
        ];
      }
    }
  }

  return [];
}

/** One-line concise summary of the user's answer(s) for collapsed tool rows & headers. */
export function summarizeAskQuestionAnswer(
  output: unknown,
  questions: readonly ParsedQuestionItem[] = [],
  maxLen = 88,
): string {
  const items = extractAskQuestionAnswers(output, questions);
  if (items.length === 0) return "";
  if (items.every((it) => it.cancelled)) return "已取消";
  const parts: string[] = [];
  for (const it of items) {
    if (it.cancelled) {
      parts.push("已取消");
      continue;
    }
    const joined = it.answers.join("、");
    if (!joined) continue;
    parts.push(items.length > 1 && it.header ? `${it.header}: ${joined}` : joined);
  }
  const text = parts.join(" · ").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

/**
 * Decides whether a user action on the Ask deck completes or cancels the active call
 * (so once the live terminal menu closes, the UI must never fall back to Question 1).
 */
export function shouldMarkAskCallSubmitted(action: AskDeckActionKind, deck: AskSubmissionDeckLike): boolean {
  if (action === "esc") return true;
  if (action === "left" || action === "right") return false;
  const lastIndex = Math.max(0, deck.totalQuestions - 1);
  if (deck.isSubmitStep) return true;
  if (action === "select") {
    return !deck.multiSelect && deck.currentQuestionIndex >= lastIndex;
  }
  return deck.currentQuestionIndex >= lastIndex;
}

/**
 * Decides whether the unsynced `openQuestions[0]` fallback (`effectiveChoices.length === 0`)
 * MUST be suppressed to prevent zombie cards or bouncing back to Question 1.
 */
export function shouldSuppressAskFallback(params: AskFallbackGuardParams): boolean {
  const { callId, agentStatus, hasQuestionInteraction, choiceLines, submittedCallId, seenLiveMenuCallId } = params;

  // 1. User already submitted the final question / submit step / Esc for this call.
  if (submittedCallId) {
    if (callId && submittedCallId === callId) return true;
    if (!callId && submittedCallId === "__submitted__") return true;
  }

  // 2. A live synced terminal choice menu was already seen for this call and is now gone.
  if (seenLiveMenuCallId && callId && seenLiveMenuCallId === callId && !hasQuestionInteraction) {
    return true;
  }

  // 3. We have live terminal output while the agent is working, no question interaction is
  //    reported by hostd, and the screen shows no interactive prompt chrome.
  const hasTerminalText = choiceLines.some((l) => l.trim().length > 0);
  if (hasTerminalText && agentStatus === "working" && !hasQuestionInteraction && !terminalScreenShowsInteractivePrompt(choiceLines)) {
    return true;
  }

  return false;
}
