/**
 * Two-channel terminal & Uniflo error detector (`Channel A` blocking turn errors +
 * `Channel B` non-blocking parallel Swarm failure warnings).
 *
 * - Channel A (`detectScreenInlineError`): builds on `detectScreenInlineQuotaError` with the
 *   same anti-prose / anti-code-block / anti-quote / anti-post-recovery / anti-live-spinner
 *   guards, adding structured detection for network issues (with `Error ID` extraction),
 *   auth/401/403 failures, and provider 5xx/overloaded/model-unavailable failures.
 * - Channel B (`detectScreenSwarmWarning`): scans strictly below the composer boundary for
 *   `● Swarm(...) [▲⚠] N members failed` without being vetoed by `ctx · working` and without
 *   blocking a healthy working coordinator.
 */
import { classifyAgentErrorKind, type AgentErrorKind, type ConvEvent } from "@herdr-pocket/protocol";
import type { ScreenInlineQuotaError } from "./hcContract.ts";
import { isSwarmSubscreen } from "./screenContext.ts";
import { detectScreenInlineQuotaError, redactInlineQuotaText } from "./screenQuotaDetector.ts";
import { isInlineQuotaDiscussionOrSpecLine } from "./inlineQuotaGuard.ts";
import { clipInteractionPrompt } from "./questionMenu.ts";

export interface ScreenInlineError {
  kind: AgentErrorKind; statusNote: string; resetText?: string; providerHint?: string; errorId?: string; headline: string;
}
export interface ScreenSwarmWarning { failedCount: number; warningNote: string; }
export interface UnifloTailError { sessionKey: string; rawSig: string; errorKind: AgentErrorKind; statusNote: string; }

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

const TRANSCRIPT_CTRL_O_RE = /\bctrl\+o\s+to\s+(?:collapse|hide|exit|return)\b|\bshowing\s+detailed\s+transcript\b/i;
const TABBED_VIEWER_HEADER_RE = /(?:^|\s)(?:Settings\s+Status\s+(?:Config|Usage)|Status\s+Config\s+Usage)(?:\s|$)/i;

const AGY_WORKING_FOOTER_RE = /\bctx\s*·\s*workin/i;
const AGY_NON_WORKING_FOOTER_RE = /\bctx\s*·\s*(?:idle|done|reviewing)\b/i;
const AGY_BG_TASK_FOOTER_RE =
  /^[●⏺•]\s+(?:Swarm\(|Agent\(|\[[0-2]?\d:\d{2}(?::\d{2})?\]\s+\S)|\balt\+s\s+board\b|\balt\+x\s+dismiss\b/i;
const IDLE_COMPOSER_FOOTER_RE =
  /\b(?:shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts|for\s+shortcuts|context\s+left|bypass\s+permissions\s+on|plan\s+mode\s+on|accept\s+edits\s+on|auto-?accept\s+edits)\b|\b\d+(?:\.\d+)?%\s*(?:ctx|context|\/\s*\d+[kKmM]?)\b|\bctx\s*·\s*(?:idle|done|reviewing)\b|\b\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b|[·•|]\s*(?:idle|done|reviewing)\b/i;
const OMP_IDLE_STATUS_BAR_RE =
  /^[●○◉◎◆◇■□▪▫▸►•]\s+[\w./-]+\s+\([^)]+\)\s+(?:\S+\s+)*[↑↓]\s*\d/i;

const COMPOSER_BORDER_LINE_RE = /^[╭╰┌└─━═┄┈-][─━═┄┈-]{6,}[╮╯┐┘─━═┄┈-]?$/;
const IDLE_PROMPT_GLYPH_RE = /^[❯›>▌]\s*$/;
const AGY_COMPOSER_PROMPT_LINE_RE = /^>(?:\s.*)?$/;

const ACTIVE_SPINNER_RE =
  /^[⣾⣽⣻⢿⡿⣟⣯⣷⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✢✶✳✻✽]\s+\S|^[●⏺•]\s+Running\b|\(\s*(?:[^()]*[•·]\s*)?esc\s+(?:to\s+)?(?:cancel|interrupt)\s*\)|\b(?:working|thinking|generating|streaming|running)\s*[·•]\s*\d+s\b/i;

const SCAN_MAX_LINES = 24;
const MAX_TRAILING_PROSE_LINES = 2;
const CONTINUATION_LOOKAHEAD = 4;
const STATUS_NOTE_MAX_CHARS = 140;

const LEADING_ERROR_MARKER_RE =
  /^(?:[▲△⚠✕✖✗×■!]\s+|(?:(?:API|HTTP|RPC|Provider|Model|Request|Server|Network|Auth)\s+)?Error\s*[:：]|\[(?:API\s+)?(?:error|err|warn|fatal)\b[^\]]*\]|Fatal\s*[:：])/i;

const ANCHORED_SYSTEM_ERROR_SENTENCE_RE =
  /^(?:There\s+was\s+a\s+network\s+issue\b|Network\s+error\s*[:：]|Request\s+failed\s+with\s+status\s+(?:401|403|500|502|503|504|529)\b|The\s+model\s+is\s+(?:currently\s+)?(?:unavailable|overloaded)\b|Model\s+(?:is\s+)?(?:currently\s+)?unavailable\b|Your\s+(?:session|login|token)\s+has\s+expired\b|(?:Unable|Failed)\s+to\s+connect\s+to\s+(?:the\s+)?(?:server|api|endpoint)\b|网络连接(?:失败|异常|中断|超时)|连接服务器失败|登录(?:\/鉴权)?已?过期|模型(?:服务)?(?:暂)?不可用)/i;

const STRUCTURED_JSON_ERROR_PREFIX_RE =
  /^(?:(?:[▲△⚠✕✖✗×■!]\s+|(?:(?:API|HTTP|RPC|Provider|Model|Request|Server)\s+)?Error\s*[:：]?\s*(?:(?:HTTP\s+)?(?:401|403|500|502|503|504|529)\s*)?|\[(?:API\s+)?(?:error|err|warn|fatal)\b[^\]]*\]\s*|(?:HTTP|Status)\s+(?:401|403|500|502|503|504|529)\s*[:：]?\s*))?(\{[\s\S]*)$/i;
const STRUCTURED_JSON_ERROR_BODY_RE =
  /"(?:error|errors)"\s*:\s*\{|"(?:code|type|status)"\s*:\s*"(?:authentication_error|permission_error|unauthorized|invalid_api_key|api_error|overloaded_error|internal_error|service_unavailable|bad_gateway|gateway_timeout|network_error|server_error|model_unavailable|error)"/i;

const HELPER_SLASH_RE =
  /^[❯›>▌»]\s*\/(?:credits|usage|status|login|auth|plan|billing|upgrade|cost)\b/i;
const USER_TURN_RE = /^(?:[❯›>»]\s+\S|▌\s*\S)/;
const POST_RECOVERY_ACTIVITY_RE =
  /^(?:[○●⏺•]\s+(?:Thought\s+for\b|Ran\s+|Used\s+|Edited\s+|Read\s+|Wrote\s+|SwarmWait\b|Searched\s+|Listed\s+|Checked\s+|Created\s+|Updated\s+|Deleted\s+|Fetched\s+|Thinking\b)|[✢✶✳✻✽]\s+(?:Worked|Baked|Brewed|Cooked|Churned|Cogitated|Sauteed|Crunched)\s+for\b)/i;

const CONTINUATION_LINE_RE =
  /^(?:Error\s+ID\s*:|Request\s+ID\s*:|Trace\s+ID\s*:|Please\s+try\s+again\b|Try\s+again\b|Visit\s+https?:\/\/|https?:\/\/\S+|To\s+continue\b|Switch\s+to\b|Run\s+\/(?:credits|usage|login|auth)\b|[└├╰⎿L]\s+(?:Opening\b|Visit\b|https?:\/\/)|[─━═┄┈-]{6,}$)/i;

const CODE_OR_TEST_LINE_RE =
  /^(?:[+-](?:\s|$)|@@\s|\d+\s*[|│:]\s|\s*at\s+\S+\s*\()|^(?:[✓✔]\s|PASS\s|FAIL\s|AssertionError\b|Expected\b|Received\b|Test\s+\S|\$\s+\S)|^\s*(?:(?:export\s+)?(?:const|let|var)\s+\w+\s*=|(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(|import\s+[\w{*]|\s*return\s+(?:['"`{\[(]|null\b|false\b|true\b)|throw\s+new\s+\w+|(?:assert|expect|describe|test|it)\s*[.(]|case\s+['"`]|console\.\w+\s*\()|\b(?:apps|packages|tests|src)\/[\w./-]+\.(?:ts|tsx|js|mjs|cjs|rs|py)\b/;
const MARKDOWN_BULLET_RE = /^(?:[-*•]\s+|\d+[.)]\s+|#{1,6}\s+)/;

const SUBAGENT_ERROR_LINE_RE =
  /\bError\s+from\s+Swarm\s+Worker\b|\bThe\s+subagent\b[^\n]{0,80}\b(?:encountered\s+an\s+error|failed)\b|\bSwarm\s+Worker\b[^\n]{0,40}\b(?:error|failed|limit|quota|timeout)\b|\bSubagent\b[^\n]{0,40}\b(?:error|failed)\b|^[●○⏺•]\s*Swarm\(/i;
const SUBAGENT_ERROR_HEADER_RE =
  /\bError\s+from\s+Swarm\s+Worker\b|\bThe\s+subagent\b[^\n]{0,80}\b(?:encountered\s+an\s+error|failed)\b|\bSubagent\b[^\n]{0,40}\b(?:encountered\s+an\s+error|error\s*[:：]|failed\s*[:：])/i;
const SUBAGENT_TOOL_HEADER_RE =
  /^[●○⏺•]\s*(?:Swarm\(|SwarmWait\b|Used\s+SwarmWait\b|Agent\(|Subagent\b)/i;
const TOOL_RESULT_PREFIX_RE = /^[└├╰⎿]\s+/;

const GENERAL_ERROR_PATTERNS: ReadonlyArray<{ kind: AgentErrorKind; re: RegExp; requireExplicitMarker?: boolean }> = [
  {
    kind: "network",
    re: /\b(?:there\s+was\s+a\s+network\s+issue(?:\s+connecting\s+to\s+(?:the\s+)?server)?|network\s+(?:issue|error)(?:\s+connecting\s+to\b|\s*[:：.,!]|$)|tls\s+handshake\s+timeout|econnreset|econnrefused|etimedout|enotfound|ehostunreach|epipe|socket\s+hang\s+up|fetch\s+failed|connection\s+(?:reset|refused|closed(?:\s+unexpectedly)?|lost|failed|timed?\s*out|terminated)|dns\s+(?:lookup\s+)?failed|(?:unable|failed)\s+to\s+connect(?:\s+to\s+(?:the\s+)?(?:server|api|endpoint))?|stream\s+(?:disconnected|interrupted|aborted))\b|网络连接(?:失败|异常|中断|超时)|连接服务器失败|网络异常(?:，|,)请重试/i,
  },
  {
    kind: "auth",
    re: /\b(?:(?:(?:api|http|rpc|provider|model)\s+error|error)\s*[:：]?\s*(?:401|403)\b|(?:http|status)\s+(?:401|403)(?:\s*[:：.,!(\[·—-]|\s+(?:unauthorized|forbidden))|(?:authentication|authorization)\s+(?:failed|error|expired|required)|(?:invalid|expired|revoked)\s+(?:api[\s_-]?key|access[\s_-]?token|auth(?:entication)?\s+token|credentials?)|(?:session|login|oauth\s+token)\s+(?:has\s+)?expired|please\s+(?:sign\s+in|log\s+in|re-?authenticate)\s+again)\b|鉴权失败|认证失败|登录(?:\/鉴权)?(?:已?过期|失效)|请重新登录|密钥已?(?:失效|过期)/i,
  },
  {
    kind: "provider",
    re: /\b(?:(?:(?:api|http|rpc|provider|model|server|upstream|gateway)\s+error|error)\s*[:：]?\s*(?:500|502|503|504|529)\b|(?:http|status)\s+(?:500|502|503|504|529)(?:\s*[:：.,!(\[·—-]|\s+(?:internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|overloaded))|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|(?:server|api|model|provider|system|currently)\s+overloaded|overloaded_error|model\s+(?:is\s+)?(?:currently\s+)?(?:unavailable|not\s+available|overloaded)|an\s+internal\s+error\s+(?:occurred|has\s+occurred))\b|模型(?:服务)?(?:暂)?不可用|服务(?:暂)?不可用|服务过载|上游服务异常/i,
  },
  {
    kind: "error",
    requireExplicitMarker: true,
    re: /^(?:(?:API|Provider|Model|RPC)\s+Error\s*[:：]\s*\S{4,}|[▲△⚠✕✖✗×]\s+[^\n]{6,}\bError\s+ID\s*:\s*[A-Za-z0-9._-]{4,})/i,
  },
];

const ERROR_ID_RE = /\bError\s+ID\s*[:：]\s*([A-Za-z0-9._-]{4,40})\b/i;

const SWARM_FOOTER_INLINE_FAIL_RE =
  /^[●○⏺•]\s*Swarm\([^)\n]{0,120}\)[^\n]{0,100}[▲△⚠]\s*(\d+)\s+(?:members?|workers?|subagents?)\s+failed\b/i;
const SWARM_FOOTER_HEAD_RE = /^[●○⏺•]\s*Swarm\([^)\n]{0,120}\)/i;
const SWARM_FOOTER_WRAPPED_FAIL_RE = /^[▲△⚠]\s*(\d+)\s+(?:members?|workers?|subagents?)\s+failed\b/i;

const FAILED_STATUS_REASON_RE =
  /(?:^|[\s:_-])(?:error|failed|crashed|timeout|timed_out|aborted|quota|rate_limit|auth_error|network_error|provider_error|fatal)(?:$|[\s:_-])/i;
const BENIGN_STATUS_REASON_RE =
  /^(?:completed|done|idle|ok|success|succeeded|stopped|cancelled|canceled|waiting|paused|end_turn|stop)$/i;

function stripAnsi(screen: string): string {
  return screen.replace(/\r\n?/g, "\n").replace(ANSI_OSC_RE, "").replace(ANSI_CSI_RE, "").replace(ANSI_ESCAPE_RE, "");
}

function isStructuredJsonLine(line: string): boolean {
  const m = STRUCTURED_JSON_ERROR_PREFIX_RE.exec(line);
  return Boolean(m && STRUCTURED_JSON_ERROR_BODY_RE.test(m[1]!));
}

function extractJsonMessage(line: string): string | undefined {
  const m = STRUCTURED_JSON_ERROR_PREFIX_RE.exec(line);
  if (!m) return undefined;
  const jsonPart = m[1]!.trim();
  try {
    const parsed = JSON.parse(jsonPart) as Record<string, unknown>;
    const errObj = parsed && typeof parsed.error === "object" && parsed.error !== null ? (parsed.error as Record<string, unknown>) : parsed;
    if (typeof errObj.message === "string" && errObj.message.trim()) return errObj.message.trim();
    if (typeof errObj.code === "string" && errObj.code.trim()) return errObj.code.trim();
  } catch {
    const msgMatch = /"message"\s*:\s*"([^"]{4,220})"/i.exec(jsonPart);
    if (msgMatch?.[1]) return msgMatch[1].trim();
  }
  return undefined;
}

function isEnclosedInQuotesOrCode(line: string, start: number, len: number, allowDoubleQuotes: boolean): boolean {
  const before = line.slice(0, start);
  const after = line.slice(start + len);
  const pairs: ReadonlyArray<[string, string]> = allowDoubleQuotes
    ? [["`", "`"], ["'", "'"], ["/", "/"], ["「", "」"], ["『", "』"]]
    : [["`", "`"], ['"', '"'], ["'", "'"], ["/", "/"], ["「", "」"], ["『", "』"]];
  for (const [open, close] of pairs) {
    if (open === close) {
      if ((before.split(open).length - 1) % 2 === 1 && after.includes(close)) return true;
    } else if (before.lastIndexOf(open) > before.lastIndexOf(close) && after.includes(close)) {
      return true;
    }
  }
  return false;
}

function isSubagentScopedLine(slice: ReadonlyArray<{ text: string; inCodeFence: boolean }>, idx: number): boolean {
  const line = slice[idx]?.text ?? "";
  if (SUBAGENT_ERROR_LINE_RE.test(line)) return true;
  let sawTree = TOOL_RESULT_PREFIX_RE.test(line);
  for (let up = idx - 1; up >= Math.max(0, idx - 4); up -= 1) {
    const upText = slice[up]?.text ?? "";
    if (!upText) continue;
    if (USER_TURN_RE.test(upText)) break;
    if (SUBAGENT_ERROR_HEADER_RE.test(upText)) return true;
    if (TOOL_RESULT_PREFIX_RE.test(upText)) { sawTree = true; continue; }
    if (SUBAGENT_TOOL_HEADER_RE.test(upText)) return sawTree;
    if (/^[●○⏺•]\s+/.test(upText)) break;
  }
  return false;
}

function findComposerBoundary(lines: readonly string[], harness?: string): number {
  const h = (harness ?? "").trim().toLowerCase();
  const minScan = Math.max(0, lines.length - 14);
  const isFooterOrBorder = (b: string): boolean =>
    COMPOSER_BORDER_LINE_RE.test(b) ||
    IDLE_COMPOSER_FOOTER_RE.test(b) ||
    AGY_NON_WORKING_FOOTER_RE.test(b) ||
    AGY_WORKING_FOOTER_RE.test(b) ||
    AGY_BG_TASK_FOOTER_RE.test(b) ||
    OMP_IDLE_STATUS_BAR_RE.test(b) ||
    /\b\d+%\s+(?:context\s+)?left\b/i.test(b);

  for (let i = lines.length - 1; i >= minScan; i -= 1) {
    const line = lines[i]!;
    if (
      (AGY_COMPOSER_PROMPT_LINE_RE.test(line) || IDLE_PROMPT_GLYPH_RE.test(line) || /^[❯›>▌](?:\s.*)?$/.test(line)) &&
      i > 0 && COMPOSER_BORDER_LINE_RE.test(lines[i - 1]!)
    ) {
      if (lines.slice(i + 1).some(isFooterOrBorder)) return i - 1;
    }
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

function parseAnnotatedLines(plain: string): Array<{ text: string; inCodeFence: boolean }> {
  const out: Array<{ text: string; inCodeFence: boolean }> = [];
  let inFence = false;
  for (const raw of plain.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^```/.test(trimmed)) { inFence = !inFence; continue; }
    const text = trimmed.replace(/[│┃║]/g, " ").trim();
    if (text) out.push({ text, inCodeFence: inFence });
  }
  return out;
}

function kindBaseLabel(kind: AgentErrorKind): string {
  return kind === "network" ? "网络连接异常" : kind === "auth" ? "登录/鉴权失效" : kind === "provider" ? "模型服务异常"
    : kind === "quota" ? "额度已耗尽" : kind === "rate_limit" ? "触发限流 (429)" : kind === "credits" ? "余额/积分不足" : "运行异常";
}

export function isQuotaOrRateLimitErrorKind(kind: AgentErrorKind): boolean {
  return kind === "quota" || kind === "rate_limit" || kind === "credits";
}
export function isSameScreenInlineError(prev: ScreenInlineError | ScreenInlineQuotaError | undefined, next: ScreenInlineError | ScreenInlineQuotaError): boolean {
  return Boolean(prev && prev.kind === next.kind && prev.statusNote === next.statusNote);
}
export function isSameScreenSwarmWarning(prev: ScreenSwarmWarning | undefined, next: ScreenSwarmWarning): boolean {
  return Boolean(prev && prev.failedCount === next.failedCount && prev.warningNote === next.warningNote);
}

/**
 * Channel A: Detects blocking inline runtime errors (`quota` / `rate_limit` / `credits` /
 * `network` / `auth` / `provider` / explicit `API Error` with `Error ID`) on the active reply tail.
 * Preserves 100% of anti-prose, anti-code-fence, anti-quote, anti-post-recovery, and anti-spinner guards.
 */
export function detectScreenInlineError(
  screen: string,
  opts?: { harness?: string },
): ScreenInlineError | null {
  if (!screen) return null;
  const quotaErr = detectScreenInlineQuotaError(screen, opts);
  if (quotaErr) return quotaErr;

  const plain = stripAnsi(screen);
  if (isSwarmSubscreen(plain) || TRANSCRIPT_CTRL_O_RE.test(plain)) return null;

  const nonEmpty = parseAnnotatedLines(plain);
  if (nonEmpty.length === 0) return null;
  const texts = nonEmpty.map((e) => e.text);
  if (
    texts.slice(0, 8).some((l) => TABBED_VIEWER_HEADER_RE.test(l)) &&
    !/shift\+tab\s+to\s+cycle/i.test(texts.slice(-4).join("\n"))
  ) {
    return null;
  }

  const boundaryIdx = findComposerBoundary(texts, opts?.harness);
  const belowBoundary = texts.slice(boundaryIdx);
  if (belowBoundary.some((l) => AGY_WORKING_FOOTER_RE.test(l))) return null;

  const replySlice = nonEmpty.slice(Math.max(0, boundaryIdx - SCAN_MAX_LINES), boundaryIdx);
  if (replySlice.length === 0) return null;

  if (replySlice.slice(-6).some((e) => ACTIVE_SPINNER_RE.test(e.text))) return null;

  let trailingProse = 0;
  for (let i = replySlice.length - 1; i >= 0; i -= 1) {
    const entry = replySlice[i]!;
    const line = entry.text;

    if (HELPER_SLASH_RE.test(line)) { trailingProse = 0; continue; }
    if (USER_TURN_RE.test(line) || POST_RECOVERY_ACTIVITY_RE.test(line)) break;

    if (!entry.inCodeFence && !CODE_OR_TEST_LINE_RE.test(line) && !isSubagentScopedLine(replySlice, i)) {
      const isJsonError = isStructuredJsonLine(line);
      const hasExplicitMarker = LEADING_ERROR_MARKER_RE.test(line) || isJsonError;
      const isAnchoredSystemLine = ANCHORED_SYSTEM_ERROR_SENTENCE_RE.test(line);
      const isBullet = MARKDOWN_BULLET_RE.test(line);

      if ((hasExplicitMarker || isAnchoredSystemLine) && !(isBullet && !hasExplicitMarker)) {
        for (const pat of GENERAL_ERROR_PATTERNS) {
          if (pat.requireExplicitMarker && !hasExplicitMarker) continue;
          const match = pat.re.exec(line);
          if (!match) continue;
          if (isEnclosedInQuotesOrCode(line, match.index, match[0].length, isJsonError)) continue;
          if (isInlineQuotaDiscussionOrSpecLine(line, match.index, match[0].length, hasExplicitMarker)) continue;

          const contextLines = replySlice
            .slice(i, Math.min(replySlice.length, i + 1 + CONTINUATION_LOOKAHEAD))
            .filter((e) => !e.inCodeFence)
            .map((e) => e.text);
          const errorIdMatch = ERROR_ID_RE.exec(contextLines.join(" "));
          const errorId = errorIdMatch?.[1]?.trim();

          const extractedJsonMsg = isJsonError ? extractJsonMessage(line) : undefined;
          const headlineSource = extractedJsonMsg ?? line.replace(/^[▲△⚠✕✖✗×■!]\s+/, "");
          const baseLabel = kindBaseLabel(pat.kind);
          const headline = clipInteractionPrompt(redactInlineQuotaText(headlineSource), STATUS_NOTE_MAX_CHARS) ?? baseLabel;
          const withErrorId =
            errorId && !headline.includes(errorId) ? `${headline} (Error ID: ${errorId})` : headline;
          const statusNote =
            clipInteractionPrompt(redactInlineQuotaText(`${baseLabel} · ${withErrorId}`), STATUS_NOTE_MAX_CHARS) ?? baseLabel;

          return {
            kind: pat.kind,
            statusNote,
            ...(errorId ? { errorId } : {}),
            headline,
          };
        }
      }
    }

    if (!CONTINUATION_LINE_RE.test(line)) {
      trailingProse += 1;
      if (trailingProse > MAX_TRAILING_PROSE_LINES) break;
    }
  }
  return null;
}

/**
 * Channel B: Detects non-blocking parallel Swarm member failures strictly below the composer
 * boundary (`● Swarm(...) [▲⚠] N members failed`). Never vetoed by `ctx · working`.
 */
export function detectScreenSwarmWarning(
  screen: string,
  opts?: { harness?: string },
): ScreenSwarmWarning | null {
  if (!screen) return null;
  const plain = stripAnsi(screen);
  if (isSwarmSubscreen(plain) || TRANSCRIPT_CTRL_O_RE.test(plain)) return null;

  const nonEmpty = parseAnnotatedLines(plain);
  if (nonEmpty.length === 0) return null;
  const texts = nonEmpty.map((e) => e.text);
  const boundaryIdx = findComposerBoundary(texts, opts?.harness);
  const belowBoundary = boundaryIdx < texts.length ? texts.slice(boundaryIdx) : texts.slice(-6);

  for (let i = 0; i < belowBoundary.length; i += 1) {
    const line = belowBoundary[i]!;
    const inlineMatch = SWARM_FOOTER_INLINE_FAIL_RE.exec(line);
    if (inlineMatch) {
      const failedCount = Number(inlineMatch[1]);
      if (Number.isFinite(failedCount) && failedCount > 0) {
        return { failedCount, warningNote: `Swarm 有 ${failedCount} 个子成员失败` };
      }
    }
    if (SWARM_FOOTER_HEAD_RE.test(line) && i + 1 < belowBoundary.length) {
      const nextMatch = SWARM_FOOTER_WRAPPED_FAIL_RE.exec(belowBoundary[i + 1]!);
      if (nextMatch) {
        const failedCount = Number(nextMatch[1]);
        if (Number.isFinite(failedCount) && failedCount > 0) {
          return { failedCount, warningNote: `Swarm 有 ${failedCount} 个子成员失败` };
        }
      }
    }
  }
  return null;
}

/** Builds a redacted Uniflo live tail fallback error when a root session emits `kind: "system", subtype: "error"`. */
export function buildUnifloSystemErrorFallback(
  ev: ConvEvent,
): { errorKind: AgentErrorKind; statusNote: string } | null {
  if (ev.kind !== "system") return null;
  const raw = typeof ev.text === "string" ? ev.text.trim() : "";
  if (ev.subtype !== "error" && ev.subtype !== "quota" && ev.subtype !== "rate_limit" && !raw) return null;
  const cleaned = redactInlineQuotaText(raw.replace(/^[▲△⚠✕✖✗×■!]\s+/, ""));
  const explicitKind: AgentErrorKind | undefined =
    ev.subtype === "quota" ? "quota" : ev.subtype === "rate_limit" ? "rate_limit" : undefined;
  const errorKind = classifyAgentErrorKind(cleaned, explicitKind);
  const baseLabel = kindBaseLabel(errorKind);
  const statusNote = cleaned
    ? (clipInteractionPrompt(`${baseLabel} · ${cleaned}`, STATUS_NOTE_MAX_CHARS) ?? baseLabel)
    : baseLabel;
  return { errorKind, statusNote };
}

/** Returns true when a Uniflo subagent session terminated with a failure `status_reason`. */
export function isFailedSubSession(s: { status?: string; status_reason?: string } | undefined): boolean {
  if (!s || s.status === "work") return false;
  const reason = typeof s.status_reason === "string" ? s.status_reason.trim() : "";
  if (!reason || BENIGN_STATUS_REASON_RE.test(reason)) return false;
  return FAILED_STATUS_REASON_RE.test(reason);
}

/** Merges Channel B screen Swarm warning with Uniflo subagent failure counts without altering `status`. */
export function applySwarmWarningOverlay<T extends { subagentsFailed?: number; warningNote?: string }>(
  agent: T,
  screenWarning: ScreenSwarmWarning | undefined,
): T {
  const failedCount = Math.max(agent.subagentsFailed ?? 0, screenWarning?.failedCount ?? 0);
  if (failedCount <= 0) return agent;
  const warningNote = screenWarning?.warningNote ?? agent.warningNote ?? `有 ${failedCount} 个子任务失败`;
  if (agent.subagentsFailed === failedCount && agent.warningNote === warningNote) return agent;
  return { ...agent, subagentsFailed: failedCount, warningNote };
}

/** Records a Channel B Swarm warning update into the per-agent map; returns true iff changed. */
export function syncScreenSwarmWarning(
  map: Map<string, ScreenSwarmWarning>,
  agentKey: string,
  warning: ScreenSwarmWarning | null,
): boolean {
  if (warning) {
    if (isSameScreenSwarmWarning(map.get(agentKey), warning)) return false;
    map.set(agentKey, warning);
    return true;
  }
  return map.delete(agentKey);
}

/** Prunes a batch of per-agent maps/sets against the live agent key set. */
export function pruneAgentKeyStores(
  liveKeys: ReadonlySet<string>,
  stores: ReadonlyArray<{ keys(): IterableIterator<string>; delete(key: string): boolean }>,
): void {
  for (const store of stores) {
    for (const k of [...store.keys()]) {
      if (!liveKeys.has(k)) store.delete(k);
    }
  }
}
