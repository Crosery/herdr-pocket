/**
 * Deterministic approval-prompt vs. footer/prose guardrails for terminal screen inspection.
 *
 * Strips framed chat composers (`─── / > ... / ───`) and Swarm/Agent/cron/model footers below
 * them without suppressing command-preview boxes or confirm-button frames, rejects declarative /
 * past-tense / negated / meta-discussion Chinese prose, and preserves 100% recall on real prompts.
 */

export interface FramedComposerRange {
  start: number;
  end: number;
}

/** Maximum trailing non-empty lines scanned when locating an active framed chat composer. */
const FRAMED_COMPOSER_SCAN_TAIL_LINES = 24;
/** Maximum lines between the prompt line and the closing border of a framed chat composer. */
const FRAMED_COMPOSER_MAX_INNER_LINES = 4;
/** Tail window scanned by `isInteractiveApprovalOrQuestion` for Hard Veto checks. */
export const INTERACTIVE_APPROVAL_TAIL_LINES = 14;
/** Tail window scanned by `detectScreenInteraction` Priority 2 (auth modals). */
export const AUTH_PROMPT_TAIL_LINES = 10;
/** Tail window scanned by `detectScreenInteraction` Priority 3 (non-menu interactive prompts). */
export const INTERACTIVE_PROMPT_TAIL_LINES = 8;

const COMPOSER_BORDER_RE = /^[╭╰┌└─━═┄┈-][─━═┄┈-]{6,}[╮╯┐┘─━═┄┈-]?$/;
const BOX_TOP_BORDER_RE = /^[╭┌][─━═┄┈-]{6,}[╮┐]?$/;
const BOX_BOTTOM_BORDER_RE = /^[╰└][─━═┄┈-]{6,}[╯┘]?$/;
const COMPOSER_PROMPT_LINE_RE = /^[❯›>▌](?:\s.*)?$/;
const EMPTY_COMPOSER_PROMPT_RE = /^[❯›>▌]\s*$/;
const CHOICE_OPTION_LINE_RE = /^(?:[❯›>]\s*)?(?:\d+[.)]\s+\S|[○●◯◉☐☑✓]\s+\S)/;
const SINGLE_CONFIRM_BUTTON_RE =
  /^[❯›>]\s*(?:(?:allow|yes|approve|confirm|ok|proceed|continue|trust)\b|(?:允许(?:一次|本次|始终|全部)?|确认(?:执行|提交|继续)?|同意|继续|通过|批准|信任(?:此目录|此文件夹|此工作区)?)(?:\s|$|[（(]))/i;

/** Recognized status-bar / background-task footer lines rendered below a TUI chat composer. */
const COMPOSER_FOOTER_MARKER_RE =
  /\b(?:ctx\s*[·•|]\s*(?:idle|done|reviewing|workin(?:g)?|swarm_wait)|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts|for\s+shortcuts|context\s+left|bypass\s+permissions\s+on|plan\s+mode\s+on|accept\s+edits\s+on|auto-?accept\s+edits|alt\+s\s+board|alt\+x\s+dismiss)\b|\b\d+\s+artifacts?\s*[·•|]\s*\/artifact\s+to\s+review\b|\b\d+\s+posts?\s*[·•|]\s*alt\+s\b|\b\d+(?:\.\d+)?%\s*(?:ctx|context|\/\s*\d+[kKmM]?)\b|^[●⏺•○]?\s*(?:Swarm\(|Agent\()|^[●⏺•○]\s+\[[0-2]?\d:\d{2}(?::\d{2})?\]\s+\S|^(?:π|pi)\s*(?:>|[·•|])/i;

/** Non-interactive TUI footer, Swarm/Agent/cron status bar, and artifact-hint lines. */
const NON_INTERACTIVE_FOOTER_OR_SWARM_RE =
  /^[●⏺•○]?\s*(?:Swarm\(|Agent\()|^[●⏺•○]\s+\[[0-2]?\d:\d{2}(?::\d{2})?\]\s+\S|[·•|]\s*alt\+s\s+board\b|\balt\+s\s+board\b|[·•|]\s*alt\+x\s+dismiss\b|\balt\+x\s+dismiss\b|\b\d+\s+posts?\s*[·•|]\s*alt\+s\b|\bctx\s*[·•|]\s*(?:idle|done|reviewing|workin(?:g)?|swarm_wait)\b|\b\d+\s+artifacts?\s*[·•|]\s*\/artifact\s+to\s+review\b|\/artifact\s+to\s+review\b|^\s*(?:⏵⏵\s+bypass\s+permissions\s+on|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts)\b/i;

/** Shared auth / OAuth / API-key modal detector (SSOT shared with `hc.ts`). */
export const AUTH_MODAL_RE =
  /\b(?:please\s+(?:log\s*in|sign\s*in|authenticate)|(?:login|sign[- ]?in|authentication|re-?authentication)\s+required|sign\s+in\s+(?:with|to)\b|log\s+in\s+(?:with|to)\b|waiting\s+for\s+(?:browser\s+)?(?:auth|authentication|login|sign[- ]?in)|authorize\s+in\s+(?:your\s+)?browser|open\s+(?:this|the)\s+url\s+to\s+(?:auth|authenticate|log\s*in|sign\s*in)|(?:enter|paste|provide)\s+(?:your\s+|the\s+)?(?:api\s*key|auth(?:entication)?\s+code|verification\s+code|device\s+code|access\s+token|one-time\s+code)|device\s+code\s*[:：]|verification\s+code\s*[:：]|oauth\s+(?:login|flow|authorization|callback|token\s+expired)|session\s+expired\b.*(?:log\s*in|sign\s*in|auth))\b|请(?:先)?登录|登录以继续|扫码登录|授权登录|等待浏览器(?:授权|登录)|请输入\s*(?:API\s*Key|验证码|授权码)|需要重新(?:登录|认证)/i;

/** Base English/symbol/UI-hint regexes (Chinese approval phrases gated strictly below). */
export const INTERACTIVE_APPROVAL_BASE_RE =
  /\b(?:do you want to (?:proceed|continue|run|edit|create|delete|execute|allow)|would you like to|allow (?:once|always|execution|this tool)|allow tool execution|permission required|approve|reject|yes,?\s*(?:and\s+)?(?:proceed|allow|don't ask again)|press (?:a )?number to choose|chat about this|type your(?: own)? answer|enter to submit answer)\b|\[y\/n\]|\(y\/n\)|是否继续\s*[?？(（\[]|按数字选择|输入.{0,8}回答/i;

export const AGY_MODAL_APPROVAL_BASE_RE =
  /\b(?:do you want to (?:proceed|continue|run|edit|create|delete|execute|allow)|would you like to|allow (?:once|always|execution|this tool|this command)|allow tool execution|permission required|yes,?\s*(?:and\s+)?(?:proceed|allow|don't ask again)|press (?:a )?number to choose|press enter to (?:approve|proceed|confirm|submit)|enter to (?:select|confirm|submit)|space to toggle|use arrow keys|chat about this|type your(?: own)? answer|submit answers?|trust (?:this|the) (?:folder|directory|workspace|files)|do you trust|question \d+\s*(?:of|\/)\s*\d+|esc\s+(?:to\s+)?(?:cancel|reject|decline|dismiss))\b|\b(?:approve\s+plan|proceed)\s*[?？]|\[y\/n\]|\(y\/n\)|↑\/↓|是否继续\s*[?？(（\[]|按数字选择|输入.{0,8}回答/i;

export const INTERACTIVE_PROMPT_TAIL_BASE_RE =
  /\b(?:do you want to (?:proceed|continue|run|edit|create|delete|execute|allow)|allow (?:once|always|execution|this tool|this command)|allow tool execution|permission required|approve\s+(?:plan|this|changes|execution|command)\??|yes,?\s*(?:and\s+)?(?:proceed|allow|don't ask again)|press (?:a )?number to choose|press enter to (?:approve|proceed|confirm|submit)|enter to (?:select|confirm|submit|submit answer)|space to toggle|type your(?: own)? answer|submit answers?|trust (?:this|the) (?:folder|directory|workspace|files)|do you trust)\b|\[\s*y\s*\/\s*n\s*\]|\(\s*y\s*\/\s*n\s*\)|\[\s*yes\s*\/\s*no\s*\]|\(\s*yes\s*\/\s*no\s*\)|是否继续\s*[?？(（\[]|按数字选择|输入.{0,8}回答/i;

export const PERMISSION_MENU_PROMPT_BASE_RE =
  /\b(?:do you want to (?:proceed|continue|run|edit|create|delete|execute|allow|make(?:\s+this\s+edit)?|apply|overwrite|write)|would you like to (?:proceed|continue|run|edit|create|delete|execute|allow|make|apply|overwrite|write)|run the following command|allow (?:once|always|execution|this tool|this command|[^?\n]{0,40}\bto run)|allow tool execution|permission required|approve\s+(?:plan|this|changes|execution|command)\??|trust (?:this|the) (?:folder|directory|workspace|files)|do you trust)\b/i;

const EXPLICIT_PROMPT_CUE_RE =
  /[?？]\s*$|\[\s*(?:y\s*\/\s*n|yes\s*\/\s*no)\s*\]|\(\s*(?:y\s*\/\s*n|yes\s*\/\s*no)\s*\)|\b(?:enter\s+to\s+(?:confirm|select|submit|approve)|press\s+enter|esc\s+to\s+(?:cancel|reject|decline|dismiss)|allow\s+(?:once|always))\b|允许(?:一次|本次|始终)|按数字(?:选择)?/i;

const CN_APPROVAL_MENTION_RE =
  /确认执行|允许执行|是否允许|授权确认|是否继续|是否授权|信任(?:此|该|当前)?(?:目录|文件夹|工作区)/;
const CN_APPROVAL_MENTION_GLOBAL_RE =
  /确认执行|允许执行|是否允许|授权确认|是否继续|是否授权|信任(?:此|该|当前)?(?:目录|文件夹|工作区)/g;
const CN_DECLARATIVE_PREFIX_RE =
  /(?:已|已经|刚才|刚刚|刚|曾经|此前|先前|之前|完成|成功|自动|默认|直接|无需|不需要|不必|不用|不要|不|未|暂未|尚未|不再|不可|不得|禁止|拒绝|免|跳过)(?:完成|需要|进行|自动|直接|通过|决定|检查)?(?:确认执行|允许执行|授权确认|是否允许|是否继续|是否授权)/;
/** Unconditional noun compounds & causal meta-discussion words (prose even when ending with `？`). */
const CN_NARRATIVE_NOUN_COMPOUND_RE =
  /(?:确认执行|允许执行|授权确认)(?:结果|状态|记录|日志|流程|逻辑|机制|弹窗|卡片|按钮|横幅|误报|拦截|回归|测试|用例|人|者)/;
const CN_UNCONDITIONAL_META_RE = /(?:误报|误判|回归|单测|为什么|为何|什么原因)/;
/** Aspect / completion suffixes and policy / doc statements rejected when no prompt cue is present. */
const CN_NARRATIVE_ASPECT_SUFFIX_RE =
  /(?:确认执行|允许执行|授权确认)(?:了|过|完|完毕|后|前|时|中|成功|失败|通过)/;
const CN_NARRATIVE_PUNCT_SUFFIX_RE = /(?:确认执行|允许执行|授权确认)[，、。；！]/;
const CN_POLICY_RESTRICTION_RE = /(?:仅|仅限|只|只能|只有)[^?？\n]{0,16}(?:确认执行|允许执行|授权确认)/;
const CN_STATIC_POLICY_STATEMENT_RE =
  /^(?:[?？☐◆●•▸▶⚠!]\s*)?(?:是否允许|是否确认执行|是否授权|允许执行|确认执行|授权确认)[^\n]{0,80}(?:已在|已写|已经|见\s*[A-Za-z0-9_.\u4e00-\u9fff]|详见|默认|需经|说明|文档|配置|策略|参数|字段|[:：])/;
const PEER_OR_RECEIPT_LINE_RE =
  /(?:^|\s)@[a-z0-9][a-z0-9_-]{0,31}\b|\b(?:Swarm|Agent)\s*\(|^【[^】]{1,24}(?:回执|汇报|播报|状态|进展|日志|总结|通知)】|^(?:[●⏺•○▸▶-]\s*)?[a-z][a-z0-9]*[-_][a-z0-9_-]{0,31}\s*[:：]\s+/i;
const SINGLE_TOKEN_SPEAKER_PREFIX_RE = /^(?:[●⏺•○▸▶-]\s*)?[a-z][a-z0-9]{1,23}\s*[:：]\s+/i;
const CN_META_DISCUSSION_RE = /(?:测试用例|用例|断言|正则|日志|汇报|回执|同步核验|流水线|\bCI\b|\bPR\b|\bcommit\b)/i;
const CN_EXPLICIT_IMPERATIVE_APPROVAL_RE =
  /(?:^|[，,：:\s])(?:请|等待)(?:你|您|人工|用户)?(?:再次)?(?:确认执行|授权确认|允许执行)/;

const CN_STANDALONE_APPROVAL_TITLE_RE =
  /^(?:[?？☐◆●•▸▶⚠!]\s*)?(?:(?:请求|需要|操作|权限|危险操作)?授权确认|确认执行|允许执行)\s*[:：?？]?$/;
const CN_APPROVAL_QUESTION_START_RE =
  /^(?:[?？☐◆●•▸▶⚠!]\s*)?(?:是否允许|是否确认执行|是否授权)(?![^\n]*[，,。；;：:])[^\n]{0,24}$/;
const CN_APPROVAL_WITH_PROMPT_CUE_RE =
  /(?:是否允许|允许执行|是否确认执行|确认执行|是否授权|授权确认)[^。；\n]{0,80}(?:[?？]|吗\s*[?？]?$|\[\s*(?:y\s*\/\s*n|yes\s*\/\s*no)\s*\]|\(\s*(?:y\s*\/\s*n|yes\s*\/\s*no)\s*\)|[（(]\s*(?:回车|enter|y\/n|是\/否))/i;
const CN_CONTINUE_WITH_PROMPT_CUE_RE =
  /是否继续[^。；\n]{0,80}(?:[?？]|吗\s*[?？]?$|\[\s*(?:y\s*\/\s*n|yes\s*\/\s*no)\s*\]|\(\s*(?:y\s*\/\s*n|yes\s*\/\s*no)\s*\))/i;
const CN_APPROVAL_IMPERATIVE_RE =
  /^(?:[?？☐◆●•▸▶⚠!]\s*)?(?:[^。；\n]{0,40}[，,：:\s])?(?:请|等待)(?:你|您|人工|用户)?(?:再次)?(?:确认执行|授权确认|允许执行)[^。；\n]{0,60}$/;
const CN_TRUST_WORKSPACE_PROMPT_RE =
  /(?<!已|未|不|不受|无需|暂未)(?:是否)?信任(?:此|该|当前)?(?:目录|文件夹|工作区)(?:[^。；，,\n]{0,24}(?:[?？]|吗\s*[?？]?$|\[\s*y\s*\/\s*n\s*\]|\(\s*y\s*\/\s*n\s*\))|\s*$)/i;

const QUOTE_PAIRS: ReadonlyArray<[string, string]> = [
  ["`", "`"], ['"', '"'], ["'", "'"], ["「", "」"], ["『", "』"], ["“", "”"],
];

function normalizePromptLine(line: string): string {
  return line.replace(/[│┃║]/g, " ").trim();
}

function isSpanEnclosedInQuotes(line: string, start: number, length: number): boolean {
  const before = line.slice(0, start);
  const after = line.slice(start + length);
  for (const [open, close] of QUOTE_PAIRS) {
    if (open === close) {
      if ((before.split(open).length - 1) % 2 === 1 && after.includes(close)) return true;
    } else if (before.lastIndexOf(open) > before.lastIndexOf(close) && after.includes(close)) {
      return true;
    }
  }
  return false;
}

function areAllCnMentionsQuoted(line: string): boolean {
  let count = 0;
  for (const match of line.matchAll(CN_APPROVAL_MENTION_GLOBAL_RE)) {
    count += 1;
    if (!isSpanEnclosedInQuotes(line, match.index ?? 0, match[0].length)) return false;
  }
  return count > 0;
}

/** True when a `>` / `❯` / `›` line is a choice item, confirm button, or prompt rather than a chat composer. */
export function isSingleConfirmOrChoicePromptLine(line: string): boolean {
  const cleaned = normalizePromptLine(line);
  return CHOICE_OPTION_LINE_RE.test(cleaned) || SINGLE_CONFIRM_BUTTON_RE.test(cleaned) ||
    EXPLICIT_PROMPT_CUE_RE.test(cleaned) || INTERACTIVE_PROMPT_TAIL_BASE_RE.test(cleaned) ||
    AUTH_MODAL_RE.test(cleaned) || matchesInteractiveChineseApprovalPrompt(cleaned);
}

/** Locates the bottom-most rendered framed chat composer (`─── / > ... / ───` or rounded box draft). */
export function findFramedComposerRange(lines: readonly string[]): FramedComposerRange | null {
  if (lines.length < 3) return null;
  const norm = lines.map(normalizePromptLine);
  const minPromptIdx = Math.max(1, norm.length - FRAMED_COMPOSER_SCAN_TAIL_LINES);
  for (let i = norm.length - 2; i >= minPromptIdx; i -= 1) {
    const promptLine = norm[i]!;
    const upperLine = norm[i - 1]!;
    if (!COMPOSER_BORDER_RE.test(upperLine)) continue;
    if (!COMPOSER_PROMPT_LINE_RE.test(promptLine) || isSingleConfirmOrChoicePromptLine(promptLine)) continue;

    let closingIdx = -1;
    let invalidInner = false;
    const maxEnd = Math.min(norm.length - 1, i + FRAMED_COMPOSER_MAX_INNER_LINES);
    for (let end = i + 1; end <= maxEnd; end += 1) {
      const candidate = norm[end]!;
      if (COMPOSER_BORDER_RE.test(candidate)) {
        closingIdx = end;
        break;
      }
      if (isSingleConfirmOrChoicePromptLine(candidate)) {
        invalidInner = true;
        break;
      }
    }
    if (closingIdx < 0 || invalidInner) continue;

    const below = norm.slice(closingIdx + 1);
    const firstFooterIdx = below.findIndex((l) => COMPOSER_FOOTER_MARKER_RE.test(l));
    if (firstFooterIdx >= 0) {
      const hasPromptBetween = below.slice(0, firstFooterIdx).some(
        (l) => !COMPOSER_BORDER_RE.test(l) && !isNonInteractiveFooterOrSwarmLine(l) &&
          (AUTH_MODAL_RE.test(l) || EXPLICIT_PROMPT_CUE_RE.test(l) ||
            matchesStrictInteractivePromptLine(l, INTERACTIVE_PROMPT_TAIL_BASE_RE) ||
            matchesInteractiveChineseApprovalPrompt(l)),
      );
      if (hasPromptBetween) continue;
      return { start: i - 1, end: closingIdx };
    }
    if (closingIdx === i + 1 && (below.length === 0 || below.every(isNonInteractiveFooterOrSwarmLine))) {
      if (EMPTY_COMPOSER_PROMPT_RE.test(promptLine)) return { start: i - 1, end: closingIdx };
      if (BOX_TOP_BORDER_RE.test(upperLine) && BOX_BOTTOM_BORDER_RE.test(norm[closingIdx]!)) {
        return { start: i - 1, end: closingIdx };
      }
    }
  }
  return null;
}

/** True for non-interactive TUI footers, Swarm/Agent/cron status rows, and artifact hints. */
export function isNonInteractiveFooterOrSwarmLine(line: string): boolean {
  const cleaned = normalizePromptLine(line);
  return cleaned.length > 0 && NON_INTERACTIVE_FOOTER_OR_SWARM_RE.test(cleaned);
}

/** Strips lines at/below a detected framed chat composer plus all non-interactive footer/Swarm lines. */
export function filterScannablePromptLines(lines: readonly string[]): string[] {
  const framed = findFramedComposerRange(lines);
  const above = framed ? lines.slice(0, framed.start) : lines;
  return above.filter((line) => !isNonInteractiveFooterOrSwarmLine(line));
}

/** Identifies declarative, past-tense, negated, meta-discussion, quoted, or peer Chinese prose. */
export function isDeclarativeChineseApprovalProse(line: string): boolean {
  const cleaned = normalizePromptLine(line);
  if (!cleaned || !CN_APPROVAL_MENTION_RE.test(cleaned)) return false;
  if (CN_DECLARATIVE_PREFIX_RE.test(cleaned) || CN_NARRATIVE_NOUN_COMPOUND_RE.test(cleaned) ||
    CN_UNCONDITIONAL_META_RE.test(cleaned) || PEER_OR_RECEIPT_LINE_RE.test(cleaned) || areAllCnMentionsQuoted(cleaned)) {
    return true;
  }
  if (!EXPLICIT_PROMPT_CUE_RE.test(cleaned)) {
    const isExplicitImperative = CN_EXPLICIT_IMPERATIVE_APPROVAL_RE.test(cleaned);
    return CN_NARRATIVE_ASPECT_SUFFIX_RE.test(cleaned) ||
      (!isExplicitImperative && CN_NARRATIVE_PUNCT_SUFFIX_RE.test(cleaned)) ||
      CN_POLICY_RESTRICTION_RE.test(cleaned) || CN_STATIC_POLICY_STATEMENT_RE.test(cleaned) ||
      SINGLE_TOKEN_SPEAKER_PREFIX_RE.test(cleaned) || CN_META_DISCUSSION_RE.test(cleaned) || /[。；]\s*$/.test(cleaned);
  }
  return false;
}

/** Positive structural matcher for genuine Chinese interactive approval / workspace-trust prompts. */
export function matchesInteractiveChineseApprovalPrompt(line: string, opts?: { includeContinue?: boolean }): boolean {
  const cleaned = normalizePromptLine(line);
  if (!cleaned || isNonInteractiveFooterOrSwarmLine(cleaned) || isDeclarativeChineseApprovalProse(cleaned)) return false;
  return CN_STANDALONE_APPROVAL_TITLE_RE.test(cleaned) || CN_APPROVAL_QUESTION_START_RE.test(cleaned) ||
    CN_APPROVAL_WITH_PROMPT_CUE_RE.test(cleaned) || CN_APPROVAL_IMPERATIVE_RE.test(cleaned) ||
    CN_TRUST_WORKSPACE_PROMPT_RE.test(cleaned) ||
    ((opts?.includeContinue ?? true) && CN_CONTINUE_WITH_PROMPT_CUE_RE.test(cleaned));
}

/** Unified strict prompt matcher combining footer exclusion, prose guard, and baseRegex matching. */
export function matchesStrictInteractivePromptLine(line: string, baseRegex: RegExp, opts?: { includeContinue?: boolean }): boolean {
  const cleaned = normalizePromptLine(line);
  if (!cleaned || isNonInteractiveFooterOrSwarmLine(cleaned)) return false;

  const includeContinue = opts?.includeContinue ?? baseRegex.source.includes("是否继续");
  if (matchesInteractiveChineseApprovalPrompt(cleaned, { includeContinue })) return true;

  if (isDeclarativeChineseApprovalProse(cleaned)) {
    if (PEER_OR_RECEIPT_LINE_RE.test(cleaned) || CN_NARRATIVE_NOUN_COMPOUND_RE.test(cleaned) ||
      CN_UNCONDITIONAL_META_RE.test(cleaned) || !EXPLICIT_PROMPT_CUE_RE.test(cleaned)) return false;
    return baseRegex.test(cleaned.replace(CN_APPROVAL_MENTION_GLOBAL_RE, " "));
  }
  return baseRegex.test(CN_APPROVAL_MENTION_RE.test(cleaned) ? cleaned.replace(CN_APPROVAL_MENTION_GLOBAL_RE, " ") : cleaned);
}
