import { clipInteractionPrompt } from "./questionMenu.ts";
import { isInlineQuotaDiscussionOrSpecLine } from "./inlineQuotaGuard.ts";
import type { ScreenInlineQuotaError } from "./hcContract.ts";
import {
  stripTerminalAnsi, AGY_NON_WORKING_FOOTER_RE, AGY_WORKING_FOOTER_RE, AGY_BG_TASK_FOOTER_RE,
  AGY_COMPOSER_PROMPT_LINE_RE, AGY_ACTIVE_SPINNER_RE, IDLE_PROMPT_GLYPH_RE, COMPOSER_BORDER_LINE_RE,
  IDLE_COMPOSER_FOOTER_RE, OMP_ACTIVE_SPINNER_OR_TIMER_RE, OMP_IDLE_STATUS_BAR_RE, WORKING_INLINE_HINT_RE,
  TRANSCRIPT_CTRL_O_RE, TABBED_VIEWER_HEADER_RE, isSwarmSubscreen,
} from "./screenContext.ts";

/** Maximum recent non-empty lines scanned above the active composer for inline quota/rate-limit errors. */
const INLINE_QUOTA_SCAN_MAX_LINES = 24;
/** Maximum non-continuation prose lines permitted below a quota error before treating it as historical scrollback. */
const INLINE_QUOTA_MAX_TRAILING_PROSE_LINES = 2;
/** Maximum lines below the matched quota error line inspected for continuation reset/credits hints. */
const INLINE_QUOTA_CONTINUATION_LOOKAHEAD = 4;
/** Maximum length of `statusNote` emitted by inline quota error detection. */
const INLINE_QUOTA_STATUS_NOTE_MAX_CHARS = 140;

/** Strict leading CLI error prefixes that exempt a line from technical-discussion prose exclusion. */
const INLINE_ERROR_LEADING_MARKER_RE =
  /^(?:[▲△⚠✕✖✗×■!]\s+|(?:(?:API|HTTP|RPC|Provider|Model|Request)\s+)?Error\s*[:：]|\[(?:API\s+)?(?:error|err|warn|fatal|quota|rate[_ -]?limit)\b[^\]]*\]|Fatal\s*[:：])/i;

/** Anchored prefix for structured raw JSON API error payloads (e.g. `Error: {"error": {...}}`, `API Error: 429 {...}`, `{...}`). */
const STRUCTURED_JSON_ERROR_PREFIX_RE =
  /^(?:(?:[▲△⚠✕✖✗×■!]\s+|(?:(?:API|HTTP|RPC|Provider|Model|Request)\s+)?Error\s*[:：]?\s*(?:(?:HTTP\s+)?429\s*)?|\[(?:API\s+)?(?:error|err|warn|fatal)\b[^\]]*\]\s*|(?:HTTP|Status)\s+429\s*[:：]?\s*|429\s+))?(\{[\s\S]*)$/i;
const STRUCTURED_JSON_ERROR_STRUCTURE_RE =
  /"(?:error|errors)"\s*:\s*\{|"(?:code|type|status)"\s*:\s*"(?:insufficient_quota|rate_limit_error|rate_limit_exceeded|quota_exceeded|resource_exhausted|insufficient_credits|billing_hard_limit_reached|overloaded_error|error)"/i;

const INLINE_QUOTA_ERROR_PATTERNS: ReadonlyArray<{
  kind: ScreenInlineQuotaError["kind"];
  re: RegExp;
}> = [
  {
    kind: "quota",
    re: /\b(?:you(?:['’]ve| have)\s+reached\s+your\s+[^.\n]{0,48}?(?:quota|usage)\s+limit|google\s+ai\s+(?:ultra|pro)\s+quota\s+limit|you(?:['’]ve| have)\s+hit\s+your\s+(?:[\w-]+\s+)?limit|you(?:['’]re| are)\s+out\s+of\s+extra\s+usage|out\s+of\s+extra\s+usage|(?:weekly|daily|5-?hour|hourly|claude|codex|third[\s_-]?party|3p)\s+(?:(?:third[\s_-]?party|3p)\s+)?(?:usage\s+)?limit\s+reached|usage\s+limit\s+reached|exceeded\s+your\s+current\s+quota|quota\s+exceeded(?!\s+(?:responses?|errors?|exceptions?|messages?|events?|cases?|scenarios?|handling|handler|status|codes?|logs?|metrics?|alerts?)\b)(?:\s+for\s+quota\s+metric)?|exhausted\s+your\s+capacity(?:\s+on\s+this\s+model)?|resource_exhausted|insufficient_quota|billing_hard_limit_reached|quota\s+exhausted|daily\s+quota\s+limit)\b|额度已?(?:耗尽|用尽|达到上限|超限)|配额已?(?:耗尽|用尽|超限)/i,
  },
  {
    kind: "credits",
    re: /\b(?:insufficient[\s_-]?(?:credits?|balance)|credit\s+balance\s+is\s+too\s+low|out\s+of\s+(?:ai\s+)?credits|ai\s+credits\s+exhausted|add\s+ai\s+credits\s*:)\b|余额不足|积分不足|点数不足/i,
  },
  {
    kind: "rate_limit",
    re: /\b(?:(?:(?:api|http|rpc|provider|model)\s+error|error)\s*[:：]?\s*429\b|(?:http|status)\s+429(?:\s*[:：.,!(\[·—-]|\s+(?:too\s+many\s+requests(?:\s*[:：.,!(\[·—-]|$)|rate[\s_-]?limit(?:_error|_exceeded|\s+exceeded|\s+reached)(?!\s+(?:responses?|errors?|exceptions?|messages?|handling|handler|strategy|policy|policies|middleware)\b)|resource_exhausted))|429\s+too\s+many\s+requests(?:\s*[:：.,!(\[·—-]|$)|rate[\s_-]?limit(?:_error|_exceeded|\s+exceeded|\s+reached)(?!\s+(?:responses?|errors?|exceptions?|messages?|handling|handler|strategy|policy|policies|middleware|config|settings?)\b)|too\s+many\s+requests(?:\s*[:：.,!(\[·—-]|$))|触发限流|请求频率(?:过高|超限)|请求过于频繁/i,
  },
];

const INLINE_QUOTA_HELPER_SLASH_RE =
  /^[❯›>▌»]\s*\/(?:credits|usage|status|login|auth|plan|billing|upgrade|cost)\b/i;
const INLINE_QUOTA_USER_TURN_RE = /^(?:[❯›>»]\s+\S|▌\s*\S)/;
const INLINE_QUOTA_CONTINUATION_LINE_RE =
  /^(?:Add\s+AI\s+credits\s*:|https?:\/\/\S+|utm_\S+|Error\s+ID\s*:|Request\s+ID\s*:|Trace\s+ID\s*:|Resets?\b|Your\s+quota\s+will\s+reset\b|Try\s+again\b|Upgrade\s+to\b|Visit\s+https?:\/\/|To\s+continue\b|Switch\s+to\b|Run\s+\/(?:credits|usage|login)\b|[└├╰⎿L]\s+(?:Opening\b|Visit\b|If\s+it\s+doesn't\s+open\b|https?:\/\/)|[─━═┄┈-]{6,}$)/i;
const INLINE_QUOTA_CODE_OR_DIFF_LINE_RE =
  /^(?:[+-](?:\s|$)|@@\s|\d+\s*[|│:]\s|\s*at\s+\S+\s*\()|^\s*(?:(?:export\s+)?(?:const|let|var)\s+\w+\s*=|(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(|import\s+[\w{*]|\s*return\s+(?:['"`{\[(]|null\b|false\b|true\b)|throw\s+new\s+\w+|(?:assert|expect|describe|test|it)\s*[.(]|case\s+['"`]|console\.\w+\s*\()|\b(?:apps|packages|tests|src)\/[\w./-]+\.(?:ts|tsx|js|mjs|cjs|rs|py)\b/;
const INLINE_QUOTA_MARKDOWN_BULLET_RE = /^(?:[-*•]\s+|\d+[.)]\s+|#{1,6}\s+)/;
const INLINE_QUOTA_RESET_PATTERNS: readonly RegExp[] = [
  /\bresets?\s+(?:at\s+|in\s+|after\s+)?([A-Za-z0-9:,/+\-()\s]{2,48}?)(?:[.。\n]|$)/i,
  /\byour\s+quota\s+will\s+reset\s+(?:at\s+|in\s+|after\s+)?([A-Za-z0-9:,/+\-()\s]{2,48}?)(?:[.。\n]|$)/i,
  /\btry\s+again\s+(?:at\s+|in\s+|after\s+)?([A-Za-z0-9:,/+\-()\s]{2,48}?)(?:[.。\n]|$)/i,
  /(?:将于|预计)\s*([^\n。；;,，]{2,36}?)\s*(?:重置|恢复)/,
  /([^\s。；;,，]{1,24})\s*后重置/,
];
const INLINE_QUOTA_PROVIDER_HINTS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /\bgoogle\s+ai\s+ultra\b/i, label: "Google AI Ultra" },
  { re: /\bgoogle\s+ai\s+pro\b/i, label: "Google AI Pro" },
  { re: /\b(?:third[\s_-]?party|3p)\b/i, label: "第三方模型" },
  { re: /\bantigravity\b/i, label: "Antigravity" },
  { re: /\bclaude\b/i, label: "Claude" },
  { re: /\bcodex\b/i, label: "Codex" },
  { re: /\bgemini\b/i, label: "Gemini" },
  { re: /\bkimi\b/i, label: "Kimi" },
  { re: /\bminimax\b/i, label: "MiniMax" },
  { re: /\bdeepseek\b/i, label: "DeepSeek" },
  { re: /\bworkbuddy\b/i, label: "WorkBuddy" },
  { re: /\bcodebuddy\b/i, label: "CodeBuddy" },
  { re: /\bopenai\b/i, label: "OpenAI" },
];
/**
 * Strips recovery/switch clauses (e.g. `Switch to Gemini models` / `Switch to Gemini mode` /
 * `Fallback to Claude models`) before inferring which provider hit its quota limit.
 */
const INLINE_QUOTA_RECOVERY_CLAUSE_RE =
  /\b(?:(?:switch|fallback|fall\s+back)\s+to|(?:try(?:\s+using)?|use)\s+(?!of\b))(?:to\s+)?[A-Za-z0-9\s._-]{1,32}?(?:models?|mode)\b|\b(?:switch|fallback|fall\s+back)\s+to\s+(?:gemini|claude|openai|codex|antigravity|kimi|minimax|deepseek)\b/gi;
/** Matches quota errors explicitly scoped to a third-party / 3P model pool. */
const INLINE_QUOTA_THIRD_PARTY_LIMIT_RE =
  /\b(?:third[\s_-]?party|3p)\b[^\n]{0,48}\b(?:usage\s+)?limit\b|\b(?:usage\s+)?limit\b[^\n]{0,48}\b(?:third[\s_-]?party|3p)\b/i;
/** Active non-third-party Gemini model indicator in the composer footer that vetoes stale third-party alerts. */
const INLINE_QUOTA_ACTIVE_GEMINI_FOOTER_RE =
  /\bGemini(?:[\s-]+\d+(?:\.\d+)?)?[\s-]+(?:Helium|Neon|Carbon|Hydrogen|Pro|Flash)\b/i;
/** Completed progress/tool lines emitted after an agent recovers and keeps working, stopping upward error scan. */
const INLINE_QUOTA_POST_RECOVERY_ACTIVITY_RE =
  /^[○●⏺•]\s+(?:Thought\s+for\b|Ran\s+|Used\s+|Edited\s+|Read\s+|Wrote\s+|SwarmWait\b)/i;
/** Inline error lines scoped to a Swarm worker or subagent rather than the parent coordinator. */
const INLINE_QUOTA_SUBAGENT_ERROR_LINE_RE =
  /\bError\s+from\s+Swarm\s+Worker\b|\bThe\s+subagent\b[^\n]{0,80}\b(?:encountered\s+an\s+error|failed)\b|\bSwarm\s+Worker\b[^\n]{0,40}\b(?:error|failed|limit|quota)\b|\bSubagent\b[^\n]{0,40}\b(?:error|failed)\b|^[●○⏺•]\s*Swarm\(/i;
/** Preceding header lines that introduce a multi-line Swarm worker or subagent error body. */
const INLINE_QUOTA_SUBAGENT_ERROR_HEADER_RE =
  /\bError\s+from\s+Swarm\s+Worker\b|\bThe\s+subagent\b[^\n]{0,80}\b(?:encountered\s+an\s+error|failed)\b|\bSubagent\b[^\n]{0,40}\b(?:encountered\s+an\s+error|error\s*[:：]|failed\s*[:：])/i;
/** Tool invocation headers whose tree-indented (`⎿`/`└`) error output belongs strictly to a child subagent/worker. */
const INLINE_QUOTA_SUBAGENT_TOOL_HEADER_RE =
  /^[●○⏺•]\s*(?:Swarm\(|SwarmWait\b|Used\s+SwarmWait\b|Agent\(|Subagent\b)/i;
const INLINE_QUOTA_TOOL_RESULT_PREFIX_RE = /^[└├╰⎿]\s+/;
const INLINE_QUOTA_SUBAGENT_LOOKBACK_LINES = 4;
const INLINE_EMAIL_REDACT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const INLINE_URL_REDACT_RE = /https?:\/\/\S+/gi;
const INLINE_QUERY_SECRET_REDACT_RE =
  /([?&](?:email|token|key|api_?key|access_?token|auth|secret|code|password|sig)=)[^&\s"'<>]+/gi;
const INLINE_AUTH_HEADER_REDACT_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const INLINE_NAMED_SECRET_PAIR_REDACT_RE =
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|auth[_-]?token|private[_-]?key)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi;
const INLINE_API_KEY_TOKEN_REDACT_RE =
  /\b(?:sk-(?:proj-|ant-(?:api\d+-)?|svcacct-|admin-|live-|test-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}|xox[aboprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|(?:hf|gsk|r8)_[A-Za-z0-9]{16,}|(?:pplx|xai)-[A-Za-z0-9]{16,}|[rp]k_(?:live|test)_[A-Za-z0-9]{12,})\b/g;

export function redactInlineQuotaText(raw: string): string {
  return raw
    .replace(INLINE_QUERY_SECRET_REDACT_RE, "$1[redacted]")
    .replace(INLINE_AUTH_HEADER_REDACT_RE, "$1 [redacted]")
    .replace(INLINE_NAMED_SECRET_PAIR_REDACT_RE, "$1[redacted]")
    .replace(INLINE_API_KEY_TOKEN_REDACT_RE, "[redacted]")
    .replace(INLINE_EMAIL_REDACT_RE, "[redacted]")
    .replace(INLINE_URL_REDACT_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isStructuredJsonErrorLine(line: string): boolean {
  const m = STRUCTURED_JSON_ERROR_PREFIX_RE.exec(line);
  if (!m) return false;
  return STRUCTURED_JSON_ERROR_STRUCTURE_RE.test(m[1]!);
}

function extractStructuredJsonErrorMessage(line: string): string | undefined {
  const m = STRUCTURED_JSON_ERROR_PREFIX_RE.exec(line);
  if (!m) return undefined;
  const jsonPart = m[1]!.trim();
  try {
    const parsed = JSON.parse(jsonPart) as Record<string, unknown>;
    const errObj =
      parsed && typeof parsed.error === "object" && parsed.error !== null
        ? (parsed.error as Record<string, unknown>)
        : parsed;
    const msg = typeof errObj.message === "string" ? errObj.message.trim() : "";
    const code = typeof errObj.code === "string" ? errObj.code.trim() : "";
    if (msg) return msg;
    if (code) return code;
  } catch {
    const msgMatch = /"message"\s*:\s*"([^"]{4,220})"/i.exec(jsonPart);
    if (msgMatch?.[1]) return msgMatch[1].trim();
  }
  return undefined;
}

function isMatchEnclosedInQuotesOrCode(
  line: string,
  matchStart: number,
  matchLen: number,
  opts?: { allowDoubleQuotes?: boolean },
): boolean {
  const before = line.slice(0, matchStart);
  const after = line.slice(matchStart + matchLen);
  const openPairs: ReadonlyArray<[string, string]> = opts?.allowDoubleQuotes
    ? [
        ["`", "`"],
        ["'", "'"],
        ["/", "/"],
        ["「", "」"],
        ["『", "』"],
      ]
    : [
        ["`", "`"],
        ['"', '"'],
        ["'", "'"],
        ["/", "/"],
        ["「", "」"],
        ["『", "』"],
      ];
  for (const [open, close] of openPairs) {
    if (open === close) {
      const openCount = before.split(open).length - 1;
      if (openCount % 2 === 1 && after.includes(close)) return true;
    } else {
      const lastOpen = before.lastIndexOf(open);
      const lastClose = before.lastIndexOf(close);
      if (lastOpen > lastClose && after.includes(close)) return true;
    }
  }
  return false;
}

function extractInlineQuotaResetText(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    for (const re of INLINE_QUOTA_RESET_PATTERNS) {
      const m = re.exec(line);
      const candidate = m?.[1]?.replace(/\s+/g, " ").trim();
      if (candidate && candidate.length >= 2 && candidate.length <= 48) {
        return candidate;
      }
    }
  }
  return undefined;
}

function extractInlineQuotaProviderHint(lines: readonly string[], harness?: string): string | undefined {
  const joined = lines.join(" ").replace(INLINE_QUOTA_RECOVERY_CLAUSE_RE, " ");
  for (const entry of INLINE_QUOTA_PROVIDER_HINTS) {
    if (entry.re.test(joined)) return entry.label;
  }
  const h = (harness ?? "").trim().toLowerCase();
  if (h === "antigravity" || h === "agy") return "Antigravity";
  if (h === "claude" || h === "claude-code") return "Claude";
  if (h === "codex") return "Codex";
  if (h === "gemini" || h === "gemini-cli") return "Gemini";
  if (h === "kimi" || h === "kimi-code") return "Kimi";
  if (h === "workbuddy") return "WorkBuddy";
  if (h === "codebuddy") return "CodeBuddy";
  return undefined;
}

function isSubagentScopedQuotaError(
  replySlice: ReadonlyArray<{ text: string; inCodeFence: boolean }>,
  idx: number,
): boolean {
  const line = replySlice[idx]?.text ?? "";
  if (INLINE_QUOTA_SUBAGENT_ERROR_LINE_RE.test(line)) return true;

  let sawToolResultPrefix = INLINE_QUOTA_TOOL_RESULT_PREFIX_RE.test(line);
  const lookbackMin = Math.max(0, idx - INLINE_QUOTA_SUBAGENT_LOOKBACK_LINES);
  for (let up = idx - 1; up >= lookbackMin; up -= 1) {
    const upText = replySlice[up]?.text ?? "";
    if (!upText) continue;
    if (INLINE_QUOTA_USER_TURN_RE.test(upText)) break;
    if (INLINE_QUOTA_SUBAGENT_ERROR_HEADER_RE.test(upText)) return true;
    if (INLINE_QUOTA_TOOL_RESULT_PREFIX_RE.test(upText)) {
      sawToolResultPrefix = true;
      continue;
    }
    if (INLINE_QUOTA_SUBAGENT_TOOL_HEADER_RE.test(upText)) {
      if (sawToolResultPrefix) return true;
      break;
    }
    if (/^[●○⏺•]\s+/.test(upText)) {
      break;
    }
  }
  return false;
}

function findComposerBoundaryIndex(lines: readonly string[], harness?: string): number {
  const h = (harness ?? "").trim().toLowerCase();
  const minScan = Math.max(0, lines.length - 14);
  for (let i = lines.length - 1; i >= minScan; i -= 1) {
    const line = lines[i]!;
    // Framed composer (`───` / `>` or `❯` / `───`)
    if (
      (AGY_COMPOSER_PROMPT_LINE_RE.test(line) || IDLE_PROMPT_GLYPH_RE.test(line) || /^[❯›>▌](?:\s.*)?$/.test(line)) &&
      i > 0 &&
      COMPOSER_BORDER_LINE_RE.test(lines[i - 1]!)
    ) {
      const below = lines.slice(i + 1);
      if (
        below.some(
          (b) =>
            COMPOSER_BORDER_LINE_RE.test(b) ||
            AGY_NON_WORKING_FOOTER_RE.test(b) ||
            AGY_BG_TASK_FOOTER_RE.test(b) ||
            IDLE_COMPOSER_FOOTER_RE.test(b),
        )
      ) {
        return i - 1;
      }
    }
    // Unframed idle glyph (`>` / `❯` / `›` / `▌`) or placeholder prompt sitting strictly above footer lines
    const isFooterOrBorder = (b: string): boolean =>
      COMPOSER_BORDER_LINE_RE.test(b) ||
      IDLE_COMPOSER_FOOTER_RE.test(b) ||
      AGY_NON_WORKING_FOOTER_RE.test(b) ||
      AGY_BG_TASK_FOOTER_RE.test(b) ||
      OMP_IDLE_STATUS_BAR_RE.test(b) ||
      /\b\d+%\s+(?:context\s+)?left\b/i.test(b);
    if (IDLE_PROMPT_GLYPH_RE.test(line) || (h === "codex" && /^▌\s/.test(line))) {
      const below = lines.slice(i + 1);
      if (below.length === 0 || below.some(isFooterOrBorder)) {
        return i > 0 && COMPOSER_BORDER_LINE_RE.test(lines[i - 1]!) ? i - 1 : i;
      }
    }
    if (/^[❯›>▌]\s+\S/.test(line)) {
      const below = lines.slice(i + 1);
      if (below.length > 0 && below.length <= 3 && below.every(isFooterOrBorder)) {
        return i > 0 && COMPOSER_BORDER_LINE_RE.test(lines[i - 1]!) ? i - 1 : i;
      }
    }
  }
  return lines.length;
}

/**
 * Cross-harness inline quota / rate-limit / insufficient-credits detector that inspects the
 * most recent reply region immediately above an idle composer prompt (`>` / `❯` / `›` / `▌`)
 * or at the screen tail.
 *
 * Strictly rejects:
 * - Viewer/transcript subscreens (`Swarm board`, `Ctrl+O` transcript, `/status` tabs)
 * - Active foreground working turns (spinners, `● Running`, `esc to interrupt`, `ctx · workin`)
 * - Fenced code blocks, diffs, stack traces, quoted/backticked citations, and test/discussion prose
 * - Historical quota errors buried above newer real user prompts or substantive assistant replies
 */
export function detectScreenInlineQuotaError(
  screen: string,
  opts?: { harness?: string },
): ScreenInlineQuotaError | null {
  if (!screen) return null;
  const plain = stripTerminalAnsi(screen);
  if (isSwarmSubscreen(plain) || TRANSCRIPT_CTRL_O_RE.test(plain)) return null;

  const rawLines = plain.split("\n");
  const annotated: Array<{ text: string; inCodeFence: boolean }> = [];
  let inFence = false;
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    annotated.push({
      text: trimmed.replace(/[│┃║]/g, " ").trim(),
      inCodeFence: inFence,
    });
  }
  const nonEmpty = annotated.filter((entry) => entry.text.length > 0);
  if (nonEmpty.length === 0) return null;

  const nonEmptyTexts = nonEmpty.map((e) => e.text);
  if (
    nonEmptyTexts.slice(0, 8).some((l) => TABBED_VIEWER_HEADER_RE.test(l)) &&
    !/shift\+tab\s+to\s+cycle/i.test(nonEmptyTexts.slice(-4).join("\n"))
  ) {
    return null;
  }

  const boundaryIdx = findComposerBoundaryIndex(nonEmptyTexts, opts?.harness);
  const belowBoundary = nonEmptyTexts.slice(boundaryIdx);
  if (belowBoundary.some((l) => AGY_WORKING_FOOTER_RE.test(l))) return null;

  const replySlice = nonEmpty.slice(Math.max(0, boundaryIdx - INLINE_QUOTA_SCAN_MAX_LINES), boundaryIdx);
  if (replySlice.length === 0) return null;

  // Hard veto: if an active foreground turn spinner / interrupt hint is visible at the tail,
  // any earlier quota message belongs to a superseded attempt.
  const recentTail = replySlice.slice(-6).map((e) => e.text);
  if (
    recentTail.some(
      (l) =>
        AGY_ACTIVE_SPINNER_RE.test(l) ||
        WORKING_INLINE_HINT_RE.test(l) ||
        OMP_ACTIVE_SPINNER_OR_TIMER_RE.test(l),
    )
  ) {
    return null;
  }

  const hasActiveGeminiFooter = belowBoundary.some((l) => INLINE_QUOTA_ACTIVE_GEMINI_FOOTER_RE.test(l));

  let trailingProseLines = 0;
  for (let i = replySlice.length - 1; i >= 0; i -= 1) {
    const entry = replySlice[i]!;
    const line = entry.text;

    // Helper slash commands run right after hitting quota (`/credits`, `/usage`) do not clear the quota block.
    if (INLINE_QUOTA_HELPER_SLASH_RE.test(line)) {
      trailingProseLines = 0;
      continue;
    }
    // Crossing a real user prompt means everything above belongs to an older turn.
    if (INLINE_QUOTA_USER_TURN_RE.test(line)) {
      break;
    }
    // Crossing newer completed thought/tool activity proves the agent recovered and moved on.
    if (INLINE_QUOTA_POST_RECOVERY_ACTIVITY_RE.test(line)) {
      break;
    }

    if (
      !entry.inCodeFence &&
      !INLINE_QUOTA_CODE_OR_DIFF_LINE_RE.test(line) &&
      !isSubagentScopedQuotaError(replySlice, i)
    ) {
      const isJsonError = isStructuredJsonErrorLine(line);
      const hasExplicitErrorMarker = INLINE_ERROR_LEADING_MARKER_RE.test(line) || isJsonError;
      const isBulletLine = INLINE_QUOTA_MARKDOWN_BULLET_RE.test(line);
      if (!(isBulletLine && !hasExplicitErrorMarker)) {
        for (const pat of INLINE_QUOTA_ERROR_PATTERNS) {
          const match = pat.re.exec(line);
          if (!match) continue;
          if (
            isMatchEnclosedInQuotesOrCode(line, match.index, match[0].length, {
              allowDoubleQuotes: isJsonError,
            })
          ) {
            continue;
          }
          if (isInlineQuotaDiscussionOrSpecLine(line, match.index, match[0].length, hasExplicitErrorMarker)) continue;

          // If we matched a secondary continuation line (such as `Add AI credits:` below
          // `▲ You've reached your Google AI Ultra quota limit. Resets ...`), promote the
          // immediately preceding primary quota headline so its provider & reset time win.
          let bestIdx = i;
          let bestKind: ScreenInlineQuotaError["kind"] = pat.kind;
          let bestLine = line;
          if (pat.kind === "credits") {
            const lookbackStart = Math.max(0, i - 2);
            for (let up = i - 1; up >= lookbackStart; up -= 1) {
              const upEntry = replySlice[up]!;
              if (
                INLINE_QUOTA_USER_TURN_RE.test(upEntry.text) ||
                INLINE_QUOTA_POST_RECOVERY_ACTIVITY_RE.test(upEntry.text)
              ) {
                break;
              }
              if (
                upEntry.inCodeFence ||
                INLINE_QUOTA_CODE_OR_DIFF_LINE_RE.test(upEntry.text) ||
                isSubagentScopedQuotaError(replySlice, up)
              ) {
                continue;
              }
              const upIsJsonError = isStructuredJsonErrorLine(upEntry.text);
              const upHasMarker = INLINE_ERROR_LEADING_MARKER_RE.test(upEntry.text) || upIsJsonError;
              const upMatch = INLINE_QUOTA_ERROR_PATTERNS[0]!.re.exec(upEntry.text);
              if (
                upMatch &&
                !isMatchEnclosedInQuotesOrCode(upEntry.text, upMatch.index, upMatch[0].length, { allowDoubleQuotes: upIsJsonError }) &&
                !isInlineQuotaDiscussionOrSpecLine(upEntry.text, upMatch.index, upMatch[0].length, upHasMarker)
              ) {
                bestIdx = up;
                bestKind = "quota";
                bestLine = upEntry.text;
                break;
              }
            }
          }

          // Found a verified inline quota/rate-limit/credits error in the active reply tail!
          const continuationEnd = Math.min(replySlice.length, bestIdx + 1 + INLINE_QUOTA_CONTINUATION_LOOKAHEAD);
          const contextLines = replySlice
            .slice(bestIdx, continuationEnd)
            .filter((e) => !e.inCodeFence)
            .map((e) => e.text);

          // Veto stale third-party limit errors when the active composer footer is already running a Gemini model.
          if (
            hasActiveGeminiFooter &&
            INLINE_QUOTA_THIRD_PARTY_LIMIT_RE.test(contextLines.join(" "))
          ) {
            return null;
          }
          const rawResetText = extractInlineQuotaResetText(contextLines);
          const resetText = rawResetText ? redactInlineQuotaText(rawResetText) || undefined : undefined;
          const providerHint = extractInlineQuotaProviderHint(contextLines, opts?.harness);
          const extractedJsonMsg = isStructuredJsonErrorLine(bestLine)
            ? extractStructuredJsonErrorMessage(bestLine)
            : undefined;
          const headlineSource = extractedJsonMsg ?? bestLine.replace(/^[▲△⚠✕✖✗×■!]\s+/, "");
          const headline =
            clipInteractionPrompt(redactInlineQuotaText(headlineSource), INLINE_QUOTA_STATUS_NOTE_MAX_CHARS) ??
            "额度受限";

          const baseLabel =
            bestKind === "rate_limit"
              ? providerHint
                ? `${providerHint} 触发限流 (429)`
                : "触发限流 (429)"
              : bestKind === "credits"
                ? providerHint
                  ? `${providerHint} 余额/积分不足`
                  : "余额/积分不足"
                : providerHint
                  ? `${providerHint} 额度已耗尽`
                  : "额度已耗尽";
          const statusNote =
            clipInteractionPrompt(
              redactInlineQuotaText(
                resetText ? `${baseLabel} · 重置：${resetText}` : `${baseLabel} · ${headline}`,
              ),
              INLINE_QUOTA_STATUS_NOTE_MAX_CHARS,
            ) ?? baseLabel;

          return {
            kind: bestKind,
            statusNote,
            ...(resetText ? { resetText } : {}),
            ...(providerHint ? { providerHint } : {}),
            headline,
          };
        }
      }
    }

    if (!INLINE_QUOTA_CONTINUATION_LINE_RE.test(line)) {
      trailingProseLines += 1;
      if (trailingProseLines > INLINE_QUOTA_MAX_TRAILING_PROSE_LINES) {
        break;
      }
    }
  }

  return null;
}
