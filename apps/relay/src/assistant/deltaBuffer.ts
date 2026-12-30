/**
 * Streaming delta coalescer & batched SQLite writer for live assistant turns.
 *
 * Design invariants:
 * - Stream text/thinking increments at 100ms or 8 KiB thresholds via lightweight `assistant_delta`.
 * - Batch SQLite persistence at 1000ms with bounded `SQLITE_BUSY` / `SQLITE_LOCKED` retry.
 * - Hold back the first 24 characters when ambiguous so `NO_REPLY`, `quiet_no_update`, or
 *   `{"tool_calls":` envelopes never flash on screen before disambiguation.
 * - Synchronously flush full `assistant_item` snapshots on first visible frame, tool transitions
 *   (`running -> done`), round boundaries, and terminal commit.
 */
import type { AssistantTraceStep } from "@herdr-pocket/protocol";
import { computeSafeStreamedTextPrefix } from "./acpLlmBridge.ts";
import { isPotentialQuietPrefix, QUIET_STREAM_HOLDBACK_CHARS } from "./quietRuns.ts";
import { clip, oneLine } from "./speech.ts";

/** Stream frame throttle window (ms) between incremental delta broadcasts. */
export const DELTA_STREAM_THROTTLE_MS = 100;
/** Stream byte threshold (8 KiB) forcing an immediate delta flush even before the timer elapses. */
export const DELTA_STREAM_MAX_BYTES = 8 * 1024;
/** Batched SQLite checkpoint interval (ms) during active streaming to avoid write amplification. */
export const DELTA_PERSIST_INTERVAL_MS = 1_000;
/** Leading character holdback cap preventing quiet/tool-envelope prefixes from flashing on screen. */
export const DELTA_INITIAL_HOLDBACK_CHARS = QUIET_STREAM_HOLDBACK_CHARS;
/** Bounded synchronous retry count for transient SQLITE_BUSY / SQLITE_LOCKED write contention. */
export const DELTA_SQLITE_BUSY_MAX_RETRIES = 4;
/** Async retry backoff (ms) when a background batched SQLite persist throws beyond sync retries. */
export const DELTA_PERSIST_RETRY_BACKOFF_MS = 250;
/** Max consecutive async timer persist retries before pausing until the next stream write or terminal flush. */
export const DELTA_PERSIST_MAX_ASYNC_RETRIES = 3;

export const GENERIC_FALLBACK_STEP_TITLE = "执行操作步骤";
export const THINKING_TRACE_STEP_TITLE = "思考过程";
export const THINKING_TRACE_DETAIL_MAX_CHARS = 96;

const SQLITE_BUSY_RE = /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i;

export type DeltaFlushReason = "first_visible" | "tool_boundary" | "round_boundary" | "terminal" | "timer" | "size";

export interface DeltaSnapshotPayload {
  text: string;
  steps: string[];
  thinking?: string;
  thinkingStreaming: boolean;
  traceSteps?: AssistantTraceStep[];
  streaming: boolean;
}

export interface DeltaIncrementPayload {
  itemId: string;
  textDelta?: string;
  thinkingDelta?: string;
  seq: number;
}

export interface DeltaBufferOptions {
  itemId: string;
  now?: () => number;
  streamThrottleMs?: number;
  streamMaxBytes?: number;
  persistIntervalMs?: number;
  holdbackChars?: number;
  onDelta?: (delta: DeltaIncrementPayload) => void;
  onSnapshot?: (snapshot: DeltaSnapshotPayload, reason: DeltaFlushReason) => void;
  onPersist?: (snapshot: DeltaSnapshotPayload, reason: DeltaFlushReason) => void;
  onPersistError?: (err: unknown, reason: DeltaFlushReason) => void;
}

/** Checks whether a streaming prefix could still turn out to be a suppressed quiet token or tool envelope. */
export function isSuppressedInitialStreamPrefix(raw: string, holdbackChars = DELTA_INITIAL_HOLDBACK_CHARS): boolean {
  if (!raw) return true;
  const trimmedStart = raw.trimStart();
  if (!trimmedStart) return true;
  if (isPotentialQuietPrefix(trimmedStart)) return true;
  const safe = computeSafeStreamedTextPrefix(raw);
  if (safe.length === 0) return true;
  // Once non-suppressed visible content exists and does not match any quiet/tool prefix, release immediately
  // even when < holdbackChars (e.g. a real 3-char reply like "好的。"), while holding ambiguous prefixes up to holdbackChars.
  if (trimmedStart.length < holdbackChars) {
    const compact = trimmedStart.replace(/\s+/g, "");
    if ('{"tool_calls":'.startsWith(compact) || '```json{"tool_calls":'.startsWith(compact.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/** Executes a SQLite write with bounded retry on transient `SQLITE_BUSY` / `SQLITE_LOCKED` errors. */
export function runSqliteWriteWithBusyRetry<T>(
  writeFn: () => T,
  maxRetries = DELTA_SQLITE_BUSY_MAX_RETRIES,
): { ok: true; value: T; attempts: number } {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return { ok: true, value: writeFn(), attempts: attempt };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (attempt > maxRetries || !SQLITE_BUSY_RE.test(msg)) {
        throw err;
      }
    }
  }
}

/** Extracts a concise single-line summary from streamed reasoning text for trace step UI. */
export function extractThinkingTraceDetail(raw: string, streaming: boolean): string {
  const stripped = raw
    .replace(/^\s*<signature>[\s\S]*?<\/signature>\s*/gi, "")
    .replace(/([^\s*])\*\*\*\*([^\s*])/g, "$1**\n**$2");
  const lines = stripped
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\*\*/g, "").replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const chosen = streaming ? lines[lines.length - 1]! : lines[0]!;
  return clip(oneLine(chosen), THINKING_TRACE_DETAIL_MAX_CHARS);
}

/** Upserts a trace step in place while never letting a generic fallback title overwrite a specific title. */
export function upsertAssistantTraceStep(traceSteps: AssistantTraceStep[], step: AssistantTraceStep): void {
  const idx = traceSteps.findIndex((s) => s.id === step.id);
  if (idx >= 0) {
    const prev = traceSteps[idx]!;
    const prevTitle = typeof prev.title === "string" ? prev.title.trim() : "";
    const incomingTitle = typeof step.title === "string" ? step.title.trim() : "";
    const keepPrevTitle =
      Boolean(prevTitle) &&
      prevTitle !== GENERIC_FALLBACK_STEP_TITLE &&
      (!incomingTitle || incomingTitle === GENERIC_FALLBACK_STEP_TITLE);
    const merged: AssistantTraceStep = { ...prev };
    if (step.status) merged.status = step.status;
    merged.title = keepPrevTitle ? prev.title : incomingTitle || prev.title;
    if (typeof step.kind === "string" && step.kind.trim()) merged.kind = step.kind;
    if (typeof step.detail === "string" && step.detail.trim()) merged.detail = step.detail;
    if (typeof step.content === "string" && step.content) merged.content = step.content;
    if (typeof step.startedAt === "number") merged.startedAt = step.startedAt;
    if (typeof step.durationMs === "number") merged.durationMs = step.durationMs;
    traceSteps[idx] = merged;
  } else {
    traceSteps.push({ ...step });
  }
}

export interface DeltaBuffer {
  pushText(delta: string): void;
  pushThinking(delta: string): void;
  setMetadata(meta: { steps?: readonly string[]; traceSteps?: readonly AssistantTraceStep[]; thinkingStreaming?: boolean }): void;
  resetRoundText(): void;
  flush(reason: DeltaFlushReason): void;
  dispose(): void;
  readonly stats: {
    readonly deltaFramesSent: number;
    readonly snapshotFramesSent: number;
    readonly persistWrites: number;
    readonly releasedFirstVisible: boolean;
  };
}

/**
 * Creates a bounded streaming delta buffer for a single assistant turn.
 * All timers are unref'd and cleared on `flush("terminal")` / `dispose()`.
 */
export function createDeltaBuffer(opts: DeltaBufferOptions): DeltaBuffer {
  const now = opts.now ?? (() => Date.now());
  const streamThrottleMs = opts.streamThrottleMs ?? DELTA_STREAM_THROTTLE_MS;
  const streamMaxBytes = opts.streamMaxBytes ?? DELTA_STREAM_MAX_BYTES;
  const persistIntervalMs = opts.persistIntervalMs ?? DELTA_PERSIST_INTERVAL_MS;
  const holdbackChars = opts.holdbackChars ?? DELTA_INITIAL_HOLDBACK_CHARS;

  let rawText = "";
  let emittedTextLen = 0;
  let rawThinking = "";
  let emittedThinkingLen = 0;
  let thinkingStreaming = false;
  let steps: string[] = [];
  let traceSteps: AssistantTraceStep[] = [];
  let releasedFirstVisible = false;
  let disposed = false;
  let seq = 0;
  let deltaFramesSent = 0;
  let snapshotFramesSent = 0;
  let persistWrites = 0;
  let lastDeltaEmitMs = -Infinity;
  let lastPersistMs = -Infinity;
  let dirtyForPersist = false;
  let consecutiveAsyncPersistErrors = 0;
  let streamTimer: ReturnType<typeof setTimeout> | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (streamTimer !== null) {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
  };

  const currentSafeText = (isTerminal: boolean): string => {
    if (isTerminal) return rawText;
    if (!releasedFirstVisible && isSuppressedInitialStreamPrefix(rawText, holdbackChars)) {
      return "";
    }
    return computeSafeStreamedTextPrefix(rawText);
  };

  const makeSnapshot = (isTerminal: boolean): DeltaSnapshotPayload => ({
    text: currentSafeText(isTerminal),
    steps: [...steps],
    ...(rawThinking ? { thinking: rawThinking } : {}),
    thinkingStreaming: isTerminal ? false : thinkingStreaming,
    ...(traceSteps.length ? { traceSteps: traceSteps.map((s) => ({ ...s })) } : {}),
    streaming: !isTerminal,
  });

  let emittedInitialSnapshot = false;
  let roundResetPendingSnapshot = false;
  const emitPendingDelta = (reason: DeltaFlushReason): boolean => {
    if (disposed) return false;
    const isTerminal = reason === "terminal";
    const safeText = currentSafeText(isTerminal);
    const textDelta = safeText.length > emittedTextLen ? safeText.slice(emittedTextLen) : "";
    const thinkingDelta = rawThinking.length > emittedThinkingLen ? rawThinking.slice(emittedThinkingLen) : "";
    if (!textDelta && !thinkingDelta) return false;

    const firstVisibleNow = !releasedFirstVisible && textDelta.length > 0;
    if (firstVisibleNow) {
      releasedFirstVisible = true;
    }
    const needsInitialSnapshot = !emittedInitialSnapshot && Boolean(opts.onSnapshot);
    const needsRoundResetSnapshot = roundResetPendingSnapshot && textDelta.length > 0 && Boolean(opts.onSnapshot);
    emittedTextLen = safeText.length;
    emittedThinkingLen = rawThinking.length;
    lastDeltaEmitMs = now();
    dirtyForPersist = true;

    let emittedSnap = false;
    if (needsInitialSnapshot) {
      emittedInitialSnapshot = true;
      roundResetPendingSnapshot = false;
      snapshotFramesSent += 1;
      opts.onSnapshot!(makeSnapshot(false), "first_visible");
      emittedSnap = true;
    } else if (needsRoundResetSnapshot) {
      roundResetPendingSnapshot = false;
      snapshotFramesSent += 1;
      opts.onSnapshot!(makeSnapshot(false), "round_boundary");
      emittedSnap = true;
    }

    if (opts.onDelta && !needsRoundResetSnapshot) {
      seq += 1;
      deltaFramesSent += 1;
      opts.onDelta({
        itemId: opts.itemId,
        ...(textDelta ? { textDelta } : {}),
        ...(thinkingDelta ? { thinkingDelta } : {}),
        seq,
      });
    }
    if (!emittedSnap && opts.onSnapshot && (firstVisibleNow || reason === "timer" || reason === "size")) {
      snapshotFramesSent += 1;
      opts.onSnapshot(makeSnapshot(false), firstVisibleNow ? "first_visible" : reason);
      return true;
    }
    return emittedSnap;
  };

  const persistNow = (reason: DeltaFlushReason) => {
    if (disposed || !opts.onPersist) return;
    if (!dirtyForPersist && reason === "timer") return;
    const isTerminal = reason === "terminal";
    const snap = makeSnapshot(isTerminal);
    runSqliteWriteWithBusyRetry(() => opts.onPersist!(snap, reason));
    persistWrites += 1;
    lastPersistMs = now();
    dirtyForPersist = false;
    consecutiveAsyncPersistErrors = 0;
  };

  const schedulePersistRetry = (delayMs: number) => {
    if (disposed || !opts.onPersist || persistTimer !== null) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (disposed) return;
      try {
        persistNow("timer");
      } catch (err) {
        dirtyForPersist = true;
        consecutiveAsyncPersistErrors += 1;
        opts.onPersistError?.(err, "timer");
        if (consecutiveAsyncPersistErrors <= DELTA_PERSIST_MAX_ASYNC_RETRIES) {
          schedulePersistRetry(DELTA_PERSIST_RETRY_BACKOFF_MS * consecutiveAsyncPersistErrors);
        }
      }
    }, Math.max(0, delayMs));
    persistTimer.unref?.();
  };

  const pendingBytes = (): number => {
    const safeText = currentSafeText(false);
    const textPending = safeText.length > emittedTextLen ? safeText.slice(emittedTextLen) : "";
    const thinkPending = rawThinking.length > emittedThinkingLen ? rawThinking.slice(emittedThinkingLen) : "";
    return Buffer.byteLength(textPending) + Buffer.byteLength(thinkPending);
  };

  const scheduleTimers = () => {
    if (disposed) return;
    if (streamTimer === null && pendingBytes() > 0) {
      const waitMs = Math.max(0, streamThrottleMs - (now() - lastDeltaEmitMs));
      streamTimer = setTimeout(() => {
        streamTimer = null;
        emitPendingDelta("timer");
        scheduleTimers();
      }, waitMs);
      streamTimer.unref?.();
    }
    if (persistTimer === null && opts.onPersist && dirtyForPersist) {
      const waitPersist = Math.max(0, persistIntervalMs - (now() - lastPersistMs));
      schedulePersistRetry(waitPersist);
    }
  };

  return {
    pushText(delta: string) {
      if (disposed || !delta) return;
      rawText += delta;
      const safe = currentSafeText(false);
      if (!safe) return;
      dirtyForPersist = true;
      if (!releasedFirstVisible) {
        if (streamTimer !== null) {
          clearTimeout(streamTimer);
          streamTimer = null;
        }
        emitPendingDelta("first_visible");
        scheduleTimers();
        return;
      }
      if (pendingBytes() >= streamMaxBytes) {
        if (streamTimer !== null) {
          clearTimeout(streamTimer);
          streamTimer = null;
        }
        emitPendingDelta("size");
        scheduleTimers();
        return;
      }
      if (now() - lastDeltaEmitMs >= streamThrottleMs) {
        if (streamTimer !== null) {
          clearTimeout(streamTimer);
          streamTimer = null;
        }
        emitPendingDelta("timer");
      }
      scheduleTimers();
    },

    pushThinking(delta: string) {
      if (disposed || !delta) return;
      const wasEmpty = rawThinking.length === 0;
      rawThinking += delta;
      thinkingStreaming = true;
      dirtyForPersist = true;
      if (wasEmpty || pendingBytes() >= streamMaxBytes || now() - lastDeltaEmitMs >= streamThrottleMs) {
        if (streamTimer !== null) {
          clearTimeout(streamTimer);
          streamTimer = null;
        }
        emitPendingDelta(wasEmpty ? "first_visible" : "size");
      }
      scheduleTimers();
    },

    setMetadata(meta) {
      if (disposed) return;
      if (meta.steps) steps = [...meta.steps];
      if (meta.traceSteps) traceSteps = meta.traceSteps.map((s) => ({ ...s }));
      if (meta.thinkingStreaming !== undefined) thinkingStreaming = meta.thinkingStreaming;
      dirtyForPersist = true;
    },

    resetRoundText() {
      const hadText = rawText.length > 0 || emittedTextLen > 0;
      rawText = "";
      emittedTextLen = 0;
      releasedFirstVisible = false;
      if (hadText && emittedInitialSnapshot) {
        roundResetPendingSnapshot = true;
      }
    },

    flush(reason: DeltaFlushReason) {
      if (disposed) return;
      if (reason === "terminal") {
        clearTimers();
      }
      const emittedSnap = emitPendingDelta(reason);
      const isTerminal = reason === "terminal";
      if (opts.onSnapshot && (!emittedSnap || isTerminal) && (reason === "tool_boundary" || reason === "round_boundary" || isTerminal)) {
        snapshotFramesSent += 1;
        opts.onSnapshot(makeSnapshot(isTerminal), reason);
      }
      if (reason === "tool_boundary" || reason === "round_boundary" || isTerminal) {
        dirtyForPersist = true;
        persistNow(reason);
      }
      if (isTerminal) {
        disposed = true;
      }
    },

    dispose() {
      clearTimers();
      disposed = true;
    },

    get stats() {
      return {
        deltaFramesSent,
        snapshotFramesSent,
        persistWrites,
        releasedFirstVisible,
      };
    },
  };
}
