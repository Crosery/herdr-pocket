/**
 * Pure, React-Native-free mobile ChatUI pending-send reconciliation, duplicate bubble
 * elimination, and clock-skew-proof causal timeline interleaving.
 *
 * Kept free of React Native / Zustand / store runtime imports so `outbox.ts`, `chatFold.ts`,
 * and hermetic Node regression/chaos tests execute the exact same production logic.
 */
import {
  classifySlashAction,
  isPathLikeSlashToken,
  matchesOptimisticCommand,
  matchesOptimisticCommandInNotes,
  parseConvPos,
  sameMessage,
  textWithFiles,
  type AgentStatus,
} from "@herdr-pocket/protocol";
import type { PendingSend, SendState } from "./store";

/** The conversation rows reconciled against pending sends. */
export interface MobileConvRowLike {
  type: string;
  id: string;
  text?: string;
  summary?: string;
  label?: string;
  ts?: number;
  /** Uniflo event `pos` (byte offset / monotonic sequence) for server-authoritative causal fencing. */
  pos?: string;
  /** Tail Uniflo `pos` for folded `tools` groups spanning multiple events. */
  endPos?: string;
  notes?: ReadonlyArray<{ summary: string; text: string }>;
  /** Component event IDs folded into a `tools` group (tool calls + thinking + notes). */
  memberIds?: readonly string[];
}

export interface MobileReconcileAgentContext {
  status?: AgentStatus;
  queued?: number;
  harness?: string;
  /** Estimated `phoneNow - hostNow` offset (ms) from host heartbeats/streams for legacy hosts without `hostTs`. */
  hostClockOffsetMs?: number;
}

export interface MobileFollowedResult {
  shown: PendingSend[];
  echoes: Map<string, PendingSend>;
  drop: string[];
  patches: { id: string; patch: Partial<PendingSend> }[];
  awaiting: boolean;
}

/** Allowed host-vs-phone clock skew ONLY for legacy unanchored sends without `baselineIds`. */
export const MOBILE_ECHO_SLACK_MS = 10_000;
/** Max cross-device clock skew tolerated ONLY for legacy unanchored trailing turns without `baselineIds`. */
const LEGACY_UNANCHORED_TRAILING_SKEW_MS = 12 * 60_000;
/** Legacy unanchored render-layer dedup window when `baselineIds` was never captured. */
const LEGACY_UNANCHORED_ECHO_WINDOW_MS = 15_000;
/** Legacy unanchored ordering jitter tolerance when `baselineIds` was never captured. */
const LEGACY_UNANCHORED_ORDER_JITTER_MS = 1_000;
/** Phone-clock window for reconciling duplicate optimistic copies against an already-claimed echo. */
const DUP_CLAIMED_PHONE_WINDOW_MS = 30_000;
/** Phone-clock window for collapsing duplicate unmatched optimistic sends (double-tap / queue race). */
const DUP_UNMATCHED_WINDOW_MS = 3_000;
/** Grace period before retiring an unmatched non-queued `sent` send superseded by a newer completed turn. */
const SUPERSEDED_SENT_GRACE_MS = 15_000;

const SLASH_SENT_TTL_MS = 8_000;
const SLASH_UNCERTAIN_TTL_MS = 15_000;
const TTL_BY_STATE: Record<SendState, number> = {
  sending: Infinity,
  sent: 3 * 60_000,
  queued: 2 * 3_600_000,
  uncertain: 30 * 60_000,
  failed: 30 * 60_000,
};
const ECHO_KEEP_MS = 15 * 60_000;
const WAIT_GRACE_MS = 10_000;
const AWAIT_MS = 60_000;
const BLOCKED_AWAIT_GRACE_MS = 15_000;

const STATE_PROGRESS_RANK: Record<SendState, number> = {
  failed: 0,
  uncertain: 1,
  sending: 2,
  queued: 3,
  sent: 4,
};

export function isMobileSlashText(text: string): boolean {
  const t = text.trim();
  return t.startsWith("/") && !isPathLikeSlashToken(t);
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

function hayContainsUploadedPath(said: string, uploadedPaths?: readonly string[]): boolean {
  if (!uploadedPaths?.length) return false;
  const hay = unescapeShellPath(said);
  for (const p of uploadedPaths) {
    const clean = p.trim();
    if (!clean) continue;
    if (hay.includes(clean)) return true;
    const base = clean.split(/[\\/]/).pop();
    if (
      base &&
      base.length >= 8 &&
      hay.includes(base) &&
      /\.(?:png|jpe?g|webp|gif|pdf|txt|md|json|csv|mp4|mov)$/i.test(base)
    ) {
      return true;
    }
  }
  return false;
}

const MEDIA_EXT_PATTERN =
  "png|jpe?g|webp|gif|heic|heif|bmp|svg|tiff?|avif|mp4|mov|m4v|webm|mkv|avi|pdf|txt|md|json|csv";
const STANDALONE_MEDIA_PATH_LINE_RE = new RegExp(
  `^(?:@)?["']?(?:file:\\/\\/|~\\/|[A-Za-z]:\\\\|\\/|\\.\\.?\\/)(?:[^\\r\\n"'<>|]+?)\\.(?:${MEDIA_EXT_PATTERN})["']?$`,
  "i",
);
const INLINE_IMAGE_MARKER_RE =
  /!\[[^\]]*\]\([^)]+\)|<image\b[^>]*>[\s\S]*?<\/image>|<image\b[^>]*\/?>|\[(?:Image(?:\s*#?\d+)?|Attached\s+(?:image|file|media)[^\]]*|图片\s*#?\d*)\]/gi;
const INLINE_TRAILING_MEDIA_PATH_RE = new RegExp(
  `(?:^|\\s)(?:@)?["']?(?:file:\\/\\/|~\\/|[A-Za-z]:\\\\|\\/)[^\\s"'<>|]+\\.(?:${MEDIA_EXT_PATTERN})["']?(?=\\s|$)`,
  "gi",
);

/**
 * Strips appended uploaded image/file path lines and image placeholders (`[Image #1]`,
 * `file://...`, `/abs/path/photo.jpg`, `<image>...</image>`, markdown image refs) so
 * caption-only optimistic sends reconcile 100% deterministically against persisted Uniflo messages.
 */
export function stripMediaAttachmentsFromUserText(raw: string): { text: string; strippedCount: number } {
  if (!raw) return { text: "", strippedCount: 0 };
  let strippedCount = 0;
  const unescaped = unescapeShellPath(raw).replace(/\r\n?/g, "\n");
  const keptLines: string[] = [];

  for (const line of unescaped.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      keptLines.push("");
      continue;
    }
    if (STANDALONE_MEDIA_PATH_LINE_RE.test(trimmed)) {
      strippedCount += 1;
      continue;
    }
    let next = line.replace(INLINE_IMAGE_MARKER_RE, () => {
      strippedCount += 1;
      return " ";
    });
    next = next.replace(INLINE_TRAILING_MEDIA_PATH_RE, () => {
      strippedCount += 1;
      return " ";
    });
    const cleaned = next.replace(/[ \t]{2,}/g, " ").trim();
    if (cleaned) keptLines.push(cleaned);
  }

  return {
    text: keptLines.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    strippedCount,
  };
}

/** True when a persisted `user_message` text contains appended media/file paths or image markers. */
export function textHasMediaAttachmentHint(raw: string): boolean {
  return stripMediaAttachmentsFromUserText(raw).strippedCount > 0;
}

/** PC-parity user echo matcher supporting `deliveredText`, `uploadedPaths`, shell-escaped paths, stripped media paths, image-only sends, and long-text PTY drift. */
export function matchMobilePendingUserText(
  said: string,
  x: Pick<PendingSend, "text" | "pictures" | "deliveredText" | "uploadedPaths">,
): boolean {
  const hasPics = Boolean(x.pictures?.length || x.uploadedPaths?.length);
  const unescapedSaid = unescapeShellPath(said);
  if (sameMessage(said, x.text, hasPics) || sameMessage(unescapedSaid, x.text, hasPics)) return true;
  if (x.deliveredText) {
    if (sameMessage(said, x.deliveredText, hasPics) || sameMessage(unescapedSaid, x.deliveredText, hasPics)) {
      return true;
    }
  }
  if (x.uploadedPaths?.length) {
    const composed = textWithFiles(x.text, x.uploadedPaths);
    if (sameMessage(said, composed, true) || sameMessage(unescapedSaid, composed, true)) return true;
    if (hayContainsUploadedPath(said, x.uploadedPaths)) {
      if (
        !x.text.trim() ||
        approxSameLongText(unescapedSaid, x.text) ||
        x.uploadedPaths.some((p) => p.trim() && unescapedSaid.includes(p.trim()))
      ) {
        return true;
      }
    }
  }

  // Strip appended media/file path lines and image placeholders before caption comparison.
  const strippedSaid = stripMediaAttachmentsFromUserText(said);
  const strippedSent = stripMediaAttachmentsFromUserText(x.text);
  if (strippedSent.text) {
    if (
      strippedSaid.text &&
      (strippedSaid.text === strippedSent.text ||
        normalizeFuzzyText(strippedSaid.text) === normalizeFuzzyText(strippedSent.text) ||
        sameMessage(strippedSaid.text, strippedSent.text, hasPics) ||
        approxSameLongText(strippedSaid.text, strippedSent.text))
    ) {
      return true;
    }
  } else if (hasPics && strippedSaid.strippedCount > 0 && !strippedSaid.text) {
    // Image-only send (empty caption + attached pictures) matches persisted message containing only media paths/markers.
    return true;
  }

  if (approxSameLongText(said, x.text)) return true;
  return false;
}

const MOBILE_ELLIPSIS_SUFFIX_RE = /(?:\.{3,}|…)\s*$/;
const MOBILE_COALESCED_BOUNDARY_RE = /[。！？.!?；;：:\n\r]/;
const MOBILE_MIN_ELLIPSIZED_NORM_LEN = 10;
const MOBILE_MIN_COALESCED_NORM_LEN = 8;

/**
 * Matches a pending send (or TUI-ellipsized preview ending in `...`/`…`) that was concatenated
 * by a harness TUI into a multi-line OR same-line persisted `user_message` together with another
 * queued prompt.
 */
export function matchMobilePendingMergedUserText(
  said: string,
  x: Pick<PendingSend, "text" | "pictures" | "deliveredText" | "uploadedPaths">,
): boolean {
  if (!said) return false;
  if (isMobileSlashText(x.text)) return false;
  const hayNorm = normalizeFuzzyText(said);
  if (!hayNorm) return false;

  const trimmed = x.text.trim();
  if (MOBILE_ELLIPSIS_SUFFIX_RE.test(trimmed)) {
    const prefixNorm = normalizeFuzzyText(trimmed.replace(MOBILE_ELLIPSIS_SUFFIX_RE, "").trim());
    if (prefixNorm.length >= MOBILE_MIN_ELLIPSIZED_NORM_LEN) {
      const idx = hayNorm.indexOf(prefixNorm);
      if (idx === 0 || (idx > 0 && MOBILE_COALESCED_BOUNDARY_RE.test(hayNorm[idx - 1]!))) {
        return true;
      }
    }
  }

  const targetNorm = normalizeFuzzyText(x.text);
  if (targetNorm.length < MOBILE_MIN_COALESCED_NORM_LEN) return false;

  if (said.includes("\n")) {
    const segments = said
      .split(/\n+/)
      .map((seg) => seg.trim())
      .filter(Boolean);
    if (segments.length >= 2) {
      for (const seg of segments) {
        if (normalizeFuzzyText(seg) === targetNorm || matchMobilePendingUserText(seg, x)) {
          return true;
        }
      }
    }
  }

  // Same-line concatenation without newline (e.g. Antigravity flushing `M1。M2` into one user_message).
  if (hayNorm.length > targetNorm.length) {
    let from = 0;
    while (from <= hayNorm.length - targetNorm.length) {
      const idx = hayNorm.indexOf(targetNorm, from);
      if (idx < 0) break;
      const end = idx + targetNorm.length;
      const atStart = idx === 0;
      const atEnd = end === hayNorm.length;
      const prevBoundary = atStart || MOBILE_COALESCED_BOUNDARY_RE.test(hayNorm[idx - 1]!);
      const nextBoundary = atEnd || MOBILE_COALESCED_BOUNDARY_RE.test(hayNorm[end]!);
      if (atStart || atEnd || (prevBoundary && nextBoundary)) {
        return true;
      }
      from = idx + 1;
    }
  }
  return false;
}

function rowMatchesSlashCommand(sentText: string, row: MobileConvRowLike): boolean {
  if (
    matchesOptimisticCommand(sentText, {
      kind: row.type,
      summary: row.summary,
      text: row.text,
      label: row.label,
    })
  ) {
    return true;
  }
  if (row.type === "tools" && row.notes?.length) {
    return matchesOptimisticCommandInNotes(sentText, row.notes);
  }
  return false;
}

export function rowMatchesPendingEcho(x: PendingSend, row: MobileConvRowLike): boolean {
  if (row.type === "user") {
    return matchMobilePendingUserText(row.text ?? "", x) || matchMobilePendingMergedUserText(row.text ?? "", x);
  }
  if (isMobileSlashText(x.text)) {
    return rowMatchesSlashCommand(x.text, row);
  }
  return false;
}

/** True when a timeline row (or any tool/thinking/note folded inside it) was already present in `baselineSet`. */
export function rowTouchesBaseline(
  row: {
    id: string;
    eventId?: string;
    memberIds?: readonly string[];
    items?: readonly { id: string }[];
    entries?: readonly { kind: string; id?: string; item?: { id: string } }[];
  },
  baselineSet: ReadonlySet<string>,
): boolean {
  if (baselineSet.has(row.id)) return true;
  if (row.eventId && baselineSet.has(row.eventId)) return true;
  if (row.memberIds?.length) {
    for (let i = 0; i < row.memberIds.length; i += 1) {
      if (baselineSet.has(row.memberIds[i]!)) return true;
    }
  }
  if (row.items?.length) {
    for (let i = 0; i < row.items.length; i += 1) {
      if (baselineSet.has(row.items[i]!.id)) return true;
    }
  }
  if (row.entries?.length) {
    for (let i = 0; i < row.entries.length; i += 1) {
      const en = row.entries[i]!;
      const eid = en.kind === "tool" ? en.item?.id : en.id;
      if (eid && baselineSet.has(eid)) return true;
    }
  }
  return false;
}

/** Returns the highest index in `rows` that belongs to `baselineSet`, or `-1` if none appear. */
export function findLastBaselineRowIndex(
  rows: readonly {
    id: string;
    eventId?: string;
    memberIds?: readonly string[];
    items?: readonly { id: string }[];
    entries?: readonly { kind: string; id?: string; item?: { id: string } }[];
  }[],
  baselineSet: ReadonlySet<string>,
): number {
  if (baselineSet.size === 0) return -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rowTouchesBaseline(rows[i]!, baselineSet)) return i;
  }
  return -1;
}

/** Computes median `phoneSendTs - hostRowTs` skew from confirmed send/row pairs (unbounded for ±24h/±1y skew). */
export function estimateHostClockSkewMs(samples: readonly number[]): number {
  if (!samples.length) return 0;
  const valid = samples.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!valid.length) return 0;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid]! : Math.round((valid[mid - 1]! + valid[mid]!) / 2);
}

/** Parses numeric start/end `pos` from a mobile timeline row (including standalone `tool` and folded `tools` groups). */
function parseMobileRowPosRange(row: {
  pos?: string;
  endPos?: string;
  call?: { pos?: string };
  items?: readonly { call?: { pos?: string }; result?: unknown }[];
}): { start: number | null; end: number | null } {
  const start = parseConvPos(row.pos ?? row.call?.pos ?? row.items?.[0]?.call?.pos);
  const lastItem = row.items?.length ? row.items[row.items.length - 1] : undefined;
  const lastResultPos =
    lastItem?.result && typeof lastItem.result === "object" && "pos" in lastItem.result
      ? (lastItem.result as { pos?: unknown }).pos
      : undefined;
  const end = parseConvPos(row.endPos ?? lastResultPos ?? lastItem?.call?.pos ?? row.pos ?? row.call?.pos);
  return { start: start ?? end, end: end ?? start };
}

/** Finds the highest row index matching a single server `baselineEventId` (including folded tool/thinking members). */
function findEventIdRowIndex(
  rows: readonly {
    id: string;
    eventId?: string;
    memberIds?: readonly string[];
    items?: readonly { id: string }[];
    entries?: readonly { kind: string; id?: string; item?: { id: string } }[];
  }[],
  eventId: string | undefined,
): number {
  if (!eventId) return -1;
  return findLastBaselineRowIndex(rows, new Set([eventId]));
}

/**
 * Determines whether a persisted row at `rowIdx` is eligible to reconcile optimistic send `x`.
 *
 * Guarantees (strict priority order):
 * 1. Never matches a row explicitly in `x.baselineIds`, equal to `x.baselineEventId`, or with `row.pos <= x.baselinePos`.
 * 2. When server-authoritative `x.baselinePos` is set and `row.pos` is numeric: `row.pos > x.baselinePos`
 *    deterministically proves post-send causality with ZERO clock-skew sensitivity (`±1 year`), even when
 *    client `baselineIds` was missing (cold open / reconnect / background resume).
 * 3. When server-authoritative `x.baselineEventId` anchors in `rows`: `rowIdx > baseEventIdx`.
 * 4. When client `x.baselineIds` anchors in `rows` (or is explicitly empty `[]`): `rowIdx > lastBaselineIdx`.
 * 5. When server-authoritative `x.hostTs` is set: compares `r.ts` against `x.hostTs` on the SAME host clock.
 * 6. Legacy fallback (old `hostd` without watermark AND missing `baselineIds`): uses `inferredSkewMs`
 *    (backed by `hostClockOffsetMs` when available) + trailing active-turn fallback.
 */
export function canMatchPendingCandidateRow(args: {
  send: PendingSend;
  rows: readonly MobileConvRowLike[];
  rowIdx: number;
  baselineSet: ReadonlySet<string> | undefined;
  lastBaselineIdx: number;
  baselineEventIdIdx?: number;
  agentStatus?: AgentStatus;
  inferredSkewMs: number;
}): boolean {
  const { send: x, rows, rowIdx, baselineSet, lastBaselineIdx, agentStatus, inferredSkewMs } = args;
  const r = rows[rowIdx]!;
  if (baselineSet?.has(r.id)) return false;
  if (x.baselineEventId && r.id === x.baselineEventId) return false;

  // Priority 1: Host-authoritative monotonic Uniflo `baselinePos` (zero clock-skew sensitivity, works even on cold open).
  const hasServerBaselinePos = typeof x.baselinePos === "number" && Number.isFinite(x.baselinePos);
  if (hasServerBaselinePos) {
    const rPos = parseMobileRowPosRange(r).start;
    if (rPos !== null) {
      return rPos > x.baselinePos!;
    }
  }

  // Priority 2: Host-authoritative `baselineEventId` positional anchor.
  const baseEventIdx =
    args.baselineEventIdIdx !== undefined ? args.baselineEventIdIdx : findEventIdRowIndex(rows, x.baselineEventId);
  if (baseEventIdx >= 0) {
    return rowIdx > baseEventIdx;
  }

  // Priority 3: Client `baselineIds` positional watermark.
  // Explicit empty baseline (`[]` captured when session had 0 events before send): every row is post-send.
  if (Array.isArray(x.baselineIds) && x.baselineIds.length === 0) {
    return true;
  }

  // Exact positional baseline watermark in `rows`: strictly after baseline => guaranteed post-send!
  if (lastBaselineIdx >= 0) {
    return rowIdx > lastBaselineIdx;
  }

  // `baselineIds` was explicitly captured before send, `r` is NOT in `baselineSet`, and the
  // baseline rows have scrolled off the visible page/window (or IDs rotated on reload): never
  // reject a brand-new non-baseline `user` row because of cross-device clock skew (±600s+).
  if (baselineSet !== undefined && r.type === "user") {
    return true;
  }

  // Priority 4: Host-authoritative `hostTs` (same clock domain as `r.ts` -> zero cross-device skew!).
  const hasHostTs = typeof x.hostTs === "number" && Number.isFinite(x.hostTs) && x.hostTs > 0;
  const effectiveSendTs = hasHostTs ? x.hostTs! : x.ts - inferredSkewMs;
  const rTs = r.ts ?? 0;

  if (rTs === 0) {
    // A `ts === 0` row followed by an assistant reply, turn_end, or later user turn is historical.
    for (let j = rowIdx + 1; j < rows.length; j += 1) {
      const later = rows[j]!;
      if (later.type === "assistant" || later.type === "turn_end" || later.type === "user") {
        const laterTs = later.ts ?? 0;
        if (laterTs === 0 || laterTs < effectiveSendTs - LEGACY_UNANCHORED_ORDER_JITTER_MS) return false;
      }
    }
    return true;
  }

  if (rTs >= effectiveSendTs - MOBILE_ECHO_SLACK_MS) {
    // Consistent slack on following assistant/turn_end timestamps (eliminates 1.1s-10s clock-skew trap).
    for (let j = rowIdx + 1; j < rows.length; j += 1) {
      const later = rows[j]!;
      if (later.type === "assistant" || later.type === "turn_end") {
        const laterTs = later.ts ?? 0;
        if (laterTs > 0 && laterTs < effectiveSendTs - MOBILE_ECHO_SLACK_MS) return false;
        break;
      }
      if (later.type === "user") break;
    }
    return true;
  }

  // Priority 5: Legacy unanchored fallback (ONLY when old hostd returned no `hostTs` and client has no `baselineIds`):
  // match an unambiguous trailing active user turn with no completed reply or later user after it
  // (including turns already showing `thinking`/`tools` steps while `agentStatus` lags on reconnect).
  if (!hasHostTs && r.type === "user" && Math.abs(effectiveSendTs - rTs) <= LEGACY_UNANCHORED_TRAILING_SKEW_MS) {
    let hasLaterUser = false;
    let hasCompletedReply = false;
    let hasLiveActivityAfter = false;
    for (let j = rowIdx + 1; j < rows.length; j += 1) {
      const later = rows[j]!;
      if (later.type === "user") {
        hasLaterUser = true;
        break;
      }
      if (later.type === "turn_end" || later.type === "assistant") {
        hasCompletedReply = true;
        break;
      }
      if (later.type === "thinking" || later.type === "tools" || later.type === "tool") {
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
 * Full mobile pending-send reconciliation engine shared across Classic and V3 ChatUI.
 */
export function reconcileMobilePendingSends(
  sends: readonly PendingSend[],
  rows: readonly MobileConvRowLike[],
  agent: MobileReconcileAgentContext,
  now: number,
): MobileFollowedResult {
  const drop: string[] = [];
  const dropSet = new Set<string>();
  const markDrop = (id: string) => {
    if (!dropSet.has(id)) {
      dropSet.add(id);
      drop.push(id);
    }
  };
  const patches: MobileFollowedResult["patches"] = [];
  const echoes = new Map<string, PendingSend>();
  const echoAt = new Map<string, number>();
  const index = new Map(rows.map((r, i) => [r.id, i]));
  const claimed = new Set<number>();
  const skewSamples: number[] = [];

  for (const x of sends) {
    const i = x.echo ? index.get(x.echo) : undefined;
    if (i !== undefined && rowMatchesPendingEcho(x, rows[i]!)) {
      claimed.add(i);
      if (!echoes.has(x.echo!)) echoes.set(x.echo!, x);
      echoAt.set(x.id, i);
      const rTs = rows[i]!.ts ?? 0;
      if (rTs > 0 && x.ts > 0) skewSamples.push(x.ts - rTs);
    }
  }

  const fallbackOffsetMs =
    typeof agent.hostClockOffsetMs === "number" && Number.isFinite(agent.hostClockOffsetMs)
      ? agent.hostClockOffsetMs
      : 0;
  for (const x of sends) {
    if (typeof x.hostTs === "number" && Number.isFinite(x.hostTs) && x.hostTs > 0 && x.ts > 0) {
      skewSamples.push(x.ts - x.hostTs);
    }
  }

  const users = rows.map((r, i) => ({ r, i })).filter(({ r }) => r.type === "user");
  const open = sends
    .filter((x) => !x.echo && x.state !== "failed")
    .sort((a, b) => Number(a.state === "uncertain") - Number(b.state === "uncertain") || a.ts - b.ts);

  for (const x of open) {
    const inferredSkewMs = skewSamples.length > 0 ? estimateHostClockSkewMs(skewSamples) : fallbackOffsetMs;
    const isSlash = isMobileSlashText(x.text);
    const baselineSet = x.baselineIds !== undefined ? new Set(x.baselineIds) : undefined;
    const lastBaselineIdx = baselineSet ? findLastBaselineRowIndex(rows, baselineSet) : -1;
    const baselineEventIdIdx = findEventIdRowIndex(rows, x.baselineEventId);

    const hitIdx = users.findIndex(
      ({ r, i }) =>
        !claimed.has(i) &&
        canMatchPendingCandidateRow({
          send: x,
          rows,
          rowIdx: i,
          baselineSet,
          lastBaselineIdx,
          baselineEventIdIdx,
          agentStatus: agent.status,
          inferredSkewMs,
        }) &&
        (matchMobilePendingUserText(r.text ?? "", x) || matchMobilePendingMergedUserText(r.text ?? "", x)),
    );
    let matchedRowIdx = hitIdx >= 0 ? users[hitIdx]!.i : -1;

    if (matchedRowIdx < 0) {
      // Broadened duplicate-claim reconciliation: covers ALL non-failed states (`sending`/`sent`/`queued`/`uncertain`)
      // and matches via server `baselinePos`/`baselineEventId`/`hostTs`, client baseline position, phone-to-phone claimer ts, or skew-adjusted row ts.
      const dupClaimed = users.find(({ r, i }) => {
        if (!claimed.has(i)) return false;
        if (baselineSet?.has(r.id)) return false;
        if (x.baselineEventId && r.id === x.baselineEventId) return false;
        const rPos = parseMobileRowPosRange(r).start;
        if (typeof x.baselinePos === "number" && Number.isFinite(x.baselinePos) && rPos !== null) {
          if (rPos <= x.baselinePos) return false;
        }
        if (!matchMobilePendingUserText(r.text ?? "", x) && !matchMobilePendingMergedUserText(r.text ?? "", x)) {
          return false;
        }
        const postServerWatermark =
          (typeof x.baselinePos === "number" && Number.isFinite(x.baselinePos) && rPos !== null && rPos > x.baselinePos) ||
          (baselineEventIdIdx >= 0 && i > baselineEventIdIdx);
        const postBaseline =
          postServerWatermark ||
          (Array.isArray(x.baselineIds) && x.baselineIds.length === 0) ||
          (lastBaselineIdx >= 0 && i > lastBaselineIdx) ||
          (baselineSet !== undefined && x.state !== "queued");
        if (postBaseline) return true;
        const claimer = echoes.get(r.id);
        if (claimer && Math.abs(claimer.ts - x.ts) <= DUP_CLAIMED_PHONE_WINDOW_MS) return true;
        const rTs = r.ts ?? 0;
        const effSendTs = typeof x.hostTs === "number" && Number.isFinite(x.hostTs) && x.hostTs > 0 ? x.hostTs : x.ts - inferredSkewMs;
        return rTs === 0 || Math.abs(rTs - effSendTs) <= LEGACY_UNANCHORED_ECHO_WINDOW_MS;
      });
      if (dupClaimed) {
        echoAt.set(x.id, dupClaimed.i);
        patches.push({ id: x.id, patch: { echo: dupClaimed.r.id, state: "sent", error: undefined } });
        continue;
      }
    }

    if (matchedRowIdx < 0 && isSlash) {
      matchedRowIdx = rows.findIndex(
        (r, i) =>
          !claimed.has(i) &&
          canMatchPendingCandidateRow({
            send: x,
            rows,
            rowIdx: i,
            baselineSet,
            lastBaselineIdx,
            baselineEventIdIdx,
            agentStatus: agent.status,
            inferredSkewMs,
          }) &&
          rowMatchesSlashCommand(x.text, r),
      );
    }

    if (matchedRowIdx < 0) continue;
    const hitRow = rows[matchedRowIdx]!;
    claimed.add(matchedRowIdx);
    if (!echoes.has(hitRow.id)) echoes.set(hitRow.id, x);
    echoAt.set(x.id, matchedRowIdx);
    patches.push({ id: x.id, patch: { echo: hitRow.id, state: "sent", error: undefined } });
    const hitTs = hitRow.ts ?? 0;
    if (hitTs > 0 && x.ts > 0) skewSamples.push(x.ts - hitTs);
  }

  // Detect strictly newer matched turns that already produced an assistant reply or turn_end,
  // so an older un-echoed non-queued `sent` bubble cannot stay stranded with `✓` for 3 minutes.
  const completedMatchedSendTs: number[] = [];
  for (const s of sends) {
    const idx = echoAt.get(s.id);
    if (idx === undefined) continue;
    let hasReplyAfter = false;
    for (let j = idx + 1; j < rows.length; j += 1) {
      const later = rows[j]!;
      if (later.type === "assistant" || later.type === "turn_end") {
        hasReplyAfter = true;
        break;
      }
    }
    if (hasReplyAfter) completedMatchedSendTs.push(s.ts);
  }
  const latestCompletedMatchedTs = completedMatchedSendTs.length
    ? Math.max(...completedMatchedSendTs)
    : -1;

  const shown: PendingSend[] = [];
  for (const x of sends) {
    if (x.echo || echoAt.has(x.id)) {
      if (now - x.ts > ECHO_KEEP_MS) markDrop(x.id);
      continue;
    }

    // RC-4 fix: NEVER strip a mid-turn queued message's "排队中" state into bare "sent ✓" while
    // the agent is STILL working on an earlier turn above it.
    if (
      x.state === "queued" &&
      x.waiting &&
      !agent.queued &&
      agent.status !== "working" &&
      now - (x.sentAt ?? x.ts) > WAIT_GRACE_MS
    ) {
      patches.push({ id: x.id, patch: { state: "sent", sentAt: now } });
      shown.push({ ...x, state: "sent", sentAt: now });
      continue;
    }

    // Retire stale non-queued `sent` send strictly superseded by a newer matched & replied turn.
    const sinceSent = x.sentAt ?? x.ts;
    if (
      x.state === "sent" &&
      !x.waiting &&
      !agent.queued &&
      latestCompletedMatchedTs > x.ts &&
      now - sinceSent > SUPERSEDED_SENT_GRACE_MS
    ) {
      markDrop(x.id);
      continue;
    }

    const isSlash = isMobileSlashText(x.text);
    const since = x.state === "sent" ? sinceSent : x.ts;
    const ttlMs =
      x.state === "sent" && isSlash
        ? SLASH_SENT_TTL_MS
        : x.state === "uncertain" && isSlash
          ? SLASH_UNCERTAIN_TTL_MS
          : TTL_BY_STATE[x.state];
    if (now - since > ttlMs) {
      markDrop(x.id);
      continue;
    }

    // Collapse accidental duplicate unmatched non-failed pending sends (same text & picture count, including image-only).
    if (x.state !== "failed") {
      const dupIdx = shown.findIndex((prev) => {
        if (prev.state === "failed") return false;
        if (Math.abs(x.ts - prev.ts) > DUP_UNMATCHED_WINDOW_MS) return false;
        const prevPics = prev.pictures?.length ?? 0;
        const xPics = x.pictures?.length ?? 0;
        if (prevPics !== xPics) return false;
        if (!x.text.trim() && !prev.text.trim() && xPics > 0) {
          return (prev.pictures ?? []).every((uri, idx) => uri === x.pictures?.[idx]);
        }
        return matchMobilePendingUserText(x.text, prev) && matchMobilePendingUserText(prev.text, x);
      });
      if (dupIdx >= 0) {
        const prev = shown[dupIdx]!;
        if (STATE_PROGRESS_RANK[x.state] > STATE_PROGRESS_RANK[prev.state]) {
          markDrop(prev.id);
          shown[dupIdx] = x;
        } else {
          markDrop(x.id);
        }
        continue;
      }
    }

    shown.push(x);
  }

  let awaiting = false;
  const last = sends.reduce<PendingSend | undefined>(
    (a, x) => (x.state !== "failed" && (!a || x.ts > a.ts) ? x : a),
    undefined,
  );
  if (
    last &&
    !dropSet.has(last.id) &&
    agent.status !== "working" &&
    (agent.status !== "blocked" || now - last.ts < BLOCKED_AWAIT_GRACE_MS) &&
    now - last.ts < AWAIT_MS
  ) {
    const at = echoAt.get(last.id);
    const state = at !== undefined ? "sent" : shown.find((x) => x.id === last.id)?.state;
    if (state === "sent") {
      const parsedSlash = classifySlashAction(last.text, agent.harness, {
        hasAttachments: Boolean(last.pictures?.length),
      });
      if (parsedSlash && (!parsedSlash.expectsAssistantReply || at !== undefined)) {
        awaiting = false;
      } else {
        const inferredSkewMs = skewSamples.length > 0 ? estimateHostClockSkewMs(skewSamples) : fallbackOffsetMs;
        const effLastTs =
          typeof last.hostTs === "number" && Number.isFinite(last.hostTs) && last.hostTs > 0
            ? last.hostTs
            : last.ts - inferredSkewMs;
        awaiting = !rows.some(
          (r, i) => {
            if (
              r.type === "user" ||
              r.type === "system" ||
              r.type === "model_switch" ||
              r.type === "compact_notice" ||
              r.type === "session_cleared"
            ) {
              return false;
            }
            if (at !== undefined) return i > at;
            if (typeof last.baselinePos === "number" && Number.isFinite(last.baselinePos)) {
              const rp = parseMobileRowPosRange(r).end;
              if (rp !== null) return rp > last.baselinePos;
            }
            return (r.ts ?? 0) >= effLastTs;
          },
        );
      }
    }
  }

  return { shown, echoes, drop, patches, awaiting };
}

export interface InterleaveRowLike {
  type: string;
  id: string;
  eventId?: string;
  text?: string;
  ts?: number;
  pos?: string;
  endPos?: string;
  call?: { pos?: string };
  items?: readonly { id: string; result?: unknown; orphaned?: boolean; call?: { pos?: string } }[];
  entries?: readonly { kind: string; id?: string; item?: { id: string } }[];
  streamingThinking?: boolean;
  result?: unknown;
  orphaned?: boolean;
}

/**
 * Pure clock-skew-proof placement of active optimistic sends into a chronological timeline.
 *
 * 1. Filters out any non-failed pending send that already has a matching post-watermark `user` row
 *    (server `baselinePos`/`baselineEventId`/`hostTs` OR client `baselineIds`, zero-duplicate guarantee).
 * 2. Uses server `baselinePos` -> server `baselineEventId` -> client `baselineIds` positional fences FIRST
 *    so post-send live `tools`/`thinking`/`assistant` rows ALWAYS render BELOW the triggering user bubble
 *    even under ±1 year clock skew, cold open (`baselineIds === undefined`), or `ts === 0`.
 * 3. Falls back to `hostTs` or skew-adjusted timestamp interleaving when no positional anchor is present.
 * 4. Keeps `state === "queued"` sends cleanly at the tail after active turns.
 */
export function interleaveMobilePendingSends<R extends InterleaveRowLike>(args: {
  interleaved: readonly R[];
  shown: readonly PendingSend[];
  echoes: ReadonlyMap<string, PendingSend>;
  rowTimestamp: (row: R) => number;
  toPendingRow: (send: PendingSend) => R;
  hostClockOffsetMs?: number;
}): R[] {
  const { interleaved, shown, echoes, rowTimestamp, toPendingRow, hostClockOffsetMs } = args;
  if (shown.length === 0) return interleaved as R[];

  // Learn host-vs-phone clock skew from already-echoed user rows and any server `hostTs` stamps.
  const skewSamples: number[] = [];
  for (let i = 0; i < interleaved.length; i += 1) {
    const r = interleaved[i]!;
    if (r.type !== "user") continue;
    const echoSend = echoes.get(r.id);
    // Note: `interleaved` may have already rewritten `r.id = echoSend.id`; check both `r.id` and `echoes`.
    const rTs = rowTimestamp(r);
    if (echoSend && rTs > 0 && echoSend.ts > 0) {
      skewSamples.push(echoSend.ts - rTs);
    }
  }
  if (skewSamples.length === 0 && echoes.size > 0) {
    const echoBySendId = new Map<string, PendingSend>();
    for (const s of echoes.values()) echoBySendId.set(s.id, s);
    for (let i = 0; i < interleaved.length; i += 1) {
      const r = interleaved[i]!;
      if (r.type !== "user") continue;
      const s = echoBySendId.get(r.id);
      const rTs = rowTimestamp(r);
      if (s && rTs > 0 && s.ts > 0) skewSamples.push(s.ts - rTs);
    }
  }
  for (const s of shown) {
    if (typeof s.hostTs === "number" && Number.isFinite(s.hostTs) && s.hostTs > 0 && s.ts > 0) {
      skewSamples.push(s.ts - s.hostTs);
    }
  }
  const fallbackOffset = typeof hostClockOffsetMs === "number" && Number.isFinite(hostClockOffsetMs) ? hostClockOffsetMs : 0;
  const inferredSkewMs = skewSamples.length > 0 ? estimateHostClockSkewMs(skewSamples) : fallbackOffset;

  // Final render-layer hard invariant: NEVER emit a non-failed pending send if an unclaimed
  // post-watermark persisted `user` row with the same normalized message (post-attachment-strip)
  // already exists in `interleaved` (clock-skew-independent), while preserving intentional
  // repeated sends (e.g. two queued "继续" messages where only one has landed so far).
  const echoedRowIds = new Set<string>();
  const echoedSendIds = new Set<string>();
  for (const [rowId, send] of echoes.entries()) {
    echoedRowIds.add(rowId);
    echoedSendIds.add(send.id);
  }
  const consumedUnclaimedRows = new Set<number>();

  const dedupedShown = shown.filter((s) => {
    if (s.state === "failed") return true;
    const baselineSet = s.baselineIds !== undefined ? new Set(s.baselineIds) : undefined;
    const lastBaseIdx = baselineSet ? findLastBaselineRowIndex(interleaved, baselineSet) : -1;
    const baseEventIdx = findEventIdRowIndex(interleaved, s.baselineEventId);
    const hasServerBaselinePos = typeof s.baselinePos === "number" && Number.isFinite(s.baselinePos);
    const hasEmptyBaseline = Array.isArray(s.baselineIds) && s.baselineIds.length === 0;

    if (hasServerBaselinePos || baseEventIdx >= 0 || baselineSet !== undefined) {
      const startIdx = hasServerBaselinePos
        ? 0
        : baseEventIdx >= 0
          ? baseEventIdx + 1
          : hasEmptyBaseline
            ? 0
            : lastBaseIdx >= 0
              ? lastBaseIdx + 1
              : 0;
      for (let i = startIdx; i < interleaved.length; i += 1) {
        const r = interleaved[i]!;
        if (r.type !== "user") continue;
        if (baselineSet && rowTouchesBaseline(r, baselineSet)) continue;
        if (s.baselineEventId && (r.id === s.baselineEventId || r.eventId === s.baselineEventId)) continue;
        if (hasServerBaselinePos) {
          const rPos = parseMobileRowPosRange(r).start;
          if (rPos !== null) {
            if (rPos <= s.baselinePos!) continue;
          } else if (baseEventIdx >= 0 && i <= baseEventIdx) {
            continue;
          } else if (baselineSet === undefined && baseEventIdx < 0) {
            // Row lacks numeric `pos` and we have no event-id/client baseline: fall through to hostTs check below.
            continue;
          }
        }
        if (!matchMobilePendingUserText(r.text ?? "", s) && !matchMobilePendingMergedUserText(r.text ?? "", s)) {
          continue;
        }
        const rowAlreadyEchoed =
          echoedRowIds.has(r.id) || (r.eventId !== undefined && echoedRowIds.has(r.eventId)) || echoedSendIds.has(r.id);
        if (!rowAlreadyEchoed && !consumedUnclaimedRows.has(i)) {
          consumedUnclaimedRows.add(i);
          return false;
        }
        // Also collapse non-queued duplicate optimistic copies of an already-echoed row within phone window.
        if (rowAlreadyEchoed && s.state !== "queued") {
          const claimer = echoes.get(r.id) ?? (r.eventId ? echoes.get(r.eventId) : undefined);
          if (!claimer || Math.abs(s.ts - claimer.ts) <= DUP_CLAIMED_PHONE_WINDOW_MS) {
            return false;
          }
        }
      }
      if (baselineSet !== undefined || baseEventIdx >= 0) {
        return true;
      }
      // If `hasServerBaselinePos` was set and at least one user row carried numeric `pos`, trust it;
      // otherwise allow `hostTs` fallback below.
      if (hasServerBaselinePos && interleaved.some((r) => r.type === "user" && parseMobileRowPosRange(r).start !== null)) {
        return true;
      }
    }

    // Host-clock (`hostTs`) or legacy unanchored fallback: check clock-skew-adjusted window.
    const hasHostTs = typeof s.hostTs === "number" && Number.isFinite(s.hostTs) && s.hostTs > 0;
    const effSendTs = hasHostTs ? s.hostTs! : s.ts - inferredSkewMs;
    for (let i = interleaved.length - 1; i >= 0; i -= 1) {
      const r = interleaved[i]!;
      if (r.type !== "user") continue;
      if (consumedUnclaimedRows.has(i)) continue;
      const rTs = rowTimestamp(r);
      const rowAlreadyEchoed =
        echoedRowIds.has(r.id) || (r.eventId !== undefined && echoedRowIds.has(r.eventId)) || echoedSendIds.has(r.id);
      if (rTs > 0 && Math.abs(rTs - effSendTs) <= LEGACY_UNANCHORED_ECHO_WINDOW_MS) {
        if (matchMobilePendingUserText(r.text ?? "", s) || matchMobilePendingMergedUserText(r.text ?? "", s)) {
          if (!rowAlreadyEchoed) {
            consumedUnclaimedRows.add(i);
            return false;
          }
          if (s.state !== "queued") return false;
        }
      }
    }
    return true;
  });

  if (dedupedShown.length === 0) return interleaved as R[];

  const activeSends = dedupedShown.filter((s) => s.state !== "queued").sort((a, b) => a.ts - b.ts);
  const tailQueuedSends = dedupedShown.filter((s) => s.state === "queued").sort((a, b) => a.ts - b.ts);

  if (activeSends.length === 0) {
    return [...interleaved, ...tailQueuedSends.map(toPendingRow)];
  }

  const assistantRepliesToPersistedUser = (idx: number): boolean => {
    for (let j = idx - 1; j >= 0; j -= 1) {
      const prev = interleaved[j]!;
      if (prev.type === "turn_end" || prev.type === "session_cleared") return false;
      if (prev.type === "user") return true;
    }
    return false;
  };

  const isRunningRow = (row: R): boolean =>
    (row.type === "tool" && !row.result && !row.orphaned) ||
    (row.type === "tools" &&
      (Boolean(row.items?.some((t) => !t.result && !t.orphaned)) || Boolean(row.streamingThinking)));

  const anyRowHasNumericPos = interleaved.some((r) => parseMobileRowPosRange(r).start !== null);

  // Compute exact chronological insertion index `insertAt` (in `[0, interleaved.length]`) for each active send.
  const insertAtBySend = new Map<number, PendingSend[]>();
  let minInsertAt = 0;

  for (const send of activeSends) {
    let insertAt: number | null = null;

    // Priority 1: Server-authoritative monotonic `baselinePos` fence (works even on cold open / ±1 year skew).
    if (typeof send.baselinePos === "number" && Number.isFinite(send.baselinePos) && anyRowHasNumericPos) {
      let lastPosIdx = -1;
      for (let i = interleaved.length - 1; i >= 0; i -= 1) {
        const pRange = parseMobileRowPosRange(interleaved[i]!);
        const rowEnd = pRange.end ?? pRange.start;
        if (rowEnd !== null && rowEnd <= send.baselinePos) {
          lastPosIdx = i;
          break;
        }
      }
      insertAt = lastPosIdx >= 0 ? lastPosIdx + 1 : 0;
    }

    // Priority 2: Server-authoritative `baselineEventId` fence.
    if (insertAt === null && send.baselineEventId) {
      const baseEventIdx = findEventIdRowIndex(interleaved, send.baselineEventId);
      if (baseEventIdx >= 0) {
        insertAt = baseEventIdx + 1;
      }
    }

    // Priority 3: Client `baselineIds` positional fence.
    if (insertAt === null && Array.isArray(send.baselineIds)) {
      if (send.baselineIds.length === 0) {
        insertAt = 0;
      } else {
        const baselineSet = new Set(send.baselineIds);
        const lastBaseIdx = findLastBaselineRowIndex(interleaved, baselineSet);
        if (lastBaseIdx >= 0) {
          insertAt = lastBaseIdx + 1;
        }
      }
    }

    if (insertAt === null) {
      // Priority 4: Host-clock (`hostTs`) or skew-adjusted timestamp + anchor search.
      const effectiveSendTs =
        typeof send.hostTs === "number" && Number.isFinite(send.hostTs) && send.hostTs > 0
          ? send.hostTs
          : send.ts - inferredSkewMs;
      let anchorIdx = -1;
      for (let i = interleaved.length - 1; i >= 0; i -= 1) {
        const r = interleaved[i]!;
        const rTs = rowTimestamp(r);
        if (
          (r.type === "user" ||
            r.type === "turn_end" ||
            r.type === "command_result" ||
            r.type === "compact_notice" ||
            r.type === "session_cleared") &&
          rTs <= effectiveSendTs
        ) {
          anchorIdx = i;
          break;
        }
        if (
          r.type === "assistant" &&
          (rTs === 0 || rTs < effectiveSendTs) &&
          assistantRepliesToPersistedUser(i)
        ) {
          anchorIdx = i;
          break;
        }
      }

      insertAt = interleaved.length;
      const anchorIsClosedTurn =
        anchorIdx >= 0 &&
        (interleaved[anchorIdx]!.type === "turn_end" ||
          interleaved[anchorIdx]!.type === "session_cleared" ||
          interleaved[anchorIdx]!.type === "assistant");
      for (let i = anchorIdx + 1; i < interleaved.length; i += 1) {
        const row = interleaved[i]!;
        const rTs = rowTimestamp(row);
        const allowAtZero = rTs === 0 && (anchorIsClosedTurn || !isRunningRow(row));
        if (allowAtZero || (rTs > 0 && rTs >= effectiveSendTs - LEGACY_UNANCHORED_ORDER_JITTER_MS)) {
          insertAt = i;
          break;
        }
      }
    }

    const clamped = Math.max(minInsertAt, Math.min(interleaved.length, insertAt));
    minInsertAt = clamped;
    const bucket = insertAtBySend.get(clamped);
    if (bucket) bucket.push(send);
    else insertAtBySend.set(clamped, [send]);
  }

  const chronoOut: R[] = [];
  for (let i = 0; i < interleaved.length; i += 1) {
    const before = insertAtBySend.get(i);
    if (before) {
      for (const s of before) chronoOut.push(toPendingRow(s));
    }
    chronoOut.push(interleaved[i]!);
  }
  const atEnd = insertAtBySend.get(interleaved.length);
  if (atEnd) {
    for (const s of atEnd) chronoOut.push(toPendingRow(s));
  }
  for (const qSend of tailQueuedSends) {
    chronoOut.push(toPendingRow(qSend));
  }
  return chronoOut;
}
