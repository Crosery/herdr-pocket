import {
  classifySlashAction,
  isStaleWorkingAfterTurnEnd,
  matchesOptimisticCommand,
  matchesOptimisticCommandInNotes,
  matchesTruncatedOrExpandedUserEcho,
  parseConvPos,
  sameMessage,
  sanitizeAntigravityUserMessageText,
  textWithFiles,
  type AgentStatus,
  type ConvEvent,
} from "@herdr-pocket/protocol";
import type { ChatRow } from "./chatFold";
import { composeTextWithAttachments, stripAttachmentPlaceholders } from "./chatImages";
import { getCachedStringSet, shouldExpireOutgoingSend } from "./chatSendStability";

export interface OutgoingSendLike {
  id: string;
  text: string;
  attachedCount: number;
  uploadedPaths?: string[];
  attachmentPlaceholders?: Array<string | undefined>;
  deliveredText?: string;
  attachedNames?: string[];
  harness?: string;
  /** Snapshot of persisted user row IDs already present before this send was created (prevents historical false-matches). */
  seenUserRowIds?: readonly string[];
  /**
   * Snapshot of ALL persisted timeline row IDs already present when this send was created
   * (including explicit `[]` when the timeline was empty). Serves as a clock-skew-proof positional
   * fence (`-600s` to `+600s`) for both echo dedup and live-step interleaving.
   */
  baselineRowIds?: readonly string[];
  /** Host's exact wall clock (`Date.now()`) returned by `terminal.send` immediately before PTY injection. */
  hostTs?: number;
  /** Latest known Uniflo event ID on the host immediately before PTY injection. */
  baselineEventId?: string;
  /** Latest known monotonic numeric Uniflo `pos` on the host immediately before PTY injection. */
  baselinePos?: number;
  /** Uniflo session key bound on the host immediately before PTY injection. */
  sessionKey?: string;
  /** Delivery mode chosen at send time (`"steer"` = mid-turn soft steer without interrupting the active turn). */
  delivery?: "auto" | "steer" | "interrupt";
  ts: number; sentAt?: number;
  state: "sending" | "sent" | "queued_terminal" | "failed";
}

export interface AgentTurnBusyContext {
  errored?: boolean;
  statusSince?: number;
  events?: readonly ConvEvent[];
  now?: number;
  hasRecentOutgoing?: boolean;
}

const ORPHAN_RUNNING_ROW_MAX_AGE_MS = 12_000;

/** True when the agent is actively executing or streaming a tool/activity turn. */
export function isAgentTurnBusy(
  status: AgentStatus | undefined,
  rows: readonly ChatRow[],
  ctx?: AgentTurnBusyContext,
): boolean {
  if (ctx?.errored) return false;
  const now = ctx?.now ?? Date.now();
  if (status === "working") {
    if (
      ctx?.events &&
      isStaleWorkingAfterTurnEnd({
        status,
        errored: ctx.errored,
        statusSince: ctx.statusSince,
        events: ctx.events,
        now,
        hasRecentOutgoing: ctx.hasRecentOutgoing,
      })
    ) {
      return false;
    }
    return true;
  }
  if (status === "blocked") return false;
  for (let i = rows.length - 1; i >= Math.max(0, rows.length - 3); i -= 1) {
    const r = rows[i];
    if (!r) continue;
    if (r.kind === "assistant" || r.kind === "turn_end" || r.kind === "user") break;
    if ((r.kind === "activity_group" && r.running) || (r.kind === "tool" && r.step.running)) {
      const ts = rowTs(r);
      // Only treat an unmatched running row as live work while `status` is idle/done if it started
      // moments ago (bridging SSE-ahead-of-hc lag). Stale orphaned tool_calls from interrupted turns
      // must never trap the composer in queue mode.
      if (ts > 0 && now - ts > ORPHAN_RUNNING_ROW_MAX_AGE_MS) continue;
      return true;
    }
  }
  return false;
}

const ECHO_PRE_SLACK_MS = 5_000;
const LEGACY_DUP_CLAIM_WINDOW_MS = 15_000;
const SLASH_PRE_SLACK_MS = 10_000;
const AWAIT_REPLY_MS = 60_000;
const DRAIN_COOLDOWN_MS = 3500;

function rowTs(row: ChatRow): number {
  switch (row.kind) {
    case "peer":
    case "user":
    case "assistant":
    case "turn_end":
    case "thinking":
    case "system":
    case "command_result":
    case "compact_notice":
    case "session_reset":
    case "model_switch": case "deliverable":
    case "tool":
      return row.ts;
    case "activity_group":
      return row.endTs;
  }
}

function rowStartTs(row: ChatRow): number {
  switch (row.kind) {
    case "activity_group":
      return row.ts;
    default:
      return rowTs(row);
  }
}

function transcriptForm(row: Extract<ChatRow, { kind: "user" }>): string {
  if (row.matchText) return row.matchText;
  const attached = row.attachedLines ?? [];
  return attached.length > 0
    ? [row.text, ...attached].filter(Boolean).join("\n")
    : row.text;
}

function unescapeShellPath(s: string): string {
  return s.replace(/\\([ ()[\]'"])/g, "$1");
}

function normalizeFuzzyText(s: string): string {
  return s
    .replace(/[\s\u200B-\u200D\uFEFF\u2060\u00AD]+/g, "")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

const ELLIPSIS_SUFFIX_RE = /(?:\.{3,}|…)\s*$/;
const MIN_ELLIPSIZED_PREVIEW_NORM_LEN = 10;
const MIN_COALESCED_SEGMENT_NORM_LEN = 8;
const MIN_EXACT_COALESCED_SEGMENT_NORM_LEN = 2;
const BOUNDARY_CHAR_RE = /[。！？.!?；;：:\n\r]/;
const COALESCED_SENTENCE_SPLIT_RE = /([。！？；;]+)/;
const COALESCED_SENTENCE_DELIM_ONLY_RE = /^[。！？；;]+$/;

export type TextSpan = readonly [number, number];

function spansOverlap(a: TextSpan, b: TextSpan): boolean {
  return a[0] < b[1] && b[0] < a[1];
}

function spansCoverFullRange(spans: readonly TextSpan[], fullNorm: string): boolean {
  const target = Math.max(1, fullNorm.length);
  if (!spans.length) return false;
  const sorted = spans.slice().sort((a, b) => a[0] - b[0]);
  let coveredEnd = 0;
  for (const [start, end] of sorted) {
    while (coveredEnd < start && coveredEnd < fullNorm.length && BOUNDARY_CHAR_RE.test(fullNorm[coveredEnd]!)) {
      coveredEnd += 1;
    }
    if (start > coveredEnd) return false;
    if (end > coveredEnd) coveredEnd = end;
    if (coveredEnd >= target) return true;
  }
  while (coveredEnd < fullNorm.length && BOUNDARY_CHAR_RE.test(fullNorm[coveredEnd]!)) {
    coveredEnd += 1;
  }
  return coveredEnd >= target;
}

const claimedSpansByClaimedIdsRef = new WeakMap<object, Readonly<Record<string, readonly TextSpan[]>>>();

function findUnclaimedSpan(
  hayNorm: string,
  needleNorm: string,
  existingSpans: readonly TextSpan[] | undefined,
  requireBoundary: boolean,
): TextSpan | null {
  if (!hayNorm || !needleNorm || needleNorm.length >= hayNorm.length) return null;
  let from = 0;
  while (from <= hayNorm.length - needleNorm.length) {
    const idx = hayNorm.indexOf(needleNorm, from);
    if (idx < 0) return null;
    const end = idx + needleNorm.length;
    const candidate: TextSpan = [idx, end];
    const atStart = idx === 0;
    const atEnd = end === hayNorm.length;
    const prevBoundary = atStart || BOUNDARY_CHAR_RE.test(hayNorm[idx - 1]!);
    const nextBoundary = atEnd || BOUNDARY_CHAR_RE.test(hayNorm[end]!);
    const boundaryOk = !requireBoundary || atStart || atEnd || (prevBoundary && nextBoundary);
    if (boundaryOk && !(existingSpans?.some((s) => spansOverlap(s, candidate)))) {
      return candidate;
    }
    from = idx + 1;
  }
  return null;
}

/**
 * Matches a candidate against an exact newline-delimited line OR sentence-boundary-delimited
 * segment (`。`/`！`/`？`/`；`/`;`) of a coalesced multi-message transcript row, allowing short
 * CJK/ASCII prompts (`>= MIN_EXACT_COALESCED_SEGMENT_NORM_LEN`) without weakening the
 * `>= MIN_COALESCED_SEGMENT_NORM_LEN` floor for general non-delimited substring searches.
 */
function findExactCoalescedSegmentSpan(
  rowText: string,
  candNorm: string,
  existingSpans?: readonly TextSpan[],
): TextSpan | null {
  if (candNorm.length < MIN_EXACT_COALESCED_SEGMENT_NORM_LEN) return null;

  // Pass 1: exact newline-delimited line segments (e.g. `"快点\n别改测试"`).
  if (/[\r\n]/.test(rowText)) {
    const lineNorms = rowText
      .split(/\r?\n+/)
      .map((seg) => normalizeFuzzyText(seg))
      .filter(Boolean);
    if (lineNorms.length >= 2) {
      let offset = 0;
      for (const segNorm of lineNorms) {
        const span: TextSpan = [offset, offset + segNorm.length];
        offset += segNorm.length;
        if (segNorm === candNorm && !(existingSpans?.some((s) => spansOverlap(s, span)))) {
          return span;
        }
      }
    }
  }

  // Pass 2: exact sentence-boundary punctuation segments (e.g. `"快点。别改测试"`).
  const lines = rowText.split(/\r?\n+/);
  const sentenceSegments: Array<{
    content: string;
    span: TextSpan;
    delim?: string;
  }> = [];
  let offset = 0;
  for (const rawLine of lines) {
    const lineNorm = normalizeFuzzyText(rawLine);
    if (!lineNorm) continue;
    const parts = lineNorm.split(COALESCED_SENTENCE_SPLIT_RE);
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (!part) continue;
      if (COALESCED_SENTENCE_DELIM_ONLY_RE.test(part)) {
        offset += part.length;
        continue;
      }
      const start = offset;
      const end = start + part.length;
      offset = end;
      const nextPart = parts[i + 1];
      const delim = nextPart && COALESCED_SENTENCE_DELIM_ONLY_RE.test(nextPart) ? nextPart : undefined;
      sentenceSegments.push({ content: part, span: [start, end], delim });
    }
  }
  if (sentenceSegments.length >= 2) {
    for (const seg of sentenceSegments) {
      if (seg.content.length < MIN_EXACT_COALESCED_SEGMENT_NORM_LEN) continue;
      if (seg.content === candNorm && !(existingSpans?.some((s) => spansOverlap(s, seg.span)))) {
        return seg.span;
      }
      if (seg.delim) {
        const withFullDelim = seg.content + seg.delim;
        const fullDelimSpan: TextSpan = [seg.span[0], seg.span[1] + seg.delim.length];
        if (withFullDelim === candNorm && !(existingSpans?.some((s) => spansOverlap(s, fullDelimSpan)))) {
          return fullDelimSpan;
        }
        if (seg.delim.length > 1) {
          const withOneDelim = seg.content + seg.delim[0]!;
          const oneDelimSpan: TextSpan = [seg.span[0], seg.span[1] + 1];
          if (withOneDelim === candNorm && !(existingSpans?.some((s) => spansOverlap(s, oneDelimSpan)))) {
            return oneDelimSpan;
          }
        }
      }
    }
  }
  return null;
}

/**
 * Matches an ellipsized TUI-queued preview (`...` / `…`) or a queued message that the agent TUI
 * concatenated together with sibling queued messages into one persisted `user_message`.
 * Returns the exact unclaimed character span in `normalizeFuzzyText(rowText)` so multiple
 * distinct sends merged into one turn all reconcile cleanly while intentional duplicates (`继续` x2)
 * never double-claim the same span.
 */
export function matchCoalescedOrEllipsizedSpan(
  rowText: string,
  candidateText: string,
  existingSpans?: readonly TextSpan[],
): TextSpan | null {
  const trimmedCand = candidateText.trim();
  if (!trimmedCand || trimmedCand.startsWith("/")) return null;
  const hayNorm = normalizeFuzzyText(rowText);
  if (!hayNorm) return null;

  if (ELLIPSIS_SUFFIX_RE.test(trimmedCand)) {
    const strippedPrefix = trimmedCand.replace(ELLIPSIS_SUFFIX_RE, "").trim();
    const prefixNorm = normalizeFuzzyText(strippedPrefix);
    if (prefixNorm.length >= MIN_ELLIPSIZED_PREVIEW_NORM_LEN) {
      if (hayNorm === prefixNorm && !(existingSpans?.some((s) => spansOverlap(s, [0, hayNorm.length])))) {
        return [0, hayNorm.length];
      }
      const span = findUnclaimedSpan(hayNorm, prefixNorm, existingSpans, false);
      if (span && (span[0] === 0 || BOUNDARY_CHAR_RE.test(hayNorm[span[0] - 1]!))) {
        return span;
      }
    }
  }

  const candNorm = normalizeFuzzyText(trimmedCand);
  if (!candNorm) return null;
  const exactSegmentSpan = findExactCoalescedSegmentSpan(rowText, candNorm, existingSpans);
  if (exactSegmentSpan) return exactSegmentSpan;
  if (candNorm.length < MIN_COALESCED_SEGMENT_NORM_LEN) return null;
  return findUnclaimedSpan(hayNorm, candNorm, existingSpans, true);
}

function matchOutgoingSpanInUserRow(
  row: Extract<ChatRow, { kind: "user" }>,
  send: OutgoingSendLike,
  isAttachmentOnly: boolean,
  existingSpans: readonly TextSpan[] | undefined,
): TextSpan | null {
  const said = transcriptForm(row);
  const hayNorm = normalizeFuzzyText(said);
  const fullSpan: TextSpan = [0, Math.max(1, hayNorm.length)];
  const fullFree = !(existingSpans?.some((s) => spansOverlap(s, fullSpan)));

  if (fullFree && (outgoingMatchesUserRow(row, send) || (isAttachmentOnly && attachmentOnlyCanMatchRow(row, send)))) {
    return fullSpan;
  }

  // Coalesced / ellipsized match across multi-message flushes (e.g. Antigravity / Claude concatenating
  // two queued prompts into one persisted `user_message`, or TUI-truncated `...` queue previews).
  const candidates = [send.text, send.deliveredText, stripMediaAndFilePaths(send.text, send.uploadedPaths)].filter(
    (c): c is string => typeof c === "string" && c.trim().length > 0,
  );
  for (const cand of candidates) {
    const span = matchCoalescedOrEllipsizedSpan(said, cand, existingSpans);
    if (span) return span;
  }
  return null;
}

function approxSameLongText(aRaw: string, bRaw: string): boolean {
  const a = normalizeFuzzyText(aRaw);
  const b = normalizeFuzzyText(bRaw);
  if (!a || !b) return false;
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (minLen < 24 || minLen / maxLen < 0.85) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const head = Math.min(18, Math.floor(minLen * 0.35));
  const tail = Math.min(18, Math.floor(minLen * 0.35));
  return a.slice(0, head) === b.slice(0, head) && a.slice(-tail) === b.slice(-tail);
}

function rowHasUploadedPath(row: Extract<ChatRow, { kind: "user" }>, uploadedPaths?: readonly string[]): boolean {
  if (!uploadedPaths?.length) return false;
  const hay = unescapeShellPath(transcriptForm(row));
  for (const p of uploadedPaths) {
    const clean = p.trim();
    if (!clean) continue;
    if (hay.includes(clean)) return true;
    const base = clean.split(/[\\/]/).pop();
    if (base && base.length >= 8 && hay.includes(base) && /\.(?:png|jpe?g|webp|gif|pdf|txt|md|json|csv|mp4|mov)$/i.test(base)) {
      return true;
    }
  }
  return false;
}

const MEDIA_OR_FILE_PATH_RE =
  /(?:file:\/\/[^\s"'`<>]+|@?(?:\/|[A-Za-z]:\\|~\/)(?:[^\s"'`<>]|\\ )+\.(?:png|jpe?g|gif|webp|bmp|avif|svg|heic|mp4|mov|webm|mkv|m4v|pdf|txt|md|json|csv|zip|tar|gz|log|ya?ml|toml|ts|tsx|js|jsx|py|rs|go|sh|docx?|xlsx?|pptx?))(?=$|[\s,;)】）\]"'`])/gi;
const INLINE_MEDIA_TAG_RE =
  /(?:!\[[^\]]*\]\([^)]+\)|\[(?:Image|image|图片|附件|Attached|File|Video|视频)(?:\s*#?\d+|\s+[^\]]{0,80})?\])/g;

/**
 * Strips appended uploaded media/file paths, `file://` URIs, markdown image links, and attachment
 * tag stubs so optimistic caption text matches persisted Uniflo `user_message.text` reliably.
 */
export function stripMediaAndFilePaths(raw: string, uploadedPaths?: readonly string[]): string {
  let s = unescapeShellPath(raw ?? "");
  if (uploadedPaths?.length) {
    for (const p of uploadedPaths) {
      const clean = p.trim();
      if (!clean) continue;
      const variants = [
        `file://${clean}`,
        `"${clean}"`,
        `'${clean}'`,
        `@${clean}`,
        clean,
      ];
      for (const v of variants) {
        if (s.includes(v)) {
          s = s.split(v).join(" ");
        }
      }
    }
  }
  s = stripAttachmentPlaceholders(s);
  s = s.replace(INLINE_MEDIA_TAG_RE, " ");
  s = s.replace(MEDIA_OR_FILE_PATH_RE, " ");
  // Clean up leftover bare quotes/bullets from stripped attachment lines
  s = s
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]\s*)?["']?\s*["']?\s*$/, "").trim())
    .filter(Boolean)
    .join("\n");
  return s.replace(/\s+/g, " ").trim();
}

function hasMediaOrFileToken(raw: string): boolean {
  const s = unescapeShellPath(raw ?? "");
  INLINE_MEDIA_TAG_RE.lastIndex = 0;
  MEDIA_OR_FILE_PATH_RE.lastIndex = 0;
  return INLINE_MEDIA_TAG_RE.test(s) || MEDIA_OR_FILE_PATH_RE.test(s);
}

function outgoingMatchesUserRow(row: Extract<ChatRow, { kind: "user" }>, send: OutgoingSendLike): boolean {
  const said = transcriptForm(row);
  if (outgoingMatchesUserText(said, send)) return true;
  const pathHit = rowHasUploadedPath(row, send.uploadedPaths);
  const sendStripped = stripMediaAndFilePaths(send.text, send.uploadedPaths);
  const sanitizedSaid = sanitizeAntigravityUserMessageText(said).text;
  const rowStripped = stripMediaAndFilePaths(sanitizedSaid, send.uploadedPaths);
  if (pathHit) {
    // Unique per-upload temp paths (e.g. `.../files/t19g/image-147.png`) identify the exact send even if PTY shifted text.
    if (
      !sendStripped ||
      !rowStripped ||
      sameMessage(rowStripped, sendStripped) ||
      approxSameLongText(rowStripped, sendStripped) ||
      matchesTruncatedOrExpandedUserEcho(rowStripped, sendStripped) ||
      matchesTruncatedOrExpandedUserEcho(said, sendStripped)
    ) {
      return true;
    }
    // Even for short captions, sharing the exact uploaded temp path within the echo window proves it's the same turn.
    if (send.uploadedPaths?.some((p) => hayContainsUniqueUpload(said, p))) return true;
  }
  const hasAttachments = send.attachedCount > 0 || Boolean(send.uploadedPaths?.length);
  if (sendStripped && rowStripped) {
    if (
      sameMessage(rowStripped, sendStripped) ||
      approxSameLongText(rowStripped, sendStripped) ||
      matchesTruncatedOrExpandedUserEcho(rowStripped, sendStripped) ||
      matchesTruncatedOrExpandedUserEcho(said, sendStripped)
    ) {
      return true;
    }
  } else if (!sendStripped && hasAttachments && !rowStripped) {
    // Image-only / attachment-only send matched against persisted row whose body is purely media paths/tags.
    if (
      row.attachedCount > 0 ||
      row.attachedLines.length > 0 ||
      pathHit ||
      hasMediaOrFileToken(said)
    ) {
      return true;
    }
  }
  if (approxSameLongText(row.text, send.text)) return true;
  return false;
}

function hayContainsUniqueUpload(said: string, path: string): boolean {
  const clean = path.trim();
  if (!clean) return false;
  return unescapeShellPath(said).includes(clean);
}

function outgoingMatchesUserText(said: string, send: OutgoingSendLike): boolean {
  const hasFiles = send.attachedCount > 0 || Boolean(send.uploadedPaths?.length);
  const unescapedSaid = unescapeShellPath(said);
  if (sameMessage(said, send.text, hasFiles)) return true;
  if (matchesTruncatedOrExpandedUserEcho(said, send.text) || matchesTruncatedOrExpandedUserEcho(unescapedSaid, send.text)) {
    return true;
  }
  if (send.deliveredText) {
    if (sameMessage(said, send.deliveredText, hasFiles)) return true;
    if (sameMessage(unescapedSaid, send.deliveredText, hasFiles)) return true;
    if (
      matchesTruncatedOrExpandedUserEcho(said, send.deliveredText) ||
      matchesTruncatedOrExpandedUserEcho(unescapedSaid, send.deliveredText)
    ) {
      return true;
    }
  }
  const stripped = stripAttachmentPlaceholders(send.text);
  if (stripped !== send.text) {
    if (sameMessage(said, stripped, hasFiles)) return true;
    if (matchesTruncatedOrExpandedUserEcho(said, stripped) || matchesTruncatedOrExpandedUserEcho(unescapedSaid, stripped)) {
      return true;
    }
  }
  if (send.uploadedPaths?.length) {
    const composed = send.attachmentPlaceholders?.some(Boolean)
      ? composeTextWithAttachments(
          send.text,
          send.uploadedPaths.map((path, idx) => ({
            placeholder: send.attachmentPlaceholders?.[idx],
            path,
          })),
        )
      : textWithFiles(send.text, send.uploadedPaths);
    if (sameMessage(said, composed, true)) return true;
    if (sameMessage(unescapedSaid, composed, true)) return true;
    if (matchesTruncatedOrExpandedUserEcho(said, composed) || matchesTruncatedOrExpandedUserEcho(unescapedSaid, composed)) {
      return true;
    }
  }
  return false;
}

export interface ReconcileOutgoingResult<T extends OutgoingSendLike> {
  unmatched: T[];
  matchedIds: string[];
  expiredIds: string[]; matchedRowIdx?: ReadonlyMap<string, number>;
  /** Persisted user row IDs already matched 1:1 to a send in this pass (prevents double-claiming on intentional repeats). */
  claimedRowIds?: string[];
  /** Per-row claimed normalized character spans for partially or coalesced-claimed persisted user rows. */
  claimedSpansByRow?: Record<string, TextSpan[]>;
  awaitingReply: boolean;
}

const EMPTY_RECONCILED: ReconcileOutgoingResult<never> = {
  unmatched: [],
  matchedIds: [],
  expiredIds: [],
  awaitingReply: false,
};

/**
 * Perf fast-path wrapper around `reconcileOutgoingSends`: returns a stable module-constant
 * `EMPTY_RECONCILED` when `sends.length === 0` so 1s `nowTick` updates preserve strict `===` identity.
 */
export function reconcileOutgoingGated<T extends OutgoingSendLike>(
  sends: T[],
  rows: ChatRow[],
  agentStatus: AgentStatus,
  now: number,
  busyOverride?: boolean,
  hostClockOffsetMs?: number,
): ReconcileOutgoingResult<T> {
  if (sends.length === 0) return EMPTY_RECONCILED as ReconcileOutgoingResult<T>;
  return reconcileOutgoingSends(sends, rows, agentStatus, now, busyOverride, hostClockOffsetMs);
}

/** Parses start/end numeric Uniflo `pos` from a desktop `ChatRow`. */
function parseChatRowPosRange(row: ChatRow): { start: number | null; end: number | null } {
  const start = parseConvPos(row.pos);
  const rawEnd = row.kind === "activity_group" ? (row.endPos ?? row.pos) : row.pos;
  const end = parseConvPos(rawEnd);
  return { start: start ?? end, end: end ?? start };
}

/** True when `row` itself or any folded tool/thinking/note entry inside it matches `targetId`. */
function rowTouchesEventId(row: ChatRow, targetId: string): boolean {
  if (row.id === targetId) return true;
  if (row.kind === "activity_group") {
    if (row.tools?.some((t) => t.id === targetId)) return true;
    if (row.entries?.some((en) => en.id === targetId || (en.kind === "tool" && en.step?.id === targetId))) {
      return true;
    }
  }
  return false;
}

function findRowIdxByEventId(rows: readonly ChatRow[], targetId: string | undefined): number {
  if (!targetId) return -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rowTouchesEventId(rows[i]!, targetId)) return i;
  }
  return -1;
}

function findLastDesktopBaselineIdx(rows: readonly ChatRow[], baselineIds: readonly string[]): number {
  if (!baselineIds.length) return -1;
  const set = getCachedStringSet(baselineIds);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i]!;
    if (set.has(r.id)) return i;
    if (r.kind === "activity_group") {
      if (r.tools?.some((t) => set.has(t.id))) return i;
      if (r.entries?.some((en) => set.has(en.id) || (en.kind === "tool" && en.step && set.has(en.step.id)))) {
        return i;
      }
    }
  }
  return -1;
}

const LEGACY_UNANCHORED_TRAILING_SKEW_MS = 12 * 60_000;

/** True when a persisted user row at `userIdx` already has a completed reply strictly before `sendTs`. */
function isHistoricalCompletedUserRow(rows: readonly ChatRow[], userIdx: number, sendTs: number): boolean {
  for (let j = userIdx + 1; j < rows.length; j += 1) {
    const next = rows[j]!;
    if (next.kind === "user") {
      const nextTs = rowTs(next);
      return nextTs > 0 && nextTs < sendTs - 2_000;
    }
    if (next.kind === "assistant" || next.kind === "turn_end") {
      const nextTs = rowTs(next);
      if (nextTs > 0 && nextTs < sendTs - 2_000) return true;
    }
  }
  return false;
}

function attachmentOnlyCanMatchRow(row: Extract<ChatRow, { kind: "user" }>, send: OutgoingSendLike): boolean {
  const rowStripped = stripMediaAndFilePaths(transcriptForm(row), send.uploadedPaths);
  if (rowStripped) return false;
  if (send.uploadedPaths?.length && row.attachedLines.length > 0) {
    return rowHasUploadedPath(row, send.uploadedPaths);
  }
  return true;
}

function resolveBaselineSet(send: OutgoingSendLike): ReadonlySet<string> | null {
  if (send.baselineRowIds === undefined && send.seenUserRowIds === undefined) return null;
  if (send.baselineRowIds !== undefined && !send.seenUserRowIds?.length) return getCachedStringSet(send.baselineRowIds);
  if (send.baselineRowIds === undefined && send.seenUserRowIds !== undefined) return getCachedStringSet(send.seenUserRowIds);
  const merged = new Set<string>(send.baselineRowIds);
  if (send.seenUserRowIds) for (const id of send.seenUserRowIds) merged.add(id);
  return merged;
}

function canLegacyDesktopRowMatchSend(args: {
  send: OutgoingSendLike;
  rows: readonly ChatRow[];
  rowIdx: number;
  agentStatus: AgentStatus;
  effectiveClockOffsetMs: number;
}): boolean {
  const { send, rows, rowIdx, agentStatus, effectiveClockOffsetMs } = args;
  const r = rows[rowIdx]!;
  // Host-authoritative `hostTs` (host wall clock) or legacy skew-adjusted client timestamp.
  const hasHostTs = typeof send.hostTs === "number" && Number.isFinite(send.hostTs) && send.hostTs > 0;
  const effectiveSendTs = hasHostTs ? send.hostTs! : send.ts - effectiveClockOffsetMs;
  const rTs = rowTs(r);

  if (rTs === 0 || (rTs >= effectiveSendTs - ECHO_PRE_SLACK_MS && !isHistoricalCompletedUserRow(rows, rowIdx, effectiveSendTs))) {
    return true;
  }

  // Legacy fallback when old hostd returned no `hostTs` and no baseline was captured:
  // allow unambiguous trailing active user turn (no later user or completed reply).
  if (!hasHostTs && r.kind === "user" && Math.abs(effectiveSendTs - rTs) <= LEGACY_UNANCHORED_TRAILING_SKEW_MS) {
    let hasLaterUser = false;
    let hasCompletedReply = false;
    let hasLiveActivityAfter = false;
    for (let j = rowIdx + 1; j < rows.length; j += 1) {
      const later = rows[j]!;
      if (later.kind === "user") {
        hasLaterUser = true;
        break;
      }
      if (later.kind === "assistant" || later.kind === "turn_end") {
        hasCompletedReply = true;
        break;
      }
      if (later.kind === "thinking" || later.kind === "tool" || later.kind === "activity_group") {
        hasLiveActivityAfter = true;
      }
    }
    if (!hasLaterUser && !hasCompletedReply && (agentStatus === "working" || rowIdx === rows.length - 1 || hasLiveActivityAfter)) {
      return true;
    }
  }

  return false;
}

/**
 * Reconciles optimistic outgoing messages against folded timeline rows so
 * confirmed user turns drop without duplicate bubbles and recent replies clear awaiting state.
 */
export function reconcileOutgoingSends<T extends OutgoingSendLike>(
  sends: T[],
  rows: ChatRow[],
  agentStatus: AgentStatus,
  now: number,
  busyOverride?: boolean,
  hostClockOffsetMs?: number,
): ReconcileOutgoingResult<T> {
  const claimed = new Set<number>();
  const claimedSpansByRow = new Map<number, TextSpan[]>();
  const recordRowClaim = (rowIdx: number, span: TextSpan, fullNorm: string) => {
    const list = claimedSpansByRow.get(rowIdx);
    if (list) list.push(span);
    else claimedSpansByRow.set(rowIdx, [span]);
    if (spansCoverFullRange(claimedSpansByRow.get(rowIdx)!, fullNorm)) {
      claimed.add(rowIdx);
    }
  };
  const matchedIds: string[] = [];
  const expiredIds: string[] = [];
  const unmatched: T[] = [];
  const matchedRowIdx = new Map<string, number>();

  const users = rows
    .map((r, i) => ({ r, i }))
    .filter((x): x is { r: Extract<ChatRow, { kind: "user" }>; i: number } => x.r.kind === "user");
  const anyUserHasNumericPos = users.some(({ r }) => parseChatRowPosRange(r).start !== null);

  // Estimate client-vs-host clock offset from any sends carrying `hostTs`, falling back to `hostClockOffsetMs`.
  const skewSamples: number[] = [];
  for (const s of sends) {
    if (typeof s.hostTs === "number" && Number.isFinite(s.hostTs) && s.hostTs > 0 && s.ts > 0) {
      skewSamples.push(s.ts - s.hostTs);
    }
  }
  const effectiveClockOffsetMs = skewSamples.length
    ? skewSamples.sort((a, b) => a - b)[Math.floor(skewSamples.length / 2)]!
    : typeof hostClockOffsetMs === "number" && Number.isFinite(hostClockOffsetMs)
      ? hostClockOffsetMs
      : 0;

  const busyNow = busyOverride ?? isAgentTurnBusy(agentStatus, rows, { now });

  for (const send of sends) {
    if (send.state === "failed") {
      unmatched.push(send);
      continue;
    }

    const baselineSet = resolveBaselineSet(send);
    const baseEventIdx = findRowIdxByEventId(rows, send.baselineEventId);
    const hasServerPos = typeof send.baselinePos === "number" && Number.isFinite(send.baselinePos);
    const hasPositionalBaseline = baselineSet !== null || baseEventIdx >= 0 || (hasServerPos && anyUserHasNumericPos);
    const isSlash = send.text.trim().startsWith("/");
    const isAttachmentOnly = !stripMediaAndFilePaths(send.text, send.uploadedPaths) && (send.attachedCount > 0 || Boolean(send.uploadedPaths?.length));
    let hitIdx = -1;
    let hitSpan: TextSpan | null = null;
    let hitFullNorm = "";
    const userHit = users.find(({ r, i }) => {
      if (claimed.has(i)) return false;
      if (baselineSet?.has(r.id)) return false;
      if (send.baselineEventId && rowTouchesEventId(r, send.baselineEventId)) return false;
      if (hasServerPos) {
        const rp = parseChatRowPosRange(r).start;
        if (rp !== null) {
          if (rp <= send.baselinePos!) return false;
        } else if (baseEventIdx >= 0 && i <= baseEventIdx) {
          return false;
        }
      } else if (baseEventIdx >= 0 && i <= baseEventIdx) {
        return false;
      }
      if (!hasPositionalBaseline) {
        if (
          !canLegacyDesktopRowMatchSend({
            send,
            rows,
            rowIdx: i,
            agentStatus,
            effectiveClockOffsetMs,
          })
        ) {
          return false;
        }
      }
      const span = matchOutgoingSpanInUserRow(r, send, isAttachmentOnly, claimedSpansByRow.get(i));
      if (!span) return false;
      hitSpan = span;
      hitFullNorm = normalizeFuzzyText(transcriptForm(r));
      return true;
    });
    if (userHit) {
      hitIdx = userHit.i;
    } else if (!hasPositionalBaseline && (send.state === "sending" || send.state === "sent" || send.state === "queued_terminal")) {
      // Legacy callers without positional baseline: collapse accidental duplicate optimistic copies
      // for an already-claimed persisted user turn within the legacy echo window.
      const effSendTs =
        typeof send.hostTs === "number" && Number.isFinite(send.hostTs) && send.hostTs > 0
          ? send.hostTs
          : send.ts - effectiveClockOffsetMs;
      const dupClaimed = users.find(
        ({ r, i }) =>
          claimed.has(i) &&
          ((r.ts ?? 0) === 0 || Math.abs((r.ts ?? 0) - effSendTs) <= LEGACY_DUP_CLAIM_WINDOW_MS) &&
          outgoingMatchesUserRow(r, send),
      );
      if (dupClaimed) {
        matchedIds.push(send.id);
        matchedRowIdx.set(send.id, dupClaimed.i);
        continue;
      }
    }
    if (hitIdx < 0 && isSlash) {
      const effSendTs =
        typeof send.hostTs === "number" && Number.isFinite(send.hostTs) && send.hostTs > 0
          ? send.hostTs
          : send.ts - effectiveClockOffsetMs;
      hitIdx = rows.findIndex((r, i) => {
        if (claimed.has(i)) return false;
        if (hasServerPos) {
          const rp = parseChatRowPosRange(r).start;
          if (rp !== null && rp <= send.baselinePos!) return false;
        }
        if (baseEventIdx >= 0 && i <= baseEventIdx) return false;
        const ts = rowTs(r);
        if (!hasServerPos && baseEventIdx < 0 && ts > 0 && ts < effSendTs - SLASH_PRE_SLACK_MS) return false;
        if (r.kind === "activity_group") {
          return matchesOptimisticCommandInNotes(send.text, r.notes);
        }
        return matchesOptimisticCommand(send.text, {
          kind: r.kind,
          summary:
            r.kind === "system" || r.kind === "compact_notice" || r.kind === "session_reset"
              ? r.summary
              : r.kind === "command_result"
                ? r.command
                : undefined,
          text:
            r.kind === "user" || r.kind === "system" || r.kind === "command_result" || r.kind === "compact_notice"
              ? r.text
              : r.kind === "session_reset"
                ? r.command
                : undefined,
          label: r.kind === "model_switch" ? r.label : undefined,
        });
      });
    }

    if (hitIdx >= 0) {
      if (hitSpan) {
        recordRowClaim(hitIdx, hitSpan, hitFullNorm);
      } else {
        claimed.add(hitIdx);
      }
      matchedIds.push(send.id);
      matchedRowIdx.set(send.id, hitIdx);
      continue;
    }

    if (shouldExpireOutgoingSend(send, { agentStatus, busyNow, now })) {
      expiredIds.push(send.id);
      continue;
    }

    unmatched.push(send);
  }

  let awaitingReply = false;
  const nonFailed = sends.filter((s) => s.state !== "failed");
  const lastSend = nonFailed.reduce<T | undefined>(
    (best, cur) => (!best || cur.ts > best.ts ? cur : best),
    undefined,
  );
  if (
    lastSend &&
    lastSend.state !== "queued_terminal" &&
    !busyNow &&
    now - lastSend.ts < AWAIT_REPLY_MS &&
    (agentStatus !== "blocked" || now - lastSend.ts < 15_000)
  ) {
    const matchedAt = matchedRowIdx.get(lastSend.id);
    const parsedSlash = classifySlashAction(lastSend.text, lastSend.harness, {
      hasAttachments: lastSend.attachedCount > 0,
    });
    const isSlashLast = lastSend.text.trim().startsWith("/");
    if ((parsedSlash && !parsedSlash.expectsAssistantReply) || (isSlashLast && matchedAt !== undefined)) {
      awaitingReply = false;
    } else {
      const effLastTs =
        typeof lastSend.hostTs === "number" && Number.isFinite(lastSend.hostTs) && lastSend.hostTs > 0
          ? lastSend.hostTs
          : lastSend.ts - effectiveClockOffsetMs;
      const hasReplyAfter =
        matchedAt !== undefined
          ? rows.some(
              (r, i) =>
                i > matchedAt &&
                r.kind !== "user" &&
                r.kind !== "system" &&
                r.kind !== "model_switch" &&
                r.kind !== "compact_notice" &&
                r.kind !== "session_reset",
            )
          : rows.some((r) => {
              if (
                r.kind === "user" ||
                r.kind === "system" ||
                r.kind === "model_switch" ||
                r.kind === "compact_notice" ||
                r.kind === "session_reset"
              ) {
                return false;
              }
              if (typeof lastSend.baselinePos === "number" && Number.isFinite(lastSend.baselinePos)) {
                const rp = parseChatRowPosRange(r).end;
                if (rp !== null) return rp > lastSend.baselinePos;
              }
              return rowTs(r) >= effLastTs;
            });
      awaitingReply = !hasReplyAfter;
    }
  }

  const claimedRowIds = [...claimed]
    .map((idx) => rows[idx]?.id)
    .filter((id): id is string => Boolean(id));
  const claimedSpansByRowId: Record<string, TextSpan[]> = {};
  let hasClaimedSpans = false;
  for (const [idx, spans] of claimedSpansByRow.entries()) {
    const id = rows[idx]?.id;
    if (id && spans.length > 0) {
      claimedSpansByRowId[id] = spans.slice();
      hasClaimedSpans = true;
    }
  }
  if (hasClaimedSpans) {
    claimedSpansByClaimedIdsRef.set(claimedRowIds, claimedSpansByRowId);
  }
  return {
    unmatched,
    matchedIds, expiredIds, matchedRowIdx,
    claimedRowIds,
    ...(hasClaimedSpans ? { claimedSpansByRow: claimedSpansByRowId } : {}),
    awaitingReply,
  };
}

/**
 * Deduplicates ephemeral TUI-captured command cards (`capturedByAgent`) against persisted
 * transcript `command_result` rows (preventing Claude `/cost` & `/context` double cards).
 */
export function dedupeCapturedAgainstRows<
  C extends { id: string; command: string; output: string; ts: number },
>(captured: readonly C[], rows: readonly ChatRow[]): C[] {
  if (captured.length === 0) return [];
  const cmdRows = rows.filter((r): r is Extract<ChatRow, { kind: "command_result" }> => r.kind === "command_result");
  if (cmdRows.length === 0) return [...captured];

  const cmdToken = (raw: string): string => {
    const m = /^\s*(\/[A-Za-z0-9_.:-]+)/.exec(raw);
    return m ? m[1]!.toLowerCase() : "";
  };
  const compact = (raw: string): string => raw.replace(/\s+/g, "").toLowerCase();

  return captured.filter((cap) => {
    const capTok = cmdToken(cap.command);
    const capBody = compact(cap.output);
    return !cmdRows.some((row) => {
      if (row.ts > 0 && cap.ts > 0 && Math.abs(row.ts - cap.ts) > 30_000) return false;
      const rowTok = cmdToken(row.command);
      if (capTok && rowTok && capTok === rowTok) return true;
      if (capBody.length >= 12) {
        const rowBody = compact(row.text);
        if (rowBody.length >= 12) {
          const probe = capBody.slice(0, Math.min(36, capBody.length));
          const rowProbe = rowBody.slice(0, Math.min(36, rowBody.length));
          if (rowBody.includes(probe) || capBody.includes(rowProbe)) return true;
        }
      }
      return false;
    });
  });
}

export type TimelineItem<T extends OutgoingSendLike> =
  | { kind: "row"; row: ChatRow }
  | { kind: "outgoing"; send: T };

/**
 * Resolves the deterministic causal insertion index for an optimistic send using ALL available
 * structural watermarks (`baselinePos`, `baselineEventId`, `baselineRowIds`).
 * Combines every present anchor via `Math.max` so a baseline row without `pos` is never skipped
 * or jumped over when other rows carry numeric `pos` (ZERO time comparisons, clock-skew-proof).
 */
function resolveCausalBaselineTargetIdx(
  rows: readonly ChatRow[],
  send: OutgoingSendLike,
  anyRowHasNumericPos: boolean,
): number | null {
  let targetIdx: number | null = null;

  if (typeof send.baselinePos === "number" && Number.isFinite(send.baselinePos) && anyRowHasNumericPos) {
    let lastPosIdx = -1;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const range = parseChatRowPosRange(rows[i]!);
      const rowEnd = range.end ?? range.start;
      if (rowEnd !== null && rowEnd <= send.baselinePos) {
        lastPosIdx = i;
        break;
      }
    }
    while (
      lastPosIdx >= 0 &&
      lastPosIdx + 1 < rows.length &&
      rows[lastPosIdx + 1]!.kind === "turn_end" &&
      parseChatRowPosRange(rows[lastPosIdx + 1]!).start === null
    ) {
      lastPosIdx += 1;
    }
    targetIdx = lastPosIdx >= 0 ? lastPosIdx + 1 : 0;
  }

  if (send.baselineEventId) {
    const baseEventIdx = findRowIdxByEventId(rows, send.baselineEventId);
    if (baseEventIdx >= 0) {
      targetIdx = targetIdx === null ? baseEventIdx + 1 : Math.max(targetIdx, baseEventIdx + 1);
    }
  }

  if (send.baselineRowIds !== undefined) {
    const lastBaseIdx = findLastDesktopBaselineIdx(rows, send.baselineRowIds);
    if (lastBaseIdx >= 0) {
      targetIdx = targetIdx === null ? lastBaseIdx + 1 : Math.max(targetIdx, lastBaseIdx + 1);
    } else if (targetIdx === null) {
      targetIdx = 0;
    }
  }

  return targetIdx;
}

/**
 * True when `rawTargetIdx` sits inside an open, unfinished turn (i.e. the most recent substantive
 * row before `rawTargetIdx` is a `user` turn, live thinking/tool activity, or a partial streaming
 * `assistant` reply rather than a completed `assistant` reply, `turn_end`, or `session_reset`).
 */
function isMidTurnDesktopBaseline(rows: readonly ChatRow[], rawTargetIdx: number): boolean {
  if (rawTargetIdx <= 0) return false;
  for (let j = Math.min(rawTargetIdx - 1, rows.length - 1); j >= 0; j -= 1) {
    const r = rows[j]!;
    if (
      r.kind === "system" ||
      r.kind === "model_switch" ||
      r.kind === "compact_notice" ||
      r.kind === "command_result"
    ) {
      continue;
    }
    if (r.kind === "turn_end" || r.kind === "session_reset") return false;
    if (r.kind === "assistant") return Boolean(r.partial);
    return true;
  }
  return false;
}

function isMidTurnStepBaseline(rows: readonly ChatRow[], rawTargetIdx: number): boolean {
  if (rawTargetIdx <= 0) return false;
  for (let j = Math.min(rawTargetIdx - 1, rows.length - 1); j >= 0; j -= 1) {
    const r = rows[j]!;
    if (
      r.kind === "system" ||
      r.kind === "model_switch" ||
      r.kind === "compact_notice" ||
      r.kind === "command_result"
    ) {
      continue;
    }
    if (r.kind === "turn_end" || r.kind === "session_reset" || r.kind === "user") return false;
    if (r.kind === "assistant") return Boolean(r.partial);
    return true;
  }
  return false;
}

function hasTurnCloseAfter(rows: readonly ChatRow[], rawTargetIdx: number): boolean {
  for (let i = rawTargetIdx; i < rows.length; i += 1) {
    const r = rows[i]!;
    if (r.kind === "user" || r.kind === "session_reset") return false;
    if (r.kind === "turn_end" || (r.kind === "assistant" && !r.partial)) return true;
  }
  return false;
}

function shouldAdvanceMidTurnSend(
  send: OutgoingSendLike,
  rows: readonly ChatRow[],
  rawTargetIdx: number,
): boolean {
  if (send.delivery === "interrupt") return false;
  if (send.delivery === "steer") return isMidTurnDesktopBaseline(rows, rawTargetIdx);
  return isMidTurnStepBaseline(rows, rawTargetIdx) && hasTurnCloseAfter(rows, rawTargetIdx);
}

/**
 * Anchors a mid-turn `delivery === "steer"` optimistic send at the end of the open turn it was
 * injected into (below that turn's in-progress steps/reply and closing `turn_end`, but still above
 * any subsequent turn's rows) so the steer bubble never jumps above Turn 1's reply and teleports on echo.
 */
function advanceDesktopSteerPastOpenTurn(rows: readonly ChatRow[], rawTargetIdx: number): number {
  for (let i = rawTargetIdx; i < rows.length; i += 1) {
    const r = rows[i]!;
    if (r.kind === "user" || r.kind === "session_reset") break;
    if (r.kind === "turn_end") return i + 1;
  }
  for (let i = rawTargetIdx; i < rows.length; i += 1) {
    const r = rows[i]!;
    if (r.kind === "user" || r.kind === "session_reset") return i;
    if (r.kind === "assistant" && !r.partial) return i + 1;
  }
  return rows.length;
}

/**
 * Interleaves unconfirmed optimistic `outgoing` sends chronologically/causally inside the timeline
 * so live assistant steps/thinking/replies NEVER render above the triggering prompt under arbitrary
 * cross-machine clock skew (including ±24 hours and ±1 year).
 *
 * Also enforces a final render-layer hard invariant: no non-failed pending send may remain rendered
 * if a non-baseline persisted `user` row with the same normalized message (post-media-path-strip)
 * is already present in `rows`.
 */
export function interleaveOptimisticSends<T extends OutgoingSendLike>(
  rows: ChatRow[],
  unmatched: T[],
  alreadyClaimedUserRowIds?: readonly string[] | ReadonlySet<string>,
  hostClockOffsetMs?: number,
  alreadyClaimedSpansByRow?: ReadonlyMap<string, readonly TextSpan[]> | Readonly<Record<string, readonly TextSpan[]>>,
): TimelineItem<T>[] {
  if (!unmatched.length) {
    return rows.map((row) => ({ kind: "row", row }));
  }

  const skewSamples: number[] = [];
  for (const s of unmatched) {
    if (typeof s.hostTs === "number" && Number.isFinite(s.hostTs) && s.hostTs > 0 && s.ts > 0) {
      skewSamples.push(s.ts - s.hostTs);
    }
  }
  const effectiveClockOffsetMs = skewSamples.length
    ? skewSamples.sort((a, b) => a - b)[Math.floor(skewSamples.length / 2)]!
    : typeof hostClockOffsetMs === "number" && Number.isFinite(hostClockOffsetMs)
      ? hostClockOffsetMs
      : 0;

  // Final render-layer hard invariant: drop any non-failed pending send whose post-watermark
  // persisted user echo is already present in `rows` (1:1 claim, excluding rows and spans already
  // claimed by earlier matched sends so intentional consecutive repeats or coalesced rows stay intact).
  const userRows = rows
    .map((r, i) => ({ r, i }))
    .filter((x): x is { r: Extract<ChatRow, { kind: "user" }>; i: number } => x.r.kind === "user");
  const renderClaimedUsers = new Set<string>(alreadyClaimedUserRowIds ?? []);
  const renderClaimedSpans = new Map<string, TextSpan[]>();
  const seededSpansSource =
    alreadyClaimedSpansByRow ??
    (alreadyClaimedUserRowIds ? claimedSpansByClaimedIdsRef.get(alreadyClaimedUserRowIds) : undefined);
  if (seededSpansSource instanceof Map) {
    for (const [rowId, spans] of seededSpansSource.entries()) {
      if (spans.length > 0) renderClaimedSpans.set(rowId, spans.slice());
    }
  } else if (seededSpansSource) {
    for (const [rowId, spans] of Object.entries(seededSpansSource)) {
      if (spans && spans.length > 0) renderClaimedSpans.set(rowId, spans.slice());
    }
  }
  const guardedUnmatched = unmatched.filter((send) => {
    if (send.state === "failed") return true;
    const baselineSet = resolveBaselineSet(send);
    const baseEventIdx = findRowIdxByEventId(rows, send.baselineEventId);
    const hasServerPos = typeof send.baselinePos === "number" && Number.isFinite(send.baselinePos);
    const hasHostTs = typeof send.hostTs === "number" && Number.isFinite(send.hostTs) && send.hostTs > 0;
    if (!baselineSet && !hasServerPos && baseEventIdx < 0 && !hasHostTs) return true;
    const isAttachmentOnly =
      !stripMediaAndFilePaths(send.text, send.uploadedPaths) &&
      (send.attachedCount > 0 || Boolean(send.uploadedPaths?.length));
    for (const { r, i } of userRows) {
      if (renderClaimedUsers.has(r.id)) continue;
      if (baselineSet?.has(r.id)) continue;
      if (send.baselineEventId && rowTouchesEventId(r, send.baselineEventId)) continue;
      if (hasServerPos) {
        const rp = parseChatRowPosRange(r).start;
        if (rp !== null) {
          if (rp <= send.baselinePos!) continue;
        } else if (baseEventIdx >= 0 && i <= baseEventIdx) {
          continue;
        } else if (!baselineSet && baseEventIdx < 0 && hasHostTs) {
          const rTs = r.ts ?? 0;
          if (rTs > 0 && (rTs < send.hostTs! - ECHO_PRE_SLACK_MS || isHistoricalCompletedUserRow(rows, i, send.hostTs!))) {
            continue;
          }
        } else if (!baselineSet && baseEventIdx < 0) {
          continue;
        }
      } else if (baseEventIdx >= 0) {
        if (i <= baseEventIdx) continue;
      } else if (!baselineSet && hasHostTs) {
        const rTs = r.ts ?? 0;
        if (rTs > 0 && (rTs < send.hostTs! - ECHO_PRE_SLACK_MS || isHistoricalCompletedUserRow(rows, i, send.hostTs!))) {
          continue;
        }
      }
      const span = matchOutgoingSpanInUserRow(r, send, isAttachmentOnly, renderClaimedSpans.get(r.id));
      if (span) {
        const list = renderClaimedSpans.get(r.id);
        if (list) list.push(span);
        else renderClaimedSpans.set(r.id, [span]);
        const fullNorm = normalizeFuzzyText(transcriptForm(r));
        if (spansCoverFullRange(renderClaimedSpans.get(r.id)!, fullNorm)) {
          renderClaimedUsers.add(r.id);
        }
        return false;
      }
    }
    return true;
  });

  if (!guardedUnmatched.length) {
    return rows.map((row) => ({ kind: "row", row }));
  }

  const activeSends = guardedUnmatched.filter((s) => s.state !== "queued_terminal").sort((a, b) => a.ts - b.ts);
  const tailQueuedSends = guardedUnmatched.filter((s) => s.state === "queued_terminal").sort((a, b) => a.ts - b.ts);

  if (!activeSends.length) {
    return [
      ...rows.map((row) => ({ kind: "row" as const, row })),
      ...tailQueuedSends.map((send) => ({ kind: "outgoing" as const, send })),
    ];
  }

  const anyRowHasNumericPos = rows.some((r) => parseChatRowPosRange(r).start !== null);

  // Causal positional fast-path (clock-skew-proof across ±1 year, ZERO inline time literals):
  // When every active send carries a server `baselinePos`, anchored `baselineEventId`, or client `baselineRowIds`,
  // place each send strictly after its causal watermark so subsequent live steps ALWAYS render below the prompt.
  const allHaveBaselineRows = activeSends.every(
    (s) =>
      (typeof s.baselinePos === "number" && Number.isFinite(s.baselinePos) && anyRowHasNumericPos) ||
      (Boolean(s.baselineEventId) && findRowIdxByEventId(rows, s.baselineEventId) >= 0) ||
      s.baselineRowIds !== undefined,
  );
  if (allHaveBaselineRows) {
    const insertBeforeIdx = new Map<number, T[]>();
    const appendAtEnd: T[] = [];
    let minInsertIdx = 0;
    for (const send of activeSends) {
      let rawTargetIdx = resolveCausalBaselineTargetIdx(rows, send, anyRowHasNumericPos) ?? 0;
      if (shouldAdvanceMidTurnSend(send, rows, rawTargetIdx)) {
        rawTargetIdx = advanceDesktopSteerPastOpenTurn(rows, rawTargetIdx);
      }
      const targetIdx = Math.max(minInsertIdx, Math.min(rows.length, rawTargetIdx));
      minInsertIdx = targetIdx;
      if (targetIdx >= rows.length) {
        appendAtEnd.push(send);
      } else {
        const bucket = insertBeforeIdx.get(targetIdx);
        if (bucket) bucket.push(send);
        else insertBeforeIdx.set(targetIdx, [send]);
      }
    }
    const out: TimelineItem<T>[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const before = insertBeforeIdx.get(i);
      if (before) {
        for (const send of before) out.push({ kind: "outgoing", send });
      }
      out.push({ kind: "row", row: rows[i]! });
    }
    for (const send of appendAtEnd) out.push({ kind: "outgoing", send });
    for (const qSend of tailQueuedSends) out.push({ kind: "outgoing", send: qSend });
    return out;
  }

  const effectiveSendTsOf = (s: T): number =>
    typeof s.hostTs === "number" && Number.isFinite(s.hostTs) && s.hostTs > 0
      ? s.hostTs
      : s.ts - effectiveClockOffsetMs;
  const firstSendTs = effectiveSendTsOf(activeSends[0]!);

  // Helper: whether an assistant row at `idx` replies to a persisted `user` row in the same turn
  // (no `turn_end` between them), so a follow-up send must stay BELOW it instead of jumping above it.
  const assistantRepliesToPersistedUser = (idx: number): boolean => {
    for (let j = idx - 1; j >= 0; j -= 1) {
      const prev = rows[j]!;
      if (prev.kind === "turn_end") return false;
      if (prev.kind === "user") return true;
    }
    return false;
  };

  // Mixed / legacy fallback: per-send causal anchor where present, else hostTs / skew-adjusted timestamp placement.
  const insertBeforeIdx = new Map<number, T[]>();
  const appendAtEnd: T[] = [];
  let minInsertIdx = 0;

  for (const send of activeSends) {
    let targetIdx: number | null = resolveCausalBaselineTargetIdx(rows, send, anyRowHasNumericPos);

    if (targetIdx === null) {
      const effSendTs = send === activeSends[0] ? firstSendTs : effectiveSendTsOf(send);
      let anchorIdx = -1;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const r = rows[i]!;
        const rTs = rowTs(r);
        if (
          (r.kind === "user" ||
            r.kind === "turn_end" ||
            r.kind === "command_result" ||
            r.kind === "compact_notice" ||
            r.kind === "session_reset") &&
          rTs <= effSendTs
        ) {
          anchorIdx = i;
          break;
        }
        if (
          r.kind === "assistant" &&
          !r.partial &&
          (rTs === 0 || rTs < effSendTs) &&
          assistantRepliesToPersistedUser(i)
        ) {
          anchorIdx = i;
          break;
        }
      }
      targetIdx = rows.length;
      for (let i = anchorIdx + 1; i < rows.length; i += 1) {
        const rTs = rowStartTs(rows[i]!);
        if (rTs === 0 || (rTs > 0 && rTs >= effSendTs - 1000)) {
          targetIdx = i;
          break;
        }
      }
    }

    if (shouldAdvanceMidTurnSend(send, rows, targetIdx)) {
      targetIdx = advanceDesktopSteerPastOpenTurn(rows, targetIdx);
    }

    const clamped = Math.max(minInsertIdx, Math.min(rows.length, targetIdx));
    minInsertIdx = clamped;
    if (clamped >= rows.length) {
      appendAtEnd.push(send);
    } else {
      const bucket = insertBeforeIdx.get(clamped);
      if (bucket) bucket.push(send);
      else insertBeforeIdx.set(clamped, [send]);
    }
  }

  const out: TimelineItem<T>[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const before = insertBeforeIdx.get(i);
    if (before) {
      for (const send of before) out.push({ kind: "outgoing", send });
    }
    out.push({ kind: "row", row: rows[i]! });
  }
  for (const send of appendAtEnd) out.push({ kind: "outgoing", send });
  for (const qSend of tailQueuedSends) out.push({ kind: "outgoing", send: qSend });
  return out;
}

/**
 * Filters terminal-side queued items that already appear inline as an optimistic outgoing
 * bubble, in the app queue, in recent persisted user turns, or have just been injected.
 */
export function filterTerminalQueuedItems<T extends OutgoingSendLike>(
  rawItems: readonly string[],
  unmatched: readonly T[],
  queuedTexts: readonly string[],
  injectedTexts?: ReadonlySet<string> | readonly string[],
  foldedRows?: readonly ChatRow[],
): string[] {
  const injectedList = injectedTexts ? Array.from(injectedTexts) : [];
  const recentUsers = foldedRows ? foldedRows.slice(-8).filter((r) => r.kind === "user") : [];
  const latestUser = recentUsers.length > 0 ? recentUsers[recentUsers.length - 1] : undefined;
  const hasRecentImageOrAttach =
    unmatched.some((u) => u.attachedCount > 0 || Boolean(u.uploadedPaths?.length)) ||
    Boolean(
      latestUser &&
        (latestUser.attachedCount > 0 ||
          latestUser.attachedLines.length > 0 ||
          /\.(?:png|jpe?g|gif|webp|bmp|avif|svg)(?![a-zA-Z0-9_-])/i.test(latestUser.text)),
    );
  return rawItems.filter((qText) => {
    const trimmed = qText.trim();
    if (!trimmed) return false;
    // Older hostd versions could format a path+prose wait preview as bare `附件 ×1` / `图片 ×1`;
    // drop that duplicate generic stub once a matching user attachment turn is already visible.
    if (/^(?:图片|附件)\s*[×x]\s*\d+$/i.test(trimmed) && hasRecentImageOrAttach) return false;
    // `InputWaits.formatWaitPreview` appends ` · 图片 ×N` / ` · 附件 ×N` to prose+attachment waits;
    // match both the raw preview and its stripped prose prefix so attachments never dual-display.
    const strippedPreview = trimmed.replace(/\s*·\s*(?:图片|附件)\s*[×x]\s*\d+$/i, "").trim();
    const candidates = strippedPreview && strippedPreview !== trimmed ? [qText, strippedPreview] : [qText];
    if (
      candidates.some((cand) =>
        unmatched.some((u) => outgoingMatchesUserText(cand, u) || Boolean(matchCoalescedOrEllipsizedSpan(u.text, cand))),
      )
    ) {
      return false;
    }
    if (
      candidates.some((cand) =>
        queuedTexts.some((q) => sameMessage(cand, q) || Boolean(matchCoalescedOrEllipsizedSpan(q, cand))),
      )
    ) {
      return false;
    }
    if (
      candidates.some((cand) =>
        injectedList.some((inj) => sameMessage(cand, inj) || Boolean(matchCoalescedOrEllipsizedSpan(inj, cand))),
      )
    ) {
      return false;
    }
    if (
      candidates.some((cand) =>
        recentUsers.some((r) => {
          const tf = transcriptForm(r);
          return sameMessage(cand, tf) || Boolean(matchCoalescedOrEllipsizedSpan(tf, cand));
        }),
      )
    ) {
      return false;
    }
    return true;
  });
}

/**
 * True only when the agent host is online, no send is in flight, the agent is ready
 * (`idle` or `done`), and the inter-dispatch cooldown has elapsed.
 */
export function shouldAutoDrainQueue(
  status: AgentStatus | undefined,
  online: boolean,
  lastDispatchedAt: number,
  inFlight: boolean,
  now: number,
): boolean {
  return (
    online &&
    !inFlight &&
    (status === "idle" || status === "done") &&
    now - lastDispatchedAt >= DRAIN_COOLDOWN_MS
  );
}
