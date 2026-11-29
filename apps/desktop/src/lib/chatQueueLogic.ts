import {
  isStaleWorkingAfterTurnEnd,
  matchesOptimisticCommand,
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

const ECHO_SLACK_MS = 60_000;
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
): {
  unmatched: T[];
  matchedIds: string[];
  expiredIds: string[];
  awaitingReply: boolean;
} {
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

    const isSlash = send.text.trim().startsWith("/");
    const isAttachmentOnly = !send.text.trim() && send.attachedCount > 0;
    let hitIdx = -1;
    const userHit = users.find(
      ({ r, i }) =>
        !claimed.has(i) &&
        ((r.ts ?? 0) === 0 || (r.ts ?? 0) >= send.ts - ECHO_SLACK_MS) &&
        (outgoingMatchesUserRow(r, send) ||
          (isAttachmentOnly && !r.text.trim())),
    );
    if (userHit) {
      hitIdx = userHit.i;
    } else if (send.state === "sent" || send.state === "queued_terminal") {
      // If a duplicate optimistic copy was created for an already-claimed persisted user turn within ±15s,
      // reconcile it cleanly instead of leaving a ghost duplicate bubble for 3 minutes.
      const dupClaimed = users.find(
        ({ r, i }) =>
          claimed.has(i) &&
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
        if (ts > 0 && ts < send.ts - ECHO_SLACK_MS) return false;
        return matchesOptimisticCommand(send.text, {
          kind: r.kind,
          summary: r.kind === "system" ? r.summary : r.kind === "command_result" ? r.command : undefined,
          text:
            r.kind === "user" || r.kind === "system" || r.kind === "command_result" || r.kind === "compact_notice"
              ? r.text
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
    const isSlashLast = lastSend.text.trim().startsWith("/");
    if (isSlashLast && matchedAt !== undefined) {
      awaitingReply = false;
    } else {
      const hasReplyAfter =
        matchedAt !== undefined
          ? rows.some((r, i) => i > matchedAt && r.kind !== "user" && r.kind !== "system" && r.kind !== "model_switch")
          : rows.some((r) => r.kind !== "user" && r.kind !== "system" && r.kind !== "model_switch" && rowTs(r) >= lastSend.ts);
      awaitingReply = !hasReplyAfter;
    }
  }

  return { unmatched, matchedIds, expiredIds, awaitingReply };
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

  let anchorIdx = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i]!;
    if ((r.kind === "user" || r.kind === "turn_end" || r.kind === "command_result") && rowTs(r) <= firstSendTs) {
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
