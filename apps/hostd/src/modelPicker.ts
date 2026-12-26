import { parseTerminalChoices } from "@herdr-pocket/protocol";
export type PickerKind = "model" | "effort";

const TITLE: Record<PickerKind, RegExp> = {
  model:
    /^(?:(?:select|choose|pick|change|switch)(?:\s+(?:a|the|your|an?|active))?\s+(?:AI\s+)?model(?:\s+and\s+\w+)?|models?|选择模型|切换模型)(?:\s*[:：?？]|\s+for\b|$)/i,
  effort:
    /^(?:(?:select|choose|pick)\s+(?:(?:a|the)\s+)?(?:reasoning|thinking)(?:\s+(?:effort|level))?(?:\s+for\s+.+)?|more\s+reasoning\b.*|advanced\s+reasoning\b.*|reasoning\s+effort(?:\s+for\s+.+)?|选择思考等级|选择推理强度)(?:\s*[:：?？]|$)/i,
};

const FRAME_MS = 40; // sample the already-attached terminal at a modest UI frame rate
const DISPLAY_TIMEOUT_MS = 2800; // stop waiting for a slow repaint; never use time as evidence of selection
const MAX_SCROLL_STEPS = 24;

const EFFORT_LABEL_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  none: ["none", "off", "disabled"],
  off: ["off", "none", "disabled"],
  minimal: ["minimal", "min"],
  low: ["low", "light", "lo"],
  medium: ["medium", "med", "normal"],
  high: ["high", "hi"],
  xhigh: ["xhigh", "extra high", "extra-high", "xhi", "very high"],
  max: ["max", "maximum"],
  ultra: ["ultra"],
  persistent: ["persistent"],
};

const MORE_REASONING_ROW_RE = /^(?:more\s+reasoning|advanced\s+reasoning|更多推理|更多思考)/i;
const EXIT_ON_ESC_STARTUP_GATE_RE =
  /\b(?:do\s+you\s+trust|trust\s+(?:this|the|parent|folder)\s*(?:folder|directory|workspace|files)?|no,\s*exit\s*\(\s*esc(?:ape)?\s*\)|esc(?:ape)?\s+to\s+exit)\b|信任(?:此|该|当前)?(?:目录|文件夹|工作区)/i;

function stripAnsiAndBoxes(line: string): string {
  return line
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[│┃║]/g, " ")
    .trimEnd();
}

function normPickerSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s*\((?:current|default|active|selected)\)\s*/gi, " ")
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function rowHeadText(label: string): string {
  // Codex / CLI pickers separate display name and description with 2+ spaces (`GPT-6.1 Terra   Efficient model...`).
  const byGap = label.trim().split(/\s{2,}/)[0] ?? label.trim();
  return byGap
    .replace(/\s*\((?:current|default|active|selected)\)\s*/gi, "")
    .replace(/[…]+$/, "")
    .trim();
}

export function pickerRows(screen: string, kind: PickerKind) {
  const lines = screen.split(/\r?\n/).map(stripAnsiAndBoxes);
  // Ignore headings in old scrollback. Only operate on a visible, identified chooser, not an approval.
  let start = -1;
  for (let i = 0; i < lines.length; i++) if (TITLE[kind].test(lines[i]!.trim())) start = i;
  if (start < 0) return [];
  const region = lines.slice(start + 1);
  if (region.some((l) => /allow (?:once|always)|approve|permission|usage credits|requires? consent|是否允许/i.test(l)))
    return [];
  return parseTerminalChoices(region);
}

function screenHasSessionOnlyKey(screen: string): boolean {
  const tail = screen.split(/\r?\n/).slice(-6).map(stripAnsiAndBoxes).join(" ");
  return /\bs\s+session\b/i.test(tail);
}

function screenHasDownScrollHint(screen: string): boolean {
  const tail = screen.split(/\r?\n/).slice(-8).map(stripAnsiAndBoxes);
  return tail.some((l) => /^\s*[↓▼]\s*$/.test(l) || /\bmore\s+below\b/i.test(l));
}

function matchesPickerRow(kind: PickerKind, rowLabel: string, wanted: string, aliases?: readonly string[], exactModel = false): boolean {
  const rawHead = rowHeadText(rowLabel);
  const headLow = rawHead.toLowerCase();
  const fullLow = rowLabel.trim().toLowerCase();
  const firstTok = fullLow.split(/\s+/)[0] ?? "";
  const wLow = wanted.trim().toLowerCase();
  if (!wLow) return false;

  if (kind === "effort") {
    const syns = EFFORT_LABEL_SYNONYMS[wLow] ?? [wLow];
    for (const syn of syns) {
      if (
        headLow === syn ||
        fullLow === syn ||
        headLow.startsWith(`${syn} `) ||
        fullLow.startsWith(`${syn} `) ||
        fullLow.startsWith(`${syn}(`) ||
        firstTok === syn
      ) {
        return true;
      }
    }
    return false;
  }

  const candidateTerms = [wanted, ...(aliases ?? [])].filter((s) => s.trim().length > 0);
  const headSlug = normPickerSlug(rawHead);
  for (const term of candidateTerms) {
    const tLow = term.trim().toLowerCase();
    const tSlug = normPickerSlug(term);
    const tLeaf = tLow.includes("/") ? tLow.slice(tLow.lastIndexOf("/") + 1) : tLow;
    const tLeafSlug = normPickerSlug(tLeaf);
    if (
      fullLow === tLow ||
      headLow === tLow ||
      firstTok === tLow ||
      (tSlug && headSlug === tSlug && (!exactModel || (!tLow.includes("/") && !headLow.includes("/")))) ||
      (!exactModel && tLeafSlug && headSlug === tLeafSlug)
    ) {
      return true;
    }
  }
  return false;
}

export interface ChooseVisibleOptions {
  /** Optional display names / slugs equivalent to `wanted` (e.g. `GPT-6.1 Terra` <-> `gpt-6.1-terra`). */
  aliases?: readonly string[];
  /** When true and the picker footer advertises `s session`, press `s` so live switches stay session-scoped. */
  preferSessionKey?: boolean;
  requireSessionKey?: boolean;
  exactModel?: boolean;
}

export async function chooseVisible(
  kind: PickerKind,
  wanted: string | undefined,
  read: () => Promise<string>,
  keys: (k: string[]) => Promise<void>,
  opts?: ChooseVisibleOptions,
) {
  const until = performance.now() + DISPLAY_TIMEOUT_MS;
  let moved = false;
  let enteredMoreSubmenu = false;
  let scrollSteps = 0;
  let lastRowsSig = "";
  let unchangedScrollCount = 0;
  let sawPickerRows = false;
  let sawExitOnEscGate = false;

  try {
    do {
      const screen = await read();
      if (EXIT_ON_ESC_STARTUP_GATE_RE.test(screen)) {
        sawExitOnEscGate = true;
        throw new Error("终端正在等待启动确认，未进入选择器");
      }
      const rows = pickerRows(screen, kind);
      if (rows.length > 0) {
        sawPickerRows = true;
      }
      const selected = rows.findIndex((r) => r.selected);
      if (selected >= 0) {
        const allMatches =
          wanted !== undefined
            ? rows
                .map((row, i) => ({ i, label: row.label }))
                .filter(({ label }) => matchesPickerRow(kind, label, wanted, opts?.aliases, opts?.exactModel))
            : [];
        let matches = allMatches;
        // When broad fallback aliases match multiple coexisting rows (e.g. `Gemini 2.5 Pro` + `Gemini Pro`),
        // disambiguate in strict priority order (`wanted` first, then aliases in declared order) whenever a higher-priority term matches uniquely.
        if (kind === "model" && wanted !== undefined && allMatches.length > 1) {
          for (const term of [wanted, ...(opts?.aliases ?? [])]) {
            if (!term.trim()) continue;
            const exactHits = allMatches.filter(({ label }) => matchesPickerRow(kind, label, term, undefined, opts?.exactModel));
            if (exactHits.length === 1) {
              matches = exactHits;
              break;
            }
          }
        }
        if (!wanted || matches.length === 1) {
          const target = wanted ? matches[0]!.i : selected;
          if (target === selected) {
            const sessionOnly = screenHasSessionOnlyKey(screen);
            if (opts?.requireSessionKey && !sessionOnly) throw new Error("未找到仅当前会话的切换选项");
            const confirmKey = opts?.preferSessionKey && sessionOnly ? "s" : "enter";
            await keys([confirmKey]);
            return;
          }
          if (!moved) {
            moved = true;
            await keys(Array<string>(Math.abs(target - selected)).fill(target > selected ? "down" : "up"));
          }
        } else if (kind === "effort" && wanted && matches.length === 0 && !enteredMoreSubmenu) {
          // Codex hides `max` / `ultra` / `persistent` behind `More reasoning…` submenu.
          const moreIdx = rows.findIndex((r) => MORE_REASONING_ROW_RE.test(rowHeadText(r.label)));
          if (moreIdx >= 0) {
            if (moreIdx === selected) {
              enteredMoreSubmenu = true;
              moved = false;
              await keys(["enter"]);
            } else {
              await keys(Array<string>(Math.abs(moreIdx - selected)).fill(moreIdx > selected ? "down" : "up"));
            }
          }
        } else if (kind === "model" && wanted && matches.length === 0 && scrollSteps < MAX_SCROLL_STEPS) {
          // Scrollable model list (e.g. Codex `↓` below row 8): advance downward cleanly.
          const rowsSig = rows.map((r) => `${r.selected ? "*" : ""}${r.label}`).join("|");
          if (rowsSig === lastRowsSig) {
            unchangedScrollCount += 1;
          } else {
            unchangedScrollCount = 0;
            lastRowsSig = rowsSig;
          }
          if (screenHasDownScrollHint(screen) || (selected < rows.length - 1 && unchangedScrollCount < 2)) {
            scrollSteps += 1;
            moved = false;
            await keys(["down"]);
          }
        }
      }
      await new Promise((r) => setTimeout(r, FRAME_MS));
    } while (performance.now() < until);
    throw new Error("未能在终端选择器中核实目标选项；未确认选择，请在终端查看");
  } catch (err) {
    // Only dismiss with Escape when a real model/effort picker actually opened — NEVER press Escape
    // on a startup folder-trust dialog (`Esc to exit` / `4. No, exit (escape)`), which kills the CLI!
    if (sawPickerRows && !sawExitOnEscGate) {
      await keys(["esc", "esc"]).catch(() => undefined);
    }
    throw err;
  }
}

/**
 * Selects a model inside OpenCode's live searchable `/models` dialog (which renders unnumbered
 * fuzzy-filterable rows instead of a `1. / 2.` numbered menu). Types the target leaf into the
 * filter box, confirms the target appears on screen, and submits with Enter (or Esc on failure).
 */
export async function chooseOpenCodeModel(
  wanted: string,
  read: () => Promise<string>,
  typeText: (text: string) => Promise<void>,
  keys: (k: string[]) => Promise<void>,
): Promise<void> {
  const leaf = wanted.includes("/") ? wanted.slice(wanted.lastIndexOf("/") + 1).trim() : wanted.trim();
  if (!leaf) throw new Error("需要指定模型 ID");
  const target = wanted.trim().toLowerCase();
  const until = performance.now() + DISPLAY_TIMEOUT_MS;
  let typed = false;
  let mayDismiss = false;
  try {
    do {
      const screen = await read();
      // If the terminal rendered a numbered `Select Model` menu (e.g. older OpenCode or generic harness mock),
      // use exact numbered row navigation directly without typing into a filter box.
      if (pickerRows(screen, "model").length > 0) {
        await chooseVisible("model", wanted, read, keys, { exactModel: true });
        return;
      }
      const lines = screen.split(/\r?\n/).map(stripAnsiAndBoxes);
      const dialogOpen = lines.some((l) => /connect\s+provider|favorite\s+ctrl\+f|select\s+model/i.test(l));
      mayDismiss = dialogOpen && !EXIT_ON_ESC_STARTUP_GATE_RE.test(screen);
      if (mayDismiss) {
        if (!typed) {
          typed = true;
          await typeText(leaf);
        } else {
          const highlighted = lines.flatMap(l => {
            const m = /^\s*[›»❯>▶]\s+(.+)$/u.exec(l);
            return m ? [rowHeadText(m[1]!).toLowerCase()] : [];
          });
          if (highlighted.length === 1 && highlighted[0] === target) {
            await keys(["enter"]);
            return;
          }
        }
      }
      await new Promise((r) => setTimeout(r, FRAME_MS));
    } while (performance.now() < until);
    throw new Error("未能在 OpenCode 模型选择器中核实目标模型；未确认选择，请在终端查看");
  } catch (err) {
    if (mayDismiss) await keys(["esc"]).catch(() => undefined);
    throw err;
  }
}
