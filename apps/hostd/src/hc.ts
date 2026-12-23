import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  SHELL_HARNESSES,
  inferHarnessFromArgv,
  isKnownAgentHarness,
  normalizeStatus,
  parseTerminalChoices,
  type Agent,
  type AgentInteraction,
  type AgentStatus,
  type TerminalDisplay,
} from "@herdr-pocket/protocol";
import { base, cleanTitle, debounce, lineSplitter, run } from "./util.ts";
import { HcScreens, type PasteOptions, type ScreenLines, type ScreenSnapshot } from "./hcscreen.ts";
import { defaultHcBin, programName } from "./platform.ts";
import { ensureWorkspaceTrustForCommand } from "./codexTrust.ts";
import { interactiveAgentPtyArgv, launcherName, LAUNCHER_LABEL, matchesPty, observePty, ptyLauncher, returnedShell, RUNTIMES, waitingForAgent } from "./agentPty.ts";
import { buildZshTtyctlEnv, detectTuiToShellTransition, sanitizeReturnedShellPtyTermios } from "./ptyTermios.ts";

/** Subset of a herdr-core (`hc`) terminal object we rely on. */
export interface HcTerminal {
  address: string;
  argv?: string[];
  cwd?: string | null;
  state?: string; // live | finished
  keep?: boolean;
  die_with_parent?: boolean;
  rm?: boolean;
  exit_code?: number | null;
  finished_ms?: number | null;
  reason?: string | null;
  status?: { app?: string; state?: string; kind?: string | null; msg?: string } | null;
  status_ms?: number | null;
  title?: string | null;
  turn?: number;
  name?: string | null;
  labels?: Record<string, string>;
  parent?: string | null;
  pid?: number;
  foreground?: { argv?: string[]; name?: string | null; cwd?: string; pid?: number } | null;
  created_ms?: number;
  cols?: number;
  rows?: number;
}

const VIEWER_SUBSCREEN_TAIL_PATTERNS: readonly RegExp[] = [
  /\btab\s+switch\s+pane\b.*\besc\s+back\b/i,
  /\besc\b[^\n]{0,16}?\b(?:to\s+)?(?:go\s+back|back|close|exit|return)\b/i,
  /\besc\b[^\n]{0,24}?\b(?:back\s+to\s+|to\s+)?(?:board|swarm|roster|chat|overview)\b/i,
  /\b(?:↑\/↓|j\/k|pgup\/pgdn)\b[^\n]{0,40}\besc\b/i,
  /(?:按\s*|(?<![a-z0-9]))esc\s*(?:键)?\s*(?:返回|关闭|退出)/i,
];

const SWARM_NESTED_HEADER_RE =
  /^(?:Swarm\s+(?:board|roster|members|workers|panel|viewer)\b|Swarm\s*[›»>\/·—:-]\s*\S+|(?:Swarm\s+)?Worker\s*[:·›-]\s*[a-z0-9][a-z0-9_-]{0,23}\b|@[a-z0-9][a-z0-9_-]{0,23}\s*[·•|]\s*(?:working|waiting|idle|stopped|killed)\b)/i;

const SWARM_NESTED_TAIL_RE =
  /\besc\b[^\n]{0,24}?\b(?:back\s+to\s+|to\s+)?(?:board|swarm|roster)\b|\b(?:tab\s+switch|enter\s+(?:inspect|open|hide|view)|f\s+follow)\b[^\n]{0,60}\besc\b/i;

const MODAL_PICKER_TAIL_PATTERNS: readonly RegExp[] = [
  /\besc\b[^\n]{0,16}?\b(?:to\s+)?(?:cancel|dismiss)\b/i,
  /(?:按\s*|(?<![a-z0-9]))esc\s*(?:键)?\s*取消/i,
];

const INTERACTIVE_APPROVAL_RE =
  /\b(?:do you want to (?:proceed|continue|run|edit|create|delete|execute|allow)|would you like to|allow (?:once|always|execution|this tool)|allow tool execution|permission required|approve|reject|yes,?\s*(?:and\s+)?(?:proceed|allow|don't ask again)|press (?:a )?number to choose|chat about this|type your(?: own)? answer|enter to submit answer)\b|\[y\/n\]|\(y\/n\)|是否允许|允许执行|是否继续|按数字选择|输入.{0,8}回答|确认执行|授权确认/i;

const WORKING_INLINE_HINT_RE =
  /\(\s*(?:[^()]*[•·]\s*)?esc\s+(?:to\s+)?(?:cancel|interrupt)\s*\)\s*$|\(\s*按\s*esc\s*(?:键)?\s*(?:取消|中断)\s*\)\s*$/i;

const WORKING_SPINNER_PREFIX_RE = /^\s*[✢✶✳✻✽⠋-⣿•]/;

const PAGER_TAIL_RE =
  /^(?::|\(END\)|.*\s\(END\)|--More--(?:\s*\(\d+%\))?|lines \d+-\d+(?:\/\d+)?(?:\s*\(END\))?|.*\bpress\s+q\s+to\s+quit\b.*|.*\bq\s+(?:to\s+)?(?:quit|close|exit)\b.*\b(?:transcript|pager|manual)\b.*|\btranscript\b.*\bq\s+to\s+(?:quit|exit|return)\b.*)$/i;

const PAGER_PROCS = new Set(["less", "man", "more", "git-pager", "delta"]);
const TRANSCRIPT_CTRL_O_RE = /\bctrl\+o\s+to\s+(?:collapse|hide|exit|return)\b|\bshowing\s+detailed\s+transcript\b/i;
const TABBED_VIEWER_HEADER_RE = /(?:^|\s)(?:Settings\s+Status\s+(?:Config|Usage)|Status\s+Config\s+Usage)(?:\s|$)/i;

/**
 * Hard Veto: returns true when the visible terminal screen is waiting on a
 * human approval, permission decision, auth check, or question picker.
 */
export function isInteractiveApprovalOrQuestion(screen: string): boolean {
  const tail = stripTerminalAnsi(screen).split("\n").map((l) => l.trim()).filter(Boolean).slice(-14).join("\n");
  return INTERACTIVE_APPROVAL_RE.test(tail);
}

/**
 * True when the screen unambiguously displays Antigravity's main framed chat composer (`>` between
 * horizontal borders with a `ctx ·` / `alt+s board` footer), which must never be treated as a
 * dismissable Swarm overlay.
 */
function hasFramedAgyComposer(screen: string): boolean {
  const nonEmpty = stripTerminalAnsi(screen)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (nonEmpty.length < 3) return false;
  const tail16 = nonEmpty.slice(-16);
  const footer = tail16.slice(-4);
  const hasAgyFooter = footer.some(
    (l) =>
      AGY_NON_WORKING_FOOTER_RE.test(l) ||
      AGY_WORKING_FOOTER_RE.test(l) ||
      AGY_ARTIFACT_HINT_RE.test(l) ||
      /\balt\+s\s+board\b/i.test(l),
  );
  if (!hasAgyFooter) return false;
  for (let i = tail16.length - 1; i >= 1; i -= 1) {
    if (
      AGY_COMPOSER_PROMPT_LINE_RE.test(tail16[i]!) &&
      AGY_BORDER_LINE_RE.test(tail16[i - 1]!) &&
      i + 1 < tail16.length &&
      AGY_BORDER_LINE_RE.test(tail16[i + 1]!)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * True when Antigravity's `/swarm` board OR a drilled-in nested worker detail panel is open.
 * Strictly obeys Hard Veto for interactive approval/question prompts and active framed composers.
 */
export function isSwarmSubscreen(screen: string): boolean {
  if (!screen) return false;
  const plain = stripTerminalAnsi(screen);
  if (isInteractiveApprovalOrQuestion(plain)) return false;
  if (hasFramedAgyComposer(plain)) return false;
  if (/^Swarm board\b/im.test(plain)) return true;
  const lines = plain.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  if (lines.slice(0, 6).some((l) => SWARM_NESTED_HEADER_RE.test(l))) return true;
  return lines.slice(-6).some((l) => !WORKING_INLINE_HINT_RE.test(l) && SWARM_NESTED_TAIL_RE.test(l));
}

/**
 * True when a full-screen interactive viewer/overlay (e.g. `/swarm board`,
 * nested Swarm worker detail panels, `/status`, `/usage` viewers) is open and captures input even
 * while the agent is `"working"`. Explicitly never matches `"esc to interrupt"` or `"esc to cancel"`.
 */
export function isViewerSubscreen(screen: string): boolean {
  const plain = stripTerminalAnsi(screen);
  if (isInteractiveApprovalOrQuestion(plain)) return false;
  if (hasFramedAgyComposer(plain)) return false;
  if (isSwarmSubscreen(plain)) return true;
  const lines = plain.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.slice(0, 8).some((l) => TABBED_VIEWER_HEADER_RE.test(l)) && !/shift\+tab\s+to\s+cycle/i.test(lines.slice(-4).join("\n"))) {
    return true;
  }
  const tail = lines.slice(-6);
  if (tail.some((l) => TRANSCRIPT_CTRL_O_RE.test(l)) || lines.slice(0, 4).some((l) => TRANSCRIPT_CTRL_O_RE.test(l))) return true;
  return tail.some((l) => !WORKING_INLINE_HINT_RE.test(l) && VIEWER_SUBSCREEN_TAIL_PATTERNS.some((re) => re.test(l)));
}

/**
 * True when the screen shows a viewer sub-screen or modal picker footer
 * ("Esc to cancel", "Enter to confirm · Esc to exit"…), i.e. typed text would go into the panel.
 */
export function endsInPanel(screen: string): boolean {
  const plain = stripTerminalAnsi(screen);
  if (isViewerSubscreen(plain)) return true;
  const tail = plain.split("\n").map((l) => l.trim()).filter(Boolean).slice(-6);
  return tail.some((l) => {
    if (WORKING_INLINE_HINT_RE.test(l) || WORKING_SPINNER_PREFIX_RE.test(l)) return false;
    return MODAL_PICKER_TAIL_PATTERNS.some((re) => re.test(l));
  });
}

export interface SubscreenDetection {
  kind: "viewer" | "pager";
  dismissKey: "\x1b" | "q";
  dismissAlias: "esc" | "q";
  reason: string;
}

const ACTIVE_INPUT_PROMPT_RE = /^(?:[❯›>](?:\s|$).*|.*\bshift\+tab\s+to\s+cycle\b.*|.*\?\s+for\s+shortcuts\b.*)$/i;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

function stripTerminalAnsi(screen: string): string {
  return screen
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESCAPE_RE, "");
}
const AGY_REVIEW_STATUS_RE = /\bctx\s*·\s*reviewing\b/i;
const AGY_NON_WORKING_FOOTER_RE = /\bctx\s*·\s*(?:idle|done|reviewing)\b/i;
const AGY_WORKING_FOOTER_RE = /\bctx\s*·\s*workin/i;
const AGY_ARTIFACT_HINT_RE = /\b\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b/i;
const AGY_BG_TASK_FOOTER_RE =
  /^[●⏺•]\s+(?:Swarm\(|Agent\(|\[[0-2]?\d:\d{2}(?::\d{2})?\]\s+\S)|\balt\+s\s+board\b|\balt\+x\s+dismiss\b/i;
const AGY_IDLE_PROMPT_LINE_RE = /^>\s*$/;
const AGY_COMPOSER_PROMPT_LINE_RE = /^>(?:\s.*)?$/;
const AGY_BORDER_LINE_RE = /^[─━═┄┈-]{8,}$/;
const AGY_ACTIVE_SPINNER_RE =
  /^[⣾⣽⣻⢿⡿⣟⣯⣷⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✢✶✳✻✽]\s+\S|^[●⏺•]\s+Running\b|\(\s*(?:[^()]*[•·]\s*)?esc\s+(?:to\s+)?(?:cancel|interrupt)\s*\)/i;
const AGY_MODAL_APPROVAL_RE =
  /\b(?:do you want to (?:proceed|continue|run|edit|create|delete|execute|allow)|would you like to|allow (?:once|always|execution|this tool|this command)|allow tool execution|permission required|approve\s+plan\?|proceed\?|yes,?\s*(?:and\s+)?(?:proceed|allow|don't ask again)|press (?:a )?number to choose|press enter to (?:approve|proceed|confirm|submit)|enter to (?:select|confirm|submit)|space to toggle|use arrow keys|chat about this|type your(?: own)? answer|submit answers?|trust (?:this|the) (?:folder|directory|workspace|files)|do you trust|question \d+\s*(?:of|\/)\s*\d+|esc\s+(?:to\s+)?(?:cancel|reject|decline|dismiss))\b|\[y\/n\]|\(y\/n\)|↑\/↓|是否允许|允许执行|是否继续|按数字选择|输入.{0,8}回答|确认执行|授权确认|信任(?:此|该)?(?:目录|文件夹|工作区)/i;
const INTERACTIVE_PROMPT_TAIL_RE =
  /\b(?:do you want to (?:proceed|continue|run|edit|create|delete|execute|allow)|allow (?:once|always|execution|this tool|this command)|allow tool execution|permission required|approve\s+(?:plan|this|changes|execution|command)\??|yes,?\s*(?:and\s+)?(?:proceed|allow|don't ask again)|press (?:a )?number to choose|press enter to (?:approve|proceed|confirm|submit)|enter to (?:select|confirm|submit|submit answer)|space to toggle|type your(?: own)? answer|submit answers?|trust (?:this|the) (?:folder|directory|workspace|files)|do you trust)\b|\[\s*y\s*\/\s*n\s*\]|\(\s*y\s*\/\s*n\s*\)|\[\s*yes\s*\/\s*no\s*\]|\(\s*yes\s*\/\s*no\s*\)|是否允许|允许执行|是否继续\s*[?？(（\[]|按数字选择|输入.{0,8}回答|确认执行|授权确认|信任(?:此|该)?(?:目录|文件夹|工作区)/i;
const QUESTION_TAIL_KIND_RE =
  /\b(?:press (?:a )?number to choose|type your(?: own)? answer|enter to submit answer|submit answers?|space to toggle)\b|按数字选择|输入.{0,8}回答/i;
const PERMISSION_MENU_PROMPT_RE =
  /\b(?:do you want to (?:proceed|continue|run|edit|create|delete|execute|allow|make(?:\s+this\s+edit)?|apply|overwrite|write)|would you like to (?:proceed|continue|run|edit|create|delete|execute|allow|make|apply|overwrite|write)|run the following command|allow (?:once|always|execution|this tool|this command|[^?\n]{0,40}\bto run)|allow tool execution|permission required|approve\s+(?:plan|this|changes|execution|command)\??|trust (?:this|the) (?:folder|directory|workspace|files)|do you trust)\b|是否允许|允许执行|确认执行|授权确认|信任(?:此|该)?(?:目录|文件夹|工作区)/i;
const OPEN_WH_QUESTION_RE = /^\s*[?？☐◆●•▸▶\s]*(?:which|what|where|when|who|how)\b/i;
const PERMISSION_CHOICE_LABEL_RE =
  /\b(?:yes,?\s*(?:and\s+)?(?:allow|don't ask|proceed)|allow\s+(?:once|always|this|execution)|approve\s+(?:once|always|plan|this)|trust\s+(?:this\s+|the\s+|parent\s+|current\s+)?(?:folder|directory|workspace|files)(?:\s+only)?)\b|允许(?:一次|本次|始终)|始终允许|授权|信任(?:此|该|当前|父)?(?:目录|文件夹|工作区)/i;
const MENU_CHROME_LINE_RE =
  /^(?:[─━═┄┈\-_=│┃┌┐└┘├┤┬┴┼╭╮╰╯\s]+|question\s+\d+\s*(?:of|\/)\s*\d+)$/i;
const MENU_HINT_LINE_RE =
  /\b(?:enter\s+to\s+(?:select|confirm|submit)|esc\s+to\s+(?:cancel|dismiss|reject|back)|use\s+arrow|space\s+to\s+toggle|tab\s+to\s+|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts)\b|↑\/↓|←\/→/i;
const AUTH_MODAL_RE =
  /\b(?:please\s+(?:log\s*in|sign\s*in|authenticate)|(?:login|sign[- ]?in|authentication|re-?authentication)\s+required|sign\s+in\s+(?:with|to)\b|log\s+in\s+(?:with|to)\b|waiting\s+for\s+(?:browser\s+)?(?:auth|authentication|login|sign[- ]?in)|authorize\s+in\s+(?:your\s+)?browser|open\s+(?:this|the)\s+url\s+to\s+(?:auth|authenticate|log\s*in|sign\s*in)|(?:enter|paste|provide)\s+(?:your\s+|the\s+)?(?:api\s*key|auth(?:entication)?\s+code|verification\s+code|device\s+code|access\s+token|one-time\s+code)|device\s+code\s*[:：]|verification\s+code\s*[:：]|oauth\s+(?:login|flow|authorization|callback|token\s+expired)|session\s+expired\b.*(?:log\s*in|sign\s*in|auth))\b|请(?:先)?登录|登录以继续|扫码登录|授权登录|等待浏览器(?:授权|登录)|请输入\s*(?:API\s*Key|验证码|授权码)|需要重新(?:登录|认证)/i;
const IDLE_PROMPT_GLYPH_RE = /^[❯›>▌]\s*$/;
const COMPOSER_BORDER_LINE_RE = /^[╭╰┌└─━═┄┈-][─━═┄┈-]{6,}[╮╯┐┘─━═┄┈-]?$/;
const QUESTION_HEADER_LINE_RE = /^[?？☐]\s+\S/;
const IDLE_COMPOSER_FOOTER_RE =
  /\b(?:shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts|for\s+shortcuts|context\s+left|bypass\s+permissions\s+on|plan\s+mode\s+on|accept\s+edits\s+on|auto-?accept\s+edits)\b|\b\d+(?:\.\d+)?%\s*(?:ctx|context|\/\s*\d+[kKmM]?)\b|\bctx\s*·\s*(?:idle|done|reviewing)\b|\b\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b|[·•|]\s*(?:idle|done|reviewing)\b/i;

function parseFiniteSeen(labels?: Record<string, unknown>): number | null {
  const raw = labels?.["herdr.seen"];
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function clipInteractionPrompt(raw: string, max = 160): string | undefined {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : clean;
}

function hasComposerBelow(afterLines: readonly string[]): boolean {
  for (let i = 0; i < afterLines.length; i += 1) {
    const line = afterLines[i]!;
    if (IDLE_PROMPT_GLYPH_RE.test(line)) return true;
    if (/^▌\s+\S/.test(line)) return true;
    if (/^[❯›>]\s+\S/.test(line)) {
      const below = afterLines.slice(i + 1);
      if (below.some((b) => IDLE_COMPOSER_FOOTER_RE.test(b) || AGY_NON_WORKING_FOOTER_RE.test(b))) {
        return true;
      }
      if (
        i > 0 &&
        COMPOSER_BORDER_LINE_RE.test(afterLines[i - 1]!) &&
        below.some((b) => COMPOSER_BORDER_LINE_RE.test(b))
      ) {
        return true;
      }
    }
  }
  return false;
}

function extractMenuPrompt(lines: readonly string[], firstChoiceIdx: number): string | undefined {
  let questionFallback: string | undefined;
  let plainFallback: string | undefined;
  let commandFallback: string | undefined;
  const start = Math.max(0, firstChoiceIdx - 14);
  for (let i = firstChoiceIdx - 1; i >= start; i -= 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (/^[┌╭]/.test(line)) break;
    if (MENU_CHROME_LINE_RE.test(line) || MENU_HINT_LINE_RE.test(line)) continue;
    if (/^[?？]\s+\S/.test(line)) {
      return clipInteractionPrompt(line.replace(/^[?？]\s+/, ""));
    }
    const cleaned = line.replace(/^[☐◆●•▸▶]\s+/, "").trim();
    if (!cleaned) continue;
    if (
      !questionFallback &&
      (PERMISSION_MENU_PROMPT_RE.test(cleaned) || AUTH_MODAL_RE.test(cleaned) || /[?？]\s*$/.test(cleaned))
    ) {
      questionFallback = cleaned;
    } else if (/^\$\s+\S/.test(cleaned)) {
      if (!commandFallback) commandFallback = cleaned;
    } else if (!plainFallback) {
      plainFallback = cleaned;
    }
  }
  const chosen = questionFallback ?? plainFallback ?? commandFallback;
  return chosen ? clipInteractionPrompt(chosen) : undefined;
}

/** Structured inline quota / rate-limit / credit exhaustion error detected on a live terminal screen. */
export interface ScreenInlineQuotaError {
  kind: "quota" | "rate_limit" | "credits";
  /** Concise sanitized status note (including extracted reset window when present, zero emails/tokens). */
  statusNote: string;
  /** Extracted reset window text, e.g. `"Dec 25 at 11:25 AM"` or `"3pm (Asia/Shanghai)"`. */
  resetText?: string;
  /** Normalized provider or subscription tier hint if present on screen. */
  providerHint?: string;
  /** Redacted single-line error headline. */
  headline: string;
}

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
    re: /\b(?:you(?:'ve| have)\s+reached\s+your\s+[^.\n]{0,48}?(?:quota|usage)\s+limit|google\s+ai\s+(?:ultra|pro)\s+quota\s+limit|you(?:'ve| have)\s+hit\s+your\s+(?:[\w-]+\s+)?limit|you(?:'re| are)\s+out\s+of\s+extra\s+usage|out\s+of\s+extra\s+usage|(?:weekly|daily|5-?hour|hourly|claude|codex|third[\s_-]?party|3p)\s+(?:(?:third[\s_-]?party|3p)\s+)?(?:usage\s+)?limit\s+reached|you(?:'ve| have)\s+hit\s+your\s+usage\s+limit|usage\s+limit\s+reached|exceeded\s+your\s+current\s+quota|quota\s+exceeded(?!\s+(?:responses?|errors?|exceptions?|messages?|events?|cases?|scenarios?|handling|handler|status|codes?|logs?|metrics?|alerts?)\b)(?:\s+for\s+quota\s+metric)?|exhausted\s+your\s+capacity(?:\s+on\s+this\s+model)?|resource_exhausted|insufficient_quota|billing_hard_limit_reached|quota\s+exhausted|daily\s+quota\s+limit)\b|额度已?(?:耗尽|用尽|达到上限|超限)|配额已?(?:耗尽|用尽|超限)/i,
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
const INLINE_QUOTA_DISCUSSION_PROSE_RE =
  /(?:检测|修复|测试|回归|单测|用例|断言|示例|文档|排查|根因|拦截|误判|复现|时服务端|时服务器|时接口|时客户端|会返回\s*429|返回\s*429|状态码\s*429|表示|意味着|意思是|指的是|通常|一般会|建议(?:增加|使用|加入|加上|采用|实现|做)|指数退避|退避重试|限流策略|重试策略|降级策略|如何处理|怎么处理|避免触发|防止触发|例如|比如|举例|说明|当.{0,12}(?:超限|耗尽|限流|频繁)时|如果.{0,12}(?:超限|耗尽|限流|频繁)|\b(?:detect|detector|test|assert|fixture|mock|regex|regexp|repro|regression|handling|guard|parse|means|indicates|represents|signifies|refers\s+to|occurs\s+when|happens\s+when|is\s+used\s+(?:for|to)|is\s+returned\s+(?:when|if|by)|is\s+a\s+standard|responses?\s+(?:should|can|will|may|must)|errors?\s+(?:should|can|will|may|must)|should\s+(?:trigger|retry|handle|use|return|implement|backoff|fall\s*back)|recommend(?:ed|s)?|exponential\s+backoff|backoff\s+retry|retry\s+strategy|how\s+to\s+handle|for\s+example|e\.g\.|such\s+as|when\s+(?:a|the)\s+(?:client|server|user|api)|client\s+sent\s+too\s+many|(?:server|api)\s+returns?|status\s+code\s+429|in\s+general|typically|usually|best\s+practice|for\s+rate\s+limiting)\b)/i;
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
          if (!hasExplicitErrorMarker && INLINE_QUOTA_DISCUSSION_PROSE_RE.test(line)) continue;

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
              const quotaPat = INLINE_QUOTA_ERROR_PATTERNS[0]!;
              const upMatch = quotaPat.re.exec(upEntry.text);
              if (
                upMatch &&
                !isMatchEnclosedInQuotesOrCode(upEntry.text, upMatch.index, upMatch[0].length, {
                  allowDoubleQuotes: upIsJsonError,
                })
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

/**
 * Positive cross-harness interactive prompt detector (`question` choice menus, `auth` modals,
 * and `[y/n]` / approval prompts). Strictly rejects historical prompts when an active chat
 * composer prompt renders below them, as well as viewer subscreens (`/status`, `Swarm board`).
 */
export function detectScreenInteraction(
  screen: string,
  opts?: { harness?: string; rawStatusKind?: Agent["statusKind"] },
): AgentInteraction | null {
  if (!screen) return null;
  // Never misclassify an inline quota/rate-limit/credits exhaustion banner (with billing/credits URL)
  // as an auth modal or y/n permission dialog.
  if (detectScreenInlineQuotaError(screen, opts)) return null;
  const plain = stripTerminalAnsi(screen);
  const cleanLines = plain.split("\n").map((l) => l.trimEnd());
  const nonEmpty = cleanLines.map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return null;

  // Never misclassify non-input viewer/transcript subscreens as interactive Ask prompts.
  if (isSwarmSubscreen(plain) || TRANSCRIPT_CTRL_O_RE.test(plain)) return null;
  if (
    nonEmpty.slice(0, 8).some((l) => TABBED_VIEWER_HEADER_RE.test(l)) &&
    !/shift\+tab\s+to\s+cycle/i.test(nonEmpty.slice(-4).join("\n"))
  ) {
    return null;
  }

  const tail = nonEmpty
    .map((l) => l.replace(/[│┃║]/g, " ").trim())
    .filter(Boolean)
    .slice(-36);

  // Priority 1: Structured selectable choices menu (numbered cursor, radio/checkbox, or arrow under `? `).
  const choices = parseTerminalChoices(cleanLines);
  if (choices.length >= 2) {
    let cIdx = choices.length - 1;
    let lastChoiceIdx = -1;
    let firstChoiceIdx = -1;
    for (let i = tail.length - 1; i >= 0 && cIdx >= 0; i -= 1) {
      if (tail[i]!.includes(choices[cIdx]!.label)) {
        if (lastChoiceIdx < 0) lastChoiceIdx = i;
        firstChoiceIdx = i;
        cIdx -= 1;
      }
    }
    const afterChoices = lastChoiceIdx >= 0 ? tail.slice(lastChoiceIdx + 1) : [];
    if (!hasComposerBelow(afterChoices)) {
      const prompt = firstChoiceIdx > 0 ? extractMenuPrompt(tail, firstChoiceIdx) : undefined;
      const aboveLines = firstChoiceIdx > 0 ? tail.slice(Math.max(0, firstChoiceIdx - 14), firstChoiceIdx) : [];
      const aboveText = aboveLines.join("\n");
      const aboveMatchesPermission = aboveLines.some(
        (line) => !OPEN_WH_QUESTION_RE.test(line) && PERMISSION_MENU_PROMPT_RE.test(line),
      );
      const choicesText = choices.map((c) => c.label).join("\n");
      const multiSelect = choices.some((c) => c.checked !== undefined);
      const kind: AgentInteraction["kind"] =
        opts?.rawStatusKind === "auth" || (aboveText && AUTH_MODAL_RE.test(aboveText))
          ? "auth"
          : opts?.rawStatusKind === "permission" ||
              aboveMatchesPermission ||
              (choicesText && PERMISSION_CHOICE_LABEL_RE.test(choicesText))
            ? "permission"
            : "question";
      return {
        kind,
        ...(prompt ? { prompt } : {}),
        choices,
        multiSelect,
        source: "terminal",
      };
    }
  }

  // Priority 2: Auth / OAuth / API-key gate modal.
  const authTailStart = Math.max(0, tail.length - 10);
  let authMatchIdx = -1;
  for (let i = tail.length - 1; i >= authTailStart; i -= 1) {
    if (AUTH_MODAL_RE.test(tail[i]!)) {
      authMatchIdx = i;
      break;
    }
  }
  if (authMatchIdx >= 0) {
    const afterAuth = tail.slice(authMatchIdx + 1);
    if (
      !hasComposerBelow(afterAuth) &&
      !afterAuth.some((l) => AGY_ACTIVE_SPINNER_RE.test(l) || WORKING_INLINE_HINT_RE.test(l))
    ) {
      const prompt = clipInteractionPrompt(tail[authMatchIdx]!);
      return {
        kind: "auth",
        ...(prompt ? { prompt } : {}),
        source: "terminal",
      };
    }
  }

  // Priority 3: Interactive approval / `[y/n]` / question prompt without a numbered choice list.
  const promptTailStart = Math.max(0, tail.length - 8);
  let promptMatchIdx = -1;
  for (let i = tail.length - 1; i >= promptTailStart; i -= 1) {
    if (INTERACTIVE_PROMPT_TAIL_RE.test(tail[i]!)) {
      promptMatchIdx = i;
      break;
    }
  }
  if (promptMatchIdx >= 0) {
    const matchedLine = tail[promptMatchIdx]!;
    const fromMatch = tail.slice(promptMatchIdx);
    const afterMatch = tail.slice(promptMatchIdx + 1);
    if (
      !hasComposerBelow(afterMatch) &&
      !fromMatch.some((l) => AGY_ACTIVE_SPINNER_RE.test(l) || WORKING_INLINE_HINT_RE.test(l) || AGY_WORKING_FOOTER_RE.test(l))
    ) {
      const isQuestion = opts?.rawStatusKind === "question" || QUESTION_TAIL_KIND_RE.test(matchedLine);
      const prompt = clipInteractionPrompt(matchedLine);
      return {
        kind: isQuestion ? "question" : "permission",
        ...(prompt ? { prompt } : {}),
        source: "terminal",
      };
    }
  }

  return null;
}

/**
 * True when the live terminal screen unambiguously displays an empty idle chat composer
 * with no active spinner above it (used to expire structured tool-call Ask fallbacks promptly).
 */
export function hasIdleComposerScreen(screen: string, harness: string): boolean {
  if (!screen) return false;
  const nonEmpty = stripTerminalAnsi(screen)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (nonEmpty.length === 0) return false;
  const tail24 = nonEmpty.slice(-24);
  const h = harness.toLowerCase();
  let promptIdx = -1;
  if (h === "antigravity") {
    for (let i = tail24.length - 1; i >= 1; i -= 1) {
      if (
        AGY_IDLE_PROMPT_LINE_RE.test(tail24[i]!) &&
        AGY_BORDER_LINE_RE.test(tail24[i - 1]!) &&
        i + 1 < tail24.length &&
        AGY_BORDER_LINE_RE.test(tail24[i + 1]!)
      ) {
        promptIdx = i;
        break;
      }
    }
    if (promptIdx < 1) return false;
    const belowComposer = tail24.slice(promptIdx + 2);
    if (belowComposer.some((l) => AGY_WORKING_FOOTER_RE.test(l))) return false;
    if (
      !belowComposer.some(
        (l) => AGY_NON_WORKING_FOOTER_RE.test(l) || AGY_ARTIFACT_HINT_RE.test(l) || AGY_BG_TASK_FOOTER_RE.test(l),
      )
    ) {
      return false;
    }
  } else {
    const minPromptIdx = Math.max(0, tail24.length - 8);
    for (let i = tail24.length - 1; i >= minPromptIdx; i -= 1) {
      if (IDLE_PROMPT_GLYPH_RE.test(tail24[i]!)) {
        promptIdx = i;
        break;
      }
    }
    if (promptIdx < 0) return false;
    const belowPrompt = tail24.slice(promptIdx + 1);
    if (belowPrompt.length === 0) return false;
    if (belowPrompt.some((l) => WORKING_INLINE_HINT_RE.test(l) || AGY_WORKING_FOOTER_RE.test(l))) return false;
    if (!belowPrompt.some((l) => IDLE_COMPOSER_FOOTER_RE.test(l))) return false;
  }
  const aboveEnd = promptIdx > 0 && AGY_BORDER_LINE_RE.test(tail24[promptIdx - 1]!) ? promptIdx - 1 : promptIdx;
  const aboveLines = tail24.slice(Math.max(0, aboveEnd - 12), aboveEnd);
  return !aboveLines.some((l) => AGY_ACTIVE_SPINNER_RE.test(l));
}

/**
 * Resolves the finished status (`"done"` vs `"idle"`) when demoting a terminal whose raw `hc`
 * `working` or `blocked` state was verified against its live screen to be idle/finished.
 * Returns `"idle"` when `turn` is missing or `<= 0` (fresh terminal before any completed turn,
 * which `agent.seen` cannot mark), and `"done"` only when `turn > 0` and `herdr.seen < turn`.
 */
export function demotedFinishedStatus(rawTerm: HcTerminal | undefined): "done" | "idle" {
  if (typeof rawTerm?.turn !== "number" || !Number.isFinite(rawTerm.turn) || rawTerm.turn <= 0) {
    return "idle";
  }
  const seen = parseFiniteSeen(rawTerm.labels);
  return seen !== null && seen >= rawTerm.turn ? "idle" : "done";
}

/**
 * True when an agent's raw `hc` status matches the Antigravity `· reviewing` false-block
 * signature (`antigravity` + `blocked` + `permission` + `"Approve plan"`), which needs
 * live terminal screen verification before alerting the user.
 */
export function isAntigravityReviewBlockCandidate(opts: {
  harness: string;
  status: AgentStatus;
  statusKind?: Agent["statusKind"];
  statusNote?: string;
}): boolean {
  if (opts.status !== "blocked") return false;
  if (opts.harness.toLowerCase() !== "antigravity") return false;
  if (opts.statusKind && opts.statusKind !== "permission") return false;
  return (opts.statusNote ?? "").trim().toLowerCase() === "approve plan";
}

/**
 * `hc` 0.1.x can keep reporting Antigravity (`agy`) as `status: "working"` indefinitely
 * whenever background commands (`● [HH:MM:SS] ... running`) or Swarm workers
 * (`● Agent(worker: ...) Working`) appear in the footer below `>`, even though Antigravity's
 * own status bar says `· idle` / `· done` / `· reviewing` and no turn spinner is active.
 * Returns true ONLY when the live screen unambiguously shows a non-working footer + framed
 * composer prompt (`>`) with zero active spinner / foreground `Running` line above it.
 */
export function isFalseAntigravityWorkingState(opts: {
  harness: string;
  status: AgentStatus;
  screen: string;
}): boolean {
  if (opts.status !== "working") return false;
  if (opts.harness.toLowerCase() !== "antigravity") return false;

  const nonEmpty = stripTerminalAnsi(opts.screen)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (nonEmpty.length === 0) return false;

  const tail24 = nonEmpty.slice(-24);
  let promptIdx = -1;
  for (let i = tail24.length - 1; i >= 1; i -= 1) {
    if (
      AGY_COMPOSER_PROMPT_LINE_RE.test(tail24[i]!) &&
      AGY_BORDER_LINE_RE.test(tail24[i - 1]!) &&
      i + 1 < tail24.length &&
      AGY_BORDER_LINE_RE.test(tail24[i + 1]!)
    ) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx < 1) return false;

  // Inspect ALL lines rendered below the framed composer (background Swarm/command rows can push
  // `ctx · idle` below the bottom 3 lines or off the viewport entirely).
  const belowComposer = tail24.slice(promptIdx + 2);
  if (belowComposer.some((l) => AGY_WORKING_FOOTER_RE.test(l))) return false;
  if (
    !belowComposer.some(
      (l) => AGY_NON_WORKING_FOOTER_RE.test(l) || AGY_ARTIFACT_HINT_RE.test(l) || AGY_BG_TASK_FOOTER_RE.test(l),
    )
  ) {
    return false;
  }

  // Hard veto: never demote if a foreground spinner, `● Running`, or interrupt hint is visible above the composer.
  const aboveComposer = tail24.slice(Math.max(0, promptIdx - 12), promptIdx - 1);
  if (aboveComposer.some((l) => AGY_ACTIVE_SPINNER_RE.test(l))) return false;
  if (detectScreenInteraction(opts.screen, { harness: opts.harness })) return false;

  return true;
}

const OMP_ACTIVE_SPINNER_OR_TIMER_RE =
  /[\u2800-\u28FF\u25D0-\u25D3\u238B]|\besc\s+to\s+(?:interrupt|cancel|abort|stop)\b|\b\d+(?:\.\d+)?\s*[dhms]\s*>/i;
const OMP_IDLE_STATUS_BAR_RE = /^(?:π|pi)\s*(?:>|[·•|])/i;
const OMP_COMPOSER_FRAME_RE = /(?:[╰└]─{4,}|^─{12,}$|^│\s*(?:[>›❯](?:\s|$)|$)|^[>›❯](?:\s|$))/;
const GENERIC_ACTIVE_WORK_RE =
  /[\u2800-\u28FF\u25D0-\u25D3\u238B]|^[✢✶✳✻✽]\s+\S|^[●⏺•]\s+Running\b|\besc\s+to\s+(?:interrupt|cancel|abort|stop)\b/i;

export function isFalseWorkingCandidateHarness(harness: string): boolean {
  const h = harness.trim().toLowerCase();
  if (!h || h === "terminal" || SHELL_HARNESSES.has(h)) return false;
  return h === "antigravity" || h === "omp" || h === "pi" || isKnownAgentHarness(h);
}

/**
 * `hc` can keep reporting idle OMP / Pi terminals as `status: "working"` after a turn finishes
 * (or while a background title/status line lingers), blocking ChatUI model switches with
 * `bad_request`. Returns true ONLY when the live screen unambiguously shows OMP/Pi's idle
 * `π >` status bar + composer frame with zero active spinner, elapsed timer, interrupt hint,
 * or interactive modal.
 */
export function isFalseOmpWorkingState(opts: {
  harness: string;
  status: AgentStatus;
  screen: string;
}): boolean {
  if (opts.status !== "working") return false;
  const h = opts.harness.toLowerCase();
  if (h !== "omp" && h !== "pi") return false;

  const nonEmpty = stripTerminalAnsi(opts.screen)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (nonEmpty.length === 0) return false;

  const tail24 = nonEmpty.slice(-24);
  const footerLines = tail24.slice(-6);
  if (!footerLines.some((l) => OMP_IDLE_STATUS_BAR_RE.test(l))) return false;
  if (!tail24.slice(-10).some((l) => OMP_COMPOSER_FRAME_RE.test(l))) return false;

  // Hard veto: any spinner glyph, interrupt hint, elapsed turn timer, or interactive prompt means genuinely active.
  if (tail24.some((l) => OMP_ACTIVE_SPINNER_OR_TIMER_RE.test(l))) return false;
  if (detectScreenInteraction(opts.screen, { harness: opts.harness })) return false;

  return true;
}

/**
 * Strict cross-harness false-working recovery for non-Antigravity/non-OMP agent CLIs
 * (`claude-code`, `codex`, `gemini`, `kimi`, `workbuddy`, `codebuddy`, `opencode`, etc.).
 * Returns true ONLY when the live screen shows an unambiguous empty idle composer with recognized
 * idle footer and passes all active-spinner / interactive-prompt hard vetoes.
 */
export function isFalseGenericAgentWorkingState(opts: {
  harness: string;
  status: AgentStatus;
  screen: string;
}): boolean {
  if (opts.status !== "working") return false;
  const h = opts.harness.trim().toLowerCase();
  if (!isFalseWorkingCandidateHarness(h) || h === "antigravity" || h === "omp" || h === "pi") {
    return false;
  }
  if (!hasIdleComposerScreen(opts.screen, opts.harness)) return false;
  const tail24 = stripTerminalAnsi(opts.screen)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-24);
  if (tail24.some((l) => GENERIC_ACTIVE_WORK_RE.test(l) || WORKING_INLINE_HINT_RE.test(l))) {
    return false;
  }
  if (detectScreenInteraction(opts.screen, { harness: opts.harness })) return false;
  return true;
}

export function isFalseWorkingState(opts: {
  harness: string;
  status: AgentStatus;
  screen: string;
}): boolean {
  const h = opts.harness.trim().toLowerCase();
  if (h === "antigravity") return isFalseAntigravityWorkingState(opts);
  if (h === "omp" || h === "pi") return isFalseOmpWorkingState(opts);
  return isFalseGenericAgentWorkingState(opts);
}

/**
 * `hc` 0.1.x can misclassify Antigravity's footer status `· reviewing` (left on screen after
 * an artifact was produced earlier in the session) as `blocked / permission / "Approve plan"`.
 * Returns true ONLY when the live screen unambiguously shows an idle composer (`>` inside
 * horizontal rules) + `· reviewing` / `/artifact to review` footer with NO interactive
 * approval dialog, NO question prompt, and NO selectable terminal choice menu.
 */
export function isFalseAntigravityReviewBlock(opts: {
  harness: string;
  status: AgentStatus;
  statusKind?: Agent["statusKind"];
  statusNote?: string;
  screen: string;
}): boolean {
  if (!isAntigravityReviewBlockCandidate(opts)) return false;

  const rawLines = stripTerminalAnsi(opts.screen).split("\n").map((l) => l.trimEnd());
  const nonEmpty = rawLines.map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;

  const tail16 = nonEmpty.slice(-16);
  const hasReviewFooter =
    tail16.some((l) => AGY_REVIEW_STATUS_RE.test(l)) ||
    tail16.some((l) => AGY_ARTIFACT_HINT_RE.test(l));
  if (!hasReviewFooter) return false;

  let promptIdx = -1;
  for (let i = tail16.length - 1; i >= 0; i -= 1) {
    if (AGY_IDLE_PROMPT_LINE_RE.test(tail16[i]!)) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx <= 0 || promptIdx + 1 >= tail16.length) return false;

  const hasUpperRule = AGY_BORDER_LINE_RE.test(tail16[promptIdx - 1]!);
  const hasLowerRule = AGY_BORDER_LINE_RE.test(tail16[promptIdx + 1]!);
  if (!hasUpperRule || !hasLowerRule) return false;

  // Hard vetoes: never demote if a real interactive menu or approval prompt is on screen.
  if (parseTerminalChoices(rawLines).length > 0) return false;
  if (isInteractiveApprovalOrQuestion(tail16.slice(promptIdx - 1).join("\n"))) return false;
  const aboveComposer = tail16.slice(Math.max(0, promptIdx - 4), promptIdx - 1).join("\n");
  if (aboveComposer && AGY_MODAL_APPROVAL_RE.test(aboveComposer)) return false;

  return true;
}

/**
 * True when a non-shell agent's raw `hc` status is a non-error, non-auth `"blocked"` state
 * that should be verified against its live terminal screen before alerting the user.
 */
export function isFalseBlockedCandidate(opts: {
  harness: string;
  status: AgentStatus;
  statusKind?: Agent["statusKind"];
  errored?: boolean;
  isShell?: boolean;
}): boolean {
  if (opts.isShell || SHELL_HARNESSES.has(opts.harness.toLowerCase())) return false;
  if (opts.status !== "blocked") return false;
  if (opts.errored) return false;
  if (opts.statusKind === "auth") return false;
  return true;
}

/**
 * Universal screen-verified false-block detector across harnesses (`antigravity`, `claude-code`,
 * `codex`, `omp`, `gemini`, etc.). Returns true ONLY when the live screen unambiguously shows
 * an empty idle composer prompt with a recognized idle footer AND passes all Hard Vetoes
 * (no selectable choice menu, no approval/question/`[y/n]` UI, no auth/OAuth/login prompt,
 * no active spinner / `Running` line above the composer).
 */
export function isFalseBlockedState(opts: {
  harness: string;
  status: AgentStatus;
  statusKind?: Agent["statusKind"];
  statusNote?: string;
  errored?: boolean;
  isShell?: boolean;
  screen: string;
}): boolean {
  if (!isFalseBlockedCandidate(opts)) return false;

  const rawLines = stripTerminalAnsi(opts.screen).split("\n").map((l) => l.trimEnd());
  const nonEmpty = rawLines.map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;

  // Hard Veto: any selectable choice menu / ask_question options on screen.
  if (parseTerminalChoices(rawLines).length > 0) return false;

  const tail24 = nonEmpty.slice(-24);
  const tail16 = nonEmpty.slice(-16);

  // Hard Veto: explicit auth/OAuth/login prompt on screen.
  if (AUTH_MODAL_RE.test(tail16.join("\n"))) return false;

  const harness = opts.harness.toLowerCase();
  let promptIdx = -1;

  if (harness === "antigravity") {
    const footerLines = tail24.slice(-3);
    if (footerLines.some((l) => AGY_WORKING_FOOTER_RE.test(l))) return false;
    const hasNonWorkingFooter = tail24.some((l) => AGY_NON_WORKING_FOOTER_RE.test(l) || AGY_ARTIFACT_HINT_RE.test(l));
    if (!hasNonWorkingFooter) return false;

    for (let i = tail24.length - 1; i >= 1; i -= 1) {
      if (
        AGY_IDLE_PROMPT_LINE_RE.test(tail24[i]!) &&
        AGY_BORDER_LINE_RE.test(tail24[i - 1]!) &&
        i + 1 < tail24.length &&
        AGY_BORDER_LINE_RE.test(tail24[i + 1]!)
      ) {
        promptIdx = i;
        break;
      }
    }
    if (promptIdx < 1) return false;
  } else {
    const minPromptIdx = Math.max(0, tail24.length - 8);
    for (let i = tail24.length - 1; i >= minPromptIdx; i -= 1) {
      if (IDLE_PROMPT_GLYPH_RE.test(tail24[i]!)) {
        promptIdx = i;
        break;
      }
    }
    if (promptIdx < 0) return false;

    const belowPrompt = tail24.slice(promptIdx + 1);
    if (belowPrompt.length === 0) return false;
    if (belowPrompt.some((l) => WORKING_INLINE_HINT_RE.test(l) || AGY_WORKING_FOOTER_RE.test(l))) return false;
    if (!belowPrompt.some((l) => IDLE_COMPOSER_FOOTER_RE.test(l))) return false;
  }

  const aboveEnd = promptIdx > 0 && AGY_BORDER_LINE_RE.test(tail24[promptIdx - 1]!) ? promptIdx - 1 : promptIdx;
  const aboveComposerLines = tail24.slice(Math.max(0, aboveEnd - 12), aboveEnd);
  const aboveComposerRecent = tail24.slice(Math.max(0, aboveEnd - 5), aboveEnd);
  const fromComposer = tail24.slice(Math.max(0, promptIdx - 1)).join("\n");

  // Hard Veto: active spinner / foreground `Running` / interrupt hint above composer.
  if (aboveComposerLines.some((l) => AGY_ACTIVE_SPINNER_RE.test(l))) return false;

  // Hard Veto: approval / question / confirmation / `[y/n]` / modal picker UI.
  if (isInteractiveApprovalOrQuestion(fromComposer)) return false;
  if (aboveComposerRecent.length > 0 && AGY_MODAL_APPROVAL_RE.test(aboveComposerRecent.join("\n"))) return false;
  if (tail24.slice(promptIdx + 1).some((l) => MODAL_PICKER_TAIL_PATTERNS.some((re) => re.test(l)))) return false;

  // Hard Veto: for `statusKind === "question"`, also reject active `? ...` / `☐ ...` question headers above composer.
  if (opts.statusKind === "question" && aboveComposerRecent.some((l) => QUESTION_HEADER_LINE_RE.test(l))) {
    return false;
  }

  return true;
}

/**
 * True when the tail of the visible viewport shows an active chat composer prompt
 * (`❯ `, `shift+tab to cycle`, `? for shortcuts`). Scrollback lines above an active
 * prompt must never be mistaken for a modal blocker.
 */
export function hasActiveInputPrompt(screen: string): boolean {
  const tail = stripTerminalAnsi(screen).split("\n").map((l) => l.trim()).filter(Boolean).slice(-6);
  return tail.some((l) => ACTIVE_INPUT_PROMPT_RE.test(l));
}

/**
 * Detects non-input TUI subscreens (`/usage`, `/status`, `Swarm board`, transcript overlays,
 * and `less`/`man`/`more` pagers) while obeying the Hard Veto for `"blocked"` / approval prompts,
 * normal working turns (`(esc to cancel)` / `(esc to interrupt)`), and active input prompts.
 */
export function detectDismissableSubscreen(opts: {
  screen: string;
  altScreen?: boolean;
  status: AgentStatus;
  statusKind?: Agent["statusKind"];
  fgName?: string | null;
  argv0?: string | null;
}): SubscreenDetection | null {
  if (opts.status === "blocked" || opts.statusKind) return null;
  const plain = stripTerminalAnsi(opts.screen);
  if (isInteractiveApprovalOrQuestion(plain)) return null;
  const swarmOverlay = isSwarmSubscreen(plain);
  if (!opts.altScreen && !swarmOverlay && hasActiveInputPrompt(plain)) {
    return null;
  }

  const lines = plain.split("\n").map((l) => l.trim()).filter(Boolean);
  const head = lines.slice(0, 6);
  const tail = lines.slice(-6);
  const fg = (opts.fgName?.trim() || programName(base(opts.argv0 ?? undefined)) || "").toLowerCase();

  if (tail.some((l) => PAGER_TAIL_RE.test(l)) && (PAGER_PROCS.has(fg) || opts.altScreen || /\btranscript\b/i.test([...head, ...tail].join(" ")))) {
    return { kind: "pager", dismissKey: "q", dismissAlias: "q", reason: "pager" };
  }
  if (tail.some((l) => TRANSCRIPT_CTRL_O_RE.test(l)) || head.some((l) => TRANSCRIPT_CTRL_O_RE.test(l))) {
    // Exit detailed transcript with Esc (idempotent exit) rather than toggling Ctrl+O (\x0f),
    // so an ambiguous or transitioning viewport can never toggle INTO non-input transcript mode.
    return { kind: "viewer", dismissKey: "\x1b", dismissAlias: "esc", reason: "transcript" };
  }
  if (isViewerSubscreen(opts.screen)) {
    return { kind: "viewer", dismissKey: "\x1b", dismissAlias: "esc", reason: "viewer" };
  }
  if (opts.status !== "working" && endsInPanel(opts.screen)) {
    return { kind: "viewer", dismissKey: "\x1b", dismissAlias: "esc", reason: "modal_picker" };
  }
  return null;
}

/** Per-terminal metadata reported by `herdr-app ls` / persisted `docs.json`. */
export interface AppTerminalMeta {
  spaceId: string;
  spaceName: string;
  tabId?: string;
  tabName?: string;
  app?: string | null;
  status?: string | null;
  name?: string | null;
}

/** Space and tab names by id, as the desktop app (`herdr-app ls`) shows them. */
export interface AppNames {
  spaces: Map<string, string>;
  tabs: Map<string, string>;
  terminals?: Map<string, AppTerminalMeta>;
}

/** hc validates the entire keys array before writing. Only this structured
 * rejection proves that switching transports will not duplicate a command. */
function rejectedKeyName(err: unknown, bin: string): boolean {
  const prefix = `${bin} keys failed: `;
  if (!(err instanceof Error) || !err.message.startsWith(prefix)) return false;
  try {
    const { error } = JSON.parse(err.message.slice(prefix.length));
    return error?.kind === "invalid_params" && typeof error.message === "string" && error.message.startsWith("unknown key ");
  } catch {
    return false;
  }
}

const KEY_ALIASES: Record<string, string> = {
  enter: "enter",
  return: "enter",
  esc: "esc",
  escape: "esc",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  tab: "tab",
  "shift+tab": "shift+tab",
  "shift+enter": "shift+enter",
  backspace: "backspace",
  space: "space",
  "ctrl+c": "ctrl+c",
  "ctrl+d": "ctrl+d",
  "ctrl+l": "ctrl+l",
  "ctrl+o": "ctrl+o",
  "ctrl+t": "ctrl+t",
  q: "q",
  f2: "f2",
  "shift+f2": "shift+f2",
  "alt+m": "alt+m",
  "alt+enter": "alt+enter",
};

/**
 * Direct VT/ANSI byte sequences for common control chords sent over the already-open
 * `HcScreens` PTY channel (~1-5ms) instead of spawning a cold `hc keys` subprocess (~1-2s).
 */
const FAST_PTY_KEY_SEQUENCES: Readonly<Record<string, string>> = {
  enter: "\r",
  esc: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  tab: "\t",
  "shift+tab": "\x1b[Z",
  backspace: "\x7f",
  space: " ",
  "ctrl+c": "\x03",
  "ctrl+d": "\x04",
  "ctrl+l": "\x0c",
  "ctrl+o": "\x0f",
  "ctrl+t": "\x14",
  "alt+m": "\x1bm",
  "alt+enter": "\x1b\r",
};

const APP_CURSOR_ARROW_SEQUENCES: Readonly<Record<string, string>> = {
  up: "\x1bOA",
  down: "\x1bOB",
  right: "\x1bOC",
  left: "\x1bOD",
};

export function encodeFastPtyKeys(
  mappedKeys: readonly string[],
  opts?: { applicationCursorKeys?: boolean },
): string | null {
  if (mappedKeys.length === 0) return null;
  const appCursor = Boolean(opts?.applicationCursorKeys);
  let seq = "";
  for (const k of mappedKeys) {
    const direct = (appCursor ? APP_CURSOR_ARROW_SEQUENCES[k] : undefined) ?? FAST_PTY_KEY_SEQUENCES[k];
    if (direct !== undefined) {
      seq += direct;
      continue;
    }
    if (k.length === 1 && k.charCodeAt(0) >= 0x20 && k.charCodeAt(0) <= 0x7e) {
      seq += k;
      continue;
    }
    return null;
  }
  return seq;
}

const HC_RESYNC_DEBOUNCE_MS = 400;
const HC_RESYNC_MAX_WAIT_MS = 1_200;
const HC_IMMEDIATE_RESYNC_DELAY_MS = 25;
const HC_TITLE_FLUSH_DEBOUNCE_MS = 1_500;

/**
 * Bridges the herdr GUI runtime (herdr-core). Keeps one `hc connect` JSON-RPC
 * session open for live events and the full terminal list; uses the `hc` CLI
 * for read/send/keys.
 */
export class HcAdapter extends EventEmitter {
  terminals = new Map<string, HcTerminal>();
  version: string | undefined;
  private child: ChildProcess | null = null;
  private nextId = 1;
  private waiting = new Map<number, (msg: any) => void>();
  /** Persistent unsubscribed `hc connect` session reused by `doc.get` / `doc.set` / `terminal.list`. */
  private rpcChild: ChildProcess | null = null;
  private rpcNextId = 1;
  private rpcWaiting = new Map<number, (msg: any) => void>();
  private rpcIdleTimer: NodeJS.Timeout | null = null;
  private rpcCallsServed = 0;
  private stopped = false;
  private backoff = 1000;
  private resync = debounce(() => void this.list(), HC_RESYNC_DEBOUNCE_MS, HC_RESYNC_MAX_WAIT_MS);
  private doneResyncTimer: NodeJS.Timeout | null = null;
  private titleFlush = debounce(() => this.emit("change"), HC_TITLE_FLUSH_DEBOUNCE_MS);
  private timer: NodeJS.Timeout | null = null;
  /** Last line from the subscription; herdr-core sends a heartbeat every 15 s. */
  private lastLine = 0;
  private listGen = 0;
  private appliedListGen = 0;
  private listInFlight: Promise<void> | null = null;
  private listQueued = false;
  private listTrailing: Promise<void> | null = null;
  /**
   * Tracks stale `herdr.seen` watermarks left on a terminal by a previous agent after a new agent
   * launches inside the same terminal, so the new agent's turn-1 `done` is not swallowed as `idle`.
   */
  private ignoredStaleSeen = new Map<string, number>();

  private hcBin: string;
  private screens: HcScreens;

  constructor(hcBin = defaultHcBin()) {
    super();
    this.hcBin = hcBin;
    this.screens = new HcScreens(hcBin);
  }

  async available(): Promise<boolean> {
    try {
      this.version = (await run(this.hcBin, ["--version"], { timeoutMs: 10_000 })).trim().split(/\s+/).pop();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The running core's own `hello` (version, protocol generation) over a connection of its own:
   * the subscribed one answers nothing else. Refreshes `version` (after an `hc update`).
   * Undefined when the core does not answer within `timeoutMs`.
   */
  hello(timeoutMs = 4000, { refreshVersion = true } = {}): Promise<{ version?: string; generation?: number } | undefined> {
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(this.hcBin, ["connect"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      } catch {
        return resolve(undefined);
      }
      const done = (r: { version?: string; generation?: number } | undefined) => {
        clearTimeout(timer);
        child.kill();
        resolve(r);
      };
      const timer = setTimeout(() => done(undefined), timeoutMs);
      child.on("error", () => done(undefined));
      child.on("exit", () => done(undefined));
      child.stdin!.on("error", () => {});
      child.stdout!.on(
        "data",
        lineSplitter((line) => {
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            return;
          }
          if (!msg || typeof msg !== "object" || msg.id !== 0) return;
          const r = msg.result ?? {};
          const version = typeof r.version === "string" ? r.version : undefined;
          if (version && refreshVersion) this.version = version;
          done({ version, generation: typeof r.generation === "number" ? r.generation : undefined });
        }),
      );
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: {} })}\n`);
    });
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.timer = setInterval(() => {
      // A subscription that went quiet (no heartbeat) is reopened; its snapshot resyncs everything.
      if (this.child && this.lastLine && Date.now() - this.lastLine > 45_000) this.child.kill();
      void this.list();
    }, 20_000);
  }

  stop(): void {
    this.stopped = true;
    this.listQueued = false;
    this.listInFlight = null;
    this.listTrailing = null;
    if (this.timer) clearInterval(this.timer);
    if (this.doneResyncTimer) {
      clearTimeout(this.doneResyncTimer);
      this.doneResyncTimer = null;
    }
    this.child?.kill();
    this.closeRpcChild("stopped");
    this.screens.stop();
  }

  /** Non-starvable immediate resync for critical lifecycle transitions (`done`, `finished`, agent exit/launch). */
  private scheduleImmediateResync(): void {
    if (this.doneResyncTimer || this.stopped) return;
    this.doneResyncTimer = setTimeout(() => {
      this.doneResyncTimer = null;
      if (!this.stopped) void this.list();
    }, HC_IMMEDIATE_RESYNC_DELAY_MS);
    this.doneResyncTimer.unref?.();
  }

  private connect(): void {
    const child = spawn(this.hcBin, ["connect"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    this.lastLine = Date.now();
    child.stdin?.on("error", () => {});
    child.stdout!.on(
      "data",
      lineSplitter((line) => this.onLine(line)),
    );
    child.stderr!.on("data", () => {});
    child.on("exit", () => {
      this.child = null;
      for (const r of this.waiting.values()) r({ error: { message: "hc connect exited" } });
      this.waiting.clear();
      if (this.stopped) return;
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30_000);
    });
    child.on("error", () => {});
    const subscribeGen = ++this.listGen;
    void this.request("events.subscribe", {}).then((r) => {
      if (r?.result?.terminals) {
        this.backoff = 1000;
        this.setAll(r.result.terminals, subscribeGen);
      } else {
        void this.list();
      }
    });
  }

  private request(method: string, params: unknown, timeoutMs = 15_000): Promise<any> {
    const child = this.child;
    if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.resolve({ error: { message: "not connected" } });
    }
    const id = this.nextId++;
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.waiting.delete(id);
        resolve({ error: { message: "timeout" } });
      }, timeoutMs);
      this.waiting.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      try {
        child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
          if (err && this.waiting.has(id)) {
            clearTimeout(t);
            this.waiting.delete(id);
            resolve({ error: { message: err.message } });
          }
        });
      } catch (err) {
        clearTimeout(t);
        this.waiting.delete(id);
        resolve({ error: { message: (err as Error).message } });
      }
    });
  }

  private onLine(line: string): void {
    this.lastLine = Date.now();
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.id === "number" && this.waiting.has(msg.id)) {
      this.waiting.get(msg.id)!(msg);
      this.waiting.delete(msg.id);
      return;
    }
    if (msg.method === "event") {
      const p = msg.params ?? {};
      if (p.type === "doc") {
        this.emit("doc");
        this.resync();
        return;
      }
      if (p.type === "finished") {
        const addr = typeof p.terminal === "string" ? p.terminal : "";
        if (addr) {
          this.ignoredStaleSeen.delete(addr);
          if (this.terminals.delete(addr)) {
            this.emit("change");
          }
        }
        this.scheduleImmediateResync();
        return;
      }
      const t = typeof p.terminal === "string" ? this.terminals.get(p.terminal) : undefined;
      if (p.type === "title" && t) {
        // Spinner frames arrive many times per second; only the human part matters.
        const before = cleanTitle(t.title);
        t.title = p.data?.title ?? t.title;
        if (cleanTitle(t.title) !== before) this.titleFlush();
        return;
      }
      if (p.type === "status" && p.data && "status" in p.data) {
        const next = p.data.status ?? null;
        // A finished turn waits for the list: the event carries no turn number,
        // and with the old one the turn would read as already seen (idle).
        // Schedule a non-starvable immediate resync so `done` is never delayed or swallowed.
        if (normalizeStatus(next?.state) === "done") {
          this.scheduleImmediateResync();
          return;
        }
        if (t) {
          // Applied at once: the phone must not wait for a full list. Only a change
          // of state, agent presence (exit to shell / launch from shell), or app matters.
          const before = HcAdapter.status(t);
          const kindBefore = HcAdapter.statusKind(t);
          const noteBefore = HcAdapter.note(t);
          const hadStatusBefore = Boolean(t.status);
          const appBefore = t.status?.app ?? null;
          t.status = next;
          const hasStatusAfter = Boolean(t.status);
          const appAfter = t.status?.app ?? null;
          if (hadStatusBefore !== hasStatusAfter || appBefore !== appAfter) {
            t.status_ms = Date.now();
            this.emit("change");
            this.scheduleImmediateResync();
            return;
          }
          if (HcAdapter.status(t) === before) {
            // Same state; a new error, kind change, or question still has to reach the phone.
            if (HcAdapter.note(t) !== noteBefore || HcAdapter.statusKind(t) !== kindBefore) this.emit("change");
            return;
          }
          t.status_ms = Date.now();
          this.emit("change");
        }
      }
      this.resync();
    } else if (msg.method === "missed") {
      this.emit("doc");
      const fresh = msg.params?.terminals;
      if (Array.isArray(fresh)) this.setAll(fresh);
      else this.resync();
    }
  }

  /**
   * The full list, over a connection of its own: once a connection has
   * subscribed to events, herdr-core answers nothing else on it (hc 0.1.21), so
   * asking there only ever timed out and left the list as it was at startup.
   * Single-flight coalesced with one trailing re-list + generation guard so
   * concurrent callers never apply stale snapshots out of order.
   */
  async list(): Promise<void> {
    if (this.listInFlight) {
      this.listQueued = true;
      if (!this.listTrailing) {
        const waitFor = this.listInFlight;
        const nextPass = waitFor
          .catch(() => {})
          .then(() => {
            if (this.listTrailing === nextPass) this.listTrailing = null;
            if (!this.listQueued || this.stopped) return;
            this.listQueued = false;
            return this.list();
          });
        this.listTrailing = nextPass;
      }
      return this.listTrailing;
    }
    const gen = ++this.listGen;
    let runPass: Promise<void> | null = null;
    runPass = (async () => {
      try {
        const r = await this.oneShot("terminal.list", {});
        if (r?.result?.terminals) this.setAll(r.result.terminals, gen);
      } finally {
        if (this.listInFlight === runPass) {
          this.listInFlight = null;
        }
      }
    })();
    this.listInFlight = runPass;
    return runPass;
  }

  async docGet(name: string): Promise<{ value: unknown; version: number } | null> {
    const r = await this.oneShot("doc.get", { name });
    if (r?.error || !r?.result) return null;
    return { value: r.result.value, version: Number(r.result.version ?? 0) };
  }

  async docSet(name: string, value: unknown, version: number): Promise<number | null> {
    const r = await this.oneShot("doc.set", { name, value, version });
    if (r?.error) throw new Error(r.error.message ?? "doc.set failed");
    return typeof r?.result?.version === "number" ? r.result.version : null;
  }

  /** Atomic CAS write against `doc.set`; returns latest doc + version on conflict instead of throwing. */
  async docSetCas(
    name: string,
    value: unknown,
    version: number,
  ): Promise<{ ok: boolean; conflict?: boolean; value?: unknown; version: number }> {
    const r = await this.oneShot("doc.set", { name, value, version });
    if (r?.error) {
      const kind = r.error?.data?.kind;
      const msg = String(r.error?.message ?? "doc.set failed");
      if (kind === "conflict" || /conflict|version/i.test(msg)) {
        const fresh = await this.docGet(name).catch(() => null);
        return { ok: false, conflict: true, value: fresh?.value ?? null, version: fresh?.version ?? 0 };
      }
      throw new Error(msg);
    }
    return {
      ok: true,
      version: typeof r?.result?.version === "number" ? r.result.version : version + 1,
    };
  }

  async snapshotText(address: string, lines = 0): Promise<string> {
    try {
      const s = await this.screens.snapshot(address, lines);
      return s.text;
    } catch {
      return "";
    }
  }

  private closeRpcChild(reason = "hc connect exited"): void {
    if (this.rpcIdleTimer) {
      clearTimeout(this.rpcIdleTimer);
      this.rpcIdleTimer = null;
    }
    const ch = this.rpcChild;
    this.rpcChild = null;
    this.rpcCallsServed = 0;
    if (this.rpcWaiting.size > 0) {
      const pending = [...this.rpcWaiting.values()];
      this.rpcWaiting.clear();
      for (const cb of pending) cb({ error: { message: reason } });
    }
    if (ch) {
      try {
        ch.kill();
      } catch {
        // ignore
      }
    }
  }

  private armRpcIdleTimer(): void {
    if (this.rpcIdleTimer) clearTimeout(this.rpcIdleTimer);
    this.rpcIdleTimer = setTimeout(() => {
      this.rpcIdleTimer = null;
      if (this.rpcWaiting.size === 0) this.closeRpcChild("idle");
    }, 30_000);
    this.rpcIdleTimer.unref?.();
  }

  private ensureRpcChild(): { child: ChildProcess; reused: boolean } | null {
    if (
      this.rpcChild &&
      !this.rpcChild.killed &&
      this.rpcChild.exitCode === null &&
      this.rpcChild.stdin &&
      !this.rpcChild.stdin.destroyed &&
      this.rpcChild.stdin.writable
    ) {
      return { child: this.rpcChild, reused: this.rpcCallsServed > 0 };
    }
    this.closeRpcChild();
    let child: ChildProcess;
    try {
      child = spawn(this.hcBin, ["connect"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch {
      return null;
    }
    this.rpcChild = child;
    this.rpcCallsServed = 0;
    child.stdin?.on("error", () => {
      if (this.rpcChild === child) this.closeRpcChild("hc stdin error");
    });
    child.stdout!.on(
      "data",
      lineSplitter((line) => {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg && typeof msg === "object" && typeof msg.id === "number" && this.rpcWaiting.has(msg.id)) {
          const cb = this.rpcWaiting.get(msg.id)!;
          this.rpcWaiting.delete(msg.id);
          if (this.rpcChild === child) this.rpcCallsServed += 1;
          cb(msg);
          if (this.rpcWaiting.size === 0 && this.rpcChild === child) this.armRpcIdleTimer();
        }
      }),
    );
    child.on("error", (e) => {
      if (this.rpcChild === child) this.closeRpcChild(e.message);
    });
    child.on("exit", () => {
      if (this.rpcChild === child) this.closeRpcChild("hc connect exited");
    });
    this.armRpcIdleTimer();
    return { child, reused: false };
  }

  /** Reuses a persistent unsubscribed `hc connect` channel (with automatic one-time retry on broken pipe). */
  private async rpcRequest(method: string, params: unknown, timeoutMs = 10_000): Promise<any> {
    const attempt = (allowRetry: boolean): Promise<any> => {
      const conn = this.ensureRpcChild();
      if (!conn) return Promise.resolve({ error: { message: "hc spawn failed" } });
      const { child, reused } = conn;
      const id = this.rpcNextId++;
      return new Promise((resolve) => {
        const t = setTimeout(() => {
          this.rpcWaiting.delete(id);
          if (this.rpcChild === child) this.closeRpcChild("timeout");
          resolve({ error: { message: "timeout" } });
        }, timeoutMs);
        t.unref?.();
        this.rpcWaiting.set(id, (msg) => {
          clearTimeout(t);
          resolve(msg);
        });
        try {
          child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
            if (err && this.rpcWaiting.has(id)) {
              clearTimeout(t);
              this.rpcWaiting.delete(id);
              if (this.rpcChild === child) this.closeRpcChild(err.message);
              resolve({ error: { message: err.message } });
            }
          });
        } catch (err) {
          clearTimeout(t);
          this.rpcWaiting.delete(id);
          if (this.rpcChild === child) this.closeRpcChild((err as Error).message);
          resolve({ error: { message: (err as Error).message } });
        }
      }).then((res: any) => {
        if (allowRetry && reused && res?.error && !this.stopped && !this.rpcChild) {
          return attempt(false);
        }
        return res;
      });
    };
    // A broken connection can lose the reply after a shell command already ran.
    return attempt(method !== "terminal.send");
  }

  /** One RPC request over the reused persistent unsubscribed `hc connect` channel. */
  private oneShot(method: string, params: unknown, timeoutMs = 10_000): Promise<any> {
    return this.rpcRequest(method, params, timeoutMs);
  }

  private static terminalsSig(map: Map<string, HcTerminal>): string {
    return JSON.stringify([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  /** Monotonically advances the in-memory `herdr.seen` watermark so UI updates immediately without waiting on `hc.list()`. */
  recordSeenWatermark(address: string, turn: number): boolean {
    if (!Number.isFinite(turn) || turn < 0) return false;
    const t = this.terminals.get(address);
    if (!t) return false;
    this.ignoredStaleSeen.delete(address);
    const prevSeen = parseFiniteSeen(t.labels);
    const nextSeen = prevSeen !== null ? Math.max(prevSeen, turn) : turn;
    const nextVal = String(nextSeen);
    if (t.labels?.["herdr.seen"] === nextVal) return false;
    t.labels = { ...(t.labels ?? {}), "herdr.seen": nextVal };
    return true;
  }

  private setAll(list: HcTerminal[], gen?: number): void {
    if (gen !== undefined) {
      if (gen < this.appliedListGen) return;
      this.appliedListGen = gen;
      if (gen > this.listGen) this.listGen = gen;
    } else {
      this.appliedListGen = ++this.listGen;
    }
    const before = HcAdapter.terminalsSig(this.terminals);
    const next = new Map<string, HcTerminal>();
    for (const raw of list) {
      if (raw.state === "finished") continue;
      // Hide pre-warmed idle standby shells managed by the desktop Warm PTY Pool until claimed.
      if (raw.labels?.["pocket.standby"] === "1") continue;
      const prev = this.terminals.get(raw.address);
      const t = observePty(raw, prev);
      const tuiExit = detectTuiToShellTransition(prev, t);
      if (tuiExit) {
        void sanitizeReturnedShellPtyTermios(tuiExit.shellPid).catch(() => {});
      }
      const isRecreated =
        prev !== undefined &&
        typeof prev.created_ms === "number" &&
        typeof t.created_ms === "number" &&
        t.created_ms > prev.created_ms;
      if (!prev || isRecreated) {
        this.ignoredStaleSeen.delete(t.address);
        next.set(t.address, t);
        continue;
      }
      const prevRootPid = typeof prev.pid === "number" ? prev.pid : undefined;
      const nextRootPid = typeof t.pid === "number" ? t.pid : undefined;
      const processRestarted = prevRootPid !== undefined && nextRootPid !== undefined && prevRootPid !== nextRootPid;
      const prevPid = typeof prev.foreground?.pid === "number" ? prev.foreground.pid : undefined;
      const nextPid = typeof t.foreground?.pid === "number" ? t.foreground.pid : undefined;
      const pidChanged = prevPid !== undefined && nextPid !== undefined && prevPid !== nextPid;
      const prevApp = prev.status?.app ?? null;
      const nextApp = t.status?.app ?? null;
      const appChanged = prevApp !== nextApp;
      const prevSeenVal = parseFiniteSeen(prev.labels);
      const nextSeenRaw = parseFiniteSeen(t.labels);
      // Whenever the foreground PID, terminal root PID, or app changes, a new agent/process owns
      // this terminal: NEVER inherit the prior process's `turn` or `herdr.seen` (even if the new
      // PID is first sampled while `working` with `t.turn === undefined`).
      const isAgentReplaced = appChanged || pidChanged || processRestarted;

      if (isAgentReplaced) {
        const staleSeen = nextSeenRaw ?? prevSeenVal ?? this.ignoredStaleSeen.get(t.address);
        if (staleSeen !== undefined && staleSeen !== null) {
          this.ignoredStaleSeen.set(t.address, staleSeen);
        }
        let cleanedLabels = t.labels;
        if (cleanedLabels && "herdr.seen" in cleanedLabels) {
          const copy = { ...cleanedLabels };
          delete copy["herdr.seen"];
          cleanedLabels = copy;
        }
        next.set(t.address, {
          ...t,
          ...(cleanedLabels !== undefined ? { labels: cleanedLabels } : {}),
        });
        continue;
      }

      const ignoredSeen = this.ignoredStaleSeen.get(t.address);
      let mergedTurn = t.turn;
      if (typeof prev.turn === "number" && Number.isFinite(prev.turn)) {
        if (typeof t.turn !== "number" || !Number.isFinite(t.turn)) {
          mergedTurn = prev.turn;
        } else {
          mergedTurn = Math.max(prev.turn, t.turn);
        }
      }
      let mergedLabels = t.labels;
      if (mergedLabels === undefined) {
        if (prev.labels !== undefined) mergedLabels = { ...prev.labels };
      } else {
        if (ignoredSeen !== undefined && nextSeenRaw === ignoredSeen) {
          const copy = { ...mergedLabels };
          delete copy["herdr.seen"];
          mergedLabels = copy;
        } else if (ignoredSeen !== undefined && nextSeenRaw !== null && nextSeenRaw !== ignoredSeen) {
          this.ignoredStaleSeen.delete(t.address);
        }
        if (prevSeenVal !== null) {
          const curSeen = parseFiniteSeen(mergedLabels);
          if (curSeen === null || curSeen < prevSeenVal) {
            mergedLabels = { ...mergedLabels, "herdr.seen": String(prevSeenVal) };
          }
        }
      }
      const merged: HcTerminal = {
        ...t,
        ...(mergedTurn !== undefined ? { turn: mergedTurn } : {}),
        ...(mergedLabels !== undefined ? { labels: mergedLabels } : {}),
      };
      next.set(t.address, merged);
    }
    for (const addr of this.ignoredStaleSeen.keys()) {
      if (!next.has(addr)) this.ignoredStaleSeen.delete(addr);
    }
    this.terminals = next;
    if (HcAdapter.terminalsSig(next) !== before) this.emit("change");
  }

  /** Program running in the terminal, e.g. claude-code, omp, minimax, sh (on Windows without `.exe`). */
  static harness(t: HcTerminal): string {
    const shell = returnedShell(t);
    if (shell) return shell;
    if (t.status?.app) return t.status.app;
    const fg = launcherName(t.foreground?.argv?.[0] ?? "");
    const launcher = ptyLauncher(t);
    const launched = launcher || launcherName(t.argv?.[0] ?? "");
    if (launcher && waitingForAgent(t)) return launcher;
    const plain = (p: string) => RUNTIMES.has(p.toLowerCase()) || SHELL_HARNESSES.has(p.toLowerCase());
    // Detect runtime-wrapped or dot-launcher CLIs (e.g. `node .../@minimax-ai/code/cli.js`,
    // `.mcode-launcher`, `bun .../@deepseek-ai/dsh`, `sh .../mcode`) even when started inside a shell.
    if (!fg || plain(fg) || fg.startsWith(".")) {
      const inferredFg = inferHarnessFromArgv(t.foreground?.argv);
      if (inferredFg) return inferredFg;
    }
    // An agent installed by npm on Windows (claude.cmd) runs as node.exe, which is what the
    // foreground shows; the program is the one the terminal was started with. A runtime
    // started from a shell stays what it is.
    if (launched && fg && RUNTIMES.has(fg.toLowerCase()) && !plain(launched)) return launched;
    if (fg) return fg;
    return inferHarnessFromArgv(t.argv) || launched || "terminal";
  }

  /**
   * Status as the desktop app shows it: a finished turn the person has already
   * looked at in the app (`herdr.seen` label >= effective turn, including 0 when
   * `turn` is missing or `<= 0`) reads as idle, not done.
   */
  static status(t: HcTerminal): AgentStatus {
    if (!t.status || returnedShell(t)) return "idle";
    const s = normalizeStatus(t.status.state);
    if (s !== "done") return s;
    const seen = parseFiniteSeen(t.labels);
    if (seen === null) return "done";
    const effectiveTurn = typeof t.turn === "number" && Number.isFinite(t.turn) && t.turn > 0 ? t.turn : 0;
    return seen >= effectiveTurn ? "idle" : "done";
  }

  /** Structured prompt kind while `"blocked"` (`permission` / `question` / `auth`). */
  static statusKind(t: HcTerminal): Agent["statusKind"] {
    if (HcAdapter.status(t) !== "blocked") return undefined;
    const raw = t.status?.kind?.toLowerCase();
    return raw === "permission" || raw === "question" || raw === "auth" ? raw : undefined;
  }

  /** True when `hc` reports a terminal error/failed state (which maps to `blocked` + `errored`). */
  static errored(t: HcTerminal): boolean {
    return ["error", "failed"].includes(t.status?.state?.toLowerCase() ?? "");
  }

  /** What the program says while it waits for a person (an error or a question), clipped. */
  static note(t: HcTerminal): string | undefined {
    if (HcAdapter.status(t) !== "blocked") return undefined;
    const msg = t.status?.msg?.replace(/\s+/g, " ").trim();
    return msg ? (msg.length > 300 ? `${msg.slice(0, 300)}…` : msg) : undefined;
  }

  /** "space / tab" with the names the desktop app shows now (renames included). */
  static where(t: HcTerminal, names?: AppNames): string | undefined {
    const meta = names?.terminals?.get(t.address);
    if (meta) {
      return meta.tabName ? `${meta.spaceName} / ${meta.tabName}` : meta.spaceName;
    }
    const label = t.labels?.where;
    const space = names?.spaces.get(t.labels?.["herdr.space"] ?? "");
    if (!space) {
      const isStaleClosed =
        Boolean(names?.terminals) &&
        !t.labels?.["herdr.space"] &&
        t.labels?.["herdr.seen"] !== undefined &&
        !(typeof t.created_ms === "number" && Date.now() - t.created_ms < 15_000);
      if (isStaleClosed) return undefined;
      return label;
    }
    const tab = names?.tabs.get(t.labels?.["herdr.tab"] ?? "") ?? label?.split(" / ").slice(1).join(" / ");
    return tab ? `${space} / ${tab}` : space;
  }

  static toAgent(t: HcTerminal, deviceId: string, names?: AppNames): Agent {
    const meta = names?.terminals?.get(t.address);
    let harness = HcAdapter.harness(t);
    const metaApp = !t.status && SHELL_HARNESSES.has(harness.toLowerCase()) ? meta?.app?.trim() : undefined;
    const previous = returnedShell(t) ? ptyLauncher(t) : undefined;
    const restoredApp = previous || (metaApp && !SHELL_HARNESSES.has(metaApp.toLowerCase()) ? metaApp : undefined);
    if (restoredApp) harness = restoredApp;
    const exitedToShell = Boolean(restoredApp);
    const name = t.name?.trim() || meta?.name?.trim() || undefined;
    // Publish foreground PID for agents reporting status OR recognized coding-agent harnesses
    // (e.g. mcode/minimax, mimo/mimocode, zcode, reasonix) whose CLI lacks a built-in hc status hook,
    // while never tagging shells, exited-to-shell terminals, or generic foreground shell commands.
    const programPid =
      !exitedToShell && !waitingForAgent(t) && (t.status || isKnownAgentHarness(harness)) && typeof t.foreground?.pid === "number"
        ? t.foreground.pid
        : undefined;
    const agent: Agent & { exitedToShell?: boolean } = {
      key: `${deviceId}/hc:${t.address}`,
      ...(programPid !== undefined ? { programPid } : {}),
      deviceId,
      source: "hc",
      localId: t.address,
      harness,
      title: name ?? cleanTitle(t.title),
      name,
      where: HcAdapter.where(t, names),
      cwd: t.foreground?.cwd ?? t.cwd ?? undefined,
      status: exitedToShell ? "idle" : HcAdapter.status(t),
      statusKind: exitedToShell ? undefined : HcAdapter.statusKind(t),
      statusSince: exitedToShell ? undefined : t.status_ms ?? undefined,
      statusNote: exitedToShell ? undefined : HcAdapter.note(t),
      errored: (!exitedToShell && HcAdapter.errored(t)) || undefined,
      turn: t.turn,
      isShell: !t.status && !restoredApp && SHELL_HARNESSES.has(harness.toLowerCase()),
      ...(exitedToShell ? { exitedToShell: true } : {}),
      updatedAt: t.status_ms ?? t.created_ms ?? Date.now(),
    };
    return agent;
  }

  /** Lists all terminals including `finished` ones (does not mutate live `this.terminals`). */
  async listAll(): Promise<HcTerminal[]> {
    const r = await this.oneShot("terminal.list", { all: true });
    return Array.isArray(r?.result?.terminals) ? (r.result.terminals as HcTerminal[]) : [];
  }

  /** Enables or disables crash/reboot shell recovery (`hc keep <t>`) on a live terminal. */
  async setKeep(address: string, enabled = true): Promise<void> {
    await run(this.hcBin, enabled ? ["keep", address] : ["keep", "--off", address], { timeoutMs: 10_000 });
    const t = this.terminals.get(address);
    if (t) t.keep = enabled;
  }

  /**
   * Starts a program (empty argv: the shell) in a new kept terminal of hc's own, in `cwd`, and
   * returns its address. Passes `--keep` so crash/reboot revives the terminal instead of losing it.
   */
  async spawnTerminal(argv: string[], cwd: string, env?: Record<string, string>,
    opts?: { returnToShell?: boolean; receipt?: { terminal?: HcTerminal } }): Promise<string> {
    const program = argv.length ? launcherName(argv[0]!) : undefined;
    if (argv.length) await ensureWorkspaceTrustForCommand(cwd, argv, env);
    const launcher = opts?.returnToShell ? program : undefined;
    const launch = launcher ? interactiveAgentPtyArgv(argv, process.platform, env?.SHELL) : argv;
    let effectiveEnv = env;
    if (
      process.platform !== "win32" &&
      (argv.length === 0 || (Boolean(opts?.returnToShell) && (!env || "SHELL" in env)))
    ) {
      const zshEnv = buildZshTtyctlEnv(env?.SHELL, env);
      if (zshEnv) {
        effectiveEnv = { ...(env ?? {}), ...zshEnv };
      }
    }
    // Fast path: reuse persistent `hc connect` channel0 RPC instead of spawning a new `hc` OS process.
    try {
      const rpcParams: Record<string, unknown> = {
        argv: launch,
        ...(launcher ? { labels: { [LAUNCHER_LABEL]: launcher } } : {}),
        cwd,
        keep: true,
        no_parent: true,
        no_notify: true,
        ...(effectiveEnv ? { env: effectiveEnv } : {}),
      };
      const rpcRes = await this.oneShot("terminal.run", rpcParams, 15_000);
      const rpcAddr = rpcRes?.result?.address;
      if (typeof rpcAddr === "string" && rpcAddr.trim()) {
        // Request-local only. A run result must not overwrite newer subscription state.
        if (opts?.receipt) opts.receipt.terminal = rpcRes.result;
        return rpcAddr.trim();
      }
    } catch {
      // Fall through cleanly to CLI `hc run` below.
    }
    const execOpts = {
      timeoutMs: 30_000,
      ...(effectiveEnv ? { env: { ...process.env, ...effectiveEnv } } : {}),
    };
    const tail = launch.length ? [
      ...(launcher ? ["--label", `${LAUNCHER_LABEL}=${launcher}`] : []), "--", ...launch,
    ] : [];
    let out: string;
    try {
      out = await run(
        this.hcBin,
        ["run", "--bg", "--keep", "--no-parent", "--no-notify", "--json", "--cwd", cwd, ...tail],
        execOpts,
      );
    } catch (err) {
      // Older `hc` binaries without `--keep` still spawn cleanly without it.
      if (/--keep|unexpected argument|unknown (?:option|flag)/i.test((err as Error).message)) {
        out = await run(
          this.hcBin,
          ["run", "--bg", "--no-parent", "--no-notify", "--json", "--cwd", cwd, ...tail],
          execOpts,
        );
      } else {
        throw err;
      }
    }
    const line = out.trim().split("\n").pop() ?? "";
    let address: unknown;
    try {
      address = (JSON.parse(line) as { address?: unknown }).address;
    } catch {
      /* reported below */
    }
    if (typeof address !== "string" || !address) throw new Error(`hc run 没有返回新终端：${out.trim().slice(0, 200)}`);
    return address;
  }

  async read(
    address: string,
    lines = 200,
  ): Promise<{ text: string; ansi?: string; cols?: number; rows?: number; how?: string; complete?: boolean }> {
    try {
      const s = await this.screens.snapshot(address, lines);
      return { text: s.text, ansi: s.ansi, cols: s.cols, rows: s.rows, how: "screen", complete: true };
    } catch {
      /* finished terminals cannot be attached: fall back to the plain read */
    }
    const out = await run(this.hcBin, ["read", address, "--json", "--lines", String(lines)]);
    const r = JSON.parse(out) as { text?: string; how?: string; complete?: boolean };
    return { text: r.text ?? "", how: r.how, complete: r.complete };
  }

  async watch(address: string, history: number, onUpdate: (s: ScreenLines) => void, onError: (e: Error) => void, opts: { text?: boolean } = {}): Promise<() => void> {
    try {
      return await this.screens.watch(address, history, onUpdate, onError, opts);
    } catch (e) {
      onError(e as Error);
      throw e;
    }
  }

  async watchRaw(
    address: string,
    opts: { cols?: number; rows?: number; history?: number; display?: TerminalDisplay },
    onData: (chunk: Buffer, cols: number, rows: number) => void,
    onError: (e: Error) => void,
  ): Promise<() => void> {
    try {
      return await this.screens.watchRaw(address, opts, onData, onError);
    } catch (e) {
      onError(e as Error);
      throw e;
    }
  }

  async resize(address: string, cols: number, rows: number, display?: TerminalDisplay): Promise<void> {
    await this.screens.resize(address, cols, rows, display);
    const t = this.terminals.get(address);
    if (t) {
      t.cols = cols;
      t.rows = rows;
    }
  }

  isShell(address: string): boolean {
    const t = this.terminals.get(address);
    return !!t && (!!returnedShell(t) || (!t.status && SHELL_HARNESSES.has(HcAdapter.harness(t).toLowerCase())));
  }

  /** Shell commands are literal terminal input. `hc send` may add a peer envelope. */
  async sendShell(address: string, text: string, enter = true): Promise<void> {
    const initial = this.terminals.get(address);
    const pid = initial?.foreground?.pid ?? initial?.pid;
    const checkShell = () => {
      const live = this.terminals.get(address);
      if (!live || !this.isShell(address) || (live.foreground?.pid ?? live.pid) !== pid) {
        throw new Error("shell foreground changed");
      }
    };
    checkShell();
    await this.list();
    checkShell();
    let started = false;
    try {
      await this.screens.paste(address, text, initial?.cols, initial?.rows, enter, {
        checkTarget: () => {
          checkShell();
          started = true;
        },
        beforeEnter: () => this.list(),
      });
    } catch (err) {
      // Once the paste may have started, replaying even part of it is unsafe.
      // Named keys cannot preserve control bytes or multiline paste semantics.
      if (started || /[\x00-\x1f\x7f]/.test(text)) throw err;
      await this.list();
      checkShell();
      // hc normalizes key names to lowercase, including single letters.
      const keys = Array.from(text, (c) => c === " " ? "space" : /[A-Z]/.test(c) ? `shift+${c.toLowerCase()}` : c);
      if (enter) keys.push("enter");
      if (!keys.length) return;
      try {
        await run(this.hcBin, ["keys", address, ...keys]);
      } catch (keyError) {
        if (!enter || !rejectedKeyName(keyError, this.hcBin)) throw keyError;
        // hc 0.1.23 cannot encode e.g. '%' or CJK as key names. The core's
        // paste RPC accepts UTF-8. Explicitly omit the peer caller so it cannot
        // inherit HC_TERMINAL_ID and turn the command into an <hc> message.
        await this.list();
        checkShell();
        const reply = await this.rpcRequest("terminal.send", { terminal: address, text, caller: null });
        if (!reply?.result || reply.error) throw new Error(reply?.error?.message ?? "shell submission failed");
      }
    }
  }

  /** A subscribed terminal can lag a PTY ownership change. A cached match is
   * only a veto check; each write also needs its own affirmative core reply. */
  private guardAgentPaste(address: string, target: HcTerminal, opts: PasteOptions, requested?: string): void {
    const { pid, created_ms } = target;
    const agentPid = target.foreground?.pid;
    const executable = target.foreground?.argv?.[0];
    const check = (current?: HcTerminal) => {
      if (
        !pid || !agentPid || agentPid === pid || !executable ||
        SHELL_HARNESSES.has(launcherName(executable).toLowerCase()) ||
        current?.address !== address || current.state !== "live" ||
        current.pid !== pid || current.created_ms !== created_ms || !matchesPty(current, target, requested) ||
        current.foreground?.pid !== agentPid || current.foreground.argv?.[0] !== executable
      ) {
        throw new Error("agent foreground changed");
      }
    };
    const { checkTarget, verifyForeground } = opts;
    opts.verifyForeground = async () => {
      if (verifyForeground) await verifyForeground();
      const reply = await this.oneShot("terminal.get", { terminal: address });
      check(reply?.error ? undefined : reply?.result);
    };
    opts.checkTarget = () => {
      check(this.terminals.get(address));
      checkTarget?.();
      // Even a new terminal.get can briefly describe a reaped foreground.
      // Signal 0 probes existence only. Do not yield again before the write.
      if (!agentPid || agentPid < 1 || !Number.isSafeInteger(agentPid)) throw new Error("agent foreground unknown");
      try {
        process.kill(agentPid, 0);
      } catch {
        throw new Error("agent foreground unavailable");
      }
    };
  }

  async send(address: string, text: string, enter = true, opts?: PasteOptions, inspected?: HcTerminal): Promise<void> {
    if (this.isShell(address)) {
      if (opts?.checkTarget) throw new Error("agent exited to shell");
      if (!opts?.harness) return this.sendShell(address, text, enter);
      // During agent.create the launch argv may still name a shell even after
      // the first prompt was verified. Only a real foreground proves an exit.
      if (this.terminals.get(address)?.foreground?.argv?.[0]) throw new Error("agent exited to shell");
    }
    const target = inspected ?? this.terminals.get(address);
    const wrapped = target && ptyLauncher(target);
    const guarded = wrapped || (inspected && (inspected.pid || inspected.foreground?.pid));
    const pasteOpts: PasteOptions = { ...opts };
    if (target && guarded) this.guardAgentPaste(address, target, pasteOpts, inspected ? opts?.harness : undefined);
    if (enter && !opts?.checkTarget) {
      // Panels (/status, /config, /usage), full-screen viewers (/swarm board, transcripts),
      // and OS pagers (less/man) swallow pasted text; close up to 3 overlay levels quickly.
      const dismissed = await this.dismissSubscreens(address);
      if (dismissed === "blocked") {
        throw new Error("它开着一个面板，消息没送进去：先在终端里按 Esc 或 q 关掉再发");
      }
    }
    const t = this.terminals.get(address);
    const harness = opts?.harness?.trim() || (t ? HcAdapter.harness(t) : wrapped);
    if (harness) pasteOpts.harness = harness;
    try {
      await this.screens.paste(address, text, t?.cols, t?.rows, enter, pasteOpts);
      return;
    } catch (err) {
      if (pasteOpts.checkTarget || pasteOpts.verifyForeground) throw err; // Never replay a guarded write.
      /* remote / non-attachable fallback below */
    }
    if (this.isShell(address)) throw new Error("agent exited to shell");
    if (enter) {
      try {
        await run(this.hcBin, ["send", "--force", "--", address, text]);
      } catch (err) {
        if (/--force|unexpected argument/i.test((err as Error).message)) {
          await run(this.hcBin, ["send", "--", address, text]);
        } else {
          throw err;
        }
      }
    } else {
      // Typing without Enter: one key per character keeps it literal.
      await run(this.hcBin, ["keys", address, ...[...text].map((c) => (c === " " ? "space" : c))]);
    }
  }

  /**
   * Detects and dismisses up to 4 layers of non-input subscreens (`/status`, `/usage`,
   * `Swarm board`, drilled-in Swarm worker detail panels, transcript viewers, `less`/`man`) via
   * fast raw input before falling back to `hc keys`. Never sends anything into `"blocked"` /
   * approval prompts or working turns, and stops early when the screen stays unchanged.
   */
  async dismissSubscreens(address: string): Promise<"viewer" | "pager" | "none" | "blocked"> {
    const t = this.terminals.get(address);
    const isShell = this.isShell(address);
    if (isShell) return "none";

    let firstClosed: "viewer" | "pager" | null = null;
    let unchangedAttempts = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      // Snapshot strictly the visible viewport (history = 0) so old scrollback never triggers dismissal.
      const snap = await this.screens.snapshot(address, 0).catch((): ScreenSnapshot | null => null);
      if (!snap) return firstClosed ?? "none";
      const det = detectDismissableSubscreen({
        screen: snap.text,
        altScreen: snap.altScreen,
        status: t ? HcAdapter.status(t) : "idle",
        statusKind: t ? HcAdapter.statusKind(t) : undefined,
        fgName: t?.foreground?.name,
        argv0: t?.foreground?.argv?.[0] ?? t?.argv?.[0],
      });
      if (!det) return firstClosed ?? "none";
      if (!firstClosed) firstClosed = det.kind;
      const settleMs = isSwarmSubscreen(snap.text) ? 140 : 90;

      let sentRaw = false;
      if (t) {
        try {
          await this.screens.input(address, det.dismissKey, t.cols, t.rows, false);
          sentRaw = true;
          await new Promise((r) => setTimeout(r, settleMs));
        } catch {
          sentRaw = false;
        }
      }
      const afterRaw = sentRaw ? await this.screens.snapshot(address, 0).catch((): ScreenSnapshot | null => null) : null;
      if (afterRaw && afterRaw.text !== snap.text) {
        unchangedAttempts = 0;
        continue;
      }
      await run(this.hcBin, ["keys", address, det.dismissAlias]).catch(() => {});
      await new Promise((r) => setTimeout(r, Math.max(120, settleMs)));
      const afterKeys = await this.screens.snapshot(address, 0).catch((): ScreenSnapshot | null => null);
      if (afterKeys && afterKeys.text !== snap.text) {
        unchangedAttempts = 0;
        continue;
      }
      // Stop retrying if an ambiguous transcript/modal screen didn't respond (prevents Esc-Esc rewind/Vim transitions).
      if (det.reason === "transcript" || det.reason === "modal_picker") {
        break;
      }
      unchangedAttempts += 1;
      if (unchangedAttempts >= 3) {
        break;
      }
    }

    const remaining = await this.screens.snapshot(address, 0).catch((): ScreenSnapshot | null => null);
    if (remaining) {
      const still = detectDismissableSubscreen({
        screen: remaining.text,
        altScreen: remaining.altScreen,
        status: t ? HcAdapter.status(t) : "idle",
        statusKind: t ? HcAdapter.statusKind(t) : undefined,
        fgName: t?.foreground?.name,
        argv0: t?.foreground?.argv?.[0] ?? t?.argv?.[0],
      });
      if (still) return "blocked";
    }
    return firstClosed ?? "none";
  }

  detectSubscreenFromSnapshot(address: string, snap: { text: string; altScreen?: boolean }): "viewer" | "pager" | null {
    const t = this.terminals.get(address);
    const isShell = this.isShell(address);
    if (isShell) return null;
    const det = detectDismissableSubscreen({
      screen: snap.text,
      altScreen: snap.altScreen,
      status: t ? HcAdapter.status(t) : "idle",
      statusKind: t ? HcAdapter.statusKind(t) : undefined,
      fgName: t?.foreground?.name,
      argv0: t?.foreground?.argv?.[0] ?? t?.argv?.[0],
    });
    return det?.kind ?? null;
  }

  /** Helper exposing current subscreen kind directly from an attached snapshot. */
  async detectSubscreen(address: string): Promise<"viewer" | "pager" | null> {
    const snap = await this.screens.snapshot(address, 0).catch((): ScreenSnapshot | null => null);
    return snap ? this.detectSubscreenFromSnapshot(address, snap) : null;
  }

  async snapshotWithMeta(address: string, lines = 60): Promise<ScreenSnapshot | null> {
    return this.screens.snapshot(address, lines).catch((): ScreenSnapshot | null => null);
  }

  /** Presses the program's stop key and says what happened (hc watches for an effect). */
  async interrupt(address: string): Promise<string> {
    const out = await run(this.hcBin, ["interrupt", address, "--json", "--timeout", "1"], { timeoutMs: 20_000 });
    try {
      const r = JSON.parse(out) as Record<string, unknown>;
      const said = [r.outcome, r.result, r.message, r.status, r.state].find((v) => typeof v === "string" && v);
      return typeof said === "string" ? said : out.trim().slice(0, 300);
    } catch {
      return out.trim().slice(0, 300);
    }
  }

  /** Ends the terminal's program (hangup, then escalate). */
  async kill(address: string): Promise<void> {
    await run(this.hcBin, ["kill", address], { timeoutMs: 20_000 });
  }

  /** Removes a finished terminal entry from herdr-core; ignores already-gone or still-running errors. */
  async rm(address: string): Promise<void> {
    await run(this.hcBin, ["rm", address], { timeoutMs: 10_000 }).catch(() => {});
  }

  /** Sets labels on a terminal; herdr keeps what every client shares (seen, pin) there. */
  async label(address: string, labels: Record<string, string>): Promise<void> {
    const LABEL_ONESHOT_TIMEOUT_MS = 2_500;
    try {
      const r = await this.oneShot("terminal.label", { terminal: address, labels }, LABEL_ONESHOT_TIMEOUT_MS);
      if (r && !r.error) return;
    } catch {
      // Fall through to CLI fallback.
    }
    await run(this.hcBin, ["label", address, ...Object.entries(labels).map(([k, v]) => `${k}=${v}`)], { timeoutMs: 10_000 });
  }

  /** Types raw text at once (see HcScreens.input); the terminal keeps its size. */
  async input(address: string, data: string, auto = false): Promise<void> {
    const t = this.terminals.get(address);
    await this.screens.input(address, data, t?.cols, t?.rows, auto);
  }

  async keys(address: string, keys: string[]): Promise<void> {
    const mapped = keys.map((k) => KEY_ALIASES[k.toLowerCase()] ?? (k.length === 1 ? k : null));
    if (mapped.some((k) => k === null)) throw new Error(`unknown key in ${JSON.stringify(keys)}`);
    const resolved = mapped as string[];
    const t = this.terminals.get(address);
    const hasArrow = resolved.some((k) => k === "up" || k === "down" || k === "left" || k === "right");
    if (t) {
      try {
        const applicationCursorKeys = hasArrow
          ? await this.screens.ensureCursorMode(address, t.cols, t.rows)
          : this.screens.isApplicationCursorKeys(address);
        const fastSeq = encodeFastPtyKeys(resolved, { applicationCursorKeys });
        if (fastSeq !== null) {
          await this.screens.input(address, fastSeq, t.cols, t.rows, false);
          return;
        }
      } catch {
        // Fall through to `hc keys` CLI fallback for non-attachable or remote terminals.
      }
    }
    await run(this.hcBin, ["keys", address, ...resolved]);
  }

  /**
   * Copies a local file beside the terminal (`hc put`; herdr-core keeps it in
   * its own per-terminal folder, renaming on a clash) and returns where it landed.
   */
  async put(address: string, file: string): Promise<string> {
    const out = await run(this.hcBin, ["put", "--json", address, file], { timeoutMs: 30_000 });
    let path: unknown;
    try {
      path = (JSON.parse(out) as { path?: unknown }).path;
    } catch {
      path = undefined;
    }
    if (typeof path !== "string" || !path) throw new Error(`hc put said no path: ${out.trim().slice(0, 200)}`);
    return path;
  }
}
