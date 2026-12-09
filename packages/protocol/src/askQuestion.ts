import { isKnownAgentHarness } from "./harnessRegistry.ts";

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
  if (!name) return false;
  return QUESTION_TOOL_NAMES.has(name.trim().toLowerCase());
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
      const qMatch = /"(?:question|prompt|header|i)"\s*:\s*(?:\\?")((?:\\.|[^"\\])*)/.exec(trimmed);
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

export interface TerminalChoiceOption {
  key: string;
  label: string;
  selected: boolean;
  checked?: boolean;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const NUMBERED_OPTION_RE = /^\s*([❯›>▶➜→●▸]\s*)?(\d{1,2})[.)]\s+(.+?)\s*$/;
const RADIO_CHECK_OPTION_RE = /^\s*([❯›>▶➜→▸]\s*)?(?:(\[[ xX✓✔]\])|([●◉○◯]))\s+(.+?)\s*$/;
const POINTER_ONLY_OPTION_RE = /^(\s*)([❯›▶▸]|>\s)(.+?)\s*$/;
const NON_CHOICE_LINE_RE =
  /(?:alt\+m\s+to\s+send|ctrl\+[a-z]\s+to\s+|enter\s+to\s+select|esc\s+to\s+|use\s+arrow|↑\/↓|←\/→|^\s*[●○◉◯]\s*\[\d{2}:\d{2}(?::\d{2})?\]|^\s*[●○◉◯]\s*(?:Thought\s+for|Ran\b|Explored\b|Read\b|Reading\b|Edited\b|Editing\b|Wrote\b|Writing\b|Updated\b|Updating\b|Created\b|Creating\b|Checked\b|Checking\b|Waiting\b|Working\b|Swarm\b|Scheduling\b|Running\b|Searching\b|Listing\b|Calling\b|Fetching\b)|^\s*\d+\/\d+\s+steps\b|\b\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b|\bctx\s*·\s*(?:working|idle|done|reviewing)\b|^\s*[─━═┄┈-]{4,}\s*$)/i;
const CLEAN_TRAILING_HINT_RE = /\s+\((?:esc|y|n|a|p|shift\+tab|tab)\)$/i;
const CHECKLIST_STEP_HEADER_RE =
  /^\s*(?:\d+\/\d+\s+steps\b|(?:tasks?|steps?|checklist|todo)\s*[:：]?\s*\(?\d+\/\d+\)?|任务\s*\d+\/\d+)/i;
const COMPLETED_CHECKLIST_ITEM_RE = /^\s*[✓✔☑✗✘×]\s+\S/;
const COMPOSER_EMPTY_PROMPT_RE = /^\s*[❯›>▌]\s*$/;
const WORKING_OR_IDLE_FOOTER_RE =
  /\bctx\s*·\s*(?:working|idle|done|reviewing)\b|\b\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b/i;

function hasNonMenuScreenBelow(cleaned: readonly string[], endIdx: number): boolean {
  if (endIdx < 0 || endIdx >= cleaned.length - 1) return false;
  const after = cleaned.slice(endIdx + 1);
  if (after.some((line) => INTERACTIVE_PROMPT_CHROME_RE.test(line))) {
    return false;
  }
  for (const line of after) {
    if (COMPOSER_EMPTY_PROMPT_RE.test(line)) return true;
    if (ACTIVE_SPINNER_LINE_RE.test(line)) return true;
    if (WORKING_OR_IDLE_FOOTER_RE.test(line)) return true;
  }
  return false;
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

function isPrecededByChecklistHeader(cleaned: readonly string[], startIdx: number): boolean {
  const minIdx = Math.max(0, startIdx - 5);
  for (let i = startIdx - 1; i >= minIdx; i -= 1) {
    if (CHECKLIST_STEP_HEADER_RE.test(cleaned[i]!)) return true;
  }
  return false;
}

function isPrecededByChecklistContext(cleaned: readonly string[], startIdx: number): boolean {
  const minIdx = Math.max(0, startIdx - 5);
  for (let i = startIdx - 1; i >= minIdx; i -= 1) {
    const line = cleaned[i]!;
    if (CHECKLIST_STEP_HEADER_RE.test(line)) return true;
    if (COMPLETED_CHECKLIST_ITEM_RE.test(line)) return true;
    if (ACTIVE_SPINNER_LINE_RE.test(line)) return true;
  }
  return false;
}

/**
 * Parses live interactive choice menus from captured terminal screen lines across
 * Claude Code, Antigravity (`agy`), Codex, Oh My Pi (`omp`), Gemini CLI, OpenCode, and DSH:
 * 1. Numbered cursor lists (`❯ 1. ...`, `  2. ...`)
 * 2. Unnumbered radio/checkbox lists (`❯ ○ ...` / `  ○ ...`, `❯ [ ] ...` / `  [x] ...`)
 * 3. Unnumbered arrow-cursor lists beneath a `? ` question line (`? ...\n❯ Opt A\n  Opt B`)
 */
export function parseTerminalChoices(lines: readonly string[], lookback = 36): TerminalChoiceOption[] {
  if (!Array.isArray(lines) || lines.length === 0 || lookback <= 0) return [];
  const rev: string[] = [];
  for (let i = lines.length - 1; i >= 0 && rev.length < lookback; i -= 1) {
    const raw = lines[i];
    if (typeof raw !== "string" || !raw) continue;
    const noAnsi = raw.includes("\x1b") ? raw.replace(ANSI_ESCAPE_RE, "") : raw;
    const line = noAnsi.replace(/[│┃║]/g, " ").replace(/\s+$/, "");
    if (line.trim().length > 0) rev.push(line);
  }
  if (rev.length === 0) return [];
  const cleaned = rev.reverse();

  // 1. Numbered cursor option run (1, 2, 3...)
  let bestNum: TerminalChoiceOption[] = [];
  let bestNumEndIdx = -1;
  let runNum: TerminalChoiceOption[] = [];
  for (let idx = 0; idx < cleaned.length; idx += 1) {
    const line = cleaned[idx]!;
    if (NON_CHOICE_LINE_RE.test(line)) continue;
    const m = NUMBERED_OPTION_RE.exec(line);
    if (!m) continue;
    const n = Number(m[2]);
    if (n === 1) runNum = [];
    if (n !== runNum.length + 1) continue;
    const rawLabel = m[3]!.replace(CLEAN_TRAILING_HINT_RE, "");
    const checkMatch = /^\[([ xX✓✔])\]\s*/.exec(rawLabel);
    const checked = checkMatch ? checkMatch[1] !== " " : undefined;
    const label = rawLabel.replace(/^\[[ xX✓✔]\]\s*/, "").trim();
    if (!label) continue;
    runNum.push({
      key: String(n),
      label,
      selected: Boolean(m[1]),
      ...(checked !== undefined ? { checked } : {}),
    });
    if (runNum.length >= 2) {
      bestNum = [...runNum];
      bestNumEndIdx = idx;
    }
  }
  if (
    bestNum.length >= 2 &&
    bestNum.length <= 9 &&
    bestNum.some((c) => c.selected) &&
    !hasNonMenuScreenBelow(cleaned, bestNumEndIdx)
  ) {
    return bestNum;
  }

  // 2. Unnumbered radio/checkbox option cluster (`❯ ○ ...` / `  ○ ...` or `❯ [ ] ...` / `  [x] ...`)
  interface RadioCandidate extends TerminalChoiceOption {
    hasPointer: boolean;
    isBox: boolean;
    isUnfilledRadio: boolean;
  }
  const acceptRadioRun = (
    run: readonly RadioCandidate[],
    startIdx: number,
    endIdx: number,
  ): TerminalChoiceOption[] | null => {
    if (run.length < 2 || run.length > 9) return null;
    if (!run.some((c) => c.selected)) return null;
    if (hasNonMenuScreenBelow(cleaned, endIdx)) return null;
    if (isPrecededByChecklistHeader(cleaned, startIdx)) return null;
    const hasPointerOrBox = run.some((c) => c.hasPointer || c.isBox);
    if (!hasPointerOrBox) {
      // Reject pure all-filled bullet lists (`● task 1`, `● task 2`) with no cursor pointer and no unfilled `○`/`◯`.
      if (!run.some((c) => c.isUnfilledRadio)) return null;
      // Reject progress checklists (`2/7 steps`, `✓ done`, `● active`, `○ pending`) that lack cursor pointers/checkboxes.
      if (isPrecededByChecklistContext(cleaned, startIdx)) return null;
      // A genuine bare radio group has strictly 1 active filled circle; multiple filled bullets indicate a status/todo list.
      const filledCount = run.filter((c) => c.selected).length;
      if (filledCount !== 1) return null;
    }
    return run.map(({ hasPointer: _p, isBox: _b, isUnfilledRadio: _u, ...opt }) => opt);
  };
  let bestRadio: TerminalChoiceOption[] = [];
  let runRadio: RadioCandidate[] = [];
  let runRadioStart = -1;
  let runRadioEnd = -1;
  for (let idx = 0; idx < cleaned.length; idx += 1) {
    const line = cleaned[idx]!;
    if (NON_CHOICE_LINE_RE.test(line)) {
      const accepted = acceptRadioRun(runRadio, runRadioStart, runRadioEnd);
      if (accepted) bestRadio = accepted;
      runRadio = [];
      runRadioStart = -1;
      runRadioEnd = -1;
      continue;
    }
    const m = RADIO_CHECK_OPTION_RE.exec(line);
    if (!m) {
      // Allow a single indented description line inside a cluster without breaking it immediately
      if (runRadio.length > 0 && /^\s{4,}\S/.test(line)) continue;
      const accepted = acceptRadioRun(runRadio, runRadioStart, runRadioEnd);
      if (accepted) bestRadio = accepted;
      runRadio = [];
      runRadioStart = -1;
      runRadioEnd = -1;
      continue;
    }
    const pointer = Boolean(m[1]);
    const box = m[2];
    const radio = m[3];
    const label = m[4]!.replace(CLEAN_TRAILING_HINT_RE, "").trim();
    if (!label) continue;
    const checked = box ? box[1] !== " " : radio === "●" || radio === "◉";
    const selected = pointer || (!box && (radio === "●" || radio === "◉"));
    if (runRadio.length === 0) runRadioStart = idx;
    runRadioEnd = idx;
    runRadio.push({
      key: String(runRadio.length + 1),
      label,
      selected,
      ...(box ? { checked } : {}),
      hasPointer: pointer,
      isBox: Boolean(box),
      isUnfilledRadio: !box && (radio === "○" || radio === "◯"),
    });
  }
  const trailingAccepted = acceptRadioRun(runRadio, runRadioStart, runRadioEnd);
  if (trailingAccepted) bestRadio = trailingAccepted;
  if (bestRadio.length >= 2 && bestRadio.length <= 9) {
    return bestRadio;
  }

  // 3. Unnumbered arrow-cursor menu immediately following a `? ` prompt line (e.g. Antigravity / OMP / Inquirer)
  let qIdx = -1;
  for (let i = cleaned.length - 1; i >= 0; i -= 1) {
    if (/^\s*[?？]\s+\S/.test(cleaned[i]!)) {
      qIdx = i;
      break;
    }
  }
  if (qIdx >= 0 && qIdx < cleaned.length - 1) {
    const items: TerminalChoiceOption[] = [];
    let pointerIndent: number | null = null;
    let lastArrowIdx = -1;
    for (let idx = qIdx + 1; idx < cleaned.length; idx += 1) {
      const line = cleaned[idx]!;
      if (NON_CHOICE_LINE_RE.test(line)) break;
      if (/^\s*[?？]\s+\S/.test(line)) break;
      const pm = POINTER_ONLY_OPTION_RE.exec(line);
      if (pm) {
        const label = pm[3]!.replace(CLEAN_TRAILING_HINT_RE, "").trim();
        if (!label) continue;
        pointerIndent = pm[1]!.length;
        lastArrowIdx = idx;
        items.push({ key: String(items.length + 1), label, selected: true });
        continue;
      }
      const indentMatch = /^(\s+)(\S.*?)\s*$/.exec(line);
      if (indentMatch && (pointerIndent === null || indentMatch[1]!.length <= pointerIndent + 4)) {
        const label = indentMatch[2]!.replace(CLEAN_TRAILING_HINT_RE, "").trim();
        if (label) {
          lastArrowIdx = idx;
          items.push({ key: String(items.length + 1), label, selected: false });
        }
      }
    }
    if (
      items.length >= 2 &&
      items.length <= 9 &&
      items.some((c) => c.selected) &&
      !hasNonMenuScreenBelow(cleaned, lastArrowIdx)
    ) {
      return items;
    }
  }

  return [];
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

const ACTIVE_SPINNER_LINE_RE = /^\s*[⣾⣽⣻⢿⡿⣟⣯⣷⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✢✶✳✻✽]\s+\S/;
const INTERACTIVE_PROMPT_CHROME_RE =
  /\b(?:enter to (?:select|submit|confirm)|space to toggle|use arrow(?: keys)?|press (?:a )?number to choose|type your(?: own)? answer|submit answers?|question\s+\d+\s*(?:of|\/)\s*\d+|do you want to (?:proceed|continue|run|edit|allow)|allow (?:once|always|execution|this tool|this command)|permission required)\b|↑\/↓|←\/→|\[\s*y\s*\/\s*n\s*\]|\(\s*y\s*\/\s*n\s*\)|按数字选择|输入.{0,8}回答|确认提交/i;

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

/**
 * Returns true when captured terminal screen lines still show an active interactive
 * choice or approval prompt (excluding active working spinners with `(esc to cancel)`).
 */
export function terminalScreenShowsInteractivePrompt(lines: readonly string[]): boolean {
  if (!Array.isArray(lines) || lines.length === 0) return false;
  if (parseTerminalChoices(lines).length >= 2) return true;
  const rev: string[] = [];
  for (let i = lines.length - 1; i >= 0 && rev.length < 24; i -= 1) {
    const raw = lines[i];
    if (typeof raw !== "string" || !raw) continue;
    const noAnsi = raw.includes("\x1b") ? raw.replace(ANSI_ESCAPE_RE, "") : raw;
    const line = noAnsi.replace(/[│┃║─━═┌┐└┘├┤┬┴┼╭╮╰╯]/g, " ").trim();
    if (line.length > 0) rev.push(line);
  }
  if (rev.length === 0) return false;
  const cleaned = rev.reverse();

  for (const line of cleaned) {
    if (ACTIVE_SPINNER_LINE_RE.test(line)) continue;
    if (INTERACTIVE_PROMPT_CHROME_RE.test(line)) return true;
  }

  // An Inquirer / Antigravity `? <question>` prompt near the bottom counts only if no active
  // working spinner or bare idle composer prompt appears below it.
  const tail = cleaned.slice(-10);
  let lastQuestionIdx = -1;
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    if (/^[?？]\s+\S/.test(tail[i]!)) {
      lastQuestionIdx = i;
      break;
    }
  }
  if (lastQuestionIdx >= 0) {
    const below = tail.slice(lastQuestionIdx + 1);
    const resumedBelow = below.some((l) => ACTIVE_SPINNER_LINE_RE.test(l) || /^>\s*$/.test(l));
    if (!resumedBelow) return true;
  }
  return false;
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
