/**
 * Pure error-resolution helper for mobile direct terminal typing (`useDirectTyping.flush`).
 *
 * Separates terminal RPC refusals (drop queued input, no retry) from transient send
 * failures (re-prepend unsent chunks ahead of newly typed text and schedule a retry)
 * and uncertain in-flight timeouts (preserve newly typed pending text without blindly
 * wiping the queue or duplicating an already-transmitted chunk).
 */

export const DIRECT_TYPING_RETRY_MS = 1200;
export const DIRECT_TYPING_FALLBACK_ERROR = "终端输入发送失败";

/** RPC error codes where retrying direct terminal input cannot succeed. */
export const TERMINAL_DIRECT_TYPING_CODES: ReadonlySet<string> = new Set([
  "unsupported",
  "not_found",
  "forbidden",
]);

export interface DirectTypingErrorLike {
  code?: string;
  message?: string;
  uncertain?: boolean;
}

export interface DirectTypingFlushErrorInput {
  /** Ordered chunks planned for the interrupted `flush()` pass. */
  pieces: readonly string[];
  /** Number of leading chunks already acknowledged before the error was thrown. */
  sentCount: number;
  /** Newly typed characters accumulated in `o.queue` while `flush()` was awaiting RPC. */
  pendingQueue: string;
  /** Caught error (typically `RelayError`, or any runtime `Error` / unknown value). */
  error: unknown;
}

export interface DirectTypingFlushErrorResolution {
  /** Exact next value for `out.current.queue`. */
  nextQueue: string;
  /** True only when a terminal error explicitly clears the queue. */
  shouldClear: boolean;
  /** True when `flush()` should schedule a retry timer for `nextQueue`. */
  shouldRetry: boolean;
  /** True when the host reported `unsupported` for `terminal.input`. */
  unsupported: boolean;
  /** True when the hidden input should blur (`unsupported`). */
  blurInput: boolean;
  /** User-facing error text for `onError`. */
  message: string;
}

export function isTerminalDirectTypingError(code: string | undefined): boolean {
  return typeof code === "string" && TERMINAL_DIRECT_TYPING_CODES.has(code);
}

function extractErrorInfo(error: unknown): DirectTypingErrorLike {
  if (!error || typeof error !== "object") return {};
  const e = error as { code?: unknown; message?: unknown; uncertain?: unknown };
  return {
    code: typeof e.code === "string" ? e.code : undefined,
    message: typeof e.message === "string" ? e.message : undefined,
    uncertain: e.uncertain === true,
  };
}

export function resolveDirectTypingFlushError(
  input: DirectTypingFlushErrorInput,
): DirectTypingFlushErrorResolution {
  const err = extractErrorInfo(input.error);
  const pendingQueue = input.pendingQueue ?? "";
  const message = err.message || DIRECT_TYPING_FALLBACK_ERROR;
  const unsupported = err.code === "unsupported";

  if (isTerminalDirectTypingError(err.code)) {
    return {
      nextQueue: "",
      shouldClear: true,
      shouldRetry: false,
      unsupported,
      blurInput: unsupported,
      message,
    };
  }

  if (err.uncertain) {
    return {
      nextQueue: pendingQueue,
      shouldClear: false,
      shouldRetry: false,
      unsupported: false,
      blurInput: false,
      message,
    };
  }

  const safeSent =
    Number.isFinite(input.sentCount) && input.sentCount > 0 ? Math.floor(input.sentCount) : 0;
  const unsent = input.pieces.slice(safeSent).join("");
  const nextQueue = unsent ? unsent + pendingQueue : pendingQueue;

  return {
    nextQueue,
    shouldClear: false,
    shouldRetry: nextQueue.length > 0,
    unsupported: false,
    blurInput: false,
    message,
  };
}
