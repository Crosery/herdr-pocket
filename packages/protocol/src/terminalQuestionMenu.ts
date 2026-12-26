/** Derive selectable live menus from the visible terminal, independently of structured tools. */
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
// A collapsed question has an answer shortcut, not a cursor. A composer and
// unrelated scrollback can still be visible while that question is pending.
const QUESTION_COUNT = /^(?:[?？]\s+)?([1-9]\d*\s+questions?)\s*$/i;
const ANSWER_SHORTCUT = /^\s*(?:⇧\s*[←↵]|shift\s*\+\s*(?:left|enter))\s+to\s+answer\b/i;
const QUEUE_HEADING = /^\s*(?:[●⏺•]\s+)?Queued follow-up inputs\s*$/i;
const COMPOSER_PLACEHOLDER = /^\s*[›»❯>]\s*(?:Ask\s+\S+\s+(?:to\s+do\s+anything|anything)\b.*|Type\s+a\s+message\b.*|Send\s+a\s+message\b.*)?$/i;
const NAVIGATION = /^\s*(?:New activity\s*[·•]\s*↓\s*Back to bottom\b|↑\s*previous\s*[·•]\s*↓\s*next\b|←\s*for agents\s*[|·•]\s*\?\s*for shortcuts|Persistent\s*\(\s*\d+[\dhms: ]*\))|^\s*\S[^·•]*[·•]\s*(?:~[\\/]|[A-Z]:[\\/]|\/)\S*/i;

export function isQuestionCountPrompt(prompt?: string | null): boolean {
  return typeof prompt === "string" && QUESTION_COUNT.test(prompt.trim());
}

/** Input lines have already been stripped of ANSI, borders and blank lines. */
export function collapsedQuestionPrompt(lines: readonly string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!/^[?？]\s+\S/.test(line)) continue;
    const count = QUESTION_COUNT.exec(line)?.[1];
    if (count && (QUEUE_HEADING.test(lines[i - 1] ?? "") || ANSWER_SHORTCUT.test(lines[i + 1] ?? ""))) return count;
    break;
  }
}

function nonChoiceLine(line: string): boolean {
  return NON_CHOICE_LINE_RE.test(line) || ANSWER_SHORTCUT.test(line) || QUEUE_HEADING.test(line) || NAVIGATION.test(line);
}
const WORKING_OR_IDLE_FOOTER_RE =
  /\bctx\s*·\s*(?:working|idle|done|reviewing)\b|\b\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b/i;

function hasNonMenuScreenBelow(cleaned: readonly string[], endIdx: number): boolean {
  if (endIdx < 0 || endIdx >= cleaned.length - 1) return false;
  const after = cleaned.slice(endIdx + 1);
  if (collapsedQuestionPrompt(after) || after.some(l => COMPOSER_PLACEHOLDER.test(l) && !COMPOSER_EMPTY_PROMPT_RE.test(l))) return true;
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

const ACTIVE_SPINNER_LINE_RE = /^\s*[⣾⣽⣻⢿⡿⣟⣯⣷⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✢✶✳✻✽]\s+\S/;
const INTERACTIVE_PROMPT_CHROME_RE =
  /\b(?:enter to (?:select|submit|confirm)|space to toggle|use arrow(?: keys)?|press (?:a )?number to choose|type your(?: own)? answer|submit answers?|question\s+\d+\s*(?:of|\/)\s*\d+|do you want to (?:proceed|continue|run|edit|allow)|allow (?:once|always|execution|this tool|this command)|permission required)\b|↑\/↓|←\/→|\[\s*y\s*\/\s*n\s*\]|\(\s*y\s*\/\s*n\s*\)|按数字选择|输入.{0,8}回答|确认提交/i;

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
    if (nonChoiceLine(line)) continue;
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
    if (nonChoiceLine(line)) {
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
  // A bare count can be the only surviving line of a folded banner in a partial viewport.
  if (qIdx >= 0 && qIdx < cleaned.length - 1 && !isQuestionCountPrompt(cleaned[qIdx])) {
    const items: TerminalChoiceOption[] = [];
    let pointerIndent: number | null = null;
    let lastArrowIdx = -1;
    for (let idx = qIdx + 1; idx < cleaned.length; idx += 1) {
      const line = cleaned[idx]!;
      if (COMPOSER_PLACEHOLDER.test(line)) return [];
      // "Ask the reviewer" can be a real option. Treat unfamiliar Ask… placeholders as
      // composers only when the surrounding screen also contains the chat navigation bar.
      if (/^\s*[›»❯>]\s*Ask\s+/i.test(line) && cleaned.slice(idx + 1).some(l => NAVIGATION.test(l))) return [];
      if (nonChoiceLine(line)) break;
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
