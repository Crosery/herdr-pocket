import {
  classifySlashAction,
  isStaleWorkingAfterTurnEnd,
  matchesOptimisticCommand,
  matchesOptimisticCommandInNotes,
  sameMessage,
  textWithFiles,
  type AgentStatus,
  type ConvEvent,
} from "@herdr-pocket/protocol";
import type { ChatRow } from "./chatFold";
import { composeTextWithAttachments, stripAttachmentPlaceholders } from "./chatImages";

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
  ts: number;
  state: "sending" | "sent" | "queued_terminal" | "failed";
}

export interface AgentTurnBusyContext {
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
  const now = ctx?.now ?? Date.now();
  if (status === "working") {
    if (
      ctx?.events &&
      isStaleWorkingAfterTurnEnd({
        status,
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
const SLASH_PRE_SLACK_MS = 10_000;
const SENT_TTL_MS = 3 * 60_000;
const SLASH_SENT_TTL_MS = 8_000;
const AWAIT_REPLY_MS = 60_000;
const DRAIN_COOLDOWN_MS = 3500;

function rowTs(row: ChatRow): number {
  switch (row.kind) {
    case "user":
    case "assistant":
    case "turn_end":
    case "thinking":
    case "system":
    case "command_result":
    case "compact_notice":
    case "session_reset":
    case "model_switch":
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

function outgoingMatchesUserRow(row: Extract<ChatRow, { kind: "user" }>, send: OutgoingSendLike): boolean {
  const said = transcriptForm(row);
  if (outgoingMatchesUserText(said, send)) return true;
  const pathHit = rowHasUploadedPath(row, send.uploadedPaths);
  if (pathHit) {
    // Unique per-upload temp paths (e.g. `.../files/t19g/image-147.png`) identify the exact send even if PTY shifted text.
    if (!send.text.trim() || !row.text.trim() || approxSameLongText(row.text, send.text)) return true;
    // Even for short captions, sharing the exact uploaded temp path within the echo window proves it's the same turn.
    if (send.uploadedPaths?.some((p) => hayContainsUniqueUpload(said, p))) return true;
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
  if (sameMessage(said, send.text, hasFiles)) return true;
  if (send.deliveredText) {
    if (sameMessage(said, send.deliveredText, hasFiles)) return true;
    if (sameMessage(unescapeShellPath(said), send.deliveredText, hasFiles)) return true;
  }
  const stripped = stripAttachmentPlaceholders(send.text);
  if (stripped !== send.text && sameMessage(said, stripped, hasFiles)) return true;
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
    if (sameMessage(unescapeShellPath(said), composed, true)) return true;
  }
  return false;
}

export interface ReconcileOutgoingResult<T extends OutgoingSendLike> {
  unmatched: T[];
  matchedIds: string[];
  expiredIds: string[];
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
): ReconcileOutgoingResult<T> {
  if (sends.length === 0) return EMPTY_RECONCILED as ReconcileOutgoingResult<T>;
  return reconcileOutgoingSends(sends, rows, agentStatus, now, busyOverride);
}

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
  if (row.text.trim()) return false;
  if (send.uploadedPaths?.length && row.attachedLines.length > 0) {
    return rowHasUploadedPath(row, send.uploadedPaths);
  }
  return true;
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
): ReconcileOutgoingResult<T> {
  const claimed = new Set<number>();
  const matchedIds: string[] = [];
  const expiredIds: string[] = [];
  const unmatched: T[] = [];
  const matchedRowIdx = new Map<string, number>();

  const users = rows
    .map((r, i) => ({ r, i }))
    .filter((x): x is { r: Extract<ChatRow, { kind: "user" }>; i: number } => x.r.kind === "user");

  for (const send of sends) {
    if (send.state === "failed") {
      unmatched.push(send);
      continue;
    }

    const seenWatermark = send.seenUserRowIds?.length ? new Set(send.seenUserRowIds) : null;
    const isSlash = send.text.trim().startsWith("/");
    const isAttachmentOnly = !send.text.trim() && send.attachedCount > 0;
    let hitIdx = -1;
    const userHit = users.find(({ r, i }) => {
      if (claimed.has(i)) return false;
      if (seenWatermark?.has(r.id)) return false;
      const rTs = r.ts ?? 0;
      if (rTs > 0 && rTs < send.ts - ECHO_PRE_SLACK_MS) return false;
      if (isHistoricalCompletedUserRow(rows, i, send.ts)) return false;
      return outgoingMatchesUserRow(r, send) || (isAttachmentOnly && attachmentOnlyCanMatchRow(r, send));
    });
    if (userHit) {
      hitIdx = userHit.i;
    } else if (send.state === "sent" || send.state === "queued_terminal") {
      // If a duplicate optimistic copy was created for an already-claimed persisted user turn within ±15s,
      // reconcile it cleanly instead of leaving a ghost duplicate bubble for 3 minutes.
      const dupClaimed = users.find(
        ({ r, i }) =>
          claimed.has(i) &&
          !seenWatermark?.has(r.id) &&
          ((r.ts ?? 0) === 0 || Math.abs((r.ts ?? 0) - send.ts) <= 15_000) &&
          outgoingMatchesUserRow(r, send),
      );
      if (dupClaimed) {
        matchedIds.push(send.id);
        matchedRowIdx.set(send.id, dupClaimed.i);
        continue;
      }
    }
    if (hitIdx < 0 && isSlash) {
      hitIdx = rows.findIndex((r, i) => {
        if (claimed.has(i)) return false;
        const ts = rowTs(r);
        if (ts > 0 && ts < send.ts - SLASH_PRE_SLACK_MS) return false;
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
      claimed.add(hitIdx);
      matchedIds.push(send.id);
      matchedRowIdx.set(send.id, hitIdx);
      continue;
    }

    const ttlMs = isSlash ? SLASH_SENT_TTL_MS : SENT_TTL_MS;
    if ((send.state === "sent" || send.state === "queued_terminal") && now - send.ts > ttlMs) {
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
  const busyNow = busyOverride ?? isAgentTurnBusy(agentStatus, rows, { now });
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
          : rows.some(
              (r) =>
                r.kind !== "user" &&
                r.kind !== "system" &&
                r.kind !== "model_switch" &&
                r.kind !== "compact_notice" &&
                r.kind !== "session_reset" &&
                rowTs(r) >= lastSend.ts,
            );
      awaitingReply = !hasReplyAfter;
    }
  }

  return { unmatched, matchedIds, expiredIds, awaitingReply };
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

function isRunningRow(row: ChatRow): boolean {
  return (row.kind === "activity_group" && row.running) || (row.kind === "tool" && row.step.running);
}

/**
 * Interleaves unconfirmed optimistic `outgoing` sends chronologically inside the active
 * trailing segment (after the last persisted user turn) so short assistant replies over SSE
 * never appear above a just-sent prompt whose persisted page-fetch is still in flight.
 * Terminal-queued sends always stay at the very bottom after active turns.
 */
export function interleaveOptimisticSends<T extends OutgoingSendLike>(
  rows: ChatRow[],
  unmatched: T[],
): TimelineItem<T>[] {
  if (!unmatched.length) {
    return rows.map((row) => ({ kind: "row", row }));
  }

  const activeSends = unmatched.filter((s) => s.state !== "queued_terminal").sort((a, b) => a.ts - b.ts);
  const tailQueuedSends = unmatched.filter((s) => s.state === "queued_terminal").sort((a, b) => a.ts - b.ts);

  if (!activeSends.length) {
    return [
      ...rows.map((row) => ({ kind: "row" as const, row })),
      ...tailQueuedSends.map((send) => ({ kind: "outgoing" as const, send })),
    ];
  }

  const firstSendTs = activeSends[0]!.ts;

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
      rTs <= firstSendTs
    ) {
      anchorIdx = i;
      break;
    }
    if (
      r.kind === "assistant" &&
      !r.partial &&
      (rTs === 0 || rTs < firstSendTs) &&
      assistantRepliesToPersistedUser(i)
    ) {
      anchorIdx = i;
      break;
    }
  }

  const out: TimelineItem<T>[] = [];
  for (let i = 0; i <= anchorIdx; i += 1) {
    out.push({ kind: "row", row: rows[i]! });
  }

  let uIdx = 0;
  for (let i = anchorIdx + 1; i < rows.length; i += 1) {
    const row = rows[i]!;
    const rTs = rowStartTs(row);
    const allowAtZero = rTs === 0 && !isRunningRow(row);
    // Allow 1000ms slack for second-truncated transcript timestamps on the same computer.
    while (uIdx < activeSends.length && (allowAtZero || (rTs > 0 && rTs >= activeSends[uIdx]!.ts - 1000))) {
      out.push({ kind: "outgoing", send: activeSends[uIdx]! });
      uIdx += 1;
    }
    out.push({ kind: "row", row });
  }
  while (uIdx < activeSends.length) {
    out.push({ kind: "outgoing", send: activeSends[uIdx]! });
    uIdx += 1;
  }
  for (const qSend of tailQueuedSends) {
    out.push({ kind: "outgoing", send: qSend });
  }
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
    if (unmatched.some((u) => outgoingMatchesUserText(qText, u))) return false;
    if (queuedTexts.some((q) => sameMessage(qText, q))) return false;
    if (injectedList.some((inj) => sameMessage(qText, inj))) return false;
    if (recentUsers.some((r) => sameMessage(qText, transcriptForm(r)))) return false;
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
