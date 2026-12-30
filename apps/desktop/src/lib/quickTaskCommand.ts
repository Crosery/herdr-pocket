/**
 * Pure grammar-driven parser for quick task capture commands (`/task`, `/todo`, Chinese
 * quick-add prefixes, and explicit "记任务" chip drafts).
 *
 * Strictly separates command control zones (prefix + leading control tokens + explicit
 * trailing priority tag) from the literal prose title so quoted text, mid-sentence calendar
 * dates, negations ("不紧急", "不用立刻"), and compound nouns ("紧急联系人", "置顶") never
 * hijack dates, corrupt titles, or trigger false P0 classification, and invalid calendar
 * dates (e.g. `2027-02-30`) are explicitly rejected instead of silently falling back to today.
 */
import type { TaskPriority } from "@herdr-pocket/protocol";

export type QuickTaskParseResult =
  | { readonly kind: "none" }
  | { readonly kind: "empty_title"; readonly isSlash: boolean; readonly message: string }
  | {
      readonly kind: "invalid_date";
      readonly isSlash: boolean;
      readonly rawDate: string;
      readonly message: string;
    }
  | {
      readonly kind: "task";
      readonly isSlash: boolean;
      readonly title: string;
      readonly dateKey: string;
      readonly priority: TaskPriority;
    };

export const EMPTY_QUICK_TASK_TITLE_MESSAGE = "请输入任务内容，例如：/task 明天 送打印稿 P0";

export function formatInvalidQuickTaskDateMessage(rawDate: string): string {
  return `日期无效（例如 ${rawDate} 不存在），请修正后再添加`;
}

const SLASH_CMD_RE = /^\/(?:task|todo)(?:\s+([\s\S]*)|\s*)$/i;
const ZH_CMD_RE =
  /^(?:(?:帮我)?(?:加|记|建|放)(?:一个|一条|进)?(大后天|后天|后日|明天|明日|今天|今日)?(?:任务|待办))(?:[：:\s]+([\s\S]*)|[：:\s]*)$/;

/**
 * Returns true strictly when `raw` (with zero attached images) is an explicit zero-LLM
 * quick-task command (`/task ...`, `/todo ...`, or explicit Chinese task-capture prefix such as
 * `记明天任务：...`). Allows deterministic task submission via Enter / Send even when no chat
 * model is configured, while keeping ordinary chat strictly gated by model readiness.
 */
export function isZeroLlmQuickTaskInput(raw: string, hasImages = false): boolean {
  if (hasImages) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return SLASH_CMD_RE.test(trimmed) || ZH_CMD_RE.test(trimmed);
}

const LEADING_QUOTE_RE = /^["'“‘《「『【(（]/;
const LEADING_ISO_DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?=\s|$|[：:,，])/;
const LEADING_REL_DATE_RE = /^(大后天|后天|后日|明天|明日|今天|今日)(?=\s|$|[：:,，])/;
const LEADING_EXPLICIT_PRIORITY_RE = /^(P[012])(?=\s|$|[：:,，])/i;
const LEADING_ZH_URGENT_RE = /^(?:紧急|加急|立刻)(?=\s|$|[：:,，])/;
const LEADING_ZH_LOW_RE = /^(?:低优|低优先级)(?=\s|$|[：:,，])/;
const TRAILING_EXPLICIT_PRIORITY_RE = /^(?:([\s\S]*?)\s+)?(P[012])$/i;
const LEADING_CONTROL_SEP_RE = /^[：:,，]?\s*/;

const REL_DATE_DELTAS: Readonly<Record<string, number>> = {
  今天: 0,
  今日: 0,
  明天: 1,
  明日: 1,
  后天: 2,
  后日: 2,
  大后天: 3,
};

type PrioritySource = "default" | "zh_control" | "explicit_p";

const PAIRED_QUOTES: ReadonlyArray<readonly [string, string]> = [
  ["“", "”"],
  ["‘", "’"],
  ["《", "》"],
  ["「", "」"],
  ["『", "』"],
  ["【", "】"],
];

function validateIsoCalendarDate(yStr: string, mStr: string, dStr: string): string | null {
  const y = Number(yStr);
  const mo = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(mo) || !Number.isInteger(d)) return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) {
    return null;
  }
  return `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function hasUnclosedQuote(text: string): boolean {
  let asciiDouble = false;
  let asciiSingle = false;
  const depths = new Array<number>(PAIRED_QUOTES.length).fill(0);
  for (const ch of text) {
    if (ch === '"') asciiDouble = !asciiDouble;
    else if (ch === "'") asciiSingle = !asciiSingle;
    else {
      for (let i = 0; i < PAIRED_QUOTES.length; i += 1) {
        const [open, close] = PAIRED_QUOTES[i]!;
        if (ch === open) depths[i] = (depths[i] ?? 0) + 1;
        else if (ch === close && (depths[i] ?? 0) > 0) depths[i] = (depths[i] ?? 0) - 1;
      }
    }
  }
  return asciiDouble || asciiSingle || depths.some((n) => n > 0);
}

/**
 * Parses `/task ...`, `/todo ...`, Chinese quick-task commands (`记明天任务：...`), or bare
 * chip text into a structured task with resolved `dateKey`, `priority`, and validated title.
 */
export function parseQuickTaskInput(
  input: string,
  opts: {
    todayKey: string;
    addDays: (dateKey: string, deltaDays: number) => string;
    allowBareText?: boolean;
  },
): QuickTaskParseResult {
  const trimmed = input.trim();
  if (!trimmed) return { kind: "none" };

  let isSlash = false;
  let dateKey = opts.todayKey;
  let dateLocked = false;
  let working = "";

  const slashMatch = SLASH_CMD_RE.exec(trimmed);
  if (slashMatch) {
    isSlash = true;
    working = (slashMatch[1] ?? "").trim();
  } else {
    const zhMatch = ZH_CMD_RE.exec(trimmed);
    if (zhMatch) {
      const prefixDateToken = zhMatch[1];
      if (prefixDateToken && prefixDateToken in REL_DATE_DELTAS) {
        const delta = REL_DATE_DELTAS[prefixDateToken]!;
        dateKey = delta === 0 ? opts.todayKey : opts.addDays(opts.todayKey, delta);
        dateLocked = true;
      }
      working = (zhMatch[2] ?? "").trim();
    } else if (opts.allowBareText) {
      working = trimmed;
    } else {
      return { kind: "none" };
    }
  }

  let priority: TaskPriority = "p1";
  let prioritySource: PrioritySource = "default";

  // Phase 1: Leading control zone (tokens strictly before the prose title begins).
  while (working.length > 0 && !LEADING_QUOTE_RE.test(working)) {
    const isoMatch = !dateLocked ? LEADING_ISO_DATE_RE.exec(working) : null;
    if (isoMatch) {
      const rawDate = isoMatch[0];
      const normalized = validateIsoCalendarDate(isoMatch[1]!, isoMatch[2]!, isoMatch[3]!);
      if (!normalized) {
        return {
          kind: "invalid_date",
          isSlash,
          rawDate,
          message: formatInvalidQuickTaskDateMessage(rawDate),
        };
      }
      dateKey = normalized;
      dateLocked = true;
      working = working.slice(rawDate.length).replace(LEADING_CONTROL_SEP_RE, "");
      continue;
    }

    const relMatch = !dateLocked ? LEADING_REL_DATE_RE.exec(working) : null;
    if (relMatch) {
      const token = relMatch[1]!;
      const delta = REL_DATE_DELTAS[token] ?? 0;
      dateKey = delta === 0 ? opts.todayKey : opts.addDays(opts.todayKey, delta);
      dateLocked = true;
      working = working.slice(token.length).replace(LEADING_CONTROL_SEP_RE, "");
      continue;
    }

    const explicitPriMatch = prioritySource !== "explicit_p" ? LEADING_EXPLICIT_PRIORITY_RE.exec(working) : null;
    if (explicitPriMatch) {
      priority = explicitPriMatch[1]!.toLowerCase() as TaskPriority;
      prioritySource = "explicit_p";
      working = working.slice(explicitPriMatch[1]!.length).replace(LEADING_CONTROL_SEP_RE, "");
      continue;
    }

    if (prioritySource === "default") {
      const zhUrgentMatch = LEADING_ZH_URGENT_RE.exec(working);
      if (zhUrgentMatch) {
        priority = "p0";
        prioritySource = "zh_control";
        working = working.slice(zhUrgentMatch[0].length).replace(LEADING_CONTROL_SEP_RE, "");
        continue;
      }

      const zhLowMatch = LEADING_ZH_LOW_RE.exec(working);
      if (zhLowMatch) {
        priority = "p2";
        prioritySource = "zh_control";
        working = working.slice(zhLowMatch[0].length).replace(LEADING_CONTROL_SEP_RE, "");
        continue;
      }
    }

    // First non-control token starts the literal prose body; stop leading control scanning.
    break;
  }

  // Phase 2: Trailing explicit priority control tag (`P0` / `P1` / `P2`) outside quotes.
  // Explicit `P0`/`P1`/`P2` overrides leading Chinese urgency words, but never strips quoted content.
  if (prioritySource !== "explicit_p" && working.length > 0) {
    const trailingPriMatch = TRAILING_EXPLICIT_PRIORITY_RE.exec(working);
    if (trailingPriMatch) {
      const before = (trailingPriMatch[1] ?? "").trim();
      if (!hasUnclosedQuote(before)) {
        priority = trailingPriMatch[2]!.toLowerCase() as TaskPriority;
        prioritySource = "explicit_p";
        working = before;
      }
    }
  }

  const title = working
    .replace(/\s+/g, " ")
    .replace(/^[：:\s]+/, "")
    .trim();

  if (!title) {
    return {
      kind: "empty_title",
      isSlash,
      message: EMPTY_QUICK_TASK_TITLE_MESSAGE,
    };
  }

  return {
    kind: "task",
    isSlash,
    title,
    dateKey,
    priority,
  };
}
