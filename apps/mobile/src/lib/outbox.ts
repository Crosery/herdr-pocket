/**
 * Messages sent from this phone to an agent. Each shows in the agent's
 * conversation at once, as the person's own bubble, and is followed until the
 * conversation shows its own copy: sending, then sent (typed in), or queued
 * (the agent is in a turn and its program holds the text), or failed (with a
 * retry). Sends to one agent go out one after another in the order written, so
 * a message with pictures is never overtaken by a quicker one after it.
 */
import { create } from "zustand";
import {
  classifySlashAction,
  isPathLikeSlashToken,
  matchesOptimisticCommand,
  matchesOptimisticCommandInNotes,
  textWithFiles,
  type Agent,
} from "@herdr-pocket/protocol";
import { sameMessage, SendCancelledError, sendWithPictures, type Attachment } from "./attach";
import { RelayError } from "./relay";
import {
  getMobileSessionEvents,
  registerMobileSessionResetCleanup,
  triggerMobileSessionReset,
} from "./sessionReset";
import { findAgent, usePending, type PendingSend, type SendState } from "./store";

/** A send-queue event from the computer (`queue` on the terminal stream). */
export interface QueueEvent {
  queueId: string;
  status: "queued" | "sending" | "sent" | "failed";
  position?: number;
  message?: string;
}

export type SendResult = { ok: true } | { ok: false; message: string };

/** The conversation's copy may carry the computer's clock: allow minor NTP skew without false-matching older turns (CLI-P1-02). */
const ECHO_SLACK_MS = 10_000;
/** TTL for optimistic slash sends that do not produce a user turn (`sent` vs `uncertain`). */
const SLASH_SENT_TTL_MS = 8_000;
const SLASH_UNCERTAIN_TTL_MS = 15_000;
/**
 * How long a message not seen in the conversation stays on screen. Sent (typed in) but never shown there,
 * as with another session or a program without one: capped so no state hangs forever.
 */
const TTL: Record<SendState, number> = {
  sending: Infinity,
  sent: 3 * 60_000,
  queued: 2 * 3_600_000,
  uncertain: 30 * 60_000,
  failed: 30 * 60_000,
};
/** How long a message keeps its bubble's identity (key, thumbnails) once the conversation shows it. */
const ECHO_KEEP_MS = 15 * 60_000;
/** The computer counts text held during a turn (`Agent.queued`) once its agent list goes out. */
const WAIT_GRACE_MS = 10_000;
/** Longest the "it is answering" dots show for an agent that has not started working. */
const AWAIT_MS = 60_000;

/** Pictures of messages not delivered yet, kept for a retry, by message id. */
const keep = new Map<string, Attachment[]>();
/** Cancelled / forgotten message ids that must abort before calling `terminal.send` (CLI-P1-10). */
const cancelled = new Set<string>();
/** Per agent: the send in progress, so the next one waits its turn. */
const lines = new Map<string, Promise<unknown>>();
/** Queue events that arrived before the send's own answer, by queue id. */
const early = new Map<string, QueueEvent>();

export interface CapturedMobileCommand {
  id: string;
  agentKey: string;
  command: string;
  output: string;
  isError: boolean;
  panelState: "none" | "closed" | "interactive_open";
  ts: number;
}

const EMPTY_CAPTURED_MOBILE: CapturedMobileCommand[] = [];

export const useCapturedCommands = create<{
  byAgent: Record<string, CapturedMobileCommand[]>;
  add: (entry: CapturedMobileCommand) => void;
  dismiss: (agentKey: string, id: string) => void;
  clearAgent: (agentKey: string) => void;
  markPanelClosed: (agentKey: string, id: string) => void;
}>((set) => ({
  byAgent: {},
  add: (entry) =>
    set((s) => ({
      byAgent: {
        ...s.byAgent,
        [entry.agentKey]: [...(s.byAgent[entry.agentKey] ?? EMPTY_CAPTURED_MOBILE), entry].slice(-12),
      },
    })),
  dismiss: (agentKey, id) =>
    set((s) => {
      const cur = s.byAgent[agentKey];
      if (!cur) return s;
      const next = cur.filter((c) => c.id !== id);
      const map = { ...s.byAgent };
      if (next.length) map[agentKey] = next;
      else delete map[agentKey];
      return { byAgent: map };
    }),
  clearAgent: (agentKey) =>
    set((s) => {
      if (!s.byAgent[agentKey]) return s;
      const map = { ...s.byAgent };
      delete map[agentKey];
      return { byAgent: map };
    }),
  markPanelClosed: (agentKey, id) =>
    set((s) => {
      const cur = s.byAgent[agentKey];
      if (!cur) return s;
      return {
        byAgent: {
          ...s.byAgent,
          [agentKey]: cur.map((c) => (c.id === id ? { ...c, panelState: "closed" } : c)),
        },
      };
    }),
}));

const patch = (agentKey: string, id: string, p: Partial<Omit<PendingSend, "id">>) => usePending.getState().update(agentKey, id, p);
const find = (agentKey: string, id: string) => usePending.getState().byAgent[agentKey]?.find((x) => x.id === id);

/** Sweeps `keep` Map so entries evicted by `usePending`'s `.slice(-20)` cap never leak base64 pictures (CLI-P2-04). */
function sweepOrphanedKeep(): void {
  if (keep.size === 0) return;
  const activeIds = new Set<string>();
  const byAgent = usePending.getState().byAgent;
  for (const list of Object.values(byAgent)) {
    for (const item of list) activeIds.add(item.id);
  }
  for (const id of keep.keys()) {
    if (!activeIds.has(id)) keep.delete(id);
  }
}

function snapshotBaselineEventIds(agentKey: string): string[] | undefined {
  const evs = getMobileSessionEvents(agentKey);
  if (!evs || !evs.length) return undefined;
  const ids: string[] = [];
  for (let i = Math.max(0, evs.length - 120); i < evs.length; i += 1) {
    const e = evs[i]!;
    if (e.kind === "user_message" || e.kind === "system") {
      ids.push(e.id);
    }
  }
  return ids.length ? ids.slice(-64) : undefined;
}

function attachmentsFromDataUris(id: string, uris?: string[]): Attachment[] {
  if (!uris?.length) return [];
  const out: Attachment[] = [];
  uris.forEach((uri, idx) => {
    const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(uri.trim());
    if (!m) return;
    const mime = m[1]!.toLowerCase();
    const data = m[2]!;
    const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    const bytes = Math.max(0, Math.floor((data.length * 3) / 4) - pad);
    const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
    out.push({
      id: `${id}-att-${idx}`,
      name: `image-${idx + 1}.${ext}`,
      mime: mime as Attachment["mime"],
      data,
      width: 0,
      height: 0,
      bytes,
    });
  });
  return out;
}

/** Shows the message at once, then sends it after any earlier ones to the same agent. */
export function sendOut(agent: Agent, text: string, pictures: Attachment[] = [], delivery: "auto" | "steer" = "auto"): Promise<SendResult> {
  // Store-level rapid double-submit guard (PC parity with Desktop `sendPromptNow`).
  const now = Date.now();
  const existing = usePending.getState().byAgent[agent.key] ?? [];
  const dupRecent = existing.find(
    (x) =>
      x.state !== "failed" &&
      !x.echo &&
      now - x.ts < 800 &&
      (x.pictures?.length ?? 0) === pictures.length &&
      sameMessage(x.text, text, pictures.length > 0),
  );
  if (dupRecent) return Promise.resolve({ ok: true });
  const baselineIds = snapshotBaselineEventIds(agent.key);
  const id = usePending.getState().add(
    agent.key,
    text,
    pictures.map((x) => `data:${x.mime};base64,${x.data}`),
    baselineIds,
  );
  if (pictures.length) keep.set(id, pictures);
  sweepOrphanedKeep();
  return deliver(agent, id, text, delivery);
}

/** Resends a message in place. An unconfirmed send needs explicit consent to risk a duplicate. */
export function resend(agentKey: string, id: string, allowDuplicate = false): Promise<SendResult> {
  const x = find(agentKey, id);
  const agent = findAgent(agentKey);
  if (!x || x.echo || (x.state !== "failed" && !(allowDuplicate && x.state === "uncertain"))) return Promise.resolve({ ok: false, message: "这条消息不能重发" });
  if (!agent) {
    patch(agentKey, id, { error: "找不到这个 agent 了" });
    return Promise.resolve({ ok: false, message: "找不到这个 agent 了" });
  }
  cancelled.delete(id);
  if (!keep.has(id) && x.pictures?.length) {
    const restored = attachmentsFromDataUris(id, x.pictures);
    if (restored.length) keep.set(id, restored);
  }
  const baselineIds = snapshotBaselineEventIds(agentKey);
  patch(agentKey, id, {
    state: "sending",
    ts: Date.now(),
    error: undefined,
    queueId: undefined,
    waiting: undefined,
    sentAt: undefined,
    ...(baselineIds ? { baselineIds } : {}),
  });
  return deliver(agent, id, x.text, "auto");
}

/** Takes messages off the screen (and their kept pictures), aborting any queued/uploading send (CLI-P1-10). */
export function forget(agentKey: string, ids: string[]) {
  for (const id of ids) {
    cancelled.add(id);
    keep.delete(id);
  }
  usePending.getState().drop(agentKey, ids);
  if (cancelled.size > 256) {
    const iter = cancelled.values();
    while (cancelled.size > 128) {
      const next = iter.next();
      if (next.done) break;
      cancelled.delete(next.value);
    }
  }
}

/** Clears every pending send and cached attachment for an agent (used on clean session reset / exit). */
export function forgetAllForAgent(agentKey: string): void {
  const list = usePending.getState().byAgent[agentKey];
  if (list?.length) {
    forget(agentKey, list.map((x) => x.id));
  } else {
    usePending.getState().clearAgent(agentKey);
  }
  sweepOrphanedKeep();
}

registerMobileSessionResetCleanup((agentKey) => {
  forgetAllForAgent(agentKey);
  useCapturedCommands.getState().clearAgent(agentKey);
});

function deliver(agent: Agent, id: string, text: string, delivery: "auto" | "steer" = "auto"): Promise<SendResult> {
  const isAborted = () => cancelled.has(id) || !find(agent.key, id);
  const run = (lines.get(agent.key) ?? Promise.resolve()).then(async (): Promise<SendResult> => {
    if (isAborted()) {
      cancelled.delete(id);
      keep.delete(id);
      return { ok: false, message: "已取消发送" };
    }
    try {
      let pictures = keep.get(id);
      if (!pictures?.length) {
        const restored = attachmentsFromDataUris(id, find(agent.key, id)?.pictures);
        if (restored.length) {
          keep.set(id, restored);
          pictures = restored;
        }
      }
      const { accepted, sent, paths } = await sendWithPictures(agent, text, pictures ?? [], delivery, {
        isCancelled: isAborted,
      });
      if (isAborted()) {
        cancelled.delete(id);
        keep.delete(id);
        return { ok: false, message: "已取消发送" };
      }
      if (!accepted.queueId) keep.delete(id);
      if (sent || paths.length) {
        patch(agent.key, id, {
          ...(sent ? { deliveredText: sent } : {}),
          ...(paths.length ? { uploadedPaths: paths } : {}),
        });
      }

      const effect = accepted.commandEffect;
      if (effect) {
        if (effect.kind === "session_cleared" || effect.kind === "session_rotated") {
          triggerMobileSessionReset(agent.key, {
            command: effect.command || text.trim(),
            boundaryTs: effect.boundaryTs || Date.now(),
            notice: effect.notice || "已开启新对话",
            nextSessionKey: effect.nextSessionKey,
          });
          return { ok: true };
        }
        if (effect.kind === "exited") {
          forgetAllForAgent(agent.key);
          useCapturedCommands.getState().clearAgent(agent.key);
          return { ok: true };
        }
      }

      const cap = accepted.commandCapture;
      if (cap && (cap.output || cap.panelState === "interactive_open")) {
        useCapturedCommands.getState().add({
          id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          agentKey: agent.key,
          command: cap.command || text.trim(),
          output: cap.output ?? "",
          isError: Boolean(cap.isError),
          panelState: cap.panelState ?? "none",
          ts: Date.now(),
        });
        forget(agent.key, [id]);
        return { ok: true };
      }

      if (effect && (effect.kind === "mode_toggled" || effect.kind === "session_switched")) {
        forget(agent.key, [id]);
        return { ok: true };
      }

      const waiting = !!accepted.waiting;
      const behind = (accepted.position ?? 0) > 0;
      // Older computers send no queue events: accepted is as far as the phone can follow.
      patch(agent.key, id, { queueId: accepted.queueId, waiting, sentAt: Date.now(), state: waiting || behind ? "queued" : accepted.queueId ? "sending" : "sent" });
      const ev = accepted.queueId ? early.get(accepted.queueId) : undefined;
      if (ev) {
        early.delete(ev.queueId);
        onQueueEvent(agent.key, ev);
      }
      if (accepted.queueId && !waiting && !behind) {
        setTimeout(() => {
          const x = find(agent.key, id);
          if (x?.state === "sending") patch(agent.key, id, { state: "uncertain" });
        }, 8000);
      }
      return { ok: true };
    } catch (e) {
      if (e instanceof SendCancelledError || isAborted()) {
        cancelled.delete(id);
        keep.delete(id);
        return { ok: false, message: "已取消发送" };
      }
      const uncertain = e instanceof RelayError && e.uncertain;
      const message = uncertain ? "发送结果待确认" : (e as Error).message || "没发出去";
      patch(agent.key, id, { state: uncertain ? "uncertain" : "failed", error: message });
      return { ok: false, message };
    }
  });
  lines.set(agent.key, run);
  void run.then(() => {
    if (lines.get(agent.key) === run) lines.delete(agent.key);
  });
  return run;
}

/** Follows the computer's send queue for messages from this phone. */
export function onQueueEvent(agentKey: string, ev: QueueEvent) {
  const x = usePending.getState().byAgent[agentKey]?.find((m) => m.queueId === ev.queueId);
  if (!x) {
    // It can beat the send's own answer; keep the latest a moment for that answer.
    early.set(ev.queueId, ev);
    setTimeout(() => {
      if (early.get(ev.queueId) === ev) early.delete(ev.queueId);
    }, 15_000);
    return;
  }
  if (ev.status === "queued" && (ev.position ?? 0) > 0) patch(agentKey, x.id, { state: "queued" });
  else if (ev.status === "sending" && !x.waiting && x.state !== "sent") patch(agentKey, x.id, { state: "sending" });
  else if (ev.status === "sent") {
    keep.delete(x.id);
    patch(agentKey, x.id, { state: x.waiting ? "queued" : "sent", sentAt: Date.now() });
  }
  else if (ev.status === "failed") patch(agentKey, x.id, { state: "failed", error: ev.message || "电脑那边没打进去" });
}

/** The conversation rows `followSends` reads: user messages, commands, folded tool notes, and replies. */
export interface ConvRow {
  type: string;
  id: string;
  text?: string;
  summary?: string;
  label?: string;
  ts?: number;
  notes?: ReadonlyArray<{ summary: string; text: string }>;
}

export interface Followed {
  /** Not in the conversation yet: the person's own bubbles after it, in the state to show. */
  shown: PendingSend[];
  /** The conversation's copies of this phone's messages, by row id: they keep the bubble's key and thumbnails. */
  echoes: Map<string, PendingSend>;
  /** Store changes: messages to take off the screen, and states that moved on. */
  drop: string[];
  patches: { id: string; patch: Partial<PendingSend> }[];
  /** The phone has the last word and the agent, not working yet, has not answered. */
  awaiting: boolean;
}

function isSlashText(text: string): boolean {
  const t = text.trim();
  return t.startsWith("/") && !isPathLikeSlashToken(t);
}

function rowMatchesSlashCommand(sentText: string, row: ConvRow): boolean {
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
    if (base && base.length >= 8 && hay.includes(base) && /\.(?:png|jpe?g|webp|gif|pdf|txt|md|json|csv|mp4|mov)$/i.test(base)) {
      return true;
    }
  }
  return false;
}

/** PC-parity user echo matcher supporting `deliveredText`, `uploadedPaths`, shell-escaped paths, and long-text PTY drift. */
export function pendingMatchesUserText(said: string, x: Pick<PendingSend, "text" | "pictures" | "deliveredText" | "uploadedPaths">): boolean {
  const hasPics = Boolean(x.pictures?.length || x.uploadedPaths?.length);
  const unescapedSaid = unescapeShellPath(said);
  if (sameMessage(said, x.text, hasPics) || sameMessage(unescapedSaid, x.text, hasPics)) return true;
  if (x.deliveredText) {
    if (sameMessage(said, x.deliveredText, hasPics) || sameMessage(unescapedSaid, x.deliveredText, hasPics)) return true;
  }
  if (x.uploadedPaths?.length) {
    const composed = textWithFiles(x.text, x.uploadedPaths);
    if (sameMessage(said, composed, true) || sameMessage(unescapedSaid, composed, true)) return true;
    if (hayContainsUploadedPath(said, x.uploadedPaths)) {
      if (!x.text.trim() || approxSameLongText(unescapedSaid, x.text) || x.uploadedPaths.some((p) => p.trim() && unescapedSaid.includes(p.trim()))) {
        return true;
      }
    }
  }
  if (approxSameLongText(said, x.text)) return true;
  return false;
}

function rowMatchesPendingEcho(x: PendingSend, row: ConvRow): boolean {
  if (row.type === "user") {
    return pendingMatchesUserText(row.text ?? "", x);
  }
  if (isSlashText(x.text)) {
    return rowMatchesSlashCommand(x.text, row);
  }
  return false;
}

/**
 * Prevents `CLI-P1-02` historical false-matches:
 * - Never matches a row ID already present when the send started (`x.baselineIds`)
 * - Enforces a tight clock-skew window (`ECHO_SLACK_MS = 10s`) when row timestamps exist
 * - Never matches a historical row whose turn already completed (`assistant` / `turn_end` before `x.ts - 1s`,
 *   or any `ts === 0` row followed by an earlier reply/turn)
 */
function canMatchCandidateRow(
  x: PendingSend,
  rows: readonly ConvRow[],
  rowIdx: number,
  baselineSet: ReadonlySet<string> | undefined,
): boolean {
  const r = rows[rowIdx]!;
  if (baselineSet?.has(r.id)) return false;

  const rTs = r.ts ?? 0;
  if (rTs > 0 && rTs < x.ts - ECHO_SLACK_MS) return false;

  if (rTs === 0) {
    // A `ts === 0` row followed by an assistant reply, turn_end, or later user turn is historical, not a fresh send.
    for (let j = rowIdx + 1; j < rows.length; j += 1) {
      const later = rows[j]!;
      if (later.type === "assistant" || later.type === "turn_end" || later.type === "user") {
        const laterTs = later.ts ?? 0;
        if (laterTs === 0 || laterTs < x.ts - 1_000) return false;
      }
    }
  } else {
    // If an assistant reply or turn_end after this row already completed BEFORE `x` was sent, it's a prior turn.
    for (let j = rowIdx + 1; j < rows.length; j += 1) {
      const later = rows[j]!;
      if (later.type === "assistant" || later.type === "turn_end") {
        const laterTs = later.ts ?? 0;
        if (laterTs > 0 && laterTs < x.ts - 1_000) return false;
        break;
      }
      if (later.type === "user") break;
    }
  }

  return true;
}

/**
 * Matches messages sent from this phone with the conversation: each user
 * message in it stands for at most one sent message (same words, not much
 * earlier than the send), so its bubble gives way without a duplicate.
 */
export function followSends(
  sends: PendingSend[],
  rows: readonly ConvRow[],
  agent: Pick<Agent, "status" | "queued"> & { harness?: string },
  now: number,
): Followed {
  const drop: string[] = [];
  const patches: Followed["patches"] = [];
  const echoes = new Map<string, PendingSend>();
  const echoAt = new Map<string, number>();
  const index = new Map(rows.map((r, i) => [r.id, i]));
  const claimed = new Set<number>();
  for (const x of sends) {
    const i = x.echo ? index.get(x.echo) : undefined;
    // Preserve already-matched echoes across both user bubbles and non-user slash command rows (CLI-P2-04).
    if (i !== undefined && rowMatchesPendingEcho(x, rows[i]!)) {
      claimed.add(i);
      echoes.set(x.echo!, x);
      echoAt.set(x.id, i);
    }
  }
  const users = rows.map((r, i) => ({ r, i })).filter(({ r }) => r.type === "user");
  // Confirmed sends claim first. Ambiguous sends can still have a transcript echo.
  const open = sends
    .filter((x) => !x.echo && x.state !== "failed")
    .sort((a, b) => Number(a.state === "uncertain") - Number(b.state === "uncertain") || a.ts - b.ts);
  for (const x of open) {
    const isSlash = isSlashText(x.text);
    const baselineSet = x.baselineIds?.length ? new Set(x.baselineIds) : undefined;
    const hitIdx = users.findIndex(
      ({ r, i }) =>
        !claimed.has(i) &&
        canMatchCandidateRow(x, rows, i, baselineSet) &&
        pendingMatchesUserText(r.text ?? "", x),
    );
    let matchedRowIdx = hitIdx >= 0 ? users[hitIdx]!.i : -1;
    if (matchedRowIdx < 0 && (x.state === "sent" || x.state === "queued")) {
      // Reconcile duplicate optimistic copies targeting an already-claimed persisted turn within ±15s
      // (PC parity with Desktop `reconcileOutgoingSends` `dupClaimed`, eliminating 3-minute ghost bubbles).
      const dupClaimed = users.find(
        ({ r, i }) =>
          claimed.has(i) &&
          !baselineSet?.has(r.id) &&
          ((r.ts ?? 0) === 0 || Math.abs((r.ts ?? 0) - x.ts) <= 15_000) &&
          pendingMatchesUserText(r.text ?? "", x),
      );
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
          canMatchCandidateRow(x, rows, i, baselineSet) &&
          rowMatchesSlashCommand(x.text, r),
      );
    }
    if (matchedRowIdx < 0) continue;
    const hitRow = rows[matchedRowIdx]!;
    claimed.add(matchedRowIdx);
    echoes.set(hitRow.id, x);
    echoAt.set(x.id, matchedRowIdx);
    patches.push({ id: x.id, patch: { echo: hitRow.id, state: "sent", error: undefined } });
  }

  const shown: PendingSend[] = [];
  for (const x of sends) {
    if (x.echo || echoAt.has(x.id)) {
      if (now - x.ts > ECHO_KEEP_MS) drop.push(x.id);
      continue;
    }
    // Held during a turn until the computer stops counting it: taken (or the turn was cut short).
    if (x.state === "queued" && x.waiting && !agent.queued && now - (x.sentAt ?? x.ts) > WAIT_GRACE_MS) {
      patches.push({ id: x.id, patch: { state: "sent", sentAt: now } });
      shown.push({ ...x, state: "sent", sentAt: now });
      continue;
    }
    const isSlash = isSlashText(x.text);
    const since = x.state === "sent" ? (x.sentAt ?? x.ts) : x.ts;
    const ttlMs =
      x.state === "sent" && isSlash
        ? SLASH_SENT_TTL_MS
        : x.state === "uncertain" && isSlash
          ? SLASH_UNCERTAIN_TTL_MS
          : TTL[x.state];
    if (now - since > ttlMs) drop.push(x.id);
    else shown.push(x);
  }

  let awaiting = false;
  // Ignore failed sends when evaluating awaiting state (CLI-P2-04).
  const last = sends.reduce<PendingSend | undefined>(
    (a, x) => (x.state !== "failed" && (!a || x.ts > a.ts) ? x : a),
    undefined,
  );
  if (last && !drop.includes(last.id) && agent.status !== "working" && (agent.status !== "blocked" || now - last.ts < 15_000) && now - last.ts < AWAIT_MS) {
    const at = echoAt.get(last.id);
    const state = at !== undefined ? "sent" : shown.find((x) => x.id === last.id)?.state;
    if (state === "sent") {
      const parsedSlash = classifySlashAction(last.text, agent.harness, {
        hasAttachments: Boolean(last.pictures?.length),
      });
      if (parsedSlash && (!parsedSlash.expectsAssistantReply || at !== undefined)) {
        awaiting = false;
      } else {
        // A reply is anything the agent wrote or did after the message (or, not matched yet, after it was sent).
        awaiting = !rows.some(
          (r, i) =>
            r.type !== "user" &&
            r.type !== "system" &&
            r.type !== "model_switch" &&
            r.type !== "compact_notice" &&
            r.type !== "session_cleared" &&
            (at !== undefined ? i > at : (r.ts ?? 0) >= last.ts),
        );
      }
    }
  }
  return { shown, echoes, drop, patches, awaiting };
}
