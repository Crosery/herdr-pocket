/**
 * Pure, framework-free controllers for millisecond-responsive studio video & audio playback:
 * - 120fps visual scrubbing with throttled decoder seeks (`fastSeek` while dragging, exact commit on release)
 * - Single active frame-loop invariant (prevents overlapping rAF/rVFC leaks under rapid events)
 * - Deterministic unmount media pipeline release (prevents ghost audio & hardware decoder leaks)
 * - Live duration resolution & codec-error fallback gating
 */

export interface MediaScrubControllerOptions {
  now?: () => number;
  throttleMs?: number;
  onPaint: (targetSec: number) => void;
  onFastSeek?: (targetSec: number) => void;
  onExactSeek: (targetSec: number) => void;
}

export interface MediaScrubController {
  start: (targetSec: number) => void;
  move: (targetSec: number) => void;
  commit: (targetSec?: number) => void;
  cancel: () => void;
  isDragging: () => boolean;
}

export function createMediaScrubController(opts: MediaScrubControllerOptions): MediaScrubController {
  const now = opts.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const throttleMs = Math.max(16, opts.throttleMs ?? 65);
  let dragging = false;
  let lastSeekAt = -Infinity;
  let pendingTarget = 0;

  const sanitize = (v: number): number => (Number.isFinite(v) && v >= 0 ? v : 0);

  const issueDragSeek = (target: number) => {
    lastSeekAt = now();
    if (opts.onFastSeek) opts.onFastSeek(target);
    else opts.onExactSeek(target);
  };

  const start = (targetSec: number) => {
    const t = sanitize(targetSec);
    dragging = true;
    pendingTarget = t;
    opts.onPaint(t);
    issueDragSeek(t);
  };

  const move = (targetSec: number) => {
    const t = sanitize(targetSec);
    pendingTarget = t;
    opts.onPaint(t);
    if (!dragging) return;
    if (now() - lastSeekAt >= throttleMs) {
      issueDragSeek(t);
    }
  };

  const commit = (targetSec?: number) => {
    const t = targetSec !== undefined ? sanitize(targetSec) : pendingTarget;
    dragging = false;
    pendingTarget = t;
    opts.onPaint(t);
    opts.onExactSeek(t);
  };

  const cancel = () => {
    if (!dragging) return;
    const t = pendingTarget;
    dragging = false;
    opts.onPaint(t);
    opts.onExactSeek(t);
  };

  return {
    start,
    move,
    commit,
    cancel,
    isDragging: () => dragging,
  };
}

export interface SingleFrameLoopOptions<H> {
  schedule: (cb: () => void) => H;
  cancel: (handle: H) => void;
  onTick: () => void;
  shouldContinue: () => boolean;
}

export interface SingleFrameLoop {
  start: () => void;
  stop: () => void;
  isRunning: () => boolean;
}

/**
 * Ensures at most ONE frame callback (`rAF` or `requestVideoFrameCallback`) is active at a time,
 * preventing duplicate loops from accumulating across rapid `play` / `seeked` / `canplay` bursts.
 */
export function createSingleFrameLoop<H>(opts: SingleFrameLoopOptions<H>): SingleFrameLoop {
  let active = false;
  let handle: H | null = null;

  const clearPending = () => {
    if (handle !== null) {
      const h = handle;
      handle = null;
      opts.cancel(h);
    }
  };

  const step = () => {
    handle = null;
    if (!active) return;
    opts.onTick();
    if (!active || !opts.shouldContinue()) {
      active = false;
      return;
    }
    handle = opts.schedule(step);
  };

  const start = () => {
    clearPending();
    active = true;
    opts.onTick();
    if (!active || !opts.shouldContinue()) {
      active = false;
      return;
    }
    handle = opts.schedule(step);
  };

  const stop = () => {
    active = false;
    clearPending();
  };

  return {
    start,
    stop,
    isRunning: () => active,
  };
}

export interface ReleasableMediaLike {
  pause: () => void;
  removeAttribute: (name: string) => void;
  load: () => void;
}

/** Stops playback and releases the underlying media decoder / range stream cleanly on unmount. */
export function releaseMediaElement(el: ReleasableMediaLike | null | undefined): void {
  if (!el) return;
  try {
    el.pause();
  } catch {
    // ignore
  }
  try {
    el.removeAttribute("src");
    el.load();
  } catch {
    // ignore
  }
}

/** Resolves finite live `element.duration` before falling back to React state duration. */
export function resolveLiveMediaDuration(
  el: { duration: number } | null | undefined,
  fallbackDuration: number,
): number {
  if (el && Number.isFinite(el.duration) && el.duration > 0) {
    return el.duration;
  }
  return Number.isFinite(fallbackDuration) && fallbackDuration > 0 ? fallbackDuration : 0;
}

export const LOCAL_MEDIA_HTTP_PROBE_TIMEOUT_MS = 1_500;

/**
 * Decides whether a local direct media stream error should fall back to RPC base64 download.
 * `MEDIA_ERR_DECODE (3)` and `MEDIA_ERR_SRC_NOT_SUPPORTED (4)` normally indicate an unsupported codec or
 * corrupt container where base64-downloading a large video would only freeze the UI and fail again —
 * EXCEPT when an HTTP `404` probe confirms the local path missed (e.g. sibling worktree / artifact path),
 * in which case falling back to hostd `smartResolveFile` / `files.read` can heal and load the file.
 */
export function shouldFallbackFromLocalMediaError(
  mediaErrorCode?: number,
  opts?: { httpStatus?: number | null },
): boolean {
  if (opts?.httpStatus === 404) {
    return true;
  }
  if (mediaErrorCode === 3 || mediaErrorCode === 4) {
    return false;
  }
  return true;
}

/** Probes a local media stream URL with a bounded `HEAD` request to distinguish HTTP 404 path misses from codec errors. */
export async function probeLocalMediaHttpStatus(
  url: string,
  timeoutMs = LOCAL_MEDIA_HTTP_PROBE_TIMEOUT_MS,
): Promise<number | null> {
  if (
    !url ||
    !/^(?:pocket-local:\/\/|http:\/\/pocket-local\.localhost\/|http:\/\/127\.0\.0\.1:\d+\/)/i.test(url)
  ) {
    return null;
  }
  if (typeof fetch !== "function") return null;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, { method: "HEAD", cache: "no-store", signal: ctrl?.signal });
    return typeof res.status === "number" ? res.status : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
